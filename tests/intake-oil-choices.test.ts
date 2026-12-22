import assert from "node:assert/strict";
import test from "node:test";

import {
  cardUnitFor, fluidKind, formatVolumeInput, gearboxKind, isCloseMatch, oilRequirement, rankOilChoices,
  viscosityGrades, volumeInputToMl, volumePresets,
} from "../src/lib/intake-oil-choices.ts";
import type { RavenolCardUnit, RavenolVehicleCard } from "../src/lib/ravenol-card.ts";

/**
 * Выбор масла на стойке: весь каталог, отсортированный по подсказке. Ни одно
 * масло не пропадает из списка — ни моторное в коробку, ни ATF в механику,
 * ни универсальное 10W-40 с ACEA E7 в легковой мотор.
 */
const catalog = [
  { id: 1, name: "Kroon-Oil Emperol 0W-20", viscosity: "0W-20", approvals: "API SP; ILSAC GF-6A" },
  { id: 2, name: "Eurolub 10W-40 Multi", viscosity: "10W-40", approvals: "ACEA E7; API CI-4/SL; Cummins CES 20078" },
  { id: 3, name: "Toyota ATF WS", viscosity: "ATF", approvals: "Toyota WS" },
  { id: 4, name: "Kroon-Oil SP Gear 1081 75W-90", viscosity: "75W-90", approvals: "API GL-4" },
  { id: 5, name: "Divinol CVT Fluid", viscosity: "CVT", approvals: "Nissan NS-2" },
  { id: 6, name: "Vega Lube 5W-30", viscosity: "5W-30", approvals: "API SN" },
  { id: 7, name: "Kroon-Oil DOT 4", viscosity: "", approvals: "DOT 4" },
];

const unit = (patch: Partial<RavenolCardUnit>): RavenolCardUnit => ({
  kind: "engine", title: "Двигатель", code: "", capacities: [], serviceFillLitres: null, intervals: [],
  viscosities: [], fluidTypes: [], products: [], standards: [], ...patch,
});

test("род жидкости читается по названию и допускам", () => {
  assert.equal(fluidKind(catalog[0]), "engine");
  assert.equal(fluidKind(catalog[1]), "engine", "ACEA E7 — моторное, а не запрещённое");
  assert.equal(fluidKind(catalog[2]), "atf");
  assert.equal(fluidKind(catalog[3]), "gear");
  assert.equal(fluidKind(catalog[4]), "cvt");
  assert.equal(fluidKind(catalog[6]), "other");
  assert.equal(fluidKind({ name: "Трансмиссионное 80W90", viscosity: "", approvals: "" }), "gear");
});

test("в мотор — весь каталог: подходящее сверху, E7 и ATF тоже в списке", () => {
  const requirement = oilRequirement("engine", { component: "Двигатель", viscosity: "0W-20 / 5W-30", approvals: ["API SP"] });
  const ranked = rankOilChoices(catalog, { system: "engine", requirement });
  assert.equal(ranked.length, catalog.length, "ничего не отброшено");
  assert.equal(ranked[0].product.id, 1);
  assert.ok(ranked.some((row) => row.product.id === 2), "универсальное 10W-40 с ACEA E7 выбирается");
  const firstNonEngine = ranked.findIndex((row) => !row.fitsUnit);
  const lastEngine = ranked.map((row) => row.fitsUnit).lastIndexOf(true);
  assert.ok(lastEngine < firstNonEngine, "моторные масла идут раньше трансмиссионных и тормозной");
  assert.match(ranked[0].comparison.label, /^совпало: 0W-20/);
});

test("при равной близости первым идёт то, что есть на складе", () => {
  const requirement = oilRequirement("engine", null, null);
  const ranked = rankOilChoices(catalog, { system: "engine", requirement, inStock: (product) => product.id === 6 });
  assert.equal(ranked[0].product.id, 6);
});

test("внутри одной вязкости склад выше допусков; другая вязкость склад не поднимает; без остатка — в списке", () => {
  // Два 0W-20: у Kroon полный допуск API SP, но бочки нет; у Vega допуска нет, зато стоит в боксе.
  const shelf = [...catalog, { id: 8, name: "Vega Lube 0W-20", viscosity: "0W-20", approvals: "" }];
  const requirement = oilRequirement("engine", { component: "Двигатель", viscosity: "0W-20 / 5W-30", approvals: ["API SP"] });
  const inStock = (product: { id: number }) => product.id === 8 || product.id === 6;

  const ranked = rankOilChoices(shelf, { system: "engine", requirement, inStock });
  assert.equal(ranked.length, shelf.length, "масла без остатка не пропадают");
  // 0W-20 со склада → 0W-20 без остатка → 5W-30 со склада: штатная вязкость важнее полки.
  assert.deepEqual(ranked.slice(0, 3).map((row) => row.product.id), [8, 1, 6]);
  assert.match(ranked[1].comparison.label, /совпало: 0W-20/, "подпись совпадения у масла без остатка та же");

  // Без склада порядок прежний: по допускам внутри вязкости.
  const noStock = rankOilChoices(shelf, { system: "engine", requirement });
  assert.deepEqual(noStock.slice(0, 2).map((row) => row.product.id), [1, 8]);
});

test("автомат: сначала ATF, потом прочие трансмиссионные, потом всё остальное — моторное тоже можно", () => {
  const spec = { system: "transmission" as const, component: "АКПП", variantCode: "U760E", transmissionType: "automatic" as const, viscosity: "ATF WS" };
  const ranked = rankOilChoices(catalog, { system: "transmission", requirement: oilRequirement("transmission", spec), gearbox: gearboxKind(spec) });
  assert.equal(ranked.length, catalog.length);
  assert.equal(ranked[0].product.id, 3, "ATF первым");
  const engineIndex = ranked.findIndex((row) => row.product.id === 1);
  const gearIndex = ranked.findIndex((row) => row.product.id === 4);
  assert.ok(gearIndex < engineIndex, "трансмиссионные раньше моторных");
  assert.ok(engineIndex >= 0, "моторное масло в коробку выбрать можно");
});

test("механика: сначала GL/75W, ATF — сразу за ними", () => {
  const spec = { system: "transmission" as const, component: "МКПП", transmissionType: "manual" as const, viscosity: "75W-90 GL-4" };
  const ranked = rankOilChoices(catalog, { system: "transmission", requirement: oilRequirement("transmission", spec), gearbox: gearboxKind(spec) });
  assert.equal(ranked[0].product.id, 4);
  assert.ok(ranked[0].fitsUnit);
  assert.ok(isCloseMatch(ranked[0].comparison));
  assert.ok(ranked.slice(1, 3).some((row) => row.product.id === 3), "ATF в механику тоже предлагается");
});

test("коробка неизвестна — все трансмиссионные вперёд", () => {
  const ranked = rankOilChoices(catalog, { system: "transmission", requirement: oilRequirement("transmission", null), gearbox: "unknown" });
  assert.deepEqual(ranked.slice(0, 3).map((row) => row.product.id).sort(), [3, 4, 5]);
});

test("тип коробки по карточке RAVENOL, когда спецификации нет", () => {
  assert.equal(gearboxKind(null, unit({ kind: "transmission", title: "АКПП", code: "U760E 6/1", fluidTypes: ["ATF T-WS"] })), "automatic");
  assert.equal(gearboxKind(null, unit({ kind: "transmission", title: "Вариатор", fluidTypes: ["CVTF"] })), "cvt");
  assert.equal(gearboxKind(null, unit({ kind: "transmission", title: "МКПП", viscosities: ["75W-90"] })), "manual");
  assert.equal(gearboxKind(null, null), "unknown");
});

test("классы SAE из строки требования", () => {
  assert.deepEqual(viscosityGrades("SAE 0W-20 / 5W-30"), ["0W-20", "5W-30"]);
  assert.deepEqual(viscosityGrades("80W-140"), ["80W-140"]);
  assert.deepEqual(viscosityGrades("ATF WS"), []);
});

test("узел карточки под выбранную коробку: по коду, по типу, единственный", () => {
  const card: RavenolVehicleCard = {
    typeId: "abc", title: "Camry 2.5", model: "Camry", years: "2012 - 2018", imageDataUrl: null, sourceUrl: "",
    units: [
      unit({ kind: "engine", code: "2AR-FE", serviceFillLitres: 4.4 }),
      unit({ kind: "transmission", title: "АКПП", code: "U760E 6/1", serviceFillLitres: 3.8 }),
      unit({ kind: "transmission", title: "МКПП", code: "EC60" }),
    ],
  };
  assert.equal(cardUnitFor(card, "engine")?.code, "2AR-FE");
  assert.equal(cardUnitFor(card, "transmission", { component: "АКПП", variantCode: "U760E", viscosity: "" })?.code, "U760E 6/1");
  assert.equal(cardUnitFor(card, "transmission", { component: "МКПП", transmissionType: "manual", viscosity: "75W-90" })?.code, "EC60");
  assert.equal(cardUnitFor(card, "transmission"), null, "две коробки и ни одна не выбрана — угадывать не будем");
  assert.equal(cardUnitFor(null, "engine"), null);
});

test("литраж: запятая, точка, старые миллилитры и явные единицы", () => {
  assert.equal(volumeInputToMl("4,4"), 4400);
  assert.equal(volumeInputToMl("4.4"), 4400);
  assert.equal(volumeInputToMl("4,"), 4000, "недописанное число не сбрасывает поле");
  assert.equal(volumeInputToMl("0,25"), 250);
  assert.equal(volumeInputToMl("4400"), 4400, "целое больше 200 — миллилитры, как раньше");
  assert.equal(volumeInputToMl("30"), 30_000, "грузовик на 30 л");
  assert.equal(volumeInputToMl("250 мл"), 250);
  assert.equal(volumeInputToMl("1,5 л"), 1500);
  assert.equal(volumeInputToMl(""), 0);
  assert.equal(volumeInputToMl("abc"), null);
  assert.equal(formatVolumeInput(4400), "4,4");
  assert.equal(formatVolumeInput(250), "0,25");
  assert.equal(formatVolumeInput(0), "");
});

test("быстрые кнопки литража: RAVENOL, потом справочник, без повторов и без объёма фильтра", () => {
  const engine = unit({
    serviceFillLitres: 4.4,
    capacities: [
      { label: "Сервисная заправка", litres: 4.4, text: "4,4 л" },
      { label: "Сухая заправка", litres: 5.3, text: "5,3 л" },
      { label: "Фильтр", litres: 0.4, text: "0,4 л" },
    ],
  });
  const presets = volumePresets({ unit: engine, serviceMl: 4200, fullMl: 7500 });
  assert.deepEqual(presets.map((preset) => preset.label), ["4,4 сервисная", "4,2 сервисная", "5,3 сухая", "7,5 полная"]);
  assert.deepEqual(volumePresets({ serviceMl: 0, fullMl: 0 }), []);
});
