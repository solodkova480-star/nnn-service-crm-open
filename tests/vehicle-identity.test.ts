import assert from "node:assert/strict";
import test from "node:test";

import { selectVehicleApplications } from "../src/lib/vehicle-identity.ts";
import type { AsakashiApplication } from "../src/lib/asakashi-parser.ts";

function application(engineCode: string, bodyCode: string, engineVolumeCc: number): AsakashiApplication {
  return {
    make: "BMW",
    model: "X5",
    yearRange: "2014-2018",
    engineVolumeCc,
    engineCode,
    bodyCode,
    filters: { oil: [], air: [], fuel: [], cabin: [], transmission: [] },
  };
}

test("selects a single engine application instead of mixing same-model filters", () => {
  const selected = selectVehicleApplications([
    application("N20B20", "F15", 1997),
    application("N55B30", "F15", 2979),
  ], { make: "BMW", model: "X5", year: "2016", engineDisplacementCc: "2979" });

  assert.equal(selected.confidence, "catalog");
  assert.deepEqual(selected.applications.map((item) => item.engineCode), ["N55B30"]);
});

test("returns no application when multiple engines cannot be distinguished", () => {
  const selected = selectVehicleApplications([
    application("N20B20", "F15", 1997),
    application("N55B30", "F15", 2979),
  ], { make: "BMW", model: "X5", year: "2016" });

  assert.equal(selected.confidence, "insufficient");
  assert.deepEqual(selected.applications, []);
});

test("keeps duplicate catalogue rows for the same exact engine and body", () => {
  const duplicate = application("N55B30", "F15", 2979);
  const selected = selectVehicleApplications([duplicate, { ...duplicate }], {
    make: "BMW", model: "X5", year: "2016", engineDisplacementCc: "2979", engineCodes: ["N55B30"], bodyCodes: ["F15"],
  });

  assert.equal(selected.confidence, "exact");
  assert.equal(selected.applications.length, 2);
});

test("keeps regional body rows for one confirmed powertrain", () => {
  const selected = selectVehicleApplications([
    application("N55B30A", "F15", 3000),
    application("N55B30A", "KR0", 3000),
  ], { make: "BMW", model: "X5", trim: "sDrive35i", year: "2016", engineDisplacementCc: "2979", fuelType: "gasoline" });

  assert.equal(selected.confidence, "catalog");
  assert.equal(selected.applications.length, 2);
});

test("interprets compact JS production dates as MM.YY ranges", () => {
  const selected = selectVehicleApplications([
    { ...application("K20A", "RD5", 1998), yearRange: "01.02~06.08" },
    { ...application("K24A", "RE4", 2354), yearRange: "07.08~12.12" },
  ], { make: "BMW", model: "X5", year: "2005" });

  assert.equal(selected.confidence, "catalog");
  assert.deepEqual(selected.applications.map((item) => item.engineCode), ["K20A"]);
});

test("hard rejects a compact JS application outside its production range", () => {
  const selected = selectVehicleApplications([
    { ...application("K20A", "RD5", 1998), yearRange: "01.02~06.08" },
  ], { make: "BMW", model: "X5", year: "2012", engineDisplacementCc: "1998" });

  assert.equal(selected.confidence, "insufficient");
  assert.deepEqual(selected.applications, []);
  assert.match(selected.reason, /год/i);
});

test("does not trust a single make-only catalogue row", () => {
  const selected = selectVehicleApplications([
    application("N55B30", "F15", 2979),
  ], { make: "BMW" });

  assert.equal(selected.confidence, "insufficient");
  assert.deepEqual(selected.applications, []);
});
