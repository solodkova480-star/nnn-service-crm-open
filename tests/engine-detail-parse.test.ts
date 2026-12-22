import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDetailDisplacementCc, parseDetailFuel } from "../src/lib/engine-detail-parse.ts";

test("объём из BMW-кода двигателя, когда в названии его нет", () => {
  assert.equal(parseDetailDisplacementCc("xDrive 20 i", "N20 B20 A"), "2000");
  assert.equal(parseDetailDisplacementCc("M 40 i", "N55 B30 A"), "3000");
  assert.equal(parseDetailDisplacementCc("xDrive 20 d", "B47 D20 A"), "2000");
});

test("объём из названия модификации, когда он написан литрами", () => {
  assert.equal(parseDetailDisplacementCc("2.0 TDI", "CZPA"), "2000");
  assert.equal(parseDetailDisplacementCc("1.6 MPI", ""), "1600");
  assert.equal(parseDetailDisplacementCc("1,5 T", "JLH-3G15TD"), "1500");
});

test("объём не выдумывается, когда данных нет", () => {
  assert.equal(parseDetailDisplacementCc("GTS", "M178"), "");
  assert.equal(parseDetailDisplacementCc("", ""), "");
});

test("топливо: BMW-суффиксы d/i и дизельные серии кодов", () => {
  assert.equal(parseDetailFuel("xDrive 20 d", "B47 D20 A"), "diesel");
  assert.equal(parseDetailFuel("xDrive 28 iX", "N20 B20 A"), "gasoline");
  assert.equal(parseDetailFuel("2.0 TDI", ""), "diesel");
  assert.equal(parseDetailFuel("1.4 TSI", ""), "gasoline");
  assert.equal(parseDetailFuel("GTS", "M178"), null);
});
