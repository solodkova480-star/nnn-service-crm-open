import assert from "node:assert/strict";
import test from "node:test";
import { canisterSetTotals, cheapestCanisterSet } from "../src/lib/canister-pick-plan.ts";

/**
 * Подсказка набора канистр на приёмке: самый дешёвый набор, в который литраж
 * влезает; при равной цене — меньше лишних литров и канистр.
 * Запуск: node --test --experimental-strip-types tests/canister-pick-plan.test.ts
 */

const packs = [
  { nominalMl: 4000, count: 3, priceTiyn: 2_800_000 },
  { nominalMl: 1000, count: 4, priceTiyn: 850_000 },
];

test("4,4 л — четвёрка и литровка, а не две четвёрки", () => {
  assert.deepEqual(cheapestCanisterSet(packs, 4_400), { 4000: 1, 1000: 1 });
  assert.deepEqual(canisterSetTotals({ 4000: 1, 1000: 1 }, packs), { volumeMl: 5_000, priceTiyn: 3_650_000, canisters: 2 });
});

test("ровно 4 л — одна четвёрка; 0,9 л — одна литровка", () => {
  assert.deepEqual(cheapestCanisterSet(packs, 4_000), { 4000: 1 });
  assert.deepEqual(cheapestCanisterSet(packs, 900), { 1000: 1 });
});

test("литровки дешевле за литр — берутся они, пока хватает на полке", () => {
  const cheapLiters = [{ nominalMl: 4000, count: 2, priceTiyn: 4_000_000 }, { nominalMl: 1000, count: 3, priceTiyn: 700_000 }];
  assert.deepEqual(cheapestCanisterSet(cheapLiters, 2_800), { 1000: 3 }, "три литровки по 7 000 дешевле четвёрки за 40 000");
  assert.deepEqual(cheapestCanisterSet(cheapLiters, 3_500), { 4000: 1 }, "трёх литровок на 3,5 л не хватает — четвёрка");
  assert.deepEqual(cheapestCanisterSet(cheapLiters, 4_200), { 4000: 1, 1000: 1 });
});

test("на полке меньше, чем лить, — берётся всё; пустой литраж — пусто", () => {
  assert.deepEqual(cheapestCanisterSet([{ nominalMl: 1000, count: 2, priceTiyn: 850_000 }], 4_000), { 1000: 2 });
  assert.deepEqual(cheapestCanisterSet(packs, 0), {});
  assert.deepEqual(cheapestCanisterSet([], 4_000), {});
});

test("счётчик больше, чем на полке, не считается", () => {
  assert.deepEqual(canisterSetTotals({ 1000: 9 }, packs), { volumeMl: 4_000, priceTiyn: 3_400_000, canisters: 4 });
});
