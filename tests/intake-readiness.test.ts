import assert from "node:assert/strict";
import test from "node:test";

import {
  colorForServer, dailyKmForServer, displacementForServer, intakeBlockers, mileageForServer, powerForServer, vehicleKeyProblem,
  type IntakeReadinessInput,
} from "../src/lib/intake-readiness.ts";

/**
 * «Не хватает» на стойке — только то, без чего сервер приёмки откажет.
 * Подбор, RAVENOL, вариант коробки, «правильное» масло и литраж от 100 мл
 * больше не держат кнопку.
 */
const ready: IntakeReadinessInput = {
  scope: "engine",
  name: "Айдос С.", phone: "+7 701 234 56 78",
  make: "Toyota", model: "Camry", vin: "", plate: "777 АВС 02", year: "",
  mileageKm: "", dailyKm: "", documentBlocked: false,
  engine: { productId: 5, volumeMl: 4400 },
  transmission: { productId: 0, volumeMl: 0 },
  currentYear: 2026,
};

test("марка, модель и госномер без года и без подбора — заказ готов", () => {
  assert.deepEqual(intakeBlockers(ready), []);
});

test("масло и литраж входят в список «не хватает», любой литраж больше нуля проходит", () => {
  assert.deepEqual(intakeBlockers({ ...ready, engine: { productId: 0, volumeMl: 0 } }), ["масло в двигатель — выберите любое из каталога", "литраж двигателя"]);
  assert.deepEqual(intakeBlockers({ ...ready, engine: { productId: 5, volumeMl: 50 } }), [], "долив 50 мл — законный заказ");
  assert.deepEqual(intakeBlockers({ ...ready, engine: { productId: 5, volumeMl: 30_000 } }), [], "30 л — тоже");
  assert.match(intakeBlockers({ ...ready, engine: { productId: 5, volumeMl: 250_000 } })[0], /не больше 200 л/);
});

test("коробка без выбранного варианта: хватает масла и литража", () => {
  const transmission = { ...ready, scope: "transmission" as const, transmission: { productId: 9, volumeMl: 3800 } };
  assert.deepEqual(intakeBlockers(transmission), []);
  assert.deepEqual(intakeBlockers({ ...transmission, transmission: { productId: 9, volumeMl: 0 } }), ["литраж коробки"]);
});

test("только фильтры — масло не нужно", () => {
  assert.deepEqual(intakeBlockers({ ...ready, scope: "filters", engine: { productId: 0, volumeMl: 0 } }), []);
});

test("ключ машины как у сервера: VIN от 6 знаков или госномер", () => {
  assert.equal(vehicleKeyProblem("", ""), "VIN или госномер");
  assert.equal(vehicleKeyProblem("JTNBK46K", ""), "");
  assert.equal(vehicleKeyProblem("JTN BK4 6K", ""), "", "пробелы в VIN — не отказ");
  assert.match(vehicleKeyProblem("JT1", ""), /VIN/);
  assert.equal(vehicleKeyProblem("", "777 АВС 02"), "", "кириллические двойники в номере — та же латиница");
  assert.match(vehicleKeyProblem("", "A1"), /госномер/);
});

test("цвет, км в день и пробег для новой машины не держат заказ", () => {
  assert.deepEqual(intakeBlockers({ ...ready, mileageKm: "", dailyKm: "" }), []);
  assert.equal(colorForServer(""), "не указан");
  assert.equal(colorForServer(" белый "), "белый");
  // Пусто — «не указано» (null), а не 40: названные 40 должны отличаться от пустого поля.
  assert.equal(dailyKmForServer(""), null);
  assert.equal(dailyKmForServer("abc"), null);
  assert.equal(dailyKmForServer("40"), 40);
  assert.equal(dailyKmForServer("55"), 55);
  assert.equal(mileageForServer(""), 0);
  assert.equal(mileageForServer("182400"), 182400);
});

test("пустой пробег или 0 у выбранной машины не держат заказ: сервер оставит последний сохранённый", () => {
  assert.deepEqual(intakeBlockers({ ...ready, mileageKm: "", savedMileageKm: 176_900 }), []);
  assert.deepEqual(intakeBlockers({ ...ready, mileageKm: "0", savedMileageKm: 176_900 }), []);
  assert.deepEqual(intakeBlockers({ ...ready, mileageKm: "180000", savedMileageKm: 176_900 }), []);
  assert.ok(intakeBlockers({ ...ready, mileageKm: "17690", savedMileageKm: 176_900 }).some((item) => /записанного в карточке/.test(item)), "названный меньше — по-прежнему в списке");
});

test("то, что сервер всё равно не примет, названо словами", () => {
  assert.ok(intakeBlockers({ ...ready, mileageKm: "150000", savedMileageKm: 176_900 }).some((item) => /записанного в карточке/.test(item)));
  assert.ok(intakeBlockers({ ...ready, year: "96" }).some((item) => /год выпуска/.test(item)));
  assert.ok(intakeBlockers({ ...ready, dailyKm: "5000" }).some((item) => /км в день/.test(item)));
  assert.ok(intakeBlockers({ ...ready, documentBlocked: true }).some((item) => /техпаспорт/.test(item)));
  assert.deepEqual(intakeBlockers({ ...ready, phone: "701", name: "" }).slice(0, 2), ["телефон клиента", "ФИО клиента"]);
});

test("машина клиента не выбрана — одна строка вместо марки, модели и ключа", () => {
  assert.deepEqual(intakeBlockers({ ...ready, make: "", model: "", plate: "", mustPickVehicle: true }), ["выберите машину клиента или введите госномер новой"]);
});

test("объём и мощность двигателя приводятся к формату сервера", () => {
  assert.equal(displacementForServer("1.6"), "1600");
  assert.equal(displacementForServer("1,6 л"), "1600");
  assert.equal(displacementForServer("1598"), "1598");
  assert.equal(displacementForServer(""), "");
  assert.equal(displacementForServer("abc"), "");
  assert.equal(powerForServer("110,5"), "110.5");
  assert.equal(powerForServer(""), "");
});
