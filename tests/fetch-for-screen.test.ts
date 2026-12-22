import assert from "node:assert/strict";
import test from "node:test";

import { fetchForScreen } from "../src/lib/http-timeout.ts";

/**
 * Вкладка при первом открытии делает один запрос, и кратковременный сбой
 * (503 от базы, обрыв связи) превращался в пустой экран. fetchForScreen
 * молча повторяет один раз — но только сбой связи и 5xx.
 */
function mockFetch(answers: Array<number | "network">) {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const next = answers.shift();
    if (next === "network" || next === undefined) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ ok: next < 400 }), { status: next });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("503, потом 200 — экран получает данные со второго раза", async () => {
  const mock = mockFetch([503, 200]);
  try {
    const response = await fetchForScreen("/api/storage", {}, 1);
    assert.equal(response.status, 200);
    assert.equal(mock.calls.length, 2);
  } finally { mock.restore(); }
});

test("обрыв связи, потом 200 — тоже повтор", async () => {
  const mock = mockFetch(["network", 200]);
  try {
    const response = await fetchForScreen("/api/storage", {}, 1);
    assert.equal(response.status, 200);
    assert.equal(mock.calls.length, 2);
  } finally { mock.restore(); }
});

test("401 и 4xx не повторяются: вход истёк или ошибка запроса — сразу как есть", async () => {
  for (const status of [401, 400, 409]) {
    const mock = mockFetch([status, 200]);
    try {
      const response = await fetchForScreen("/api/storage", {}, 1);
      assert.equal(response.status, status);
      assert.equal(mock.calls.length, 1, `статус ${status} не повторяется`);
    } finally { mock.restore(); }
  }
});

test("два сбоя подряд — второй ответ уходит наружу, третьего захода нет", async () => {
  const mock = mockFetch([503, 503, 200]);
  try {
    const response = await fetchForScreen("/api/storage", {}, 1);
    assert.equal(response.status, 503);
    assert.equal(mock.calls.length, 2);
  } finally { mock.restore(); }
});
