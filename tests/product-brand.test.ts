import assert from "node:assert/strict";
import { test } from "node:test";
import { productBrand, productNameWithoutBrand } from "../src/lib/product-brand.ts";

test("бренды каталога распознаются по префиксу названия", () => {
  assert.equal(productBrand("United Oil XTG PLUS 10W-40"), "United Oil");
  assert.equal(productBrand("Kroon-Oil Emperol 5W-40"), "Kroon-Oil");
  assert.equal(productBrand("Kroon Oil Avanza MSP 0W-30"), "Kroon-Oil");
  assert.equal(productBrand("Divinol ATF Premium VI"), "Divinol");
  assert.equal(productBrand("EURO GULF Formula EFE 5W-30"), "Euro Gulf");
  assert.equal(productBrand("Mobil 1 ESP 5W-30"), "Mobil");
});

test("неизвестный бренд — первое слово, пустое имя — Прочее", () => {
  assert.equal(productBrand("Lukoil Genesis 5W-40"), "Lukoil");
  assert.equal(productBrand(""), "Прочее");
});

test("имя без префикса бренда для компактных карточек", () => {
  assert.equal(productNameWithoutBrand("United Oil XTG PLUS 10W-40", "United Oil"), "XTG PLUS 10W-40");
  assert.equal(productNameWithoutBrand("Kroon-Oil Emperol 5W-40", "Kroon-Oil"), "Emperol 5W-40");
  assert.equal(productNameWithoutBrand("Divinol CVT Fluid", "Divinol"), "CVT Fluid");
  // Если префикс не совпал — имя возвращается целиком.
  assert.equal(productNameWithoutBrand("Mobil 1 ESP 5W-30", "Castrol"), "Mobil 1 ESP 5W-30");
});
