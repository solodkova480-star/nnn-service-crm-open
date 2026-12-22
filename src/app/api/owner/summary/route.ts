import { getDb } from "@/lib/db";
import { serviceDrawNetSql } from "@/lib/job-services.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { ensureWarehouseSchema } from "@/lib/warehouse";
import { after, NextResponse } from "next/server";
import { recordSystemErrorThrottled } from "@/lib/error-monitor.server";
import { channelLooksConnected } from "@/lib/whatsapp-channel.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { parseReportingPeriod, periodClause, timestampExpression } from "@/lib/reporting-period";
import { liveOrderReservation } from "@/lib/stock-reservation";
import { DEAD_STOCK_ML } from "@/lib/low-stock-alert.server";

import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { serviceOilMarkupPercent } from "@/lib/oil-catalog-pricing.server";
import { ensurePaymentRefundsSchema } from "@/lib/payment-refunds.server";
import { ratingsSummary } from "@/lib/job-ratings.server";
import { ensureExtraServicesSchema } from "@/lib/extra-services.server";
import { ensureBookingsSchema } from "@/lib/bookings.server";
import { ensureOutreachSchema } from "@/lib/customer-segments.server";
import { getSetting, SETTING_KEYS } from "@/lib/settings.server";
import { ARCHIVE_PHONE } from "@/lib/vehicle-release.server";
import { isCalculationError, isDatabaseHiccup, litresCostSql } from "@/lib/report-sql";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: сервер должен
// успеть ответить понятной ошибкой раньше, чем платформа оборвёт его молча.
export const maxDuration = 30;
/** Бюджет на запросы сводки — с запасом до обрыва платформой. */
const SUMMARY_TIME_BUDGET_MS = 22_000;

class SummaryTimeoutError extends Error {
  constructor() {
    super("База отвечает медленно — сводка не успела собраться за отведённое время. Подождите минуту и нажмите «Обновить»; если повторяется — посмотрите «Ошибки системы».");
    this.name = "SummaryTimeoutError";
  }
}

/** Одна и та же поломка блока — в журнал не чаще раза в час. */
const SUMMARY_FAILURE_ALERT_MS = 60 * 60_000;

/**
 * Сбой, который сводка пережила, — в «Ошибки системы», но с троттлингом и
 * после ответа.
 *
 * Кабинет перечитывает сводку раз в минуту и на каждом возврате во вкладку.
 * Раньше каждый упавший блок писал строку без троттлинга: постоянная поломка
 * одного запроса (нет колонки после недоехавшей миграции) давала ~60 строк в
 * час, дёргала тревогу владельцу, и настоящие ошибки в журнале тонули. Теперь
 * одна строка в час на блок (scope owner/summary.<блок>), запись — через
 * after(), чтобы не держать ответ и не потеряться при заморозке функции.
 * Заминка базы (таймаут, блокировка, обрыв соединения) не пишется вовсе: она
 * лечится повтором, а экран так и говорит.
 */
function reportSummaryFailure(block: string, request: Request, error: unknown) {
  if (isDatabaseHiccup(error)) return;
  const path = (() => { try { return new URL(request.url).pathname; } catch { return "/api/owner/summary"; } })();
  const task = () => recordSystemErrorThrottled({
    scope: `owner/summary.${block}`,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
    path,
    method: request.method,
    details: { block, code: String((error as { code?: unknown } | null)?.code ?? "") || undefined },
  }, SUMMARY_FAILURE_ALERT_MS).catch(() => false);
  try {
    after(task);
  } catch {
    // Вне запроса Next (тест, скрипт) — пишем сразу.
    void task();
  }
}

/**
 * Сводка владельца.
 *
 * Принимает период (`from`, `to` — ISO-метки времени); без него считает за всё
 * время, как раньше. Три вещи, которых здесь не хватало для управления точкой:
 *
 * 1. Выручка складывала деньги за ещё не сделанную работу с деньгами за
 *    закрытую. Теперь закрытое и принятое авансом разведены: работа, за
 *    которую заплатили, но которую не сделали, — это обязательство, а не доход.
 * 2. Наличные и переводы были неразличимы, и кассу за смену свести было
 *    нечем. Теперь выручка разбита по способу оплаты.
 * 3. Начисления механикам шли одной суммой на всех. Теперь по каждому видно
 *    начислено / выплачено / остаток — из этого получается ведомость.
 */
async function collectSummary(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  // Схема склада к показателям отношения не имеет: она нужна одному запросу
  // из двенадцати. Раньше её сбой отменял всю сводку — владелец не видел ни
  // выручки, ни работ, ни механиков из-за таблицы, которая давно на месте.
  // Сводка переживает этот сбой, но молчать о нём нельзя: без записи в журнал
  // сломанная подготовка схемы не видна никому, а склад в сводке просто пуст.
  await ensureWarehouseSchema(db).catch((error) => {
    console.error("[owner/summary] схема склада не подтвердилась", error);
    reportSummaryFailure("schema.warehouse", request, error);
  });
  // Доплаты за услуги входят в выручку заказа — их таблица должна быть на месте.
  await ensureExtraServicesSchema(db).catch((error) => {
    console.error("[owner/summary] схема доп.услуг не подтвердилась", error);
    reportSummaryFailure("schema.extras", request, error);
  });
  // Возвраты — та же оговорка: без таблицы сводка показывает нули по
  // возвратам, а не падает целиком.
  const refundsReady = await ensurePaymentRefundsSchema(db).then(() => true).catch((error) => {
    console.error("[owner/summary] схема возвратов не подтвердилась", error);
    reportSummaryFailure("schema.refunds", request, error);
    return false;
  });

  // Каждый запрос сводки замеряется: когда экран «Собираем показатели…» висит,
  // гадать, какой именно из них тормозит, — значит чинить вслепую. Замеры
  // уходят в лог сервера и возвращаются в ответе под ключом timings.
  const startedAt = Date.now();
  const marks: Array<{ sql: string; ms: number }> = [];
  const timed = {
    prepare(query: string) {
      const statement = db.prepare(query);
      const label = query.replace(/\s+/g, " ").trim().slice(0, 70);
      const watch = async <T>(run: () => Promise<T>): Promise<T> => {
        // Сводка — два десятка запросов подряд на одном соединении. Два
        // медленных выбивали 30-секундный лимит платформы без ответа вообще;
        // теперь за 8 секунд до него отвечаем словами, что база тормозит.
        if (Date.now() - startedAt > SUMMARY_TIME_BUDGET_MS) throw new SummaryTimeoutError();
        const started = Date.now();
        try { return await run(); } finally { marks.push({ sql: label, ms: Date.now() - started }); }
      };
      return {
        get: <T>(...params: unknown[]) => watch(() => statement.get<T extends Record<string, unknown> ? T : never>(...params)),
        all: <T>(...params: unknown[]) => watch(() => statement.all<T extends Record<string, unknown> ? T : never>(...params)),
        run: (...params: unknown[]) => watch(() => statement.run(...params)),
      };
    },
  };

  // Блоки, которые не посчитались. Сводка их переживает — остальные цифры
  // верны, — но молчать нельзя: ноль на месте упавшего запроса владелец читал
  // как факт («продаж со склада не было»), а совет «нажмите Обновить» не
  // помогал никогда, если падал сам расчёт. Экран называет каждый такой блок
  // и причину: сбой расчёта уходит в журнал ошибок и чинится разработчиком,
  // заминка базы лечится повтором.
  const degraded: Array<{ block: string; label: string; reason: "calculation" | "database" }> = [];
  const fallback = <T>(block: string, label: string, value: T) => (error: unknown): T => {
    // Сводка целиком не успевает — это не сбой одного блока, а общий ответ 503.
    if (error instanceof SummaryTimeoutError) throw error;
    console.error(`[owner/summary] не посчитано: ${label}`, error);
    reportSummaryFailure(block, request, error);
    degraded.push({ block, label, reason: isCalculationError(error) ? "calculation" : "database" });
    return value;
  };

  const period = parseReportingPeriod(new URL(request.url));
  // Работы считаются по дате закрытия, деньги — по дате платежа. Разрыв
  // «оплатили вчера, закрыли сегодня» показываем отдельной строкой, а не
  // прячем внутри одной цифры.
  const completedAt = periodClause(db, "j.completed_at", period);
  const paidAt = periodClause(db, "mp.created_at", period);
  const legacyOrderAt = periodClause(db, "o.created_at", period);
  const saleAt = periodClause(db, "wm.created_at", period);
  // Списанное масло считается по журналу движений склада, а не по статусу
  // работы. Работа, у которой механик закрыл одну систему из двух, остаётся «в
  // работе», хотя масло из бочки уже ушло: сводка показывала его проданным в
  // марже и нулём в «списано», и владелец не мог понять, какая из двух цифр
  // врёт. Журнал движений — единственный источник, который знает правду о том,
  // что физически покинуло склад.
  const serviceDrawAt = periodClause(db, "wm.created_at", period);
  const earnedAt = periodClause(db, "e.created_at", period);

  // Что заказ принёс — это ВСЕ его платежи: основной при приёмке и доплаты за
  // услуги, добавленные на посту. Раньше считался только основной, и доплаты
  // лежали в кассе по способам, но не в выручке: касса 25 000, выручка 20 000,
  // и разрыв рос с каждым «Добавить услугу». Один список платежей заказа — на
  // выручку, аванс, отменённые и возвраты.
  const jobPaymentsSql = `SELECT j.id AS job_id, j.payment_id FROM service_jobs j
      UNION SELECT x.job_id, x.payment_id FROM service_job_extras x WHERE x.payment_id IS NOT NULL`;
  // Списание фильтра под работу — не продажа с полки: его цена уже сидит в
  // платеже заказа, и складывать её в выручку второй раз нельзя. Под работу
  // движение подписано кодом работы (или job:ID). Деталь из заказ-наряда со
  // склада (код S-…) тоже не отсюда: движение знает только прайс позиции, а
  // деньги по факту — ручная цена, оплата и способ — лежат в storage_part_sales,
  // и считаются оттуда ниже; иначе опт под запись попадал в выручку сразу, а
  // договорная цена подменялась прайсовой.
  const shelfSaleSql = `wm.type='sale' AND wm.reference NOT LIKE 'job:%' AND wm.reference NOT LIKE 'S-%'
      AND NOT EXISTS (SELECT 1 FROM service_jobs sj WHERE sj.code = wm.reference)`;

  const metrics = await timed.prepare(`WITH job_payments AS (${jobPaymentsSql})
    SELECT
      (SELECT COUNT(*) FROM service_jobs j WHERE j.status='completed' AND ${completedAt.sql}) AS completedJobs,
      (SELECT COUNT(*) FROM service_jobs j WHERE j.status IN ('ready','in_progress')) AS openJobs,
      (SELECT COUNT(*) FROM warehouse_movements wm WHERE ${shelfSaleSql} AND ${saleAt.sql}) AS warehouseSales,
      (SELECT COALESCE(SUM(mp.amount_tiyn),0) FROM manager_payments mp
        JOIN job_payments jp ON jp.payment_id=mp.id JOIN service_jobs j ON j.id=jp.job_id
        WHERE mp.status='confirmed' AND j.status='completed' AND ${paidAt.sql}) AS jobRevenueTiyn,
      (SELECT COALESCE(SUM(mp.amount_tiyn),0) FROM manager_payments mp
        JOIN job_payments jp ON jp.payment_id=mp.id JOIN service_jobs j ON j.id=jp.job_id
        WHERE mp.status='confirmed' AND j.status IN ('ready','in_progress') AND ${paidAt.sql}) AS pendingRevenueTiyn,
      (SELECT COALESCE(SUM(o.amount_tiyn),0) FROM orders o WHERE o.status='completed' AND ${legacyOrderAt.sql}) AS legacyRevenueTiyn,
      (SELECT COALESCE(ROUND(SUM(-wm.delta_quantity * wm.unit_sale_price_tiyn)),0) FROM warehouse_movements wm
        WHERE ${shelfSaleSql} AND ${saleAt.sql}) AS warehouseRevenueTiyn,
      (SELECT COALESCE(SUM(-wm.delta_ml),0) FROM stock_movements wm
        WHERE ${serviceDrawNetSql("wm")} AND ${serviceDrawAt.sql}) AS jobUsedMl,
      (SELECT COALESCE(SUM(o.actual_volume_ml),0) FROM orders o WHERE o.status='completed' AND ${legacyOrderAt.sql}) AS legacyUsedMl`)
    .get(...completedAt.params, ...saleAt.params, ...paidAt.params, ...paidAt.params,
      ...legacyOrderAt.params, ...saleAt.params, ...serviceDrawAt.params, ...legacyOrderAt.params) as Record<string, number>;

  // Продажи масла со склада — канистры с собой и опт соседним СТО. Деньги за
  // них лежат в oil_sales, а не в платежах заказов, и до этого в отчёт
  // владельца не попадали вовсе: ящик с наличными не сходился со сводкой.
  // Неоплаченный опт — дебиторка, в выручку не идёт, показывается отдельно.
  const oilSaleAt = periodClause(db, "s.created_at", period);
  const oilReturnAt = periodClause(db, "s.returned_at", period);
  const oilSalesEmpty = { count: 0, litres: 0, revenueTiyn: 0, unpaidTiyn: 0, returnedTiyn: 0, returnedCount: 0, costTiyn: 0, soldMl: 0, marginRetailTiyn: 0, writtenOffTiyn: 0, writtenOffCount: 0, unavailable: false };
  // Списанный долг СТО (payment_method = 'writeoff') помечен оплаченным, но
  // денег за ним нет: в выручку и кассу он не идёт, а себестоимость у него
  // остаётся — масло ушло бесплатно, и маржа должна это показать.
  //
  // marginRetailTiyn — «розница» этих продаж для маржи: то, что за
  // непроданное назад масло получено или причитается (оплаченное и долг), без
  // возвращённых и без списанного долга. revenueTiyn для маржи не годится:
  // касса держит возвращённую продажу в дне продажи (возврат — отдельной
  // строкой в своём дне), а литры и закупку возвращённых маржа уже не считает
  // — розница выходила завышенной ровно на возвраты.
  const oilSalesTotals = await timed.prepare(`SELECT
      (SELECT COUNT(*) FROM oil_sales s WHERE s.returned_at IS NULL AND ${oilSaleAt.sql}) AS count,
      (SELECT COALESCE(SUM(s.volume_ml),0) FROM oil_sales s WHERE s.returned_at IS NULL AND ${oilSaleAt.sql}) AS soldMl,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.paid = 1 AND s.payment_method <> 'writeoff' AND ${oilSaleAt.sql}) AS revenueTiyn,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.returned_at IS NULL AND s.paid = 0 AND ${oilSaleAt.sql}) AS unpaidTiyn,
      (SELECT COALESCE(ROUND(SUM(${litresCostSql("s.volume_ml", "s.cost_per_liter_tiyn")})),0) FROM oil_sales s WHERE s.returned_at IS NULL AND ${oilSaleAt.sql}) AS costTiyn,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.returned_at IS NULL AND s.payment_method <> 'writeoff' AND ${oilSaleAt.sql}) AS marginRetailTiyn,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.returned_at IS NULL AND s.paid = 1 AND s.payment_method = 'writeoff' AND ${oilSaleAt.sql}) AS writtenOffTiyn,
      (SELECT COUNT(*) FROM oil_sales s WHERE s.returned_at IS NULL AND s.paid = 1 AND s.payment_method = 'writeoff' AND ${oilSaleAt.sql}) AS writtenOffCount,
      (SELECT COALESCE(SUM(s.amount_tiyn),0) FROM oil_sales s WHERE s.returned_at IS NOT NULL AND s.paid = 1 AND s.payment_method <> 'writeoff' AND ${oilReturnAt.sql}) AS returnedTiyn,
      (SELECT COUNT(*) FROM oil_sales s WHERE s.returned_at IS NOT NULL AND ${oilReturnAt.sql}) AS returnedCount`)
    .get(...oilSaleAt.params, ...oilSaleAt.params, ...oilSaleAt.params, ...oilSaleAt.params, ...oilSaleAt.params,
      ...oilSaleAt.params, ...oilSaleAt.params, ...oilSaleAt.params, ...oilReturnAt.params, ...oilReturnAt.params)
    .then((row) => ({ ...oilSalesEmpty, ...Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)])), litres: Number((row as Record<string, number> | undefined)?.soldMl ?? 0) / 1000 }))
    .catch(fallback("oilSales", "продажи масла со склада", { ...oilSalesEmpty, unavailable: true }));
  // Как и у платежей по заказам: приход остаётся в кассе по дате продажи, а
  // возврат идёт отдельной строкой по дате возврата — иначе закрытый день
  // худел бы задним числом.
  const oilSalesByMethod = await timed.prepare(`SELECT s.payment_method AS method, COALESCE(SUM(s.amount_tiyn),0) AS amountTiyn, COUNT(*) AS payments
      FROM oil_sales s WHERE s.paid = 1 AND s.payment_method <> 'writeoff' AND ${oilSaleAt.sql} GROUP BY s.payment_method`)
    .all<{ method: string; amountTiyn: number; payments: number }>(...oilSaleAt.params)
    .catch(fallback("oilSalesCash", "касса: масло со склада", [] as Array<{ method: string; amountTiyn: number; payments: number }>));
  const oilReturnsByMethod = await timed.prepare(`SELECT s.payment_method AS method, COALESCE(SUM(s.amount_tiyn),0) AS amountTiyn, COUNT(*) AS refunds
      FROM oil_sales s WHERE s.returned_at IS NOT NULL AND s.paid = 1 AND s.payment_method <> 'writeoff' AND ${oilReturnAt.sql} GROUP BY s.payment_method`)
    .all<{ method: string; amountTiyn: number; refunds: number }>(...oilReturnAt.params)
    .catch(fallback("oilReturnsCash", "касса: возвраты масла со склада", [] as Array<{ method: string; amountTiyn: number; refunds: number }>));

  // Детали из заказ-наряда со склада — по факту из storage_part_sales: ручная
  // цена × количество, признак оплаты и способ. Оплаченные — в выручку и кассу,
  // неоплаченный опт СТО — в дебиторку рядом с маслом. Возвращённые строки
  // (returned_at) в счёт не идут.
  const partSaleAt = periodClause(db, "ps.created_at", period);
  const partSalesEmpty = { count: 0, revenueTiyn: 0, unpaidTiyn: 0, costTiyn: 0, unavailable: false };
  const partSalesTotals = await timed.prepare(`SELECT
      (SELECT COUNT(*) FROM storage_part_sales ps WHERE ps.returned_at IS NULL AND ${partSaleAt.sql}) AS count,
      (SELECT COALESCE(SUM(ps.amount_tiyn),0) FROM storage_part_sales ps WHERE ps.paid = 1 AND ps.returned_at IS NULL AND ${partSaleAt.sql}) AS revenueTiyn,
      (SELECT COALESCE(SUM(ps.amount_tiyn),0) FROM storage_part_sales ps WHERE ps.paid = 0 AND ps.returned_at IS NULL AND ${partSaleAt.sql}) AS unpaidTiyn,
      (SELECT COALESCE(ROUND(SUM(ps.cost_tiyn * ps.quantity)),0) FROM storage_part_sales ps WHERE ps.returned_at IS NULL AND ${partSaleAt.sql}) AS costTiyn`)
    .get(...partSaleAt.params, ...partSaleAt.params, ...partSaleAt.params, ...partSaleAt.params)
    .then((row) => ({ ...partSalesEmpty, ...Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key, Number(value ?? 0)])) }))
    .catch(fallback("partSales", "детали со склада", { ...partSalesEmpty, unavailable: true }));
  const partSalesByMethod = await timed.prepare(`SELECT ps.payment_method AS method, COALESCE(SUM(ps.amount_tiyn),0) AS amountTiyn, COUNT(*) AS payments
      FROM storage_part_sales ps WHERE ps.paid = 1 AND ps.returned_at IS NULL AND ${partSaleAt.sql} GROUP BY ps.payment_method`)
    .all<{ method: string; amountTiyn: number; payments: number }>(...partSaleAt.params)
    .catch(fallback("partSalesCash", "касса: детали со склада", [] as Array<{ method: string; amountTiyn: number; payments: number }>));
  // «Продажи со склада» — полка по движениям плюс детали заказ-нарядов по факту.
  const warehouseSales = Number(metrics.warehouseSales) + partSalesTotals.count;
  const warehouseRevenueTiyn = Number(metrics.warehouseRevenueTiyn) + partSalesTotals.revenueTiyn;

  const revenueTiyn = Number(metrics.jobRevenueTiyn) + Number(metrics.legacyRevenueTiyn) + warehouseRevenueTiyn + oilSalesTotals.revenueTiyn;
  const usedMl = Number(metrics.jobUsedMl) + Number(metrics.legacyUsedMl);

  // Касса за смену: сколько пришло наличными, сколько на карту и Kaspi.
  const paymentsByMethod = await timed.prepare(`SELECT mp.payment_method AS method,
      COALESCE(SUM(mp.amount_tiyn),0) AS amountTiyn, COUNT(*) AS payments
    FROM manager_payments mp WHERE mp.status='confirmed' AND ${paidAt.sql}
    GROUP BY mp.payment_method ORDER BY amountTiyn DESC`).all<{ method: string; amountTiyn: number; payments: number }>(...paidAt.params);
  // Касса — это всё, что легло в ящик и на Kaspi: платежи по заказам плюс
  // оплаченные продажи масла и деталей со склада, по способу оплаты.
  const methodTotals = new Map<string, { method: string; amountTiyn: number; payments: number }>();
  for (const row of [...paymentsByMethod, ...oilSalesByMethod, ...partSalesByMethod]) {
    const current = methodTotals.get(row.method) ?? { method: row.method, amountTiyn: 0, payments: 0 };
    current.amountTiyn += Number(row.amountTiyn); current.payments += Number(row.payments);
    methodTotals.set(row.method, current);
  }
  const revenueByMethod = [...methodTotals.values()].sort((left, right) => right.amountTiyn - left.amountTiyn);

  // Возвраты за период — по дате выдачи денег, отдельной строкой кассы.
  // Платёж при возврате остаётся принятым, поэтому касса за день сходится:
  // приход − возвраты, каждый в своём дне. Отменённые заказы, по которым
  // деньги не вернули, — отдельная цифра: это деньги в кассе не за работу.
  const refundedAt = periodClause(db, "r.created_at", period);
  const emptyRefunds = { refundsTiyn: 0, refundsCount: 0, fromRevenueTiyn: 0, cancelledKeptTiyn: 0, pendingRefundedTiyn: 0 };
  const refundTotals = refundsReady
    ? await timed.prepare(`WITH job_payments AS (${jobPaymentsSql})
      SELECT
        (SELECT COALESCE(SUM(r.amount_tiyn),0) FROM payment_refunds r WHERE ${refundedAt.sql}) AS refundsTiyn,
        (SELECT COUNT(*) FROM payment_refunds r WHERE ${refundedAt.sql}) AS refundsCount,
        -- Возвраты по закрытым работам — они и уменьшают выручку. Возврат по
        -- отменённому заказу в выручку не входил, и вычитать его из неё нельзя:
        -- раньше карточка «чистыми» уходила в минус на ровном месте.
        (SELECT COALESCE(SUM(r.amount_tiyn),0) FROM payment_refunds r
          JOIN job_payments jp ON jp.payment_id = r.payment_id JOIN service_jobs j ON j.id = jp.job_id
          WHERE j.status='completed' AND ${refundedAt.sql}) AS fromRevenueTiyn,
        -- Частичные возвраты по ещё открытым заказам: аванс должен худеть на них.
        (SELECT COALESCE(SUM(r.amount_tiyn),0) FROM payment_refunds r
          JOIN manager_payments mp ON mp.id = r.payment_id
          JOIN job_payments jp ON jp.payment_id = r.payment_id JOIN service_jobs j ON j.id = jp.job_id
          WHERE j.status IN ('ready','in_progress') AND ${paidAt.sql}) AS pendingRefundedTiyn,
        (SELECT COALESCE(SUM(mp.amount_tiyn
              - COALESCE((SELECT SUM(r.amount_tiyn) FROM payment_refunds r WHERE r.payment_id = mp.id), 0)), 0)
          FROM manager_payments mp JOIN job_payments jp ON jp.payment_id=mp.id JOIN service_jobs j ON j.id=jp.job_id
          WHERE mp.status='confirmed' AND j.status='cancelled' AND ${paidAt.sql}) AS cancelledKeptTiyn`)
      .get(...refundedAt.params, ...refundedAt.params, ...refundedAt.params, ...paidAt.params, ...paidAt.params)
      .catch(fallback("refunds", "возвраты клиентам", { ...emptyRefunds, failed: true })) as typeof emptyRefunds & { failed?: boolean }
    : emptyRefunds;
  const paymentRefundsByMethod = refundsReady
    ? await timed.prepare(`SELECT r.method, COALESCE(SUM(r.amount_tiyn),0) AS amountTiyn, COUNT(*) AS refunds
        FROM payment_refunds r WHERE ${refundedAt.sql} GROUP BY r.method ORDER BY amountTiyn DESC`)
      .all<{ method: string; amountTiyn: number; refunds: number }>(...refundedAt.params)
      .catch(fallback("refundsCash", "касса: возвраты клиентам", [] as Array<{ method: string; amountTiyn: number; refunds: number }>))
    : [];
  // Возвраты по способам — и по заказам, и по продажам со склада: из ящика деньги уходят одинаково.
  const refundMethodTotals = new Map<string, { method: string; amountTiyn: number; refunds: number }>();
  for (const row of [...paymentRefundsByMethod, ...oilReturnsByMethod]) {
    const current = refundMethodTotals.get(row.method) ?? { method: row.method, amountTiyn: 0, refunds: 0 };
    current.amountTiyn += Number(row.amountTiyn); current.refunds += Number(row.refunds);
    refundMethodTotals.set(row.method, current);
  }
  const refundsByMethod = [...refundMethodTotals.values()].sort((left, right) => right.amountTiyn - left.amountTiyn);
  const pendingRefundedTiyn = Math.max(0, Number(refundTotals.pendingRefundedTiyn ?? 0));
  const refunds = {
    totalTiyn: Number(refundTotals.refundsTiyn) + oilSalesTotals.returnedTiyn, count: Number(refundTotals.refundsCount) + oilSalesTotals.returnedCount,
    /** Возвраты по ещё открытым заказам — уже вычтены из аванса. */
    pendingRefundedTiyn,
    /** Часть возвратов, которая уменьшает выручку (по закрытым работам). */
    fromRevenueTiyn: Number(refundTotals.fromRevenueTiyn),
    cancelledKeptTiyn: Math.max(0, Number(refundTotals.cancelledKeptTiyn)), byMethod: refundsByMethod,
    /** Возвраты продаж масла со склада — деньги обратно покупателю с полки. */
    oilSalesReturnedTiyn: oilSalesTotals.returnedTiyn, oilSalesReturnedCount: oilSalesTotals.returnedCount,
    unavailable: !refundsReady || Boolean((refundTotals as { failed?: boolean }).failed),
  };

  // Работы ниже прайса: сколько заказов и на сколько дешевле. Цена работы и
  // прайс на тот момент зафиксированы в строках услуг заказа — без этого
  // владелец видел один итог и не мог понять, где менеджер «договорился».
  const laborDiscount = await timed.prepare(`SELECT COUNT(DISTINCT x.job_id) AS jobs,
      COALESCE(SUM(x.list_price_tiyn - x.labor_price_tiyn), 0) AS discountTiyn,
      COALESCE(SUM(x.labor_price_tiyn), 0) AS laborTiyn
    FROM service_job_extras x JOIN service_jobs j ON j.id = x.job_id
    WHERE x.list_price_tiyn > 0 AND x.labor_price_tiyn < x.list_price_tiyn AND j.status <> 'cancelled' AND ${periodClause(db, "x.created_at", period).sql}`)
    .get<{ jobs: number; discountTiyn: number; laborTiyn: number }>(...periodClause(db, "x.created_at", period).params)
    .then((row) => ({ jobs: Number(row?.jobs ?? 0), discountTiyn: Number(row?.discountTiyn ?? 0), laborTiyn: Number(row?.laborTiyn ?? 0) }))
    .catch(fallback("laborDiscount", "работы ниже прайса", { jobs: 0, discountTiyn: 0, laborTiyn: 0 }));

  // Возврат клиентов после сообщений: работают ли напоминания и рассылка.
  // Считается по дате отправки: был ли по машине закрытый визит (или запись)
  // в 30 дней после сообщения. «Созревшие» — отправки старше 30 дней, у них
  // окно закрылось; по ним и надо двигать пороги «потерян»/кулдаун (#72).
  const messaging = await (async () => {
    // Записи и рассылки заводятся на лету — без таблицы запрос упал бы, а
    // пустая таблица значит «не рассылали», а не «не посчиталось».
    await ensureBookingsSchema(db).catch(() => undefined);
    await ensureOutreachSchema(db).catch(() => undefined);
    const window30 = 30 * 24 * 60 * 60_000;
    const matureBefore = new Date(Date.now() - window30).toISOString();
    const remindedAt = periodClause(db, "r.sent_at", period);
    const outreachAt = periodClause(db, "o.sent_at", period);
    const returnedAfterReminder = db.dialect === "postgres"
      ? `EXISTS (SELECT 1 FROM service_jobs j WHERE j.vehicle_id = r.vehicle_id AND j.status = 'completed' AND j.completed_at > r.sent_at AND j.completed_at <= r.sent_at + interval '30 days')
          OR EXISTS (SELECT 1 FROM bookings b WHERE b.vehicle_id = r.vehicle_id AND b.created_at > r.sent_at AND b.created_at <= r.sent_at + interval '30 days')`
      : `EXISTS (SELECT 1 FROM service_jobs j WHERE j.vehicle_id = r.vehicle_id AND j.status = 'completed' AND replace(j.completed_at, ' ', 'T') > replace(r.sent_at, ' ', 'T') AND replace(j.completed_at, ' ', 'T') <= datetime(replace(r.sent_at, ' ', 'T'), '+30 days'))
          OR EXISTS (SELECT 1 FROM bookings b WHERE b.vehicle_id = r.vehicle_id AND replace(b.created_at, ' ', 'T') > replace(r.sent_at, ' ', 'T') AND replace(b.created_at, ' ', 'T') <= datetime(replace(r.sent_at, ' ', 'T'), '+30 days'))`;
    const returnedAfterOutreach = db.dialect === "postgres"
      ? `EXISTS (SELECT 1 FROM service_jobs j WHERE j.customer_id = o.customer_id AND j.status = 'completed' AND j.completed_at > o.sent_at AND j.completed_at <= o.sent_at + interval '30 days')
          OR EXISTS (SELECT 1 FROM bookings b WHERE b.customer_id = o.customer_id AND b.created_at > o.sent_at AND b.created_at <= o.sent_at + interval '30 days')`
      : `EXISTS (SELECT 1 FROM service_jobs j WHERE j.customer_id = o.customer_id AND j.status = 'completed' AND replace(j.completed_at, ' ', 'T') > replace(o.sent_at, ' ', 'T') AND replace(j.completed_at, ' ', 'T') <= datetime(replace(o.sent_at, ' ', 'T'), '+30 days'))
          OR EXISTS (SELECT 1 FROM bookings b WHERE b.customer_id = o.customer_id AND replace(b.created_at, ' ', 'T') > replace(o.sent_at, ' ', 'T') AND replace(b.created_at, ' ', 'T') <= datetime(replace(o.sent_at, ' ', 'T'), '+30 days'))`;
    const empty = { sent: 0, matured: 0, returned: 0 };
    const reminders = await timed.prepare(`SELECT COUNT(*) AS sent,
        SUM(CASE WHEN ${timestampExpression(db, "r.sent_at")} <= ? THEN 1 ELSE 0 END) AS matured,
        SUM(CASE WHEN ${timestampExpression(db, "r.sent_at")} <= ? AND (${returnedAfterReminder}) THEN 1 ELSE 0 END) AS returned
      FROM service_reminders r WHERE r.status = 'sent' AND r.sent_at IS NOT NULL AND ${remindedAt.sql}`)
      .get<typeof empty>(matureBefore, matureBefore, ...remindedAt.params)
      .catch(fallback("reminders", "возврат клиентов после напоминаний", empty));
    const outreach = await timed.prepare(`SELECT COUNT(*) AS sent,
        SUM(CASE WHEN ${timestampExpression(db, "o.sent_at")} <= ? THEN 1 ELSE 0 END) AS matured,
        SUM(CASE WHEN ${timestampExpression(db, "o.sent_at")} <= ? AND (${returnedAfterOutreach}) THEN 1 ELSE 0 END) AS returned
      FROM customer_outreach o WHERE ${outreachAt.sql}`)
      .get<typeof empty>(matureBefore, matureBefore, ...outreachAt.params)
      .catch(fallback("outreach", "возврат клиентов после рассылки", empty));
    const shape = (row: typeof empty | undefined) => ({ sent: Number(row?.sent ?? 0), matured: Number(row?.matured ?? 0), returned: Number(row?.returned ?? 0) });
    return { reminders: shape(reminders), outreach: shape(outreach) };
  })();

  // Физический остаток и доступный — разные числа: часть масла уже обещана
  // открытым работам. Владелец видел только первое и не понимал, почему
  // приёмка отвечает «нет доступной бочки» на полной бочке.
  //
  // Резерв собирается один раз на все бочки и подмешивается джойном: раньше тот
  // же коррелированный подзапрос стоял и в reservedMl, и в availableMl — база
  // разворачивала его дважды на каждую бочку ради одного и того же числа.
  const containers = await timed.prepare(`WITH job_reserve AS (
        SELECT ji.container_id AS container_id, SUM(ji.expected_volume_ml) AS ml
        FROM service_job_items ji JOIN service_jobs sj ON sj.id = ji.job_id
        WHERE sj.status IN ('ready','in_progress') AND ji.actual_volume_ml IS NULL
        GROUP BY ji.container_id
      ), order_reserve AS (
        SELECT o.container_id AS container_id, SUM(o.expected_volume_ml) AS ml
        FROM orders o WHERE ${liveOrderReservation(db)} GROUP BY o.container_id
      )
      SELECT c.id, c.code, c.nominal_ml AS nominalMl, c.remaining_ml AS remainingMl,
        COALESCE(jr.ml, 0) + COALESCE(orr.ml, 0) AS reservedMl,
        c.remaining_ml - COALESCE(jr.ml, 0) - COALESCE(orr.ml, 0) AS availableMl,
        c.status, c.opened_at AS openedAt, p.name AS productName, p.viscosity,
        c.kind, c.cost_per_liter_tiyn AS costPerLiterTiyn
      FROM containers c JOIN products p ON p.id = c.product_id
      LEFT JOIN job_reserve jr ON jr.container_id = c.id
      LEFT JOIN order_reserve orr ON orr.container_id = c.id
      ORDER BY c.id`).all();

  // Донья: на такой остаток не залить ни одну машину — его списывают или
  // сливают вместе, а не заказывают под него новую бочку.
  const deadStock = await timed.prepare(`SELECT c.id, c.code, c.remaining_ml AS remainingMl,
      p.name AS productName, p.viscosity
    FROM containers c JOIN products p ON p.id = c.product_id
    WHERE c.status = 'open' AND c.remaining_ml > 0 AND c.remaining_ml < ?
    ORDER BY c.remaining_ml`).all(DEAD_STOCK_ML);

  // Двадцать последних строк журнала. LIMIT стоял снаружи UNION ALL, и база
  // была обязана собрать обе ветки целиком — всю историю заказов и всю историю
  // работ со всеми джойнами, — отсортировать её и выбросить всё, кроме
  // двадцати строк. Теперь каждая ветка приносит свои двадцать: последние
  // двадцать из объединения всегда лежат в объединении двух последних двадцаток.
  // Ветки обёрнуты в подзапросы с алиасом, а не в скобки: скобки вокруг ветки
  // UNION ALL — синтаксическая ошибка в SQLite, на котором идёт разработка.
  // Заодно оплата по работе перестала быть подписью-константой: отменённый с
  // возвратом платёж показывался в колонке «Оплата» как принятый менеджером.
  const orders = await timed.prepare(`SELECT * FROM (
      SELECT * FROM (SELECT o.id, o.code, o.status, o.payment_status AS paymentStatus,
          o.amount_tiyn AS amountTiyn, o.created_at AS createdAt,
          v.make, v.model, v.plate, e.name AS mechanicName
        FROM orders o JOIN vehicles v ON v.id = o.vehicle_id
        JOIN employees e ON e.id = o.mechanic_id
        ORDER BY o.created_at DESC LIMIT 20) recent_orders
      UNION ALL
      SELECT * FROM (SELECT 1000000+j.id AS id, j.code, j.status,
          CASE WHEN mp.status = 'confirmed' THEN 'manager_confirmed' ELSE 'unpaid' END AS paymentStatus,
          mp.amount_tiyn AS amountTiyn, j.created_at AS createdAt, v.make, v.model, v.plate, e.name AS mechanicName
        FROM service_jobs j JOIN manager_payments mp ON mp.id=j.payment_id JOIN vehicles v ON v.id=j.vehicle_id
        -- Внешнее соединение: работу могут завести без механика, и она висит
        -- в журнале, пока его не назначат. Внутреннее выбрасывало бы свежие
        -- заказы из ленты владельца до момента, когда механик появится.
        LEFT JOIN employees e ON e.id=j.mechanic_id
        ORDER BY j.created_at DESC LIMIT 20) recent_jobs
    ) merged ORDER BY createdAt DESC LIMIT 20`).all();

  // legacyTiyn — начисления прошлого потока заказов. Итог складывает обе
  // таблицы, а ведомость по механикам и выплата работают только с новой:
  // расхождение между «начислено» и суммой строк ведомости объясняется ровно
  // этой цифрой, и раньше объяснить его было нечем.
  const earnings = await timed.prepare(`SELECT
      (SELECT COALESCE(SUM(e.amount_tiyn),0) FROM earnings e WHERE ${earnedAt.sql})
        + (SELECT COALESCE(SUM(e.amount_tiyn),0) FROM service_job_earnings e WHERE ${earnedAt.sql}) AS totalTiyn,
      (SELECT COUNT(*) FROM earnings e WHERE ${earnedAt.sql})
        + (SELECT COUNT(*) FROM service_job_earnings e WHERE ${earnedAt.sql}) AS jobs,
      (SELECT COALESCE(SUM(e.amount_tiyn),0) FROM earnings e WHERE ${earnedAt.sql}) AS legacyTiyn`)
    .get(...earnedAt.params, ...earnedAt.params, ...earnedAt.params, ...earnedAt.params, ...earnedAt.params);

  // Ведомость: по каждому механику начислено, выплачено и сколько за нами.
  const earningsByMechanic = await timed.prepare(`SELECT emp.id AS employeeId, emp.name, emp.active,
      COALESCE(SUM(e.amount_tiyn),0) AS accruedTiyn,
      COALESCE(SUM(CASE WHEN e.status='paid' THEN e.amount_tiyn ELSE 0 END),0) AS paidTiyn,
      COALESCE(SUM(CASE WHEN e.status<>'paid' THEN e.amount_tiyn ELSE 0 END),0) AS dueTiyn,
      COUNT(e.id) AS jobs
    FROM service_job_earnings e JOIN employees emp ON emp.id=e.employee_id
    WHERE ${earnedAt.sql}
    GROUP BY emp.id, emp.name, emp.active ORDER BY dueTiyn DESC, accruedTiyn DESC`).all(...earnedAt.params);

  // Наценка сервиса нужна обоим денежным запросам ниже: у масел без своей
  // цены именно она превращает закупку в цену для клиента.
  await ensureOilMarkupSchema(db);
  const defaultMarkupPercent = await serviceOilMarkupPercent(db);

  // Маржа по маслу: во что обошлось залитое и сколько за него получено.
  // Раньше по главному товару сервиса считалась только выручка, а
  // себестоимость не хранилась вовсе.
  // Залитое на посту — по цене поста (формула та же, что в кассе приёмки);
  // проданное со склада — по фактической цене из oil_sales: опт по 15 % и
  // канистры по ценнику раньше считались тут как розница по наценке бочки, а
  // возвращённые продажи оставались проданными.
  // Цена литра берётся та, что была зафиксирована в момент списания; у
  // строк, записанных до этого, цены нет — для них считается сегодняшняя, и
  // доля таких литров отдаётся экрану: владелец должен знать, что эта часть
  // маржи «плывёт» вместе с наценкой.
  //
  // Масло клиента СТО, залитое в работе, — это и списание под работу в
  // журнале склада, и строка долга СТО в oil_sales (recordWorkshopOilDebt).
  // Раньше маржа брала обе: литры и закупка по таким работам шли дважды, а в
  // рознице стояла цена поста плюс сумма долга; после «Списать долг» розница
  // по движению оставалась. Теперь такая работа считается один раз — по строке
  // долга: литры и закупка из неё, розница — сумма долга (0, если долг списан).
  // Списание под работу пропускается, только если по этой же работе и этой же
  // таре есть живая строка долга: работа СТО, у которой долг не записался,
  // остаётся в марже по движению, как обычная.
  const workshopDebtDrawSql = `(m.type = 'service' AND m.job_id IS NOT NULL AND EXISTS (SELECT 1 FROM oil_sales ws
      WHERE ws.job_id = m.job_id AND ws.container_id = m.container_id AND ws.buyer_kind = 'workshop' AND ws.returned_at IS NULL))`;
  const oilMargin = await timed.prepare(`SELECT
      COALESCE(SUM(-m.delta_ml), 0) AS soldMl,
      COALESCE(ROUND(SUM(${litresCostSql("-m.delta_ml", "c.cost_per_liter_tiyn")})), 0) AS costTiyn,
      COALESCE(ROUND(SUM(${litresCostSql("-m.delta_ml", movementSalePriceSql())})), 0) AS retailTiyn,
      COALESCE(SUM(CASE WHEN c.cost_per_liter_tiyn = 0 THEN -m.delta_ml ELSE 0 END), 0) AS unpricedMl,
      COALESCE(SUM(CASE WHEN m.sale_price_per_liter_tiyn IS NULL THEN -m.delta_ml ELSE 0 END), 0) AS todayPricedMl
    FROM stock_movements m
    JOIN containers c ON c.id = m.container_id
    JOIN products p ON p.id = c.product_id
    WHERE ${serviceDrawNetSql("m")} AND NOT ${workshopDebtDrawSql} AND ${periodClause(db, "m.created_at", period).sql}`)
    .get<{ soldMl: number; costTiyn: number; retailTiyn: number; unpricedMl: number; todayPricedMl: number }>(defaultMarkupPercent, ...periodClause(db, "m.created_at", period).params)
    .then((row) => ({
      soldMl: Number(row?.soldMl ?? 0) + oilSalesTotals.soldMl,
      costTiyn: Number(row?.costTiyn ?? 0) + oilSalesTotals.costTiyn,
      retailTiyn: Number(row?.retailTiyn ?? 0) + oilSalesTotals.marginRetailTiyn,
      unpricedMl: Number(row?.unpricedMl ?? 0),
      /** Литры, списанные до фиксации цен: посчитаны по сегодняшней наценке. */
      todayPricedMl: Number(row?.todayPricedMl ?? 0),
      /** Продажи со склада не посчитались — маржа только по заливкам на посту. */
      withoutShelfSales: oilSalesTotals.unavailable,
    }))
    // Нули вместо отказа читались владельцем как факт: «на масле не заработали
    // ничего». Отдаём признак «не посчитано» — экран скажет об этом словами, а
    // не выдаст оборванный запрос за нулевую маржу.
    .catch(fallback("oilMargin", "маржа по маслу", { soldMl: 0, costTiyn: 0, retailTiyn: 0, unpricedMl: 0, todayPricedMl: 0, withoutShelfSales: false, unavailable: true }));

  // Переделки по гарантии: сколько масла ушло на исправление собственного
  // брака и кто его допустил. Раньше это было неотличимо от обычных замен.
  const warranty = await timed.prepare(`SELECT COUNT(DISTINCT j.id) AS jobs,
      COALESCE(SUM(-m.delta_ml), 0) AS lostMl,
      COALESCE(ROUND(SUM(${litresCostSql("-m.delta_ml", movementSalePriceSql())})), 0) AS lostTiyn
    FROM service_jobs j
    JOIN stock_movements m ON m.job_id = j.id AND m.type = 'loss'
    JOIN containers c ON c.id = m.container_id
    JOIN products p ON p.id = c.product_id
    WHERE j.warranty_for_job_id IS NOT NULL AND j.status = 'completed' AND ${completedAt.sql}`)
    .get(defaultMarkupPercent, ...completedAt.params)
    .catch(fallback("warranty", "переделки по гарантии", { jobs: 0, lostMl: 0, lostTiyn: 0, unavailable: true }));

  const warrantyByMechanic = await timed.prepare(`SELECT e.id AS employeeId, e.name,
      COUNT(DISTINCT j.id) AS jobs, COALESCE(SUM(-m.delta_ml), 0) AS lostMl
    FROM service_jobs j
    JOIN service_jobs original ON original.id = j.warranty_for_job_id
    JOIN employees e ON e.id = original.mechanic_id
    LEFT JOIN stock_movements m ON m.job_id = j.id AND m.type = 'loss'
    WHERE j.warranty_for_job_id IS NOT NULL AND j.status = 'completed' AND ${completedAt.sql}
    GROUP BY e.id, e.name ORDER BY jobs DESC`).all(...completedAt.params)
    .catch(fallback("warrantyByMechanic", "переделки по механикам", [] as Record<string, unknown>[]));

  // id журнала отдаётся наружу: экран рисует список по нему, а не по номеру
  // строки в массиве — иначе при обновлении сводки React переиспользует чужие
  // строки и подпись события меняется под уже прочитанной датой.
  const auditEvents = await timed.prepare(`SELECT id, action, entity_type AS entityType, entity_id AS entityId,
      created_at AS createdAt FROM audit_events ORDER BY id DESC LIMIT 12`).all();
  const reminders = await timed.prepare(`SELECT r.id, r.system, r.target_mileage_km AS targetMileageKm,
      r.scheduled_at AS scheduledAt, r.status, c.name AS customerName, c.phone, v.make, v.model, v.plate,
      CASE WHEN r.service_record_id IS NULL OR EXISTS (SELECT 1 FROM service_job_records rec JOIN service_job_items i ON i.id = rec.item_id
        WHERE rec.id = r.service_record_id AND i.selection_evidence LIKE ?) THEN 1 ELSE 0 END AS breakIn
    FROM service_reminders r JOIN customers c ON c.id=r.customer_id JOIN vehicles v ON v.id=r.vehicle_id
    WHERE r.status IN ('scheduled','ready','failed') ORDER BY r.scheduled_at LIMIT 12`)
    // Шаблон — параметром: адаптер Postgres оборачивает camelCase-слово в кавычки
    // даже внутри строкового литерала, и '%"breakIn":true%' переставал совпадать.
    .all('%"breakIn":true%');

  // Клиенты: наши и от СТО-партнёров (контрактные моторы с нашим обкаточным
  // маслом). По каждому СТО — сколько клиентов и машин привели, сколько из них
  // уже приехали к нам на замену, сколько ждут конца обкатки. Колонки
  // заводятся на лету — без них блок пустой, а не сломанный экран.
  const clients = await (async () => {
    const empty = { own: 0, fromWorkshops: 0, awaitingBreakIn: 0, byWorkshop: [] as Array<{ workshopId: number; workshopName: string; customers: number; vehicles: number; returned: number; awaitingBreakIn: number }> };
    try {
      const rows = await timed.prepare(`SELECT c.workshop_id AS workshopId, w.name AS workshopName,
          COUNT(DISTINCT c.id) AS customers, COUNT(DISTINCT v.id) AS vehicles,
          COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM service_jobs j WHERE j.customer_id = c.id AND j.status = 'completed') THEN c.id END) AS returned,
          COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM service_reminders r WHERE r.customer_id = c.id AND r.service_record_id IS NULL AND r.status IN ('scheduled','ready')) THEN c.id END) AS awaitingBreakIn
        FROM customers c
        LEFT JOIN wholesale_buyers w ON w.id = c.workshop_id
        LEFT JOIN vehicles v ON v.customer_id = c.id
        WHERE c.merged_into_id IS NULL AND c.phone <> ?
        GROUP BY c.workshop_id, w.name`)
        .all<{ workshopId: number | null; workshopName: string | null; customers: number; vehicles: number; returned: number; awaitingBreakIn: number }>(ARCHIVE_PHONE);
      const byWorkshop = rows.filter((row) => row.workshopId !== null).map((row) => ({
        workshopId: Number(row.workshopId), workshopName: String(row.workshopName ?? `СТО #${row.workshopId}`),
        customers: Number(row.customers ?? 0), vehicles: Number(row.vehicles ?? 0), returned: Number(row.returned ?? 0), awaitingBreakIn: Number(row.awaitingBreakIn ?? 0),
      })).sort((left, right) => right.customers - left.customers);
      return {
        own: rows.filter((row) => row.workshopId === null).reduce((sum, row) => sum + Number(row.customers ?? 0), 0),
        fromWorkshops: byWorkshop.reduce((sum, row) => sum + row.customers, 0),
        awaitingBreakIn: rows.reduce((sum, row) => sum + Number(row.awaitingBreakIn ?? 0), 0),
        byWorkshop,
      };
    } catch (error) {
      return fallback("clients", "клиенты по СТО", empty)(error);
    }
  })();

  // Оценки клиентов за период: средний балл, разбивка, свежие комментарии,
  // по механикам. Без таблицы — пустая сводка, а не отказ всего экрана.
  const ratings = await ratingsSummary(db, period)
    .catch(fallback("ratings", "оценки клиентов", { count: 0, average: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, recent: [], byMechanic: [], unavailable: true }));

  const totalMs = Date.now() - startedAt;
  const slowest = [...marks].sort((left, right) => right.ms - left.ms).slice(0, 3)
    .map((mark) => `${mark.ms}мс ${mark.sql}`).join(" | ");
  console.log(`[owner/summary] ${totalMs}мс, запросов ${marks.length}. Самые долгие: ${slowest}`);

  return NextResponse.json({
    period,
    metrics: {
      ...metrics,
      // Аванс — минус то, что по открытым заказам уже вернули частями.
      pendingRevenueTiyn: Math.max(0, Number(metrics.pendingRevenueTiyn) - pendingRefundedTiyn),
      revenueTiyn,
      // Полка плюс детали заказ-нарядов со склада (по факту, а не по прайсу).
      warehouseSales,
      warehouseRevenueTiyn,
      // Чистыми: валовая выручка минус возвраты по тому, что в неё входило —
      // закрытые работы и продажи со склада. Возвраты по отменённым и открытым
      // заказам её не уменьшают (их платежей в ней не было).
      netRevenueTiyn: revenueTiyn - refunds.fromRevenueTiyn - refunds.oilSalesReturnedTiyn,
      refundsTiyn: refunds.fromRevenueTiyn + refunds.oilSalesReturnedTiyn,
      /** Продажи масла со склада внутри выручки — отдельной цифрой. */
      oilSalesRevenueTiyn: oilSalesTotals.revenueTiyn,
      /** В выручке нет части денег: блок продаж со склада не посчитался. */
      revenueIncomplete: oilSalesTotals.unavailable || partSalesTotals.unavailable,
      usedMl,
      // Старое поле «Заказы» складывало работы, заказы прошлого потока и
      // строки продаж со склада — числу нельзя было верить.
      orders: Number(metrics.completedJobs) + warehouseSales,
    },
    revenueByMethod,
    refunds,
    laborDiscount,
    messaging,
    // Пустой телефон владельца — алерты и сводка молчат без следа: скажем на экране.
    alerts: {
      ownerPhoneMissing: !((await getSetting(SETTING_KEYS.ownerAlertPhone, db).catch(() => "")) || process.env.OWNER_ALERT_PHONE || ""),
      // То же «подключён», что в настройках и на плашке: по состоянию канала,
      // а не по наличию ключей (без обращения к Wappi — сводка и так тяжёлая).
      whatsappConnected: await channelLooksConnected(db).catch(() => false),
    },
    oilSales: oilSalesTotals,
    /** Детали заказ-нарядов со склада: по факту продажи; unpaidTiyn — опт СТО под запись, в кассе нет. */
    partSales: partSalesTotals,
    ratings,
    oilMargin,
    warranty,
    warrantyByMechanic,
    containers,
    deadStock,
    orders,
    earnings,
    earningsByMechanic,
    auditEvents,
    reminders,
    clients,
    /** Что не посчиталось и почему — экран называет это словами, а не нулём. */
    degraded,
    // Замеры видны и в логах сервера, и в ответе: когда сводка тормозит,
    // сразу понятно, какой именно запрос её держит.
    timings: { totalMs: Date.now() - startedAt, steps: marks.sort((left, right) => right.ms - left.ms).slice(0, 6) },
  });
}

/**
 * Сбой базы — ответ словами, а не пустой 500.
 *
 * Из двенадцати запросов сводки защищены были три; любой отказ на остальных
 * уходил наружу необработанным, и владелец получал служебную страницу
 * платформы без тела. По ней нельзя понять ни причину, ни стоит ли повторять.
 */
/**
 * Цена литра для клиента внутри запроса отчёта.
 *
 * Повторяет `oilSalePrice`: вписанная вручную цена сильнее наценки, наценка
 * считается от закупки бочки, а без закупки остаётся прайс каталога. Порядок
 * округлений тот же — сначала до тиына, потом до целых тенге, — иначе отчёт
 * разойдётся с кассой на копейки и владелец будет искать несуществующую
 * недостачу. Расхождение стережёт тест «отчёт считает выручку по той же цене,
 * что и касса».
 *
 * Оговорка: цена берётся сегодняшняя. Поднятая наценка меняет и выручку
 * прошлых периодов — чтобы этого не было, цену надо фиксировать в момент
 * списания, отдельной колонкой в движениях склада.
 */
function salePricePerLiterSql(): string {
  return `COALESCE(p.sale_price_per_liter_tiyn,
    CASE WHEN c.cost_per_liter_tiyn > 0
      THEN ROUND(ROUND(c.cost_per_liter_tiyn * (1 + COALESCE(p.markup_percent, ?) / 100.0)) / 100.0) * 100
      ELSE p.price_per_liter_tiyn END)`;
}

/**
 * Цена литра по строке движения `m`: зафиксированная при списании, а для
 * строк, записанных до этого, — сегодняшняя по формуле выше.
 */
function movementSalePriceSql(): string {
  return `COALESCE(m.sale_price_per_liter_tiyn, ${salePricePerLiterSql()})`;
}

export async function GET(request: Request) {
  try {
    return await collectSummary(request);
  } catch (error) {
    if (error instanceof SummaryTimeoutError) {
      // Медленная база — не поломка кода, но если сводка не собирается час
      // подряд, владельцу стоит это видеть: одна строка в час, а не каждая минута.
      reportSummaryFailure("timeout", request, error);
      return NextResponse.json({ error: error.message, slow: true }, { status: 503, headers: { "Retry-After": "30" } });
    }
    return ownerRouteFailure("owner/summary", request, error, "Показатели не посчитались — сбой на стороне сервиса.");
  }
}
