import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Проверенный справочник фильтров коробки: записи по семействам агрегатов
 * должны находить машины из «дыр» прогона и не расползаться на соседние
 * поколения с другой коробкой.
 */

const projectRoot = path.resolve(import.meta.dirname, "..");
const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.join(projectRoot, "src", target)).href;
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { VERIFIED_TRANSMISSION_FILTERS, findVerifiedTransmissionFilters, verifiedTransmissionFiltersFor, verifiedTransmissionNotes } =
  await import("../src/lib/transmission-filter-verified.server.ts");

const parts = (query: Parameters<typeof verifiedTransmissionFiltersFor>[0]) => verifiedTransmissionFiltersFor(query).map((item) => item.partNumber);

test("у каждой записи есть источник, агрегат и хотя бы один артикул", () => {
  for (const entry of VERIFIED_TRANSMISSION_FILTERS) {
    assert.ok(entry.source.length > 20, `${entry.make} ${entry.gearbox}: нет источника`);
    assert.ok(entry.parts.length > 0, `${entry.make} ${entry.gearbox}: нет артикулов`);
    assert.ok(entry.gearbox.length > 3);
    if (entry.yearFrom && entry.yearTo) assert.ok(entry.yearFrom <= entry.yearTo, `${entry.gearbox}: годы перепутаны`);
    if (entry.ccFrom && entry.ccTo) assert.ok(entry.ccFrom <= entry.ccTo, `${entry.gearbox}: объёмы перепутаны`);
  }
});

test("Lada Granta с автоматом — фильтр Jatco JF414E", () => {
  const found = parts({ make: "Lada", model: "GRANTA Saloon", year: 2015, engineDisplacementCc: 1596 });
  assert.equal(found[0], "31728-3MX0A");
});

test("Chevrolet: Cobalt 2014 — 6T30, Aveo 2008 — Aisin 81-40LE, а не наоборот", () => {
  assert.equal(parts({ make: "Chevrolet", model: "COBALT", year: 2014, engineDisplacementCc: 1485 })[0], "24237508");
  const aveo = parts({ make: "Chevrolet", model: "AVEO / KALOS Saloon", year: 2008, engineDisplacementCc: 1399 });
  assert.equal(aveo[0], "93741509");
  assert.ok(!aveo.includes("24237508"), "6T30 появился только в 2011 — на Aveo 2008 его нет");
  assert.equal(parts({ make: "Ravon", model: "NEXIA R3", year: 2017, engineDisplacementCc: 1485 })[0], "93741509", "Ravon — та же Aisin");
});

test("Nissan: вариаторы Jatco различаются по объёму и году", () => {
  const xtrail2010 = parts({ make: "Nissan", model: "X-TRAIL (T31)", year: 2010, engineDisplacementCc: 1997 });
  assert.ok(xtrail2010.includes("31726-1XF00") && xtrail2010.includes("31728-1XZ0A"), "JF011E: картридж и сетка");
  const xtrail2016 = parts({ make: "Nissan", model: "X-TRAIL (T32)", year: 2016, engineDisplacementCc: 2488 });
  assert.ok(xtrail2016.includes("31728-1XF02"), "JF016E: сетка -1XF02");
  assert.equal(parts({ make: "Nissan", model: "JUKE (F15)", year: 2013, engineDisplacementCc: 1598 })[0], "31728-3JX0A", "JF015E у Juke 1.6");
  assert.equal(parts({ make: "Nissan", model: "TERRANO III", year: 2016, engineDisplacementCc: 1998 })[0], "8201219252", "Terrano III на базе Duster — DP8");
  assert.equal(parts({ make: "Nissan", model: "TERRANO II", year: 2004, engineDisplacementCc: 2664 })[0], "31728-41X02", "Terrano II — RE4R01A");
});

test("Hyundai/Kia: четыре семейства по годам и объёму", () => {
  assert.equal(parts({ make: "Hyundai", model: "GETZ", year: 2008, engineDisplacementCc: 1399 })[0], "46321-22731");
  assert.equal(parts({ make: "Kia", model: "CERATO II Saloon", year: 2012, engineDisplacementCc: 1591 })[0], "46321-23000");
  assert.equal(parts({ make: "Hyundai", model: "SONATA V (NF)", year: 2006, engineDisplacementCc: 2359 })[0], "46321-39010");
  assert.equal(parts({ make: "Kia", model: "MAGENTIS I", year: 2003, engineDisplacementCc: 1997 })[0], "46321-39010");
  const genesis = findVerifiedTransmissionFilters({ make: "Genesis", model: "G80", year: 2019, engineDisplacementCc: 2497 });
  assert.equal(genesis[0]?.kind, "integrated");
  assert.equal(genesis[0]?.parts[0]?.part, "45280-4F320");
});

test("Toyota: Prado/LC200/Camry/Corolla получают разные фильтры", () => {
  assert.equal(parts({ make: "Toyota", model: "LAND CRUISER PRADO (_J15_)", year: 2012, engineDisplacementCc: 3956 })[0], "35330-60050");
  assert.equal(parts({ make: "Toyota", model: "LAND CRUISER 200 (_J2_)", year: 2012, engineDisplacementCc: 4608 })[0], "35330-60070");
  assert.equal(parts({ make: "Toyota", model: "CAMRY (_V5_)", year: 2013, engineDisplacementCc: 2494 })[0], "35330-08010");
  assert.equal(parts({ make: "Toyota", model: "COROLLA Saloon (_E18_)", year: 2016, engineDisplacementCc: 1798 })[0], "35330-0W040");
  assert.equal(parts({ make: "Toyota", model: "COROLLA Saloon (_E15_)", year: 2010, engineDisplacementCc: 1598 })[0], "35330-0W020", "E150 с автоматом — U341E");
  assert.deepEqual(parts({ make: "Toyota", model: "PRIUS", year: 2015, engineDisplacementCc: 1798 }), [], "у гибрида записи нет — не выдумываем");
});

test("ZF и Mercedes: поддон в сборе и фильтры 722.6 / 722.9", () => {
  const bmw = findVerifiedTransmissionFilters({ make: "BMW", model: "5 (F10)", year: 2013, engineDisplacementCc: 2993 });
  assert.equal(bmw[0]?.kind, "integrated");
  assert.equal(bmw[0]?.parts[0]?.part, "1087 298 247");
  assert.match(verifiedTransmissionNotes({ make: "BMW", model: "5 (F10)", year: 2013 })[0] ?? "", /поддон в сборе/);
  assert.deepEqual(parts({ make: "BMW", model: "2 Active Tourer (F45)", year: 2016, engineDisplacementCc: 1499 }), [], "переднеприводный BMW с Aisin — не ZF 8HP");
  assert.equal(parts({ make: "Mercedes-Benz", model: "E-KLASSE (W212)", year: 2012, engineDisplacementCc: 3498 })[0], "A 222 277 20 00");
  assert.equal(parts({ make: "Mercedes-Benz", model: "E-KLASSE (W210)", year: 1999, engineDisplacementCc: 2799 })[0], "A 140 277 00 95");
});

test("китайцы: Haval 7DCT и Chery DCT380", () => {
  assert.equal(parts({ make: "Haval", model: "JOLION SUV", year: 2022, engineDisplacementCc: 1497 })[0], "151100002");
  assert.equal(parts({ make: "Chery", model: "TIGGO 8 PRO", year: 2022, engineDisplacementCc: 1598 })[0], "CRT1040");
  assert.equal(parts({ make: "Exeed", model: "TXL", year: 2021, engineDisplacementCc: 1598 })[0], "CRT1040");
});

test("артикулы не дублируются, когда машина попала в две записи", () => {
  const found = parts({ make: "Chevrolet", model: "CAPTIVA", year: 2012, engineDisplacementCc: 2384 });
  assert.equal(new Set(found).size, found.length);
  assert.equal(found[0], "24237508", "самая узкая запись (6T45, 2011–) — первой");
});

test("рекомендации несут источник и агрегат в подписи", () => {
  const [first] = verifiedTransmissionFiltersFor({ make: "Subaru", model: "FORESTER (SJ)", year: 2016, engineDisplacementCc: 1995 });
  assert.ok(first);
  assert.match(first.source, /Проверенный справочник CRM · Subaru Lineartronic TR580/);
  assert.equal(first.confidence, "catalog");
});

test("Hyundai/Kia IVT: Seltos 1.5 MPi китайской сборки — SG 1738 / 48148-2H000, а не SG 1728 от 6AT", async () => {
  // Баука, 17.09.2026: программа сказала «SG 1728 точно подходит», встал 48148-2H000.
  const seltos = parts({ make: "Kia", model: "SELTOS", year: 2024, engineDisplacementCc: 1497 });
  assert.deepEqual(seltos.slice(0, 5), ["SG 1738", "48148-2H000", "JT622K", "SG 1737", "48197-2H000"]);
  assert.ok(!seltos.includes("SG 1728"));
  assert.match(verifiedTransmissionNotes({ make: "Kia", model: "SELTOS", year: 2024, engineDisplacementCc: 1497 })[0], /IVT C0GF1/);
  // Тот же вариатор у KX3 Aopao, Creta/ix25 1.5, K3 1.5, Elantra 1.5, Verna 1.4, Sonet.
  for (const [make, model, cc] of [["Kia", "KX3 AOPAO", 1497], ["Hyundai", "IX25", 1497], ["Hyundai", "CRETA", 1497], ["Kia", "K3", 1497], ["Hyundai", "ELANTRA", 1497], ["Hyundai", "VERNA", 1368], ["Kia", "SONET", 1497]] as const) {
    assert.equal(parts({ make, model, year: 2021, engineDisplacementCc: cc })[0], "SG 1738", `${make} ${model} ${cc}`);
  }
  // 1.4 турбо (G4LD, 1353 см³) — робот DCT, вариатора нет; 1.6 MPi — не наша запись (6AT).
  assert.ok(!parts({ make: "Kia", model: "SELTOS", year: 2021, engineDisplacementCc: 1353 }).includes("SG 1738"));
  assert.ok(!parts({ make: "Kia", model: "SELTOS", year: 2021, engineDisplacementCc: 1591 }).includes("SG 1738"));
  // 2.0 MPi с IVT: Seltos, Elantra CN7, Forte, Kona; Cerato/K3 2.0 (Россия — 6AT) не задет.
  assert.equal(parts({ make: "Kia", model: "SELTOS", year: 2022, engineDisplacementCc: 1999 })[0], "SG 1738");
  assert.equal(parts({ make: "Hyundai", model: "ELANTRA VII Saloon", year: 2022, engineDisplacementCc: 1999 })[0], "SG 1738");
  assert.ok(!parts({ make: "Kia", model: "CERATO", year: 2022, engineDisplacementCc: 1999 }).includes("SG 1738"));
});
