import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { parseJobFilters, type JobServiceFilters } from "@/lib/job-filters.server";
import { dbDateIso } from "@/lib/mobile-dates";
import { compactPlate, cyrillicPlate, normalizePlate } from "@/lib/plate";
import { phoneSearchSuffix } from "@/lib/phone";
import { ARCHIVE_PHONE } from "@/lib/vehicle-release.server";
import { refundsByJob } from "@/lib/payment-refunds.server";
import { inspectionsByJob, recommendationOutcomes, type RecommendationOutcome } from "@/lib/job-inspections.server";
import { inspectionRecommendations, type InspectionEntry } from "@/lib/inspection-checklist";

type CustomerRow = { id: number; name: string; phone: string };

/**
 * Поиск клиента на повторный визит.
 *
 * Менеджеру за стойкой удобнее всего то, что видно прямо сейчас: госномер на
 * машине, имя в разговоре, ИИН в удостоверении. Телефона человек может не
 * помнить («регистрировался на жену»), поэтому ищем по всему сразу и
 * возвращаем список, если совпало несколько.
 */
export async function findCustomers(db: CrmDatabase, raw: string): Promise<CustomerRow[]> {
  const query = raw.trim();
  const digits = query.replace(/\D/g, "");
  const found = new Map<number, CustomerRow>();
  const add = (rows: CustomerRow[]) => { for (const row of rows) if (!found.has(row.id)) found.set(row.id, row); };

  // Запросы друг от друга не зависят, поэтому уходят в базу разом. По очереди
  // менеджер у стойки ждал сумму всех задержек сети — на каждый ввод номера до
  // шести обращений подряд. Порядок add() ниже остаётся прежним: он задаёт
  // приоритет в выдаче, когда совпадений больше двадцати пяти.

  // Телефон: полный номер или последние цифры.
  const suffix = phoneSearchSuffix(query) || digits.slice(-8);
  const byPhone = digits.length >= 6
    ? db.prepare(`SELECT id, name, phone FROM customers
      WHERE replace(replace(replace(replace(replace(phone, '+', ''), ' ', ''), '-', ''), '(', ''), ')', '') LIKE ?
      ORDER BY id LIMIT 25`).all<CustomerRow>(`%${suffix}`)
    : null;
  // ИИН аккаунта приложения — карточка находится через client_accounts.
  const byIin = digits.length === 12
    ? db.prepare(`SELECT c.id, c.name, c.phone FROM customers c
      JOIN client_accounts a ON a.customer_id = c.id WHERE a.iin = ? LIMIT 5`).all<CustomerRow>(digits)
    : null;
  // Госномер: сравниваем без пробелов и дефисов, как его и пишут по-разному.
  // Три написания: латинское (так номер хранится теперь), как ввели и
  // кириллическое (старые записи, набранные кириллицей) — иначе «777 АВС 02»
  // не находился ни так, ни так.
  const plate = normalizePlate(query);
  const rawPlate = compactPlate(query);
  const cyrPlate = cyrillicPlate(query);
  const byPlate = plate.length >= 4
    ? db.prepare(`SELECT DISTINCT c.id, c.name, c.phone FROM customers c JOIN vehicles v ON v.customer_id = c.id
      WHERE replace(replace(replace(upper(v.plate), ' ', ''), '-', ''), '_', '') LIKE ?
         OR replace(replace(replace(upper(v.plate), ' ', ''), '-', ''), '_', '') LIKE ?
         OR replace(replace(replace(upper(v.plate), ' ', ''), '-', ''), '_', '') LIKE ?
      ORDER BY c.id LIMIT 25`).all<CustomerRow>(`%${plate}%`, `%${rawPlate}%`, `%${cyrPlate}%`)
    : null;
  // VIN — целиком или последние знаки.
  const byVin = query.length >= 5 && /^[A-Za-z0-9]+$/.test(query)
    ? db.prepare(`SELECT DISTINCT c.id, c.name, c.phone FROM customers c JOIN vehicles v ON v.customer_id = c.id
      WHERE upper(v.vin) LIKE ? ORDER BY c.id LIMIT 25`).all<CustomerRow>(`%${query.toUpperCase()}%`)
    : null;
  // Имя — по подстроке, чтобы находилось и по фамилии.
  //
  // В SQLite lower() и LIKE работают без учёта регистра только для латиницы:
  // «Клиент» и «клиент» для неё разные слова. Поэтому там перебираем варианты
  // написания, а в Postgres достаточно обычного lower().
  let byName: Promise<CustomerRow[]> | null = null;
  if (query.length >= 2 && /\p{L}/u.test(query)) {
    if (db.dialect === "postgres") {
      byName = db.prepare("SELECT id, name, phone FROM customers WHERE lower(name) LIKE lower(?) ORDER BY id LIMIT 25")
        .all<CustomerRow>(`%${query}%`);
    } else {
      const capitalized = query.charAt(0).toUpperCase() + query.slice(1).toLowerCase();
      const variants = [...new Set([query, query.toLowerCase(), query.toUpperCase(), capitalized])];
      const where = variants.map(() => "name LIKE ?").join(" OR ");
      byName = db.prepare(`SELECT id, name, phone FROM customers WHERE ${where} ORDER BY id LIMIT 25`)
        .all<CustomerRow>(...variants.map((variant) => `%${variant}%`));
    }
  }
  // Служебная карточка «Бывшие владельцы» в выдачу не попадает: оформлять на
  // неё заказ нельзя, а в списке она сбивает менеджера с толку — под ней
  // числятся все проданные машины сервиса.
  //
  // Колонка merged_into_id добавляется на лету, и на окружении, где её ещё нет,
  // пустой список объединённых карточек — правильный ответ, а не отказ поиска.
  const mergedQuery = db.prepare("SELECT id FROM customers WHERE merged_into_id IS NOT NULL")
    .all<{ id: number }>().catch(() => [] as Array<{ id: number }>);

  const [phoneRows, iinRows, plateRows, vinRows, nameRows, mergedRows] =
    await Promise.all([byPhone, byIin, byPlate, byVin, byName, mergedQuery]);
  if (phoneRows) add(phoneRows);
  if (iinRows) add(iinRows);
  if (plateRows) add(plateRows);
  if (vinRows) add(vinRows);
  if (nameRows) add(nameRows);

  // Двадцать пять вариантов на выбор: на базе в тысячи клиентов одной
  // распространённой фамилии легко набирается больше десяти.
  const mergedIds = new Set(mergedRows.map((row) => Number(row.id)));
  return [...found.values()]
    .filter((row) => row.phone !== ARCHIVE_PHONE && !mergedIds.has(row.id))
    .slice(0, 25);
}

/**
 * Раздел «Клиенты» у менеджера.
 *
 * Приёмка ищет клиента, чтобы оформить на него заказ, и отдаёт ровно то, что
 * нужно для формы. А спрашивают на стойке другое: «кто это звонил», «когда мы
 * им меняли», «что заливали в прошлый раз». Раньше на такой вопрос менеджер
 * шёл в приёмку, выбирал клиента и читал историю боком — через форму нового
 * заказа. Здесь то же самое лежит отдельно: сначала короткий список совпадений,
 * потом карточка одного клиента со всеми его машинами и визитами.
 *
 * Поиск и карточка разнесены намеренно. Менеджер печатает по букве, и если бы
 * каждый ввод тянул полную историю двадцати клиентов, стойка стояла бы колом:
 * история — это четыре запроса на клиента. Список отдаёт только то, что видно
 * в строке результата.
 */

const SCOPE_LABEL: Record<string, string> = {
  engine: "Масло двигателя",
  transmission: "Масло коробки",
  both: "Двигатель и коробка",
  filters: "Только фильтры",
};
const SYSTEM_LABEL: Record<string, string> = { engine: "Двигатель", transmission: "Коробка" };
const FILTER_LABEL: Record<string, string> = {
  oil: "Масляный", air: "Воздушный", cabin: "Салонный", fuel: "Топливный", transmission: "Фильтр коробки",
};

export type CustomerHit = {
  id: number;
  name: string;
  phone: string;
  /** Госномера — по ним менеджер узнаёт клиента быстрее, чем по фамилии. */
  plates: string[];
  vehicles: number;
  lastVisitAt: string | null;
};

export type CustomerVisitItem = {
  system: "engine" | "transmission";
  systemLabel: string;
  /** Масло, которое залили: по нему клиенту предлагают канистру на долив. */
  productId: number | null;
  productName: string;
  viscosity: string;
  volumeMl: number;
  nextServiceKm: number | null;
};

export type CustomerVisit = {
  id: string;
  code: string;
  /** ready / in_progress — машина в сервисе прямо сейчас, это тоже часть истории. */
  status: string;
  date: string | null;
  scope: string;
  scopeLabel: string;
  mileageKm: number;
  mechanicName: string;
  amountTiyn: number | null;
  /** Номер работы в базе — по нему менеджер оформляет возврат из карточки. */
  jobId?: number;
  /** Сколько по этой работе уже вернули клиенту. */
  refundedTiyn?: number;
  /** Что механик заметил при осмотре и советует сделать. */
  recommendations?: InspectionEntry[];
  /** Что стойка сделала с рекомендацией: предложили, клиент отказался, записан. */
  recommendationOutcome?: RecommendationOutcome | null;
  items: CustomerVisitItem[];
  filters: Array<{ category: string; partNumber: string }>;
  extras: string[];
};

export type CustomerVehicleCard = {
  id: number;
  vin: string;
  plate: string;
  make: string;
  model: string;
  year: number | null;
  color: string;
  mileageKm: number;
  visits: CustomerVisit[];
};

export type CustomerCard = {
  id: number;
  name: string;
  phone: string;
  hasCabinet: boolean;
  cabinetLogin: string;
  /** ИИН целиком менеджеру не нужен: по хвосту он сверяет удостоверение, и только. */
  iinTail: string;
  vehicles: CustomerVehicleCard[];
};

/** Сколько визитов держим в карточке: дальше менеджер уже листает ради интереса. */
const VISITS_PER_CUSTOMER = 60;

/**
 * Список совпадений для раздела «Клиенты»: строка поиска → кого нашли.
 *
 * Двадцать карточек — предел выдачи. Больше на экран всё равно не помещается,
 * а менеджер в этот момент уточняет запрос, а не читает список до конца.
 */
export async function searchCustomerCards(db: CrmDatabase, raw: string, limit = 20): Promise<CustomerHit[]> {
  const matches = (await findCustomers(db, raw)).slice(0, limit);
  return customerCards(db, matches);
}

/**
 * Кто приезжал последним — без всякого запроса.
 *
 * Менеджер открывает раздел «Клиенты», чтобы посмотреть, кто у нас был, а не
 * чтобы сразу что-то искать. Пустой экран с одной строкой поиска он читает как
 * «клиентов нет»: именно так и случилось у владельца — работа закрыта, клиент
 * в базе, а раздел пустой, потому что он ничего не набрал.
 *
 * Порядок — по дате последнего визита: сегодняшние сверху.
 */
export async function recentCustomerCards(db: CrmDatabase, limit = 20): Promise<CustomerHit[]> {
  const rows = await db.prepare(`SELECT c.id, c.name, c.phone
    FROM customers c
    LEFT JOIN (SELECT customer_id, MAX(created_at) AS last_at FROM service_jobs GROUP BY customer_id) j
      ON j.customer_id = c.id
    WHERE c.merged_into_id IS NULL AND c.phone <> ?
    ORDER BY j.last_at DESC NULLS LAST, c.id DESC
    LIMIT ?`).all<CustomerRow>(ARCHIVE_PHONE, limit)
    // Колонка merged_into_id добавляется на лету, а NULLS LAST понимает не
    // всякий диалект: на старой схеме отдаём просто свежие карточки.
    .catch(() => db.prepare("SELECT id, name, phone FROM customers ORDER BY id DESC LIMIT ?")
      .all<CustomerRow>(limit));
  return customerCards(db, rows.filter((row) => row.phone !== ARCHIVE_PHONE));
}

/** Дособрать карточки: госномера, число машин, дата последнего визита. */
async function customerCards(db: CrmDatabase, matches: CustomerRow[]): Promise<CustomerHit[]> {
  if (!matches.length) return [];
  const ids = matches.map((row) => row.id);
  const holes = ids.map(() => "?").join(",");
  // Госномера, счётчик машин и дата последнего визита — три независимых
  // запроса, поэтому уходят разом. Легаси-заказы спрашиваем отдельно: часть
  // истории сервиса до перехода на работы лежит только там.
  type VisitDateRow = { customerId: number; lastAt: unknown };
  const [vehicleRows, jobDates, orderDates] = await Promise.all([
    db.prepare(`SELECT id, customer_id AS customerId, plate FROM vehicles
      WHERE customer_id IN (${holes}) ORDER BY created_at DESC, id DESC`)
      .all<{ id: number; customerId: number; plate: string }>(...ids),
    db.prepare(`SELECT customer_id AS customerId, MAX(completed_at) AS lastAt FROM service_jobs
      WHERE customer_id IN (${holes}) AND status = 'completed' GROUP BY customer_id`)
      .all<VisitDateRow>(...ids).catch(() => [] as VisitDateRow[]),
    db.prepare(`SELECT customer_id AS customerId, MAX(completed_at) AS lastAt FROM orders
      WHERE customer_id IN (${holes}) AND completed_at IS NOT NULL GROUP BY customer_id`)
      .all<VisitDateRow>(...ids).catch(() => [] as VisitDateRow[]),
  ]);

  const lastVisit = new Map<number, string>();
  for (const row of [...jobDates, ...orderDates]) {
    const iso = dbDateIso(row.lastAt);
    if (!iso) continue;
    const current = lastVisit.get(Number(row.customerId));
    if (!current || current < iso) lastVisit.set(Number(row.customerId), iso);
  }

  return matches.map((row) => {
    const own = vehicleRows.filter((vehicle) => Number(vehicle.customerId) === row.id);
    return {
      id: row.id,
      name: row.name,
      phone: row.phone,
      plates: own.map((vehicle) => vehicle.plate).filter(Boolean).slice(0, 4),
      vehicles: own.length,
      lastVisitAt: lastVisit.get(row.id) ?? null,
    };
  });
}

/**
 * Карточка одного клиента: машины и что мы с ними делали.
 *
 * История собирается по работам (`service_jobs`) и по старым заказам
 * (`orders`) — до перехода на работы сервис писал замены туда, и выкинуть их
 * из истории значило бы сказать постоянному клиенту, что он у нас впервые.
 */
export async function customerCard(db: CrmDatabase, customerId: number): Promise<CustomerCard | null> {
  const customer = await db.prepare("SELECT id, name, phone FROM customers WHERE id = ?")
    .get<CustomerRow>(customerId);
  if (!customer) return null;

  const vehicles = await db.prepare(`SELECT id, vin, plate, make, model, year, color,
      COALESCE((SELECT mileage_km FROM mileage_readings WHERE vehicle_id = v.id AND corrected_at IS NULL
        ORDER BY created_at DESC, id DESC LIMIT 1), mileage_km) AS mileageKm
    FROM vehicles v WHERE customer_id = ? ORDER BY created_at DESC, id DESC`)
    .all<{ id: number; vin: string; plate: string; make: string; model: string; year: number | null; color: string; mileageKm: number }>(customerId);

  // Кабинет ищем по customer_id без оглядки на подтверждение связки — тем же
  // запросом, каким его проверяет приёмка. Менеджеру важно знать, заведён ли у
  // человека вход вообще, иначе он отправит второе приглашение поверх первого.
  //
  // Колонка login заводится на лету вместе с приглашениями. Там, где её ещё
  // нет, спрашиваем без неё: «кабинета нет» на живом кабинете — худший из
  // ответов, менеджер отправит приглашение, которое не выпишется.
  const accountRow = await db.prepare(`SELECT COALESCE(login, '') AS login, COALESCE(iin, '') AS iin
    FROM client_accounts WHERE customer_id = ? AND customer_link_status = 'confirmed' ORDER BY id LIMIT 1`)
    .get<{ login: string; iin: string }>(customerId)
    .catch(() => db.prepare("SELECT '' AS login, COALESCE(iin, '') AS iin FROM client_accounts WHERE customer_id = ? ORDER BY id LIMIT 1")
      .get<{ login: string; iin: string }>(customerId).catch(() => null));

  const card: CustomerCard = {
    id: customer.id,
    name: customer.name,
    phone: customer.phone,
    hasCabinet: Boolean(accountRow),
    cabinetLogin: accountRow?.login ?? "",
    iinTail: (accountRow?.iin ?? "").slice(-4),
    vehicles: vehicles.map((vehicle) => ({
      id: Number(vehicle.id), vin: vehicle.vin, plate: vehicle.plate, make: vehicle.make, model: vehicle.model,
      year: vehicle.year === null ? null : Number(vehicle.year), color: vehicle.color,
      mileageKm: Number(vehicle.mileageKm ?? 0), visits: [],
    })),
  };
  if (!card.vehicles.length) return card;

  const vehicleIds = card.vehicles.map((vehicle) => vehicle.id);
  const vehicleHoles = vehicleIds.map(() => "?").join(",");
  // Отменённые заказы в историю не идут: там не было ни работы, ни денег.
  // Незакрытые, наоборот, нужны — «машина у нас прямо сейчас» тоже ответ на
  // вопрос менеджера.
  const jobs = await db.prepare(`SELECT j.id, j.code, j.vehicle_id AS vehicleId, j.status, j.service_scope AS scope,
      j.initial_mileage_km AS initialMileageKm, COALESCE(j.completed_at, j.created_at) AS visitedAt,
      e.name AS mechanicName, p.amount_tiyn AS amountTiyn
    FROM service_jobs j
    -- Открытая работа может стоять без механика: на приёмке его не выбрали,
    -- назначат в очереди. Внутреннее соединение прятало бы такой визит из
    -- карточки клиента целиком, хотя машина уже в сервисе.
    LEFT JOIN employees e ON e.id = j.mechanic_id
    LEFT JOIN manager_payments p ON p.id = j.payment_id
    WHERE j.vehicle_id IN (${vehicleHoles}) AND j.status <> 'cancelled'
    ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.id DESC LIMIT ${VISITS_PER_CUSTOMER}`)
    .all<{ id: number; code: string; vehicleId: number; status: string; scope: string; initialMileageKm: number; visitedAt: unknown; mechanicName: string; amountTiyn: number | null }>(...vehicleIds);

  const jobIds = jobs.map((job) => Number(job.id));
  const jobHoles = jobIds.map(() => "?").join(",");
  type RecordRow = { jobId: number; system: "engine" | "transmission"; mileageKm: number; volumeMl: number; nextServiceKm: number; productId: number; productName: string; viscosity: string; evidence: string };
  type ExtraRow = { jobId: number; label: string };
  type JobFilterRow = { jobId: number; serviceFilters: string };
  type LegacyRow = { id: number; vehicleId: number; mileageKm: number; volumeMl: number; nextServiceKm: number; code: string; amountTiyn: number | null; visitedAt: unknown; productName: string; viscosity: string; mechanicName: string };
  const [records, extras, jobFilterRows, legacy] = await Promise.all([
    jobIds.length
      ? db.prepare(`SELECT r.job_id AS jobId, r.system, r.mileage_km AS mileageKm, r.volume_ml AS volumeMl,
          r.next_service_km AS nextServiceKm, r.product_id AS productId, pr.name AS productName, pr.viscosity,
          COALESCE(ji.selection_evidence, '') AS evidence
        FROM service_job_records r
        JOIN products pr ON pr.id = r.product_id
        LEFT JOIN service_job_items ji ON ji.id = r.item_id
        WHERE r.job_id IN (${jobHoles})
        ORDER BY CASE r.system WHEN 'engine' THEN 0 ELSE 1 END`)
        .all<RecordRow>(...jobIds)
      : Promise.resolve([] as RecordRow[]),
    // Антифриз, фильтр салона и прочее «заодно». Таблица заводится на лету —
    // на базе, куда обновление ещё не доехало, карточка просто обойдётся без
    // этой строки, а не откажет целиком.
    jobIds.length
      ? db.prepare(`SELECT job_id AS jobId, label FROM service_job_extras WHERE job_id IN (${jobHoles})`)
        .all<ExtraRow>(...jobIds).catch(() => [] as ExtraRow[])
      : Promise.resolve([] as ExtraRow[]),
    // Артикулы фильтров лежат на самой работе: у заказа «только фильтры»
    // позиций масла нет вовсе. Колонка добавляется на лету — та же оговорка.
    jobIds.length
      ? db.prepare(`SELECT id AS jobId, service_filters AS serviceFilters FROM service_jobs WHERE id IN (${jobHoles})`)
        .all<JobFilterRow>(...jobIds).catch(() => [] as JobFilterRow[])
      : Promise.resolve([] as JobFilterRow[]),
    db.prepare(`SELECT sr.id, sr.vehicle_id AS vehicleId, sr.mileage_km AS mileageKm, sr.volume_ml AS volumeMl,
        sr.next_service_km AS nextServiceKm, o.code, o.amount_tiyn AS amountTiyn,
        COALESCE(o.completed_at, o.created_at) AS visitedAt,
        pr.name AS productName, pr.viscosity, e.name AS mechanicName
      FROM service_records sr
      JOIN orders o ON o.id = sr.order_id
      JOIN products pr ON pr.id = sr.product_id
      JOIN employees e ON e.id = sr.mechanic_id
      WHERE sr.vehicle_id IN (${vehicleHoles})
      ORDER BY sr.created_at DESC, sr.id DESC LIMIT ${VISITS_PER_CUSTOMER}`)
      .all<LegacyRow>(...vehicleIds)
      .catch(() => [] as LegacyRow[]),
  ]);

  const filtersByJob = new Map(jobFilterRows.map((row) => [Number(row.jobId), parseJobFilters(row.serviceFilters)]));
  const refunds = await refundsByJob(db, jobIds);
  const inspections = await inspectionsByJob(db, jobIds);
  const outcomes = await recommendationOutcomes(db, jobIds).catch(() => new Map<number, { outcome: RecommendationOutcome; at: string }>());
  const byVehicle = new Map(card.vehicles.map((vehicle) => [vehicle.id, vehicle]));

  for (const job of jobs) {
    const vehicle = byVehicle.get(Number(job.vehicleId));
    if (!vehicle) continue;
    const own = records.filter((record) => Number(record.jobId) === Number(job.id));
    // Артикулы берём с работы, а если её колонки нет — из позиции масла, как
    // это делает электронный бланк в кабинете клиента.
    const filters = jobFilters(filtersByJob.get(Number(job.id)) ?? {}, own.map((record) => record.evidence));
    vehicle.visits.push({
      id: `j${job.id}`,
      code: job.code,
      status: job.status,
      date: dbDateIso(job.visitedAt),
      scope: job.scope,
      scopeLabel: SCOPE_LABEL[job.scope] ?? job.scope,
      // У работы «только фильтры» позиций масла нет — пробег берём с заказа.
      mileageKm: Number(own[0]?.mileageKm ?? job.initialMileageKm ?? 0),
      mechanicName: job.mechanicName,
      amountTiyn: job.amountTiyn === null || job.amountTiyn === undefined ? null : Number(job.amountTiyn),
      jobId: Number(job.id),
      refundedTiyn: refunds.get(Number(job.id))?.refundedTiyn ?? 0,
      recommendations: inspectionRecommendations(inspections.get(Number(job.id)) ?? []),
      recommendationOutcome: outcomes.get(Number(job.id))?.outcome ?? null,
      items: own.map((record) => ({
        system: record.system,
        systemLabel: SYSTEM_LABEL[record.system] ?? record.system,
        productId: Number(record.productId) || null,
        productName: record.productName,
        viscosity: record.viscosity ?? "",
        volumeMl: Number(record.volumeMl),
        nextServiceKm: Number(record.nextServiceKm) || null,
      })),
      filters,
      extras: extras.filter((extra) => Number(extra.jobId) === Number(job.id)).map((extra) => extra.label),
    });
  }

  for (const row of legacy) {
    const vehicle = byVehicle.get(Number(row.vehicleId));
    if (!vehicle) continue;
    vehicle.visits.push({
      id: `o${row.id}`,
      code: row.code,
      status: "completed",
      date: dbDateIso(row.visitedAt),
      scope: "engine",
      scopeLabel: SCOPE_LABEL.engine,
      mileageKm: Number(row.mileageKm ?? 0),
      mechanicName: row.mechanicName,
      amountTiyn: row.amountTiyn === null || row.amountTiyn === undefined ? null : Number(row.amountTiyn),
      items: [{
        system: "engine", systemLabel: SYSTEM_LABEL.engine, productId: null, productName: row.productName,
        viscosity: row.viscosity ?? "", volumeMl: Number(row.volumeMl), nextServiceKm: Number(row.nextServiceKm) || null,
      }],
      filters: [],
      extras: [],
    });
  }

  for (const vehicle of card.vehicles) {
    // Свежее сверху. У незакрытой работы даты завершения ещё нет, поэтому в
    // запросе взята дата приёмки: машина, которая стоит у нас прямо сейчас,
    // так и остаётся первой строкой истории.
    vehicle.visits.sort((left, right) => (right.date ?? "").localeCompare(left.date ?? ""));
  }
  return card;
}

/** Артикулы фильтров одной работы: сначала с самой работы, потом из позиции масла. */
function jobFilters(fromJob: JobServiceFilters, evidences: string[]): Array<{ category: string; partNumber: string }> {
  const out = new Map<string, string>();
  for (const [category, items] of Object.entries(fromJob)) {
    const partNumber = (items ?? []).find((item) => item?.partNumber)?.partNumber;
    if (partNumber && FILTER_LABEL[category]) out.set(FILTER_LABEL[category], partNumber);
  }
  for (const evidence of evidences) {
    if (!evidence) continue;
    try {
      const parsed = JSON.parse(evidence) as { serviceFilters?: Record<string, Array<{ partNumber?: string }>>; oilFilters?: Array<{ partNumber?: string }> };
      for (const [category, items] of Object.entries(parsed.serviceFilters ?? {})) {
        const partNumber = (items ?? []).find((item) => item?.partNumber)?.partNumber;
        if (partNumber && FILTER_LABEL[category] && !out.has(FILTER_LABEL[category])) out.set(FILTER_LABEL[category], partNumber);
      }
      if (!out.has(FILTER_LABEL.oil)) {
        const oil = (parsed.oilFilters ?? []).find((item) => item?.partNumber)?.partNumber;
        if (oil) out.set(FILTER_LABEL.oil, oil);
      }
    } catch {
      // Запись подбора не разобралась — история визита от этого не пропадает.
    }
  }
  return [...out.entries()].map(([category, partNumber]) => ({ category, partNumber }));
}

