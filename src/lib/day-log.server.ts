import "server-only";

import { DatabaseUnavailableError, type CrmDatabase, type Row } from "@/lib/database";
import { timestampExpression } from "@/lib/reporting-period";
import { isoTime } from "@/lib/day-report-build";

/**
 * Сырые данные одного дня сервиса: журнал действий и таблицы, из которых
 * видно, кто что сделал, — заказы, оплаты, возвраты, продажи со склада,
 * движения масла, смены, новые клиенты.
 *
 * Раньше это читал только служебный маршрут /api/maintenance/day-log. Теперь
 * тот же день нужен экрану владельца «День по операциям», и два разных чтения
 * разошлись бы в первой же правке: один отчёт видел бы продажу, другой — нет.
 * Поэтому загрузка одна, а маршруты только решают, кому её отдавать.
 *
 * День — календарный по Алматы (UTC+5, без летнего времени). Каждый срез
 * читается отдельно и падает сам по себе: колонки или таблицы, которой на бою
 * ещё нет, не должно хватать, чтобы обнулить весь день. Телефоны маскируются
 * здесь же — ни одному из потребителей целиком они не нужны.
 */

export type DaySliceError = { error: string };
export type DaySlice<T> = T[] | DaySliceError;

export type DayAuditRow = {
  id: number;
  actorType: string;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  /** Разобранный JSON из audit_events.details (или строка, если это не JSON). */
  details: unknown;
  createdAt: string;
};

export type DayJobRow = {
  id: number;
  code: string;
  status: string;
  createdAt: string;
  completedAt: string | null;
  mechanicId: number | null;
  paymentId: number | null;
  serviceScope: string;
  customerName: string | null;
  /** Уже замаскирован: «…0000». */
  phone: string;
  plate: string | null;
  make: string | null;
  model: string | null;
  // Ниже — поля расширенного чтения. На старой схеме их может не быть.
  customerId?: number | null;
  customerCreatedAt?: string | null;
  /** СТО-партнёр клиента (wholesale_buyers.id): масло за счёт СТО. */
  workshopId?: number | null;
  warrantyForJobId?: number | null;
  amountTiyn?: number | null;
  paymentMethod?: string | null;
  paymentStatus?: string | null;
};

export type DayJobItemRow = {
  id: number;
  jobId: number;
  system: string;
  productId: number | null;
  productName: string | null;
  expectedVolumeMl: number | null;
  actualVolumeMl: number | null;
  selectionSource: string | null;
};

export type DayPaymentRow = {
  id: number;
  customerId: number | null;
  amountTiyn: number;
  status: string;
  paymentMethod: string | null;
  createdAt: string;
  /** «Исправление платежа #900» — у нового платежа сторнирующей пары. */
  reference?: string | null;
};

export type DayRefundRow = {
  id: number;
  paymentId: number | null;
  jobId: number | null;
  customerId: number | null;
  amountTiyn: number;
  method: string | null;
  reason: string | null;
  actorType: string | null;
  actorId: string | null;
  createdAt: string;
};

export type DayOilSaleRow = {
  id: number;
  productName: string | null;
  volumeMl: number;
  amountTiyn: number;
  buyerKind: string;
  workshopId: number | null;
  paid: number | boolean;
  returnedAt: string | null;
  orderCode: string | null;
  soldBy: string | null;
  note: string | null;
  createdAt: string;
  pricePerLiterTiyn?: number | null;
  costPerLiterTiyn?: number | null;
  paymentMethod?: string | null;
  jobId?: number | null;
  customerId?: number | null;
  returnReason?: string | null;
  containerCode?: string | null;
};

export type DayPartSaleRow = {
  id: number;
  itemId: number | null;
  quantity: number;
  amountTiyn: number;
  buyerKind: string;
  workshopId: number | null;
  paid: number | boolean;
  returnedAt: string | null;
  orderCode: string | null;
  createdAt: string;
  sku?: string | null;
  name?: string | null;
  unitPriceTiyn?: number | null;
  /** Закупка за штуку. */
  costTiyn?: number | null;
  paymentMethod?: string | null;
  soldBy?: string | null;
  note?: string | null;
  returnReason?: string | null;
};

export type DayMovementRow = {
  id: number;
  type: string;
  deltaMl: number;
  balanceAfterMl: number | null;
  jobId: number | null;
  orderId: number | null;
  note: string | null;
  createdAt: string;
  containerCode: string | null;
  containerKind: string | null;
  productName: string | null;
};

export type DayShiftRow = {
  id: number;
  mechanicId: number;
  startedAt: string;
  endedAt: string | null;
  closedJobs: number | null;
  note: string | null;
};

export type DayCustomerRow = {
  id: number;
  name: string;
  /** Уже замаскирован. */
  phone: string;
  createdAt: string;
  mergedIntoId: number | null;
  workshopId: number | null;
};

export type DayBuyerRow = { id: number; name: string };

/** Сколько строк каждого среза читается самое большее: упёрлись — день мог обрезаться. */
export const DAY_LOG_LIMITS = {
  audits: 5000,
  jobs: 1000,
  jobItems: 2000,
  payments: 1000,
  refunds: 1000,
  oilSales: 1000,
  partSales: 1000,
  movements: 3000,
  customers: 1000,
} as const;

export type DayLogRaw = {
  /** YYYY-MM-DD по Алматы. */
  day: string;
  /** Границы дня в UTC: [from, to). */
  from: string;
  to: string;
  /** Когда прочитано: отличает «смена ещё идёт» от «смену забыли закрыть». */
  generatedAt: string;
  people: {
    managers: DaySlice<{ id: number; name: string }>;
    employees: DaySlice<{ id: number; name: string; role: string }>;
  };
  audits: DaySlice<DayAuditRow>;
  jobs: DaySlice<DayJobRow>;
  jobItems: DaySlice<DayJobItemRow>;
  payments: DaySlice<DayPaymentRow>;
  refunds: DaySlice<DayRefundRow>;
  oilSales: DaySlice<DayOilSaleRow>;
  partSales: DaySlice<DayPartSaleRow>;
  movements: DaySlice<DayMovementRow>;
  shifts: DaySlice<DayShiftRow>;
  customers: DaySlice<DayCustomerRow>;
  buyers: DaySlice<DayBuyerRow>;
  limits: Record<string, number>;
};

export const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ALMATY_OFFSET_MS = 5 * 60 * 60_000;

export function almatyToday(now = new Date()) {
  return new Date(now.getTime() + ALMATY_OFFSET_MS).toISOString().slice(0, 10);
}

/** Шаблон YYYY-MM-DD ещё не значит дату: 2026-02-31 календарём не бывает. */
export function isValidDay(day: string) {
  if (!DAY_PATTERN.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

export function dayBounds(day: string) {
  const start = new Date(`${day}T00:00:00.000Z`).getTime() - ALMATY_OFFSET_MS;
  return { from: new Date(start).toISOString(), to: new Date(start + 24 * 60 * 60_000).toISOString() };
}

/** Телефон в выгрузке — только последние цифры: разбирать день хватает, а целиком он тут не нужен. */
export function maskPhone(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length > 4 ? `…${digits.slice(-4)}` : digits;
}

function parseDetails(value: unknown): unknown {
  if (value && typeof value === "object") return value;
  const text = String(value ?? "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 4000);
  }
}

// Таблицы, которые создаются лениво (смены, возвраты) или появились поздней
// миграцией. Нет таблицы — значит, и строк таких не было: это пустой срез, а
// не сбой чтения.
const MISSING_TABLE = /no such table|relation "[^"]+" does not exist/i;
// Колонки нет — схема на бою старее кода. Только этот отказ повод взять
// прежний вариант запроса: таймаут или обрыв соединения прежний вариант не
// вылечит, а повтор удвоил бы ожидание.
const MISSING_COLUMN = /no such column|column "?[\w.]+"? (of relation "[^"]+" )?does not exist/i;

/**
 * Сколько всего можно читать день. Лестница таймаутов (database.ts): запрос
 * 15 с, обращение к базе 20 с, маршрут живёт 30 с. Десяток запросов подряд без
 * общего потолка на медленной базе легко переходил 30 с — платформа обрывала
 * функцию, и владелец видел сетевой сбой вместо отчёта с пометкой «не
 * прочиталось». Поэтому потолок общий: что не успело — помечается в срезе.
 */
export const DAY_LOG_BUDGET_MS = 20_000;
const BUDGET_MESSAGE = "не успели прочитать: база отвечала слишком долго";

class DayBudgetExceeded extends Error {
  constructor() {
    super(BUDGET_MESSAGE);
    this.name = "DayBudgetExceeded";
  }
}

/** Время из базы — к ISO: Postgres отдаёт Date, SQLite — «2026-09-29 10:13:22» без пояса. */
function normalizeTimes<T extends Row>(rows: T[], keys: string[]): T[] {
  return rows.map((row) => {
    const next: Row = { ...row };
    for (const key of keys) {
      if (key in next && next[key] !== null && next[key] !== undefined) next[key] = isoTime(next[key]) ?? next[key];
    }
    return next as T;
  });
}

export async function loadDayLog(
  db: CrmDatabase,
  day: string,
  now: Date = new Date(),
  options: { budgetMs?: number } = {},
): Promise<DayLogRaw> {
  const { from, to } = dayBounds(day);
  // SQLite хранит время строкой: CURRENT_TIMESTAMP даёт «2026-09-28 19:00:00»
  // (после replace — «…T19:00:00»), а код пишет ISO с «.000Z». Строка без
  // миллисекунд короче границы «…T19:00:00.000Z» и сравнивалась как меньшая:
  // запись ровно в 00:00 по Алматы выпадала из обоих дней. Граница без
  // миллисекунд и «Z» сравнивается верно с обоими форматами. Postgres
  // сравнивает настоящие даты — ему нужна полная ISO-строка.
  const [fromParam, toParam] = db.dialect === "postgres" ? [from, to] : [from.slice(0, 19), to.slice(0, 19)];
  const between = (column: string) => `${timestampExpression(db, column)} >= ? AND ${timestampExpression(db, column)} < ?`;
  const failures: unknown[] = [];
  const budgetMs = options.budgetMs ?? DAY_LOG_BUDGET_MS;
  const startedAt = Date.now();
  let exhausted = false;

  // Несколько вариантов запроса: расширенный и прежние. Следующий вариант
  // берётся, только когда расширенному не хватило колонки или таблицы.
  type Query = { sql: string; params: unknown[] };
  async function read<T extends Row>(variants: Query | Query[], times: string[] = []): Promise<DaySlice<T>> {
    const list = Array.isArray(variants) ? variants : [variants];
    for (let index = 0; index < list.length; index += 1) {
      const remaining = budgetMs - (Date.now() - startedAt);
      // Время вышло — дальше не спрашиваем: при одном соединении на функцию
      // следующий запрос всё равно встал бы в очередь за зависшим.
      if (exhausted || remaining <= 0) {
        exhausted = true;
        failures.push(new DatabaseUnavailableError());
        return { error: BUDGET_MESSAGE };
      }
      const { sql, params } = list[index];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending = db.prepare(sql).all<T>(...params);
      // Брошенный по потолку запрос ещё может отказать позже — без перехвата
      // это необработанный отказ, который роняет процесс.
      pending.catch(() => undefined);
      try {
        const rows = await Promise.race([
          pending,
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DayBudgetExceeded()), remaining); }),
        ]);
        return normalizeTimes(rows, times);
      } catch (error) {
        if (error instanceof DayBudgetExceeded) {
          exhausted = true;
          failures.push(new DatabaseUnavailableError());
          return { error: BUDGET_MESSAGE };
        }
        const text = String(error);
        const schemaGap = MISSING_TABLE.test(text) || MISSING_COLUMN.test(text);
        if (schemaGap && index < list.length - 1) continue;
        if (MISSING_TABLE.test(text)) return [];
        failures.push(error);
        return { error: text };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { error: "нет запроса" };
  }

  const q = (sql: string, params: unknown[] = []): Query => ({ sql, params });
  const once = [fromParam, toParam];
  const twice = [fromParam, toParam, fromParam, toParam];

  // Имена людей и СТО — одним запросом: три крошечных справочника не стоят
  // трёх поездок к базе. Второй вариант — для базы без таблицы СТО.
  type PersonRow = { kind: string; id: number; name: string; role: string | null };
  const peopleRows = await read<PersonRow>([
    q(`SELECT 'manager' AS kind, id, name, NULL AS role FROM managers
      UNION ALL SELECT 'employee' AS kind, id, name, role FROM employees
      UNION ALL SELECT 'buyer' AS kind, id, name, NULL AS role FROM wholesale_buyers`),
    q(`SELECT 'manager' AS kind, id, name, NULL AS role FROM managers
      UNION ALL SELECT 'employee' AS kind, id, name, role FROM employees`),
  ]);
  const peopleOf = <T>(kind: string, map: (row: PersonRow) => T): DaySlice<T> => (Array.isArray(peopleRows)
    ? peopleRows.filter((row) => row.kind === kind).map(map)
    : peopleRows);
  const managers = peopleOf("manager", (row) => ({ id: row.id, name: row.name }));
  const employees = peopleOf("employee", (row) => ({ id: row.id, name: row.name, role: String(row.role ?? "") }));
  const buyers = peopleOf<DayBuyerRow>("buyer", (row) => ({ id: row.id, name: row.name }));

  // Кэш подбора фильтров пишет в журнал служебные строки с целым JSON
  // фильтров: человеку они не нужны, а лимит в 5000 строк съедали.
  const auditRows = await read<DayAuditRow>(q(`SELECT id, actor_type AS actorType, actor_id AS actorId, action,
      entity_type AS entityType, entity_id AS entityId, details, created_at AS createdAt
    FROM audit_events WHERE ${between("created_at")} AND action <> 'cache_filter_fitment'
    ORDER BY id LIMIT ${DAY_LOG_LIMITS.audits}`, once), ["createdAt"]);
  const audits: DaySlice<DayAuditRow> = Array.isArray(auditRows)
    ? auditRows.map((row) => ({ ...row, actorId: String(row.actorId ?? ""), entityId: String(row.entityId ?? ""), details: parseDetails(row.details) }))
    : auditRows;

  const jobWhere = `WHERE ${between("j.created_at")} OR ${between("j.completed_at")} ORDER BY j.id LIMIT ${DAY_LOG_LIMITS.jobs}`;
  const jobSelect = `SELECT j.id, j.code, j.status, j.created_at AS createdAt, j.completed_at AS completedAt,
      j.mechanic_id AS mechanicId, j.payment_id AS paymentId, j.service_scope AS serviceScope`;
  const jobs = await read<DayJobRow>([
    // Сумма и способ оплаты заказа, СТО клиента, гарантия — для флагов
    // «заказ на 1 ₸» и «за счёт СТО».
    q(`${jobSelect},
      j.customer_id AS customerId, j.warranty_for_job_id AS warrantyForJobId,
      c.name AS customerName, c.phone, c.created_at AS customerCreatedAt, c.workshop_id AS workshopId,
      v.plate, v.make, v.model,
      mp.amount_tiyn AS amountTiyn, mp.payment_method AS paymentMethod, mp.status AS paymentStatus
    FROM service_jobs j
    LEFT JOIN customers c ON c.id = j.customer_id
    LEFT JOIN vehicles v ON v.id = j.vehicle_id
    LEFT JOIN manager_payments mp ON mp.id = j.payment_id
    ${jobWhere}`, twice),
    // Бой без миграции клиентов СТО (customers.workshop_id): приёмка там
    // работает, и отчёт не должен из-за одной колонки терять гарантию и
    // оплату — иначе каждая гарантийная переделка на 0 ₸ выглядела бы опечаткой.
    q(`${jobSelect},
      j.customer_id AS customerId, j.warranty_for_job_id AS warrantyForJobId,
      c.name AS customerName, c.phone, c.created_at AS customerCreatedAt, NULL AS workshopId,
      v.plate, v.make, v.model,
      mp.amount_tiyn AS amountTiyn, mp.payment_method AS paymentMethod, mp.status AS paymentStatus
    FROM service_jobs j
    LEFT JOIN customers c ON c.id = j.customer_id
    LEFT JOIN vehicles v ON v.id = j.vehicle_id
    LEFT JOIN manager_payments mp ON mp.id = j.payment_id
    ${jobWhere}`, twice),
    q(`${jobSelect},
      c.name AS customerName, c.phone, v.plate, v.make, v.model
    FROM service_jobs j
    LEFT JOIN customers c ON c.id = j.customer_id
    LEFT JOIN vehicles v ON v.id = j.vehicle_id
    ${jobWhere}`, twice),
  ], ["createdAt", "completedAt", "customerCreatedAt"]);

  // Позиции — только уже прочитанных заказов: второй раз гонять по базе то же
  // условие дня незачем. Id — целые числа из базы, их можно вписать прямо.
  const jobIds = Array.isArray(jobs) ? [...new Set(jobs.map((job) => Number(job.id)).filter(Number.isSafeInteger))] : null;
  const jobItems: DaySlice<DayJobItemRow> = jobIds === null
    ? { error: "не читались: заказы дня не прочитались" }
    : jobIds.length === 0
      ? []
      : await read<DayJobItemRow>(q(`SELECT i.id, i.job_id AS jobId, i.system, i.product_id AS productId, p.name AS productName,
          i.expected_volume_ml AS expectedVolumeMl, i.actual_volume_ml AS actualVolumeMl, i.selection_source AS selectionSource
        FROM service_job_items i
        LEFT JOIN products p ON p.id = i.product_id
        WHERE i.job_id IN (${jobIds.join(", ")}) ORDER BY i.id LIMIT ${DAY_LOG_LIMITS.jobItems}`));

  const payments = await read<DayPaymentRow>(q(`SELECT id, customer_id AS customerId, amount_tiyn AS amountTiyn, status,
      payment_method AS paymentMethod, reference, created_at AS createdAt
    FROM manager_payments WHERE ${between("created_at")} ORDER BY id LIMIT ${DAY_LOG_LIMITS.payments}`, once), ["createdAt"]);

  const refunds = await read<DayRefundRow>(q(`SELECT id, payment_id AS paymentId, job_id AS jobId, customer_id AS customerId,
      amount_tiyn AS amountTiyn, method, reason, actor_type AS actorType, actor_id AS actorId, created_at AS createdAt
    FROM payment_refunds WHERE ${between("created_at")} ORDER BY id LIMIT ${DAY_LOG_LIMITS.refunds}`, once), ["createdAt"]);

  // Возврат канистры — отдельный факт дня, даже если сама продажа была вчера.
  const oilSales = await read<DayOilSaleRow>([
    q(`SELECT s.id, p.name AS productName, s.volume_ml AS volumeMl, s.amount_tiyn AS amountTiyn,
      s.buyer_kind AS buyerKind, s.workshop_id AS workshopId, s.paid, s.returned_at AS returnedAt,
      s.order_code AS orderCode, s.sold_by AS soldBy, s.note, s.created_at AS createdAt,
      s.price_per_liter_tiyn AS pricePerLiterTiyn, s.cost_per_liter_tiyn AS costPerLiterTiyn,
      s.payment_method AS paymentMethod, s.job_id AS jobId, s.customer_id AS customerId,
      s.return_reason AS returnReason, c.code AS containerCode
    FROM oil_sales s LEFT JOIN products p ON p.id = s.product_id LEFT JOIN containers c ON c.id = s.container_id
    WHERE ${between("s.created_at")} OR ${between("s.returned_at")} ORDER BY s.id LIMIT ${DAY_LOG_LIMITS.oilSales}`, twice),
    q(`SELECT s.id, p.name AS productName, s.volume_ml AS volumeMl, s.amount_tiyn AS amountTiyn,
      s.buyer_kind AS buyerKind, s.workshop_id AS workshopId, s.paid, s.returned_at AS returnedAt,
      s.order_code AS orderCode, s.sold_by AS soldBy, s.note, s.created_at AS createdAt
    FROM oil_sales s LEFT JOIN products p ON p.id = s.product_id
    WHERE ${between("s.created_at")} ORDER BY s.id LIMIT ${DAY_LOG_LIMITS.oilSales}`, once),
  ], ["createdAt", "returnedAt"]);

  const partSales = await read<DayPartSaleRow>([
    q(`SELECT id, item_id AS itemId, quantity, amount_tiyn AS amountTiyn, buyer_kind AS buyerKind,
      workshop_id AS workshopId, paid, returned_at AS returnedAt, order_code AS orderCode, created_at AS createdAt,
      sku, name, unit_price_tiyn AS unitPriceTiyn, cost_tiyn AS costTiyn, payment_method AS paymentMethod,
      sold_by AS soldBy, note, return_reason AS returnReason
    FROM storage_part_sales WHERE ${between("created_at")} OR ${between("returned_at")} ORDER BY id LIMIT ${DAY_LOG_LIMITS.partSales}`, twice),
    q(`SELECT id, item_id AS itemId, quantity, amount_tiyn AS amountTiyn, buyer_kind AS buyerKind,
      workshop_id AS workshopId, paid, returned_at AS returnedAt, order_code AS orderCode, created_at AS createdAt
    FROM storage_part_sales WHERE ${between("created_at")} ORDER BY id LIMIT ${DAY_LOG_LIMITS.partSales}`, once),
  ], ["createdAt", "returnedAt"]);

  const movements = await read<DayMovementRow>(q(`SELECT m.id, m.type, m.delta_ml AS deltaMl, m.balance_after_ml AS balanceAfterMl,
      m.job_id AS jobId, m.order_id AS orderId, m.note, m.created_at AS createdAt,
      c.code AS containerCode, c.kind AS containerKind, p.name AS productName
    FROM stock_movements m
    LEFT JOIN containers c ON c.id = m.container_id
    LEFT JOIN products p ON p.id = c.product_id
    WHERE ${between("m.created_at")} ORDER BY m.id LIMIT ${DAY_LOG_LIMITS.movements}`, once), ["createdAt"]);

  const shifts = await read<DayShiftRow>(q(`SELECT id, mechanic_id AS mechanicId, started_at AS startedAt, ended_at AS endedAt,
      closed_jobs AS closedJobs, note
    FROM mechanic_shifts WHERE ${between("started_at")} OR ${between("ended_at")} ORDER BY id`, twice), ["startedAt", "endedAt"]);

  const customerRows = await read<DayCustomerRow>([
    q(`SELECT id, name, phone, created_at AS createdAt, merged_into_id AS mergedIntoId, workshop_id AS workshopId
      FROM customers WHERE ${between("created_at")} ORDER BY id LIMIT ${DAY_LOG_LIMITS.customers}`, once),
    // Без миграции клиентов СТО: новые клиенты всё равно видны, просто без СТО.
    q(`SELECT id, name, phone, created_at AS createdAt, merged_into_id AS mergedIntoId, NULL AS workshopId
      FROM customers WHERE ${between("created_at")} ORDER BY id LIMIT ${DAY_LOG_LIMITS.customers}`, once),
  ], ["createdAt"]);

  const slices = [managers, employees, buyers, audits, jobs, jobItems, payments, refunds, oilSales, partSales, movements, shifts, customerRows];
  // Не прочиталось вообще ничего — это не «пустой день», а недоступная база:
  // пусть маршрут ответит сбоем, а не отчётом из одних нулей.
  if (failures.length && slices.every((slice) => !Array.isArray(slice))) throw failures[0];

  return {
    day,
    from,
    to,
    generatedAt: now.toISOString(),
    people: { managers, employees },
    audits,
    jobs: Array.isArray(jobs) ? jobs.map((row) => ({ ...row, phone: maskPhone(row.phone) })) : jobs,
    jobItems,
    payments,
    refunds,
    oilSales,
    partSales,
    movements,
    shifts,
    customers: Array.isArray(customerRows) ? customerRows.map((row) => ({ ...row, phone: maskPhone(row.phone) })) : customerRows,
    buyers,
    limits: { ...DAY_LOG_LIMITS },
  };
}
