import assert from "node:assert/strict";
import test from "node:test";
import { BRAND_PATTERN } from "../src/lib/brand-scrub.ts";
import { CATALOG_SOURCE, displayNote, displaySource, displaySourceUrl, displaySpecification } from "../src/lib/display-source.ts";

/**
 * Старые заказы и кэш подбора хранят подпись и ссылки чужого каталога масел.
 * На экранах механика, владельца (/vin-lookup) и в ответах API они должны
 * выглядеть как «Каталог NNN Service» и без ссылки на чужой сайт.
 */

test("displaySource: подпись, начатая с имени каталога, целиком становится «Каталог NNN Service»", () => {
  assert.equal(CATALOG_SOURCE, "Каталог NNN Service");
  for (const stored of [
    "RAVENOL Oil Finder",
    "RAVENOL",
    "RAVENOL legacy Oil Finder",
    "RAVENOL Oil Finder (oilguide.ravenol.de), карточка BYD → Han (2022-) → «Han DM-i (2024- )»: компонент Engine, code «BYD472ZQB»",
    "oilguide.ravenol.de",
    "https://podbor.ravenol.ru/catalog/toyota",
    "  RAVENOL Oil Finder  ",
    "Равенол",
  ]) {
    assert.equal(displaySource(stored), CATALOG_SOURCE, stored);
  }
});

test("displaySource: внутри составной подписи меняется только имя каталога", () => {
  const shown = displaySource("Honda Archive + RAVENOL legacy Oil Finder");
  assert.equal(shown, "Honda Archive + каталог NNN Service");
  assert.equal(displaySource("каталог RAVENOL Oil Finder"), CATALOG_SOURCE);
  for (const value of [shown, displaySource("Справочник двигателя: то же подтверждает RAVENOL Oil Finder")]) {
    assert.equal(BRAND_PATTERN.test(value), false, value);
  }
});

test("displaySource: чужие источники без этого имени не трогаются", () => {
  assert.equal(displaySource("Olyslager (Motul Oil Advisor) · Camry"), "Olyslager (Motul Oil Advisor) · Camry");
  assert.equal(displaySource("Ручной выбор менеджера"), "Ручной выбор менеджера");
  assert.equal(displaySource("SCT"), "SCT");
  assert.equal(displaySource(""), "");
  assert.equal(displaySource(null), "");
  assert.equal(displaySource(undefined), "");
});

test("displaySourceUrl: сайты каталога и старый прокси не рисуются ссылкой", () => {
  for (const url of [
    "https://oilguide.ravenol.de/?selectedType=d0a6ad951b26246a",
    "https://podbor.ravenol.ru/catalog/toyota/camry",
    "https://ws.ravenol.su/uploads/models/2326.png",
    "https://www.ravenol.de/en/product/ravenol-dfe",
    "HTTPS://OILGUIDE.RAVENOL.DE/",
    "/api/ravenol/podbor/image?src=abc",
    "api/ravenol",
  ]) {
    assert.equal(displaySourceUrl(url), null, url);
  }
});

test("displaySourceUrl: нормальная ссылка остаётся, мусор и не-http отсекаются", () => {
  assert.equal(displaySourceUrl("https://www.motul.com/kz/ru/lubricants"), "https://www.motul.com/kz/ru/lubricants");
  assert.equal(displaySourceUrl("  http://toyota-club.net/files/faq/fluids.htm  "), "http://toyota-club.net/files/faq/fluids.htm");
  assert.equal(displaySourceUrl("javascript:alert(1)"), null);
  assert.equal(displaySourceUrl("не ссылка"), null);
  assert.equal(displaySourceUrl(""), null);
  assert.equal(displaySourceUrl(null), null);
  assert.equal(displaySourceUrl(undefined), null);
});

test("displayNote: пояснение справочника без имени каталога", () => {
  const note = displayNote("ВАЖНО: RAVENOL Oil Finder на «Lada 2121» отдаёт 6 л — это с фильтром");
  assert.equal(BRAND_PATTERN.test(note), false, note);
  assert.match(note, /NNN Service/);
  assert.match(note, /6 л — это с фильтром$/);
  assert.equal(displayNote("Объём с фильтром"), "Объём с фильтром");
  assert.equal(displayNote(null), "");
});

test("displaySpecification: чистит подпись, ссылку, пояснение и допуски, остальное не трогает", () => {
  const stored = {
    component: "Двигатель",
    system: "engine" as const,
    viscosity: "0W-20",
    approvals: ["API SP", "RAVENOL DFE SAE 0W-20"],
    capacity: "4 л",
    note: "каталог RAVENOL указывает 4 л с фильтром",
    source: "RAVENOL Oil Finder (oilguide.ravenol.de), карточка BYD → Han",
    sourceUrl: "https://oilguide.ravenol.de/?selectedType=d0a6ad951b26246a",
  };
  const shown = displaySpecification(stored);
  assert.equal(shown.source, CATALOG_SOURCE);
  assert.equal(shown.sourceUrl, "");
  assert.equal(shown.viscosity, "0W-20");
  assert.equal(shown.capacity, "4 л");
  assert.equal(shown.component, "Двигатель");
  assert.equal(shown.system, "engine");
  assert.deepEqual(shown.approvals, ["API SP", "SAE 0W-20"]);
  for (const text of [shown.note, ...shown.approvals, shown.source]) assert.equal(BRAND_PATTERN.test(text), false, text);
  // Исходник не мутирует: тот же объект может жить в кэше.
  assert.equal(stored.sourceUrl, "https://oilguide.ravenol.de/?selectedType=d0a6ad951b26246a");
});

test("displaySpecification: товары-примеры каталога — вязкость и допуски без бренда, артикула и ссылки", () => {
  const shown = displaySpecification({
    viscosity: "5W-30",
    approvals: ["API SL"],
    referenceProducts: [
      { code: "RAVENOL-FO-5W30", name: "RAVENOL FO 5W-30", viscosity: "5W-30", standards: ["API SL"], sourceUrl: "https://podbor.ravenol.ru/honda/inspire" },
      { code: "1111", name: "DFE 0W-20", viscosity: "0W-20", standards: ["API SP", "ILSAC GF-6A"], sourceUrl: "https://www.ravenol.de/en/product/dfe" },
      { code: "MOTUL-8100", name: "Motul 8100 X-clean 5W-30", viscosity: "5W-30", standards: ["ACEA C3"], sourceUrl: "https://www.motul.com/x" },
    ],
  });
  assert.deepEqual(shown.referenceProducts, [
    { code: "", name: "5W-30 · API SL", viscosity: "5W-30", standards: ["API SL"] },
    { code: "", name: "0W-20 · API SP · ILSAC GF-6A", viscosity: "0W-20", standards: ["API SP", "ILSAC GF-6A"] },
    { code: "MOTUL-8100", name: "Motul 8100 X-clean 5W-30", viscosity: "5W-30", standards: ["ACEA C3"], sourceUrl: "https://www.motul.com/x" },
  ]);
  assert.equal(BRAND_PATTERN.test(JSON.stringify(shown)), false);
});

test("displaySpecification: поля, которых не было, не появляются; чистая ссылка сохраняется", () => {
  const shown = displaySpecification({ viscosity: "5W-30", approvals: [] as string[], note: "", source: "Olyslager", sourceUrl: "https://www.motul.com/x" });
  assert.deepEqual(shown, { viscosity: "5W-30", approvals: [], note: "", source: "Olyslager", sourceUrl: "https://www.motul.com/x" });
  const partial: { viscosity: string; source?: string; sourceUrl?: string } = { viscosity: "CVT" };
  assert.deepEqual(displaySpecification(partial), { viscosity: "CVT" });
});
