import assert from "node:assert/strict";
import test from "node:test";

import { partMatchesQuery, partOfKind } from "../src/lib/part-search.ts";

/**
 * Поиск фильтра на складе (05.11.2026): «spa1284» находит «SPA-1284», русские
 * «АС» в аналоге равны латинским, каждое слово запроса сужает выбор.
 *
 * Запуск: node --test --experimental-strip-types tests/part-search.test.ts
 */

const cabin = { sku: "SPA-1284-H", name: "Фильтр салонный (CHANGAN X5/X7)", category: "Фильтр салонный" };
const transmission = { sku: "TF21001K", name: "Фильтр АКПП (SG 1084)", category: "Фильтр коробки" };
const gasket = { sku: "TG21001K", name: "Прокладка фильтра АКПП (к TF21001K)", category: "Запчасть" };

test("поиск детали: артикул без пробелов и дефисов, аналог, машина, несколько слов", () => {
  assert.equal(partMatchesQuery(cabin, "spa1284"), true);
  assert.equal(partMatchesQuery(cabin, "SPA 1284 H"), true);
  assert.equal(partMatchesQuery(cabin, "changan"), true);
  assert.equal(partMatchesQuery(cabin, "салон changan"), true, "оба слова есть");
  assert.equal(partMatchesQuery(cabin, "воздуш changan"), false, "каждое слово сужает");
  assert.equal(partMatchesQuery(transmission, "sg1084"), true, "аналог в скобках");
  assert.equal(partMatchesQuery({ sku: "SPA CH CS55", name: "Фильтр салонный (AC0340)" }, "ас0340"), true, "русские «ас» как латинские");
  assert.equal(partMatchesQuery(cabin, "   "), true, "пустой запрос — всё");
});

test("вид фильтра: салонный к салонному, прокладка АКПП — к фильтру коробки", () => {
  assert.equal(partOfKind(cabin, "cabin"), true);
  assert.equal(partOfKind(cabin, "air"), false);
  assert.equal(partOfKind(transmission, "transmission"), true);
  assert.equal(partOfKind(gasket, "transmission"), true);
  assert.equal(partOfKind(transmission, "oil"), false);
});
