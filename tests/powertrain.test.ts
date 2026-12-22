import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPowertrain } from "../src/lib/powertrain.ts";

const pt = (signals: Parameters<typeof detectPowertrain>[0]) => detectPowertrain(signals).powertrain;

test("чистые электромобили определяются по имени модели и модификации", () => {
  assert.equal(pt({ make: "Porsche", model: "TAYCAN Sport Turismo", trim: "Taycan 4S Sport Turismo" }), "electric");
  assert.equal(pt({ make: "BYD", model: "e6", trim: "e6" }), "electric");
  assert.equal(pt({ make: "BYD", model: "Dolphin" }), "electric");
  assert.equal(pt({ make: "Lixiang", model: "Mega" }), "electric");
  assert.equal(pt({ make: "Kia", model: "EV6", trim: "EV6 77.4 kWh AWD" }), "electric");
  assert.equal(pt({ make: "Hyundai", model: "IONIQ 5" }), "electric");
  assert.equal(pt({ make: "BMW", model: "i3" }), "electric");
  assert.equal(pt({ make: "Mercedes-Benz", model: "EQC" }), "electric");
  assert.equal(pt({ make: "Volkswagen", model: "ID.4" }), "electric");
  assert.equal(pt({ make: "Volvo", model: "XC40", trim: "Recharge Pure Electric" }), "electric");
  assert.equal(pt({ make: "Nissan", model: "Leaf" }), "electric");
  assert.equal(pt({ make: "Honda", model: "e" }), "electric");
});

test("гибриды и «EV» в названии гибрида — это ДВС, масло нужно", () => {
  assert.equal(pt({ make: "BYD", model: "Seal U", trim: "Seal U DM-i 2WD" }), "hybrid");
  assert.equal(pt({ make: "BYD", model: "Song Plus", trim: "Song Plus DM-i" }), "hybrid");
  assert.equal(pt({ make: "Mazda", model: "MX-30", trim: "R-EV" }), "hybrid");
  assert.equal(pt({ make: "BMW", model: "i8" }), "hybrid");
  assert.equal(pt({ make: "Mercedes-Benz", model: "E-CLASS", trim: "E 300 e EQ Power" }), "hybrid");
  assert.equal(pt({ make: "Volvo", model: "XC40", trim: "Recharge T5" }), "hybrid");
  assert.equal(pt({ make: "Toyota", model: "Camry", trim: "2.5 Hybrid" }), "hybrid");
  assert.equal(pt({ make: "Lixiang", model: "L9", trim: "L9 1.5T EREV (гибрид с генератором)" }), "hybrid");
});

test("явное топливо источника имеет приоритет над догадками, объём и код мотора — ДВС", () => {
  assert.equal(pt({ make: "Cadillac", model: "Lyriq", fuelType: "Electric" }), "electric");
  assert.equal(pt({ make: "Toyota", model: "Camry", fuelType: "Gasoline" }), "ice");
  assert.equal(pt({ make: "BYD", model: "Seal U", fuelType: "Petrol+Electric (Hybrid)" }), "hybrid");
  assert.equal(pt({ make: "Ford", model: "Focus", engineDisplacementCc: "1500" }), "ice");
  assert.equal(pt({ make: "Kia", model: "Rio", engineCode: "G4LC" }), "ice");
  assert.equal(pt({ make: "Kia", model: "Rio" }), "unknown");
});
