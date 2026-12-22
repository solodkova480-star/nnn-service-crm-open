import assert from "node:assert/strict";
import test from "node:test";
import { sctBaseKey, shelfAliasKey, shelfSkuKey } from "../src/lib/part-key.ts";

test("артикул SCT превращается в нумерацию поставщика на полке", () => {
  assert.equal(shelfAliasKey("SH 4025 P"), "SPH4025");
  assert.equal(shelfAliasKey("SM 106"), "SPM106");
  assert.equal(shelfAliasKey("SB 003"), "SPB3");
  assert.equal(shelfAliasKey("SA 1103 C"), "SPA1103");
  assert.equal(shelfAliasKey("SAK 289"), "SPAK289");
  assert.equal(shelfAliasKey("SK 801"), "SPK801");
  assert.equal(shelfAliasKey("SG 1084"), "STG1084");
});

test("чужие бренды и уже складские артикулы двойника не получают", () => {
  for (const number of ["LC-414", "04152-40060", "W 712/95", "SPH-4025", "HU 719/7 x", "SM", ""]) {
    assert.equal(shelfAliasKey(number), null, number);
  }
});

test("SKU склада сравнивается числом: ведущие нули и разделители не значат ничего", () => {
  assert.equal(shelfSkuKey("SPH-4025"), "SPH4025");
  assert.equal(shelfSkuKey("spb 0280"), "SPB280");
  assert.equal(shelfSkuKey("SPB-003"), shelfAliasKey("SB 003"));
  assert.equal(shelfSkuKey("STG-1084"), shelfAliasKey("SG 1084"));
  // Составные и именные артикулы — не числовая серия: их сверяют по названию.
  // Дробный артикул — другая деталь, с «SB 2168» совпасть не должен.
  assert.notEqual(shelfSkuKey("SPB-2168/1"), shelfAliasKey("SB 2168"));
  assert.equal(shelfSkuKey("SPB-BYD-DM-I"), null);
  assert.equal(shelfSkuKey("TF294K"), null);
});

test("аналог в названии полки пишут без буквы исполнения", () => {
  assert.equal(sctBaseKey("SH 4814 P"), "SH4814");
  assert.equal(sctBaseKey("SA 1103 C"), "SA1103");
  assert.equal(sctBaseKey("SM 106"), null);
  assert.equal(sctBaseKey("LC-414"), null);
});
