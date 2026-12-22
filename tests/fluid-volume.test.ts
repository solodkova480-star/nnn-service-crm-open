import assert from "node:assert/strict";
import test from "node:test";
import { parseFluidVolumeMl } from "../src/lib/fluid-volume.ts";

test("parses Russian litre capacities returned by the oil guide", () => {
  assert.equal(parseFluidVolumeMl("4,8 л"), 4_800);
  assert.equal(parseFluidVolumeMl("12,4 литра"), 12_400);
});

test("parses millilitres and English litre units without confusing them", () => {
  assert.equal(parseFluidVolumeMl("850 мл"), 850);
  assert.equal(parseFluidVolumeMl("4.5 l"), 4_500);
  assert.equal(parseFluidVolumeMl("capacity unknown"), 0);
});
