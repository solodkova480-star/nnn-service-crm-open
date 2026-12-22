import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const databaseModule = pathToFileURL(path.resolve("src/lib/database.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/database") return { url: databaseModule, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { cleanupDatabase, databaseFootprint } = await import("../src/lib/maintenance.server.ts");

/**
 * Уборка обязана трогать только то, что перестало что-либо значить. История
 * сервиса — заказы, выполненные работы, машины, клиенты — нужна и через пять
 * лет: по ней считают выработку и разбирают спорные случаи.
 */

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60_000).toISOString();

function fixture(): CrmDatabase {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE audit_events (id INTEGER PRIMARY KEY, action TEXT, created_at TEXT);
    CREATE TABLE client_notifications (id INTEGER PRIMARY KEY, created_at TEXT, read_at TEXT);
    CREATE TABLE vehicle_filter_cache (cache_key TEXT PRIMARY KEY, expires_at TEXT);
    CREATE TABLE system_errors (id INTEGER PRIMARY KEY, created_at TEXT);
    CREATE TABLE service_job_tokens (id INTEGER PRIMARY KEY, job_id INTEGER, used_at TEXT, expires_at TEXT, created_at TEXT);
    CREATE TABLE client_password_resets (id INTEGER PRIMARY KEY, used_at TEXT, expires_at TEXT, created_at TEXT);
    CREATE TABLE service_jobs (id INTEGER PRIMARY KEY, status TEXT, created_at TEXT);
    CREATE TABLE vehicles (id INTEGER PRIMARY KEY);
    CREATE TABLE customers (id INTEGER PRIMARY KEY);
    CREATE TABLE mileage_readings (id INTEGER PRIMARY KEY, created_at TEXT);
  `);
  // Старое и отработавшее.
  database.prepare("INSERT INTO audit_events (action, created_at) VALUES (?, ?)").run("old", daysAgo(400));
  database.prepare("INSERT INTO client_notifications (created_at, read_at) VALUES (?, ?)").run(daysAgo(200), daysAgo(199));
  database.prepare("INSERT INTO vehicle_filter_cache (cache_key, expires_at) VALUES (?, ?)").run("stale", daysAgo(1));
  database.prepare("INSERT INTO system_errors (created_at) VALUES (?)").run(daysAgo(120));
  database.prepare("INSERT INTO service_job_tokens (job_id, used_at, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(1, daysAgo(60), daysAgo(60), daysAgo(61));
  // Старый QR незакрытой работы: машина месяц ждала запчасть, работа всё ещё
  // «в работе» — такой токен уборке не отдаём, иначе задание нечем закрыть.
  database.prepare("INSERT INTO service_job_tokens (job_id, used_at, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(3, null, daysAgo(60), daysAgo(61));
  // Слияние клиентов: снимок для отката живёт только здесь, по возрасту его
  // удалять нельзя.
  database.prepare("INSERT INTO audit_events (action, created_at) VALUES (?, ?)").run("customers_merged", daysAgo(400));
  database.prepare("INSERT INTO client_password_resets (used_at, expires_at, created_at) VALUES (?, ?, ?)")
    .run(daysAgo(20), daysAgo(20), daysAgo(21));
  // Свежее и нужное.
  database.prepare("INSERT INTO audit_events (action, created_at) VALUES (?, ?)").run("fresh", daysAgo(10));
  database.prepare("INSERT INTO client_notifications (created_at, read_at) VALUES (?, ?)").run(daysAgo(200), null);
  database.prepare("INSERT INTO vehicle_filter_cache (cache_key, expires_at) VALUES (?, ?)").run("live", inDays(20));
  database.prepare("INSERT INTO service_job_tokens (job_id, used_at, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(2, null, inDays(3), daysAgo(1));
  // История сервиса — её трогать нельзя ни при каких сроках.
  database.prepare("INSERT INTO service_jobs (id, status, created_at) VALUES (?, ?, ?)").run(1, "completed", daysAgo(900));
  database.prepare("INSERT INTO service_jobs (id, status, created_at) VALUES (?, ?, ?)").run(3, "in_progress", daysAgo(61));
  database.prepare("INSERT INTO vehicles (id) VALUES (1)").run();
  database.prepare("INSERT INTO customers (id) VALUES (1)").run();
  database.prepare("INSERT INTO mileage_readings (created_at) VALUES (?)").run(daysAgo(900));
  return createSqliteCrmDatabase(database);
}

test("убирается только отработавшее, свежее остаётся", async () => {
  const db = fixture();
  const cleaned = await cleanupDatabase(db);
  assert.ok(cleaned.length > 0, "уборка должна была что-то удалить");

  const count = async (table: string) =>
    Number((await db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get<{ total: number }>())?.total ?? 0);

  assert.equal(await count("audit_events"), 2, "журнал за последний год остаётся, и с ним снимок слияния клиентов");
  assert.equal(
    Number((await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = 'customers_merged'").get<{ total: number }>())?.total ?? 0),
    1,
    "слияние клиентов переживает ретенцию: по нему откатывают ошибочно слитые карточки",
  );
  assert.equal(await count("client_notifications"), 1, "непрочитанное уведомление остаётся даже старым");
  assert.equal(await count("vehicle_filter_cache"), 1, "живой кэш подбора остаётся — он и держит скорость");
  assert.equal(await count("system_errors"), 0);
  assert.equal(await count("service_job_tokens"), 2, "действующий QR остаётся, и старый QR незакрытой работы тоже");
  assert.equal(await count("client_password_resets"), 0);
});

test("история сервиса не трогается никогда", async () => {
  const db = fixture();
  await cleanupDatabase(db);
  const count = async (table: string) =>
    Number((await db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get<{ total: number }>())?.total ?? 0);
  // Заказу два с половиной года — он всё равно нужен: по нему считают выработку
  // и поднимают историю машины, когда клиент вернётся.
  assert.equal(await count("service_jobs"), 2);
  assert.equal(await count("vehicles"), 1);
  assert.equal(await count("customers"), 1);
  assert.equal(await count("mileage_readings"), 1);
});

test("повторная уборка ничего не ломает и не удаляет лишнего", async () => {
  const db = fixture();
  await cleanupDatabase(db);
  const second = await cleanupDatabase(db);
  assert.equal(second.reduce((total, item) => total + item.removed, 0), 0, "второй проход должен быть пустым");
});

test("отчёт показывает, куда растёт база", async () => {
  const footprint = await databaseFootprint(fixture());
  assert.ok(footprint.length > 0);
  assert.ok(footprint.every((row) => typeof row.rows === "number"));
  // Отсортировано по убыванию: сверху то, что растёт быстрее всего.
  const counts = footprint.map((row) => row.rows);
  assert.deepEqual(counts, [...counts].sort((left, right) => right - left));
});
