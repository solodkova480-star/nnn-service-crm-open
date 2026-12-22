import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { containerReservationSql } from "@/lib/stock-reservation";
import { findSupplyCost } from "@/lib/oil-supply";
import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import {
  DEFAULT_CANISTER_MARKUP_PERCENT, DEFAULT_MARKUP_PERCENT, DEFAULT_WHOLESALE_MARKUP_PERCENT,
  containerSalePrice, type OilPriceBasis,
} from "@/lib/oil-pricing";
import { SETTING_KEYS, getSettingNumber } from "@/lib/settings.server";

/**
 * Каталог масел с ценой для клиента.
 *
 * Цену собирают три вещи: во что литр обошёлся, наценка на это масло и общая
 * наценка сервиса. Считать это в каждом маршруте по отдельности значит рано
 * или поздно получить разные цены в подсказке менеджеру, в проверке при
 * оплате и в чеке, поэтому расчёт живёт здесь один.
 *
 * Закупку берём с бочки — это цена конкретной партии. Самая дешёвая из живых
 * бочек, как и в проверке при оплате: продавать дороже, чем считает касса,
 * нельзя. Если бочек ещё нет, подходит цена из последней поставки: масло
 * приехало, бочку просто не успели завести, и цена всё равно известна.
 */

export type PricedOilProduct = {
  id: number;
  name: string;
  viscosity: string;
  approvals: string;
  /** Прайс поставщика из каталога. */
  pricePerLiterTiyn: number;
  /** Во что обошёлся литр. 0 — закупка неизвестна. */
  costPerLiterTiyn: number;
  /** Наценка этого масла. null — работает общая. */
  markupPercent: number | null;
  /** Цена, вбитая владельцем руками. null — цену считает наценка. */
  manualPricePerLiterTiyn: number | null;
  /** Итоговая цена клиенту за литр. */
  salePricePerLiterTiyn: number;
  priceBasis: OilPriceBasis;
  appliedMarkupPercent: number | null;
  marginPerLiterTiyn: number | null;
  /** Откуда известна закупка — чтобы владелец видел, на чём стоит цена. */
  costSource: "container" | "supply" | "unknown";
  /**
   * Цена литра с собой — из канистры, по наценке на канистры. Считается от
   * той же закупки: у канистры она обычно выше, но пока канистр нет, лучше
   * честная оценка от бочки, чем пустая клетка.
   */
  canisterPricePerLiterTiyn: number;
  canisterMarkupPercent: number;
  /** Откуда цена канистры: задана вручную, по наценке или прайс поставщика. */
  canisterPriceBasis: OilPriceBasis;
  /** Ручная цена литра из канистры, вбитая владельцем. null — считает наценка. */
  canisterManualPricePerLiterTiyn: number | null;
  /** Ценник, названный при приходе на живой канистре этого масла; сильнее всего, снимается в списке тары. */
  canisterContainerPricePerLiterTiyn: number | null;
  /** Ценник на бочке, из которой приёмка будет лить; сильнее наценки и ручной цены масла, снимается в списке бочек. */
  drumContainerPricePerLiterTiyn: number | null;
  /** Масло больше не закупают: в прогнозе и алертах не участвует. */
  archived: boolean;
  /** Масло / антифриз / тормозная / ГУР / другое — у не-масел в «вязкости» тип. */
  category: string;
};

type ProductRow = {
  id: number;
  name: string;
  viscosity: string;
  approvals: string;
  pricePerLiterTiyn: number;
  markupPercent: number | null;
  salePricePerLiterTiyn: number | null;
  canisterSalePricePerLiterTiyn?: number | null;
  archived?: number | boolean | null;
  category?: string | null;
};

export async function serviceOilMarkupPercent(db?: CrmDatabase): Promise<number> {
  const percent = db
    ? await getSettingNumber(SETTING_KEYS.oilMarkupPercent, DEFAULT_MARKUP_PERCENT, db)
    : await getSettingNumber(SETTING_KEYS.oilMarkupPercent, DEFAULT_MARKUP_PERCENT);
  return percent >= 0 ? percent : DEFAULT_MARKUP_PERCENT;
}

/**
 * Закупочная цена по каждому маслу для цены поста: из живых БОЧЕК, самая
 * дешёвая партия. Канистры сюда не входят: у них своя закупка и своя наценка,
 * и цена «из бочки», посчитанная от канистры, расходилась со складом.
 */
export async function containerCostByProduct(db: CrmDatabase, productIds?: number[]): Promise<Map<number, number>> {
  if (productIds && productIds.length === 0) return new Map();
  const filter = productIds ? ` AND product_id IN (${productIds.map(() => "?").join(",")})` : "";
  const rows = await db.prepare(`SELECT product_id AS productId, MIN(cost_per_liter_tiyn) AS costPerLiterTiyn
      FROM containers WHERE status IN ('open','sealed') AND cost_per_liter_tiyn > 0 AND COALESCE(kind, 'drum') = 'drum'${filter}
      GROUP BY product_id`)
    .all<{ productId: number; costPerLiterTiyn: number }>(...(productIds ?? []))
    // База без колонки kind — как раньше, по всей таре.
    .catch(() => db.prepare(`SELECT product_id AS productId, MIN(cost_per_liter_tiyn) AS costPerLiterTiyn
      FROM containers WHERE status IN ('open','sealed') AND cost_per_liter_tiyn > 0${filter}
      GROUP BY product_id`).all<{ productId: number; costPerLiterTiyn: number }>(...(productIds ?? [])));
  return new Map(rows.map((row) => [Number(row.productId), Number(row.costPerLiterTiyn)]));
}

export function priceOilProduct(
  row: ProductRow,
  costPerLiterTiyn: number,
  costSource: PricedOilProduct["costSource"],
  defaultMarkupPercent: number,
  canisterMarkupPercent: number = DEFAULT_CANISTER_MARKUP_PERCENT,
  /** Ценник на живых канистрах этого масла, если его назвали при приходе. */
  canisterManualPriceTiyn: number | null = null,
  /** Ценник на бочке, которую приёмка назначит первой, если его назвали при приходе или поставили на таре. */
  drumManualPriceTiyn: number | null = null,
): PricedOilProduct {
  // Та же формула, что на складе для каждой тары (containerSalePrice): ценник
  // тары → своя цена масла → наценка → прайс каталога. Раньше приёмка и
  // вкладка «Цены» считали бочку только наценкой, и цена расходилась с той,
  // что менеджер поставил на бочке во вкладке «Бочки».
  const price = containerSalePrice({
    kind: "drum",
    costPerLiterTiyn,
    productMarkupPercent: row.markupPercent,
    productManualPricePerLiterTiyn: row.salePricePerLiterTiyn,
    containerManualPricePerLiterTiyn: drumManualPriceTiyn,
    catalogPricePerLiterTiyn: Number(row.pricePerLiterTiyn ?? 0),
    buyer: "client",
    markups: { drum: defaultMarkupPercent, canister: canisterMarkupPercent, wholesale: DEFAULT_WHOLESALE_MARKUP_PERCENT },
  });
  const canister = containerSalePrice({
    kind: "canister",
    costPerLiterTiyn,
    productMarkupPercent: row.markupPercent,
    productCanisterManualPricePerLiterTiyn: row.canisterSalePricePerLiterTiyn ?? null,
    containerManualPricePerLiterTiyn: canisterManualPriceTiyn,
    catalogPricePerLiterTiyn: Number(row.pricePerLiterTiyn ?? 0),
    buyer: "client",
    markups: { drum: defaultMarkupPercent, canister: canisterMarkupPercent, wholesale: DEFAULT_WHOLESALE_MARKUP_PERCENT },
  });
  return {
    canisterPricePerLiterTiyn: canister.pricePerLiterTiyn,
    canisterMarkupPercent: canister.markupPercent ?? canisterMarkupPercent,
    canisterPriceBasis: canister.basis,
    canisterManualPricePerLiterTiyn: row.canisterSalePricePerLiterTiyn ?? null,
    canisterContainerPricePerLiterTiyn: canisterManualPriceTiyn && canisterManualPriceTiyn > 0 ? canisterManualPriceTiyn : null,
    drumContainerPricePerLiterTiyn: drumManualPriceTiyn && drumManualPriceTiyn > 0 ? drumManualPriceTiyn : null,
    archived: Boolean(Number(row.archived ?? 0)),
    category: String(row.category || "oil"),
    id: Number(row.id),
    name: row.name,
    viscosity: row.viscosity,
    approvals: row.approvals,
    pricePerLiterTiyn: Number(row.pricePerLiterTiyn ?? 0),
    costPerLiterTiyn: price.costPerLiterTiyn,
    markupPercent: row.markupPercent ?? null,
    manualPricePerLiterTiyn: row.salePricePerLiterTiyn ?? null,
    salePricePerLiterTiyn: price.pricePerLiterTiyn,
    priceBasis: price.basis,
    appliedMarkupPercent: price.markupPercent,
    marginPerLiterTiyn: price.marginPerLiterTiyn,
    costSource: price.costPerLiterTiyn > 0 ? costSource : "unknown",
  };
}

/**
 * Весь каталог с посчитанной ценой. `productIds` сужает выборку там, где
 * нужны цены всего по паре позиций заказа: таскать тысячу строк ради двух
 * дороже, чем сходить в базу вторым запросом.
 */
export async function loadPricedOilCatalog(db: CrmDatabase, productIds?: number[]): Promise<PricedOilProduct[]> {
  await ensureOilMarkupSchema(db);
  const [defaultMarkupPercent, costByProduct, canisterMarkupPercent, canisterManualByProduct, drumByProduct] = await Promise.all([
    serviceOilMarkupPercent(db),
    containerCostByProduct(db, productIds),
    getSettingNumber(SETTING_KEYS.oilCanisterMarkupPercent, DEFAULT_CANISTER_MARKUP_PERCENT, db),
    canisterManualPriceByProduct(db, productIds),
    assignedDrumByProduct(db, productIds),
  ]);

  const filter = productIds && productIds.length > 0 ? ` WHERE id IN (${productIds.map(() => "?").join(",")})` : "";
  const rows = await db.prepare(`SELECT id, name, viscosity, approvals,
      price_per_liter_tiyn AS pricePerLiterTiyn,
      markup_percent AS markupPercent,
      sale_price_per_liter_tiyn AS salePricePerLiterTiyn,
      canister_sale_price_per_liter_tiyn AS canisterSalePricePerLiterTiyn,
      archived, category
    FROM products${filter} ORDER BY name`).all<ProductRow>(...(productIds ?? []))
    // База без колонки archived (миграция 202609160005 ещё не доехала).
    .catch(() => db.prepare(`SELECT id, name, viscosity, approvals,
        price_per_liter_tiyn AS pricePerLiterTiyn, markup_percent AS markupPercent,
        sale_price_per_liter_tiyn AS salePricePerLiterTiyn, canister_sale_price_per_liter_tiyn AS canisterSalePricePerLiterTiyn
      FROM products${filter} ORDER BY name`).all<ProductRow>(...(productIds ?? [])));

  return rows.map((row) => {
    // Закупка и ценник — с той бочки, из которой приёмка будет лить; без
    // бочек — самая дешёвая живая тара, потом накладная последней поставки.
    const drum = drumByProduct.get(Number(row.id));
    const fromContainer = drum?.costPerLiterTiyn || costByProduct.get(Number(row.id)) || 0;
    const canisterManual = canisterManualByProduct.get(Number(row.id)) ?? null;
    if (fromContainer > 0) return priceOilProduct(row, fromContainer, "container", defaultMarkupPercent, canisterMarkupPercent, canisterManual, drum?.manualPriceTiyn ?? null);
    // Бочки ещё нет — цена известна из накладной последней поставки.
    const supply = findSupplyCost(row.name);
    return priceOilProduct(row, supply?.costPerLiterTiyn ?? 0, supply ? "supply" : "unknown", defaultMarkupPercent, canisterMarkupPercent, canisterManual, drum?.manualPriceTiyn ?? null);
  });
}

/**
 * Бочка на посту, которую приёмка назначит первой: открытая с самым большим
 * остатком, иначе запечатанная по приходу. Её закупка и её ценник задают цену
 * литра «из бочки» — ту же, что менеджер видит на этой бочке во вкладке
 * «Бочки». Порядок повторяет назначение тары в приёмке.
 */
export const ASSIGNED_DRUM_ORDER = "CASE c.status WHEN 'open' THEN 0 ELSE 1 END, CASE WHEN c.status = 'open' THEN -c.remaining_ml ELSE 0 END, c.opened_at, c.id";

export async function assignedDrumByProduct(db: CrmDatabase, productIds?: number[]): Promise<Map<number, { containerId: number; costPerLiterTiyn: number; manualPriceTiyn: number | null }>> {
  if (productIds && productIds.length === 0) return new Map();
  const filter = productIds ? ` AND c.product_id IN (${productIds.map(() => "?").join(",")})` : "";
  const rows = await db.prepare(`SELECT productId, containerId, costPerLiterTiyn, manualPriceTiyn FROM (
      SELECT c.product_id AS productId, c.id AS containerId, c.cost_per_liter_tiyn AS costPerLiterTiyn,
        CASE WHEN c.sale_price_per_liter_tiyn > 0 THEN c.sale_price_per_liter_tiyn END AS manualPriceTiyn,
        ROW_NUMBER() OVER (PARTITION BY c.product_id ORDER BY ${ASSIGNED_DRUM_ORDER}) AS rn
      FROM containers c
      WHERE COALESCE(c.kind, 'drum') = 'drum' AND c.status IN ('open','sealed') AND c.remaining_ml > 0${filter}
    ) ranked WHERE rn = 1`)
    .all<{ productId: number; containerId: number; costPerLiterTiyn: number; manualPriceTiyn: number | null }>(...(productIds ?? []))
    // База без kind / ценника тары (миграции ещё не доехали) — считаем как раньше, по самой дешёвой.
    .catch(() => []);
  return new Map(rows.map((row) => [Number(row.productId), {
    containerId: Number(row.containerId), costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
    manualPriceTiyn: row.manualPriceTiyn === null || row.manualPriceTiyn === undefined ? null : Number(row.manualPriceTiyn),
  }]));
}

/** Ценник на канистрах по маслу: минимальная из названных при приходе цен живых канистр. */
async function canisterManualPriceByProduct(db: CrmDatabase, productIds?: number[]): Promise<Map<number, number>> {
  if (productIds && productIds.length === 0) return new Map();
  const filter = productIds ? ` AND c.product_id IN (${productIds.map(() => "?").join(",")})` : "";
  const rows = await db.prepare(`SELECT c.product_id AS productId, MIN(c.sale_price_per_liter_tiyn) AS priceTiyn
    FROM containers c
    WHERE c.kind = 'canister' AND c.status IN ('open','sealed') AND c.remaining_ml > 0 AND c.sale_price_per_liter_tiyn > 0${filter}
    GROUP BY c.product_id`)
    .all<{ productId: number; priceTiyn: number }>(...(productIds ?? []))
    // Колонки может не быть на базе, куда миграция ещё не доехала.
    .catch(() => []);
  return new Map(rows.map((row) => [Number(row.productId), Number(row.priceTiyn)]));
}

/**
 * Цена литра из канистры по каждому маслу, у которого канистры есть в
 * наличии. Считается по ТОЙ канистре, которую приёмка назначит первой (в том
 * же порядке: открытая → запечатанная, по приходу), с её закупкой и её
 * ценником. Раньше бралась минимальная цена по всем канистрам масла, и один
 * ценник дешёвой партии распространялся на все. Масла без канистр в ответ не
 * попадают: приёмка тогда предлагает только бочку.
 */
export async function canisterPriceByProduct(db: CrmDatabase, productIds?: number[], buyer: "client" | "workshop" = "client", workshopMarkupPercent: number | null = null): Promise<Map<number, number>> {
  if (productIds && productIds.length === 0) return new Map();
  await ensureOilMarkupSchema(db);
  const filter = productIds ? ` AND c.product_id IN (${productIds.map(() => "?").join(",")})` : "";
  const rows = await db.prepare(`SELECT productId, costPerLiterTiyn, catalogPriceTiyn, markupPercent, productCanisterPriceTiyn, manualPriceTiyn FROM (
      SELECT c.product_id AS productId, c.cost_per_liter_tiyn AS costPerLiterTiyn,
        p.price_per_liter_tiyn AS catalogPriceTiyn, p.markup_percent AS markupPercent,
        p.canister_sale_price_per_liter_tiyn AS productCanisterPriceTiyn,
        CASE WHEN c.sale_price_per_liter_tiyn > 0 THEN c.sale_price_per_liter_tiyn END AS manualPriceTiyn,
        ROW_NUMBER() OVER (PARTITION BY c.product_id ORDER BY CASE c.status WHEN 'open' THEN 0 ELSE 1 END, c.opened_at, c.id) AS rn
      FROM containers c JOIN products p ON p.id = c.product_id
      WHERE c.kind = 'canister' AND c.status IN ('open','sealed') AND c.remaining_ml > 0${filter}
    ) ranked WHERE rn = 1`)
    .all<{ productId: number; costPerLiterTiyn: number; catalogPriceTiyn: number; markupPercent: number | null; productCanisterPriceTiyn: number | null; manualPriceTiyn: number | null }>(...(productIds ?? []))
    // Колонки kind может не быть на базе, куда миграция ещё не доехала.
    .catch(() => []);
  if (rows.length === 0) return new Map();
  const markups = await storageMarkupsForPricing(db);
  return new Map(rows.map((row) => [Number(row.productId), containerSalePrice({
    kind: "canister",
    costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
    productMarkupPercent: row.markupPercent,
    productCanisterManualPricePerLiterTiyn: row.productCanisterPriceTiyn,
    containerManualPricePerLiterTiyn: row.manualPriceTiyn,
    catalogPricePerLiterTiyn: Number(row.catalogPriceTiyn ?? 0),
    buyer,
    workshopMarkupPercent,
    markups,
  }).pricePerLiterTiyn]));
}

export type CanisterPack = { nominalMl: number; count: number; pricePerLiterTiyn: number };

/**
 * Канистры масла по фасовкам — для списка на приёмке: «1 л — 7 500 ₸ ·
 * 4 л — 32 500 ₸» вместо одной цены литра (11.10.2026). Литровая и
 * четырёхлитровая канистра одного масла часто стоят по-разному за литр, и
 * одна цифра «за литр» путала менеджера. Цена фасовки — по той канистре
 * этого объёма, которую возьмут первой (тот же порядок, что у приёмки).
 *
 * Считаются только целые свободные канистры: их приёмка продаёт штуками
 * (canister-picks). Початая канистра штукой не продаётся — из неё льют
 * литрами, и в фасовки она не попадает.
 */
export async function canisterPacksByProduct(db: CrmDatabase): Promise<Map<number, CanisterPack[]>> {
  await ensureOilMarkupSchema(db);
  const rows = await db.prepare(`SELECT c.product_id AS productId, c.nominal_ml AS nominalMl, c.cost_per_liter_tiyn AS costPerLiterTiyn,
        p.price_per_liter_tiyn AS catalogPriceTiyn, p.markup_percent AS markupPercent,
        p.canister_sale_price_per_liter_tiyn AS productCanisterPriceTiyn,
        CASE WHEN c.sale_price_per_liter_tiyn > 0 THEN c.sale_price_per_liter_tiyn END AS manualPriceTiyn
      FROM containers c JOIN products p ON p.id = c.product_id
      WHERE c.kind = 'canister' AND c.status IN ('open','sealed') AND c.remaining_ml >= c.nominal_ml
        AND c.remaining_ml - ${containerReservationSql(db)} >= c.nominal_ml
      ORDER BY c.product_id, c.nominal_ml, CASE c.status WHEN 'open' THEN 0 ELSE 1 END, c.opened_at, c.id`)
    .all<{ productId: number; nominalMl: number; costPerLiterTiyn: number; catalogPriceTiyn: number; markupPercent: number | null; productCanisterPriceTiyn: number | null; manualPriceTiyn: number | null }>()
    // Колонки kind может не быть на базе, куда миграция ещё не доехала.
    .catch(() => []);
  if (rows.length === 0) return new Map();
  const markups = await storageMarkupsForPricing(db);
  const packs = new Map<number, CanisterPack[]>();
  for (const row of rows) {
    const productId = Number(row.productId);
    const nominalMl = Number(row.nominalMl);
    const list = packs.get(productId) ?? [];
    const same = list.find((pack) => pack.nominalMl === nominalMl);
    // Строки уже в порядке выдачи: первая канистра объёма задаёт цену фасовки.
    if (same) { same.count += 1; continue; }
    list.push({
      nominalMl, count: 1,
      pricePerLiterTiyn: containerSalePrice({
        kind: "canister",
        costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
        productMarkupPercent: row.markupPercent,
        productCanisterManualPricePerLiterTiyn: row.productCanisterPriceTiyn,
        containerManualPricePerLiterTiyn: row.manualPriceTiyn,
        catalogPricePerLiterTiyn: Number(row.catalogPriceTiyn ?? 0),
        buyer: "client",
        markups,
      }).pricePerLiterTiyn,
    });
    packs.set(productId, list);
  }
  return packs;
}

async function storageMarkupsForPricing(db: CrmDatabase): Promise<{ drum: number; canister: number; wholesale: number }> {
  const [drum, canister, wholesale] = await Promise.all([
    getSettingNumber(SETTING_KEYS.oilMarkupPercent, DEFAULT_MARKUP_PERCENT, db),
    getSettingNumber(SETTING_KEYS.oilCanisterMarkupPercent, DEFAULT_CANISTER_MARKUP_PERCENT, db),
    getSettingNumber(SETTING_KEYS.oilWholesaleMarkupPercent, DEFAULT_WHOLESALE_MARKUP_PERCENT, db),
  ]);
  return { drum, canister, wholesale };
}
