import "server-only";

import { getDb } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";
import { cachedVehicleImages, findVehicleImage, vehicleImageKey } from "@/lib/vehicle-image.server";
import { estimatedMileage, SERVICE_INTERVAL_KM } from "@/lib/mileage-reminders";
import { dbDateIso } from "@/lib/mobile-dates";
import QRCode from "qrcode";

/**
 * Данные для мобильного кабинета клиента: карточка машины с фото, пробег
 * (с прогнозом по среднему дневному), последняя и следующая замена, история
 * замен в виде «электронных бланков» — того самого листка, который раньше
 * клали под капот: дата, пробег, масло, объём, фильтры, механик, следующая.
 */

export type MobileBlank = {
  id: string;
  number: string;
  date: string;
  system: "engine" | "transmission";
  systemLabel: string;
  productName: string;
  viscosity: string;
  approvals: string;
  volumeMl: number;
  mileageKm: number;
  nextServiceKm: number;
  mechanicName: string;
  filters: Array<{ category: string; partNumber: string }>;
  jobCode: string;
};

/**
 * Срок следующей замены по одной системе.
 *
 * Двигатель и коробка живут по разным интервалам (5 000 км против 20 000), и
 * одного общего поля `nextService` карточке клиента не хватало: после замены
 * масла в коробке человек видел единственную строку «следующая замена» и не
 * понимал, к чему она относится. Теперь оба срока считаются и показываются
 * раздельно, каждый — от своей последней работы.
 */
export type MobileSystemStatus = {
  system: "engine" | "transmission";
  label: string;
  /** Меняли ли эту систему у нас: без записи сроки считаются от текущего пробега и это оценка, а не факт. */
  serviced: boolean;
  lastDate: string | null;
  lastMileageKm: number | null;
  productName: string;
  viscosity: string;
  volumeMl: number;
  mechanicName: string;
  blankId: string | null;
  nextKm: number;
  remainingKm: number;
  estimatedDate: string | null;
  overdue: boolean;
};

export type MobileVehicle = {
  id: number;
  make: string;
  model: string;
  year: number | null;
  plate: string;
  color: string;
  vin: string;
  mileageKm: number;
  projectedMileageKm: number;
  estimatedDailyKm: number;
  image: { url: string; author: string; license: string; sourceUrl: string; confidence: string } | null;
  lastService: MobileBlank | null;
  nextService: { km: number; remainingKm: number; estimatedDate: string | null; overdue: boolean } | null;
  /** Двигатель и коробка отдельно — в том же порядке, в каком их показывает карточка. */
  systems: MobileSystemStatus[];
  reminders: Array<{ system: "engine" | "transmission"; targetMileageKm: number; scheduledAt: string; status: string }>;
  // Постоянного кода машины (client_access_id) здесь больше нет: он открывает
  // карточку без входа и привязывает машину к аккаунту, а гараж отдавал его
  // сразу по всем машинам — одной утёкшей ссылки хватало, чтобы забрать
  // остальные. Механику и менеджеру код виден в их же экранах.
  /** QR машины для механика (NNN:VEHICLE:…) — картинка data URL. */
  vehicleQrDataUrl: string;
};

const SYSTEM_LABEL: Record<string, string> = { engine: "Моторное масло", transmission: "Масло в коробке" };
/** Короткое имя узла — им подписаны цифры «следующая замена» в карточке. */
const SYSTEM_TITLE = { engine: "Двигатель", transmission: "Коробка" } as const;
const SERVICE_SYSTEMS = ["engine", "transmission"] as const;
const FILTER_LABEL: Record<string, string> = { oil: "Масляный", air: "Воздушный", cabin: "Салонный", fuel: "Топливный", transmission: "Фильтр коробки" };

/** Категория фильтра в подборе → услуга, которой она оплачивается у стойки. */
const FILTER_SERVICE: Record<string, string> = {
  oil: "oil-filter", air: "air-filter", cabin: "cabin-filter", transmission: "transmission-filter",
};

/**
 * Фильтры в бланке клиента — только те, что он оплатил.
 *
 * Подбор при приёмке находит все фильтры машины: масляный, воздушный,
 * салонный, коробки. Раньше весь этот список и уезжал клиенту в бланк, хотя
 * менял он одно масло — и в истории у него «стояли» четыре замены, которых не
 * было. Теперь из подобранного остаётся то, что оплачено как услуга;
 * артикул при этом берётся из подбора — он и есть та деталь, что поставили.
 */
/**
 * Оплаченные услуги работы: код услуги → артикул детали со склада (пустой,
 * если фильтр оформили без списания — клиент со своим или докупали).
 */
type PaidServices = ReadonlyMap<string, string>;

function parseFilters(evidence: string | null | undefined, paid: PaidServices): Array<{ category: string; partNumber: string }> {
  try {
    const parsed = JSON.parse(evidence || "{}") as { serviceFilters?: Record<string, Array<{ partNumber?: string }>>; oilFilters?: Array<{ partNumber?: string }> };
    const out: Array<{ category: string; partNumber: string }> = [];
    // Что поставили — важнее того, что подобрали: списанная со склада деталь
    // и есть фильтр в машине. Артикул подбора остаётся запасным вариантом.
    for (const [category, items] of Object.entries(parsed.serviceFilters ?? {})) {
      const service = FILTER_SERVICE[category];
      if (!service || !paid.has(service)) continue;
      const first = paid.get(service) || (items ?? []).find((item) => item?.partNumber)?.partNumber;
      if (first && FILTER_LABEL[category]) out.push({ category: FILTER_LABEL[category], partNumber: first });
    }
    if (paid.has(FILTER_SERVICE.oil) && !out.some((item) => item.category === FILTER_LABEL.oil)) {
      const oil = paid.get(FILTER_SERVICE.oil) || (parsed.oilFilters ?? []).find((item) => item?.partNumber)?.partNumber;
      if (oil) out.unshift({ category: FILTER_LABEL.oil, partNumber: oil });
    }
    // Услуга оплачена и деталь списана, а подбор эту категорию не нашёл —
    // фильтр всё равно в бланке: он реально стоит в машине.
    for (const [category, service] of Object.entries(FILTER_SERVICE)) {
      const sku = paid.get(service);
      if (sku && FILTER_LABEL[category] && !out.some((item) => item.category === FILTER_LABEL[category])) {
        out.push({ category: FILTER_LABEL[category], partNumber: sku });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Оплаченные услуги по работам одним запросом: jobId → (код услуги → артикул детали). */
async function paidServicesByJob(db: CrmDatabase, jobIds: number[]): Promise<Map<number, PaidServices>> {
  const result = new Map<number, Map<string, string>>();
  if (jobIds.length === 0) return result;
  const rows = await db.prepare(`SELECT job_id AS jobId, service_id AS serviceId, part_sku AS partSku FROM service_job_extras
      WHERE job_id IN (${jobIds.map(() => "?").join(",")})`)
    .all<{ jobId: number; serviceId: string; partSku: string | null }>(...jobIds)
    // Колонки детали или самой таблицы может не быть на базе, куда обновление
    // ещё не доехало: тогда читаем без артикулов, а не роняем историю.
    .catch(() => db.prepare(`SELECT job_id AS jobId, service_id AS serviceId, '' AS partSku FROM service_job_extras
        WHERE job_id IN (${jobIds.map(() => "?").join(",")})`)
      .all<{ jobId: number; serviceId: string; partSku: string | null }>(...jobIds).catch(() => []));
  for (const row of rows) {
    const map = result.get(Number(row.jobId)) ?? new Map<string, string>();
    map.set(String(row.serviceId), String(row.partSku ?? ""));
    result.set(Number(row.jobId), map);
  }
  return result;
}

const NO_SERVICES: PaidServices = new Map();

/**
 * Срок по одной системе — та же арифметика, что и у общего `nextService`, но
 * от последней работы именно этой системы.
 *
 * Прогноз пробега упирается в цель этой же замены: дальше это уже не оценка, а
 * выдуманные километры, из-за которых у стоящей машины загорается «просрочено».
 * Дата берётся из живого напоминания сервиса — оно уже решило, что наступит
 * раньше, километры или заводской срок; свой расчёт по среднему дневному
 * остаётся запасным вариантом, пока напоминания нет.
 */
function systemStatus(
  system: "engine" | "transmission",
  last: MobileBlank | null,
  vehicle: { mileageKm: number; estimatedDailyKm: number; mileageEstimatedAt: string },
  reminders: Array<{ system: string; scheduledAt: string }>,
): MobileSystemStatus {
  const mileageKm = Number(vehicle.mileageKm);
  const daily = Number(vehicle.estimatedDailyKm);
  const nextKm = last ? last.nextServiceKm : mileageKm + SERVICE_INTERVAL_KM[system];
  const projected = estimatedMileage({
    mileageKm, estimatedDailyKm: daily,
    estimatedAt: new Date(vehicle.mileageEstimatedAt || Date.now()), capKm: nextKm,
  });
  const remainingKm = nextKm - projected;
  const plannedAt = reminders.find((reminder) => reminder.system === system)?.scheduledAt ?? null;
  const estimatedDate = (plannedAt ? dbDateIso(plannedAt) : null)
    ?? (daily > 0 && remainingKm > 0 ? new Date(Date.now() + (remainingKm / daily) * 86_400_000).toISOString() : null);
  return {
    system,
    label: SYSTEM_TITLE[system],
    serviced: Boolean(last),
    lastDate: last?.date ?? null,
    lastMileageKm: last ? last.mileageKm : null,
    productName: last?.productName ?? "",
    viscosity: last?.viscosity ?? "",
    volumeMl: last?.volumeMl ?? 0,
    mechanicName: last?.mechanicName ?? "",
    blankId: last?.id ?? null,
    nextKm,
    remainingKm,
    estimatedDate,
    // «Просрочено» — только факт: одометр дошёл до цели или наступил назначенный
    // срок. По машине, которую ни разу не обслуживали у нас, срок не считается
    // просроченным — мы просто не знаем, когда её обслуживали в прошлый раз.
    overdue: Boolean(last) && (mileageKm >= nextKm
      || Boolean(estimatedDate && new Date(estimatedDate).getTime() <= Date.now())),
  };
}

export async function vehicleBlanks(vehicleId: number, db: CrmDatabase = getDb()): Promise<MobileBlank[]> {
  const jobRows = await db.prepare(`SELECT jr.id, jr.created_at AS createdAt, jr.system, jr.mileage_km AS mileageKm, jr.volume_ml AS volumeMl,
      jr.next_service_km AS nextServiceKm, p.name AS productName, p.viscosity, p.approvals, e.name AS mechanicName,
      j.id AS jobId, j.code AS jobCode, ji.selection_evidence AS evidence
    FROM service_job_records jr
    JOIN products p ON p.id = jr.product_id JOIN employees e ON e.id = jr.mechanic_id
    JOIN service_jobs j ON j.id = jr.job_id LEFT JOIN service_job_items ji ON ji.id = jr.item_id
    WHERE jr.vehicle_id = ? ORDER BY jr.created_at DESC, jr.id DESC`).all<Record<string, unknown>>(vehicleId);
  const paidByJob = await paidServicesByJob(db, [...new Set(jobRows.map((row) => Number(row.jobId)))]);
  const orderRows = await db.prepare(`SELECT sr.id, sr.created_at AS createdAt, sr.mileage_km AS mileageKm, sr.volume_ml AS volumeMl,
      sr.next_service_km AS nextServiceKm, p.name AS productName, p.viscosity, p.approvals, e.name AS mechanicName, o.code AS jobCode
    FROM service_records sr JOIN products p ON p.id = sr.product_id JOIN employees e ON e.id = sr.mechanic_id JOIN orders o ON o.id = sr.order_id
    WHERE sr.vehicle_id = ? ORDER BY sr.created_at DESC, sr.id DESC`).all<Record<string, unknown>>(vehicleId);
  const blanks: MobileBlank[] = [
    ...jobRows.map((row) => ({
      id: `j${row.id}`,
      number: `${row.jobCode}-${String(row.system) === "engine" ? "E" : "T"}`,
      date: dbDateIso(row.createdAt) ?? String(row.createdAt),
      system: String(row.system) as "engine" | "transmission",
      systemLabel: SYSTEM_LABEL[String(row.system)] ?? String(row.system),
      productName: String(row.productName), viscosity: String(row.viscosity ?? ""), approvals: String(row.approvals ?? ""),
      volumeMl: Number(row.volumeMl), mileageKm: Number(row.mileageKm), nextServiceKm: Number(row.nextServiceKm),
      mechanicName: String(row.mechanicName),
      filters: parseFilters(row.evidence as string | null, paidByJob.get(Number(row.jobId)) ?? NO_SERVICES), jobCode: String(row.jobCode),
    })),
    ...orderRows.map((row) => ({
      id: `o${row.id}`,
      number: `${row.jobCode}-E`,
      date: dbDateIso(row.createdAt) ?? String(row.createdAt),
      system: "engine" as const,
      systemLabel: SYSTEM_LABEL.engine,
      productName: String(row.productName), viscosity: String(row.viscosity ?? ""), approvals: String(row.approvals ?? ""),
      volumeMl: Number(row.volumeMl), mileageKm: Number(row.mileageKm), nextServiceKm: Number(row.nextServiceKm),
      mechanicName: String(row.mechanicName), filters: [], jobCode: String(row.jobCode),
    })),
  ];
  return blanks.sort((left, right) => right.date.localeCompare(left.date));
}

export async function findBlank(id: string, vehicleIds: number[], db: CrmDatabase = getDb()): Promise<(MobileBlank & { vehicle: { make: string; model: string; plate: string; year: number | null } }) | null> {
  const match = id.match(/^([jo])(\d+)$/);
  if (!match) return null;
  const table = match[1] === "j" ? "service_job_records" : "service_records";
  const row = await db.prepare(`SELECT r.vehicle_id AS vehicleId, v.make, v.model, v.plate, v.year FROM ${table} r JOIN vehicles v ON v.id = r.vehicle_id WHERE r.id = ?`).get<{ vehicleId: number; make: string; model: string; plate: string; year: number | null }>(Number(match[2]));
  if (!row || !vehicleIds.includes(Number(row.vehicleId))) return null;
  const blank = (await vehicleBlanks(Number(row.vehicleId), db)).find((item) => item.id === id);
  return blank ? { ...blank, vehicle: { make: row.make, model: row.model, plate: row.plate, year: row.year } } : null;
}

/**
 * Карточка машины для приложения и кабинета.
 *
 * `withQr` выключают для списка гаража: QR нужен только на экране самой машины,
 * а рисовать по картинке на каждую машину при каждом открытии списка — лишняя
 * работа на ровном месте.
 */
/** Дополнительная работа в истории машины: что сделали сверх замены масла. */
export type MobileExtraService = {
  label: string; createdAt: string;
  /** Что именно поставили или залили: артикул фильтра или «CWORKS Antifreeze · 4 л». */
  detail?: string;
};

export async function mobileVehicle(
  vehicleId: number,
  db: CrmDatabase = getDb(),
  withHistory = false,
  withQr = true,
): Promise<(MobileVehicle & { history?: MobileBlank[]; extras?: MobileExtraService[] }) | null> {
  const vehicle = await db.prepare(`SELECT id, vin, plate, make, model, year, color, mileage_km AS mileageKm,
      estimated_daily_km AS estimatedDailyKm, mileage_estimated_at AS mileageEstimatedAt, qr_public_id AS qrPublicId
    FROM vehicles WHERE id = ?`).get<{ id: number; vin: string; plate: string; make: string; model: string; year: number | null; color: string; mileageKm: number; estimatedDailyKm: number; mileageEstimatedAt: string; qrPublicId: string }>(vehicleId);
  if (!vehicle) return null;
  const [image, blanks, reminders, vehicleQrDataUrl, extras] = await Promise.all([
    findVehicleImage(vehicle.make, vehicle.model, vehicle.year, vehicle.color).catch(() => null),
    vehicleBlanks(vehicle.id, db),
    db.prepare(`SELECT system, target_mileage_km AS targetMileageKm, scheduled_at AS scheduledAt, status
      FROM service_reminders WHERE vehicle_id = ? AND status IN ('scheduled','ready') ORDER BY scheduled_at`).all<{ system: "engine" | "transmission"; targetMileageKm: number; scheduledAt: string; status: string }>(vehicle.id),
    withQr
      ? QRCode.toDataURL(`NNN:VEHICLE:${vehicle.qrPublicId}`, { width: 360, margin: 1, color: { dark: "#10231b", light: "#ffffff" } }).catch(() => "")
      : Promise.resolve(""),
    // Антифриз, фильтр кондиционера и прочее, что делали заодно с маслом.
    // Таблицы может не быть на базе, куда обновление ещё не доехало, — тогда
    // карточка просто покажется без этого блока.
    withHistory
      ? db.prepare(`SELECT x.label, x.created_at AS createdAt, x.part_sku AS partSku, x.fluid_volume_ml AS fluidVolumeMl, fp.name AS fluidName
          FROM service_job_extras x LEFT JOIN products fp ON fp.id = x.fluid_product_id
          WHERE x.vehicle_id = ? ORDER BY x.created_at DESC, x.id DESC LIMIT 40`)
          .all<{ label: string; createdAt: string; partSku: string | null; fluidVolumeMl: number | null; fluidName: string | null }>(vehicle.id)
          .then((rows) => rows.map((row): MobileExtraService => {
            const liters = Number(row.fluidVolumeMl ?? 0);
            const detail = row.partSku
              ? String(row.partSku)
              : liters > 0 && row.fluidName ? `${row.fluidName} · ${(liters / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л` : "";
            return detail ? { label: row.label, createdAt: row.createdAt, detail } : { label: row.label, createdAt: row.createdAt };
          }))
          // База без колонок детали или жидкости — список без подробностей.
          .catch(() => db.prepare(`SELECT label, created_at AS createdAt FROM service_job_extras
              WHERE vehicle_id = ? ORDER BY created_at DESC, id DESC LIMIT 40`)
            .all<MobileExtraService>(vehicle.id).catch(() => []))
      : Promise.resolve([]),
  ]);
  const lastService = blanks[0] ?? null;
  // Срок следующей замены считаем по последней работе с ДВИГАТЕЛЕМ. Раньше
  // брали просто самый свежий бланк: после замены масла в коробке (интервал
  // 20 000 км против 5 000 у мотора) карточка обещала клиенту, что с
  // двигателем можно ездить ещё вчетверо дольше.
  const lastEngineService = blanks.find((blank) => blank.system === "engine") ?? null;
  const nextKm = lastEngineService ? lastEngineService.nextServiceKm : Number(vehicle.mileageKm) + SERVICE_INTERVAL_KM.engine;
  // Прогноз не уходит дальше цели следующей замены: дальше это уже не оценка
  // пробега, а выдуманные километры, из-за которых клиент видит «просрочено»
  // на машине, которая стоит.
  const projectedMileageKm = estimatedMileage({
    mileageKm: Number(vehicle.mileageKm), estimatedDailyKm: Number(vehicle.estimatedDailyKm),
    estimatedAt: new Date(vehicle.mileageEstimatedAt || Date.now()), capKm: nextKm,
  });
  const remainingKm = nextKm - projectedMileageKm;
  const daily = Number(vehicle.estimatedDailyKm);
  // Дата берётся из живого напоминания: сервис уже посчитал, что наступит
  // раньше — километры или заводской срок. Считать её здесь заново значило бы
  // показывать клиенту 2054 год на машине, которая стоит в гараже.
  const plannedAt = reminders.find((reminder) => reminder.system === "engine")?.scheduledAt
    ?? reminders[0]?.scheduledAt ?? null;
  const estimatedDate = (plannedAt ? dbDateIso(plannedAt) : null)
    ?? (daily > 0 && remainingKm > 0 ? new Date(Date.now() + (remainingKm / daily) * 86_400_000).toISOString() : null);
  // «Просрочено» — это факт, а не оценка: либо одометр действительно дошёл до
  // цели, либо наступил срок, который сервис назначил. Иначе машина краснеет
  // просто потому, что владелец давно не заходил в приложение.
  const overdue = Number(vehicle.mileageKm) >= nextKm
    || Boolean(estimatedDate && new Date(estimatedDate).getTime() <= Date.now());
  return {
    id: vehicle.id, make: vehicle.make, model: vehicle.model, year: vehicle.year, plate: vehicle.plate, color: vehicle.color, vin: vehicle.vin,
    mileageKm: Number(vehicle.mileageKm), projectedMileageKm, estimatedDailyKm: daily,
    image: image ? { url: image.imageUrl, author: image.author, license: image.licenseName, sourceUrl: image.sourcePageUrl, confidence: image.matchConfidence } : null,
    lastService,
    nextService: { km: nextKm, remainingKm, estimatedDate, overdue },
    systems: SERVICE_SYSTEMS.map((system) => systemStatus(
      system,
      blanks.find((blank) => blank.system === system) ?? null,
      { mileageKm: Number(vehicle.mileageKm), estimatedDailyKm: daily, mileageEstimatedAt: vehicle.mileageEstimatedAt },
      reminders,
    )),
    reminders,
    vehicleQrDataUrl,
    ...(withHistory ? { history: blanks, extras } : {}),
  };
}

/**
 * Последняя замена по каждой системе каждой машины — одним запросом.
 *
 * Нужна для списка гаража: раньше он собирался по машине за раз, и у клиента
 * с сотней автомобилей выходили сотни запросов. Оконная функция есть и в
 * SQLite, и в Postgres, поэтому запрос общий.
 */
async function latestServicePerVehicle(vehicleIds: number[], db: CrmDatabase): Promise<Map<number, MobileBlank[]>> {
  if (!vehicleIds.length) return new Map();
  const holes = vehicleIds.map(() => "?").join(",");
  const rows = await db.prepare(`SELECT * FROM (
      SELECT ranked.*, ROW_NUMBER() OVER (PARTITION BY ranked.vehicleId, ranked.system ORDER BY ranked.createdAt DESC, ranked.id DESC) AS rn
      FROM (
        SELECT jr.vehicle_id AS vehicleId, jr.id, 'j' AS kind, jr.created_at AS createdAt, jr.system,
          jr.mileage_km AS mileageKm, jr.volume_ml AS volumeMl, jr.next_service_km AS nextServiceKm,
          p.name AS productName, p.viscosity, p.approvals, e.name AS mechanicName, j.code AS jobCode,
          j.id AS jobId, ji.selection_evidence AS evidence
        FROM service_job_records jr
        JOIN products p ON p.id = jr.product_id JOIN employees e ON e.id = jr.mechanic_id
        JOIN service_jobs j ON j.id = jr.job_id LEFT JOIN service_job_items ji ON ji.id = jr.item_id
        WHERE jr.vehicle_id IN (${holes})
        UNION ALL
        SELECT sr.vehicle_id AS vehicleId, sr.id, 'o' AS kind, sr.created_at AS createdAt, 'engine' AS system,
          sr.mileage_km AS mileageKm, sr.volume_ml AS volumeMl, sr.next_service_km AS nextServiceKm,
          p.name AS productName, p.viscosity, p.approvals, e.name AS mechanicName, o.code AS jobCode,
          NULL AS jobId, NULL AS evidence
        FROM service_records sr
        JOIN products p ON p.id = sr.product_id JOIN employees e ON e.id = sr.mechanic_id
        JOIN orders o ON o.id = sr.order_id
        WHERE sr.vehicle_id IN (${holes})
      ) AS ranked
    ) AS numbered WHERE rn = 1`).all<Record<string, unknown>>(...vehicleIds, ...vehicleIds);
  const latestPaid = await paidServicesByJob(db, [...new Set(rows.map((row) => Number(row.jobId)).filter((id) => id > 0))]);

  // По записи на систему: масло в двигателе и масло в коробке живут по разным
  // срокам, и одна общая «последняя замена» на машину эти сроки путала.
  const latest = new Map<number, MobileBlank[]>();
  for (const row of rows) {
    const system = String(row.system) as "engine" | "transmission";
    const forVehicle = latest.get(Number(row.vehicleId)) ?? [];
    forVehicle.push({
      id: `${String(row.kind)}${row.id}`,
      number: `${String(row.jobCode)}-${system === "engine" ? "E" : "T"}`,
      date: dbDateIso(row.createdAt) ?? String(row.createdAt),
      system,
      systemLabel: SYSTEM_LABEL[system] ?? system,
      productName: String(row.productName), viscosity: String(row.viscosity ?? ""), approvals: String(row.approvals ?? ""),
      volumeMl: Number(row.volumeMl), mileageKm: Number(row.mileageKm), nextServiceKm: Number(row.nextServiceKm),
      mechanicName: String(row.mechanicName),
      filters: row.evidence ? parseFilters(row.evidence as string, latestPaid.get(Number(row.jobId)) ?? NO_SERVICES) : [],
      jobCode: String(row.jobCode),
    });
    latest.set(Number(row.vehicleId), forVehicle);
  }
  return latest;
}

/**
 * Список машин для гаража — четыре запроса на весь список, сколько бы машин в
 * нём ни было. QR не рисуем (он нужен только в карточке машины), фото берём из
 * уже сохранённого кэша и в сеть за ним не ходим: список открывают часто.
 */
export async function mobileVehicleList(vehicleIds: number[], db: CrmDatabase = getDb()): Promise<MobileVehicle[]> {
  if (!vehicleIds.length) return [];
  const holes = vehicleIds.map(() => "?").join(",");
  const vehicles = await db.prepare(`SELECT id, vin, plate, make, model, year, color, mileage_km AS mileageKm,
      estimated_daily_km AS estimatedDailyKm, mileage_estimated_at AS mileageEstimatedAt
    FROM vehicles WHERE id IN (${holes}) ORDER BY id`)
    .all<{ id: number; vin: string; plate: string; make: string; model: string; year: number | null; color: string; mileageKm: number; estimatedDailyKm: number; mileageEstimatedAt: string }>(...vehicleIds);
  if (!vehicles.length) return [];

  const ids = vehicles.map((vehicle) => vehicle.id);
  const idHoles = ids.map(() => "?").join(",");
  const [latest, reminderRows, images] = await Promise.all([
    latestServicePerVehicle(ids, db),
    db.prepare(`SELECT vehicle_id AS vehicleId, system, target_mileage_km AS targetMileageKm, scheduled_at AS scheduledAt, status
      FROM service_reminders WHERE vehicle_id IN (${idHoles}) AND status IN ('scheduled','ready') ORDER BY scheduled_at`)
      .all<{ vehicleId: number; system: "engine" | "transmission"; targetMileageKm: number; scheduledAt: string; status: string }>(...ids),
    cachedVehicleImages(vehicles.map((vehicle) => vehicleImageKey(vehicle.make, vehicle.model, vehicle.year, vehicle.color)), db),
  ]);

  const remindersByVehicle = new Map<number, Array<{ system: "engine" | "transmission"; targetMileageKm: number; scheduledAt: string; status: string }>>();
  for (const row of reminderRows) {
    const list = remindersByVehicle.get(Number(row.vehicleId)) ?? [];
    list.push({ system: row.system, targetMileageKm: Number(row.targetMileageKm), scheduledAt: row.scheduledAt, status: row.status });
    remindersByVehicle.set(Number(row.vehicleId), list);
  }

  return vehicles.map((vehicle) => {
    const services = latest.get(vehicle.id) ?? [];
    const lastService = services.slice().sort((left, right) => right.date.localeCompare(left.date))[0] ?? null;
    // Та же поправка, что и в карточке машины: срок считаем по двигателю, а не
    // по последней работе любой системы.
    const lastEngineService = services.find((blank) => blank.system === "engine") ?? null;
    const nextKm = lastEngineService ? lastEngineService.nextServiceKm : Number(vehicle.mileageKm) + SERVICE_INTERVAL_KM.engine;
    const projectedMileageKm = estimatedMileage({
      mileageKm: Number(vehicle.mileageKm),
      estimatedDailyKm: Number(vehicle.estimatedDailyKm),
      estimatedAt: new Date(vehicle.mileageEstimatedAt || Date.now()),
      capKm: nextKm,
    });
    const remainingKm = nextKm - projectedMileageKm;
    const daily = Number(vehicle.estimatedDailyKm);
    const vehicleReminders = remindersByVehicle.get(vehicle.id) ?? [];
    // Та же дата, что и в напоминании сервиса: по километрам или по сроку —
    // смотря что наступит раньше.
    const plannedAt = vehicleReminders.find((reminder) => reminder.system === "engine")?.scheduledAt
      ?? vehicleReminders[0]?.scheduledAt ?? null;
    const plannedDate = (plannedAt ? dbDateIso(plannedAt) : null)
      ?? (daily > 0 && nextKm - projectedMileageKm > 0 ? new Date(Date.now() + ((nextKm - projectedMileageKm) / daily) * 86_400_000).toISOString() : null);
    const image = images.get(vehicleImageKey(vehicle.make, vehicle.model, vehicle.year, vehicle.color)) ?? null;
    return {
      id: vehicle.id, make: vehicle.make, model: vehicle.model, year: vehicle.year, plate: vehicle.plate,
      color: vehicle.color, vin: vehicle.vin,
      mileageKm: Number(vehicle.mileageKm), projectedMileageKm, estimatedDailyKm: daily,
      image: image ? { url: image.imageUrl, author: image.author, license: image.licenseName, sourceUrl: image.sourcePageUrl, confidence: image.matchConfidence } : null,
      lastService,
      nextService: {
        km: nextKm,
        remainingKm,
        estimatedDate: plannedDate,
        overdue: Number(vehicle.mileageKm) >= nextKm
          || Boolean(plannedDate && new Date(plannedDate).getTime() <= Date.now()),
      },
      systems: SERVICE_SYSTEMS.map((system) => systemStatus(
        system,
        services.find((blank) => blank.system === system) ?? null,
        { mileageKm: Number(vehicle.mileageKm), estimatedDailyKm: daily, mileageEstimatedAt: vehicle.mileageEstimatedAt },
        vehicleReminders,
      )),
      reminders: vehicleReminders,
      vehicleQrDataUrl: "",
    };
  });
}
