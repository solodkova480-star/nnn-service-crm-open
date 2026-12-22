import assert from "node:assert/strict";
import test from "node:test";

import {
  podborFilledCc, podborFormPatch, podborLookupYear, podborMake, podborModel, podborOwnsDisplacement, podborPickFields, podborPickLabel,
  podborVehicleKey, podborYearsPlaceholder, podborYearsRange, samePodborVehicle, yearFitsPodborYears,
} from "../src/lib/intake-podbor-pick.ts";

/**
 * Выбор машины в подборщике RAVENOL — главный способ завести новую машину на
 * стойке. Из ответа берутся марка (в нашем написании), модель без поколения,
 * объём из названия типа и код мотора; год — никогда: у модификации диапазон.
 */
const camry = {
  brand: "Toyota",
  model: "Camry, XV50 / XV55",
  type: "Camry 2.5 16V 2WD (2AR-FE/5AR-FE) (ASV50/ASV50L/ASV50R)",
  years: "2011 - 2018",
  engineCodes: ["2AR-FE", "5AR-FE"],
  bodyCodes: ["ASV50", "ASV50L", "ASV50R"],
};

test("Camry 2.5 из подборщика: марка, модель, 2500 см³, мотор 2AR-FE, годы — только подсказкой", () => {
  const fields = podborPickFields(camry);
  assert.deepEqual(fields, {
    make: "Toyota",
    model: "Camry",
    engineDisplacementCc: "2500",
    engineCode: "2AR-FE",
    bodyCodes: ["ASV50", "ASV50L", "ASV50R"],
    fuelType: undefined,
    years: "2011 - 2018",
  });
});

test("марка — в нашем написании: «ВАЗ» → Lada, «GWM Tank» → Tank; незнакомая остаётся как у RAVENOL", () => {
  assert.equal(podborMake("ВАЗ"), "Lada");
  assert.equal(podborMake("GWM Tank"), "Tank");
  assert.equal(podborMake("LIXIANG"), "Lixiang");
  assert.equal(podborMake(" TOYOTA "), "Toyota");
  assert.equal(podborMake("Ford Changan"), "Ford Changan");
});

test("модель без поколения и годов; из двух через «/» — та, что названа в типе", () => {
  assert.equal(podborModel("Camry, XV50 / XV55"), "Camry");
  assert.equal(podborModel("X5, E53"), "X5");
  assert.equal(podborModel("1-Series, F70"), "1-Series");
  assert.equal(podborModel("Land Cruiser 200, J200"), "Land Cruiser 200");
  assert.equal(podborModel("Solaris (2017 - )"), "Solaris");
  assert.equal(podborModel("Solaris 2011 - 2017"), "Solaris");
  // «2008» у Peugeot — имя модели, а не год.
  assert.equal(podborModel("2008, P24"), "2008");
  assert.equal(podborModel("X70 Pro / X70 Plus, P5X", "X70 Plus 1.5T"), "X70 Plus");
  assert.equal(podborModel("X70 Pro / X70 Plus, P5X", "X70 Pro 1.5T"), "X70 Pro");
  assert.equal(podborModel("X70 Pro / X70 Plus, P5X"), "X70 Pro");
  assert.equal(podborModel(""), "");
});

test("объём из названия типа, дизель по названию; нет объёма — пусто, а не выдуманное число", () => {
  assert.equal(podborPickFields({ ...camry, type: "X70 Plus 1.5T", engineCodes: ["SQRE4T15C"] }).engineDisplacementCc, "1500");
  const diesel = podborPickFields({ ...camry, brand: "Hyundai", model: "Santa Fe, TM", type: "Santa Fe 2.2 CRDi 4WD (D4HB)", engineCodes: ["D4HB"] });
  assert.equal(diesel.engineDisplacementCc, "2200");
  assert.equal(diesel.fuelType, "diesel");
  const electric = podborPickFields({ ...camry, brand: "Tesla", model: "Model 3", type: "Model 3 Long Range", engineCodes: [], bodyCodes: undefined });
  assert.equal(electric.engineDisplacementCc, "");
  assert.equal(electric.engineCode, "");
  assert.deepEqual(electric.bodyCodes, []);
});

test("форма новой машины: марка и модель ставятся, год не трогается, объём — только в пустое поле", () => {
  const fields = podborPickFields(camry);
  assert.deepEqual(podborFormPatch({ make: "тойота", model: "камри", year: "", engineDisplacementCc: "" }, fields), {
    make: "Toyota", model: "Camry", year: "", engineDisplacementCc: "2500",
  });
  // Объём из техпаспорта (2494) подборщик не перебивает, год менеджера — тоже.
  assert.deepEqual(podborFormPatch({ make: "", model: "", year: "2014", engineDisplacementCc: "2494" }, fields), {
    make: "Toyota", model: "Camry", year: "2014", engineDisplacementCc: "2494",
  });
});

test("выбор → повторный выбор другой модификации: свой объём подборщик заменяет, чужой — нет", () => {
  const camryFields = podborPickFields(camry);
  const corollaFields = podborPickFields({
    brand: "Toyota", model: "Corolla, E150", type: "Corolla 1.6 VVT-i (1ZR-FE) (ZRE151)", years: "2006 - 2013", engineCodes: ["1ZR-FE"],
  });
  const empty = { make: "", model: "", year: "", engineDisplacementCc: "" };
  const first = podborFormPatch(empty, camryFields);
  assert.equal(first.engineDisplacementCc, "2500");
  const filledCc = podborFilledCc(empty, camryFields);
  assert.equal(filledCc, "2500", "2500 вписал сам подборщик");
  assert.equal(podborOwnsDisplacement("2500", filledCc), true);

  // Ошибся моделью — выбрал Corolla 1.6: 2500 от Camry не остаётся рядом с 1ZR-FE.
  const second = podborFormPatch(first, corollaFields, filledCc);
  assert.deepEqual(second, { make: "Toyota", model: "Corolla", year: "", engineDisplacementCc: "1600" });
  assert.equal(podborFilledCc(first, corollaFields, filledCc), "1600");
  // Другая модификация с тем же объёмом — цифра по-прежнему «своя» подборщика.
  assert.equal(podborFilledCc(first, camryFields, filledCc), "2500");

  // Модификация без объёма в названии (электромобиль) — своя цифра снимается, а не остаётся от прошлой.
  const electric = podborPickFields({ brand: "Tesla", model: "Model 3", type: "Model 3 Long Range", years: "2017 -", engineCodes: [] });
  assert.equal(podborFormPatch(first, electric, filledCc).engineDisplacementCc, "");

  // Объём потом поправили рукой (2494 по техпаспорту) — повторный выбор его не трогает.
  const typed = { ...first, engineDisplacementCc: "2494" };
  assert.equal(podborOwnsDisplacement("2494", filledCc), false);
  assert.equal(podborFormPatch(typed, corollaFields, filledCc).engineDisplacementCc, "2494");
  assert.equal(podborFilledCc(typed, corollaFields, filledCc), "", "поле заполнил не подборщик");
  // Без памяти о прошлом выборе — как раньше: только пустое поле.
  assert.equal(podborFormPatch(first, corollaFields).engineDisplacementCc, "2500");
  assert.equal(podborOwnsDisplacement("", ""), false);
});

test("та же ли машина, что в подборщике: марка строго, модель — без поколения и с запасом на хвост", () => {
  const picked = podborVehicleKey("Toyota", "Camry, XV50 / XV55");
  assert.equal(picked, "toyota|camry");
  assert.equal(podborVehicleKey("ТОЙОТА", "CAMRY"), podborVehicleKey("Toyota", "Camry"));
  assert.equal(samePodborVehicle(picked, "TOYOTA", "CAMRY"), true);
  assert.equal(samePodborVehicle(picked, "Toyota", "Camry Hybrid"), true, "хвост у декодера VIN — та же машина");
  assert.equal(samePodborVehicle(picked, "Toyota", "Corolla"), false);
  assert.equal(samePodborVehicle(picked, "Lexus", "Camry"), false);
  assert.equal(samePodborVehicle(picked, "Toyota", ""), null, "модели нет — сравнивать не с чем");
  assert.equal(samePodborVehicle(null, "Toyota", "Camry"), null);
  assert.equal(podborVehicleKey("ВАЗ", "2107"), podborVehicleKey("Lada", "2107"));
});

test("годы выпуска модификации: диапазон, «по н.в.», попадание года", () => {
  assert.deepEqual(podborYearsRange("2011 - 2018"), { from: 2011, to: 2018 });
  assert.deepEqual(podborYearsRange("2020 - по н.в."), { from: 2020, to: null });
  assert.deepEqual(podborYearsRange("2004 - "), { from: 2004, to: null });
  assert.equal(podborYearsRange(""), null);
  assert.equal(yearFitsPodborYears("2014", "2011 - 2018"), true);
  assert.equal(yearFitsPodborYears(2019, "2011 - 2018"), false);
  assert.equal(yearFitsPodborYears("2026", "2020 - по н.в."), true);
  assert.equal(yearFitsPodborYears("", "2011 - 2018"), null);
  assert.equal(yearFitsPodborYears("2014", ""), null);
  assert.equal(podborYearsPlaceholder("2011 - 2018"), "2011–2018");
  assert.equal(podborYearsPlaceholder("2020 - по н.в."), "с 2020");
  assert.equal(podborYearsPlaceholder(""), "");
});

test("год для запроса подбора: вписанный менеджером, иначе начало выпуска модификации", () => {
  assert.equal(podborLookupYear("2014", "2011 - 2018"), "2014");
  assert.equal(podborLookupYear("", "2011 - 2018"), "2011");
  assert.equal(podborLookupYear("20", "2020 - по н.в."), "2020");
  assert.equal(podborLookupYear("", ""), "");
});

test("подпись выбора для заметки стойки", () => {
  assert.equal(podborPickLabel(camry), "Toyota Camry, XV50 / XV55 · Camry 2.5 16V 2WD (2AR-FE/5AR-FE) (ASV50/ASV50L/ASV50R)");
  assert.equal(podborPickLabel({ brand: "Toyota", model: "", type: "" }), "Toyota");
});
