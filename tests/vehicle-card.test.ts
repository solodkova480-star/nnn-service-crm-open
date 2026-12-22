import assert from "node:assert/strict";
import test from "node:test";

import { buildVehicleCard, displacementCcToLitres, type DecodedVehicle } from "../src/lib/vehicle-card.ts";

/**
 * Менеджер вбивал один VIN и получал «автомобиль не найден» на машине, которой
 * уже подобраны масло и фильтры: карточку строил только открытый декодер, а он
 * не читает номера корейского, японского и китайского внутреннего рынка.
 */

const decoded: DecodedVehicle = {
  make: "TOYOTA", model: "Camry", modelYear: "2007", engine: "2AZ-FE",
  displacementLiters: "2.4", fuelType: "Gasoline", bodyClass: "Sedan",
  transmission: "Automatic", driveType: "FWD", trim: "LE", series: "",
  engineDisplacementCc: "2362", enginePowerKw: "116", enginePowerHp: "158",
  engineCylinders: "4", turbo: "", errorText: "", decodeConfidence: "clean",
};

test("декодер молчит — карточка собирается из номера и каталога", () => {
  // Живой случай из приёмки: KMHF241EBJA141970. Марка и год читаются из самого
  // VIN, мотор с объёмом и мощностью приходит от каталога фильтров.
  const card = buildVehicleCard({
    decoded: null,
    make: "Hyundai",
    model: "Grandeur",
    year: "2018",
    fuelType: "gasoline",
    catalogFacts: { engineCode: "G4KE", engineVolumeCc: 2400, powerKw: 132, exact: true, source: "SCT Germany Catalogue" },
  });
  assert.equal(card?.make, "Hyundai");
  assert.equal(card?.model, "Grandeur");
  assert.equal(card?.modelYear, "2018");
  assert.equal(card?.engine, "G4KE");
  assert.equal(card?.engineDisplacementCc, "2400");
  assert.equal(card?.enginePowerKw, "132");
  assert.equal(card?.displacementLiters, "2.4");
});

test("собранная без декодера карточка помечена как требующая сверки", () => {
  // Это не показания декодера: механик обязан сверить их с техпаспортом,
  // и интерфейс показывает такую карточку иначе.
  const card = buildVehicleCard({
    decoded: null, make: "Kia", year: "2020",
    catalogFacts: null,
  });
  assert.equal(card?.decodeConfidence, "warning");
});

test("одна марка без модели, года и мотора карточку не поднимает", () => {
  // Пустая карточка хуже отсутствующей: создаёт впечатление, что машина
  // опознана, хотя известен только завод.
  assert.equal(buildVehicleCard({ decoded: null, make: "BMW", catalogFacts: null }), null);
  assert.equal(buildVehicleCard({ decoded: null, catalogFacts: null }), null);
});

test("показания декодера остаются главными", () => {
  // Декодер знает кузов и коробку, которых нет ни у номера, ни у каталога.
  const card = buildVehicleCard({ decoded, catalogFacts: { engineCode: "1AZ-FE", exact: false, source: "MANN" } });
  assert.equal(card?.bodyClass, "Sedan");
  assert.equal(card?.transmission, "Automatic");
  assert.equal(card?.engine, "2AZ-FE");
  assert.equal(card?.decodeConfidence, "clean");
});

test("данные техпаспорта уточняют декодер, а не стираются им", () => {
  // Объём и мощность из техпаспорта точнее американской базы: она знает
  // машину для рынка США, а к нам приезжает своя модификация.
  const card = buildVehicleCard({
    decoded, engineDisplacementCc: "2400", enginePowerKw: "123", trim: "GLS", catalogFacts: null,
  });
  assert.equal(card?.engineDisplacementCc, "2400");
  assert.equal(card?.enginePowerKw, "123");
  assert.equal(card?.trim, "GLS");
  assert.equal(card?.model, "Camry");
});

test("литраж округляется до десятых, мусор не показывается", () => {
  assert.equal(displacementCcToLitres(2359), "2.4");
  assert.equal(displacementCcToLitres("1598"), "1.6");
  assert.equal(displacementCcToLitres(0), "");
  assert.equal(displacementCcToLitres(undefined), "");
  assert.equal(displacementCcToLitres("нет"), "");
});
