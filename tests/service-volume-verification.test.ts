import assert from "node:assert/strict";
import test from "node:test";

import { parseServiceCapacity, verifyServiceVolume } from "../src/lib/service-volume-verification.ts";

test("parses an exact litre service capacity", () => {
  assert.deepEqual(parseServiceCapacity("4,5 л при сервисной замене"), {
    minimumMl: 4500,
    maximumMl: 4500,
    exactServiceFill: true,
    dryOrTotalFill: false,
  });
  assert.equal(verifyServiceVolume(4500, "4,5 л при сервисной замене").volumeVerified, true);
});

test("does not verify a different manager-entered volume", () => {
  const result = verifyServiceVolume(4000, "4,5 l");
  assert.equal(result.volumeVerified, false);
  assert.equal(result.serverCapacityMl, 4500);
  assert.match(result.warning ?? "", /4000.*4500/);
});

test("keeps a capacity range as a manual service decision", () => {
  const result = verifyServiceVolume(3000, "2,9-6,2 l");
  assert.equal(result.volumeVerified, false);
  assert.deepEqual(result.serverCapacityRangeMl, [2900, 6200]);
  assert.match(result.warning ?? "", /ручной сверки/);
});

test("does not treat a dry-fill capacity as a verified service fill", () => {
  const result = verifyServiceVolume(11900, "11,9 l (сухая заправка)");
  assert.equal(result.volumeVerified, false);
  assert.deepEqual(result.serverCapacityRangeMl, [11900, 11900]);
});

test("reads the with-filter capacity as the exact service fill", () => {
  // «4.2 л с фильтром (3.9 л без фильтра)» — не диапазон, а два ответа на два
  // вопроса. При замене фильтр меняют всегда, значит сервисный объём один.
  assert.deepEqual(parseServiceCapacity("4.2 л с фильтром (3.9 л без фильтра)"), {
    minimumMl: 4200,
    maximumMl: 4200,
    exactServiceFill: true,
    dryOrTotalFill: false,
  });
  const verified = verifyServiceVolume(4200, "4.2 л с фильтром (3.9 л без фильтра)");
  assert.equal(verified.volumeVerified, true);
  assert.equal(verified.serverCapacityMl, 4200);
  assert.equal(verified.capacityConflict, false);
});

test("flags a manager typo that misses the capacity by an order of magnitude", () => {
  const result = verifyServiceVolume(20000, "5,3 л с фильтром (4,9 л без фильтра)");
  assert.equal(result.serverCapacityMl, 5300);
  assert.equal(result.volumeVerified, false);
  assert.equal(result.capacityConflict, true);
});

test("keeps a small manual correction out of the conflict path", () => {
  // Мотор после ремонта, менеджер поправил на 200 мл — это рабочая правка,
  // а не промах разрядом: приёмку такой объём проходит без объяснений.
  const result = verifyServiceVolume(5500, "5,3 л с фильтром (4,9 л без фильтра)");
  assert.equal(result.volumeVerified, false);
  assert.equal(result.capacityConflict, false);
});

test("catches an order-of-magnitude typo even when the source gives a range", () => {
  // «4,4 л или 4,6 л» — две модификации, точной цифры нет. Объём выбирает
  // менеджер, но 20 л при таких границах это не выбор, а промах разрядом.
  const typo = verifyServiceVolume(20000, "4,4 л (сервисная заправка) или 4,6 л (сервисная заправка)");
  assert.deepEqual(typo.serverCapacityRangeMl, [4400, 4600]);
  assert.equal(typo.capacityConflict, true);

  const inRange = verifyServiceVolume(4600, "4,4 л (сервисная заправка) или 4,6 л (сервисная заправка)");
  assert.equal(inRange.capacityConflict, false);

  // Слили не всё, справочник дал объём для соседней модификации — рабочие
  // случаи, а не промах: снизу порог мягкий.
  const partialDrain = verifyServiceVolume(4000, "5,3 л или 5,9 л");
  assert.equal(partialDrain.capacityConflict, false);
  // А вот пропущенный разряд мимо половины не проходит.
  assert.equal(verifyServiceVolume(530, "5,3 л или 5,9 л").capacityConflict, true);

  // Частичная замена коробки: из «сухих» 9 л входит заметно меньше, и это
  // штатная процедура, а не ошибка — снизу такой объём не ограничен.
  const partial = verifyServiceVolume(4000, "9 l (dry fill)");
  assert.equal(partial.capacityConflict, false);
  // А вот больше полной ёмкости в агрегат не входит физически.
  assert.equal(verifyServiceVolume(30000, "9 l (dry fill)").capacityConflict, true);
});

test("расхождение объёма отдаётся стойке цифрами: сколько ввели и что говорит справочник", () => {
  // Audi Q7: менеджер ввёл 9,5 л, справочник — 8,2 л. Стойке нужен не только
  // текст ошибки, но и сама цифра — кнопкой «взять из справочника» она
  // подставляется в поле объёма, без набора руками.
  const conflict = verifyServiceVolume(9_500, "8.2 l");
  assert.equal(conflict.capacityConflict, true);
  assert.equal(conflict.serverCapacityMl, 8_200);
  assert.equal(conflict.serverCapacityRangeMl, null);
  // Справочник дал диапазон — подставлять нечего, но коридор известен.
  const range = verifyServiceVolume(9_500, "5.0 - 6.0 l");
  assert.equal(range.capacityConflict, true);
  assert.deepEqual(range.serverCapacityRangeMl, [5_000, 6_000]);
});
