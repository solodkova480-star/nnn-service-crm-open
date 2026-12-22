import assert from "node:assert/strict";
import test from "node:test";
import {
  displacementForEngineCode,
  engineCodeFitsDisplacement,
  displacementMismatchReason,
  normalizeDisplacementCc,
  ENGINE_SERIES_DISPLACEMENT_CC,
} from "../src/lib/engine-displacement.ts";

/**
 * Код двигателя против объёма из техпаспорта.
 *
 * Случай, с которого всё началось: Toyota Crown Majesta, 4292 см³ в документе,
 * а подбор подставил 1JZ-GE — рядную «шестёрку» 2,5 л. Разница не в бумажке:
 * 1JZ требует около пяти литров масла, 3UZ почти шесть с половиной. Механик
 * доверился подписи и недолил бы полтора литра.
 */

test("двигатель 2,5 л не может стоять на машине с объёмом 4292 см³", () => {
  assert.equal(engineCodeFitsDisplacement("1JZ-GE", 4292), false, "именно эта подмена и случилась у Crown Majesta");
  assert.equal(engineCodeFitsDisplacement("3UZ-FE", 4292), true, "настоящий мотор этой машины");
  assert.match(String(displacementMismatchReason("1JZ-GE", 4292)), /2491 см³.*4292 см³/,
    "отказ должен называть обе цифры — иначе непонятно, чему верить");
});

test("объём определяется по серии, а не по полному коду", () => {
  // Буквы после серии означают впрыск и головку, но не объём.
  for (const code of ["1JZ-GE", "1JZ-GTE", "1JZGE", "1jz-fse"]) {
    assert.equal(displacementForEngineCode(code), 2491, `серия 1JZ — всегда 2491 см³ (${code})`);
  }
  assert.equal(displacementForEngineCode("2JZ-GE"), 2997);
  assert.equal(displacementForEngineCode("3UZ-FE"), 4292);
});

test("берётся самый длинный подходящий префикс, а не первый попавшийся", () => {
  // «4G63» не должен раствориться в более короткой серии.
  assert.equal(displacementForEngineCode("4G63"), 1997);
  assert.equal(displacementForEngineCode("4G64"), 2351);
  assert.equal(displacementForEngineCode("G4KD"), 1998);
  assert.equal(displacementForEngineCode("G4KE"), 2359);
});

test("неизвестный код ничего не ломает: подбор идёт как раньше", () => {
  assert.equal(displacementForEngineCode("ZZZ-99"), null);
  assert.equal(engineCodeFitsDisplacement("ZZZ-99", 1600), true, "чего не знаем — тому не мешаем");
  assert.equal(engineCodeFitsDisplacement("1JZ-GE", undefined), true, "объём не назвали — проверять нечем");
  assert.equal(engineCodeFitsDisplacement("1JZ-GE", 0), true);
  assert.equal(engineCodeFitsDisplacement(undefined, 4292), true);
  assert.equal(displacementMismatchReason("2JZ-GE", 2997), null, "совпало — претензий нет");
});

test("округления каталогов не считаются расхождением", () => {
  // Каталоги пишут то 1998, то 2000, то 1997 — это один и тот же мотор.
  assert.equal(engineCodeFitsDisplacement("1AZ-FE", 2000), true);
  assert.equal(engineCodeFitsDisplacement("4G63", 2000), true);
  assert.equal(engineCodeFitsDisplacement("2AR-FE", 2500), true);
  // А вот вдвое больший объём — уже другой мотор.
  assert.equal(engineCodeFitsDisplacement("1NZ-FE", 2994), false);
});

test("в справочнике нет ошибочных объёмов", () => {
  for (const [series, cc] of Object.entries(ENGINE_SERIES_DISPLACEMENT_CC)) {
    assert.ok(cc >= 600 && cc <= 7000, `${series}: ${cc} см³ — вне разумного для легковой машины`);
    assert.match(series, /^[A-Za-z0-9-]{2,}$/, `${series}: серия записана странно`);
  }
});

test("машины, которые реально ездят по Казахстану, опознаются верно", () => {
  const cases: Array<[string, number, boolean]> = [
    ["2AZ-FE", 2362, true],    // Camry 2.4
    ["2AZ-FE", 4461, false],   // та же Camry, но объём от Land Cruiser
    ["1VD-FTV", 4461, true],   // Land Cruiser 200 дизель
    ["G4FC", 1591, true],      // Rio, Solaris
    ["21129", 1596, true],     // Lada Vesta
    ["BYD472QA", 1498, true],  // BYD
    ["1GR-FE", 3956, true],    // Prado 4.0
    ["1GR-FE", 2694, false],   // Prado 2.7 — это уже 2TR
  ];
  for (const [code, cc, expected] of cases) {
    assert.equal(engineCodeFitsDisplacement(code, cc), expected, `${code} при ${cc} см³`);
  }
});

test("объём, записанный в литрах, подбор не ломает", () => {
  // Поле подписано «см³», но за стойкой пишут так, как говорят: «2.4», «1,5 л».
  // Раньше подбор по VIN принимал это как есть, отправлял в каталоги «2.4»
  // кубических сантиметра и возвращался без единого фильтра — молча, кодом 200.
  assert.equal(normalizeDisplacementCc("2.4"), 2400);
  assert.equal(normalizeDisplacementCc("1,5"), 1500);
  assert.equal(normalizeDisplacementCc("1,5 л"), 1500);
  assert.equal(normalizeDisplacementCc("2362"), 2362);
  assert.equal(normalizeDisplacementCc(2362), 2362);
  assert.equal(normalizeDisplacementCc("2362 см3"), 2362);
  // Ничего не разобрали — отдаём пусто: подбор без объёма честнее подбора по
  // выдуманному.
  assert.equal(normalizeDisplacementCc(""), null);
  assert.equal(normalizeDisplacementCc("нет"), null);
  assert.equal(normalizeDisplacementCc("0"), null);
  assert.equal(normalizeDisplacementCc("99999"), null);
});

test("серия 4A Mitsubishi не путается с Toyota 4A-FE", () => {
  // Pajero Junior H57A 1996: в техпаспорте 1090 см³, мотор 4A31 (1094 см³).
  // Раньше код ловил префикс «4A» от Toyota 4A-FE (1587 см³), и 4A31
  // выбрасывался отовсюду — из масла по коду, ответа ИИ и наддува.
  assert.equal(displacementForEngineCode("4A31"), 1094);
  assert.equal(engineCodeFitsDisplacement("4A31", 1090), true);
  assert.equal(engineCodeFitsDisplacement("4A31", 1587), false);
  assert.equal(displacementForEngineCode("4A30"), 659);
  assert.equal(engineCodeFitsDisplacement("4A30", 659), true);
  assert.equal(engineCodeFitsDisplacement("4A90", 1332), true);
  assert.equal(engineCodeFitsDisplacement("4A92", 1590), true);
  // Toyota 4A-FE по-прежнему 1,6 л.
  assert.equal(displacementForEngineCode("4A-FE"), 1587);
  assert.equal(engineCodeFitsDisplacement("4A-FE", 1090), false);
});
