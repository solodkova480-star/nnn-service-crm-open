import "server-only";

import { audit, getDb } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";
import { getSetting, getSettingNumber, setSettings, SETTING_KEYS } from "./settings.server.ts";
import { findLowStockParts, lowStockPartsText, type LowStockPart } from "./warehouse.ts";
import { sendWhatsappMessage, wappiConfigured } from "./wappi.server.ts";
import { timestampExpression } from "./reporting-period.ts";
import { ensurePaymentRefundsSchema } from "./payment-refunds.server.ts";
import { ensureBookingsSchema, SERVICE_TIME_ZONE } from "./bookings.server.ts";
import { ensureExtraServicesSchema } from "./extra-services.server.ts";
import { serviceDrawNetSql } from "./job-services.server.ts";

/**
 * Вечерняя сводка владельцу в WhatsApp.
 *
 * Кабинет владельца показывает всё, но в него надо зайти. Вечером владельцу
 * нужен один экран телефона: сколько машин, сколько денег и каким способом,
 * что вернули, кто сколько сделал и кто записан на завтра. Это же — «закрытие
 * кассового дня»: приход по способам минус возвраты = сколько должно лежать в
 * ящике и на Kaspi.
 *
 * Про остатки и «пора заказывать масло» в сводке ничего нет: владелец попросил
 * (30.09.2026) не присылать в WhatsApp ничего о заканчивающемся масле —
 * прогноз остатков он смотрит на складе в CRM.
 *
 * День — по времени сервиса (Алматы), а не по UTC сервера: полночь по Гринвичу
 * это пять утра у нас, и «сегодня» иначе резалось бы посреди смены.
 */

const DIGEST_LAST_DAY_KEY = "daily_digest:last_day";

export type DailyDigest = {
  day: string;
  completedJobs: number;
  openJobs: number;
  cancelledJobs: number;
  /** Приход за день по способам оплаты (все принятые платежи, включая авансы по незакрытым). */
  cashIn: Array<{ method: string; amountTiyn: number; payments: number }>;
  cashInTiyn: number;
  refundsTiyn: number;
  refundsCount: number;
  netCashTiyn: number;
  /** Выручка по закрытым за день работам — все их платежи: основной и доплаты. */
  jobRevenueTiyn: number;
  averageTicketTiyn: number;
  /** Продажи запчастей с полки (не под работу): по движениям плюс детали заказ-нарядов со склада по факту. */
  warehouseSales: number;
  warehouseRevenueTiyn: number;
  /** Детали, отпущенные СТО под запись за день — в кассе их нет. */
  warehouseUnpaidTiyn?: number;
  /** Масло со склада: канистры с собой и опт СТО за день. */
  oilSales: { count: number; litres: number; revenueTiyn: number; unpaidTiyn: number; returnedTiyn: number; returnedCount: number };
  /** Ушло масла за день: залито на посту плюс продано со склада (без возвращённого). */
  usedMl: number;
  mechanics: Array<{ name: string; jobs: number; accruedTiyn: number }>;
  tomorrowBookings: Array<{ scheduledAt: string; customerName: string; make: string; model: string; plate: string }>;
  ratings?: { count: number; average: number | null };
  /** Фильтры, которые заканчиваются (в продаже, штук не больше порога), — одной строкой в конце. */
  lowParts?: LowStockPart[];
};

const METHOD_LABEL: Record<string, string> = { kaspi: "Kaspi", cash: "наличные", card: "карта", transfer: "перевод", other: "другое" };

/** Границы календарного дня сервиса в UTC. `day` — YYYY-MM-DD по Алматы. */
/** Час отправки сводки по Алматы — им же заканчиваются сервисные сутки. */
export const DIGEST_HOUR_ALMATY = 20;

export function serviceDayBounds(now = new Date()): { day: string; from: string; to: string; tomorrowFrom: string; tomorrowTo: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: SERVICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  // Алматы — UTC+5 без перехода на летнее время.
  const offsetMs = 5 * 60 * 60_000;
  const startUtc = new Date(`${day}T00:00:00.000Z`).getTime() - offsetMs;
  const dayMs = 24 * 60 * 60_000;
  // Сервисные сутки заканчиваются сводкой: с 20:00 вчера до 20:00 сегодня.
  // Раньше день считался календарным, и работы, закрытые после 20:00, не
  // попадали ни в сегодняшнюю сводку (уже ушла), ни в завтрашнюю (день с 00:00).
  const cutoffUtc = startUtc + DIGEST_HOUR_ALMATY * 60 * 60_000;
  return {
    day,
    from: new Date(cutoffUtc - dayMs).toISOString(),
    to: new Date(cutoffUtc).toISOString(),
    tomorrowFrom: new Date(startUtc + dayMs).toISOString(),
    tomorrowTo: new Date(startUtc + 2 * dayMs).toISOString(),
  };
}

export async function buildDailyDigest(db: CrmDatabase = getDb(), now = new Date()): Promise<DailyDigest> {
  const bounds = serviceDayBounds(now);
  await ensureExtraServicesSchema(db).catch(() => undefined);
  const between = (column: string) => `${timestampExpression(db, column)} >= ? AND ${timestampExpression(db, column)} < ?`;
  const range = [bounds.from, bounds.to];

  // Те же формулы, что в сводке владельца: выручка работы — все её платежи
  // (основной и доплаты за услуги); продажа с полки — не списание под работу;
  // отменённые — по статусу, а не по журналу.
  const jobPaymentsSql = `SELECT j.id AS job_id, j.payment_id FROM service_jobs j
      UNION SELECT x.job_id, x.payment_id FROM service_job_extras x WHERE x.payment_id IS NOT NULL`;
  // Деталь из заказ-наряда со склада (код S-…) считается ниже из
  // storage_part_sales по факту — ручная цена и оплата; по движению она шла бы
  // по прайсу и дважды.
  const shelfSaleSql = `wm.type='sale' AND wm.reference NOT LIKE 'job:%' AND wm.reference NOT LIKE 'S-%'
      AND NOT EXISTS (SELECT 1 FROM service_jobs sj WHERE sj.code = wm.reference)`;
  const baseCountsSql = `
      (SELECT COUNT(*) FROM service_jobs j WHERE j.status='completed' AND ${between("j.completed_at")}) AS completedJobs,
      (SELECT COUNT(*) FROM service_jobs j WHERE j.status IN ('ready','in_progress')) AS openJobs,
      (SELECT COUNT(*) FROM audit_events a WHERE a.action IN ('job_cancelled','job_item_cancelled_last') AND ${between("a.created_at")}) AS cancelledJobs,
      (SELECT COALESCE(SUM(mp.amount_tiyn),0) FROM manager_payments mp
        JOIN job_payments jp ON jp.payment_id=mp.id JOIN service_jobs j ON j.id=jp.job_id
        WHERE mp.status='confirmed' AND j.status='completed' AND ${between("j.completed_at")}) AS jobRevenueTiyn,
      (SELECT COALESCE(SUM(-m.delta_ml),0) FROM stock_movements m WHERE ${serviceDrawNetSql("m")} AND ${between("m.created_at")}) AS usedMl`;
  const counts = await db.prepare(`WITH job_payments AS (${jobPaymentsSql}) SELECT ${baseCountsSql},
      (SELECT COUNT(*) FROM warehouse_movements wm WHERE ${shelfSaleSql} AND ${between("wm.created_at")}) AS warehouseSales,
      (SELECT COALESCE(ROUND(SUM(-wm.delta_quantity * wm.unit_sale_price_tiyn)),0) FROM warehouse_movements wm
        WHERE ${shelfSaleSql} AND ${between("wm.created_at")}) AS warehouseRevenueTiyn`)
    .get<Record<string, number>>(...range, ...range, ...range, ...range, ...range, ...range)
    .catch(async () => {
      // Склад запчастей мог не появиться на этой базе — считаем без него.
      const row = await db.prepare(`WITH job_payments AS (${jobPaymentsSql}) SELECT ${baseCountsSql}`)
        .get<Record<string, number>>(...range, ...range, ...range, ...range);
      return { ...(row ?? {}), warehouseSales: 0, warehouseRevenueTiyn: 0 } as Record<string, number>;
    });

  // Касса — платежи по заказам плюс оплаченные продажи масла и деталей со склада, по способу.
  const paymentsByMethod = await db.prepare(`SELECT mp.payment_method AS method, COALESCE(SUM(mp.amount_tiyn),0) AS amountTiyn, COUNT(*) AS payments
      FROM manager_payments mp WHERE mp.status='confirmed' AND ${between("mp.created_at")}
      GROUP BY mp.payment_method`)
    .all<{ method: string; amountTiyn: number; payments: number }>(...range);
  // Списанный долг СТО (payment_method = 'writeoff') помечен оплаченным, но
  // денег за ним нет — в кассу и выручку сводки он не идёт.
  const oilSalesByMethod = await db.prepare(`SELECT s.payment_method AS method, COALESCE(SUM(s.amount_tiyn),0) AS amountTiyn, COUNT(*) AS payments
      FROM oil_sales s WHERE s.paid = 1 AND s.payment_method <> 'writeoff' AND ${between("s.created_at")} GROUP BY s.payment_method`)
    .all<{ method: string; amountTiyn: number; payments: number }>(...range).catch(() => []);
  const partSalesByMethod = await db.prepare(`SELECT ps.payment_method AS method, COALESCE(SUM(ps.amount_tiyn),0) AS amountTiyn, COUNT(*) AS payments
      FROM storage_part_sales ps WHERE ps.paid = 1 AND ps.returned_at IS NULL AND ${between("ps.created_at")} GROUP BY ps.payment_method`)
    .all<{ method: string; amountTiyn: number; payments: number }>(...range).catch(() => []);
  // Детали заказ-нарядов: сколько строк и на сколько по факту, и что СТО взяли под запись.
  const partSalesRow = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM storage_part_sales ps WHERE ps.returned_at IS NULL AND ${between("ps.created_at")}) AS count,
      (SELECT COALESCE(SUM(ps.amount_tiyn),0) FROM storage_part_sales ps WHERE ps.paid = 1 AND ps.returned_at IS NULL AND ${between("ps.created_at")}) AS revenueTiyn,
      (SELECT COALESCE(SUM(ps.amount_tiyn),0) FROM storage_part_sales ps WHERE ps.paid = 0 AND ps.returned_at IS NULL AND ${between("ps.created_at")}) AS unpaidTiyn`)
    .get<Record<string, number>>(...range, ...range, ...range)
    .catch(() => ({} as Record<string, number>));
  const methodTotals = new Map<string, { method: string; amountTiyn: number; payments: number }>();
  for (const row of [...paymentsByMethod, ...oilSalesByMethod, ...partSalesByMethod]) {
    const current = methodTotals.get(row.method) ?? { method: row.method, amountTiyn: 0, payments: 0 };
    current.amountTiyn += Number(row.amountTiyn); current.payments += Number(row.payments);
    methodTotals.set(row.method, current);
  }
  const cashIn = [...methodTotals.values()].sort((left, right) => right.amountTiyn - left.amountTiyn);

  const oilSalesRow = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM oil_sales s WHERE s.returned_at IS NULL AND ${between("s.created_at")}) AS count,
      (SELECT COALESCE(SUM(s.volume_ml),0) FROM oil_sales s WHERE s.returned_at IS NULL AND ${between("s.created_at")}) AS soldMl,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.paid = 1 AND s.payment_method <> 'writeoff' AND ${between("s.created_at")}) AS revenueTiyn,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.returned_at IS NULL AND s.paid = 0 AND ${between("s.created_at")}) AS unpaidTiyn,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.returned_at IS NOT NULL AND s.paid = 1 AND ${between("s.returned_at")}) AS returnedTiyn,
      (SELECT COUNT(*) FROM oil_sales s WHERE s.returned_at IS NOT NULL AND ${between("s.returned_at")}) AS returnedCount`)
    .get<Record<string, number>>(...range, ...range, ...range, ...range, ...range, ...range)
    .catch(() => ({} as Record<string, number>));
  const oilSales = {
    count: Number(oilSalesRow?.count ?? 0), litres: Number(oilSalesRow?.soldMl ?? 0) / 1000,
    revenueTiyn: Number(oilSalesRow?.revenueTiyn ?? 0), unpaidTiyn: Number(oilSalesRow?.unpaidTiyn ?? 0),
    returnedTiyn: Number(oilSalesRow?.returnedTiyn ?? 0), returnedCount: Number(oilSalesRow?.returnedCount ?? 0),
  };

  await ensurePaymentRefundsSchema(db).catch(() => undefined);
  const refundsRow = await db.prepare(`SELECT COALESCE(SUM(r.amount_tiyn),0) AS total, COUNT(*) AS count FROM payment_refunds r WHERE ${between("r.created_at")}`)
    .get<{ total: number; count: number }>(...range).catch(() => ({ total: 0, count: 0 }));
  // Возвраты за день — по заказам и по продажам со склада вместе: деньги из ящика уходят одинаково.
  const refunds = { total: Number(refundsRow?.total ?? 0) + oilSales.returnedTiyn, count: Number(refundsRow?.count ?? 0) + oilSales.returnedCount };

  const mechanics = await db.prepare(`SELECT emp.name, COUNT(DISTINCT j.id) AS jobs, COALESCE(SUM(e.amount_tiyn),0) AS accruedTiyn
      FROM service_jobs j JOIN employees emp ON emp.id=j.mechanic_id
      LEFT JOIN service_job_earnings e ON e.job_id=j.id AND e.employee_id=emp.id
      WHERE j.status='completed' AND ${between("j.completed_at")}
      GROUP BY emp.id, emp.name ORDER BY jobs DESC, emp.name`)
    .all<{ name: string; jobs: number; accruedTiyn: number }>(...range);

  await ensureBookingsSchema(db).catch(() => undefined);
  const tomorrowBookings = await db.prepare(`SELECT b.scheduled_at AS scheduledAt, c.name AS customerName,
      COALESCE(v.make,'') AS make, COALESCE(v.model,'') AS model, COALESCE(v.plate,'') AS plate
      FROM bookings b JOIN customers c ON c.id=b.customer_id LEFT JOIN vehicles v ON v.id=b.vehicle_id
      WHERE b.status IN ('requested','confirmed') AND ${between("b.scheduled_at")}
      ORDER BY b.scheduled_at`)
    .all<{ scheduledAt: string | Date; customerName: string; make: string; model: string; plate: string }>(bounds.tomorrowFrom, bounds.tomorrowTo)
    .catch(() => []);

  // Оценки клиентов за день — таблица появляется с оценками; без неё блока нет.
  const ratings = await db.prepare(`SELECT COUNT(*) AS count, AVG(score) AS average FROM job_ratings r WHERE ${between("r.created_at")}`)
    .get<{ count: number; average: number | null }>(...range)
    .then((row) => ({ count: Number(row?.count ?? 0), average: row?.average === null || row?.average === undefined ? null : Number(row.average) }))
    .catch(() => undefined);

  // Отдельного WhatsApp «заканчивается» нет (владелец просил 30.09.2026 не
  // слать такие сообщения) — строка в вечерней сводке, которую он и так читает.
  const lowParts = await findLowStockParts(db, await getSettingNumber(SETTING_KEYS.partsLowStockQuantity, 1, db).catch(() => 1)).catch(() => [] as LowStockPart[]);

  const completedJobs = Number(counts?.completedJobs ?? 0);
  const jobRevenueTiyn = Number(counts?.jobRevenueTiyn ?? 0);
  const cashInTiyn = cashIn.reduce((sum, row) => sum + Number(row.amountTiyn), 0);
  return {
    day: bounds.day,
    completedJobs,
    openJobs: Number(counts?.openJobs ?? 0),
    cancelledJobs: Number(counts?.cancelledJobs ?? 0),
    cashIn: cashIn.map((row) => ({ method: row.method, amountTiyn: Number(row.amountTiyn), payments: Number(row.payments) })),
    cashInTiyn,
    refundsTiyn: Number(refunds?.total ?? 0),
    refundsCount: Number(refunds?.count ?? 0),
    netCashTiyn: cashInTiyn - Number(refunds?.total ?? 0),
    jobRevenueTiyn,
    averageTicketTiyn: completedJobs > 0 ? Math.round(jobRevenueTiyn / completedJobs) : 0,
    warehouseSales: Number(counts?.warehouseSales ?? 0) + Number(partSalesRow?.count ?? 0),
    warehouseRevenueTiyn: Number(counts?.warehouseRevenueTiyn ?? 0) + Number(partSalesRow?.revenueTiyn ?? 0),
    warehouseUnpaidTiyn: Number(partSalesRow?.unpaidTiyn ?? 0),
    oilSales,
    usedMl: Number(counts?.usedMl ?? 0) + Number(oilSalesRow?.soldMl ?? 0),
    mechanics: mechanics.map((row) => ({ name: row.name, jobs: Number(row.jobs), accruedTiyn: Number(row.accruedTiyn) })),
    tomorrowBookings: tomorrowBookings.map((row) => ({
      scheduledAt: row.scheduledAt instanceof Date ? row.scheduledAt.toISOString() : String(row.scheduledAt),
      customerName: row.customerName, make: row.make, model: row.model, plate: row.plate,
    })),
    ratings,
    lowParts,
  };
}

const money = (tiyn: number) => `${Math.round(tiyn / 100).toLocaleString("ru-KZ")} ₸`;
const litres = (ml: number) => `${(ml / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л`;

export function formatDailyDigest(digest: DailyDigest): string {
  const date = new Date(`${digest.day}T12:00:00Z`).toLocaleDateString("ru-KZ", { day: "numeric", month: "long", timeZone: SERVICE_TIME_ZONE });
  const lines: string[] = [`📊 NNN SERVICE · итоги за ${date}`];

  lines.push("", `🚗 Машин закрыто: ${digest.completedJobs}${digest.cancelledJobs ? ` · отменено: ${digest.cancelledJobs}` : ""}${digest.openJobs ? ` · в работе на завтра: ${digest.openJobs}` : ""}`);
  if (digest.completedJobs > 0) lines.push(`Выручка по закрытым: ${money(digest.jobRevenueTiyn)} · средний чек ${money(digest.averageTicketTiyn)}`);
  if (digest.oilSales.count > 0) lines.push(`Масло со склада: ${digest.oilSales.count} ${digest.oilSales.count === 1 ? "продажа" : digest.oilSales.count < 5 ? "продажи" : "продаж"} · ${litres(digest.oilSales.litres * 1000)} · ${money(digest.oilSales.revenueTiyn)}${digest.oilSales.unpaidTiyn > 0 ? ` (+ опт под запись ${money(digest.oilSales.unpaidTiyn)})` : ""}`);
  if (digest.warehouseSales > 0) lines.push(`Запчасти с полки: ${digest.warehouseSales} на ${money(digest.warehouseRevenueTiyn)}${(digest.warehouseUnpaidTiyn ?? 0) > 0 ? ` (+ под запись ${money(digest.warehouseUnpaidTiyn ?? 0)})` : ""}`);
  if (digest.usedMl > 0) lines.push(`Масла ушло: ${litres(digest.usedMl)}`);

  lines.push("", "💰 Касса за день");
  if (!digest.cashIn.length) lines.push("Оплат не было");
  for (const row of digest.cashIn) lines.push(`• ${METHOD_LABEL[row.method] ?? row.method}: ${money(row.amountTiyn)} (${row.payments})`);
  if (digest.refundsCount > 0) lines.push(`• возвраты: −${money(digest.refundsTiyn)} (${digest.refundsCount})`);
  if (digest.cashIn.length || digest.refundsCount) lines.push(`Итого чистыми: ${money(digest.netCashTiyn)}`);

  if (digest.mechanics.length) {
    lines.push("", "🔧 Механики");
    for (const row of digest.mechanics) lines.push(`• ${row.name}: ${row.jobs} ${row.jobs === 1 ? "машина" : row.jobs < 5 ? "машины" : "машин"} · начислено ${money(row.accruedTiyn)}`);
  }

  if (digest.ratings && digest.ratings.count > 0 && digest.ratings.average !== null) {
    lines.push("", `⭐ Оценки клиентов: ${digest.ratings.average.toFixed(1)} из 5 (${digest.ratings.count})`);
  }

  if (digest.tomorrowBookings.length) {
    lines.push("", `📅 Записаны на завтра: ${digest.tomorrowBookings.length}`);
    for (const booking of digest.tomorrowBookings.slice(0, 8)) {
      const time = new Date(booking.scheduledAt).toLocaleTimeString("ru-KZ", { hour: "2-digit", minute: "2-digit", timeZone: SERVICE_TIME_ZONE });
      const car = [booking.make, booking.model].filter(Boolean).join(" ");
      lines.push(`• ${time} ${booking.customerName}${car ? ` — ${car}` : ""}${booking.plate ? ` ${booking.plate}` : ""}`);
    }
    if (digest.tomorrowBookings.length > 8) lines.push(`…и ещё ${digest.tomorrowBookings.length - 8}`);
  }

  if (digest.lowParts?.length) {
    lines.push("", `📦 Заканчиваются фильтры (${digest.lowParts.length}): ${lowStockPartsText(digest.lowParts, 6)} — пора заказать`);
  }

  return lines.join("\n");
}

export type DigestSendResult = { sent: boolean; skipped?: string; text: string; digest: DailyDigest };

/**
 * Собрать и отправить сводку владельцу. `force` — отправить даже если за
 * этот день уже уходила (кнопка «прислать сейчас» в кабинете).
 */
export async function sendDailyDigest(db: CrmDatabase = getDb(), options: { force?: boolean; now?: Date } = {}): Promise<DigestSendResult> {
  const now = options.now ?? new Date();
  const digest = await buildDailyDigest(db, now);
  const text = formatDailyDigest(digest);
  if (!wappiConfigured()) return { sent: false, skipped: "wappi не подключён", text, digest };
  const phone = (await getSetting(SETTING_KEYS.ownerAlertPhone, db)) || process.env.OWNER_ALERT_PHONE || "";
  if (!phone) return { sent: false, skipped: "не указан телефон владельца для алертов", text, digest };
  if (!options.force) {
    const enabled = await getSetting(SETTING_KEYS.dailyDigestEnabled, db);
    if (enabled === "0" || enabled === "false") return { sent: false, skipped: "сводка выключена в настройках", text, digest };
    const lastDay = await getSetting(DIGEST_LAST_DAY_KEY, db);
    if (lastDay === digest.day) return { sent: false, skipped: "за этот день уже отправляли", text, digest };
  }
  const result = await sendWhatsappMessage(phone, text);
  await audit("system", "daily-digest", result.ok ? "daily_digest_sent" : "daily_digest_failed", "setting", 0,
    { day: digest.day, phone, error: result.ok ? undefined : result.error }, db);
  if (!result.ok) return { sent: false, skipped: result.error, text, digest };
  // «Прислать сейчас» днём не должно глушить автосводку в 20:00: отметку
  // «за день отправлено» ставит только планировщик.
  if (!options.force) await setSettings([{ key: DIGEST_LAST_DAY_KEY, value: digest.day }], db);
  return { sent: true, text, digest };
}
