import { z } from "zod";

import { audit, getDb } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { normalizeWarehouseSku } from "@/lib/warehouse";

export const runtime = "nodejs";

/**
 * Переоценка закупки по накладной — без прихода.
 *
 * Зачем: накладная EXAMPLE OIL печатает «Цена | Сумма без скидки | Скидка |
 * Сумма». Приход 16.09 взял колонку «Цена» — то есть цену ДО скидки 8,5 % и
 * 18 %, и в закупке каждой бочки и канистры осела завышенная цена. Принять
 * накладную второй раз нельзя — партии задвоятся. Здесь та же накладная с
 * правильными ценами только переписывает закупку у уже принятой тары.
 *
 * Как ищется партия. Сначала по журналу приёма: у каждой единицы тары в
 * audit_events записан номер накладной, с которой она пришла. Если этой
 * накладной в журнале нет вовсе (приход 16.09 шёл без номера — шапку «Заказ
 * клиента № 450» разбор тогда не читал), партия узнаётся по старой цене из
 * колонки «Цена», причём тара, помеченная ДРУГОЙ накладной, не берётся. Если
 * накладная в журнале есть, а этого масла под её номером нет — строка
 * пропускается: значит, по этой накладной его не принимали. Две строки одного
 * масла и объёма в одной накладной (разная скидка) делят тару по старой цене
 * и не забирают друг у друга единицы. Снимки закупки в продажах со склада
 * (oil_sales) по этой таре переписываются тоже — иначе маржа за уже проданное
 * так и считалась бы по завышенной цене.
 *
 * Режим dryRun — сверка без записи: сколько тары по накладной лежит на складе,
 * сколько из неё пришло именно с этой накладной и почём.
 */

const lineSchema = z.object({
  lineType: z.enum(["fluid", "part"]).default("fluid"),
  productId: z.number().int().positive().nullable().default(null),
  sku: z.string().trim().max(80).default(""),
  name: z.string().trim().max(240).default(""),
  unitMl: z.number().int().min(0).max(2_000_000).default(0),
  quantity: z.number().int().min(1).max(500).default(1),
  /** Новая закупка: жидкости — за литр, детали — за штуку (тенге). Ноль переоценкой не бывает. */
  costPerLiterKzt: z.number().positive().max(1_000_000).nullable().default(null),
  unitPriceKzt: z.number().positive().max(100_000_000).nullable().default(null),
  /** Старая (завышенная) закупка — по ней узнаётся партия, если номер накладной в журнале не найден. */
  previousCostPerLiterKzt: z.number().min(0).max(1_000_000).nullable().default(null),
  previousUnitPriceKzt: z.number().min(0).max(100_000_000).nullable().default(null),
});

const schema = z.object({
  supplier: z.string().trim().max(200).default(""),
  documentNumber: z.string().trim().max(120).default(""),
  // Больше 150 строк экран шлёт кусками (storage/invoice-view.tsx, repriceInChunks).
  lines: z.array(lineSchema).min(1, "В накладной нет позиций").max(150, "За один раз — до 150 строк; обновите страницу, экран разобьёт накладную сам"),
  /** Сверка без записи: сколько тары на складе против накладной и почём. */
  dryRun: z.boolean().default(false),
});

type ContainerRow = { id: number; code: string; costPerLiterTiyn: number; status: string; remainingMl: number };

/** Строка сверки: куплено по накладной против того, что лежит на складе. */
type ReconcileRow = {
  index: number; name: string; unitMl: number; bought: number;
  /** Тара этого масла и объёма на складе (кроме пустой), из них по этой накладной и по старой цене. */
  onStock: number; fromInvoice: number; atListPrice: number;
  /** Разные закупки на складе у этой тары: цена → штук. */
  costs: Array<{ costTiyn: number; count: number }>;
  /** Что должно быть по накладной со скидкой, тиын за литр. */
  invoiceCostTiyn: number | null;
  status: "ok" | "extra" | "missing" | "cost" | "unknown";
  note: string;
};

type MatchedBy = "invoice" | "price" | "sku";

const near = (left: number, right: number) => Math.abs(left - right) <= Math.max(100, Math.abs(right) * 0.01);

/** Части составного номера «00000015248 + 00000015249» — несколько накладных в одном PDF. */
const invoiceParts = (value: string) => value.split(/\s*\+\s*/).map((part) => part.trim()).filter(Boolean);

/**
 * Какая накладная записана у каждой единицы тары в журнале приёма. Номер в
 * details лежит целиком («15248 + 15249»), поэтому JSON разбирается, а не
 * ищется подстрокой: LIKE по части номера промахивался мимо составного.
 */
async function invoiceByContainer(db: CrmDatabase): Promise<Map<number, string[]>> {
  const rows = await db.prepare(`SELECT entity_id AS entityId, details FROM audit_events
      WHERE action = 'inventory_container_received' AND entity_type = 'container' AND details LIKE '%"invoice":%'`)
    .all<{ entityId: string; details: string }>();
  const result = new Map<number, string[]>();
  for (const row of rows) {
    try {
      const details = JSON.parse(String(row.details || "{}")) as { invoice?: unknown };
      if (typeof details.invoice !== "string" || !details.invoice.trim()) continue;
      result.set(Number(row.entityId), invoiceParts(details.invoice));
    } catch { /* старые записи */ }
  }
  return result;
}

/** Партии детали по этой накладной: приход пишет ссылку «накладная <номер> · <отпечаток>». */
async function partReceivedFromInvoice(db: CrmDatabase, itemId: number, documentNumber: string): Promise<boolean> {
  if (!documentNumber) return false;
  const rows = await db.prepare(`SELECT reference FROM warehouse_movements WHERE item_id = ? AND type = 'receipt' AND reference LIKE 'накладная %'`)
    .all<{ reference: string }>(itemId).catch(() => []);
  const wanted = new Set(invoiceParts(documentNumber));
  return rows.some((row) => {
    const number = String(row.reference).replace(/^накладная\s+/, "").split(" · ")[0]?.trim() ?? "";
    return invoiceParts(number).some((part) => wanted.has(part));
  });
}

export async function PATCH(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Проверьте позиции накладной" }, { status: 400 });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  const wanted = invoiceParts(parsed.data.documentNumber);
  const tagged = await invoiceByContainer(db);
  const ofThisInvoice = (id: number) => (tagged.get(id) ?? []).some((part) => wanted.includes(part));
  const ofOtherInvoice = (id: number) => { const tags = tagged.get(id); return Boolean(tags?.length) && !tags!.some((part) => wanted.includes(part)); };
  // Накладная вообще есть в журнале приёма? Тогда партию ищем только по ней.
  const invoiceKnown = wanted.length > 0 && [...tagged.keys()].some((id) => ofThisInvoice(id));
  const tag = { invoice: parsed.data.documentNumber || undefined, supplier: parsed.data.supplier || undefined };
  const updated: Array<{ index: number; productName: string; count: number; codes: string[]; fromTiyn: number; toTiyn: number; part?: boolean; matchedBy: MatchedBy; salesRepriced: number; note?: string }> = [];
  const skipped: Array<{ index: number; name: string; reason: string }> = [];
  const reconciled: ReconcileRow[] = [];
  // Тара, уже отданная строке этого запроса: две строки одного масла и объёма не делят одну канистру.
  const used = new Set<number>();

  for (const [index, line] of parsed.data.lines.entries()) {
    if (parsed.data.dryRun) {
      // Сверка: без записи. Детали и масла вне каталога — «неизвестно».
      if (line.lineType === "part" || !line.productId || line.unitMl < 100) {
        reconciled.push({ index, name: line.name || line.sku || `строка ${index + 1}`, unitMl: line.unitMl, bought: line.quantity, onStock: 0, fromInvoice: 0, atListPrice: 0, costs: [], invoiceCostTiyn: null, status: "unknown", note: line.lineType === "part" ? "деталь — сверяется на складе запчастей" : "масла нет в каталоге — на склад не принималось или заведено под другим именем" });
        continue;
      }
      const product = await db.prepare("SELECT name, viscosity FROM products WHERE id = ?").get<{ name: string; viscosity: string }>(line.productId);
      const rows = await db.prepare(`SELECT id, code, cost_per_liter_tiyn AS costPerLiterTiyn, status, remaining_ml AS remainingMl FROM containers
          WHERE product_id = ? AND nominal_ml = ? AND status <> 'empty' ORDER BY id`).all<ContainerRow>(line.productId, line.unitMl);
      const previousTiyn = line.previousCostPerLiterKzt === null ? null : Math.round(line.previousCostPerLiterKzt * 100);
      const invoiceCostTiyn = line.costPerLiterKzt === null ? null : Math.round(line.costPerLiterKzt * 100);
      const fromInvoice = rows.filter((row) => ofThisInvoice(Number(row.id))).length;
      const atListPrice = previousTiyn === null ? 0 : rows.filter((row) => near(Number(row.costPerLiterTiyn), previousTiyn)).length;
      const costMap = new Map<number, number>();
      for (const row of rows) costMap.set(Number(row.costPerLiterTiyn), (costMap.get(Number(row.costPerLiterTiyn)) ?? 0) + 1);
      const costs = [...costMap.entries()].map(([costTiyn, count]) => ({ costTiyn, count })).sort((left, right) => right.count - left.count);
      const atInvoiceCost = invoiceCostTiyn === null ? 0 : rows.filter((row) => near(Number(row.costPerLiterTiyn), invoiceCostTiyn)).length;
      const related = Math.max(fromInvoice, atListPrice, atInvoiceCost);
      let status: ReconcileRow["status"] = "ok";
      let note = "";
      if (!rows.length) { status = "missing"; note = "на складе такой тары нет"; }
      else if (fromInvoice > line.quantity) { status = "extra"; note = `по этой накладной принято ${fromInvoice} шт, куплено ${line.quantity} — приход задвоен`; }
      else if (related > line.quantity) { status = "extra"; note = `на складе ${related} шт с ценой этой накладной, куплено ${line.quantity} — лишние ${related - line.quantity} шт, похоже на двойной приход`; }
      else if (related < line.quantity && rows.length < line.quantity) { status = "missing"; note = `куплено ${line.quantity}, на складе всего ${rows.length}`; }
      else if (invoiceCostTiyn !== null && costs.some((entry) => !near(entry.costTiyn, invoiceCostTiyn))) { status = "cost"; note = `закупка на складе ${costs.map((entry) => `${Math.round(entry.costTiyn / 100).toLocaleString("ru-KZ")} ₸ × ${entry.count}`).join(", ")}, по накладной со скидкой ${Math.round(invoiceCostTiyn / 100).toLocaleString("ru-KZ")} ₸/л`; }
      reconciled.push({ index, name: product ? `${product.name} ${product.viscosity}`.trim() : line.name, unitMl: line.unitMl, bought: line.quantity, onStock: rows.length, fromInvoice, atListPrice, costs, invoiceCostTiyn, status, note });
      continue;
    }
    try {
      if (line.lineType === "part") {
        const sku = normalizeWarehouseSku(line.sku);
        if (!sku) throw new Error("у детали нет артикула");
        if (line.unitPriceKzt === null) throw new Error("новая закупка за штуку не указана");
        const item = await db.prepare("SELECT id, name, cost_tiyn AS costTiyn FROM warehouse_items WHERE sku = ?").get<{ id: number; name: string; costTiyn: number }>(sku);
        if (!item) throw new Error("такого артикула на складе запчастей нет — примите его приходом");
        const toTiyn = Math.round(line.unitPriceKzt * 100);
        const fromTiyn = Number(item.costTiyn ?? 0);
        // Деталь одна на артикул, закупка у неё — последней партии. Переписываем,
        // только если эта партия пришла по этой накладной или стоит по её старой цене.
        const byInvoice = await partReceivedFromInvoice(db, Number(item.id), parsed.data.documentNumber);
        const previousTiyn = line.previousUnitPriceKzt === null ? null : Math.round(line.previousUnitPriceKzt * 100);
        if (fromTiyn === toTiyn) { skipped.push({ index, name: `${item.name} (${sku})`, reason: "закупка уже такая" }); continue; }
        if (!byInvoice && (previousTiyn === null || !near(fromTiyn, previousTiyn))) {
          throw new Error(`закупка на складе ${Math.round(fromTiyn / 100).toLocaleString("ru-KZ")} ₸${previousTiyn === null ? "" : `, по накладной было ${Math.round(previousTiyn / 100).toLocaleString("ru-KZ")} ₸`} — последняя партия пришла не по этой накладной, поправьте закупку у детали вручную`);
        }
        await db.prepare("UPDATE warehouse_items SET cost_tiyn = ? WHERE id = ?").run(toTiyn, Number(item.id));
        await audit(actor.actorType, actor.actorId, "warehouse_item_cost_repriced", "warehouse_item", Number(item.id), { fromTiyn, toTiyn, matchedBy: byInvoice ? "invoice" : "price", ...tag }).catch(() => undefined);
        updated.push({ index, productName: `${item.name} (${sku})`, count: 1, codes: [sku], fromTiyn, toTiyn, part: true, matchedBy: byInvoice ? "invoice" : "sku", salesRepriced: 0 });
        continue;
      }
      if (!line.productId) throw new Error("масла нет в каталоге — переоценивать нечего, примите его приходом");
      if (line.unitMl < 100) throw new Error("объём тары не указан");
      if (line.costPerLiterKzt === null) throw new Error("новая закупка за литр не указана");
      const product = await db.prepare("SELECT name, viscosity FROM products WHERE id = ?").get<{ name: string; viscosity: string }>(line.productId);
      if (!product) throw new Error("такого масла в каталоге больше нет");
      const productName = `${product.name} ${product.viscosity}`.trim();
      const rows = (await db.prepare(`SELECT id, code, cost_per_liter_tiyn AS costPerLiterTiyn, status, remaining_ml AS remainingMl FROM containers
          WHERE product_id = ? AND nominal_ml = ? ORDER BY id`).all<ContainerRow>(line.productId, line.unitMl))
        .filter((row) => !used.has(Number(row.id)));
      if (!rows.length) throw new Error(`тары ${line.unitMl / 1000} л этого масла на складе нет — примите приходом`);
      const toTiyn = Math.round(line.costPerLiterKzt * 100);
      const previousTiyn = line.previousCostPerLiterKzt === null ? null : Math.round(line.previousCostPerLiterKzt * 100);
      const atPrevious = (row: ContainerRow) => previousTiyn === null || near(Number(row.costPerLiterTiyn), previousTiyn) || Number(row.costPerLiterTiyn) === toTiyn;
      let matched: ContainerRow[];
      let matchedBy: MatchedBy;
      let note: string | undefined;
      if (invoiceKnown) {
        // Накладная в журнале есть — партия только из её тары; две строки одного
        // масла и объёма делят её по старой цене.
        matched = rows.filter((row) => ofThisInvoice(Number(row.id))).filter(atPrevious);
        matchedBy = "invoice";
        if (!matched.length) throw new Error("по этой накладной такое масло в этой таре не принимали — партии других накладных не трогаются");
      } else {
        // Номера накладной в журнале нет (приход шёл без номера) — партию узнаём по
        // старой цене из колонки «Цена», чужие накладные исключаются по их номерам.
        if (previousTiyn === null) throw new Error("накладной нет в журнале приёма, а цены до скидки нет — партию не узнать, поправьте закупку у тары вручную");
        matched = rows.filter((row) => !ofOtherInvoice(Number(row.id)) && near(Number(row.costPerLiterTiyn), previousTiyn));
        matchedBy = "price";
        if (!matched.length) {
          const costs = [...new Set(rows.map((row) => Math.round(Number(row.costPerLiterTiyn) / 100)))].sort((left, right) => left - right);
          throw new Error(`партия этой накладной не найдена: на складе ${rows.length} шт. с закупкой ${costs.map((value) => value.toLocaleString("ru-KZ")).join(" / ")} ₸/л, а по накладной было ${Math.round(previousTiyn / 100).toLocaleString("ru-KZ")} ₸/л — если это она, поправьте закупку у тары вручную`);
        }
        if (matched.length > line.quantity) {
          note = `на складе ${matched.length} шт по цене этой накладной при ${line.quantity} в накладной — переписаны все, проверьте двойной приход сверкой`;
        }
      }
      for (const row of matched) used.add(Number(row.id));
      const changing = matched.filter((row) => Number(row.costPerLiterTiyn) !== toTiyn);
      if (!changing.length) { skipped.push({ index, name: productName, reason: `закупка уже ${Math.round(toTiyn / 100).toLocaleString("ru-KZ")} ₸/л у ${matched.length} шт.` }); continue; }
      const fromTiyn = Number(changing[0].costPerLiterTiyn);
      let salesRepriced = 0;
      for (const row of changing) {
        await db.prepare("UPDATE containers SET cost_per_liter_tiyn = ? WHERE id = ?").run(toTiyn, Number(row.id));
        // Продажи со склада из этой тары запомнили старую закупку — маржа по ним
        // считалась бы по завышенной цене и после переоценки.
        const sales = await db.prepare("UPDATE oil_sales SET cost_per_liter_tiyn = ? WHERE container_id = ? AND cost_per_liter_tiyn = ?")
          .run(toTiyn, Number(row.id), Number(row.costPerLiterTiyn)).catch(() => ({ changes: 0 }));
        salesRepriced += Number((sales as { changes?: number }).changes ?? 0);
        await audit(actor.actorType, actor.actorId, "container_cost_repriced", "container", Number(row.id), { fromTiyn: Number(row.costPerLiterTiyn), toTiyn, matchedBy, ...tag }).catch(() => undefined);
      }
      updated.push({ index, productName, count: changing.length, codes: changing.map((row) => row.code), fromTiyn, toTiyn, matchedBy, salesRepriced, note });
    } catch (error) {
      skipped.push({ index, name: line.name || line.sku || `строка ${index + 1}`, reason: error instanceof Error ? error.message : "не записано" });
    }
  }
  if (parsed.data.dryRun) {
    const totalBought = reconciled.reduce((sum, row) => sum + (row.status === "unknown" ? 0 : row.bought), 0);
    const totalOnStock = reconciled.reduce((sum, row) => sum + row.onStock, 0);
    return Response.json({ reconciled, totals: { bought: totalBought, onStock: totalOnStock } });
  }
  await audit(actor.actorType, actor.actorId, "invoice_repriced", "inventory", 0, {
    ...tag, updated: updated.length, containers: updated.reduce((sum, entry) => sum + entry.count, 0), skipped: skipped.length,
  }).catch(() => undefined);
  return Response.json({ updated, skipped }, { status: updated.length || !skipped.length ? 200 : 409 });
}
