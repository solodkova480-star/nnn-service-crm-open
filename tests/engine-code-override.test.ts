import assert from "node:assert/strict";
import test from "node:test";

import { applyEngineCodeOverride, viscosityConflict, viscosityGrades } from "../src/lib/engine-code-override.ts";

/**
 * Каталоги масляных брендов подбирают по названию модели, а название живёт
 * дольше машины: «Renault Duster» — это и 2.0 F4R 2012 года, и 1.3 TCe 2021-го.
 * Когда каталог фильтров назвал код мотора, руководство производителя по этому
 * коду важнее названия.
 */

const CATALOG_ENGINE = {
  component: "Двигатель",
  system: "engine" as const,
  viscosity: "0W-40 / 5W-40 / 15W-40",
  approvals: ["ACEA A3/B4"],
  capacity: "4.8 л",
  note: "",
  source: "Каталог по модели",
};

const TRANSMISSION = {
  component: "АКПП",
  system: "transmission" as const,
  viscosity: "ATF Matic D3",
  approvals: [],
  capacity: "",
  note: "",
  source: "Каталог по модели",
};

test("классы вязкости вычитываются из перечисления", () => {
  assert.deepEqual(viscosityGrades("0W-40 / 5W-40 / 15W-40"), ["0W-40", "5W-40", "15W-40"]);
  assert.deepEqual(viscosityGrades("5W-30"), ["5W-30"]);
  assert.deepEqual(viscosityGrades("ATF Matic D3"), []);
});

test("пересечение хотя бы по одному классу — не спор", () => {
  assert.equal(viscosityConflict("0W-30 / 5W-30", "5W-30"), false);
  assert.equal(viscosityConflict("0W-40 / 5W-40 / 15W-40", "5W-30"), true);
  // Спецжидкости сравнивать нечем — молча ничего не меняем.
  assert.equal(viscosityConflict("ATF Matic D3", "5W-30"), false);
});

test("масло Duster 1.3 TCe берётся по коду мотора, а не по названию модели", () => {
  const result = applyEngineCodeOverride([CATALOG_ENGINE, TRANSMISSION], ["H5H"], {
    fuelType: "gasoline",
    codeSource: "MANN-FILTER",
  });
  assert.ok(result.replaced, "спецификация двигателя должна быть заменена");
  assert.equal(result.replaced?.code, "H5H");
  assert.equal(result.specifications[0].viscosity, "5W-30");
  assert.ok(result.specifications[0].approvals.includes("RN17"));
  // Ответ каталога не выбрасывается: расхождение должно быть видно человеку.
  assert.match(result.specifications[0].note, /0W-40 \/ 5W-40 \/ 15W-40/);
  assert.match(result.specifications[0].note, /MANN-FILTER/);
  // Коробку не трогаем.
  assert.equal(result.specifications[1].viscosity, "ATF Matic D3");
});

test("совпадающая вязкость ничего не меняет", () => {
  const agreed = { ...CATALOG_ENGINE, viscosity: "5W-30" };
  const result = applyEngineCodeOverride([agreed, TRANSMISSION], ["H5H"], { fuelType: "gasoline" });
  assert.equal(result.replaced, null);
  assert.equal(result.specifications[0].source, "Каталог по модели");
});

test("неизвестный код оставляет подбор как был", () => {
  const result = applyEngineCodeOverride([CATALOG_ENGINE], ["ZZZ999"], { fuelType: "gasoline" });
  assert.equal(result.replaced, null);
});

test("дизельная запись не подменяет бензиновую спецификацию", () => {
  // D4FB — дизель Hyundai. Для бензиновой машины он неприменим, даже если код
  // пришёл из каталога по ошибке.
  const result = applyEngineCodeOverride([CATALOG_ENGINE], ["D4FB"], { fuelType: "gasoline" });
  assert.equal(result.replaced, null);
});

test("веер каталога сужается до одной рекомендации из руководства", () => {
  // Так отвечают внешние каталоги на добрую четверть машин: список из семи
  // классов, где нужный где-то внутри. Механику нужно знать, что лить.
  const fanOut = {
    ...CATALOG_ENGINE,
    viscosity: "0W-30 / 0W-40 / 10W-30 / 5W-30 / 5W-40 / 10W-40 / 15W-40",
  };
  const result = applyEngineCodeOverride([fanOut], ["H5H"], { fuelType: "gasoline" });
  assert.equal(result.replaced?.reason, "narrowed");
  assert.equal(result.specifications[0].viscosity, "5W-30");
  assert.match(result.specifications[0].note, /Каталог перечислял 7 класса вязкости/);
});

test("одиночная вязкость каталога, совпавшая с руководством, остаётся нетронутой", () => {
  const single = { ...CATALOG_ENGINE, viscosity: "5W-30" };
  const result = applyEngineCodeOverride([single], ["H5H"], { fuelType: "gasoline" });
  assert.equal(result.replaced, null);
});

test("расхождение с руководством помечается иначе, чем сужение", () => {
  const result = applyEngineCodeOverride([CATALOG_ENGINE], ["H5H"], { fuelType: "gasoline" });
  assert.equal(result.replaced?.reason, "conflict");
  assert.match(result.specifications[0].note, /данные разошлись/);
});
