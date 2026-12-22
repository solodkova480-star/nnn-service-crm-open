import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/**
 * Общий кэш сервиса.
 *
 * Здесь проверяется память процесса — то, что работает без Redis. Главное
 * свойство — кэш никогда не ломает запрос и никогда не выдаёт «не нашли»
 * за ответ: пустое и null не запоминаются, одновременные обращения ждут одно
 * вычисление, срок жизни соблюдается.
 */

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

delete process.env.REDIS_URL;
const { cacheGet, cacheSet, cacheDelete, cached, cacheBackend, clearMemoryCache } = await import("../src/lib/cache.server.ts");

test.beforeEach(() => {
  delete process.env.REDIS_URL;
  clearMemoryCache();
});

test("без REDIS_URL кэш живёт в памяти процесса и отдаёт то, что положили", async () => {
  assert.equal(cacheBackend(), "memory");
  await cacheSet("car:1", { make: "KIA", codes: ["FE"] }, 10);
  assert.deepEqual(await cacheGet("car:1"), { make: "KIA", codes: ["FE"] });
  assert.equal(await cacheGet("car:2"), null, "чего не клали — того нет");
});

test("срок жизни соблюдается", async () => {
  await cacheSet("short", "x", 0.05);
  assert.equal(await cacheGet("short"), "x");
  await sleep(80);
  assert.equal(await cacheGet("short"), null, "через срок значение исчезает");
});

test("одновременные обращения за одним ключом вычисляются один раз", async () => {
  // Менеджер нажал «Подобрать» дважды — каталоги опрашиваются один раз.
  let calls = 0;
  const compute = async () => {
    calls += 1;
    await sleep(20);
    return { attempt: calls };
  };
  const [first, second] = await Promise.all([cached("dedupe", 10, compute), cached("dedupe", 10, compute)]);
  assert.deepEqual(first, { attempt: 1 });
  assert.deepEqual(second, { attempt: 1 });
  assert.equal(calls, 1);
  assert.deepEqual(await cached("dedupe", 10, compute), { attempt: 1 }, "третий раз — из памяти");
  assert.equal(calls, 1);
});

test("пустой ответ не запоминается, когда store так решил", async () => {
  const empty = await cached<number[]>("filters", 10, async () => [], { store: (value) => value.length > 0 });
  assert.deepEqual(empty, []);
  const found = await cached<number[]>("filters", 10, async () => [1]);
  assert.deepEqual(found, [1], "пустой ответ не закрыл дорогу настоящему");
});

test("null не выдаётся за находку", async () => {
  assert.equal(await cached("nothing", 10, async () => null), null);
  assert.equal(await cached("nothing", 10, async () => "x"), "x");
});

test("сброс ключа", async () => {
  await cacheSet("board", { rows: 1 }, 10);
  await cacheDelete("board");
  assert.equal(await cacheGet("board"), null);
});

test("ошибка вычисления не остаётся висеть в очереди", async () => {
  await assert.rejects(cached("broken", 10, async () => { throw new Error("каталог упал"); }));
  assert.equal(await cached("broken", 10, async () => "ok"), "ok", "следующее обращение вычисляется заново");
});

test("память ограничена: самое старое вытесняется, новое остаётся", async () => {
  for (let index = 0; index < 2_001; index += 1) await cacheSet(`k:${index}`, index, 60);
  assert.equal(await cacheGet("k:0"), null, "первый ключ уступил место");
  assert.equal(await cacheGet("k:2000"), 2000);
});
