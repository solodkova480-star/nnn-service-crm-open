import { getDb } from "@/lib/db";
import { findCustomers } from "@/lib/customer-search.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";

export const runtime = "nodejs";

// Телефон остаётся для обратной совместимости (записи из приложения шлют его),
// query — свободный поиск: имя, ИИН, госномер, VIN или тот же телефон.
const schema = z.object({
  phone: z.string().trim().min(3).max(24).optional(),
  query: z.string().trim().min(2).max(64).optional(),
});

type LastVisitItem = { system: "engine" | "transmission"; productId: number; productName: string; viscosity: string; volumeMl: number; variantCode: string };
export type LastVisit = { jobCode: string; completedAt: string; mileageKm: number; mechanicName: string; serviceScope: string; nextServiceKm: number | null; items: LastVisitItem[] };

/**
 * Дата визита сравнима только числом.
 *
 * Раньше работа и старый заказ сравнивались как `String(a) >= String(b)`, а на
 * Postgres это Date-объекты: строка из них получается вида «Sat Sep 13 2026…»,
 * и сравнение шло по названию дня недели. Какой визит считать последним,
 * решалось фактически случайно.
 */
function completedAtMs(value: string | Date | null | undefined): number {
  if (!value) return 0;
  const parsed = value instanceof Date ? value : new Date(String(value).replace(" ", "T"));
  const ms = parsed.getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Последний закрытый визит по каждой машине клиента — одним заходом.
 *
 * Раньше на машину уходило по два-три отдельных запроса, и у клиента с тремя
 * машинами их набиралось девять: приёмка ждала, пока они отстоятся по очереди
 * на одном соединении. Оконная функция есть и в SQLite, и в Postgres, поэтому
 * запрос общий.
 */
async function lastVisitsByVehicle(db: ReturnType<typeof getDb>, vehicleIds: number[]): Promise<Map<number, LastVisit>> {
  const visits = new Map<number, LastVisit>();
  if (!vehicleIds.length) return visits;
  const holes = vehicleIds.map(() => "?").join(",");
  const [jobs, legacyRows] = await Promise.all([
    db.prepare(`SELECT t.id, t.code, t.vehicleId, t.completedAt, t.serviceScope, t.mechanicName,
        COALESCE((SELECT mr.mileage_km FROM mileage_readings mr WHERE mr.vehicle_id = t.vehicleId AND mr.verification_status = 'verified' AND mr.corrected_at IS NULL
            AND mr.created_at <= t.completedAt ORDER BY mr.created_at DESC, mr.id DESC LIMIT 1), t.initialMileageKm) AS jobMileageKm
      FROM (
        SELECT j.id, j.code, j.vehicle_id AS vehicleId, j.completed_at AS completedAt, j.service_scope AS serviceScope,
          j.initial_mileage_km AS initialMileageKm, e.name AS mechanicName,
          ROW_NUMBER() OVER (PARTITION BY j.vehicle_id ORDER BY j.completed_at DESC, j.id DESC) AS rn
        FROM service_jobs j JOIN employees e ON e.id = j.mechanic_id
        WHERE j.vehicle_id IN (${holes}) AND j.status = 'completed'
      ) t WHERE t.rn = 1`)
      .all<{ id: number; code: string; vehicleId: number; completedAt: string; serviceScope: string; jobMileageKm: number | null; mechanicName: string }>(...vehicleIds),
    // Заказы, оформленные до менеджерских работ (самозаказ клиента по QR), лежат
    // в orders/service_records — без них у «старых» клиентов история пустая.
    db.prepare(`SELECT * FROM (
        SELECT sr.vehicle_id AS vehicleId, o.code, sr.created_at AS completedAt, sr.mileage_km AS mileageKm,
          sr.next_service_km AS nextServiceKm, sr.product_id AS productId, p.name AS productName, p.viscosity,
          sr.volume_ml AS volumeMl, e.name AS mechanicName,
          ROW_NUMBER() OVER (PARTITION BY sr.vehicle_id ORDER BY sr.created_at DESC, sr.id DESC) AS rn
        FROM service_records sr JOIN orders o ON o.id = sr.order_id JOIN products p ON p.id = sr.product_id JOIN employees e ON e.id = sr.mechanic_id
        WHERE sr.vehicle_id IN (${holes})
      ) t WHERE t.rn = 1`)
      .all<{ vehicleId: number; code: string; completedAt: string; mileageKm: number; nextServiceKm: number; productId: number; productName: string; viscosity: string; volumeMl: number; mechanicName: string }>(...vehicleIds),
  ]);
  const legacyByVehicle = new Map(legacyRows.map((row) => [Number(row.vehicleId), row]));

  const winningJobs = jobs.filter((job) => {
    const legacy = legacyByVehicle.get(Number(job.vehicleId));
    return !legacy || completedAtMs(job.completedAt) >= completedAtMs(legacy.completedAt);
  });
  const recordHoles = winningJobs.map(() => "?").join(",");
  const records = winningJobs.length
    ? await db.prepare(`SELECT r.job_id AS jobId, r.system, r.product_id AS productId, p.name AS productName, p.viscosity,
        r.volume_ml AS volumeMl, r.mileage_km AS mileageKm, r.next_service_km AS nextServiceKm, COALESCE(ji.variant_code, '') AS variantCode
      FROM service_job_records r JOIN products p ON p.id = r.product_id LEFT JOIN service_job_items ji ON ji.id = r.item_id
      WHERE r.job_id IN (${recordHoles}) ORDER BY CASE r.system WHEN 'engine' THEN 0 ELSE 1 END`)
      .all<LastVisitItem & { jobId: number; mileageKm: number; nextServiceKm: number }>(...winningJobs.map((job) => job.id))
    : [];

  for (const job of winningJobs) {
    const jobRecords = records.filter((record) => Number(record.jobId) === Number(job.id));
    visits.set(Number(job.vehicleId), {
      jobCode: job.code, completedAt: job.completedAt, serviceScope: job.serviceScope, mechanicName: job.mechanicName,
      // У работы «только фильтры» позиций масла нет — пробег берём из самой работы.
      mileageKm: Number(jobRecords[0]?.mileageKm ?? job.jobMileageKm ?? 0),
      nextServiceKm: jobRecords.length ? Math.min(...jobRecords.map((record) => Number(record.nextServiceKm))) : null,
      items: jobRecords.map((record) => ({ system: record.system, productId: Number(record.productId), productName: record.productName, viscosity: record.viscosity, volumeMl: Number(record.volumeMl), variantCode: record.variantCode })),
    });
  }
  for (const [vehicleId, legacy] of legacyByVehicle) {
    if (visits.has(vehicleId)) continue;
    visits.set(vehicleId, {
      jobCode: legacy.code, completedAt: legacy.completedAt, serviceScope: "engine", mechanicName: legacy.mechanicName,
      mileageKm: Number(legacy.mileageKm ?? 0), nextServiceKm: Number(legacy.nextServiceKm ?? 0) || null,
      items: [{ system: "engine", productId: Number(legacy.productId), productName: legacy.productName, viscosity: legacy.viscosity, volumeMl: Number(legacy.volumeMl), variantCode: "" }],
    });
  }
  return visits;
}

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  const raw = parsed.success ? (parsed.data.query ?? parsed.data.phone ?? "").trim() : "";
  if (!raw) return Response.json({ error: "Введите телефон, имя, госномер или VIN" }, { status: 400 });
  const db = getDb();
  const matches = await findCustomers(db, raw);
  if (!matches.length) return Response.json({ found: false, vehicles: [], matches: [] });
  if (matches.length > 1) {
    // Несколько совпадений — менеджер выбирает нужного, вслепую не подставляем.
    // Машины считаем одним запросом: на однофамильцах отдельных COUNT'ов
    // набиралось до двадцати пяти, и поиск по фамилии заметно подвисал.
    const countRows = await db.prepare(`SELECT customer_id AS customerId, COUNT(*) AS total FROM vehicles
      WHERE customer_id IN (${matches.map(() => "?").join(",")}) GROUP BY customer_id`)
      .all<{ customerId: number; total: number }>(...matches.map((row) => row.id));
    const vehiclesByCustomer = new Map(countRows.map((row) => [Number(row.customerId), Number(row.total)]));
    const withCounts = matches.map((row) => ({ ...row, vehicles: vehiclesByCustomer.get(Number(row.id)) ?? 0 }));
    return Response.json({ found: false, ambiguous: true, matches: withCounts, vehicles: [] });
  }
  const customer = matches[0];
  const vehicleSelect = (withDocument: boolean) => `SELECT id, vin, plate, make, model, year, color,
      COALESCE(CAST(engine_displacement_cc AS TEXT), '') AS engineDisplacementCc,
      COALESCE(CAST(engine_power_kw AS TEXT), '') AS enginePowerKw,
      engine_code AS engineCode, body_code AS bodyCode, trim, series, drive_type AS driveType, fuel_type AS fuelType,
      estimated_daily_km AS estimatedDailyKm,
      ${withDocument ? "document_status" : "'none'"} AS documentStatus,
      COALESCE((SELECT mileage_km FROM mileage_readings WHERE vehicle_id = v.id AND corrected_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1), mileage_km) AS mileageKm
    FROM vehicles v WHERE customer_id = ? ORDER BY created_at DESC`;
  // Колонка статуса техпаспорта заводится на лету — без неё читаем как раньше.
  const vehicles = await db.prepare(vehicleSelect(true)).all(customer.id)
    .catch(() => db.prepare(vehicleSelect(false)).all(customer.id)) as Array<Record<string, unknown> & { id: number }>;
  const visits = await lastVisitsByVehicle(db, vehicles.map((vehicle) => Number(vehicle.id)));
  const withVisits = vehicles.map((vehicle) => ({ ...vehicle, lastVisit: visits.get(Number(vehicle.id)) ?? null }));
  // Только подтверждённая связка: неподтверждённый аккаунт на этот customer_id
  // карточку не видит, и показывать по нему «приложение есть» — прятать от
  // стойки кнопку приглашения, которая клиенту как раз нужна.
  const hasApp = await db.prepare("SELECT COUNT(*) AS total FROM client_accounts WHERE customer_id = ? AND customer_link_status = 'confirmed'").get<{ total: number }>(customer.id).catch(() => ({ total: 0 }));
  // Через какое СТО-партнёра клиент пришёл — стойка видит это бейджем.
  // Только действующий партнёр: клиенты отключённого СТО снова платят как наши
  // (так считает и сервер приёмки — иначе подсказка под суммой расходилась бы с отказом).
  const workshop = await db.prepare(`SELECT w.id AS workshopId, w.name AS workshopName, w.markup_percent AS workshopMarkupPercent FROM customers c
      JOIN wholesale_buyers w ON w.id = c.workshop_id AND w.active = 1 WHERE c.id = ?`)
    .get<{ workshopId: number | null; workshopName: string | null; workshopMarkupPercent: number | null }>(customer.id).catch(() => null);
  return Response.json({
    found: true, matches: [],
    customer: {
      ...customer, hasApp: Number(hasApp?.total ?? 0) > 0,
      workshopId: workshop?.workshopId ? Number(workshop.workshopId) : null, workshopName: workshop?.workshopName ?? null,
      workshopMarkupPercent: workshop && workshop.workshopMarkupPercent !== null && workshop.workshopMarkupPercent !== undefined ? Number(workshop.workshopMarkupPercent) : null,
    },
    vehicles: withVisits,
  });
}
