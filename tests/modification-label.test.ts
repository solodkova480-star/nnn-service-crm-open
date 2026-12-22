import assert from "node:assert/strict";
import test from "node:test";

import { humanModificationLabel, parseModificationLabel } from "../src/lib/modification-label.ts";

/**
 * Менеджер за стойкой не знает, что E18 и E170 — заводские индексы кузова.
 * Строка каталога должна читаться как описание машины, а не как шифр.
 */

test("строка каталога превращается в описание машины", () => {
  const parts = parseModificationLabel("Cars - Toyota (EU) - Corolla, E18 (2013-2018) - Corolla 1.6 VVT-i (90 kW) (2013-2018)");
  assert.equal(parts.title, "Corolla 1.6 VVT-i · 90 кВт");
  assert.equal(parts.years, "2013–2018");
  assert.equal(parts.market, "Европа");
  assert.equal(parts.bodyCode, "E18");
  assert.equal(parts.display, "Corolla 1.6 VVT-i · 90 кВт · 2013–2018 · Европа · кузов E18");
});

test("открытый конец выпуска читается как «с года»", () => {
  const parts = parseModificationLabel("Cars - Toyota (RUS) - Corolla, E18 (2013- ) - Corolla 1.6 VVT-i (RUS) (2016- )");
  assert.equal(parts.years, "с 2016");
  assert.equal(parts.market, "Россия и СНГ");
});

test("китайский рынок называется по-русски", () => {
  const parts = parseModificationLabel("Cars - Toyota (FAW) - Corolla, E170 (2013-2019) - Corolla 1.6, E170 (2015-2019)");
  assert.equal(parts.market, "Китай (FAW)");
  assert.equal(parts.bodyCode, "E170");
  assert.equal(parts.years, "2015–2019");
});

test("мощность в лошадиных силах приводится к киловаттам", () => {
  const parts = parseModificationLabel("Cars - Chevrolet (RUS) - Cobalt (2012- ) - Cobalt 1.5 (105 hp) (2012- )");
  assert.equal(parts.title, "Cobalt 1.5 · 77 кВт");
});

test("незнакомая строка не теряется", () => {
  // Каталог отдал что-то своё — показываем как есть, а не пустоту.
  assert.equal(humanModificationLabel("Grandeur 3.0"), "Grandeur 3.0");
});
