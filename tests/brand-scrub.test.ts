import assert from "node:assert/strict";
import test from "node:test";
import { BRAND_PATTERN, scrubBrand } from "../src/lib/brand-scrub.ts";

/**
 * Имя внешнего каталога масел не должно доходить до экрана: сервер отдаёт
 * нейтральные тексты, а scrubBrand — страховка для того, что проскочило
 * (ответ ИИ, пояснение подборщика, старый кэш и черновики стойки).
 */

const cases: Array<[string, string]> = [
  ["RAVENOL Oil Finder", "Каталог NNN Service"],
  ["RAVENOL legacy Oil Finder", "Каталог NNN Service"],
  ["RAVENOL Oil Finder (oilguide.ravenol.de), карточка BYD → Han", "Каталог NNN Service, карточка BYD → Han"],
  ["RAVENOL не ответил за 20 с", "Каталог NNN Service не ответил за 20 с"],
  ["Источник: RAVENOL Oil Finder", "Источник: каталог NNN Service"],
  ["Подбор RAVENOL · информация", "Подбор NNN Service · информация"],
  ["Модификация выбрана в подборщике RAVENOL: Camry 2.5", "Модификация выбрана в каталоге NNN Service: Camry 2.5"],
  ["Официальный справочник RAVENOL", "Официальный каталог NNN Service"],
  ["У RAVENOL нет моделей этой марки", "В каталоге NNN Service нет моделей этой марки"],
  ["Масло подобрано по RAVENOL", "Масло подобрано по каталогу NNN Service"],
  ["ни у Olyslager, ни у RAVENOL", "ни у Olyslager, ни в каталоге NNN Service"],
  ["Ниже — строки каталога RAVENOL", "Ниже — строки каталога NNN Service"],
  ["откройте поиск на podbor.ravenol.ru.", "откройте поиск в каталоге NNN Service."],
  ["Смотрите https://oilguide.ravenol.de/?selectedType=d0a6ad951b26246a", "Смотрите каталог NNN Service"],
  ["Картинка с ws.ravenol.su/uploads/models/2326.png", "Картинка с каталога NNN Service"],
  ["Выбрана модификация в списке Oil Finder", "Выбрана модификация в списке NNN Service"],
  ["Равенол не ответил", "Каталог NNN Service не ответил"],
  ["нашлись масла: RAVENOL VMP SAE 5W-30, RAVENOL DFE 0W-20", "нашлись масла: SAE 5W-30, DFE 0W-20"],
  ["Модификация определена по VIN: так указывает ravenol.", "Модификация определена по VIN: так указывает NNN Service."],
];

for (const [input, expected] of cases) {
  test(`scrubBrand: «${input}»`, () => {
    const output = scrubBrand(input);
    assert.equal(output, expected);
    assert.equal(BRAND_PATTERN.test(output), false, output);
  });
}

test("scrubBrand не трогает текст без бренда и пустые значения", () => {
  const plain = "Каталог NNN Service не ответил — выбирайте масло по своему опыту.";
  assert.equal(scrubBrand(plain), plain);
  assert.equal(scrubBrand("  SCT: 0W-20 · API SP  "), "  SCT: 0W-20 · API SP  ");
  assert.equal(scrubBrand(null), "");
  assert.equal(scrubBrand(undefined), "");
  assert.equal(scrubBrand(""), "");
});

test("BRAND_PATTERN без флага g — повторный test() не врёт", () => {
  assert.equal(BRAND_PATTERN.global, false);
  assert.equal(BRAND_PATTERN.test("RAVENOL"), true);
  assert.equal(BRAND_PATTERN.test("RAVENOL"), true);
  assert.equal(BRAND_PATTERN.test("oilguide.ravenol.de"), true);
  assert.equal(BRAND_PATTERN.test("Oil Finder"), true);
  assert.equal(BRAND_PATTERN.test("Каталог NNN Service"), false);
});
