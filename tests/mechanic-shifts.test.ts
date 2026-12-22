import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve("tests/fixtures/db-stub.ts")).href;
const databaseModule = pathToFileURL(path.resolve("src/lib/database.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier === "@/lib/database") return { url: databaseModule, shortCircuit: true };
    if (specifier.startsWith("@/lib/")) {
      // Остальные модули проекта резолвим по общему правилу: иначе каждый новый
      // файл в src/lib ломает тесты, которые его даже не используют.
      return { url: pathToFileURL(path.resolve(`src/lib/${specifier.slice("@/lib/".length)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { autoCloseMomentFor, autoCloseShifts, backfillShiftsForDay, closeShift, mechanicDashboard, openShift, recentJobs, startOfServiceDay, statsForPeriod, shiftForCompletedJob } = await import("../src/lib/mechanic-shifts.server.ts");

function serviceDb(): CrmDatabase {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'mechanic', active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE service_jobs (
      id INTEGER PRIMARY KEY, mechanic_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, vehicle_id INTEGER NOT NULL,
      code TEXT NOT NULL, service_scope TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at TEXT);
    CREATE TABLE service_job_records (id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, system TEXT NOT NULL, volume_ml INTEGER NOT NULL, product_id INTEGER, next_service_km INTEGER);
    CREATE TABLE service_job_earnings (id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, employee_id INTEGER NOT NULL, amount_tiyn INTEGER NOT NULL);
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL);
    CREATE TABLE vehicles (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, make TEXT, model TEXT, plate TEXT, year INTEGER, color TEXT);
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, viscosity TEXT);
    CREATE TABLE mileage_readings (id INTEGER PRIMARY KEY, vehicle_id INTEGER NOT NULL, mileage_km INTEGER NOT NULL, verification_status TEXT NOT NULL, corrected_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO employees (id, name) VALUES (1, 'Руслан'), (2, 'Арман');
    INSERT INTO customers (id, name, phone) VALUES (1, 'Болат', '+77011234567');
    INSERT INTO vehicles (id, customer_id, make, model, plate, year, color) VALUES
      (10, 1, 'Toyota', 'Camry', '777 ABC 02', 2015, 'белый'),
      (11, 1, 'Kia', 'Rio', '111 XYZ 02', 2018, 'серый'),
      (12, 1, 'Hyundai', 'Accent', '222 QWE 02', 2012, 'синий');
    INSERT INTO products (id, name, viscosity) VALUES (1, 'United Oil GOLD', '5W-30');
  `);
  return createSqliteCrmDatabase(database);
}

/** Закрытая работа механика: две позиции масла и начисление. */
async function completeJob(db: CrmDatabase, options: {
  id: number; mechanicId: number; vehicleId: number; completedAt: string;
  scope?: string; systems?: string[]; volumeMl?: number; earningsTiyn?: number;
}) {
  await db.prepare("INSERT INTO service_jobs (id, mechanic_id, customer_id, vehicle_id, code, service_scope, status, completed_at) VALUES (?, ?, 1, ?, ?, ?, 'completed', ?)")
    .run(options.id, options.mechanicId, options.vehicleId, `NNN-TEST-${options.id}`, options.scope ?? "engine", options.completedAt);
  for (const [index, system] of (options.systems ?? ["engine"]).entries()) {
    await db.prepare("INSERT INTO service_job_records (id, job_id, system, volume_ml, product_id, next_service_km) VALUES (?, ?, ?, ?, 1, NULL)")
      .run(options.id * 10 + index, options.id, system, options.volumeMl ?? 4000);
  }
  await db.prepare("INSERT INTO service_job_earnings (id, job_id, employee_id, amount_tiyn) VALUES (?, ?, ?, ?)")
    .run(options.id, options.id, options.mechanicId, options.earningsTiyn ?? 300000);
}

test("смена открывается один раз и закрывается с итогами", async () => {
  const db = serviceDb();
  const opened = await openShift(1, db);
  assert.ok(opened.id > 0);
  assert.equal(opened.endedAt, null);

  // Повторное открытие возвращает ту же смену, а не заводит вторую.
  const again = await openShift(1, db);
  assert.equal(again.id, opened.id);

  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: new Date().toISOString() });
  const closed = await closeShift(1, db);
  assert.ok(closed?.endedAt, "смена закрыта");
  assert.equal(closed?.stats.jobs, 1);
  assert.equal(closed?.stats.vehicles, 1);
});

test("закрывать нечего, если смена не открыта", async () => {
  const db = serviceDb();
  assert.equal(await closeShift(1, db), null);
});

test("выработка считает машины, литры и начисления", async () => {
  const db = serviceDb();
  const now = new Date().toISOString();
  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: now, systems: ["engine", "transmission"], volumeMl: 4500, earningsTiyn: 300000 });
  await completeJob(db, { id: 2, mechanicId: 1, vehicleId: 11, completedAt: now, scope: "filters", systems: [], earningsTiyn: 150000 });
  // Работа другого механика в статистику не попадает.
  await completeJob(db, { id: 3, mechanicId: 2, vehicleId: 12, completedAt: now });

  const stats = await statsForPeriod(db, 1, new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 60_000).toISOString());
  assert.equal(stats.jobs, 2);
  assert.equal(stats.vehicles, 2);
  assert.equal(stats.engineChanges, 1);
  assert.equal(stats.transmissionChanges, 1);
  assert.equal(stats.filtersOnly, 1);
  assert.equal(stats.litres, 9);
  assert.equal(stats.earningsTiyn, 450000);
});

test("сводка разделяет день, неделю и месяц", async () => {
  const db = serviceDb();
  const now = Date.now();
  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: new Date(now).toISOString() });
  await completeJob(db, { id: 2, mechanicId: 1, vehicleId: 11, completedAt: new Date(now - 3 * 24 * 60 * 60_000).toISOString() });
  await completeJob(db, { id: 3, mechanicId: 1, vehicleId: 12, completedAt: new Date(now - 20 * 24 * 60 * 60_000).toISOString() });

  const dashboard = await mechanicDashboard(1, db);
  assert.equal(dashboard.mechanicName, "Руслан");
  assert.equal(dashboard.today.jobs, 1);
  assert.equal(dashboard.week.jobs, 2);
  assert.equal(dashboard.month.jobs, 3);
  assert.equal(dashboard.currentShift, null);
});

test("незакрытые работы в выработку не идут", async () => {
  const db = serviceDb();
  await db.prepare("INSERT INTO service_jobs (id, mechanic_id, customer_id, vehicle_id, code, service_scope, status, completed_at) VALUES (9, 1, 1, 10, 'NNN-OPEN', 'engine', 'in_progress', NULL)").run();
  const stats = await statsForPeriod(db, 1, new Date(Date.now() - 60_000).toISOString(), new Date().toISOString());
  assert.equal(stats.jobs, 0);
});

test("история работ показывает машину, клиента и что залили", async () => {
  const db = serviceDb();
  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: new Date().toISOString(), systems: ["engine"], volumeMl: 4300 });
  const jobs = await recentJobs(1, db);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].make, "Toyota");
  assert.equal(jobs[0].plate, "777 ABC 02");
  assert.equal(jobs[0].customerName, "Болат");
  assert.equal(jobs[0].items.length, 1);
  assert.equal(jobs[0].items[0].productName, "United Oil GOLD");
  assert.equal(jobs[0].items[0].volumeMl, 4300);
});

test("в истории только свои работы", async () => {
  const db = serviceDb();
  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: new Date().toISOString() });
  await completeJob(db, { id: 2, mechanicId: 2, vehicleId: 11, completedAt: new Date().toISOString() });
  const jobs = await recentJobs(1, db);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].jobId, 1);
});

test("повторный визит той же машины — это вторая работа, а не удвоение первой", async () => {
  const db = serviceDb();
  // Клиент приехал дважды: две оплаты, две работы по одной и той же машине.
  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: "2026-09-02T09:00:00.000Z", earningsTiyn: 300000 });
  await completeJob(db, { id: 2, mechanicId: 1, vehicleId: 10, completedAt: "2026-09-02T15:00:00.000Z", earningsTiyn: 300000 });
  const stats = await statsForPeriod(db, 1, "2026-09-02T00:00:00.000Z", "2026-09-02T23:59:59.000Z");
  assert.equal(stats.jobs, 2, "две оплаченные работы");
  assert.equal(stats.vehicles, 1, "машина одна");
  assert.equal(stats.earningsTiyn, 600000, "начислено за обе");
});

test("работа попадает ровно в одну смену", async () => {
  const db = serviceDb();
  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: "2026-09-02T09:00:00.000Z" });
  // Утренняя смена видит работу, вечерняя — уже нет: механик не может
  // засчитать одно и то же дважды, переоткрыв смену.
  const morning = await statsForPeriod(db, 1, "2026-09-02T08:00:00.000Z", "2026-09-02T12:00:00.000Z");
  const evening = await statsForPeriod(db, 1, "2026-09-02T13:00:00.000Z", "2026-09-02T20:00:00.000Z");
  assert.equal(morning.jobs, 1);
  assert.equal(evening.jobs, 0);
  assert.equal(morning.earningsTiyn + evening.earningsTiyn, 300000, "деньги не удваиваются");
});

test("на смене одновременно несколько механиков — у каждого своя выработка", async () => {
  const db = serviceDb();
  const first = await openShift(1, db);
  const second = await openShift(2, db);
  assert.notEqual(first.id, second.id, "у каждого своя смена");
  const open = await db.prepare("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE ended_at IS NULL").get<{ total: number }>();
  assert.equal(Number(open?.total), 2, "открытая смена второго не закрывает смену первого");

  const now = new Date().toISOString();
  await completeJob(db, { id: 1, mechanicId: 1, vehicleId: 10, completedAt: now, earningsTiyn: 300000 });
  await completeJob(db, { id: 2, mechanicId: 2, vehicleId: 11, completedAt: now, earningsTiyn: 200000 });
  await completeJob(db, { id: 3, mechanicId: 2, vehicleId: 12, completedAt: now, earningsTiyn: 200000 });

  const mine = await mechanicDashboard(1, db);
  const his = await mechanicDashboard(2, db);
  assert.equal(mine.currentShift?.stats.vehicles, 1);
  assert.equal(his.currentShift?.stats.vehicles, 2, "чужие машины в свою смену не попадают");
  assert.equal(his.currentShift?.stats.earningsTiyn, 400000);

  // Смену закрывают одному — вторая идёт дальше: в цеху остаётся работать
  // второй механик, и его выработка не должна обрываться вместе с чужой.
  await closeShift(1, db);
  const afterClose = await mechanicDashboard(1, db);
  assert.equal(afterClose.currentShift, null);
  assert.equal(afterClose.recentShifts[0]?.stats.vehicles, 1, "закрытая смена сохранила свой итог");
  assert.equal((await mechanicDashboard(2, db)).currentShift?.id, second.id, "смена второго осталась открытой");
});

test("#44 забытая вчерашняя смена закрывается на границе дня, сегодняшняя работа открывает новую", async () => {
  const db = serviceDb();
  // Смена открыта позавчера и не закрыта.
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();
  await openShift(1, db);
  await db.prepare("UPDATE mechanic_shifts SET started_at = ? WHERE mechanic_id = 1").run(twoDaysAgo);
  // Сегодня закрывается работа: раньше она ложилась в позавчерашнюю смену.
  const now = new Date().toISOString();
  const shiftId = await shiftForCompletedJob(db, 1, now);
  const shifts = await db.prepare("SELECT id, started_at AS startedAt, ended_at AS endedAt FROM mechanic_shifts WHERE mechanic_id = 1 ORDER BY id")
    .all<{ id: number; startedAt: string; endedAt: string | null }>();
  assert.equal(shifts.length, 2, "старая закрыта, новая открыта");
  assert.ok(shifts[0].endedAt, "позавчерашняя смена закрыта");
  assert.ok(new Date(shifts[0].endedAt!) < new Date(now), "закрыта до сегодняшней работы, на границе дня");
  assert.equal(Number(shifts[1].id), shiftId, "работа записана в новую смену");
  assert.equal(shifts[1].endedAt, null);
});

test("автозакрытие 23:00: вчерашняя открытая смена закрывается на 23:00 своего дня с итогами; сегодняшняя до 23:00 — нет", async () => {
  const db = serviceDb();
  await openShift(1, db);
  const yesterdayNoon = new Date(startOfServiceDay(new Date()).getTime() - 12 * 3_600_000);
  await db.prepare("UPDATE mechanic_shifts SET started_at = ? WHERE mechanic_id = 1").run(yesterdayNoon.toISOString());
  await completeJob(db, { id: 501, mechanicId: 1, vehicleId: 10, completedAt: new Date(yesterdayNoon.getTime() + 2 * 3_600_000).toISOString() });
  await completeJob(db, { id: 502, mechanicId: 1, vehicleId: 11, completedAt: new Date(yesterdayNoon.getTime() + 5 * 3_600_000).toISOString() });
  // Механик 2 открыл смену сегодня утром — её трогать рано.
  await openShift(2, db);
  const morning = new Date(startOfServiceDay(new Date()).getTime() + 9 * 3_600_000);
  await db.prepare("UPDATE mechanic_shifts SET started_at = ? WHERE mechanic_id = 2").run(morning.toISOString());

  const beforeEleven = new Date(startOfServiceDay(new Date()).getTime() + 22 * 3_600_000);
  const closed = await autoCloseShifts(db, beforeEleven);
  assert.equal(closed.length, 1, "закрыта только вчерашняя");
  assert.equal(closed[0].mechanicId, 1);
  assert.equal(closed[0].endedAt, autoCloseMomentFor(yesterdayNoon).toISOString(), "закрыта ровно в 23:00 своего дня");
  assert.equal(closed[0].stats.jobs, 2);
  assert.equal(closed[0].stats.vehicles, 2);
  const row = await db.prepare("SELECT ended_at AS endedAt, closed_jobs AS closedJobs FROM mechanic_shifts WHERE mechanic_id = 1").get<{ endedAt: string; closedJobs: number }>();
  assert.equal(Number(row?.closedJobs), 2, "итог записан в смену");
  // Повтор — ничего не делает; после 23:00 сегодняшняя тоже закрывается.
  assert.equal((await autoCloseShifts(db, beforeEleven)).length, 0);
  const afterEleven = new Date(startOfServiceDay(new Date()).getTime() + 23 * 3_600_000 + 5 * 60_000);
  const late = await autoCloseShifts(db, afterEleven);
  assert.deepEqual(late.map((shift) => shift.mechanicId), [2]);
});

test("день с закрытыми работами без смены получает смену задним числом: от первой работы до 23:00, идемпотентно", async () => {
  const db = serviceDb();
  const dayStart = new Date(startOfServiceDay(new Date()).getTime() - 24 * 3_600_000);
  const first = new Date(dayStart.getTime() + 11 * 3_600_000);
  await completeJob(db, { id: 601, mechanicId: 1, vehicleId: 10, completedAt: first.toISOString() });
  await completeJob(db, { id: 602, mechanicId: 1, vehicleId: 11, completedAt: new Date(dayStart.getTime() + 16 * 3_600_000).toISOString(), systems: ["engine", "transmission"] });
  const created = await backfillShiftsForDay(db, dayStart);
  assert.equal(created.length, 1);
  assert.equal(created[0].mechanicId, 1);
  assert.equal(created[0].startedAt, new Date(first.getTime() - 3_600_000).toISOString(), "начало — за час до первой работы");
  assert.equal(created[0].endedAt, new Date(dayStart.getTime() + 23 * 3_600_000).toISOString(), "конец — 23:00");
  assert.equal(created[0].stats.jobs, 2);
  assert.equal(created[0].stats.engineChanges, 2);
  assert.equal(created[0].stats.transmissionChanges, 1);
  assert.equal((await backfillShiftsForDay(db, dayStart)).length, 0, "второй раз смена не дублируется");
  // День без работ — ничего.
  assert.equal((await backfillShiftsForDay(db, new Date(dayStart.getTime() - 24 * 3_600_000))).length, 0);
});
