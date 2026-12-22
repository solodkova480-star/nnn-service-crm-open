import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogMakeAliases, resolveBrand, SUPPORTED_BRANDS } from "../src/lib/brand-registry.ts";

test("разворачивает кириллицу и опечатки в канонические марки", () => {
  assert.equal(resolveBrand("МЕРСЕДЕС")?.make, "Mercedes-Benz");
  assert.equal(resolveBrand("PORCHE")?.make, "Porsche");
  assert.equal(resolveBrand("INFINITY")?.make, "Infiniti");
  assert.equal(resolveBrand("volkswaken")?.make, "Volkswagen");
  assert.equal(resolveBrand("ВАЗ")?.make, "Lada");
  assert.equal(resolveBrand("ЧАНГАН")?.make, "Changan");
  assert.equal(resolveBrand("CADILAC")?.make, "Cadillac");
});

test("модельные названия разворачиваются в марку с подсказкой модели", () => {
  const mustang = resolveBrand("Mustang");
  assert.equal(mustang?.make, "Ford");
  assert.equal(mustang?.impliedModel, "Mustang");
  const landCruiser = resolveBrand("Land Cruiser");
  assert.equal(landCruiser?.make, "Toyota");
  assert.equal(landCruiser?.impliedModel, "Land Cruiser");
});

test("catalogMakeAliases отдаёт варианты названий для внешних каталогов", () => {
  const mercedes = catalogMakeAliases("Мерседес");
  assert.ok(mercedes.includes("MERCEDES BENZ"));
  const vw = catalogMakeAliases("VW");
  assert.ok(vw.includes("VOLKSWAGEN"));
  const unknown = catalogMakeAliases("Koenigsegg");
  assert.deepEqual(unknown, ["KOENIGSEGG"]);
});

test("китайские марки помечены регионом china для правил вязкости", () => {
  for (const make of ["Changan", "Chery", "Haval", "Geely", "JAC", "Omoda", "Jetour", "Exeed", "BYD", "Lixiang"]) {
    assert.equal(resolveBrand(make)?.region, "china", make);
  }
});

test("список брендов для интерфейса не пуст и не содержит моделей", () => {
  assert.ok(SUPPORTED_BRANDS.length >= 40);
  assert.ok(!SUPPORTED_BRANDS.includes("Mustang"));
  assert.ok(SUPPORTED_BRANDS.includes("Toyota"));
  assert.ok(SUPPORTED_BRANDS.includes("Lada"));
});

test("китайские марки, которые есть в каталогах фильтров, резолвятся", () => {
  assert.equal(resolveBrand("GREAT WALL")?.make, "Great Wall");
  assert.equal(resolveBrand("GWM")?.make, "Great Wall");
  assert.equal(resolveBrand("ТАНК")?.make, "Tank");
  assert.equal(resolveBrand("Lynk&Co")?.make, "Lynk & Co");
  assert.equal(resolveBrand("HONGQI")?.make, "Hongqi");
  assert.equal(resolveBrand("BESTUNE")?.make, "Bestune");
  assert.equal(resolveBrand("Trumpchi")?.make, "GAC");
  assert.equal(resolveBrand("MG")?.make, "MG");
  assert.equal(resolveBrand("Zeekr")?.make, "Zeekr");
  assert.equal(resolveBrand("JAECOO")?.make, "Jaecoo");
  assert.ok(catalogMakeAliases("Haima").some((alias) => /HAIMA.?FAW/.test(alias)), "в SCT — HAIMA(FAW)");
  assert.ok(catalogMakeAliases("Dongfeng").some((alias) => /DONGFENG.?.?DFAC/.test(alias)));
});
