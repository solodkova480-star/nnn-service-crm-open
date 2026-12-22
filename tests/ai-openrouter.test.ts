import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * ИИ-подбор при выключенном OpenRouter (аудит 30.09, F06 · R8 · HTTP-16).
 *
 * 402 (кончился баланс), 401 (отозван ключ), 429 (лимит) — не «номеров нет», а
 * «ИИ недоступен». Такой сбой не ложится в память подбора (раньше — на 60
 * дней), а владелец получает запись в «Ошибках системы» не чаще раза в час.
 * Запуск: node --test --experimental-strip-types tests/ai-openrouter.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-ai-openrouter-")), "ai.db");
process.env.DATABASE_PATH = databaseFile;
process.env.OPENROUTER_API_KEY = "test-openrouter-key";
delete process.env.WAPPI_PROFILE_ID;
delete process.env.WAPPI_API_TOKEN;
delete process.env.SENTRY_DSN;

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.resolve(`src/${target}`)).href;
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../src/lib/db.ts");
const openRouter = await import("../src/lib/ai-openrouter.server.ts");
const { lookupOemFiltersByAi, findOemFiltersByAi } = await import("../src/lib/ai-filters.server.ts");
const { askOilByAiSearch } = await import("../src/lib/ai-oil.server.ts");
const { ensureErrorSchema } = await import("../src/lib/error-monitor.server.ts");

const db = getDb();
await ensureErrorSchema(db);

type Call = { url: string; body: string };
let calls: Call[] = [];
let reply: () => Response = () => new Response("{}", { status: 500 });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  calls.push({ url: String(input), body: String(init?.body ?? "") });
  return reply();
}) as typeof fetch;

const answer = (content: string) => () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "content-type": "application/json" } });
const status = (code: number) => () => new Response(JSON.stringify({ error: { code, message: "test" } }), { status: code });

const query = { make: "Kia", model: "Seltos", year: "2021", engineDisplacementCc: "1497", engineCodes: ["G4FL"], vin: "LJD0AA29X00000001" };
const goodFilters = JSON.stringify({
  found: true,
  filters: { oil: [{ oem: "26350-2M000", note: "картридж", sourceUrl: "https://www.kia.com/cn/parts" }], air: [], cabin: [], transmission: [] },
});

async function alarms() {
  return db.prepare("SELECT scope, message FROM system_errors WHERE scope = ? ORDER BY id").all<{ scope: string; message: string }>(openRouter.OPENROUTER_ALARM_SCOPE);
}

async function waitForAlarms(count: number) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if ((await alarms()).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const quietConsole = <T>(run: () => Promise<T>) => async () => {
  const saved = { log: console.log, error: console.error, warn: console.warn };
  console.log = () => undefined;
  console.error = () => undefined;
  console.warn = () => undefined;
  try {
    return await run();
  } finally {
    Object.assign(console, saved);
  }
};

beforeEach(async () => {
  calls = [];
  // Обе памяти троттлинга — инстанса и монитора ошибок — между тестами с нуля.
  delete (globalThis as { openRouterAlarmAt?: number }).openRouterAlarmAt;
  (globalThis as { errorThrottleAt?: Map<string, number> }).errorThrottleAt?.clear();
  await db.prepare("DELETE FROM system_errors").run();
  await db.prepare("DELETE FROM ai_filter_facts").run().catch(() => undefined);
});

test("401/402/429 — сбой доступа, остальное — разовый сбой", () => {
  assert.equal(openRouter.classifyOpenRouterStatus(402), "billing");
  assert.equal(openRouter.classifyOpenRouterStatus(401), "auth");
  assert.equal(openRouter.classifyOpenRouterStatus(429), "rate_limit");
  assert.equal(openRouter.classifyOpenRouterStatus(403), "http", "403 — отказ по одному запросу, не выключенный ключ");
  assert.equal(openRouter.classifyOpenRouterStatus(500), "http");
  for (const failure of ["billing", "auth", "rate_limit"] as const) {
    assert.equal(openRouter.isOpenRouterAccessFailure(failure), true, failure);
    assert.match(openRouter.aiUnavailableMessage(failure), /^ИИ недоступен/, failure);
  }
  assert.match(openRouter.aiUnavailableMessage("billing"), /баланс/);
  assert.equal(openRouter.isOpenRouterAccessFailure("timeout"), false);
});

test("402: ответ со статусом, тревога владельцу одна на час, 500 тревоги не поднимает", quietConsole(async () => {
  reply = status(402);
  const first = await openRouter.requestOpenRouter("вопрос", { logTag: "тест" });
  assert.deepEqual(first, { ok: false, failure: "billing", status: 402 });
  await waitForAlarms(1);
  const rows = await alarms();
  assert.equal(rows.length, 1);
  assert.match(rows[0].message, /закончился баланс/);
  assert.match(rows[0].message, /openrouter\.ai/);

  const second = await openRouter.requestOpenRouter("вопрос", { logTag: "тест" });
  assert.equal(second.ok, false);
  assert.equal(await openRouter.reportOpenRouterStatus(429, "тест"), false, "в пределах часа — без повтора");
  assert.equal(await openRouter.reportOpenRouterStatus(500, "тест"), false, "разовая ошибка источника — не тревога");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await alarms()).length, 1);
}));

test("тревога не дублируется между инстансами: второй смотрит в базу", quietConsole(async () => {
  assert.equal(await openRouter.reportOpenRouterStatus(401, "тест"), true);
  // Другой инстанс: своей памяти о тревоге у него нет, но строка за последний час в базе есть.
  delete (globalThis as { openRouterAlarmAt?: number }).openRouterAlarmAt;
  (globalThis as { errorThrottleAt?: Map<string, number> }).errorThrottleAt?.clear();
  assert.equal(await openRouter.reportOpenRouterStatus(402, "тест"), false);
  const rows = await alarms();
  assert.equal(rows.length, 1);
  assert.match(rows[0].message, /не принял ключ/);
}));

test("без ключа ИИ не спрашивается вовсе", async () => {
  const key = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    assert.deepEqual(await openRouter.requestOpenRouter("вопрос"), { ok: false, failure: "not_configured", status: null });
    assert.equal(calls.length, 0);
  } finally {
    process.env.OPENROUTER_API_KEY = key;
  }
});

test("ИИ-фильтры: при 402 — «ИИ недоступен», в память не пишется, после пополнения спрашивается снова", quietConsole(async () => {
  reply = status(402);
  const outage = await lookupOemFiltersByAi(query, db);
  assert.equal(outage.outcome, "unavailable");
  assert.equal(outage.failure, "billing");
  assert.match(outage.message ?? "", /ИИ недоступен: закончился баланс/);
  assert.deepEqual(outage.candidates, []);
  const stored = await db.prepare("SELECT COUNT(*) AS total FROM ai_filter_facts").get<{ total: number }>();
  assert.equal(Number(stored?.total), 0, "сбой не запоминается");
  await waitForAlarms(1);
  assert.equal((await alarms()).length, 1, "владелец узнал о пустом балансе");

  // Баланс пополнили — следующий подбор спрашивает ИИ заново и получает номера.
  reply = answer(goodFilters);
  calls = [];
  const found = await findOemFiltersByAi(query, db);
  assert.equal(calls.length, 1, "ИИ спрошен снова");
  assert.deepEqual(found.map((item) => item.oem), ["26350-2M000"]);

  calls = [];
  const cached = await lookupOemFiltersByAi(query, db);
  assert.equal(calls.length, 0, "ответ пришёл из памяти");
  assert.equal(cached.outcome, "found");
}));

test("ИИ-фильтры: таймаут и сеть тоже не запоминаются", quietConsole(async () => {
  reply = () => { throw new TypeError("fetch failed"); };
  const offline = await lookupOemFiltersByAi(query, db);
  assert.equal(offline.outcome, "unavailable");
  assert.equal(offline.failure, "network");
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM ai_filter_facts").get<{ total: number }>())?.total), 0);
  assert.equal((await alarms()).length, 0, "сеть моргнула — владельца не тревожим");
}));

test("ИИ-фильтры: честное «не нашёл» помнится неделю, старые пустые записи (могли лечь при сбое) спрашиваются заново", quietConsole(async () => {
  reply = answer(JSON.stringify({ found: false, filters: { oil: [], air: [], cabin: [], transmission: [] } }));
  const empty = await lookupOemFiltersByAi(query, db);
  assert.equal(empty.outcome, "not_found");
  calls = [];
  assert.equal((await lookupOemFiltersByAi(query, db)).outcome, "not_found");
  assert.equal(calls.length, 0, "свежее «не нашёл» — из памяти");

  // Пустая запись восьмидневной давности — как те, что старый код писал при 402.
  const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
  await db.prepare("UPDATE ai_filter_facts SET created_at = ?").run(eightDaysAgo);
  reply = answer(goodFilters);
  calls = [];
  const refreshed = await lookupOemFiltersByAi(query, db);
  assert.equal(calls.length, 1, "устаревшее «пусто» спрашивается заново");
  assert.equal(refreshed.outcome, "found");

  // Найденные номера живут 60 дней, как и раньше.
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  await db.prepare("UPDATE ai_filter_facts SET created_at = ?").run(monthAgo);
  calls = [];
  assert.equal((await lookupOemFiltersByAi(query, db)).outcome, "found");
  assert.equal(calls.length, 0);
}));

test("ИИ-масло: 402 — «не ответил» (в память не идёт) и тревога владельцу", quietConsole(async () => {
  reply = status(402);
  const result = await askOilByAiSearch({ vin: "", make: "Ford", model: "Transit", bodyCodes: [], engineCodes: [], engineDisplacementCc: "2198" });
  assert.deepEqual(result, { answered: false, specifications: [] });
  await waitForAlarms(1);
  assert.equal((await alarms()).length, 1);
}));
