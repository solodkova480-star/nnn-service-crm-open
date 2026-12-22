import assert from "node:assert/strict";
import test from "node:test";

import { editDistance, findVinNeighbours, isoVinChecksumValid, looksLikeIsoVin } from "../src/lib/vin-similarity.ts";

test("настоящий VIN отличается от номера кузова", () => {
  assert.equal(looksLikeIsoVin("JTNBE46K103012345"), true);
  // I, O и Q в ISO VIN не встречаются — значит это региональный номер.
  assert.equal(looksLikeIsoVin("JTNBE46K1O3012345"), false);
  assert.equal(looksLikeIsoVin("ACV40-1234567"), false);
});

test("контрольный разряд ловит опечатку в семнадцатизначном VIN", () => {
  // Эталон из документации SAE/ISO: контрольный разряд X.
  assert.equal(isoVinChecksumValid("1M8GDM9A9KP049568"), true);
  // Тот же VIN с испорченным знаком уже не сходится.
  assert.equal(isoVinChecksumValid("1M8GDM9AXKP042940"), false);
  // Номер кузова проверять нечем — и притворяться, что проверили, нельзя.
  assert.equal(isoVinChecksumValid("ACV40-1234567"), false);
});

test("расстояние между строками считается честно", () => {
  assert.equal(editDistance("ABC", "ABC"), 0);
  assert.equal(editDistance("ABC", "ABD"), 1);
  assert.equal(editDistance("ABC", "AB"), 1);
  assert.equal(editDistance("", "ABC"), 3);
});

test("опечатка в одном знаке VIN опознаётся как та же машина", () => {
  const existing = [
    { id: 1, identifierKey: "JTNBE46K103012345", plate: "777 ABC 02" },
    { id: 2, identifierKey: "WVGZZZ5NZJW000016", plate: "123 XYZ 05" },
  ];
  // O вместо нуля — классический промах при наборе руками.
  const neighbours = findVinNeighbours({ identifierKey: "JTNBE46K1O3012345", plate: "777 ABC 03" }, existing);
  assert.equal(neighbours.length, 1);
  assert.equal(neighbours[0].id, 1);
  assert.equal(neighbours[0].reason, "vin");
});

test("тот же госномер важнее похожести VIN", () => {
  const existing = [{ id: 7, identifierKey: "SOMETHINGELSE1234", plate: "CL 298 234" }];
  const neighbours = findVinNeighbours({ identifierKey: "COMPLETELYOTHER99", plate: "CL298234" }, existing);
  assert.equal(neighbours.length, 1);
  assert.equal(neighbours[0].reason, "plate");
  assert.equal(neighbours[0].distance, 0);
});

test("разные машины не слипаются", () => {
  const existing = [
    { id: 1, identifierKey: "JTNBE46K103012345", plate: "777 ABC 02" },
    { id: 2, identifierKey: "WVGZZZ5NZJW000016", plate: "123 XYZ 05" },
  ];
  assert.deepEqual(findVinNeighbours({ identifierKey: "KMHD84LF2HU000008", plate: "500 QQQ 01" }, existing), []);
  // Тот же самый VIN — это не «похожая машина», а она сама: её находят раньше.
  assert.deepEqual(findVinNeighbours({ identifierKey: "JTNBE46K103012345", plate: "777 ABC 02" }, existing), []);
});
