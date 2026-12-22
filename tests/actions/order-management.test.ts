import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * «Управление заказом» у менеджера: «Отменить заказ» и «Исправить сумму».
 *
 * Передачи работы другому механику здесь больше нет, и это не упущение.
 * Работу никто не назначает: её забирает тот, кто отсканировал QR. Когда взял
 * не тот, менеджер отзывает QR — работа возвращается в цех свободной, и её
 * берёт кто нужно. Проверка этого пути живёт в flow-mechanic-shift.
 *
 * Поднимается настоящая SQLite-база со всей схемой, дёргаются настоящие
 * обработчики роутов /api/manager/job-cancel и
 * /api/manager/payment-correction. Там, где важно, что увидит следующий
 * участник цепочки (механик с QR, менеджер в очереди), вызываются и его
 * роуты: /api/mechanic/consume и /api/manager/bootstrap.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/order-management.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-order-mgmt-")), "orders.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-order-management-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-test-pin-0123456";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";
// Домен для QR-ссылки берётся из окружения — как на Vercel.
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
// Никаких обходов входа и старых кодов механиков из окружения.
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.MECHANIC_ACCOUNTS_JSON;
delete process.env.MECHANIC_ACCESS_PIN;
delete process.env.MECHANIC_EMPLOYEE_ID;

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.resolve(`src/${target}`)).href;
      return target.endsWith(".json")
        ? { url, shortCircuit: true, importAttributes: { type: "json" } }
        : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { sha256 } = await import("../../src/lib/receipt-verifier.ts");
const cancelRoute = await import("../../src/app/api/manager/job-cancel/route.ts");
const correctionRoute = await import("../../src/app/api/manager/payment-correction/route.ts");
const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
const bootstrapRoute = await import("../../src/app/api/manager/bootstrap/route.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");

const db = getDb();
type StaffRole = "manager" | "mechanic" | "owner";

// ---------------------------------------------------------------------------
// Задник цеха
// ---------------------------------------------------------------------------

const ownerActor = { actorType: "owner", actorId: "owner" };
/** Механики с логином и паролем — им можно назначать и передавать работу. */
const daniyar = await createMechanic({ name: "Данияр Тестов", phone: "+77010000001", login: "daniyar.t", password: "secret-123" }, ownerActor, db);
const arman = await createMechanic({ name: "Арман Тестов", phone: "+77010000002", login: "arman.t", password: "secret-123" }, ownerActor, db);
/** Уволенный: доступ был, владелец его отключил. */
const fired = await createMechanic({ name: "Уволенный Механик", phone: "+77010000003", login: "fired.t", password: "secret-123" }, ownerActor, db);
await db.prepare("UPDATE employees SET active = 0 WHERE id = ?").run(fired.id);
/** Активен, но владелец ещё не завёл ему вход — открыть задание он не сможет. */
const noLoginId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Бекзат Безлогина', 'mechanic', 1)").run()).lastInsertRowid);

// Менеджер точки (id = 1) заводится сидом схемы — на него же ссылается приёмка.
const MANAGER_ID = 1;

let sequence = 0;

async function newBarrel(nominalMl = 20_000): Promise<{ productId: number; containerId: number }> {
  sequence += 1;
  const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES (?, '5W-30', 'VW 504 00', 350000)`).run(`Test Oil #${sequence}`)).lastInsertRowid);
  const containerId = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
    VALUES (?, ?, ?, ?, 'open')`).run(productId, `BARREL-TEST-${sequence}`, nominalMl, nominalMl)).lastInsertRowid);
  return { productId, containerId };
}

async function newCustomerVehicle(): Promise<{ customerId: number; vehicleId: number }> {
  sequence += 1;
  const phone = `+7702${String(1_000_000 + sequence).padStart(7, "0")}`;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run("Айдос Сериков", phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, ?, ?)`)
    .run(customerId, `VINTEST${String(sequence).padStart(10, "0")}`, `${100 + sequence} ABC 02`, `qr_test_${sequence}`, `client_test_${sequence}`)).lastInsertRowid);
  return { customerId, vehicleId };
}

type JobItem = { system: "engine" | "transmission"; expectedMl: number; actualMl?: number };
type Job = {
  jobId: number; code: string; paymentId: number; customerId: number; vehicleId: number;
  productId: number; containerId: number; token: string; itemIds: number[];
};

/**
 * Оплаченная работа в очереди — то, что оставляет после себя приёмка:
 * платёж, задание, позиции масла (резерв в бочке) и QR для механика.
 */
async function newJob(options: {
  mechanicId: number;
  status?: "ready" | "in_progress" | "completed" | "cancelled";
  amountTiyn?: number;
  method?: "kaspi" | "transfer" | "cash" | "card" | "other";
  items?: JobItem[];
  barrel?: { productId: number; containerId: number };
} = { mechanicId: daniyar.id }): Promise<Job> {
  const status = options.status ?? "ready";
  const barrel = options.barrel ?? await newBarrel();
  const { customerId, vehicleId } = await newCustomerVehicle();
  const method = options.method ?? "kaspi";
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments
    (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, ?, ?, ?, 'confirmed')`).run(customerId, MANAGER_ID, options.amountTiyn ?? 1_500_000, method, method)).lastInsertRowid);
  const code = `NNN-TEST-${String(sequence).padStart(4, "0")}`;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status)
    VALUES (?, ?, ?, ?, ?, ?, 'engine', ?)`).run(code, customerId, vehicleId, options.mechanicId, MANAGER_ID, paymentId, status)).lastInsertRowid);
  const itemIds: number[] = [];
  for (const item of options.items ?? [{ system: "engine", expectedMl: 4000 }]) {
    itemIds.push(Number((await db.prepare(`INSERT INTO service_job_items
      (job_id, system, product_id, container_id, expected_volume_ml, actual_volume_ml)
      VALUES (?, ?, ?, ?, ?, ?)`).run(jobId, item.system, barrel.productId, barrel.containerId, item.expectedMl, item.actualMl ?? null)).lastInsertRowid));
  }
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + 48 * 3_600_000).toISOString();
  // Открытая работа — QR уже отсканирован.
  await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at, used_at) VALUES (?, ?, ?, ?)")
    .run(jobId, sha256(token), expiresAt, status === "in_progress" ? new Date().toISOString() : null);
  return { jobId, code, paymentId, customerId, vehicleId, productId: barrel.productId, containerId: barrel.containerId, token, itemIds };
}

// ---------------------------------------------------------------------------
// Запросы от лица сотрудников
// ---------------------------------------------------------------------------

function cookieFor(role: StaffRole, employeeId?: number): string {
  return `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role, employeeId))}`;
}

function post(url: string, body: unknown, cookie: string | null): Request {
  return new Request(`https://nnn.test${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function payload(response: Response): Promise<Record<string, unknown>> {
  return await response.json().catch(() => ({})) as Record<string, unknown>;
}

const manager = () => cookieFor("manager");
const owner = () => cookieFor("owner");
const mechanic = (employeeId: number) => cookieFor("mechanic", employeeId);

async function cancel(body: unknown, cookie: string | null = manager()) {
  const response = await cancelRoute.POST(post("/api/manager/job-cancel", body, cookie));
  return { status: response.status, body: await payload(response) };
}
async function refund(body: unknown, cookie: string | null = manager()) {
  const response = await refundRoute.POST(post("/api/manager/payment-refund", body, cookie));
  return { status: response.status, body: await payload(response) };
}
async function correct(body: unknown, cookie: string | null = manager()) {
  const response = await correctionRoute.POST(post("/api/manager/payment-correction", body, cookie));
  return { status: response.status, body: await payload(response) };
}
/** Механик сканирует QR — тот же роут, что дёргает его телефон. */
async function scanQr(token: string, employeeId: number) {
  const response = await consumeRoute.POST(post("/api/mechanic/consume", { token }, mechanic(employeeId)));
  return { status: response.status, body: await payload(response) };
}
/** Что видит менеджер на рабочем столе: очередь и доступный остаток масла. */
async function desk(): Promise<{ queue: Array<{ id: number }>; products: Array<{ id: number; remainingMl: number | null }> }> {
  const response = await bootstrapRoute.GET(new Request("https://nnn.test/api/manager/bootstrap", { headers: { cookie: manager() } }));
  assert.equal(response.status, 200, "рабочий стол менеджера должен открываться");
  return await response.json() as { queue: Array<{ id: number }>; products: Array<{ id: number; remainingMl: number | null }> };
}

// ---------------------------------------------------------------------------
// Чтение состояния
// ---------------------------------------------------------------------------

async function jobRow(jobId: number) {
  return await db.prepare("SELECT status, mechanic_id AS mechanicId, payment_id AS paymentId FROM service_jobs WHERE id = ?")
    .get<{ status: string; mechanicId: number; paymentId: number }>(jobId) as { status: string; mechanicId: number; paymentId: number };
}
async function tokenHashes(jobId: number): Promise<string[]> {
  const rows = await db.prepare("SELECT token_hash AS hash FROM service_job_tokens WHERE job_id = ? ORDER BY id").all<{ hash: string }>(jobId);
  return rows.map((row) => row.hash);
}
async function paymentRow(paymentId: number) {
  return await db.prepare("SELECT status, amount_tiyn AS amountTiyn, method, payment_method AS paymentMethod, reference, manager_id AS managerId FROM manager_payments WHERE id = ?")
    .get<{ status: string; amountTiyn: number; method: string; paymentMethod: string; reference: string; managerId: number }>(paymentId) as
    { status: string; amountTiyn: number; method: string; paymentMethod: string; reference: string; managerId: number };
}
async function lastAudit(action: string, entityId: number): Promise<Record<string, unknown> | null> {
  const row = await db.prepare("SELECT actor_type AS actorType, actor_id AS actorId, details FROM audit_events WHERE action = ? AND entity_type = 'service_job' AND entity_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ actorType: string; actorId: string; details: string }>(action, String(entityId));
  return row ? { actorType: row.actorType, actorId: row.actorId, ...JSON.parse(row.details) as Record<string, unknown> } : null;
}
async function auditCount(action: string, entityId: number): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = ? AND entity_id = ?").get<{ total: number }>(action, String(entityId));
  return Number(row?.total ?? 0);
}
/** Выручка так, как её считает владелец: только подтверждённые платежи клиента. */
async function confirmedRevenue(customerId: number): Promise<number> {
  const row = await db.prepare("SELECT COALESCE(SUM(amount_tiyn), 0) AS total FROM manager_payments WHERE customer_id = ? AND status = 'confirmed'").get<{ total: number }>(customerId);
  return Number(row?.total ?? 0);
}
/** Возвраты по платежу — строки кассы в день выдачи денег. */
async function refundsFor(paymentId: number): Promise<Array<{ amountTiyn: number; method: string; reason: string }>> {
  return await db.prepare("SELECT amount_tiyn AS amountTiyn, method, reason FROM payment_refunds WHERE payment_id = ? ORDER BY id")
    .all<{ amountTiyn: number; method: string; reason: string }>(paymentId)
    .then((rows) => rows.map((row) => ({ ...row, amountTiyn: Number(row.amountTiyn) })))
    .catch(() => []);
}
async function notifications(customerId: number) {
  return await db.prepare("SELECT kind, title, body FROM client_notifications WHERE customer_id = ? ORDER BY id").all<{ kind: string; title: string; body: string }>(customerId)
    .catch(() => [] as Array<{ kind: string; title: string; body: string }>);
}
/** Та же проверка, что делает приёмка: есть ли по машине незакрытая работа. */
async function vehicleBusy(vehicleId: number): Promise<boolean> {
  const row = await db.prepare("SELECT id FROM service_jobs WHERE vehicle_id = ? AND status IN ('ready', 'in_progress') LIMIT 1").get(vehicleId);
  return Boolean(row);
}

// ===========================================================================
// «Передать другому»
// ===========================================================================

test("отмена без возврата: QR отозван, масло вернулось в доступный остаток, деньги остались в выручке, клиент уведомлён, машина свободна", async () => {
  const barrel = await newBarrel(20_000);
  const job = await newJob({ mechanicId: daniyar.id, barrel, items: [{ system: "engine", expectedMl: 4000 }] });

  // До отмены: на рабочем столе 4 литра держатся в резерве под этот заказ.
  const before = await desk();
  assert.ok(before.queue.some((entry) => Number(entry.id) === job.jobId), "заказ виден в очереди");
  const productBefore = before.products.find((entry) => Number(entry.id) === barrel.productId);
  assert.equal(Number(productBefore?.remainingMl), 16_000, "резерв уменьшает доступный остаток");
  assert.equal(await vehicleBusy(job.vehicleId), true);

  const result = await cancel({ jobId: job.jobId, reason: "Клиент уехал не дождавшись", refund: false });
  assert.equal(result.status, 200, `ожидали 200, получили ${result.status}: ${JSON.stringify(result.body)}`);
  assert.equal(result.body.cancelled, true);
  assert.equal(result.body.jobCode, job.code);
  assert.equal(result.body.releasedMl, 4000, "менеджер видит, сколько масла вернулось");
  assert.equal(result.body.refundedTiyn, 0, "деньги не возвращали");

  assert.equal((await jobRow(job.jobId)).status, "cancelled");
  assert.deepEqual(await tokenHashes(job.jobId), [], "QR отозван");
  assert.equal((await paymentRow(job.paymentId)).status, "confirmed", "без возврата платёж остаётся в выручке");
  assert.equal(await confirmedRevenue(job.customerId), 1_500_000);

  // Физически из бочки ничего не списывалось — меняется только резерв.
  const container = await db.prepare("SELECT remaining_ml AS remainingMl FROM containers WHERE id = ?").get<{ remainingMl: number }>(barrel.containerId);
  assert.equal(Number(container?.remainingMl), 20_000, "остаток бочки не трогаем — масло не заливалось");

  const after = await desk();
  assert.ok(!after.queue.some((entry) => Number(entry.id) === job.jobId), "заказ ушёл из очереди");
  const productAfter = after.products.find((entry) => Number(entry.id) === barrel.productId);
  assert.equal(Number(productAfter?.remainingMl), 20_000, "резерв снят — все 20 литров снова доступны");
  assert.equal(await vehicleBusy(job.vehicleId), false, "машину можно принять заново");

  // Старый QR у механика мёртв.
  const scan = await scanQr(job.token, daniyar.id);
  assert.equal(scan.status, 409, `QR отменённого заказа должен быть отклонён, а не ${scan.status}`);

  const audit = await lastAudit("job_cancelled", job.jobId);
  assert.ok(audit, "отмена записана в журнал");
  assert.equal(audit.reason, "Клиент уехал не дождавшись");
  assert.equal(audit.refund, false);
  assert.equal(audit.releasedMl, 4000);
  assert.equal(audit.amountTiyn, 1_500_000);
  assert.equal(audit.revokedTokens, 1);
  assert.equal(audit.previousStatus, "ready");

  const feed = await notifications(job.customerId);
  assert.equal(feed.length, 1, "клиенту ушло уведомление в приложение");
  assert.equal(feed[0].kind, "job_cancelled");
  assert.match(feed[0].title, new RegExp(job.code));
  assert.match(feed[0].body, /Клиент уехал не дождавшись/);
  assert.match(feed[0].body, /свяжитесь с менеджером/i, "без возврата клиенту объясняют, что делать с деньгами");
});

test("отмена с возвратом: в кассе появляется строка возврата, платёж остаётся принятым", async () => {
  const job = await newJob({ mechanicId: daniyar.id, amountTiyn: 2_000_000, method: "cash" });
  const result = await cancel({ jobId: job.jobId, reason: "Оформили по ошибке, деньги вернули", refund: true });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.refundedTiyn, 2_000_000);
  assert.equal(result.body.refundMethod, "cash", "вернули тем же способом, каким платили");
  // Деньги в тот день действительно приняли — платёж не переписывается задним
  // числом. Выдача — отдельная строка кассы в день возврата.
  assert.equal((await paymentRow(job.paymentId)).status, "confirmed", "платёж не сторнируется");
  assert.deepEqual(await refundsFor(job.paymentId), [{ amountTiyn: 2_000_000, method: "cash", reason: "Оформили по ошибке, деньги вернули" }]);
  const cancelledAudit = await lastAudit("job_cancelled", job.jobId);
  assert.equal(cancelledAudit?.refund, true);
  assert.equal(cancelledAudit?.refundedTiyn, 2_000_000);
  assert.equal(await auditCount("job_cancelled_refund", job.jobId), 1, "возврат виден в журнале отдельной строкой");
  const feed = await notifications(job.customerId);
  assert.match(feed[0]?.body ?? "", /Оплата возвращена наличными: 20\s000 ₸/);
});

test("отмена с возвратом после частичного возврата: доплачивается только остаток", async () => {
  const job = await newJob({ mechanicId: daniyar.id, amountTiyn: 2_000_000, method: "kaspi" });
  const partial = await refund({ jobId: job.jobId, amountKzt: 5_000, reason: "Клиент отказался от фильтра салона" });
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  const result = await cancel({ jobId: job.jobId, reason: "А потом и вовсе уехал", refund: true });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.refundedTiyn, 1_500_000, "возвращается ровно то, что ещё не вернули");
  assert.equal((await refundsFor(job.paymentId)).reduce((sum, row) => sum + row.amountTiyn, 0), 2_000_000);
});

test("отмена открытой работы (in_progress) тоже проходит и снимает резерв", async () => {
  const job = await newJob({ mechanicId: daniyar.id, status: "in_progress" });
  const result = await cancel({ jobId: job.jobId, reason: "Механик открыл, клиент передумал" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await jobRow(job.jobId)).status, "cancelled");
  assert.deepEqual(await tokenHashes(job.jobId), []);
  assert.equal((await lastAudit("job_cancelled", job.jobId))?.previousStatus, "in_progress");
});

test("частично сделанная работа: в остаток возвращается только несделанное", async () => {
  const job = await newJob({
    mechanicId: daniyar.id,
    status: "in_progress",
    items: [{ system: "engine", expectedMl: 4000, actualMl: 4000 }, { system: "transmission", expectedMl: 3000 }],
  });
  const result = await cancel({ jobId: job.jobId, reason: "Коробку решили не менять, клиент уехал" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.releasedMl, 3000, "двигатель уже залит — возвращается только резерв коробки");
  assert.equal((await lastAudit("job_cancelled", job.jobId))?.releasedMl, 3000);
});

test("повторная отмена и отмена завершённой работы — 409, состояние не меняется", async () => {
  const job = await newJob({ mechanicId: daniyar.id });
  assert.equal((await cancel({ jobId: job.jobId, reason: "Первая отмена" })).status, 200);
  const again = await cancel({ jobId: job.jobId, reason: "Вторая отмена", refund: true });
  assert.equal(again.status, 409, `повторная отмена должна быть отклонена, а не ${again.status}`);
  assert.match(String(again.body.error), /уже завершён или отменён/i);
  assert.equal((await paymentRow(job.paymentId)).status, "confirmed", "вторая попытка с refund не должна трогать платёж");
  assert.deepEqual(await refundsFor(job.paymentId), [], "и не должна записывать возврат");
  assert.equal(await auditCount("job_cancelled", job.jobId), 1, "в журнале одна отмена");
  assert.equal((await notifications(job.customerId)).length, 1, "клиенту не уходит второе уведомление");

  const done = await newJob({ mechanicId: daniyar.id, status: "completed" });
  const completed = await cancel({ jobId: done.jobId, reason: "Отмена сделанной работы" });
  assert.equal(completed.status, 409);
  assert.equal((await jobRow(done.jobId)).status, "completed");
  assert.equal((await tokenHashes(done.jobId)).length, 1, "QR завершённой работы не трогаем");
});

test("отмена несуществующего заказа — 409, а не 500", async () => {
  const result = await cancel({ jobId: 999_999, reason: "Проверка отказа" });
  assert.equal(result.status, 409);
  assert.match(String(result.body.error), /не найден/i);
});

test("отмена без сессии и с сессией механика — 401, заказ живой", async () => {
  const job = await newJob({ mechanicId: daniyar.id });
  const anonymous = await cancel({ jobId: job.jobId, reason: "Чужой запрос", refund: true }, null);
  assert.equal(anonymous.status, 401);
  const asMechanic = await cancel({ jobId: job.jobId, reason: "Механик отменяет", refund: true }, mechanic(daniyar.id));
  assert.equal(asMechanic.status, 401, "механик не должен отменять заказы и возвращать деньги");
  assert.equal((await jobRow(job.jobId)).status, "ready");
  assert.equal((await paymentRow(job.paymentId)).status, "confirmed");
  assert.equal((await tokenHashes(job.jobId)).length, 1);
});

test("отмена с битым телом — 400, а не 500", async () => {
  const job = await newJob({ mechanicId: daniyar.id });
  for (const [label, body] of [
    ["не JSON", "<html>504 Gateway Timeout</html>"],
    ["короткая причина", { jobId: job.jobId, reason: "нет" }],
    ["причина из пробелов", { jobId: job.jobId, reason: "      " }],
    ["refund строкой", { jobId: job.jobId, reason: "Проверка отказа", refund: "да" }],
    ["jobId строкой", { jobId: String(job.jobId), reason: "Проверка отказа" }],
    ["без причины", { jobId: job.jobId }],
  ] as const) {
    const result = await cancel(body);
    assert.equal(result.status, 400, `${label}: ожидали 400, получили ${result.status}`);
    assert.ok(typeof result.body.error === "string" && result.body.error.length > 0, `${label}: ошибка словами`);
  }
  assert.equal((await jobRow(job.jobId)).status, "ready");
});

// ===========================================================================
// «Исправить сумму»
// ===========================================================================

test("исправление суммы: старый платёж сторнируется, новый подтверждён, заказ смотрит на новый, журнал хранит было/стало", async () => {
  const job = await newJob({ mechanicId: daniyar.id, amountTiyn: 1_500_000, method: "kaspi" });
  const result = await correct({ jobId: job.jobId, amountKzt: 12_000, reason: "Пробили лишний ноль" });
  assert.equal(result.status, 200, `ожидали 200, получили ${result.status}: ${JSON.stringify(result.body)}`);
  assert.equal(result.body.corrected, true);
  assert.equal(result.body.jobCode, job.code);
  assert.equal(result.body.fromTiyn, 1_500_000);
  assert.equal(result.body.toTiyn, 1_200_000);
  assert.equal(result.body.method, "kaspi", "способ оплаты без указания не меняется");
  const newPaymentId = Number(result.body.paymentId);
  assert.notEqual(newPaymentId, job.paymentId, "исправление — новая запись, а не правка старой");

  const old = await paymentRow(job.paymentId);
  assert.equal(old.status, "cancelled", "старый платёж сторнирован");
  assert.equal(old.amountTiyn, 1_500_000, "старая сумма сохранена как была — видно, что исправляли");

  const fresh = await paymentRow(newPaymentId);
  assert.equal(fresh.status, "confirmed");
  assert.equal(fresh.amountTiyn, 1_200_000);
  assert.equal(fresh.method, "kaspi");
  assert.equal(fresh.paymentMethod, "kaspi");
  assert.equal(fresh.reference, `Исправление платежа #${job.paymentId}`, "в новой записи ссылка на исправленную");

  assert.equal((await jobRow(job.jobId)).paymentId, newPaymentId, "заказ теперь ссылается на верный платёж");
  assert.equal(await confirmedRevenue(job.customerId), 1_200_000, "в выручке — только верная сумма, без удвоения");

  const audit = await lastAudit("payment_corrected", job.jobId);
  assert.ok(audit, "исправление записано в журнал");
  assert.equal(audit.fromTiyn, 1_500_000);
  assert.equal(audit.toTiyn, 1_200_000);
  assert.equal(audit.fromPaymentId, job.paymentId);
  assert.equal(audit.toPaymentId, newPaymentId);
  assert.equal(audit.reason, "Пробили лишний ноль");
  assert.equal(audit.actorType, "manager");
});

test("повторное исправление ложится цепочкой, в выручке одна сумма; работает и по закрытой работе", async () => {
  const job = await newJob({ mechanicId: daniyar.id, status: "completed", amountTiyn: 1_500_000 });
  const first = await correct({ jobId: job.jobId, amountKzt: 12_000, reason: "Первое исправление" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await correct({ jobId: job.jobId, amountKzt: 13_000, reason: "Второе исправление" });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.fromTiyn, 1_200_000, "второе исправление отталкивается от уже исправленной суммы");
  assert.equal(second.body.toTiyn, 1_300_000);
  assert.equal(await confirmedRevenue(job.customerId), 1_300_000);
  const cancelled = await db.prepare("SELECT COUNT(*) AS total FROM manager_payments WHERE customer_id = ? AND status = 'cancelled'").get<{ total: number }>(job.customerId);
  assert.equal(Number(cancelled?.total), 2, "оба прежних платежа сторнированы и лежат в журнале");
  assert.equal(await auditCount("payment_corrected", job.jobId), 2);
});

test("вместе с суммой можно поменять способ оплаты", async () => {
  const job = await newJob({ mechanicId: daniyar.id, amountTiyn: 1_500_000, method: "kaspi" });
  const result = await correct({ jobId: job.jobId, amountKzt: 15_500, reason: "Заплатили наличными, а пробили Kaspi", paymentMethod: "cash" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const fresh = await paymentRow(Number(result.body.paymentId));
  assert.equal(fresh.method, "cash");
  assert.equal(fresh.paymentMethod, "cash");
  assert.equal((await lastAudit("payment_corrected", job.jobId))?.method, "cash");
});

test("границы суммы: та же — 409; отрицательная, дробная, сверх лимита — 400; ноль и 100 000 000 ₸ — проходят", async () => {
  const job = await newJob({ mechanicId: daniyar.id, amountTiyn: 1_500_000 });
  const same = await correct({ jobId: job.jobId, amountKzt: 15_000, reason: "Та же сумма" });
  assert.equal(same.status, 409, `та же сумма: ожидали 409, получили ${same.status}`);
  assert.match(String(same.body.error), /та же/i);
  assert.equal((await paymentRow(job.paymentId)).status, "confirmed", "при отказе платёж не сторнируется");

  for (const [label, amountKzt] of [["отрицательная", -1], ["дробная", 1500.5], ["сверх лимита", 100_000_001], ["строкой", "12000"]] as const) {
    const result = await correct({ jobId: job.jobId, amountKzt, reason: "Проверка границ" });
    assert.equal(result.status, 400, `${label}: ожидали 400, получили ${result.status}`);
  }
  assert.equal((await paymentRow(job.paymentId)).status, "confirmed");
  assert.equal(await auditCount("payment_corrected", job.jobId), 0, "отказы в журнал не пишутся");

  // Верхняя граница включительно.
  const top = await correct({ jobId: job.jobId, amountKzt: 100_000_000, reason: "Верхняя граница" });
  assert.equal(top.status, 200, JSON.stringify(top.body));
  assert.equal(top.body.toTiyn, 10_000_000_000);

  // Ноль допускается схемой: бесплатная переделка по гарантии.
  const zero = await correct({ jobId: job.jobId, amountKzt: 0, reason: "Переделка по гарантии — бесплатно" });
  assert.equal(zero.status, 200, JSON.stringify(zero.body));
  assert.equal(await confirmedRevenue(job.customerId), 0);
});

test("после возврата денег исправлять сумму нельзя — 409, платёж и возврат остаются как были", async () => {
  const job = await newJob({ mechanicId: daniyar.id, amountTiyn: 1_500_000 });
  assert.equal((await cancel({ jobId: job.jobId, reason: "Отмена с возвратом", refund: true })).status, 200);
  const result = await correct({ jobId: job.jobId, amountKzt: 10_000, reason: "Попытка исправить возвращённый" });
  assert.equal(result.status, 409, `ожидали 409, получили ${result.status}`);
  assert.match(String(result.body.error), /уже был возврат/i);
  // Сторно платежа с возвратом задвоило бы кассу: возврат остался бы на
  // отменённой строке, а новый платёж встал бы в приход целиком.
  assert.equal(await confirmedRevenue(job.customerId), 1_500_000, "платёж не сторнирован и не продублирован");
  assert.equal((await refundsFor(job.paymentId)).length, 1);
});

test("исправление суммы по отменённому заказу запрещено — деньги уходят из кассы только строкой возврата (#38)", async () => {
  const job = await newJob({ mechanicId: daniyar.id, amountTiyn: 1_500_000 });
  assert.equal((await cancel({ jobId: job.jobId, reason: "Отмена, деньги в кассе", refund: false })).status, 200);
  // Раньше «удержали за диагностику» делали правкой суммы: 10 000 ₸ исчезали
  // из кассы дня без следа. Теперь — только возвратом остатка.
  const result = await correct({ jobId: job.jobId, amountKzt: 5_000, reason: "Удержали за диагностику" });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.match(String(result.body.error), /отменён/i);
  assert.equal(await confirmedRevenue(job.customerId), 1_500_000, "платёж остался как был");
  const refunded = await refund({ jobId: job.jobId, amountKzt: 10_000, reason: "Вернули всё, кроме диагностики" });
  assert.equal(refunded.status, 200, JSON.stringify(refunded.body));
  assert.equal((await refundsFor(job.paymentId)).length, 1);
});

test("исправление несуществующего заказа — 409, а не 500", async () => {
  const result = await correct({ jobId: 999_999, amountKzt: 10_000, reason: "Проверка отказа" });
  assert.equal(result.status, 409);
  assert.match(String(result.body.error), /не найден/i);
});

test("исправление без сессии и с сессией механика — 401, платёж нетронут", async () => {
  const job = await newJob({ mechanicId: daniyar.id });
  const anonymous = await correct({ jobId: job.jobId, amountKzt: 1, reason: "Чужой запрос" }, null);
  assert.equal(anonymous.status, 401);
  const asMechanic = await correct({ jobId: job.jobId, amountKzt: 1, reason: "Механик правит деньги" }, mechanic(daniyar.id));
  assert.equal(asMechanic.status, 401, "механик не должен править суммы платежей");
  const payment = await paymentRow(job.paymentId);
  assert.equal(payment.status, "confirmed");
  assert.equal(payment.amountTiyn, 1_500_000);
  assert.equal((await jobRow(job.jobId)).paymentId, job.paymentId);
});

test("исправление с битым телом — 400, а не 500", async () => {
  const job = await newJob({ mechanicId: daniyar.id });
  for (const [label, body] of [
    ["не JSON", "<html>504 Gateway Timeout</html>"],
    ["короткая причина", { jobId: job.jobId, amountKzt: 10_000, reason: "нет" }],
    ["нет суммы", { jobId: job.jobId, reason: "Проверка отказа" }],
    ["чужой способ оплаты", { jobId: job.jobId, amountKzt: 10_000, reason: "Проверка отказа", paymentMethod: "crypto" }],
  ] as const) {
    const result = await correct(body);
    assert.equal(result.status, 400, `${label}: ожидали 400, получили ${result.status}`);
    assert.ok(typeof result.body.error === "string" && result.body.error.length > 0, `${label}: ошибка словами`);
  }
  assert.equal((await paymentRow(job.paymentId)).status, "confirmed");
});
