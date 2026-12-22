import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { partKey } from "@/lib/part-key";
import { SCT_BASE_URL, type SctNumberMatch } from "@/lib/sct-filter.server";
import type { ServiceFilterCategory } from "@/lib/vehicle-lookup";

/**
 * Поиск фильтра по номеру в своём справочнике (таблицы filter_catalog,
 * filter_refs — миграция 202612180001).
 *
 * OEM-номер — заводской номер детали: по нему фильтр определяется однозначно,
 * в отличие от подбора по «марка → модель → мотор», где модификации путаются.
 * Раньше каждый такой поиск ходил на сайт каталога; теперь весь каталог с
 * OEM-номерами и кроссами лежит у нас, и ответ не зависит от чужого сервера.
 *
 * null — справочника нет или он пуст (локальная база разработчика, сбой): тогда
 * вызывающий идёт в живой каталог, как раньше. Пустой массив — справочник есть,
 * номера в нём нет.
 */

const CATEGORIES: readonly ServiceFilterCategory[] = ["oil", "air", "cabin", "fuel", "transmission"];

type Row = {
  article: string; sourceId: number | null; category: string | null; nameRu: string; replacedBy: string;
  refCode: string | null; brand: string | null; isOem: boolean | number | null;
};

const asCategory = (value: string | null): ServiceFilterCategory | null =>
  CATEGORIES.includes(value as ServiceFilterCategory) ? (value as ServiceFilterCategory) : null;

function toMatch(row: Row, matchType: SctNumberMatch["matchType"]): SctNumberMatch {
  return {
    article: row.article,
    name: row.nameRu,
    category: asCategory(row.category),
    matchType,
    matchedRef: row.refCode ?? "",
    matchedBrand: row.brand ?? "",
    oem: row.isOem === true || Number(row.isOem) === 1,
    replacedBy: row.replacedBy ? row.replacedBy.split(",").map((item) => item.trim()).filter(Boolean) : [],
    url: row.sourceId ? `${SCT_BASE_URL}/product/${row.sourceId}` : `${SCT_BASE_URL}/`,
  };
}

export async function localSearchByNumber(db: CrmDatabase, number: string): Promise<SctNumberMatch[] | null> {
  if (db.dialect !== "postgres") return null;
  const key = partKey(number);
  if (key.length < 3) return [];
  try {
    // Свой артикул: «SH 4025», «sh4025p» — хвостовую букву исполнения часто не пишут.
    const own = await db.prepare(`SELECT article, source_id AS sourceId, category, name_ru AS nameRu, replaced_by AS replacedBy,
        NULL AS refCode, NULL AS brand, NULL AS isOem
      FROM filter_catalog WHERE category IS NOT NULL AND (article_key = ? OR article_key = ? OR article_key = ?) LIMIT 5`)
      .all<Row>(key, `${key}P`, `${key}C`);
    // Заводской номер или кросс другого бренда. OEM — первыми: это точное совпадение.
    const refs = await db.prepare(`SELECT c.article, c.source_id AS sourceId, c.category, c.name_ru AS nameRu, c.replaced_by AS replacedBy,
        r.ref_code AS refCode, r.brand, r.is_oem AS isOem
      FROM filter_refs r JOIN filter_catalog c ON c.article_key = r.article_key
      WHERE r.ref_key = ? AND c.category IS NOT NULL
      ORDER BY r.is_oem DESC, c.article LIMIT 40`).all<Row>(key);
    if (!own.length && !refs.length) {
      // Пустой справочник не должен выглядеть как «такого номера нет».
      const any = await db.prepare("SELECT 1 AS ok FROM filter_refs LIMIT 1").get<{ ok: number }>();
      if (!any) return null;
    }
    const seen = new Set<string>();
    const result: SctNumberMatch[] = [];
    for (const match of [...own.map((row) => toMatch(row, "product_code")), ...refs.map((row) => toMatch(row, "oem_ref"))]) {
      if (seen.has(match.article)) continue;
      seen.add(match.article);
      result.push(match);
    }
    return result.slice(0, 20);
  } catch (error) {
    console.error("[filter-oem] справочник не ответил — поиск уйдёт в живой каталог", error);
    return null;
  }
}
