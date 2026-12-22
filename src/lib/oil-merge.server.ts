import "server-only";

import { audit } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";
import { fullOilCatalogProducts } from "@/lib/full-oil-catalog";
import { groupOilDuplicates, normalizeOilViscosity, type DuplicateCandidate, type DuplicateGroup } from "@/lib/oil-duplicates";

/**
 * Склейка карточек одного масла: бочки, канистры, продажи со склада, позиции
 * и записи работ переезжают на выжившую карточку, дубль удаляется.
 *
 * Цены тоже переезжают: раньше «цена и наценка остаются у выжившей», и цена,
 * вбитая во вторую карточку (часто — канистры), пропадала. Теперь пустое у
 * выжившей забирается у дубля; своё у выжившей не перетирается.
 */

/**
 * Позиции каталога кода: syncOilCatalog кладёт их INSERT … ON CONFLICT(id) и
 * при каждой синхронизации воскресит удалённую — уже без тары и продаж, которые
 * переехали на выжившую. Поэтому убирать можно только позицию, заведённую
 * руками (из накладной); каталожная в слиянии бывает лишь «выжившей».
 */
export const CATALOG_PRODUCT_IDS = new Set<number>(fullOilCatalogProducts.map((product) => Number(product.id)));

/** Таблицы со ссылкой на масло: где что переедет. */
const MOVES: Array<{ table: string; column: string; label: string }> = [
  { table: "containers", column: "product_id", label: "тара" },
  { table: "oil_sales", column: "product_id", label: "продажи со склада" },
  { table: "service_job_items", column: "product_id", label: "позиции заказов" },
  { table: "service_job_records", column: "product_id", label: "записи о замене" },
  { table: "service_records", column: "product_id", label: "старые записи о замене" },
  { table: "service_job_extras", column: "fluid_product_id", label: "жидкости под услуги" },
];

export type MergeProductRow = {
  id: number; name: string; viscosity: string; approvals: string; category: string | null;
  pricePerLiterTiyn: number | null; salePricePerLiterTiyn: number | null;
  canisterSalePricePerLiterTiyn: number | null; markupPercent: number | null;
};

const PRODUCT_SELECT = `SELECT id, name, viscosity, approvals, category,
  price_per_liter_tiyn AS pricePerLiterTiyn, sale_price_per_liter_tiyn AS salePricePerLiterTiyn,
  canister_sale_price_per_liter_tiyn AS canisterSalePricePerLiterTiyn, markup_percent AS markupPercent
  FROM products`;

export async function findMergeProduct(db: CrmDatabase, id: number | undefined, name: string | undefined): Promise<MergeProductRow | null> {
  if (id) return (await db.prepare(`${PRODUCT_SELECT} WHERE id = ?`).get<MergeProductRow>(id)) ?? null;
  const rows = await db.prepare(`${PRODUCT_SELECT} WHERE lower(trim(name)) = lower(trim(?))`).all<MergeProductRow>(String(name));
  if (rows.length > 1) throw new Error(`Имя «${name}» у ${rows.length} позиций — укажите id`);
  return rows[0] ?? null;
}

const positive = (value: unknown) => Number(value ?? 0) > 0;

/** Что у дубля ценнее, чем у выжившей: пустое у выжившей забираем, своё не трогаем. */
export function inheritedFields(from: MergeProductRow, into: MergeProductRow): Partial<Record<"approvals" | "price_per_liter_tiyn" | "sale_price_per_liter_tiyn" | "canister_sale_price_per_liter_tiyn" | "markup_percent", string | number>> {
  const result: Partial<Record<"approvals" | "price_per_liter_tiyn" | "sale_price_per_liter_tiyn" | "canister_sale_price_per_liter_tiyn" | "markup_percent", string | number>> = {};
  // Допуски: позиция из накладной заводится без них, а руками их могли дописать как раз дублю.
  if (!String(into.approvals ?? "").trim() && String(from.approvals ?? "").trim()) result.approvals = String(from.approvals).trim();
  if (!positive(into.pricePerLiterTiyn) && positive(from.pricePerLiterTiyn)) result.price_per_liter_tiyn = Number(from.pricePerLiterTiyn);
  if (!positive(into.salePricePerLiterTiyn) && positive(from.salePricePerLiterTiyn)) result.sale_price_per_liter_tiyn = Number(from.salePricePerLiterTiyn);
  if (!positive(into.canisterSalePricePerLiterTiyn) && positive(from.canisterSalePricePerLiterTiyn)) result.canister_sale_price_per_liter_tiyn = Number(from.canisterSalePricePerLiterTiyn);
  if ((into.markupPercent === null || into.markupPercent === undefined) && from.markupPercent !== null && from.markupPercent !== undefined) result.markup_percent = Number(from.markupPercent);
  return result;
}

export class MergeRefusedError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export async function mergeOilProducts(db: CrmDatabase, from: MergeProductRow, into: MergeProductRow, options: { dryRun?: boolean; auditDetails?: Record<string, unknown> } = {}) {
  if (from.id === into.id) throw new MergeRefusedError("Это одна и та же позиция");
  // Одна вязкость — иначе это разные масла, а не дубль.
  // «5w40» и «5W-40» — одна вязкость: то же правило, что у поиска дублей.
  const sameViscosity = normalizeOilViscosity(from.viscosity) === normalizeOilViscosity(into.viscosity);
  if (!sameViscosity) throw new MergeRefusedError(`Разная вязкость: «${from.viscosity}» и «${into.viscosity}» — это не дубль`);
  if (CATALOG_PRODUCT_IDS.has(Number(from.id))) throw new MergeRefusedError("Каталожную позицию убрать нельзя: поменяйте местами from/into");

  const counts: Record<string, number> = {};
  for (const move of MOVES) {
    const row = await db.prepare(`SELECT COUNT(*) AS total FROM ${move.table} WHERE ${move.column} = ?`).get<{ total: number }>(from.id).catch(() => ({ total: 0 }));
    counts[move.label] = Number(row?.total ?? 0);
  }
  const inherited = inheritedFields(from, into);
  if (options.dryRun) return { dryRun: true, from, into, moves: counts, inherited, inheritedApprovals: inherited.approvals ?? null };

  await db.transaction(async (tx) => {
    for (const move of MOVES) {
      if (!counts[move.label]) continue;
      await tx.prepare(`UPDATE ${move.table} SET ${move.column} = ? WHERE ${move.column} = ?`).run(into.id, from.id);
    }
    const columns = Object.keys(inherited) as Array<keyof typeof inherited>;
    if (columns.length) {
      await tx.prepare(`UPDATE products SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`)
        .run(...columns.map((column) => inherited[column]), into.id);
    }
    await tx.prepare("DELETE FROM products WHERE id = ?").run(from.id);
    await audit("owner", 1, "catalog_products_merged", "product", into.id, {
      fromProductId: from.id, fromName: from.name, intoName: into.name, moves: counts, inherited, ...(options.auditDetails ?? {}),
    }, tx);
  });
  return { merged: true, from, into: { ...into, ...inherited }, moves: counts, inherited, inheritedApprovals: inherited.approvals ?? null };
}

export type OilDuplicateCandidate = DuplicateCandidate & { approvals: string };

/** Все группы дублей каталога масла с тем, кто в каждой выживет. */
export async function listOilDuplicates(db: CrmDatabase): Promise<Array<DuplicateGroup<OilDuplicateCandidate>>> {
  const products = await db.prepare(`SELECT id, name, viscosity, approvals, COALESCE(category, 'oil') AS category,
      sale_price_per_liter_tiyn AS salePrice, canister_sale_price_per_liter_tiyn AS canisterPrice
    FROM products WHERE COALESCE(archived, 0) = 0`)
    .all<{ id: number; name: string; viscosity: string; approvals: string; category: string; salePrice: number | null; canisterPrice: number | null }>();
  const tara = await db.prepare(`SELECT product_id AS productId, COALESCE(kind, 'drum') AS kind,
      SUM(CASE WHEN status IN ('open','sealed') AND remaining_ml > 0 THEN 1 ELSE 0 END) AS live, COUNT(*) AS total
    FROM containers GROUP BY product_id, COALESCE(kind, 'drum')`)
    .all<{ productId: number; kind: string; live: number; total: number }>();
  const stats = new Map<number, { liveDrums: number; liveCanisters: number; containers: number }>();
  for (const row of tara) {
    const entry = stats.get(Number(row.productId)) ?? { liveDrums: 0, liveCanisters: 0, containers: 0 };
    if (row.kind === "canister") entry.liveCanisters += Number(row.live ?? 0);
    else entry.liveDrums += Number(row.live ?? 0);
    entry.containers += Number(row.total ?? 0);
    stats.set(Number(row.productId), entry);
  }
  return groupOilDuplicates(products.map((product) => ({
    id: Number(product.id), name: String(product.name), viscosity: String(product.viscosity ?? ""), approvals: String(product.approvals ?? ""),
    category: product.category, isCatalog: CATALOG_PRODUCT_IDS.has(Number(product.id)),
    hasManualPrice: positive(product.salePrice) || positive(product.canisterPrice),
    ...(stats.get(Number(product.id)) ?? { liveDrums: 0, liveCanisters: 0, containers: 0 }),
  })));
}
