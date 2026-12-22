import assert from "node:assert/strict";
import test from "node:test";
import { inferVehicleProfile } from "../src/lib/vehicle-profile.ts";

test("определяет российскую Jetta 1K 1.6 как бензиновую конфигурацию", () => {
  assert.deepEqual(inferVehicleProfile({
    vin: "XW8ZZZ1KZAG507251",
    make: "VOLKSWAGEN",
    model: "JETTA",
    year: "2010",
    engineDisplacementCc: "1600",
  }), {
    bodyCodes: ["1K", "1K2"],
    enginePowerKw: "75",
    fuelType: "gasoline",
    market: "rus",
    confidence: "high",
    reason: "VIN XW8, платформа 1K, 2010 год и двигатель 1,6 л",
  });
});

test("для неизвестной машины не выдумывает двигатель", () => {
  const result = inferVehicleProfile({ vin: "JHLRD1854VC039622", make: "HONDA", model: "CR-V", year: "1997" });
  assert.equal(result.enginePowerKw, undefined);
  assert.equal(result.fuelType, undefined);
  assert.equal(result.confidence, "low");
});

test("определяет японский FRAME Honda UA1 без выдуманного VIN", () => {
  assert.deepEqual(inferVehicleProfile({
    vin: "UA11003618",
    make: "HONDA",
    model: "INSPIRE",
    year: "1995",
    engineDisplacementCc: "2000",
    enginePowerKw: "110",
  }), {
    bodyCodes: ["UA1"],
    engineCodes: ["G20A"],
    enginePowerKw: "110",
    fuelType: "gasoline",
    market: "asia",
    confidence: "high",
    reason: "FRAME UA1, Honda Inspire/Saber 1994–1998 и двигатель 2,0 л",
  });
});

test("определяет американский Subaru Outback BR по WMI и VDS", () => {
  assert.deepEqual(inferVehicleProfile({
    vin: "4S4BRBLC0E3222994",
    make: "SUBARU",
    model: "Outback",
    year: "2014",
    engineDisplacementCc: "2498",
    fuelType: "gasoline",
  }), {
    bodyCodes: ["BR"],
    enginePowerKw: undefined,
    fuelType: "gasoline",
    market: "usa",
    confidence: "high",
    reason: "WMI 4S4 (рынок USA) и кузов BR из VDS Subaru Outback",
  });
});

test("не переносит VDS-код Subaru Outback на другую модель", () => {
  const result = inferVehicleProfile({
    vin: "4S4BRBLC0E3222994",
    make: "SUBARU",
    model: "Forester",
    year: "2014",
  });
  assert.deepEqual(result.bodyCodes, []);
  assert.equal(result.market, "usa");
  assert.equal(result.confidence, "medium");
});

test("Kia Seltos китайской сборки с мотором 1 497 см³ — это Smartstream G1.5 MPi (G4FL)", () => {
  // Техпаспорт: KIA SELTOS, VIN LJD… (Dongfeng Yueda Kia), 2024, 1497 см³, 84 кВт.
  // Каталоги TecDoc этого мотора не знают и подставляли 1.6 MPi (G4FG).
  const result = inferVehicleProfile({ vin: "LJD5AA1DXR0174826", make: "KIA", model: "SELTOS", year: "2024", engineDisplacementCc: "1497", enginePowerKw: "84" });
  assert.deepEqual(result.engineCodes, ["G4FL"]);
  assert.equal(result.confidence, "high");
  assert.match(result.reason, /китайская сборка/);
  // Hyundai Creta 1.5 MPi (Индия/Китай) — тот же мотор; 2.0 и дизель — нет.
  assert.deepEqual(inferVehicleProfile({ make: "HYUNDAI", model: "CRETA", year: "2021", engineDisplacementCc: "1497" }).engineCodes, ["G4FL"]);
  assert.equal(inferVehicleProfile({ make: "KIA", model: "SELTOS", year: "2022", engineDisplacementCc: "1999", enginePowerKw: "110" }).engineCodes, undefined);
  assert.equal(inferVehicleProfile({ make: "KIA", model: "SELTOS", year: "2022", engineDisplacementCc: "1497", enginePowerKw: "84", fuelType: "diesel" }).engineCodes, undefined);
  assert.equal(inferVehicleProfile({ make: "KIA", model: "SELTOS", year: "2018", engineDisplacementCc: "1497" }).engineCodes, undefined, "до 2019 такого мотора не было");
});
