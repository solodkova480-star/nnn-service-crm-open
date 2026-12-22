import assert from "node:assert/strict";
import test from "node:test";

import { compareOil, normalizeViscosity, rankCatalog } from "../src/lib/catalog-compare.ts";
import { formatLitres, parseLitres } from "../src/lib/ravenol-card.ts";

/**
 * Сравнение нашего каталога с требованием к машине — только подсказка:
 * поднимает подходящее наверх и подписывает, что совпало. Ничего не
 * запрещает — несовпавшие масла остаются в списке.
 */
const camry = { viscosities: ["0W-20", "5W-20", "5W-30"], approvals: ["API SP", "ILSAC GF-6A"], standards: ["API SP", "ILSAC GF-6A", "ACEA C5", "Toyota", "VW 508 00"] };

test("вязкость пишется по-разному — сравнивается одинаково", () => {
  assert.equal(normalizeViscosity("SAE 5W30"), "5W-30");
  assert.equal(normalizeViscosity("0w-20"), "0W-20");
  assert.equal(normalizeViscosity("ATF"), "ATF");
});

test("масло со штатной вязкостью и допусками — совпало всё, подпись перечисляет что", () => {
  const result = compareOil({ id: 1, name: "Kroon-Oil Emperol 0W-20", viscosity: "0W-20", approvals: "API SP; ILSAC GF-6A; ACEA C5" }, camry);
  assert.equal(result.viscosityMatch, true);
  assert.equal(result.viscosityPrimary, true);
  assert.deepEqual(result.missing, []);
  assert.ok(result.matched.includes("0W-20"));
  assert.ok(result.matched.includes("API SP"));
  assert.match(result.label, /^совпало: 0W-20/);
  assert.ok(result.matched.includes("ACEA C5"), "спецификация RAVENOL добавляет совпадение");
});

test("вязкость подходит, допуска нет — видно, чего не хватает; OEM-допуски чужих продуктов RAVENOL не требуются", () => {
  const result = compareOil({ id: 2, name: "Vega Lube 5W-30", viscosity: "5W-30", approvals: "API SN/CF" }, camry);
  assert.equal(result.viscosityMatch, true);
  assert.ok(result.missing.includes("ILSAC GF-6A"));
  assert.ok(!result.missing.some((item) => /VW|Toyota/.test(item)), "широкий список RAVENOL не попадает в «нет»");
  assert.match(result.label, /нет: /);
});

test("вязкость не та — подпись говорит об этом, масло всё равно можно выбрать (оно остаётся в списке)", () => {
  const catalog = [
    { id: 3, name: "Euro Gulf 10W-40", viscosity: "10W-40", approvals: "API SP" },
    { id: 1, name: "Kroon-Oil Emperol 0W-20", viscosity: "0W-20", approvals: "API SP; ILSAC GF-6A" },
    { id: 2, name: "Vega Lube 5W-30", viscosity: "5W-30", approvals: "API SN/CF" },
  ];
  const ranked = rankCatalog(catalog, camry);
  assert.deepEqual(ranked.map((row) => row.product.id), [1, 2, 3], "сначала полное совпадение, внизу — не та вязкость");
  assert.equal(ranked.length, 3, "ничего не отброшено");
  assert.match(ranked[2].comparison.label, /вязкость не та: 10W-40/);
});

test("литры из текста RAVENOL", () => {
  assert.equal(parseLitres("Capacity 4,4 liter (Service fill)"), 4.4);
  assert.equal(parseLitres("6,9-7,3 liter"), 6.9);
  assert.equal(parseLitres(""), null);
  assert.equal(formatLitres(4.4), "4,4 л");
});
