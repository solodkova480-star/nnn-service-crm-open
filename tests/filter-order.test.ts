import assert from "node:assert/strict";
import test from "node:test";
import { orderFilters, preferredFilter, splitFilters } from "../src/lib/filter-order.ts";

/**
 * Порядок артикулов внутри категории.
 *
 * Владелец сервиса просит показывать первым SCT, а следом аналоги — JS
 * Asakashi и остальные. Правило простое ровно до первого столкновения с
 * точностью подбора: артикул, найденный по самой модификации, надёжнее
 * подобранного по модели, и ставить впереди него приблизительный только потому,
 * что он от предпочитаемого каталога, — значит продать клиенту не тот фильтр.
 *
 * Здесь проверяется, что оба правила уживаются: сначала точность, внутри
 * равных — SCT, дальше порядок ответов каталогов не меняется.
 */

const part = (partNumber: string, source: string, confidence: "exact" | "catalog") => ({
  partNumber, source, confidence, url: `https://example.test/${partNumber}`,
});

test("SCT идёт первым среди одинаково точных", () => {
  const ordered = orderFilters([
    part("C-1112", "JS Asakashi", "exact"),
    part("SH-4790", "SCT Germany Catalogue · 2.4 AT", "exact"),
    part("W-610/3", "MANN-FILTER", "exact"),
  ]);

  assert.deepEqual(ordered.map((item) => item.partNumber), ["SH-4790", "C-1112", "W-610/3"]);
  assert.equal(preferredFilter(ordered)?.partNumber, "SH-4790");
});

test("точность важнее каталога: приблизительный SCT не обгоняет точный аналог", () => {
  // Иначе менеджер назвал бы клиенту артикул, подобранный по модели, при
  // наличии артикула, найденного по самой модификации.
  const ordered = orderFilters([
    part("SH-4790", "SCT Germany Catalogue", "catalog"),
    part("C-1112", "JS Asakashi", "exact"),
  ]);

  assert.deepEqual(ordered.map((item) => item.partNumber), ["C-1112", "SH-4790"]);
});

test("порядок каталогов внутри равных не перетасовывается", () => {
  const ordered = orderFilters([
    part("A-1", "MANN-FILTER", "catalog"),
    part("A-2", "WIX", "catalog"),
    part("A-3", "LYNXauto", "catalog"),
  ]);

  assert.deepEqual(ordered.map((item) => item.partNumber), ["A-1", "A-2", "A-3"]);
});

test("выбранный артикул не показывается второй раз среди аналогов", () => {
  // Прежде главный искали поиском по списку, а в аналоги отдавали хвост с
  // первой позиции: стоило SCT оказаться не первым в ответе каталогов, и он
  // появлялся на экране дважды.
  const { primary, alternatives } = splitFilters([
    part("C-1112", "JS Asakashi", "exact"),
    part("SH-4790", "SCT Germany Catalogue", "exact"),
  ]);

  assert.equal(primary?.partNumber, "SH-4790");
  assert.deepEqual(alternatives.map((item) => item.partNumber), ["C-1112"]);
  assert.ok(!alternatives.some((item) => item.partNumber === primary?.partNumber));
});

test("пустая категория не роняет ни порядок, ни выбор", () => {
  assert.deepEqual(orderFilters([]), []);
  assert.deepEqual(orderFilters(undefined), []);
  assert.equal(preferredFilter(undefined), undefined);
  assert.deepEqual(splitFilters(null), { primary: undefined, alternatives: [] });
});

test("исходный список остаётся нетронутым", () => {
  // Списки приезжают из ответа маршрута и из сохранённого задания: сортировка
  // на месте подменила бы данные под другими читателями.
  const source = [
    part("C-1112", "JS Asakashi", "exact"),
    part("SH-4790", "SCT Germany Catalogue", "exact"),
  ];
  orderFilters(source);

  assert.deepEqual(source.map((item) => item.partNumber), ["C-1112", "SH-4790"]);
});
