import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { periodClause, timestampExpression, type ReportingPeriod } from "@/lib/reporting-period";
import { litresCostSql } from "@/lib/report-sql";
import {
  BUYER_LABELS, METHOD_ORDER, almatyDate, cashByDay, cashSummary, paymentLabel, paymentLines, stockBalances,
  type BuyerKind, type CashDay, type CashEvent, type CashRow, type CashSummary, type JobExtra, type JobOilItem, type SalesLine, type StockFlow, type StockRow,
} from "@/lib/accounting";
import { buildXlsx, type XlsxSheet } from "@/lib/xlsx";
import { listInvoiceDocuments, type InvoiceDocument } from "@/lib/invoice-documents.server";

/**
 * Отчёт для бухгалтера за период: касса, касса по дням, реестр продаж,
 * возвраты, поступления по накладным и движение склада.
 *
 * Деньги — кассовым методом, по тем же правилам, что «Обзор и финансы»:
 * платёж по заказу — в день платежа (только принятые, сторнированные при
 * исправлении суммы не считаются), масло и детали со склада — в день продажи
 * и только оплаченные, возвраты — отдельной строкой в день выдачи денег.
 */

export type RefundLine = { at: string; document: string; buyer: string; amountTiyn: number; method: string; reason: string; source: string };
export type PurchaseLine = { at: string; document: string; supplier: string; item: string; code: string; unit: "л" | "шт"; quantity: number; unitCostTiyn: number; amountTiyn: number };
export type StockLine = StockRow & ReturnType<typeof stockBalances> & { closingCostTiyn: number };

export type AccountingReport = {
  period: ReportingPeriod;
  generatedAt: string;
  cash: CashSummary;
  days: CashDay[];
  sales: SalesLine[];
  refunds: RefundLine[];
  purchases: PurchaseLine[];
  /** Сканы накладных поставщиков, загруженные за период. */
  documents: InvoiceDocument[];
  stock: StockLine[];
  facts: {
    salesGoodsTiyn: number; salesServicesTiyn: number;
    /** Опт и детали в долг за период — не в кассе. */
    unpaidTiyn: number;
    /** Списанный долг СТО: товар ушёл, денег нет. */
    writtenOffTiyn: number;
    stoFreeJobs: number; stoFreeLitres: number;
    warrantyJobs: number;
    /** Оплачено, а работа ещё не закрыта на конец выгрузки. */
    openJobsPaidTiyn: number;
    purchasesTiyn: number;
    invoiceDocuments: number;
  };
  warnings: string[];
};

type Row = Record<string, unknown>;
const iso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value ?? "");
const num = (value: unknown) => Number(value ?? 0) || 0;
const str = (value: unknown) => String(value ?? "").trim();

/** IN-список кусками: у SQLite и Postgres свои пределы числа параметров. */
async function inChunks<T>(ids: Array<number | string>, run: (placeholders: string, chunk: Array<number | string>) => Promise<T[]>): Promise<T[]> {
  const unique = [...new Set(ids)];
  const out: T[] = [];
  for (let start = 0; start < unique.length; start += 400) {
    const chunk = unique.slice(start, start + 400);
    out.push(...await run(chunk.map(() => "?").join(", "), chunk));
  }
  return out;
}

function stoMark(evidence: unknown): { name: string; breakIn: boolean } | null {
  try {
    const parsed = (typeof evidence === "string" ? JSON.parse(evidence || "{}") : evidence ?? {}) as { stoNoCharge?: { workshopId?: unknown; workshopName?: unknown }; breakIn?: unknown };
    if (!parsed.stoNoCharge || !(Number(parsed.stoNoCharge.workshopId) > 0)) return null;
    return { name: str(parsed.stoNoCharge.workshopName) || "СТО", breakIn: parsed.breakIn === true };
  } catch {
    return null;
  }
}

const productTitle = (name: unknown, viscosity: unknown) => {
  const base = str(name); const visc = str(viscosity);
  return visc && !base.toLowerCase().includes(visc.toLowerCase()) ? `${base} ${visc}` : base || "масло";
};

export async function buildAccountingReport(db: CrmDatabase, period: ReportingPeriod): Promise<AccountingReport> {
  const warnings: string[] = [];
  const soft = <T,>(label: string, fallback: T) => (error: unknown): T => {
    console.error(`[accounting] ${label}`, error);
    warnings.push(`Не собралось: ${label} — в отчёте этой части нет, сообщите разработчику`);
    return fallback;
  };

  /* ----- платежи по заказам ----- */
  const paidAt = periodClause(db, "mp.created_at", period);
  const payments = await db.prepare(`SELECT mp.id, mp.created_at AS createdAt, mp.amount_tiyn AS amountTiyn, mp.payment_method AS method,
      mp.reference, c.name AS customerName, c.phone AS customerPhone
    FROM manager_payments mp JOIN customers c ON c.id = mp.customer_id
    WHERE mp.status = 'confirmed' AND ${paidAt.sql}
    ORDER BY mp.created_at, mp.id`).all<Row>(...paidAt.params);
  const paymentIds = payments.map((row) => num(row.id));

  const jobColumns = `j.id, j.code, j.status, j.payment_id AS paymentId, j.warranty_for_job_id AS warrantyFor, v.plate, v.make, v.model`;
  const mainJobs = await inChunks<Row>(paymentIds, (marks, chunk) => db.prepare(`SELECT ${jobColumns}
      FROM service_jobs j LEFT JOIN vehicles v ON v.id = j.vehicle_id WHERE j.payment_id IN (${marks})`).all<Row>(...chunk));
  const topUps = await inChunks<Row>(paymentIds, (marks, chunk) => db.prepare(`SELECT DISTINCT x.job_id AS jobId, x.payment_id AS paymentId
      FROM service_job_extras x WHERE x.payment_id IN (${marks})`).all<Row>(...chunk)).catch(soft("доплаты за услуги", [] as Row[]));
  const jobById = new Map<number, Row>();
  for (const job of mainJobs) jobById.set(num(job.id), job);
  const missingJobIds = topUps.map((row) => num(row.jobId)).filter((id) => !jobById.has(id));
  for (const job of await inChunks<Row>(missingJobIds, (marks, chunk) => db.prepare(`SELECT ${jobColumns}
      FROM service_jobs j LEFT JOIN vehicles v ON v.id = j.vehicle_id WHERE j.id IN (${marks})`).all<Row>(...chunk))) jobById.set(num(job.id), job);
  const jobIds = [...jobById.keys()];

  const items = await inChunks<Row>(jobIds, (marks, chunk) => db.prepare(`SELECT ji.job_id AS jobId, ji.system, ji.expected_volume_ml AS expectedMl,
      ji.actual_volume_ml AS actualMl, ji.selection_evidence AS evidence, p.name AS productName, p.viscosity
    FROM service_job_items ji LEFT JOIN products p ON p.id = ji.product_id WHERE ji.job_id IN (${marks}) ORDER BY ji.id`).all<Row>(...chunk));
  const extras = await inChunks<Row>(jobIds, (marks, chunk) => db.prepare(`SELECT x.job_id AS jobId, x.payment_id AS paymentId, x.label,
      x.part_sku AS partSku, x.part_price_tiyn AS partPriceTiyn, x.labor_price_tiyn AS laborPriceTiyn,
      x.fluid_volume_ml AS fluidVolumeMl, x.fluid_price_tiyn AS fluidPriceTiyn, wi.name AS partName, fp.name AS fluidName, fp.viscosity AS fluidType
    FROM service_job_extras x LEFT JOIN warehouse_items wi ON wi.id = x.warehouse_item_id LEFT JOIN products fp ON fp.id = x.fluid_product_id
    WHERE x.job_id IN (${marks}) ORDER BY x.id`).all<Row>(...chunk)).catch(soft("услуги и детали заказов", [] as Row[]));

  const itemsByJob = new Map<number, Row[]>();
  for (const item of items) itemsByJob.set(num(item.jobId), [...(itemsByJob.get(num(item.jobId)) ?? []), item]);
  const extrasByJob = new Map<number, Row[]>();
  for (const extra of extras) extrasByJob.set(num(extra.jobId), [...(extrasByJob.get(num(extra.jobId)) ?? []), extra]);
  const mainJobByPayment = new Map<number, Row>();
  for (const job of mainJobs) mainJobByPayment.set(num(job.paymentId), job);
  const topUpJobByPayment = new Map<number, number>();
  for (const row of topUps) topUpJobByPayment.set(num(row.paymentId), num(row.jobId));

  const toExtra = (row: Row): JobExtra => ({
    paymentId: row.paymentId === null || row.paymentId === undefined ? null : num(row.paymentId),
    label: str(row.label) || "Услуга", partName: str(row.partName) || null, partSku: str(row.partSku) || null,
    partPriceTiyn: num(row.partPriceTiyn), laborPriceTiyn: num(row.laborPriceTiyn),
    fluidName: [str(row.fluidName), str(row.fluidType)].filter(Boolean).join(" ") || null, fluidVolumeMl: num(row.fluidVolumeMl), fluidPriceTiyn: num(row.fluidPriceTiyn),
  });

  const sales: SalesLine[] = [];
  const cashRows: CashRow[] = [];
  const cashEvents: CashEvent[] = [];
  let stoFreeJobs = 0, stoFreeLitres = 0, warrantyJobs = 0, openJobsPaidTiyn = 0;
  const cash = (method: string, field: keyof Omit<CashRow, "method">, amountTiyn: number, at: string) => {
    if (!amountTiyn) return;
    const known = METHOD_ORDER.includes(method) ? method : "other";
    cashRows.push({ method: known, jobsTiyn: 0, oilSalesTiyn: 0, partSalesTiyn: 0, shelfTiyn: 0, refundsTiyn: 0, [field]: amountTiyn });
    cashEvents.push({ at, method: known, amountTiyn, refund: field === "refundsTiyn" });
  };

  for (const payment of payments) {
    const paymentId = num(payment.id);
    const amountTiyn = num(payment.amountTiyn);
    const method = str(payment.method) || "other";
    const at = iso(payment.createdAt);
    const main = mainJobByPayment.get(paymentId);
    const job = main ?? jobById.get(topUpJobByPayment.get(paymentId) ?? -1);
    const jobId = job ? num(job.id) : -1;
    const jobExtras = (extrasByJob.get(jobId) ?? []).map(toExtra)
      .filter((extra) => main ? extra.paymentId === null || extra.paymentId === paymentId : extra.paymentId === paymentId);
    const oilRows = main ? (itemsByJob.get(jobId) ?? []) : [];
    const sto = oilRows.map((row) => stoMark(row.evidence)).find(Boolean) ?? null;
    const oil: JobOilItem[] = oilRows.map((row) => {
      const mark = stoMark(row.evidence);
      const done = row.actualMl !== null && row.actualMl !== undefined;
      return { system: str(row.system), productName: productTitle(row.productName, row.viscosity), volumeMl: num(done ? row.actualMl : row.expectedMl), done, stoName: mark?.name ?? null, breakIn: mark?.breakIn ?? false };
    });
    const status = str(job?.status);
    const warranty = Boolean(main && job?.warrantyFor);
    if (warranty) warrantyJobs += 1;
    if (sto && amountTiyn === 0) { stoFreeJobs += 1; stoFreeLitres += oil.reduce((sum, item) => sum + item.volumeMl, 0) / 1000; }
    if (main && (status === "ready" || status === "in_progress")) openJobsPaidTiyn += amountTiyn;
    const payState = amountTiyn > 0 ? "оплачено"
      : warranty ? "без оплаты — гарантия"
        : sto ? `без оплаты — СТО «${sto.name}»`
          : "0 ₸";
    const car = job ? [str(job.make), str(job.model), str(job.plate)].filter(Boolean).join(" ") : "";
    const docNote = [
      main ? "" : "доплата за услуги",
      status === "cancelled" ? "заказ отменён" : status === "ready" || status === "in_progress" ? "работа не закрыта" : "",
      warranty ? "переделка по гарантии" : "",
      car,
    ].filter(Boolean).join("; ");
    const lines = job ? paymentLines({ amountTiyn, oil, extras: jobExtras })
      : [{ item: "Оплата без заказа", itemKind: "услуга" as const, unit: "усл" as const, quantity: 1, amountTiyn, listTiyn: amountTiyn, oil: false, note: str(payment.reference) }];
    const buyer = sto && amountTiyn === 0 ? `СТО «${sto.name}»` : [str(payment.customerName), str(payment.customerPhone)].filter(Boolean).join(", ");
    for (const line of lines) {
      sales.push({
        at, document: str(job?.code) || `платёж ${paymentId}`, documentKind: main ? "Заказ сервиса" : job ? "Доплата по заказу" : "Платёж",
        buyer, buyerKind: sto && amountTiyn === 0 ? "workshop" : "client",
        item: line.item, itemKind: line.itemKind, unit: line.unit, quantity: line.quantity, amountTiyn: line.amountTiyn,
        method, payState, inCash: amountTiyn > 0, note: [line.note, docNote].filter(Boolean).join("; "),
      });
    }
    cash(method, "jobsTiyn", amountTiyn, at);
  }

  /* ----- масло со склада: розлив, канистры, опт СТО ----- */
  let unpaidTiyn = 0, writtenOffTiyn = 0;
  const oilAt = periodClause(db, "s.created_at", period);
  const oilSalesSql = (withCode: boolean) => `SELECT s.id, s.created_at AS createdAt, ${withCode ? "s.order_code" : "''"} AS orderCode,
      p.name AS productName, p.viscosity, s.volume_ml AS volumeMl, s.amount_tiyn AS amountTiyn, s.buyer_kind AS buyerKind,
      w.name AS workshopName, c.name AS customerName, s.payment_method AS method, s.paid, s.returned_at AS returnedAt, s.job_id AS jobId, s.note
    FROM oil_sales s JOIN products p ON p.id = s.product_id
    LEFT JOIN wholesale_buyers w ON w.id = s.workshop_id LEFT JOIN customers c ON c.id = s.customer_id
    WHERE ${oilAt.sql} ORDER BY s.created_at, s.id`;
  const oilSales = await db.prepare(oilSalesSql(true)).all<Row>(...oilAt.params)
    .catch(() => db.prepare(oilSalesSql(false)).all<Row>(...oilAt.params))
    .catch(soft("продажи масла со склада", [] as Row[]));
  const buyerOf = (row: Row): { name: string; kind: BuyerKind } => {
    const kind = (["client", "workshop", "walk_in"].includes(str(row.buyerKind)) ? str(row.buyerKind) : "walk_in") as BuyerKind;
    const name = kind === "workshop" ? `СТО «${str(row.workshopName) || "СТО"}»` : kind === "client" ? str(row.customerName) || "клиент" : "покупатель с улицы";
    return { name, kind };
  };
  for (const row of oilSales) {
    const amountTiyn = num(row.amountTiyn);
    const method = str(row.method) || "cash";
    const writeoff = method === "writeoff";
    const paid = num(row.paid) === 1 && !writeoff;
    if (!paid && !writeoff && !row.returnedAt) unpaidTiyn += amountTiyn;
    if (writeoff && !row.returnedAt) writtenOffTiyn += amountTiyn;
    const buyer = buyerOf(row);
    const at = iso(row.createdAt);
    sales.push({
      at, document: str(row.orderCode) || `продажа масла ${num(row.id)}`, documentKind: num(row.jobId) > 0 ? "Масло СТО по заказу" : "Продажа со склада",
      buyer: buyer.name, buyerKind: buyer.kind, item: productTitle(row.productName, row.viscosity), itemKind: "товар", unit: "л",
      quantity: num(row.volumeMl) / 1000, amountTiyn, method: writeoff ? "writeoff" : method,
      payState: writeoff ? "долг списан" : paid ? "оплачено" : "в долг", inCash: paid,
      note: [row.returnedAt ? `возврат ${almatyDate(row.returnedAt).split("-").reverse().join(".")}` : "", str(row.note)].filter(Boolean).join("; "),
    });
    if (paid) cash(method, "oilSalesTiyn", amountTiyn, at);
  }

  /* ----- детали со склада (заказ-наряды) ----- */
  const partAt = periodClause(db, "ps.created_at", period);
  const partSales = await db.prepare(`SELECT ps.id, ps.created_at AS createdAt, ps.order_code AS orderCode, ps.sku, ps.name, ps.quantity,
      ps.amount_tiyn AS amountTiyn, ps.buyer_kind AS buyerKind, w.name AS workshopName, c.name AS customerName,
      ps.payment_method AS method, ps.paid, ps.note
    FROM storage_part_sales ps LEFT JOIN wholesale_buyers w ON w.id = ps.workshop_id LEFT JOIN customers c ON c.id = ps.customer_id
    WHERE ps.returned_at IS NULL AND ${partAt.sql} ORDER BY ps.created_at, ps.id`).all<Row>(...partAt.params)
    .catch(soft("детали со склада", [] as Row[]));
  for (const row of partSales) {
    const amountTiyn = num(row.amountTiyn);
    const method = str(row.method) || "cash";
    const paid = num(row.paid) === 1 && method !== "writeoff";
    if (!paid && method !== "writeoff") unpaidTiyn += amountTiyn;
    if (method === "writeoff") writtenOffTiyn += amountTiyn;
    const buyer = buyerOf(row);
    const at = iso(row.createdAt);
    sales.push({
      at, document: str(row.orderCode) || `продажа детали ${num(row.id)}`, documentKind: "Продажа со склада",
      buyer: buyer.name, buyerKind: buyer.kind, item: [str(row.name), str(row.sku) ? `(${str(row.sku)})` : ""].filter(Boolean).join(" "), itemKind: "товар", unit: "шт",
      quantity: num(row.quantity), amountTiyn, method, payState: method === "writeoff" ? "долг списан" : paid ? "оплачено" : "в долг", inCash: paid, note: str(row.note),
    });
    if (paid) cash(method, "partSalesTiyn", amountTiyn, at);
  }

  /* ----- полка без заказ-наряда (старый способ) и заказы старого формата ----- */
  const shelfAt = periodClause(db, "wm.created_at", period);
  const shelf = await db.prepare(`SELECT wm.created_at AS createdAt, wm.reference, wi.name, wi.sku, -wm.delta_quantity AS quantity, wm.unit_sale_price_tiyn AS unitPriceTiyn
    FROM warehouse_movements wm JOIN warehouse_items wi ON wi.id = wm.item_id
    WHERE wm.type = 'sale' AND wm.reference NOT LIKE 'job:%' AND wm.reference NOT LIKE 'S-%'
      AND NOT EXISTS (SELECT 1 FROM service_jobs sj WHERE sj.code = wm.reference) AND ${shelfAt.sql}
    ORDER BY wm.created_at, wm.id`).all<Row>(...shelfAt.params).catch(soft("продажи с полки", [] as Row[]));
  for (const row of shelf) {
    const amountTiyn = Math.round(num(row.quantity) * num(row.unitPriceTiyn));
    const at = iso(row.createdAt);
    sales.push({ at, document: str(row.reference) || "продажа с полки", documentKind: "Продажа с полки", buyer: "покупатель", buyerKind: "walk_in",
      item: [str(row.name), str(row.sku) ? `(${str(row.sku)})` : ""].filter(Boolean).join(" "), itemKind: "товар", unit: "шт", quantity: num(row.quantity),
      amountTiyn, method: "none", payState: "оплачено", inCash: true, note: "способ оплаты не записан — по прайсу позиции" });
    cash("none", "shelfTiyn", amountTiyn, at);
  }
  const legacyAt = periodClause(db, "o.created_at", period);
  const legacy = await db.prepare(`SELECT o.created_at AS createdAt, o.code, o.service_name AS serviceName, o.amount_tiyn AS amountTiyn, c.name AS customerName
    FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'completed' AND ${legacyAt.sql} ORDER BY o.created_at`)
    .all<Row>(...legacyAt.params).catch(() => [] as Row[]);
  for (const row of legacy) {
    const amountTiyn = num(row.amountTiyn);
    const at = iso(row.createdAt);
    sales.push({ at, document: str(row.code), documentKind: "Заказ (старый формат)", buyer: str(row.customerName), buyerKind: "client",
      item: str(row.serviceName) || "Замена масла", itemKind: "услуга", unit: "усл", quantity: 1, amountTiyn, method: "none", payState: "оплачено", inCash: true, note: "" });
    cash("none", "shelfTiyn", amountTiyn, at);
  }

  /* ----- возвраты ----- */
  const refunds: RefundLine[] = [];
  const refundAt = periodClause(db, "r.created_at", period);
  const paymentRefunds = await db.prepare(`SELECT r.created_at AS createdAt, r.amount_tiyn AS amountTiyn, r.method, r.reason,
      COALESCE(j.code, '') AS jobCode, c.name AS customerName
    FROM payment_refunds r JOIN customers c ON c.id = r.customer_id LEFT JOIN service_jobs j ON j.id = r.job_id
    WHERE ${refundAt.sql} ORDER BY r.created_at`).all<Row>(...refundAt.params).catch(() => [] as Row[]);
  for (const row of paymentRefunds) {
    const at = iso(row.createdAt);
    refunds.push({ at, document: str(row.jobCode), buyer: str(row.customerName), amountTiyn: num(row.amountTiyn), method: str(row.method), reason: str(row.reason), source: "заказ сервиса" });
    cash(str(row.method) || "other", "refundsTiyn", num(row.amountTiyn), at);
  }
  const returnAt = periodClause(db, "s.returned_at", period);
  const oilReturns = await db.prepare(`SELECT s.id, s.returned_at AS returnedAt, s.amount_tiyn AS amountTiyn, s.payment_method AS method, s.return_reason AS reason,
      p.name AS productName, p.viscosity, s.buyer_kind AS buyerKind, w.name AS workshopName, c.name AS customerName
    FROM oil_sales s JOIN products p ON p.id = s.product_id LEFT JOIN wholesale_buyers w ON w.id = s.workshop_id LEFT JOIN customers c ON c.id = s.customer_id
    WHERE s.returned_at IS NOT NULL AND s.paid = 1 AND s.payment_method <> 'writeoff' AND ${returnAt.sql} ORDER BY s.returned_at`)
    .all<Row>(...returnAt.params).catch(soft("возвраты масла со склада", [] as Row[]));
  for (const row of oilReturns) {
    const at = iso(row.returnedAt);
    refunds.push({ at, document: `продажа масла ${num(row.id)}`, buyer: buyerOf(row).name, amountTiyn: num(row.amountTiyn), method: str(row.method),
      reason: [productTitle(row.productName, row.viscosity), str(row.reason)].filter(Boolean).join(" — "), source: "продажа со склада" });
    cash(str(row.method) || "cash", "refundsTiyn", num(row.amountTiyn), at);
  }

  /* ----- поступления: тара масла и детали по накладным ----- */
  const purchases: PurchaseLine[] = [];
  const receiptAt = periodClause(db, "m.created_at", period);
  const oilReceipts = await db.prepare(`SELECT m.created_at AS createdAt, m.container_id AS containerId, m.delta_ml AS deltaMl, ct.code, ct.kind,
      ct.cost_per_liter_tiyn AS costPerLiterTiyn, p.name AS productName, p.viscosity
    FROM stock_movements m JOIN containers ct ON ct.id = m.container_id JOIN products p ON p.id = ct.product_id
    WHERE m.type = 'receipt' AND ${receiptAt.sql} ORDER BY m.created_at, m.id`).all<Row>(...receiptAt.params)
    .catch(soft("приход масла", [] as Row[]));
  const invoiceByContainer = new Map<string, { supplier: string; invoice: string }>();
  for (const row of await inChunks<Row>(oilReceipts.map((row) => String(num(row.containerId))), (marks, chunk) => db.prepare(`SELECT entity_id AS entityId, details
      FROM audit_events WHERE action = 'inventory_container_received' AND entity_type = 'container' AND entity_id IN (${marks})`).all<Row>(...chunk)).catch(() => [] as Row[])) {
    try {
      const details = (typeof row.details === "string" ? JSON.parse(row.details || "{}") : row.details ?? {}) as { supplier?: unknown; invoice?: unknown };
      invoiceByContainer.set(String(row.entityId), { supplier: str(details.supplier), invoice: str(details.invoice) });
    } catch { /* без поставщика */ }
  }
  for (const row of oilReceipts) {
    const litres = num(row.deltaMl) / 1000;
    const tag = invoiceByContainer.get(String(num(row.containerId)));
    const unitCost = num(row.costPerLiterTiyn);
    purchases.push({ at: iso(row.createdAt), document: tag?.invoice || "", supplier: tag?.supplier || "", item: productTitle(row.productName, row.viscosity),
      code: `${str(row.code)}${str(row.kind) === "canister" ? " (канистра)" : str(row.kind) === "drum" ? " (бочка)" : ""}`, unit: "л", quantity: litres,
      unitCostTiyn: unitCost, amountTiyn: Math.round(litres * unitCost) });
  }
  const partReceiptAt = periodClause(db, "wm.created_at", period);
  const partReceipts = await db.prepare(`SELECT wm.created_at AS createdAt, wm.reference, wm.delta_quantity AS quantity, wm.unit_cost_tiyn AS unitCostTiyn, wi.name, wi.sku
    FROM warehouse_movements wm JOIN warehouse_items wi ON wi.id = wm.item_id
    WHERE wm.type = 'receipt' AND ${partReceiptAt.sql} ORDER BY wm.created_at, wm.id`).all<Row>(...partReceiptAt.params)
    .catch(soft("приход деталей", [] as Row[]));
  for (const row of partReceipts) {
    const reference = str(row.reference);
    const invoice = /^накладная\s+(.+?)\s+·/i.exec(reference)?.[1] ?? reference;
    const quantity = num(row.quantity);
    purchases.push({ at: iso(row.createdAt), document: invoice, supplier: "", item: str(row.name), code: str(row.sku), unit: "шт", quantity,
      unitCostTiyn: num(row.unitCostTiyn), amountTiyn: Math.round(quantity * num(row.unitCostTiyn)) });
  }

  /* ----- движение склада ----- */
  const stock: StockLine[] = [];
  const flowOf = (): StockFlow => ({ receipt: 0, service: 0, sale: 0, loss: 0, adjustment: 0 });
  const toKey: Record<string, keyof StockFlow> = { receipt: "receipt", service: "service", retail: "sale", sale: "sale", loss: "loss", adjustment: "adjustment" };
  const moveAt = periodClause(db, "m.created_at", period);
  const ts = timestampExpression(db, "m.created_at");
  const oilFlows = await db.prepare(`SELECT ct.product_id AS productId, m.type, SUM(m.delta_ml) AS delta
      FROM stock_movements m JOIN containers ct ON ct.id = m.container_id WHERE ${moveAt.sql} GROUP BY ct.product_id, m.type`)
    .all<Row>(...moveAt.params).catch(soft("движение масла", [] as Row[]));
  const oilAfter = period.to ? await db.prepare(`SELECT ct.product_id AS productId, SUM(m.delta_ml) AS delta
      FROM stock_movements m JOIN containers ct ON ct.id = m.container_id WHERE ${ts} > ? GROUP BY ct.product_id`)
    .all<Row>(period.to).catch(() => [] as Row[]) : [];
  const oilStock = await db.prepare(`SELECT p.id, p.name, p.viscosity, p.category,
      COALESCE(SUM(ct.remaining_ml), 0) AS remainingMl,
      COALESCE(ROUND(SUM(${litresCostSql("ct.remaining_ml", "ct.cost_per_liter_tiyn")})), 0) AS remainingCostTiyn,
      COALESCE(MAX(ct.cost_per_liter_tiyn), 0) AS lastCostTiyn
    FROM products p LEFT JOIN containers ct ON ct.product_id = p.id GROUP BY p.id, p.name, p.viscosity, p.category ORDER BY p.name`)
    .all<Row>().catch(soft("остатки масла", [] as Row[]));
  const CATEGORY_LABEL: Record<string, string> = { oil: "масло", antifreeze: "антифриз", brake: "тормозная жидкость", power_steering: "жидкость ГУР", other: "жидкость" };
  for (const product of oilStock) {
    const id = num(product.id);
    const flow = flowOf();
    for (const row of oilFlows.filter((entry) => num(entry.productId) === id)) flow[toKey[str(row.type)] ?? "adjustment"] += num(row.delta) / 1000;
    const after = num(oilAfter.find((entry) => num(entry.productId) === id)?.delta) / 1000;
    const current = num(product.remainingMl) / 1000;
    const unitCostTiyn = current > 0 ? Math.round(num(product.remainingCostTiyn) / current) : num(product.lastCostTiyn);
    const row: StockRow = { name: productTitle(product.name, product.viscosity), category: CATEGORY_LABEL[str(product.category)] ?? (str(product.category) || "масло"), unit: "л", current, after, flow, unitCostTiyn };
    const balances = stockBalances(row);
    if (!balances.opening && !balances.closing && !Object.values(flow).some(Boolean)) continue;
    stock.push({ ...row, ...balances, closingCostTiyn: Math.round(balances.closing * unitCostTiyn) });
  }
  const wmAt = periodClause(db, "wm.created_at", period);
  const wmTs = timestampExpression(db, "wm.created_at");
  // Деталь, списанная под работу, — расход в работу, а не продажа: движение
  // подписано кодом работы (NNN-…) или job:ID. Заказ-наряд со склада (S-…) — продажа.
  const partFlows = (await db.prepare(`SELECT wm.item_id AS itemId, wm.type, wm.reference, SUM(wm.delta_quantity) AS delta
      FROM warehouse_movements wm WHERE ${wmAt.sql} GROUP BY wm.item_id, wm.type, wm.reference`).all<Row>(...wmAt.params).catch(soft("движение деталей", [] as Row[])))
    .map((row): Row => {
      const reference = str(row.reference);
      const toWork = str(row.type) === "sale" && (reference.startsWith("job:") || /^NNN-/i.test(reference));
      return { ...row, kind: toWork ? "service" : str(row.type) };
    });
  const partAfter = period.to ? await db.prepare(`SELECT wm.item_id AS itemId, SUM(wm.delta_quantity) AS delta FROM warehouse_movements wm WHERE ${wmTs} > ? GROUP BY wm.item_id`)
    .all<Row>(period.to).catch(() => [] as Row[]) : [];
  const parts = await db.prepare("SELECT id, sku, name, category, unit, quantity, cost_tiyn AS costTiyn FROM warehouse_items ORDER BY name").all<Row>()
    .catch(soft("остатки деталей", [] as Row[]));
  for (const item of parts) {
    const id = num(item.id);
    const flow = flowOf();
    for (const row of partFlows.filter((entry) => num(entry.itemId) === id)) flow[toKey[str(row.kind)] ?? "adjustment"] += num(row.delta);
    const row: StockRow = { name: [str(item.name), str(item.sku) ? `(${str(item.sku)})` : ""].filter(Boolean).join(" "), category: str(item.category) || "запчасть",
      unit: "шт", current: num(item.quantity), after: num(partAfter.find((entry) => num(entry.itemId) === id)?.delta), flow, unitCostTiyn: num(item.costTiyn) };
    const balances = stockBalances(row);
    if (!balances.opening && !balances.closing && !Object.values(flow).some(Boolean)) continue;
    stock.push({ ...row, ...balances, closingCostTiyn: Math.round(balances.closing * row.unitCostTiyn) });
  }

  const documents = await listInvoiceDocuments(db, period).catch(soft("журнал накладных", [] as InvoiceDocument[]));

  sales.sort((left, right) => left.at.localeCompare(right.at));
  const counted = sales.filter((line) => line.inCash);
  return {
    period,
    generatedAt: new Date().toISOString(),
    cash: cashSummary(cashRows),
    days: cashByDay(cashEvents),
    sales,
    refunds: refunds.sort((left, right) => left.at.localeCompare(right.at)),
    purchases,
    documents: [...documents].reverse(),
    stock,
    facts: {
      salesGoodsTiyn: counted.filter((line) => line.itemKind === "товар").reduce((sum, line) => sum + line.amountTiyn, 0),
      salesServicesTiyn: counted.filter((line) => line.itemKind === "услуга").reduce((sum, line) => sum + line.amountTiyn, 0),
      unpaidTiyn, writtenOffTiyn, stoFreeJobs, stoFreeLitres: Math.round(stoFreeLitres * 1000) / 1000, warrantyJobs, openJobsPaidTiyn,
      purchasesTiyn: purchases.reduce((sum, line) => sum + line.amountTiyn, 0),
      invoiceDocuments: documents.length,
    },
    warnings,
  };
}

/* ---------- книга Excel ---------- */

const kzt = (tiyn: number) => Math.round(tiyn) / 100;
const ddmmyyyy = (value: string | null) => {
  if (!value) return "";
  const day = almatyDate(value);
  return day ? day.split("-").reverse().join(".") : "";
};

export function periodLabel(period: ReportingPeriod): string {
  if (!period.from && !period.to) return "за всё время";
  return `${ddmmyyyy(period.from) || "начала учёта"} — ${ddmmyyyy(period.to) || "сегодня"}`;
}

export function accountingWorkbook(report: AccountingReport): Buffer {
  const title = (name: string) => [`NNN Service — ${name}`, `Период: ${periodLabel(report.period)} (время Алматы)`, `Сформировано: ${ddmmyyyy(report.generatedAt)} · суммы в тенге`];
  const methodsUsed = METHOD_ORDER.filter((method) => report.days.some((day) => day.byMethod[method]));
  const f = report.facts;
  const sheets: XlsxSheet[] = [
    {
      name: "Касса",
      title: title("касса за период"),
      columns: [
        { header: "Способ оплаты", width: 16 }, { header: "Заказы сервиса", kind: "money", width: 16 }, { header: "Масло со склада", kind: "money", width: 16 },
        { header: "Детали со склада", kind: "money", width: 16 }, { header: "Прочие продажи", kind: "money", width: 15 }, { header: "Поступило", kind: "money", width: 15 },
        { header: "Возвраты", kind: "money", width: 14 }, { header: "Итого за вычетом возвратов", kind: "money", width: 18 },
      ],
      rows: report.cash.rows.map((row) => [row.label, kzt(row.jobsTiyn), kzt(row.oilSalesTiyn), kzt(row.partSalesTiyn), kzt(row.shelfTiyn), kzt(row.inTiyn), kzt(row.refundsTiyn), kzt(row.netTiyn)]),
      totals: ["Итого", kzt(report.cash.total.jobsTiyn), kzt(report.cash.total.oilSalesTiyn), kzt(report.cash.total.partSalesTiyn), kzt(report.cash.total.shelfTiyn), kzt(report.cash.total.inTiyn), kzt(report.cash.total.refundsTiyn), kzt(report.cash.total.netTiyn)],
      notes: [
        `В том числе товары: ${kzt(f.salesGoodsTiyn).toLocaleString("ru-RU")} ₸, услуги: ${kzt(f.salesServicesTiyn).toLocaleString("ru-RU")} ₸ (разбивка — лист «Реестр продаж»).`,
        "Кассовый метод: платёж — в день оплаты, возврат — в день выдачи денег. Сторнированные при исправлении суммы платежи не считаются.",
        f.unpaidTiyn ? `Продано в долг (опт СТО и детали) и не оплачено: ${kzt(f.unpaidTiyn).toLocaleString("ru-RU")} ₸ — в кассу не входит.` : "",
        f.writtenOffTiyn ? `Списан долг СТО: ${kzt(f.writtenOffTiyn).toLocaleString("ru-RU")} ₸ — товар отгружен, денег нет.` : "",
        f.stoFreeJobs ? `Заказы СТО без оплаты в CRM: ${f.stoFreeJobs} шт., масла ${f.stoFreeLitres.toLocaleString("ru-RU")} л — расчёт с СТО ведётся отдельно.` : "",
        f.warrantyJobs ? `Переделки по гарантии: ${f.warrantyJobs} шт.` : "",
        f.openJobsPaidTiyn ? `Оплачено, но работа ещё не закрыта: ${kzt(f.openJobsPaidTiyn).toLocaleString("ru-RU")} ₸ (входит в кассу).` : "",
        ...report.warnings,
      ].filter(Boolean),
    },
    {
      name: "Касса по дням",
      title: title("касса по дням"),
      columns: [{ header: "Дата", kind: "date", width: 12 }, ...methodsUsed.map((method) => ({ header: paymentLabel(method), kind: "money" as const, width: 14 })),
        { header: "Поступило", kind: "money", width: 14 }, { header: "Возвраты", kind: "money", width: 13 }, { header: "Итого", kind: "money", width: 14 }],
      rows: report.days.map((day) => [`${day.day}T00:00:00+05:00`, ...methodsUsed.map((method) => kzt(day.byMethod[method] ?? 0)), kzt(day.inTiyn), kzt(day.refundsTiyn), kzt(day.netTiyn)]),
      totals: ["Итого", ...methodsUsed.map((method) => kzt(report.days.reduce((sum, day) => sum + (day.byMethod[method] ?? 0), 0))),
        kzt(report.cash.total.inTiyn), kzt(report.cash.total.refundsTiyn), kzt(report.cash.total.netTiyn)],
      notes: ["Сверка с кассой ККМ (Z-отчётом) — по этому листу, день в день."],
    },
    {
      name: "Реестр продаж",
      title: title("реестр продаж"),
      columns: [
        { header: "Дата и время", kind: "datetime" }, { header: "Документ", width: 16 }, { header: "Вид документа", width: 20 }, { header: "Покупатель", width: 26 },
        { header: "Тип покупателя", width: 14 }, { header: "Номенклатура", width: 34 }, { header: "Товар / услуга", width: 12 }, { header: "Ед.", width: 6 },
        { header: "Количество", kind: "qty", width: 11 }, { header: "Цена", kind: "money", width: 12 }, { header: "Сумма", kind: "money", width: 13 },
        { header: "Способ оплаты", width: 13 }, { header: "Оплата", width: 22 }, { header: "В кассе периода", width: 10 }, { header: "Примечание", width: 40 },
      ],
      rows: report.sales.map((line) => [
        line.at, line.document, line.documentKind, line.buyer, BUYER_LABELS[line.buyerKind], line.item, line.itemKind, line.unit,
        Math.round(line.quantity * 1000) / 1000, line.quantity > 0 ? kzt(line.amountTiyn / line.quantity) : null, kzt(line.amountTiyn),
        paymentLabel(line.method), line.payState, line.inCash ? "да" : "нет", line.note,
      ]),
      totals: ["Итого в кассе", "", "", "", "", "", "", "", null, null, kzt(report.sales.filter((line) => line.inCash).reduce((sum, line) => sum + line.amountTiyn, 0)), "", "", "", ""],
      notes: [
        "Строки заказа: работы, детали и жидкости — по цене, записанной при оформлении; масло — остаток оплаты заказа. Сумма строк заказа равна его оплате.",
        "«В кассе периода: нет» — продажа в долг, списанный долг или заказ СТО без оплаты: товар отгружен, денег в кассе за него нет.",
      ],
    },
    {
      name: "Возвраты",
      title: title("возвраты покупателям"),
      columns: [{ header: "Дата и время", kind: "datetime" }, { header: "Документ", width: 18 }, { header: "Покупатель", width: 26 }, { header: "Сумма", kind: "money", width: 13 },
        { header: "Способ", width: 12 }, { header: "Причина", width: 44 }, { header: "Источник", width: 18 }],
      rows: report.refunds.map((line) => [line.at, line.document, line.buyer, kzt(line.amountTiyn), paymentLabel(line.method), line.reason, line.source]),
      totals: ["Итого", "", "", kzt(report.refunds.reduce((sum, line) => sum + line.amountTiyn, 0)), "", "", ""],
    },
    {
      name: "Поступления",
      title: title("поступления товара на склад"),
      columns: [{ header: "Дата и время", kind: "datetime" }, { header: "Накладная", width: 16 }, { header: "Поставщик", width: 24 }, { header: "Номенклатура", width: 34 },
        { header: "Тара / артикул", width: 22 }, { header: "Ед.", width: 6 }, { header: "Количество", kind: "qty", width: 11 }, { header: "Цена закупки", kind: "money", width: 13 },
        { header: "Сумма закупки", kind: "money", width: 14 }],
      rows: report.purchases.map((line) => [line.at, line.document, line.supplier, line.item, line.code, line.unit, Math.round(line.quantity * 1000) / 1000, kzt(line.unitCostTiyn), kzt(line.amountTiyn)]),
      totals: ["Итого", "", "", "", "", "", null, null, kzt(f.purchasesTiyn)],
      notes: ["Масло — по таре: каждая бочка и канистра отдельной строкой, цена закупки — за литр. Номер накладной и поставщик — как их записали при приёмке."],
    },
    {
      name: "Накладные",
      title: title("накладные поставщиков (сканы)"),
      columns: [{ header: "Загружена", kind: "datetime" }, { header: "Дата документа", width: 13 }, { header: "Поставщик", width: 26 }, { header: "Номер", width: 16 },
        { header: "Позиций", kind: "int", width: 9 }, { header: "Сумма закупки", kind: "money", width: 14 }, { header: "Скан", width: 14 },
        { header: "Как добавлена", width: 16 }, { header: "Примечание", width: 30 }],
      rows: report.documents.map((document) => [document.createdAt, document.documentDate, document.supplier, document.documentNumber,
        document.linesCount || null, document.totalTiyn ? kzt(document.totalTiyn) : null,
        `${document.mime === "application/pdf" ? "PDF" : "фото"}, ${Math.max(1, Math.round(document.sizeBytes / 1024))} КБ`,
        document.source === "manual" ? "прикреплена вручную" : "при приёмке", document.note]),
      totals: ["Итого", "", "", "", null, kzt(report.documents.reduce((sum, document) => sum + document.totalTiyn, 0)), "", "", ""],
      notes: ["Сами сканы — архивом: CRM → Склад → «Накладные» → «Скачать все сканы архивом» (тот же период)."],
    },
    {
      name: "Склад",
      title: title("движение склада"),
      columns: [{ header: "Номенклатура", width: 34 }, { header: "Категория", width: 16 }, { header: "Ед.", width: 6 }, { header: "Остаток на начало", kind: "qty", width: 13 },
        { header: "Приход", kind: "qty", width: 11 }, { header: "Расход в работы", kind: "qty", width: 12 }, { header: "Продажа", kind: "qty", width: 11 },
        { header: "Списание", kind: "qty", width: 11 }, { header: "Корректировка", kind: "qty", width: 13 }, { header: "Остаток на конец", kind: "qty", width: 13 },
        { header: "Себестоимость ед.", kind: "money", width: 14 }, { header: "Остаток по себестоимости", kind: "money", width: 16 }],
      rows: report.stock.map((line) => {
        const round = (value: number) => Math.round(value * 1000) / 1000;
        return [line.name, line.category, line.unit, round(line.opening), round(line.receipt), round(line.outService), round(line.outSale), round(line.outLoss), round(line.adjustment), round(line.closing), kzt(line.unitCostTiyn), kzt(line.closingCostTiyn)];
      }),
      totals: ["Итого по себестоимости", "", "", null, null, null, null, null, null, null, null, kzt(report.stock.reduce((sum, line) => sum + line.closingCostTiyn, 0))],
      notes: ["Масло — в литрах, детали — в штуках. Остатки посчитаны от текущего склада назад по журналу движений. Себестоимость масла — средняя по таре на складе."],
    },
  ];
  return buildXlsx(sheets);
}

export function accountingFileName(period: ReportingPeriod): string {
  const from = period.from ? almatyDate(period.from) : "start";
  const to = period.to ? almatyDate(period.to) : almatyDate(new Date().toISOString());
  return `nnn-buhgalteriya_${from}_${to}.xlsx`;
}
