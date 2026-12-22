import assert from "node:assert/strict";
import test from "node:test";

import { pageWindow } from "../src/lib/page-window.ts";

/** Листалка накладной (07.11.2026): 22 страницы не разъезжаются в два ряда кнопок. */

test("до 9 страниц — все номера", () => {
  assert.deepEqual(pageWindow(0, 1), [0]);
  assert.deepEqual(pageWindow(4, 9), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test("больше 9 — первая, последняя и по две вокруг открытой, разрывы «…»", () => {
  assert.deepEqual(pageWindow(0, 22), [0, 1, 2, "gap", 21]);
  assert.deepEqual(pageWindow(10, 22), [0, "gap", 8, 9, 10, 11, 12, "gap", 21]);
  assert.deepEqual(pageWindow(21, 22), [0, "gap", 19, 20, 21]);
  assert.deepEqual(pageWindow(3, 22), [0, 1, 2, 3, 4, 5, "gap", 21], "соседняя с первой — без разрыва");
});
