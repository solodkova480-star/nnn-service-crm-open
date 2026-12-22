import assert from "node:assert/strict";
import { test } from "node:test";
import { isMotorcycleModel, simplifyVehicleModelName } from "../src/lib/model-name.ts";

test("кузовные и поколенческие суффиксы каталожных имён срезаются", () => {
  assert.equal(simplifyVehicleModelName("FOCUS IV Saloon"), "FOCUS");
  assert.equal(simplifyVehicleModelName("E-CLASS T-Model"), "E-CLASS");
  assert.equal(simplifyVehicleModelName("GRAND CARAVAN Mini Passenger Van"), "GRAND CARAVAN");
  assert.equal(simplifyVehicleModelName("DEFENDER Station Wagon"), "DEFENDER");
  assert.equal(simplifyVehicleModelName("XCEED Van"), "XCEED");
  assert.equal(simplifyVehicleModelName("JOLION SUV"), "JOLION");
  assert.equal(simplifyVehicleModelName("L 300 III Bus"), "L 300");
  assert.equal(simplifyVehicleModelName("323 II Saloon"), "323");
  assert.equal(simplifyVehicleModelName("TAYCAN Sport Turismo"), "TAYCAN");
});

test("скобки и слэш-альтернативы убираются", () => {
  assert.equal(simplifyVehicleModelName("RAM 1500 Pickup (BE, BR)"), "RAM 1500");
  assert.equal(simplifyVehicleModelName("Ruiying / Rein (SRV)"), "Ruiying");
  assert.equal(simplifyVehicleModelName("356 Cabriolet/Speedster"), "356");
});

test("имя без суффиксов не упрощается — пустая строка вместо повтора", () => {
  assert.equal(simplifyVehicleModelName("X5"), "");
  assert.equal(simplifyVehicleModelName("Song Plus"), "");
  assert.equal(simplifyVehicleModelName(""), "");
});

test("хвостовой платформенный код срезается, составное имя — нет", () => {
  assert.equal(simplifyVehicleModelName("ALLROAD C5"), "ALLROAD");
  assert.equal(simplifyVehicleModelName("A4 Allroad B8"), "A4 Allroad");
  assert.equal(simplifyVehicleModelName("Discovery Sport"), "");
  // Первое слово — имя модели, а не код: X5 не срезается.
  assert.equal(simplifyVehicleModelName("X5"), "");
  assert.equal(simplifyVehicleModelName("4 series Convertibe"), "4");
});

test("мото-линейки TecDoc распознаются только у своих марок", () => {
  assert.equal(isMotorcycleModel("SUZUKI", "GSX-R (124cc - 750cc)"), true);
  assert.equal(isMotorcycleModel("SUZUKI", "AN BURGMAN"), true);
  assert.equal(isMotorcycleModel("SUZUKI", "V-STROM"), true);
  assert.equal(isMotorcycleModel("SUZUKI", "SWIFT III (MZ, EZ)"), false);
  assert.equal(isMotorcycleModel("SUZUKI", "VITARA (LY)"), false);
  assert.equal(isMotorcycleModel("HONDA", "CBR ( - 600cc)"), true);
  assert.equal(isMotorcycleModel("HONDA", "GOLD WING"), true);
  assert.equal(isMotorcycleModel("HONDA", "CIVIC X Saloon"), false);
  assert.equal(isMotorcycleModel("HONDA", "CR-V III (RE_)"), false);
  assert.equal(isMotorcycleModel("BMW", "R 1200 GS"), true);
  assert.equal(isMotorcycleModel("BMW", "3 Touring (E91)"), false);
  assert.equal(isMotorcycleModel("TOYOTA", "GSX"), false);
});

test("римская цифра после Mark/Model — имя модели, не поколение", () => {
  assert.equal(simplifyVehicleModelName("MARK II Saloon"), "MARK II");
  assert.equal(simplifyVehicleModelName("Mark X"), "");
  assert.equal(simplifyVehicleModelName("COROLLA II Hatchback"), "COROLLA");
});

test("мото-линейки с голыми индексами и скутеры скрываются, настоящие авто с короткими именами остаются", () => {
  for (const moto of ["DL", "GS", "GZ", "B-KING", "BOULEVARD", "HEAT", "SWISH", "DR-Z", "SKYWAVE", "YES", "AN", "M"]) {
    assert.equal(isMotorcycleModel("SUZUKI", moto), true, `Suzuki ${moto} должен быть мото`);
  }
  for (const car of ["CARA", "TWIN", "X-90 (EL)", "CERVO", "CULTUS", "ALTO 800", "SWIFT III (MZ, EZ)", "JIMNY Closed Off-Road Vehicle (SN)"]) {
    assert.equal(isMotorcycleModel("SUZUKI", car), false, `Suzuki ${car} — авто`);
  }
  for (const moto of ["ST", "VF", "FES", "NSS", "CTX", "RVF"]) {
    assert.equal(isMotorcycleModel("HONDA", moto), true, `Honda ${moto} должен быть мото`);
  }
  for (const car of ["Z (PA)", "e (ZC7_)", "CR-Z (ZF)", "ZR-V", "PILOT", "STREAM (RN)"]) {
    assert.equal(isMotorcycleModel("HONDA", car), false, `Honda ${car} — авто`);
  }
  assert.equal(isMotorcycleModel("BMW", "K"), true);
  assert.equal(isMotorcycleModel("BMW", "R 45"), true);
  assert.equal(isMotorcycleModel("BMW", "XM (G09)"), false);
  assert.equal(isMotorcycleModel("PEUGEOT", "SATELIS"), true);
  assert.equal(isMotorcycleModel("PEUGEOT", "ION"), false);
  assert.equal(isMotorcycleModel("PEUGEOT", "206 CC (2D)"), false);
});

test("имя модели, совпадающее с кузовным словом или поколением, не стирается", () => {
  assert.equal(simplifyVehicleModelName("MK Saloon"), "MK");
  assert.equal(simplifyVehicleModelName("MK"), "");
  assert.equal(simplifyVehicleModelName("MPV I"), "MPV");
  assert.equal(simplifyVehicleModelName("COUPE I"), "COUPE");
  assert.equal(simplifyVehicleModelName("Coupé / Tiburon"), "Coupé");
  assert.equal(simplifyVehicleModelName("Golf Mk2 Cabrio"), "Golf");
});

test("паспортные суффиксы исполнения срезаются до каталожного имени", () => {
  assert.equal(simplifyVehicleModelName("LS 460L"), "LS 460");
  assert.equal(simplifyVehicleModelName("LS 460 L"), "LS 460");
  assert.equal(simplifyVehicleModelName("GLE 350 D 4MATIC"), "GLE 350");
  assert.equal(simplifyVehicleModelName("E 200 D"), "E 200");
  assert.equal(simplifyVehicleModelName("CT200h"), "");
  assert.equal(simplifyVehicleModelName("X5 xDrive"), "X5");
});

test("буквенное поколение Opel и кузовные слова режутся", () => {
  assert.equal(simplifyVehicleModelName("Combo D Tour"), "Combo");
  assert.equal(simplifyVehicleModelName("Insignia B Grand Sport"), "Insignia");
  assert.equal(simplifyVehicleModelName("Corsa E Van"), "Corsa");
  assert.equal(simplifyVehicleModelName("Astra J Sports Tourer"), "Astra");
  // Первое слово-буква — имя модели (Mercedes E 200), не поколение.
  assert.equal(simplifyVehicleModelName("E 200 D"), "E 200");
});
