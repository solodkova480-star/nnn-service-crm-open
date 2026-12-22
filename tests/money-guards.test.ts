import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

import { isCalculationError, isDatabaseHiccup, litresCostSql } from "../src/lib/report-sql.ts";
import { attemptRequestId, newRequestId, type AttemptRef } from "../src/lib/request-id.ts";

/**
 * Сводка владельца на боевых числах (аудит HTTP-02, SPD-04, F03).
 *
 * На бою объём и цена литра — int4. 13 л по 2 465 ₸ — это 13 000 × 246 500 =
 * 3,2 млрд, больше потолка int4 (2 147 483 647): Postgres падал с 22003 до
 * деления на 1000, и из сводки молча выпадали все продажи со склада. SQLite
 * считает в int64 и этого не видит, поэтому здесь три проверки:
 *
 * 1. Формула даёт верное число на SQLite (разработка).
 * 2. Настоящий Postgres (PGlite) с колонками integer, как в миграциях: старая
 *    запись падает с 22003, новая считает. Нужен пакет @electric-sql/pglite:
 *    в проекте его нет — путь к нему задаётся NNN_PGLITE_MODULE (…/dist/index.js),
 *    иначе проверка пропускается с пояснением.
 * 3. Сторож по тексту сводки: литры в ней умножаются только через общую формулу.
 */

const projectRoot = path.resolve(import.meta.dirname, "..");
const LITRES = 13_000;
const COST = 246_500;
const EXPECTED_TIYN = 3_204_500;

test("формула литры × цена литра: на SQLite 13 000 мл × 246 500 тиын = 3 204 500 тиын", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec("CREATE TABLE oil_sales (volume_ml INTEGER, cost_per_liter_tiyn INTEGER)");
  sqlite.prepare("INSERT INTO oil_sales VALUES (?, ?)").run(LITRES, COST);
  const row = sqlite.prepare(`SELECT ROUND(SUM(${litresCostSql("s.volume_ml", "s.cost_per_liter_tiyn")})) AS cost FROM oil_sales s`).get() as { cost: number };
  assert.equal(Number(row.cost), EXPECTED_TIYN);
  assert.equal(litresCostSql("-m.delta_ml", "c.cost_per_liter_tiyn"), "CAST(-m.delta_ml AS BIGINT) * c.cost_per_liter_tiyn / 1000.0");
  sqlite.close();
});

test("сбой расчёта отличается от заминки базы: 22003 — к разработчику, 55P03 — повторить", () => {
  assert.equal(isCalculationError({ code: "22003", message: "integer out of range" }), true);
  assert.equal(isCalculationError({ code: "22012" }), true, "деление на ноль");
  assert.equal(isCalculationError(Object.assign(new Error("integer overflow"), { code: "SQLITE_ERROR" })), true);
  assert.equal(isCalculationError({ code: "55P03", message: "lock timeout" }), false);
  assert.equal(isCalculationError(new Error("База данных не ответила вовремя")), false);
});

test("ошибки схемы и запроса — тоже к разработчику: «Обновить» их не лечит", () => {
  // Недоехавшая миграция: нет колонки, таблицы, функции; не тот тип; неподдерживаемое.
  for (const code of ["42703", "42P01", "42883", "42804", "0A000"]) {
    assert.equal(isCalculationError({ code, message: "schema" }), true, code);
    assert.equal(isDatabaseHiccup({ code }), false, code);
  }
  // Заминка базы — повтор поможет: таймаут, блокировка, взаимоблокировка, нет соединений, обрыв.
  for (const code of ["57014", "55P03", "40P01", "53300", "08006", "CONNECTION_CLOSED", "ECONNRESET", "SQLITE_BUSY"]) {
    assert.equal(isDatabaseHiccup({ code }), true, code);
    assert.equal(isCalculationError({ code }), false, code);
  }
  const unavailable = Object.assign(new Error("База данных не ответила вовремя. Попробуйте ещё раз"), { name: "DatabaseUnavailableError" });
  assert.equal(isDatabaseHiccup(unavailable), true);
  // Обычная поломка кода без SQLSTATE — к разработчику.
  assert.equal(isCalculationError(new TypeError("Cannot read properties of undefined")), true);
});

/**
 * Сторож по всему серверному коду, а не только по сводке. Проверка на
 * настоящем Postgres (ниже) в обычном прогоне пропускается — пакета PGlite в
 * проекте нет, — а на SQLite произведение int4 × int4 считается и без CAST.
 * Без этого сторожа новый отчёт с SUM(s.volume_ml * s.cost_per_liter_tiyn)
 * прошёл бы все тесты и упал на бою с 22003.
 */
const INT4_PRODUCT = /\b[a-z]{1,3}\.[a-z_]*_ml\s*\*\s*[a-z]{1,3}\.[a-z_]*_tiyn\b|\b[a-z]{1,3}\.[a-z_]*_tiyn\s*\*\s*-?[a-z]{1,3}\.[a-z_]*_ml\b/;

function serverSources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...serverSources(full));
    else if (/\.tsx?$/.test(entry.name)) found.push(full);
  }
  return found;
}

test("во всём src мл × тиын в SQL — только через litresCostSql (int4 × int4 переполняется на бою)", () => {
  assert.match("SUM(s.volume_ml * s.cost_per_liter_tiyn / 1000.0)", INT4_PRODUCT, "сторож ловит старую запись сводки");
  assert.match("SUM(-m.delta_ml * c.cost_per_liter_tiyn / 1000.0)", INT4_PRODUCT, "и списания со знаком минус");
  assert.doesNotMatch(litresCostSql("s.volume_ml", "s.cost_per_liter_tiyn"), INT4_PRODUCT, "общая формула приводит к bigint");
  const offenders = serverSources(path.join(projectRoot, "src"))
    .filter((file) => INT4_PRODUCT.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(projectRoot, file));
  assert.deepEqual(offenders, [], "умножайте литры на цену через litresCostSql из src/lib/report-sql.ts");
});

test("сервер помнит ключ попытки неделю: вкладка с «нажмите ещё раз» может простоять до утра", async () => {
  const source = fs.readFileSync(path.join(projectRoot, "src/lib/request-keys.server.ts"), "utf8");
  const ttl = /REQUEST_KEY_TTL_MS\s*=\s*([\d\s*_]+);/.exec(source)?.[1] ?? "";
  const ms = ttl.split("*").map((part) => Number(part.replace(/[_\s]/g, ""))).reduce((product, value) => product * value, 1);
  assert.ok(ms >= 3 * 24 * 60 * 60_000, `ключ живёт ${ms} мс — меньше трёх суток повтор наутро прошёл бы как новая продажа`);
});

test("сводка владельца умножает литры на цену только через общую формулу (int4 не переполнится)", () => {
  const source = fs.readFileSync(path.join(projectRoot, "src/app/api/owner/summary/route.ts"), "utf8");
  assert.doesNotMatch(source, /[a-z]\.(?:volume_ml|delta_ml)\s*\*/, "мл × цена без CAST в bigint — переполнение int4 на бою");
  assert.doesNotMatch(source, /\*\s*-?[a-z]\.(?:volume_ml|delta_ml)\b/, "цена × мл без CAST в bigint — переполнение int4 на бою");
  assert.ok((source.match(/litresCostSql\(/g) ?? []).length >= 4, "себестоимость продаж, маржа (закупка и розница), гарантия");
});

test("ключ попытки: то же содержимое — тот же ключ, изменили — новый", () => {
  const attempt: AttemptRef = { current: null };
  const order = { lines: [{ containerId: 1, volumeMl: 27_000 }], buyerKind: "workshop" };
  const first = attemptRequestId(attempt, order);
  assert.ok(first.length >= 16);
  assert.equal(attemptRequestId(attempt, { ...order }), first, "повтор того же заказа");
  const changed = attemptRequestId(attempt, { ...order, lines: [{ containerId: 1, volumeMl: 5_000 }] });
  assert.notEqual(changed, first, "другой заказ — другой ключ");
  attempt.current = null;
  assert.notEqual(attemptRequestId(attempt, order), first, "после успеха ключ новый");
  assert.notEqual(newRequestId(), newRequestId());
});

type PgliteModule = { PGlite: new () => { exec(sql: string): Promise<unknown>; query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>; close(): Promise<void> } };

async function loadPglite(): Promise<PgliteModule | null> {
  const fromEnv = process.env.NNN_PGLITE_MODULE?.trim();
  const candidates = [fromEnv ? pathToFileURL(fromEnv).href : "", "@electric-sql/pglite"].filter(Boolean);
  for (const specifier of candidates) {
    try { return await import(specifier) as PgliteModule; } catch { /* нет пакета — пробуем следующий */ }
  }
  return null;
}

const pglite = await loadPglite();

test("Postgres (PGlite): старая запись падает с 22003, новая считает сводку по боевым типам колонок", {
  skip: pglite ? false : "нет @electric-sql/pglite — задайте NNN_PGLITE_MODULE=…/@electric-sql/pglite/dist/index.js",
}, async () => {
  const db = new pglite!.PGlite();
  try {
    // Типы — как в миграциях 202608240001, 202609080001, 202609140001/0002, 202609160002.
    await db.exec(`CREATE TABLE products (id integer PRIMARY KEY, sale_price_per_liter_tiyn integer, markup_percent real, price_per_liter_tiyn integer NOT NULL DEFAULT 0);
      CREATE TABLE containers (id integer PRIMARY KEY, product_id integer NOT NULL, cost_per_liter_tiyn integer NOT NULL DEFAULT 0);
      CREATE TABLE oil_sales (id integer PRIMARY KEY, volume_ml integer NOT NULL, cost_per_liter_tiyn integer NOT NULL, amount_tiyn integer NOT NULL, returned_at timestamptz);
      CREATE TABLE stock_movements (id integer PRIMARY KEY, container_id integer NOT NULL, delta_ml integer NOT NULL, sale_price_per_liter_tiyn bigint);
      INSERT INTO products VALUES (1, NULL, NULL, 0);
      INSERT INTO containers VALUES (1, 1, ${COST});
      INSERT INTO oil_sales VALUES (44, ${LITRES}, ${COST}, 3204500, NULL);
      INSERT INTO stock_movements VALUES (1, 1, -9000, NULL), (2, 1, -9000, ${COST});`);

    await assert.rejects(
      db.query("SELECT ROUND(SUM(s.volume_ml * s.cost_per_liter_tiyn / 1000.0)) AS cost FROM oil_sales s"),
      (error: { code?: string }) => error.code === "22003" && isCalculationError(error),
      "так было: int4 × int4 переполняется до деления",
    );

    const sales = await db.query<{ cost: string }>(`SELECT COALESCE(ROUND(SUM(${litresCostSql("s.volume_ml", "s.cost_per_liter_tiyn")})),0) AS cost
      FROM oil_sales s WHERE s.returned_at IS NULL`);
    assert.equal(Number(sales.rows[0].cost), EXPECTED_TIYN);

    // Маржа: закупка и розница по цене движения — та же цепочка COALESCE, что в сводке.
    const price = `COALESCE(m.sale_price_per_liter_tiyn, COALESCE(p.sale_price_per_liter_tiyn,
      CASE WHEN c.cost_per_liter_tiyn > 0 THEN ROUND(ROUND(c.cost_per_liter_tiyn * (1 + COALESCE(p.markup_percent, $1) / 100.0)) / 100.0) * 100
      ELSE p.price_per_liter_tiyn END))`;
    const margin = await db.query<{ cost: string; retail: string }>(`SELECT
        COALESCE(ROUND(SUM(${litresCostSql("-m.delta_ml", "c.cost_per_liter_tiyn")})), 0) AS cost,
        COALESCE(ROUND(SUM(${litresCostSql("-m.delta_ml", price)})), 0) AS retail
      FROM stock_movements m JOIN containers c ON c.id = m.container_id JOIN products p ON p.id = c.product_id`, [0]);
    assert.equal(Number(margin.rows[0].cost), 2 * 2_218_500, "9 000 мл × 246 500 дважды");
    assert.equal(Number(margin.rows[0].retail), 2 * 2_218_500, "наценка 0 — розница равна закупке");
  } finally {
    await db.close();
  }
});
