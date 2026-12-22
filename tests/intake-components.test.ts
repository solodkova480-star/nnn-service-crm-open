import assert from "node:assert/strict";
import test from "node:test";

import { compareOil } from "../src/lib/catalog-compare.ts";
import type { RavenolCardUnit } from "../src/lib/ravenol-card.ts";
import {
  addLitresText, capacityUsable, cleanLitresTyping, filterConfidenceText, fluidTypeLabel, fluidTypeLabels, formatLitresText, formatYears,
  isMainCapacity, matchesOilQuery, missingText, nextRadioIndex, oilCountText, oilMatchTone, oilStockCountText, parseLitresText,
  partPhotoUrl, ravenolModelLine, ravenolProductsLine, sameLitres, stockFilteredOilRows, visibleOilRows,
} from "../src/components/intake/intake-format.ts";

/**
 * Чистые функции нового экрана приёмки. Главное, что здесь проверяется, —
 * отсутствие запретов: литраж любой (ноль, 0,3 л долива, 200 л бочки),
 * несовпадение масла — янтарная подсказка, а не отказ, выбранное масло не
 * пропадает из списка.
 */

test("литраж: запятая и точка, без min/max", () => {
  assert.equal(parseLitresText("4,4"), 4.4);
  assert.equal(parseLitresText("4.4"), 4.4);
  assert.equal(parseLitresText(" 4,40 л"), 4.4);
  assert.equal(parseLitresText("0,3"), 0.3, "долив меньше 100 мл раньше не пускал — теперь это просто число");
  assert.equal(parseLitresText("200"), 200, "бочка целиком — тоже просто число, диапазон проверит сервер");
  assert.equal(parseLitresText("0"), 0);
  assert.equal(parseLitresText(",5"), 0.5);
  assert.equal(parseLitresText("5,"), 5);
  assert.equal(parseLitresText(""), null);
  assert.equal(parseLitresText("abc"), null);
  assert.equal(parseLitresText("4,4,4"), null);
  // Тот же разбор, что у стойки (volumeInputToMl): целое больше 200 — миллилитры по-старому.
  assert.equal(parseLitresText("4400"), 4.4, "«4400» — это 4,4 л, как понимает стойка");
  assert.equal(parseLitresText("201"), 0.201);
  assert.equal(parseLitresText("4400,5"), 4400.5, "с запятой — всегда литры");
});

test("литраж: в поле — с запятой и без хвостов", () => {
  assert.equal(formatLitresText(4.4), "4,4");
  assert.equal(formatLitresText(5), "5");
  assert.equal(formatLitresText(4.256), "4,26");
  assert.equal(formatLitresText(0.1 + 0.2), "0,3");
  assert.equal(formatLitresText(Number.NaN), "");
});

test("«+0,5» работает и с пустого поля, и без плавающих хвостов", () => {
  assert.equal(addLitresText("4,4", 0.5), "4,9");
  assert.equal(addLitresText("", 0.5), "0,5");
  assert.equal(addLitresText("4.9", 0.5), "5,4");
  assert.equal(addLitresText("0,2", -0.5), "0", "в минус не уходим");
  assert.equal(addLitresText("4400", 0.5), "4,9", "«4400» по-старому + 0,5 — это 4,9 л, а не 4400,5");
});

test("пока печатают: цифры и один разделитель", () => {
  assert.equal(cleanLitresTyping("4,4 л"), "4,4");
  assert.equal(cleanLitresTyping("4.4"), "4.4", "точку не подменяем — человек видит, что набрал");
  assert.equal(cleanLitresTyping("4,4,4"), "4,44");
  assert.equal(cleanLitresTyping("abc"), "");
  assert.equal(cleanLitresTyping("-5"), "5");
});

test("подсветка быстрой кнопки: тот же литраж в любом написании", () => {
  assert.equal(sameLitres("4,4", 4.4), true);
  assert.equal(sameLitres("4.40", 4.4), true);
  assert.equal(sameLitres("4,5", 4.4), false);
  assert.equal(sameLitres("", 4.4), false);
  assert.equal(sameLitres("4400", 4.4), true, "быстрая кнопка подсвечена и при литраже в миллилитрах");
});

test("поиск масла: вязкость и допуск в любом написании", () => {
  const oil = { name: "United Oil Ultra 0W-20", viscosity: "0W-20", approvals: "API SP; ILSAC GF-6A; API SN/CF" };
  assert.equal(matchesOilQuery(oil, ""), true);
  assert.equal(matchesOilQuery(oil, "0w20"), true);
  assert.equal(matchesOilQuery(oil, "0W 20"), true);
  assert.equal(matchesOilQuery(oil, "united 0w-20"), true);
  assert.equal(matchesOilQuery(oil, "gf-6a"), true);
  assert.equal(matchesOilQuery(oil, "sn/cf"), true);
  assert.equal(matchesOilQuery(oil, "5w30"), false);
  assert.equal(matchesOilQuery(oil, "united 5w30"), false, "каждое слово запроса должно найтись");
});

test("список масел: первые 12, а выбранное видно всегда", () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({ product: { id: index + 1 } }));
  assert.equal(visibleOilRows(rows, null, false).length, 12);
  assert.equal(visibleOilRows(rows, 5, false).length, 12);
  const withSelected = visibleOilRows(rows, 25, false);
  assert.equal(withSelected.length, 13);
  assert.equal(withSelected.at(-1)?.product.id, 25);
  assert.equal(visibleOilRows(rows, 25, true).length, 30);
  assert.equal(visibleOilRows(rows.slice(0, 5), 99, false).length, 5);
});

test("список масел синхронен со складом: без остатка скрыто, выбранное видно, весь каталог — по кнопке", () => {
  const rows = [
    { product: { id: 1, inStock: true } },
    { product: { id: 2, inStock: false } },
    { product: { id: 3, inStock: true } },
    { product: { id: 4, inStock: false } },
  ];
  assert.deepEqual(stockFilteredOilRows(rows, true, null).map((row) => row.product.id), [1, 3]);
  assert.deepEqual(stockFilteredOilRows(rows, true, 4).map((row) => row.product.id), [1, 3, 4], "выбранное без остатка не пропадает");
  assert.equal(stockFilteredOilRows(rows, false, null).length, 4);
  // Наличие не передано — показываем всё, как раньше.
  assert.equal(stockFilteredOilRows([{ product: { id: 9 } }], true, null).length, 1);
  assert.equal(oilStockCountText(12, 5, 12, ""), "на складе 12 · подходят 5");
  assert.equal(oilStockCountText(12, 5, 2, "kroon"), "найдено 2 на складе");
});

test("счётчик: подходят/всего, при поиске — найдено", () => {
  assert.equal(oilCountText(14, 2, 14, ""), "подходят 2 · всего 14");
  assert.equal(oilCountText(14, 2, 3, "divinol"), "найдено 3 из 14");
  assert.equal(oilCountText(14, 2, 14, "   "), "подходят 2 · всего 14");
});

test("цвет подписи: несовпадение янтарное, а не запрет", () => {
  const requirement = { viscosities: ["0W-20", "5W-30"], approvals: ["API SP"] };
  const fits = compareOil({ id: 1, name: "United 0W-20", viscosity: "0W-20", approvals: "API SP" }, requirement);
  const other = compareOil({ id: 2, name: "Eurolub 10W-40", viscosity: "10W-40", approvals: "API SN" }, requirement);
  const unknown = compareOil({ id: 3, name: "Kroon 5W-30", viscosity: "5W-30", approvals: "" }, { viscosities: [], approvals: [] });
  assert.equal(oilMatchTone(fits), "match");
  assert.equal(oilMatchTone(other), "differs");
  assert.equal(oilMatchTone(unknown), "unknown");
});

test("клавиатура радио-группы: по кругу, Home/End, чужие клавиши не трогаем", () => {
  assert.equal(nextRadioIndex(0, "ArrowDown", 3), 1);
  assert.equal(nextRadioIndex(2, "ArrowDown", 3), 0);
  assert.equal(nextRadioIndex(0, "ArrowUp", 3), 2);
  assert.equal(nextRadioIndex(1, "ArrowLeft", 3), 0);
  assert.equal(nextRadioIndex(1, "ArrowRight", 3), 2);
  assert.equal(nextRadioIndex(-1, "ArrowDown", 3), 0);
  assert.equal(nextRadioIndex(-1, "ArrowUp", 3), 2);
  assert.equal(nextRadioIndex(1, "Home", 3), 0);
  assert.equal(nextRadioIndex(1, "End", 3), 2);
  assert.equal(nextRadioIndex(1, "Enter", 3), null);
  assert.equal(nextRadioIndex(0, "ArrowDown", 0), null);
});

test("«Не хватает» над кнопкой", () => {
  assert.equal(missingText(["госномер", " масло "]), "Не хватает: госномер, масло");
  assert.equal(missingText([]), "");
  assert.equal(missingText(undefined), "");
  assert.equal(missingText(["", "  "]), "");
});

test("фото фильтра: артикул и бренд в адресе", () => {
  assert.equal(partPhotoUrl("SH 4031 P"), "/api/parts/photo?code=SH+4031+P");
  assert.equal(partPhotoUrl(" W 712/95 ", "MANN-FILTER"), "/api/parts/photo?code=W+712%2F95&brand=MANN-FILTER");
  assert.equal(partPhotoUrl("SB 2145", "  "), "/api/parts/photo?code=SB+2145");
  assert.equal(new URLSearchParams(partPhotoUrl("W 712/95", "MANN").split("?")[1]).get("code"), "W 712/95");
});

test("уверенность фильтра словами", () => {
  assert.equal(filterConfidenceText("exact"), "точно подходит");
  assert.equal(filterConfidenceText("catalog"), "по модели — сверьте размер");
  assert.equal(filterConfidenceText("со слов клиента"), "со слов клиента");
});

test("годы и модель каталога без повтора", () => {
  assert.equal(formatYears("2012 - 2018"), "2012–2018");
  assert.equal(ravenolModelLine({ model: "Camry, XV50 (2012-2018)", years: "2012 - 2018" }), "Camry, XV50 (2012–2018)");
  assert.equal(ravenolModelLine({ model: "Camry, XV50", years: "2012 - 2018" }), "Camry, XV50 · 2012–2018");
  assert.equal(ravenolModelLine({ model: "Camry, XV50", years: "" }), "Camry, XV50");
  assert.equal(ravenolModelLine({ model: "", years: "2012 - 2018" }), "2012–2018");
});

function unit(partial: Partial<RavenolCardUnit>): RavenolCardUnit {
  return {
    kind: "engine", title: "Двигатель", code: "2AR-FE", capacities: [], serviceFillLitres: null,
    intervals: [], viscosities: [], fluidTypes: [], products: [], standards: [], ...partial,
  };
}

test("главный объём: сервисная у мотора, «Объём» у коробки, фильтр — не литраж", () => {
  const service = { label: "Сервисная заправка", litres: 4.4, text: "4,4 л" };
  const dry = { label: "Сухая заправка", litres: 5.3, text: "5,3 л" };
  const filter = { label: "Фильтр", litres: 0.4, text: "0,4 л" };
  const engine = unit({ capacities: [service, dry, filter], serviceFillLitres: 4.4 });
  assert.equal(isMainCapacity(engine, service), true);
  assert.equal(isMainCapacity(engine, dry), false);
  assert.equal(isMainCapacity(engine, filter), false);

  const volume = { label: "Объём", litres: 6.5, text: "6,5 л" };
  const gearbox = unit({ kind: "transmission", title: "АКПП", code: "U760E", capacities: [volume] });
  assert.equal(isMainCapacity(gearbox, volume), true);

  const coolantVolume = { label: "Объём", litres: 6.9, text: "6,9–7,3 л" };
  const coolant = unit({ kind: "coolant", title: "Охлаждение", code: "", capacities: [coolantVolume], serviceFillLitres: 6.9 });
  assert.equal(isMainCapacity(coolant, coolantVolume), true);

  assert.equal(capacityUsable(service), true);
  assert.equal(capacityUsable(dry), true, "сухую тоже можно подставить — решает менеджер");
  assert.equal(capacityUsable(filter), false);
  assert.equal(capacityUsable({ label: "Объём", litres: null, text: "см. руководство" }), false);
});

test("рекомендуемые масла одной строкой: вязкости и допуски без бренда, названий и артикулов", () => {
  const line = ravenolProductsLine(unit({
    products: [
      { code: "1111103-004", name: "RAVENOL DFE SAE 0W-20", viscosity: "0W-20", standards: ["API SP", "ILSAC GF-6A"] },
      { code: "1111102-004", name: "RAVENOL EFS", viscosity: "5W-16", standards: ["API SP"] },
      { code: "1111103-004", name: "RAVENOL DFE SAE 0W-20", viscosity: "0W-20", standards: ["API SP", "ILSAC GF-6A"] },
      { code: "3333", name: "", viscosity: "", standards: [] },
    ],
  }));
  assert.equal(line, "Рекомендуемые масла: 0W-20, 5W-16 · API SP · ILSAC GF-6A");
  for (const hidden of ["RAVENOL", "DFE", "EFS", "1111103", "3333"]) assert.ok(!line.includes(hidden), hidden);
  // Общий список допусков узла тоже идёт в строку; строка с именем каталога — нет.
  assert.equal(
    ravenolProductsLine(unit({ standards: ["Toyota WS", "RAVENOL ATF T-WS Lifetime"], products: [{ code: "1211106", name: "RAVENOL ATF T-WS Lifetime", viscosity: "", standards: ["Toyota WS"] }] })),
    "Классы и допуски: Toyota WS",
  );
  assert.equal(ravenolProductsLine(unit({ products: [] })), "");
  assert.equal(ravenolProductsLine(unit({ products: [{ code: "3333", name: "RAVENOL X", viscosity: "", standards: [] }] })), "");
});

test("тип жидкости узла подписью: общий допуск вместо линейки товара", () => {
  assert.equal(fluidTypeLabel("ATF T-WS"), "ATF · Toyota WS");
  assert.equal(fluidTypeLabel("ATF Type Z1"), "ATF · Honda Z1");
  assert.equal(fluidTypeLabel("ATF 8HP"), "ATF · ZF 8HP");
  assert.equal(fluidTypeLabel("OTC C12+"), "Антифриз · C12+");
  assert.equal(fluidTypeLabel("ETC C12evo"), "Антифриз · C12evo");
  assert.equal(fluidTypeLabel("CVTF NS-2"), "CVT · NS-2");
  assert.equal(fluidTypeLabel("CVTF"), "CVT");
  assert.equal(fluidTypeLabel("DOT 4"), "DOT 4");
  assert.equal(fluidTypeLabel("PSF"), "PSF");
  assert.equal(fluidTypeLabel("RAVENOL ATF Dexron VI"), "ATF · Dexron VI");
  // Повторный прогон ничего не портит: сервер может уже отдать готовую подпись.
  assert.equal(fluidTypeLabel("ATF · Toyota WS"), "ATF · Toyota WS");
  assert.equal(fluidTypeLabel("Антифриз · C12+"), "Антифриз · C12+");
  assert.deepEqual(fluidTypeLabels(unit({ fluidTypes: ["OTC C12+", "Антифриз · C12+", "ATF T-WS"] })), ["Антифриз · C12+", "ATF · Toyota WS"]);
});
