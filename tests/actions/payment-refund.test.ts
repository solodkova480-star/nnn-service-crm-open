import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Возвраты денег клиенту: /api/manager/payment-refund.
 *
 * Платёж — факт получения денег и не исчезает; возврат — отдельная строка
 * кассы в день выдачи. Проверяется: частичный и полный возврат, потолок «не
 * больше невозвращённого остатка», права, сводка владельца (приход остаётся,
 * возвраты отдельной строкой, чистая выручка меньше) и карточка клиента.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/payment-refund.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-refund-")), "refund.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-refunds-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-test-pin-0123456";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;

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
const { customerCard } = await import("../../src/lib/customer-search.server.ts");
const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");

const db = getDb();
const MANAGER_ID = 1;
const mechanic = await createMechanic({ name: "Данияр Тестов", phone: "+77010000001", login: "daniyar.r", password: "secret-123" }, { actorType: "owner", actorId: "owner" }, db);
let sequence = 0;

async function newJob(options: { amountTiyn?: number; method?: string; status?: "ready" | "completed" } = {}) {
  sequence += 1;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run("Айдос Сериков", `+7702${String(2_000_000 + sequence).padStart(7, "0")}`)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, ?, ?)`)
    .run(customerId, `VINREFUND${String(sequence).padStart(8, "0")}`, `${200 + sequence} RFD 02`, `qr_refund_${sequence}`, `client_refund_${sequence}`)).lastInsertRowid);
  const method = options.method ?? "kaspi";
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments
    (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, ?, ?, ?, 'confirmed')`).run(customerId, MANAGER_ID, options.amountTiyn ?? 2_000_000, method, method)).lastInsertRowid);
  const status = options.status ?? "completed";
  const code = `NNN-RFD-${String(sequence).padStart(4, "0")}`;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, 'engine', ?, ?)`)
    .run(code, customerId, vehicleId, mechanic.id, MANAGER_ID, paymentId, status, status === "completed" ? new Date().toISOString() : null)).lastInsertRowid);
  return { jobId, code, paymentId, customerId, vehicleId };
}

function cookieFor(role: "manager" | "mechanic" | "owner", employeeId?: number): string {
  return `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role, employeeId))}`;
}
async function refund(body: unknown, cookie: string | null = cookieFor("manager")) {
  const response = await refundRoute.POST(new Request("https://nnn.test/api/manager/payment-refund", {
    method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}
async function refundState(jobId: number) {
  const response = await refundRoute.GET(new Request(`https://nnn.test/api/manager/payment-refund?jobId=${jobId}`, { headers: { cookie: cookieFor("manager") } }));
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}
async function summary() {
  const response = await summaryRoute.GET(new Request("https://nnn.test/api/owner/summary", { headers: { cookie: cookieFor("owner") } }));
  assert.equal(response.status, 200);
  return await response.json() as Record<string, unknown>;
}
async function notifications(customerId: number) {
  return await db.prepare("SELECT kind, title, body FROM client_notifications WHERE customer_id = ? ORDER BY id").all<{ kind: string; title: string; body: string }>(customerId).catch(() => []);
}

test("частичный возврат: строка кассы, остаток по платежу, уведомление клиенту, журнал", async () => {
  const job = await newJob({ amountTiyn: 2_000_000, method: "kaspi" });
  const result = await refund({ jobId: job.jobId, amountKzt: 5_000, reason: "Недолили полбанки — компенсация" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.amountTiyn, 500_000);
  assert.equal(result.body.method, "kaspi", "без явного способа возвращают тем же, каким платили");
  assert.equal(result.body.remainingTiyn, 1_500_000);
  assert.equal(result.body.jobStatus, "completed", "работа остаётся закрытой — возврат её не отменяет");

  const payment = await db.prepare("SELECT status FROM manager_payments WHERE id = ?").get<{ status: string }>(job.paymentId);
  assert.equal(payment?.status, "confirmed", "платёж не трогаем — деньги приняли по-настоящему");

  const state = await refundState(job.jobId);
  assert.equal(state.status, 200);
  assert.equal(state.body.paidTiyn, 2_000_000);
  assert.equal(state.body.refundedTiyn, 500_000);
  assert.equal(state.body.availableTiyn, 1_500_000);
  assert.equal((state.body.refunds as unknown[]).length, 1);

  const feed = await notifications(job.customerId);
  assert.equal(feed.length, 1);
  assert.match(feed[0].title, /Возврат 5\s000 ₸/);
  assert.match(feed[0].body, /Недолили полбанки/);
  assert.match(feed[0].body, /на Kaspi/);

  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'payment_refunded' AND entity_id = ? ORDER BY id DESC LIMIT 1").get<{ details: string }>(String(job.jobId));
  const details = JSON.parse(audit?.details ?? "{}") as Record<string, unknown>;
  assert.equal(details.amountTiyn, 500_000);
  assert.equal(details.jobCode, job.code);
});

test("сумма больше невозвращённого остатка — 409; сумма 0 — вернуть весь остаток; после полного возврата — нечего", async () => {
  const job = await newJob({ amountTiyn: 1_000_000, method: "cash" });
  const tooMuch = await refund({ jobId: job.jobId, amountKzt: 12_000, reason: "Слишком много" });
  assert.equal(tooMuch.status, 409, JSON.stringify(tooMuch.body));
  assert.match(String(tooMuch.body.error), /не больше 10\s000 ₸/);

  const rest = await refund({ jobId: job.jobId, amountKzt: 0, method: "card", reason: "Вернули всё на карту" });
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.amountTiyn, 1_000_000);
  assert.equal(rest.body.method, "card", "явный способ сильнее способа платежа");
  assert.equal(rest.body.remainingTiyn, 0);

  const again = await refund({ jobId: job.jobId, amountKzt: 100, reason: "Ещё разок" });
  assert.equal(again.status, 409);
  assert.match(String(again.body.error), /уже возвращено всё/i);
  const total = await db.prepare("SELECT COALESCE(SUM(amount_tiyn), 0) AS total FROM payment_refunds WHERE payment_id = ?").get<{ total: number }>(job.paymentId);
  assert.equal(Number(total?.total), 1_000_000, "возвратов ровно на сумму платежа, не больше");
});

test("права и валидация: механик и аноним — 401, короткая причина и чужой заказ — отказ без 500", async () => {
  const job = await newJob();
  assert.equal((await refund({ jobId: job.jobId, amountKzt: 1_000, reason: "Механик возвращает" }, cookieFor("mechanic", mechanic.id))).status, 401);
  assert.equal((await refund({ jobId: job.jobId, amountKzt: 1_000, reason: "Аноним" }, null)).status, 401);
  assert.equal((await refund({ jobId: job.jobId, amountKzt: 1_000, reason: "мало" })).status, 400);
  assert.equal((await refund({ jobId: job.jobId, amountKzt: -5, reason: "Отрицательная сумма" })).status, 400);
  const missing = await refund({ jobId: 999_999, amountKzt: 1_000, reason: "Нет такого заказа" });
  assert.equal(missing.status, 409);
  assert.match(String(missing.body.error), /не найден/i);
  const state = await refundState(999_999);
  assert.equal(state.status, 404);
  assert.equal((await db.prepare("SELECT COUNT(*) AS total FROM payment_refunds WHERE job_id = ?").get<{ total: number }>(job.jobId))?.total, 0);
});

test("владелец тоже может оформить возврат — по открытой работе, не отменяя её", async () => {
  const job = await newJob({ status: "ready", amountTiyn: 1_800_000 });
  const result = await refund({ jobId: job.jobId, amountKzt: 3_000, reason: "Клиент отказался от фильтра салона" }, cookieFor("owner"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.jobStatus, "ready");
  const row = await db.prepare("SELECT status FROM service_jobs WHERE id = ?").get<{ status: string }>(job.jobId);
  assert.equal(row?.status, "ready", "работа осталась в очереди");
});

test("сводка владельца: приход остаётся, возвраты отдельной строкой по способам, чистая выручка меньше", async () => {
  const before = await summary();
  const job = await newJob({ amountTiyn: 3_000_000, method: "cash" });
  assert.equal((await refund({ jobId: job.jobId, amountKzt: 7_000, reason: "Компенсация за царапину на бампере" })).status, 200);
  const after = await summary();

  const metrics = (state: Record<string, unknown>) => state.metrics as Record<string, number>;
  const cash = (state: Record<string, unknown>) => Number((state.revenueByMethod as Array<{ method: string; amountTiyn: number }>).find((row) => row.method === "cash")?.amountTiyn ?? 0);
  const refunds = (state: Record<string, unknown>) => state.refunds as { totalTiyn: number; count: number; byMethod: Array<{ method: string; amountTiyn: number; refunds: number }> };

  assert.equal(cash(after) - cash(before), 3_000_000, "приход наличными не уменьшился задним числом");
  assert.equal(refunds(after).totalTiyn - refunds(before).totalTiyn, 700_000);
  assert.equal(refunds(after).count - refunds(before).count, 1);
  const cashRefund = refunds(after).byMethod.find((row) => row.method === "cash");
  assert.equal(Number(cashRefund?.amountTiyn ?? 0) - Number(refunds(before).byMethod.find((row) => row.method === "cash")?.amountTiyn ?? 0), 700_000);
  assert.equal(Number(metrics(after).jobRevenueTiyn) - Number(metrics(before).jobRevenueTiyn), 3_000_000, "валовая выручка по закрытым работам как была");
  assert.equal(Number(metrics(after).netRevenueTiyn) - Number(metrics(before).netRevenueTiyn), 2_300_000, "чистыми — минус возврат");
  assert.equal(Number(metrics(after).refundsTiyn) - Number(metrics(before).refundsTiyn), 700_000);
});

test("карточка клиента показывает, сколько по работе уже вернули", async () => {
  const job = await newJob({ amountTiyn: 2_500_000 });
  assert.equal((await refund({ jobId: job.jobId, amountKzt: 2_500, reason: "Вернули за лишний фильтр" })).status, 200);
  const card = await customerCard(db, job.customerId);
  assert.ok(card);
  const visit = card!.vehicles[0]?.visits.find((entry) => entry.code === job.code);
  assert.ok(visit, "визит есть в карточке");
  assert.equal(visit!.jobId, job.jobId);
  assert.equal(visit!.amountTiyn, 2_500_000);
  assert.equal(visit!.refundedTiyn, 250_000);
});
