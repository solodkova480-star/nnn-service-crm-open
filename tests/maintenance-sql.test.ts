import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Служебные SQL-скрипты чистки (supabase/maintenance) — порядок DELETE.
 *
 * Скрипты пишутся под Postgres и запускаются владельцем руками в SQL Editor:
 * если внешний ключ остановит транзакцию на середине, он увидит английскую
 * ошибку и не поймёт, что делать. Здесь те же DELETE прогоняются на полной
 * SQLite-схеме с включёнными внешними ключами и заполненными таблицами —
 * неверный порядок падает тем же нарушением ключа, что и на бою.
 *
 * Postgres-специфика (begin/commit, temp table … on commit drop, ::date,
 * insert в audit) вырезается: проверяется именно порядок удалений.
 *
 * Запуск: node --test --experimental-strip-types tests/maintenance-sql.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-maintenance-")), "maintenance.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-maintenance-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-test-pin-0123456";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const target = `${specifier.slice(2)}.ts`;
      return { url: pathToFileURL(path.resolve(`src/${target}`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../src/lib/db.ts");
const { ensureWarehouseSchema } = await import("../src/lib/warehouse.ts");
const { ensureBookingsSchema } = await import("../src/lib/bookings.server.ts");
const { ensurePaymentRefundsSchema } = await import("../src/lib/payment-refunds.server.ts");
const { ensureJobRatingsSchema } = await import("../src/lib/job-ratings.server.ts");
const { ensureJobInspectionsSchema } = await import("../src/lib/job-inspections.server.ts");
const { ensureOutreachSchema } = await import("../src/lib/customer-segments.server.ts");
const { ensureNotificationsSchema } = await import("../src/lib/client-notifications.server.ts");
const { ensureStorageSchema } = await import("../src/lib/storage-schema.server.ts");

const db = getDb();
await Promise.all([
  ensureWarehouseSchema(db), ensureBookingsSchema(db), ensurePaymentRefundsSchema(db), ensureJobRatingsSchema(db),
  ensureJobInspectionsSchema(db), ensureOutreachSchema(db), ensureNotificationsSchema(db), ensureStorageSchema(db),
]);

/** Только DELETE/UPDATE из скрипта — в том порядке, как они написаны. */
function deleteStatements(file: string): string[] {
  const text = fs.readFileSync(path.resolve("supabase/maintenance", file), "utf8");
  return text.split(";").map((chunk) => chunk.replace(/--[^\n]*/g, "").trim()).filter(Boolean)
    .filter((statement) => /^(delete|update)\b/i.test(statement));
}

async function tableExists(name: string): Promise<boolean> {
  const row = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get<{ name: string }>(name);
  return Boolean(row);
}

/** Полный набор связанных строк: клиент, машина, платёж, работа с позицией из бочки, всё вокруг. */
async function seed() {
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Seed Oil', '5W-30', '', 350000)").run()).lastInsertRowid);
  const containerId = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status) VALUES (?, ?, 20000, 16000, 'open')").run(productId, `SEED-${Date.now()}-${Math.random()}`)).lastInsertRowid);
  const mechanicId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Seed Mechanic', 'mechanic', 1)").run()).lastInsertRowid);
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Seed Customer', ?)").run(`+7700${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles (customer_id, vin, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, ?, ?)`).run(customerId, `VINSEED${String(Math.floor(Math.random() * 1e9)).padStart(10, "0")}`, `${customerId} SD 02`, `qr_seed_${customerId}`, `client_seed_${customerId}`)).lastInsertRowid);
  const paymentId = Number((await db.prepare("INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, 1, 2000000, 'cash', 'cash', 'confirmed')").run(customerId)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, completed_at)
    VALUES (?, ?, ?, ?, 1, ?, 'engine', 'completed', CURRENT_TIMESTAMP)`).run(`SEED-${customerId}`, customerId, vehicleId, mechanicId, paymentId)).lastInsertRowid);
  const itemId = Number((await db.prepare("INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml, actual_volume_ml) VALUES (?, 'engine', ?, ?, 4000, 4000)").run(jobId, productId, containerId)).lastInsertRowid);
  const recordId = Number((await db.prepare(`INSERT INTO service_job_records (job_id, item_id, vehicle_id, mechanic_id, product_id, system, mileage_km, volume_ml, next_service_km)
    VALUES (?, ?, ?, ?, ?, 'engine', 60000, 4000, 70000)`).run(jobId, itemId, vehicleId, mechanicId, productId)).lastInsertRowid);
  await db.prepare(`INSERT INTO service_reminders (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, status, message)
    VALUES (?, ?, ?, 'engine', 70000, 40, '2027-01-01T00:00:00.000Z', 'scheduled', 'Пора')`).run(recordId, customerId, vehicleId);
  await db.prepare("INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml) VALUES (?, ?, 'service', -4000, 16000)").run(containerId, jobId);
  await db.prepare("INSERT INTO service_job_earnings (job_id, employee_id, amount_tiyn) VALUES (?, ?, 300000)").run(jobId, mechanicId);
  await db.prepare("INSERT INTO service_job_extras (job_id, service_id, label) VALUES (?, 'coolant', 'Замена антифриза')").run(jobId).catch(() => undefined);
  await db.prepare("INSERT INTO payment_refunds (payment_id, job_id, customer_id, amount_tiyn, method, reason, actor_type, actor_id) VALUES (?, ?, ?, 100000, 'cash', 'seed', 'manager', 'm')").run(paymentId, jobId, customerId);
  await db.prepare("INSERT INTO job_ratings (job_id, customer_id, score, comment) VALUES (?, ?, 5, 'ok')").run(jobId, customerId);
  await db.prepare("INSERT INTO job_inspections (job_id, item_key, state, note) VALUES (?, 'brake_pads', 'attention', '')").run(jobId);
  await db.prepare("INSERT INTO customer_outreach (customer_id, vehicle_id, segment, message, actor_type, actor_id) VALUES (?, ?, 'overdue', 'msg', 'manager', 'm')").run(customerId, vehicleId);
  await db.prepare("INSERT INTO oil_sales (container_id, product_id, volume_ml, price_per_liter_tiyn, cost_per_liter_tiyn, amount_tiyn, buyer_kind, customer_id, job_id, payment_method, paid, note, sold_by) VALUES (?, ?, 1000, 400000, 0, 400000, 'client', ?, ?, 'cash', 1, '', 'm')").run(containerId, productId, customerId, jobId);
  await db.prepare("INSERT INTO bookings (customer_id, vehicle_id, scheduled_at, note, status) VALUES (?, ?, '2027-01-01T05:00:00.000Z', '', 'confirmed')").run(customerId, vehicleId);
  await db.prepare("INSERT INTO client_notifications (customer_id, vehicle_id, kind, title, body) VALUES (?, ?, 'info', 't', 'b')").run(customerId, vehicleId);
  return { customerId, containerId, jobId };
}

for (const file of ["reset-test-data.sql", "reset-stock.sql", "delete-customer.sql"]) {
  test(`${file}: удаления идут в порядке, который не ломают внешние ключи`, async () => {
    const seeded = await seed();
    const statements = deleteStatements(file);
    assert.ok(statements.length > 3, "в скрипте есть удаления");
    for (const raw of statements) {
      // delete-customer работает через временные таблицы victim* — здесь они
      // подменяются подзапросом по нашему клиенту; reset-stock — keep_containers.
      const sql = raw
        .replace(/\(select id from victim_vehicles\)/gi, `(select id from vehicles where customer_id = ${seeded.customerId})`)
        .replace(/\(select id from victim_jobs\)/gi, `(select id from service_jobs where customer_id = ${seeded.customerId})`)
        .replace(/\(select id from victim\)/gi, `(select ${seeded.customerId})`)
        .replace(/\(select id from keep_containers\)/gi, "(select distinct container_id from service_job_items union select container_id from orders where container_id is not null)");
      const table = /^(?:delete\s+from|update)\s+([a-z_]+)/i.exec(sql)?.[1] ?? "";
      if (table && !(await tableExists(table))) continue; // таблица старого контура, которой в этой схеме нет
      try {
        await db.prepare(sql).run();
      } catch (error) {
        assert.fail(`${file}: «${sql.slice(0, 80)}» → ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (file !== "reset-stock.sql") {
      assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM customers WHERE id = ?").get<{ total: number }>(seeded.customerId))?.total), 0, "клиент удалён");
    } else {
      const kept = await db.prepare("SELECT status, remaining_ml AS remainingMl FROM containers WHERE id = ?").get<{ status: string; remainingMl: number }>(seeded.containerId);
      assert.deepEqual(kept, { status: "empty", remainingMl: 0 }, "бочка с историей заливок остаётся пустой, а не удаляется");
    }
    assert.ok(Number((await db.prepare("SELECT COUNT(*) AS total FROM products").get<{ total: number }>())?.total) > 0, "каталог масел не тронут");
  });
}
