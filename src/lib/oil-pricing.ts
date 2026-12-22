/**
 * Цена масла для клиента.
 *
 * Раньше клиенту считали по прайсу поставщика: он лежал в каталоге как
 * `price_per_liter_tiyn`, и сколько сервис на этом зарабатывает, зависело от
 * того, какой была скидка и в какой фасовке приехало масло. На бочке выходило
 * 40 %, на литровке — 13 %, и увидеть это можно было только вручную.
 *
 * Теперь цену задаёт владелец: наценкой в процентах от закупки или прямой
 * ценой за литр. Наценка считается от того, во что литр обошёлся на самом
 * деле, поэтому подорожавшая партия сама поднимает цену, а не режет маржу
 * молча.
 *
 * Закупка известна не всегда: масло могло попасть в каталог до того, как
 * завели бочку. Тогда наценке не от чего считаться, и остаётся прайсовая цена
 * — с честной пометкой, что она прайсовая, а не посчитанная.
 */

export type OilPriceBasis = "manual" | "markup" | "catalog";

export type OilPriceInput = {
  /** Во что обошёлся литр: из открытой бочки или из последней поставки. */
  costPerLiterTiyn?: number | null;
  /** Наценка этого масла, проценты. Пусто — берётся общая по сервису. */
  markupPercent?: number | null;
  /** Цена, вбитая владельцем руками. Сильнее любой наценки. */
  salePricePerLiterTiyn?: number | null;
  /** Прайс поставщика из каталога — запасной вариант. */
  catalogPricePerLiterTiyn: number;
  /** Общая наценка по сервису для масел без своей. */
  defaultMarkupPercent: number;
};

export type OilPrice = {
  pricePerLiterTiyn: number;
  basis: OilPriceBasis;
  /** Применённая наценка. null, когда цена не от неё. */
  markupPercent: number | null;
  costPerLiterTiyn: number;
  /** Сколько остаётся с литра. null, если закупка неизвестна. */
  marginPerLiterTiyn: number | null;
};

/** Наценка в разумных пределах: до 500 % — дальше это опечатка, а не цена. */
export const MAX_MARKUP_PERCENT = 500;
export const DEFAULT_MARKUP_PERCENT = 30;

export function normalizeMarkupPercent(value: unknown): number | null {
  const percent = typeof value === "string" ? Number(value.replace(",", ".")) : Number(value);
  if (!Number.isFinite(percent)) return null;
  if (percent < 0 || percent > MAX_MARKUP_PERCENT) return null;
  return Math.round(percent * 10) / 10;
}

/** Цена в кассе — целые тенге: копейки в чеке сервиса замены масла никому не нужны. */
function toWholeTenge(tiyn: number): number {
  return Math.round(tiyn / 100) * 100;
}

export function oilSalePrice(input: OilPriceInput): OilPrice {
  const cost = Math.max(0, Math.round(Number(input.costPerLiterTiyn ?? 0)));
  const manual = Math.max(0, Math.round(Number(input.salePricePerLiterTiyn ?? 0)));
  const withMargin = (price: number, basis: OilPriceBasis, markupPercent: number | null): OilPrice => ({
    pricePerLiterTiyn: price,
    basis,
    markupPercent,
    costPerLiterTiyn: cost,
    marginPerLiterTiyn: cost > 0 ? price - cost : null,
  });

  if (manual > 0) return withMargin(toWholeTenge(manual), "manual", null);

  const markup = input.markupPercent ?? input.defaultMarkupPercent;
  const percent = normalizeMarkupPercent(markup) ?? DEFAULT_MARKUP_PERCENT;
  if (cost > 0) {
    // Целые тенге, но не ниже закупки: при 0 % (опт для СТО) закупка 3 308,40 ₸
    // округлялась в 3 308 ₸, и продажа падала «цена ниже закупки».
    const rounded = toWholeTenge(Math.round(cost * (1 + percent / 100)));
    return withMargin(rounded < cost ? Math.ceil(cost / 100) * 100 : rounded, "markup", percent);
  }

  // Закупки нет — наценке не от чего считаться. Прайс честнее выдуманной цены.
  return withMargin(toWholeTenge(Math.max(0, Math.round(input.catalogPricePerLiterTiyn))), "catalog", null);
}

export type OilPriceUpdate = {
  /** Масло больше не закупают: вне прогноза и алертов. undefined — не менять. */
  archived?: boolean;
  productId: number;
  /** null — снять свою наценку и вернуться к общей. */
  markupPercent: number | null;
  /** null — снять ручную цену, дальше считает наценка. */
  salePricePerLiterTiyn: number | null;
  /** Ручная цена литра из канистры; null — наценка на канистры. */
  canisterSalePricePerLiterTiyn: number | null;
};

export type OilPriceUpdateResult =
  | { success: true; data: OilPriceUpdate }
  | { success: false; error: string };

/**
 * Разбор правки цены из кабинета.
 *
 * Пустое поле и ноль здесь означают разное, и путать их нельзя: пустая
 * наценка — «бери общую по сервису», ноль — «продавать по закупке». Поэтому
 * пустая строка и null превращаются в null, а не в 0.
 */
export function parseOilPriceUpdate(payload: unknown): OilPriceUpdateResult {
  if (!payload || typeof payload !== "object") return { success: false, error: "Не удалось прочитать данные цены" };
  const input = payload as Record<string, unknown>;

  const productId = Number(input.productId);
  if (!Number.isInteger(productId) || productId <= 0) return { success: false, error: "Выберите масло из каталога" };

  const empty = (value: unknown) => value === null || value === undefined || value === "";

  let markupPercent: number | null = null;
  if (!empty(input.markupPercent)) {
    markupPercent = normalizeMarkupPercent(input.markupPercent);
    if (markupPercent === null) {
      return { success: false, error: `Наценка должна быть числом от 0 до ${MAX_MARKUP_PERCENT} процентов` };
    }
  }

  const parsePrice = (value: unknown, label: string): { ok: true; tiyn: number | null } | { ok: false; error: string } => {
    if (empty(value)) return { ok: true, tiyn: null };
    const raw = typeof value === "string" ? Number(value.replace(/\s/g, "").replace(",", ".")) : Number(value);
    if (!Number.isFinite(raw) || raw < 0) return { ok: false, error: `${label} должна быть числом не меньше нуля` };
    if (raw > 1_000_000) return { ok: false, error: `${label} за литр выглядит опечаткой — проверьте цифру` };
    return { ok: true, tiyn: Math.round(raw) * 100 };
  };
  const drum = parsePrice(input.salePriceKzt, "Цена продажи");
  if (!drum.ok) return { success: false, error: drum.error };
  const canister = parsePrice(input.canisterSalePriceKzt, "Цена из канистры");
  if (!canister.ok) return { success: false, error: canister.error };

  const archived = typeof input.archived === "boolean" ? input.archived : undefined;
  return { success: true, data: { productId, markupPercent, salePricePerLiterTiyn: drum.tiyn, canisterSalePricePerLiterTiyn: canister.tiyn, archived } };
}

/** Во сколько обойдётся залив объёма по этой цене. */
export function oilAmountTiyn(pricePerLiterTiyn: number, volumeMl: number): number {
  if (!Number.isFinite(pricePerLiterTiyn) || !Number.isFinite(volumeMl)) return 0;
  return Math.round((Math.max(0, volumeMl) / 1000) * Math.max(0, pricePerLiterTiyn));
}

export type ContainerKind = "drum" | "canister";
export type BuyerKind = "walk_in" | "client" | "workshop";

export type ContainerPriceInput = {
  kind: ContainerKind;
  /** Во что обошёлся литр именно в этой таре: канистра дороже бочки. */
  costPerLiterTiyn: number;
  /** Своя наценка масла, если владелец её задал. */
  productMarkupPercent?: number | null;
  /** Ручная цена масла — цена на посту, к канистре не относится. */
  productManualPricePerLiterTiyn?: number | null;
  /** Ручная цена литра из канистры этого масла — вместо наценки на канистры. */
  productCanisterManualPricePerLiterTiyn?: number | null;
  /**
   * Цена клиенту, названная при приходе именно для этой тары (ценник на
   * канистре, договорная цена партии). Сильнее наценки и цены каталога, но
   * опт для СТО считается своей наценкой от закупки, как и раньше.
   */
  containerManualPricePerLiterTiyn?: number | null;
  catalogPricePerLiterTiyn: number;
  /** Кто покупает. Опт считается своей наценкой. */
  buyer: BuyerKind;
  /** Наценка конкретного СТО, если договорена. */
  workshopMarkupPercent?: number | null;
  markups: { drum: number; canister: number; wholesale: number };
};

export const DEFAULT_CANISTER_MARKUP_PERCENT = 40;
/**
 * Опт для СТО-партнёров — по закупке, без маржи: договорённость владельца
 * 18.09.2026 («они берут по закупочной цене, как и мы»). Владелец может задать
 * другой процент в «Ценах» или отдельному СТО в его карточке.
 */
export const DEFAULT_WHOLESALE_MARKUP_PERCENT = 0;

/**
 * Цена литра из конкретной тары для конкретного покупателя.
 *
 * Бочка на посту и канистра с собой — разные товары: у канистры и закупка за
 * литр дороже, и наценка своя. Опт для СТО-партнёра считается от закупки той
 * же тары своей наценкой — общей (по умолчанию 0 %: по закупке) или
 * договорённой с этим СТО.
 * Ручная цена масла относится к посту, то есть к бочке: для канистры она бы
 * занизила цену вдвое.
 */
export function containerSalePrice(input: ContainerPriceInput): OilPrice {
  if (input.buyer === "workshop") {
    const percent = normalizeMarkupPercent(input.workshopMarkupPercent ?? input.markups.wholesale)
      ?? DEFAULT_WHOLESALE_MARKUP_PERCENT;
    return oilSalePrice({
      costPerLiterTiyn: input.costPerLiterTiyn,
      markupPercent: percent,
      salePricePerLiterTiyn: null,
      catalogPricePerLiterTiyn: input.catalogPricePerLiterTiyn,
      defaultMarkupPercent: percent,
    });
  }
  const containerManual = Math.max(0, Math.round(Number(input.containerManualPricePerLiterTiyn ?? 0)));
  if (containerManual > 0) {
    // Без округления до целых тенге за литр: ценник канистры «14 990 ₸ за 4 л»
    // даёт 3 747,50 ₸/л, и округление вернуло бы клиенту 14 992.
    const cost = Math.max(0, Math.round(Number(input.costPerLiterTiyn ?? 0)));
    return { pricePerLiterTiyn: containerManual, basis: "manual", markupPercent: null, costPerLiterTiyn: cost, marginPerLiterTiyn: cost > 0 ? containerManual - cost : null };
  }
  if (input.kind === "canister") {
    return oilSalePrice({
      costPerLiterTiyn: input.costPerLiterTiyn,
      markupPercent: input.productMarkupPercent ?? input.markups.canister,
      salePricePerLiterTiyn: input.productCanisterManualPricePerLiterTiyn ?? null,
      catalogPricePerLiterTiyn: input.catalogPricePerLiterTiyn,
      defaultMarkupPercent: input.markups.canister,
    });
  }
  return oilSalePrice({
    costPerLiterTiyn: input.costPerLiterTiyn,
    markupPercent: input.productMarkupPercent,
    salePricePerLiterTiyn: input.productManualPricePerLiterTiyn,
    catalogPricePerLiterTiyn: input.catalogPricePerLiterTiyn,
    defaultMarkupPercent: input.markups.drum,
  });
}

/** Тип тары по объёму, когда его не указали: от двадцати литров — бочка. */
export function containerKindByVolume(nominalMl: number): ContainerKind {
  return nominalMl >= 20_000 ? "drum" : "canister";
}
