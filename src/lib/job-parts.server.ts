import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { partKey, sctBaseKey, shelfAliasKey, shelfSkuKey, splitPartNumbers } from "@/lib/part-key";
import { ensureWarehouseSchema } from "@/lib/warehouse";

/**
 * Сверка подобранных фильтров со складом запчастей.
 *
 * Подбор по машине отдаёт артикулы каталогов — SCT SM-106, MANN W 712/75.
 * Склад ведётся по SKU, который вбивал приёмщик: «SM106», «sm-106», «SCT
 * SM-106». Сравниваем по ключу без разделителей и регистра, чтобы одна и та
 * же деталь, записанная по-разному, находилась. Каталог отдаёт и списки
 * через «/» — «A28846 / MFA-969» — каждый номер сверяется отдельно.
 */

export type WarehousePart = {
  id: number;
  sku: string;
  name: string;
  category: string;
  quantity: number;
  salePriceTiyn: number;
  costTiyn: number;
};

export type PartMatchResult = {
  /** Ключ артикула из подбора → детали на складе, которые под него подходят. */
  matches: Record<string, WarehousePart[]>;
  /** Все фильтры и расходники в наличии — на случай, когда подобранного нет, а кросс есть. */
  catalog: WarehousePart[];
};

export { partKey, splitPartNumbers };

const FILTER_LIKE = /фильтр|filter|свеч|щ[её]тк|антифриз|тормозн/iu;

/** Деталь подходит под артикул: SKU равен ему или содержит его, либо он вписан в название. */
export function partMatches(part: Pick<WarehousePart, "sku" | "name">, partNumber: string): boolean {
  const wanted = partKey(partNumber);
  if (wanted.length < 3) return false;
  const sku = partKey(part.sku);
  if (sku === wanted) return true;
  // Артикул SCT из каталога против нумерации поставщика: «SH 4025 P» → «SPH-4025».
  const alias = shelfAliasKey(partNumber);
  if (alias && alias === shelfSkuKey(part.sku)) return true;
  // «SCTSM106» содержит «SM106»; короткие номера вроде «T62» — только точно,
  // иначе они найдутся в половине склада.
  if (wanted.length >= 5 && (sku.includes(wanted) || (sku.length >= 5 && wanted.includes(sku)))) return true;
  const name = partKey(part.name);
  if (wanted.length >= 5 && name.includes(wanted)) return true;
  // Аналог в названии без буквы исполнения: «(SH4814)» против «SH 4814 P».
  const base = sctBaseKey(partNumber);
  return Boolean(base && base.length >= 5 && name.includes(base));
}

/**
 * Что из подобранного есть на складе — и что вообще есть из фильтров.
 * Склад штучный небольшой, читается целиком: сравнение по ключу в SQL не
 * выразить одинаково для двух диалектов, а строк здесь сотни, не тысячи.
 */
export async function matchWarehouseParts(db: CrmDatabase, partNumbers: readonly string[]): Promise<PartMatchResult> {
  await ensureWarehouseSchema(db);
  const rows = await db.prepare(`SELECT id, sku, name, category, quantity, sale_price_tiyn AS salePriceTiyn, cost_tiyn AS costTiyn
      FROM warehouse_items WHERE availability = 'available' AND quantity > 0
      ORDER BY lower(category), lower(name), id LIMIT 1000`)
    .all<WarehousePart>().catch(() => []);
  const parts = rows.map((row) => ({
    id: Number(row.id), sku: String(row.sku), name: String(row.name), category: String(row.category),
    quantity: Number(row.quantity), salePriceTiyn: Number(row.salePriceTiyn), costTiyn: Number(row.costTiyn),
  }));
  const matches: Record<string, WarehousePart[]> = {};
  for (const raw of partNumbers) {
    for (const number of splitPartNumbers(String(raw ?? ""))) {
      const key = partKey(number);
      if (matches[key]) continue;
      const found = parts.filter((part) => partMatches(part, number));
      if (found.length) matches[key] = found;
    }
  }
  // Номер чужого бренда или заводской (OEM): «LC-414», «04152-40060». На полке
  // такого артикула нет, но справочник знает, какой фильтр SCT ему
  // соответствует, — а его «двойник» на складе уже находится.
  const unresolved = [...new Set(partNumbers.flatMap((raw) => splitPartNumbers(String(raw ?? ""))).map(partKey))]
    .filter((key) => key.length >= 4 && !matches[key]);
  if (unresolved.length && db.dialect === "postgres") {
    const rows = await db.prepare(`SELECT r.ref_key AS refKey, c.article, r.is_oem AS isOem FROM filter_refs r JOIN filter_catalog c ON c.article_key = r.article_key
        WHERE r.ref_key IN (${unresolved.map(() => "?").join(",")}) AND c.category IS NOT NULL LIMIT 400`)
      .all<{ refKey: string; article: string; isOem: boolean | number }>(...unresolved).catch(() => []);
    // Заводской номер точнее кросса стороннего бренда: если номер известен как
    // OEM, кроссы по нему не подмешиваем.
    const isOem = (row: { isOem: boolean | number }) => row.isOem === true || Number(row.isOem) === 1;
    const oemKeys = new Set(rows.filter(isOem).map((row) => row.refKey));
    const refs = rows.filter((row) => !oemKeys.has(row.refKey) || isOem(row));
    for (const ref of refs) {
      const found = parts.filter((part) => partMatches(part, ref.article));
      if (!found.length) continue;
      const known = matches[ref.refKey] ?? [];
      matches[ref.refKey] = [...known, ...found.filter((part) => !known.some((item) => item.id === part.id))];
    }
  }
  const catalog = parts.filter((part) => FILTER_LIKE.test(part.category) || FILTER_LIKE.test(part.name));
  return { matches, catalog };
}
