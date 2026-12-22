import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Журнал аудита для кнопок «Отозвать QR» / «Новый QR» (POST /api/manager/job-token).
 *
 * Роут пускает и менеджера, и владельца (isStaffRequest(request, ["manager","owner"])),
 * но в audit_events пишет актора жёстко: audit("manager", 1, ...). Проверяем,
 * что след в журнале соответствует тому, кто реально нажал кнопку — как это
 * делают соседние роуты через staffAuditIdentity(session) (job-cancel,
 * mechanic/consume).
 *
 * Запуск: node --test --experimental-strip-types tests/actions/audit-actor-job-token.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-audit-actor-")), "audit-actor.db");
process.env.DATABASE_PATH = databaseFile;
delete process.env.SUPABASE_DB_URL;
delete process.env.DATABASE_URL;
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-audit-actor-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";
process.env.APP_PUBLIC_ORIGIN = "https://crm.nnn-test.kz";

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
const { createStaffSession, STAFF_COOKIE_NAME, staffAuditIdentity } = await import("../../src/lib/staff-auth.ts");
const { sha256 } = await import("../../src/lib/receipt-verifier.ts");
const jobTokenRoute = await import("../../src/app/api/manager/job-token/route.ts");

const db = getDb();
assert.equal(db.dialect, "sqlite", "тест должен идти в локальную SQLite, а не в бой");

const MECHANIC_TOKEN_TTL_MS = 48 * 60 * 60_000;

const mechanicId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Данияр', 'mechanic', 1)").run()).lastInsertRowid);
const managerId = Number((await db.prepare("INSERT INTO managers (name, active) VALUES ('Асель', 1)").run()).lastInsertRowid);
const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol VMP', '5W-30', 'VW 504 00', 350000)`).run()).lastInsertRowid);
const containerId = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
  VALUES (?, 'BARREL-AA-001', 20000, 20000, 'open')`).run(productId)).lastInsertRowid);

let sequence = 0;

async function createJob(status: "ready" | "in_progress"): Promise<{ id: number; code: string }> {
  sequence += 1;
  const suffix = String(sequence).padStart(4, "0");
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)")
    .run("Айдос Сериков", `+7701300${suffix}`)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, 50, ?, ?, ?)`)
    .run(customerId, `VINAA${suffix}0000000000`, `777 AA ${suffix}`, `client_aa_${suffix}`, `key_aa_${suffix}`, `qr_aa_${suffix}`)).lastInsertRowid);
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments
    (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, 1500000, 'kaspi', 'kaspi', 'confirmed')`).run(customerId, managerId)).lastInsertRowid);
  const code = `AA-${suffix}`;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km)
    VALUES (?, ?, ?, ?, ?, ?, 'engine', ?, 60000)`)
    .run(code, customerId, vehicleId, mechanicId, managerId, paymentId, status)).lastInsertRowid);
  await db.prepare(`INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml)
    VALUES (?, 'engine', ?, ?, 4000)`).run(jobId, productId, containerId);
  const token = randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at, used_at) VALUES (?, ?, ?, ?)")
    .run(jobId, sha256(token), new Date(Date.now() + MECHANIC_TOKEN_TTL_MS).toISOString(), status === "ready" ? null : new Date().toISOString());
  return { id: jobId, code };
}

function cookieFor(role: "manager" | "owner"): string {
  return `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role))}`;
}

async function manageToken(jobId: number, action: "revoke" | "reissue", cookie: string): Promise<number> {
  const response = await jobTokenRoute.POST(new Request("https://crm.nnn-test.kz/api/manager/job-token", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ jobId, action }),
  }));
  return response.status;
}

async function lastAudit(action: string, jobId: number): Promise<{ actorType: string; actorId: string } | undefined> {
  return db.prepare(`SELECT actor_type AS actorType, actor_id AS actorId FROM audit_events
    WHERE action = ? AND entity_type = 'service_job' AND entity_id = ? ORDER BY id DESC LIMIT 1`)
    .get<{ actorType: string; actorId: string }>(action, String(jobId));
}

test("владелец отзывает QR — в журнале должен стоять владелец, а не «менеджер 1»", async () => {
  const job = await createJob("in_progress");
  assert.equal(await manageToken(job.id, "revoke", cookieFor("owner")), 200);
  const row = await lastAudit("job_token_revoked", job.id);
  assert.ok(row, "запись job_token_revoked есть");
  const expected = staffAuditIdentity({ role: "owner", exp: 0, nonce: "x", version: 2 });
  assert.equal(row.actorType, expected.actorType, `actor_type: ожидали «${expected.actorType}», в базе «${row.actorType}»`);
  assert.equal(row.actorId, String(expected.actorId), `actor_id: ожидали «${expected.actorId}», в базе «${row.actorId}»`);
});

test("владелец выпускает новый QR — в журнале должен стоять владелец, а не «менеджер 1»", async () => {
  const job = await createJob("ready");
  assert.equal(await manageToken(job.id, "reissue", cookieFor("owner")), 200);
  const row = await lastAudit("job_token_reissued", job.id);
  assert.ok(row, "запись job_token_reissued есть");
  const expected = staffAuditIdentity({ role: "owner", exp: 0, nonce: "x", version: 2 });
  assert.equal(row.actorType, expected.actorType, `actor_type: ожидали «${expected.actorType}», в базе «${row.actorType}»`);
  assert.equal(row.actorId, String(expected.actorId), `actor_id: ожидали «${expected.actorId}», в базе «${row.actorId}»`);
});

test("менеджер отзывает QR — actor_id должен совпадать с тем, что пишут соседние роуты (staffAuditIdentity), а не быть жёстко «1»", async () => {
  // job-cancel пишет для менеджера actor_id = "manager"; здесь — "1".
  // Один и тот же человек в журнале выглядит двумя разными акторами.
  const job = await createJob("ready");
  assert.equal(await manageToken(job.id, "revoke", cookieFor("manager")), 200);
  const row = await lastAudit("job_token_revoked", job.id);
  assert.ok(row);
  const expected = staffAuditIdentity({ role: "manager", exp: 0, nonce: "x", version: 2 });
  assert.equal(row.actorType, expected.actorType);
  assert.equal(row.actorId, String(expected.actorId), `actor_id: ожидали «${expected.actorId}», в базе «${row.actorId}»`);
});
