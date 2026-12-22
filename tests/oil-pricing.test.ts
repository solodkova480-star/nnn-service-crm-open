import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_MARKUP_PERCENT,
  MAX_MARKUP_PERCENT,
  normalizeMarkupPercent,
  oilAmountTiyn,
  oilSalePrice,
  parseOilPriceUpdate,
} from "../src/lib/oil-pricing.ts";

const base = { catalogPricePerLiterTiyn: 500_000, defaultMarkupPercent: DEFAULT_MARKUP_PERCENT };

test("наценка считается от закупки, а не от прайса поставщика", () => {
  // Бочка Euro Gulf обошлась в 1 905 ₸ за литр. С наценкой 30 % клиенту — 2 477 ₸.
  const price = oilSalePrice({ ...base, costPerLiterTiyn: 190_500, markupPercent: 30 });
  assert.equal(price.basis, "markup");
  assert.equal(price.pricePerLiterTiyn, 247_700);
  assert.equal(price.markupPercent, 30);
  assert.equal(price.marginPerLiterTiyn, 247_700 - 190_500);
});

test("масло без своей наценки идёт по общей", () => {
  const price = oilSalePrice({ ...base, costPerLiterTiyn: 200_000, defaultMarkupPercent: 50 });
  assert.equal(price.markupPercent, 50);
  assert.equal(price.pricePerLiterTiyn, 300_000);
});

test("цена, вбитая руками, сильнее любой наценки", () => {
  const price = oilSalePrice({
    ...base, costPerLiterTiyn: 200_000, markupPercent: 50, salePricePerLiterTiyn: 350_000,
  });
  assert.equal(price.basis, "manual");
  assert.equal(price.pricePerLiterTiyn, 350_000);
  assert.equal(price.markupPercent, null);
  assert.equal(price.marginPerLiterTiyn, 150_000);
});

test("без закупки остаётся прайс, а не выдуманная цена", () => {
  const price = oilSalePrice({ ...base, costPerLiterTiyn: 0, markupPercent: 40 });
  assert.equal(price.basis, "catalog");
  assert.equal(price.pricePerLiterTiyn, 500_000);
  assert.equal(price.markupPercent, null);
  // Закупка неизвестна — маржу показывать нечестно.
  assert.equal(price.marginPerLiterTiyn, null);
});

test("цена всегда в целых тенге", () => {
  // 2 934,17 ₸ за литр в кассе превращается в 2 934 ₸.
  const price = oilSalePrice({ ...base, costPerLiterTiyn: 225_705, markupPercent: 30 });
  assert.equal(price.pricePerLiterTiyn % 100, 0, "копейки в чек не попадают");
});

test("нулевая наценка — это цена по закупке, а не отсутствие наценки", () => {
  const price = oilSalePrice({ ...base, costPerLiterTiyn: 300_000, markupPercent: 0 });
  assert.equal(price.pricePerLiterTiyn, 300_000);
  assert.equal(price.markupPercent, 0);
  assert.equal(price.marginPerLiterTiyn, 0);
});

test("бессмысленная наценка отбрасывается", () => {
  assert.equal(normalizeMarkupPercent("30"), 30);
  assert.equal(normalizeMarkupPercent("32,5"), 32.5);
  assert.equal(normalizeMarkupPercent(-1), null);
  assert.equal(normalizeMarkupPercent(MAX_MARKUP_PERCENT + 1), null);
  assert.equal(normalizeMarkupPercent("сколько не жалко"), null);

  // Опечатка в поле не должна превратиться в цену: берётся общая наценка.
  const price = oilSalePrice({ ...base, costPerLiterTiyn: 200_000, markupPercent: 100_000 });
  assert.equal(price.markupPercent, DEFAULT_MARKUP_PERCENT);
});

test("стоимость заливки считается от объёма", () => {
  // 4,2 литра по 2 477 ₸.
  assert.equal(oilAmountTiyn(247_700, 4_200), Math.round(4.2 * 247_700));
  assert.equal(oilAmountTiyn(247_700, 0), 0);
  assert.equal(oilAmountTiyn(Number.NaN, 4_200), 0);
});

test("правка цены из кабинета: пустое поле и ноль означают разное", () => {
  const cleared = parseOilPriceUpdate({ productId: 7, markupPercent: "", salePriceKzt: "" });
  assert.ok(cleared.success);
  // Пустая наценка — «бери общую по сервису», а не «продавай по закупке».
  assert.equal(cleared.data.markupPercent, null);
  assert.equal(cleared.data.salePricePerLiterTiyn, null);

  const zero = parseOilPriceUpdate({ productId: 7, markupPercent: 0 });
  assert.ok(zero.success);
  assert.equal(zero.data.markupPercent, 0);
});

test("цена продажи приходит в тенге, а хранится в тиынах", () => {
  const parsed = parseOilPriceUpdate({ productId: 7, salePriceKzt: "4 500" });
  assert.ok(parsed.success);
  assert.equal(parsed.data.salePricePerLiterTiyn, 450_000);

  const comma = parseOilPriceUpdate({ productId: 7, salePriceKzt: "4500,4" });
  assert.ok(comma.success);
  assert.equal(comma.data.salePricePerLiterTiyn, 450_000, "копейки в цене за литр не нужны");
});

test("мусор в правке цены не доходит до базы", () => {
  assert.equal(parseOilPriceUpdate(null).success, false);
  assert.equal(parseOilPriceUpdate({ markupPercent: 30 }).success, false);
  assert.equal(parseOilPriceUpdate({ productId: 0, markupPercent: 30 }).success, false);
  assert.equal(parseOilPriceUpdate({ productId: 7, markupPercent: 900 }).success, false);
  assert.equal(parseOilPriceUpdate({ productId: 7, salePriceKzt: -5 }).success, false);
  assert.equal(parseOilPriceUpdate({ productId: 7, salePriceKzt: 5_000_000 }).success, false,
    "цена литра в миллионы тенге — опечатка");
});

test("наценка и ручная цена задаются вместе: цена сильнее", () => {
  const parsed = parseOilPriceUpdate({ productId: 7, markupPercent: 30, salePriceKzt: 5000 });
  assert.ok(parsed.success);
  const price = oilSalePrice({
    catalogPricePerLiterTiyn: 400_000, defaultMarkupPercent: 30,
    costPerLiterTiyn: 300_000,
    markupPercent: parsed.data.markupPercent,
    salePricePerLiterTiyn: parsed.data.salePricePerLiterTiyn,
  });
  assert.equal(price.basis, "manual");
  assert.equal(price.pricePerLiterTiyn, 500_000);
});
