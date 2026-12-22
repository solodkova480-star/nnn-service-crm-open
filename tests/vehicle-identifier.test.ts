import assert from "node:assert/strict";
import test from "node:test";
import { normalizeVehicleIdentifier } from "../src/lib/vehicle-identifier.ts";

test("VIN and FRAME formatting normalize to one stable key", () => {
  assert.equal(normalizeVehicleIdentifier("ua1-1003618"), "UA11003618");
  assert.equal(normalizeVehicleIdentifier(" UA1 1003618 "), "UA11003618");
  assert.equal(normalizeVehicleIdentifier("qio-42 17"), "QIO4217");
  assert.equal(normalizeVehicleIdentifier("JN1BCAN15U0535365"), "JN1BCAN15U0535365");
});
