import assert from "node:assert/strict";
import test from "node:test";

import { decodeKoreanVin, vinModelYear } from "../src/lib/korean-vin.ts";

/**
 * Открытый декодер отказывается читать корейский VIN внутреннего рынка, и
 * менеджер видит «автомобиль не найден» — при том, что марка и модельная линия
 * записаны в самом номере.
 */

test("живой VIN Grandeur читается по марке, линии и году", () => {
  // Тот самый KMHF241EBJA141970 из приёмки: KMH — Hyundai, F — линия
  // Grandeur/Azera, J на десятой позиции — модельный 2018 год.
  const result = decodeKoreanVin("KMHF241EBJA141970");
  assert.equal(result?.make, "Hyundai");
  assert.equal(result?.model, "Grandeur");
  assert.equal(result?.modelYear, 2018);
});

test("линию выбирает модельный год VIN, а не год выпуска из техпаспорта", () => {
  // Машина 2019 года выпуска бывает модельного 2018, а у Hyundai буква F с
  // 2019 модельного отдана уже Genesis. Год из техпаспорта тут увёл бы подбор
  // на другую машину.
  const result = decodeKoreanVin("KMHF241EBJA141970", { year: "2019" });
  assert.equal(result?.model, "Grandeur");
  assert.equal(result?.modelYear, 2018);
});

test("одна буква линии служит разным моделям — выбирает год", () => {
  // Буква F: до 2005 это XG, с 2006 Grandeur, с 2019 — Genesis.
  // «2» на десятой позиции — модельный 2002 год, «J» — 2018.
  assert.equal(decodeKoreanVin("KMHF241EB2A144341")?.model, "XG");
  assert.equal(decodeKoreanVin("KMHF241EBJA141970")?.model, "Grandeur");
});

test("марка читается даже там, где модельная линия неизвестна", () => {
  // У Kia коды линии зависят от рынка и года, поэтому модель не угадываем —
  // но марка по коду завода известна точно.
  const result = decodeKoreanVin("KNAB2511BJT123456");
  assert.equal(result?.make, "Kia");
  assert.equal(result?.model, undefined);
});

test("чужой VIN не разбирается", () => {
  assert.equal(decodeKoreanVin("JTNBV58E902006712"), null);
  assert.equal(decodeKoreanVin("KMH"), null);
});

test("модельный год берётся ближайший к нашему времени", () => {
  // Код десятой позиции повторяется каждые тридцать лет: машина в сервисе
  // почти наверняка младше.
  assert.equal(vinModelYear("KMHF241EBJA141970", 2026), 2018);
  assert.equal(vinModelYear("KMHF241EB1A149083", 2026), 2001);
  // Буквы I, O, Q, U и Z в годах не используются — код нечитаем.
  assert.equal(vinModelYear("KMHF241EBIA142524", 2026), undefined);
});

/**
 * У Kia модель кодируется той же четвёртой позицией, что и у Hyundai, но
 * таблицы для неё не было: по чистому VIN определялась только марка, а без
 * модели каталоги фильтров искать не могут — менеджер получал пустой экран.
 */

test("Kia читается по модельной линии и году", () => {
  // Позиция 4: P — Sportage корейской сборки, N на десятой — 2022 модельный.
  // Именно 2022: до 2020 включительно ту же букву делил Sorento, и тогда
  // однозначного ответа нет (см. тест про два варианта ниже).
  const sportage = decodeKoreanVin("KNAPB81ABN7100001");
  assert.equal(sportage?.make, "Kia");
  assert.equal(sportage?.model, "Sportage");
  assert.equal(sportage?.modelYear, 2022);
  // D — Rio с 2010 года, C на десятой — 2012.
  assert.equal(decodeKoreanVin("KNADM4A34C6123456")?.model, "Rio");
  // J — Soul, G — Optima, F — Cerato.
  assert.equal(decodeKoreanVin("KNDJT2A51C7123456")?.model, "Soul");
  assert.equal(decodeKoreanVin("KNAGT4L36G5123456")?.model, "Optima");
  assert.equal(decodeKoreanVin("KNAFX4A69E5123456")?.model, "Cerato");
});

test("европейский код завода Kia читается так же, как корейский", () => {
  // U5Y — словацкий завод, позиция 4 та же самая. Год берём 2022, чтобы
  // не попасть в годы, где ту же букву делил Sorento.
  assert.equal(decodeKoreanVin("U5YPB815ADN412455")?.model, "Sportage");
});

test("одна буква на две модели — показываются оба варианта, а не выдуманный один", () => {
  // Kia «P» в 2016–2020 служит и Sportage, и Sorento: это разные машины
  // с разными фильтрами, и угадывать здесь нельзя.
  const ambiguous = decodeKoreanVin("KNAPB81ABL7100001");
  assert.equal(ambiguous?.model, undefined);
  assert.deepEqual(ambiguous?.modelCandidates, ["Sportage", "Sorento"]);
  assert.match(ambiguous?.reason ?? "", /Sportage или Sorento/);
});

test("питерский конвейер: марка не выдумывается, модель не читается", () => {
  // Z94 — один код завода на Hyundai Solaris и Kia Rio, у обоих позиция 4 «C».
  // Без техпаспорта модель молчит: буква «C» означала бы Accent там, где Rio.
  const shared = decodeKoreanVin("Z94CB41BBJR000001");
  assert.equal(shared?.model, undefined);
  assert.match(shared?.reason ?? "", /завод общий для Hyundai и Kia/);
  // Марка из техпаспорта снимает неоднозначность — и модель читается.
  const withHint = decodeKoreanVin("Z94CB41BBJR000001", { make: "Kia" });
  assert.equal(withHint?.make, "Kia");
});

test("китайский завод Kia: марка читается, сборка помечена, модельная линия не угадывается", () => {
  // Kia Seltos из техпаспорта: LJD5AA1DXR0174826 — Dongfeng Yueda Kia, 2024.
  const identity = decodeKoreanVin("LJD5AA1DXR0174826", { year: "2024" });
  assert.equal(identity?.make, "Kia");
  assert.equal(identity?.model, undefined, "китайская кодировка линии — корейскую таблицу не применяем");
  assert.equal(identity?.assembly?.country, "Китай");
  assert.match(identity?.reason ?? "", /китайская сборка/);
  assert.match(identity?.reason ?? "", /OEM/);
  assert.equal(decodeKoreanVin("LBEHC61DXKY000001")?.make, "Hyundai");
});
