import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Кнопка «Проверить» на экране механика (src/app/mechanic/page.tsx, consume()).
 *
 * За ней два маршрута: одноразовый QR задания уходит в /api/mechanic/consume,
 * постоянный QR машины NNN:VEHICLE:<qr_public_id> — в /api/mechanic/vehicle.
 * Владелец жалуется: вставил токен, нажал — крутится. Здесь проверяется, что
 * сервер на каждый исход отвечает понятным кодом (401/400/403/404/409), а не
 * падает, и что задание после сканирования оказывается в том состоянии, о
 * котором говорит экран.
 *
 * База настоящая (SQLite со всей схемой), обработчики настоящие. Наружу не
 * уходит ничего: WhatsApp и внешний подбор по VIN подменены заглушками.
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-mechanic-qr-")), "mechanic-qr.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-mechanic-qr-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;

/**
 * Подбор по VIN ходит в jsfilter.jp, NHTSA и каталоги масел с лимитом 24 с.
 * В тесте вместо него — модуль в data:-URL: отвечает мгновенно, помнит вызовы
 * и по команде теста падает, чтобы проверить, как маршрут переживает отказ.
 */
const vehicleLookupStub = `data:text/javascript,${encodeURIComponent(`
export const calls = [];
export const state = { failWith: null };
export async function lookupVehicle(vin, hints = {}) {
  calls.push({ vin, hints });
  if (state.failWith) throw new Error(state.failWith);
  const oil = { partNumber: "C-111", url: "https://stub.local/c-111", source: "stub", confidence: "catalog" };
  return {
    applications: [{ make: "Toyota", model: "Camry", engineCode: "2AR-FE", bodyCode: "ASV50", engineVolumeCc: 2494, filters: { oil: [oil], air: [], fuel: [], cabin: [], transmission: [] } }],
    oilFilters: [oil],
    serviceFilters: { oil: [oil], air: [], fuel: [], cabin: [], transmission: [] },
    oilSpecifications: [{ component: "Моторное масло", system: "engine", viscosity: "0W-20", approvals: ["API SP"], capacity: "4,4 л", note: "", source: "stub" }],
  };
}
`)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
    if (specifier === "@/lib/vehicle-lookup") return { url: vehicleLookupStub, shortCircuit: true };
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
const { sha256 } = await import("../../src/lib/receipt-verifier.ts");
const lookupStub = await import(vehicleLookupStub) as { calls: Array<{ vin: string }>; state: { failWith: string | null } };
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");
const vehicleRoute = await import("../../src/app/api/mechanic/vehicle/route.ts");

const db = getDb();

type StaffRole = "mechanic" | "manager" | "owner";

function staffHeaders(role: StaffRole, employeeId?: number): Record<string, string> {
  const token = createStaffSession(role, employeeId);
  return { "content-type": "application/json", cookie: `${STAFF_COOKIE_NAME}=${encodeURIComponent(token)}` };
}

/** Один POST в настоящий обработчик; тело — JSON или сырая строка. */
async function post(
  handler: (request: Request) => Promise<Response>,
  route: string,
  body: unknown,
  headers: Record<string, string> = { "content-type": "application/json" },
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await handler(new Request(`https://nnn.local${route}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, payload };
}

const consume = (body: unknown, headers?: Record<string, string>) => post(consumeRoute.POST, "/api/mechanic/consume", body, headers);
const openVehicle = (body: unknown, headers?: Record<string, string>) => post(vehicleRoute.POST, "/api/mechanic/vehicle", body, headers);

// Задник цеха: два действующих механика, один отключённый, менеджер, масло.
const mechanicA = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Данияр', 'mechanic', 1)").run()).lastInsertRowid);
const mechanicB = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Ержан', 'mechanic', 1)").run()).lastInsertRowid);
const mechanicFired = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Уволенный', 'mechanic', 0)").run()).lastInsertRowid);
const managerId = Number((await db.prepare("INSERT INTO managers (name, active) VALUES ('Асель', 1)").run()).lastInsertRowid);
const engineOil = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol VMP', '5W-30', 'VW 504 00', 350000)`).run()).lastInsertRowid);
const engineBarrel = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
  VALUES (?, 'BARREL-QR-ENGINE', 20000, 20000, 'open')`).run(engineOil)).lastInsertRowid);
const atf = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol ATF WS', 'ATF', 'Toyota WS', 420000)`).run()).lastInsertRowid);
const atfBarrel = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
  VALUES (?, 'BARREL-QR-ATF', 20000, 20000, 'open')`).run(atf)).lastInsertRowid);

let sequence = 0;

/** Клиент и машина с постоянным QR — как их заводит приёмка менеджера. */
async function newVehicle(): Promise<{ customerId: number; vehicleId: number; qrPublicId: string; vin: string }> {
  sequence += 1;
  const phone = `+7702${String(sequence).padStart(7, "0")}`;
  const vin = `JTNBQR${String(sequence).padStart(11, "0")}`;
  const qrPublicId = `car_qr_test_${String(sequence).padStart(4, "0")}_${randomBytes(6).toString("hex")}`;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run("Айдос Сериков", phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 80000, 40, ?, ?, ?)`)
    .run(customerId, vin, `777 QR ${String(sequence).padStart(2, "0")}`, `client_qr_${sequence}`, vin, qrPublicId)).lastInsertRowid);
  return { customerId, vehicleId, qrPublicId, vin };
}

/**
 * Задание механику с одноразовым QR — ровно так, как его выпускает приёмка
 * (src/app/api/manager/intake/route.ts:516): статус ready, токен на 48 часов.
 */
async function issueJob(options: {
  mechanicId?: number;
  scope?: "engine" | "transmission" | "both" | "filters";
  vehicle?: { customerId: number; vehicleId: number };
  ttlMs?: number;
} = {}): Promise<{ jobId: number; token: string; tokenId: number; customerId: number; vehicleId: number; itemIds: number[] }> {
  const vehicle = options.vehicle ?? await newVehicle();
  const mechanicId = options.mechanicId ?? mechanicA;
  const scope = options.scope ?? "engine";
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, 1800000, 'kaspi', 'kaspi', 'confirmed')`).run(vehicle.customerId, managerId)).lastInsertRowid);
  sequence += 1;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km, service_filters)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', 80000, ?)`)
    .run(`NNN-QR-${sequence}`, vehicle.customerId, vehicle.vehicleId, mechanicId, managerId, paymentId, scope,
      JSON.stringify({ oil: [{ partNumber: "W 712/95", source: "MANN" }] }))).lastInsertRowid);
  const itemIds: number[] = [];
  if (scope === "engine" || scope === "both") {
    itemIds.push(Number((await db.prepare(`INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml, reference_volume_ml)
      VALUES (?, 'engine', ?, ?, 4000, 4000)`).run(jobId, engineOil, engineBarrel)).lastInsertRowid));
  }
  if (scope === "transmission" || scope === "both") {
    itemIds.push(Number((await db.prepare(`INSERT INTO service_job_items (job_id, system, variant_code, product_id, container_id, expected_volume_ml, reference_volume_ml)
      VALUES (?, 'transmission', 'U760E', ?, ?, 3500, 3500)`).run(jobId, atf, atfBarrel)).lastInsertRowid));
  }
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + (options.ttlMs ?? 48 * 60 * 60_000)).toISOString();
  const tokenId = Number((await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at) VALUES (?, ?, ?)")
    .run(jobId, sha256(token), expiresAt)).lastInsertRowid);
  return { jobId, token, tokenId, customerId: vehicle.customerId, vehicleId: vehicle.vehicleId, itemIds };
}

async function jobState(jobId: number): Promise<{ status: string; usedAt: string | null }> {
  const job = await db.prepare("SELECT status FROM service_jobs WHERE id = ?").get<{ status: string }>(jobId);
  const token = await db.prepare("SELECT used_at AS usedAt FROM service_job_tokens WHERE job_id = ? ORDER BY id DESC LIMIT 1").get<{ usedAt: string | null }>(jobId);
  return { status: String(job?.status), usedAt: token?.usedAt ?? null };
}

// ---------------------------------------------------------------------------
// Одноразовый QR задания — /api/mechanic/consume
// ---------------------------------------------------------------------------

test("consume: без входа сотрудника — 401, а не падение", async () => {
  const { token } = await issueJob();
  const result = await consume({ token });
  assert.equal(result.status, 401);
  assert.equal(result.payload.error, "Нужен вход сотрудника");
});

test("consume: мусор вместо токена — 400 с понятным текстом", async () => {
  const headers = staffHeaders("mechanic", mechanicA);
  const short = await consume({ token: "abc" }, headers);
  assert.equal(short.status, 400);
  assert.equal(short.payload.error, "Некорректный QR");

  // Тело не JSON (так выглядит запрос, который побился на дороге).
  const broken = await consume("это не json", headers);
  assert.equal(broken.status, 400, "не-JSON должен давать 400, а не 500");
});

test("consume: неизвестный токен — 409 «QR не найден», без сюрпризов", async () => {
  const result = await consume({ token: randomBytes(32).toString("base64url") }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409);
  assert.equal(result.payload.error, "QR не найден");
});

test("consume: действующий QR открывает задание — статус in_progress, used_at проставлен", async () => {
  const job = await issueJob({ scope: "both" });
  const result = await consume({ token: job.token }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.status, "job_authorized");
  const payloadJob = result.payload.job as Record<string, unknown>;
  assert.equal(Number(payloadJob.jobId), job.jobId);
  assert.equal(payloadJob.status, "in_progress");
  assert.equal(payloadJob.resumed, false);
  assert.equal(payloadJob.canOverrideVolume, false, "механик не может отклоняться от норматива");
  assert.equal((payloadJob.items as unknown[]).length, 2, "две позиции масла: двигатель и коробка");
  assert.deepEqual(payloadJob.completedItems, [], "ничего ещё не залито");
  assert.equal(payloadJob.mechanicName, "Данияр");

  const state = await jobState(job.jobId);
  assert.equal(state.status, "in_progress");
  assert.ok(state.usedAt, "первое сканирование гасит QR: used_at должен быть заполнен");

  const audit = await db.prepare("SELECT action FROM audit_events WHERE entity_type = 'service_job' AND entity_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ action: string }>(String(job.jobId));
  assert.equal(audit?.action, "manager_job_token_consumed");
});

test("consume: повторное сканирование того же QR продолжает работу (resumed), а не отклоняет", async () => {
  const job = await issueJob();
  const headers = staffHeaders("mechanic", mechanicA);
  const first = await consume({ token: job.token }, headers);
  assert.equal(first.status, 200);
  const usedAtAfterFirst = (await jobState(job.jobId)).usedAt;

  // Механик закрыл вкладку, открыл снова, отсканировал ещё раз.
  const second = await consume({ token: job.token }, headers);
  assert.equal(second.status, 200, "открытое задание должно открываться повторно");
  assert.equal((second.payload.job as Record<string, unknown>).resumed, true);
  assert.equal((await jobState(job.jobId)).usedAt, usedAtAfterFirst, "used_at не перезаписывается при продолжении");
});

test("consume: QR открытого задания действует и после expires_at — пока работа не закрыта", async () => {
  // Текущее поведение (consume/route.ts:41-43): у использованного токена срок
  // не проверяется вовсе — проверяется только, что работа ещё in_progress.
  // Именно этого хочет владелец: QR живёт до завершения работы.
  const job = await issueJob();
  const headers = staffHeaders("mechanic", mechanicA);
  assert.equal((await consume({ token: job.token }, headers)).status, 200);

  // Прошло больше двух суток: срок токена истёк по календарю.
  await db.prepare("UPDATE service_job_tokens SET expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 60 * 60_000).toISOString(), job.tokenId);
  const later = await consume({ token: job.token }, headers);
  assert.equal(later.status, 200, "открытое задание не должно закрываться по сроку QR");
  assert.equal((later.payload.job as Record<string, unknown>).resumed, true);
});

test("consume: неоткрытый QR со сроком в прошлом — 409 «Срок действия QR истек», задание не трогается", async () => {
  // Срок проверяется ТОЛЬКО на первом сканировании (consume/route.ts:45).
  // Заказ, принятый в пятницу вечером и не открытый до понедельника
  // (TTL 48 ч, intake/route.ts:27), механик открыть уже не сможет.
  const job = await issueJob({ ttlMs: -60_000 });
  const result = await consume({ token: job.token }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409);
  assert.equal(result.payload.error, "Срок действия QR истек");
  const state = await jobState(job.jobId);
  assert.equal(state.status, "ready", "просроченный QR не должен менять статус задания");
  assert.equal(state.usedAt, null, "и не должен гаситься");
});

test("consume: чужой QR — 403, задание другого механика не открывается", async () => {
  const job = await issueJob({ mechanicId: mechanicA });
  const result = await consume({ token: job.token }, staffHeaders("mechanic", mechanicB));
  assert.equal(result.status, 403);
  assert.equal(result.payload.error, "Работа назначена другому механику");
  const state = await jobState(job.jobId);
  assert.equal(state.status, "ready", "чужое сканирование не должно переводить работу в in_progress");
  assert.equal(state.usedAt, null, "и не должно гасить QR — свой механик ещё придёт");
});

test("consume: менеджер и владелец открывают задание за механика (override) и получают право на отклонение объёма", async () => {
  const job = await issueJob({ mechanicId: mechanicA });
  const asManager = await consume({ token: job.token }, staffHeaders("manager"));
  assert.equal(asManager.status, 200, JSON.stringify(asManager.payload));
  assert.equal((asManager.payload.job as Record<string, unknown>).canOverrideVolume, true);

  const audit = await db.prepare("SELECT details FROM audit_events WHERE entity_type = 'service_job' AND entity_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ details: string }>(String(job.jobId));
  const details = JSON.parse(audit?.details ?? "{}") as Record<string, unknown>;
  assert.equal(details.assignmentOverride, true, "в журнале должно быть видно, что открыл не назначенный механик");

  const asOwner = await consume({ token: job.token }, staffHeaders("owner"));
  assert.equal(asOwner.status, 200, "владелец продолжает открытое задание");
  assert.equal((asOwner.payload.job as Record<string, unknown>).resumed, true);
});

test("consume: отключённый механик — 403 даже со своим QR", async () => {
  const job = await issueJob({ mechanicId: mechanicFired });
  const result = await consume({ token: job.token }, staffHeaders("mechanic", mechanicFired));
  assert.equal(result.status, 403);
  assert.equal(result.payload.error, "Учётная запись механика отключена");
});

test("consume: QR завершённой работы — 409 «QR уже использован, а работа закрыта или отменена»", async () => {
  const job = await issueJob();
  const headers = staffHeaders("mechanic", mechanicA);
  assert.equal((await consume({ token: job.token }, headers)).status, 200);
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = ? WHERE id = ?").run(new Date().toISOString(), job.jobId);
  const result = await consume({ token: job.token }, headers);
  assert.equal(result.status, 409);
  assert.equal(result.payload.error, "QR уже использован, а работа закрыта или отменена");
});

test("consume: QR отменённого задания (не открывалось) — 409, задание остаётся отменённым", async () => {
  const job = await issueJob();
  await db.prepare("UPDATE service_jobs SET status = 'cancelled' WHERE id = ?").run(job.jobId);
  const result = await consume({ token: job.token }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409);
  assert.equal(result.payload.error, "Задание уже открыто, завершено или отменено");
  assert.equal((await jobState(job.jobId)).status, "cancelled");
});

test("consume: после отзыва QR менеджером старый токен даёт «QR не найден», а не открывает работу", async () => {
  // Отзыв (manager/job-token/route.ts:38) удаляет токены задания целиком.
  const job = await issueJob();
  await db.prepare("DELETE FROM service_job_tokens WHERE job_id = ?").run(job.jobId);
  const result = await consume({ token: job.token }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409);
  assert.equal(result.payload.error, "QR не найден");
});

test("consume: задание «только фильтры» открывается без позиций масла, но с артикулами", async () => {
  const job = await issueJob({ scope: "filters" });
  const result = await consume({ token: job.token }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  const payloadJob = result.payload.job as Record<string, unknown>;
  assert.deepEqual(payloadJob.items, []);
  const filters = payloadJob.serviceFilters as Record<string, Array<{ partNumber: string }>>;
  assert.equal(filters.oil?.[0]?.partNumber, "W 712/95", "механик должен видеть, какой фильтр ставить");
});

test("consume: два устройства сканируют один QR одновременно — обе стороны получают задание, статус один", async () => {
  const job = await issueJob();
  const headers = staffHeaders("mechanic", mechanicA);
  const [left, right] = await Promise.all([consume({ token: job.token }, headers), consume({ token: job.token }, headers)]);
  assert.deepEqual([left.status, right.status], [200, 200], "гонка не должна давать 500 или ложный «уже использован»");
  const resumedFlags = [left, right].map((result) => (result.payload.job as Record<string, unknown>).resumed).sort();
  assert.deepEqual(resumedFlags, [false, true], "ровно одно сканирование считается первым");
  assert.equal((await jobState(job.jobId)).status, "in_progress");
});

// ---------------------------------------------------------------------------
// Постоянный QR машины — /api/mechanic/vehicle
// ---------------------------------------------------------------------------

test("vehicle: без входа — 401", async () => {
  const car = await newVehicle();
  const result = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` });
  assert.equal(result.status, 401);
});

test("vehicle: короткий или битый токен — 400", async () => {
  const headers = staffHeaders("mechanic", mechanicA);
  assert.equal((await openVehicle({ token: "car_1" }, headers)).status, 400);
  assert.equal((await openVehicle("{oops", headers)).status, 400);
});

test("vehicle: незнакомая машина — 404 «Автомобиль по этому токену не найден»", async () => {
  const result = await openVehicle({ token: "NNN:VEHICLE:car_nobody_knows_this_0000" }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 404);
  assert.equal(result.payload.error, "Автомобиль по этому токену не найден");
});

test("vehicle: постоянный QR открывает карточку — с префиксом NNN:VEHICLE: и без него", async () => {
  const car = await newVehicle();
  const headers = staffHeaders("mechanic", mechanicA);
  lookupStub.calls.length = 0;

  const prefixed = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` }, headers);
  assert.equal(prefixed.status, 200, JSON.stringify(prefixed.payload));
  assert.equal(prefixed.payload.status, "vehicle_opened");
  const vehicle = prefixed.payload.vehicle as Record<string, unknown>;
  assert.equal(Number(vehicle.id), car.vehicleId);
  assert.equal(vehicle.qrPublicId, car.qrPublicId);
  assert.equal(vehicle.customerName, "Айдос Сериков");
  assert.equal(Number(vehicle.mileageKm), 80000, "без сверок показывается пробег из карточки");
  assert.ok(Array.isArray(prefixed.payload.catalogProducts) && (prefixed.payload.catalogProducts as unknown[]).length > 0, "каталог масел приходит вместе с машиной");
  assert.deepEqual(prefixed.payload.fitment, { engineCode: "2AR-FE", bodyCode: "ASV50", engine: "2494 см³" });
  assert.equal((prefixed.payload.fluidSpecifications as unknown[]).length, 1);
  assert.equal(lookupStub.calls[0]?.vin, car.vin, "подбор идёт по VIN этой машины");

  // Вставленный вручную голый qr_public_id (без префикса) — тот же результат.
  const bare = await openVehicle({ token: car.qrPublicId }, headers);
  assert.equal(bare.status, 200);
  assert.equal(Number((bare.payload.vehicle as Record<string, unknown>).id), car.vehicleId);

  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'vehicle_opened_by_permanent_token' AND entity_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ details: string }>(String(car.vehicleId));
  assert.equal(JSON.parse(audit?.details ?? "{}").readOnly, true, "без активного задания карточка только для чтения");
});

test("vehicle: машина с активным заданием другого механика — 403, своему механику — 200", async () => {
  const car = await newVehicle();
  await issueJob({ mechanicId: mechanicA, vehicle: car });
  const stranger = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` }, staffHeaders("mechanic", mechanicB));
  assert.equal(stranger.status, 403);
  assert.equal(stranger.payload.error, "Работа назначена другому механику");

  const own = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` }, staffHeaders("mechanic", mechanicA));
  assert.equal(own.status, 200);
});

test("vehicle: два активных назначения разным механикам — механику 409, менеджеру 200", async () => {
  const car = await newVehicle();
  await issueJob({ mechanicId: mechanicA, vehicle: car });
  // Второе назначение — заказ старого потока (клиент грузил чек сам).
  await db.prepare(`INSERT INTO orders (code, customer_id, vehicle_id, mechanic_id, status, payment_status, service_name, amount_tiyn, expected_volume_ml, container_id, mileage_km)
    VALUES (?, ?, ?, ?, 'authorized', 'seen_by_mechanic', 'Замена масла', 1500000, 4000, ?, 80000)`)
    .run(`MS-QR-${++sequence}`, car.customerId, car.vehicleId, mechanicB, engineBarrel);

  const conflict = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` }, staffHeaders("mechanic", mechanicA));
  assert.equal(conflict.status, 409);
  assert.match(String(conflict.payload.error), /несколько активных назначений/);

  const manager = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` }, staffHeaders("manager"));
  assert.equal(manager.status, 200, "менеджер видит машину и разбирает конфликт");
});

test("vehicle: отключённый механик — 403", async () => {
  const car = await newVehicle();
  const result = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` }, staffHeaders("mechanic", mechanicFired));
  assert.equal(result.status, 403);
});

test("vehicle: внешний подбор по VIN упал — карточка машины всё равно должна открыться", async () => {
  // Данные машины лежат в нашей базе; подбор фильтров — украшение, а не
  // условие. Но маршрут (vehicle/route.ts:61) вызывает lookupVehicle без
  // try/catch: любая ошибка внутри улетает наружу, и механик вместо карточки
  // получает «QR отклонён (ответ сервера 500)».
  const car = await newVehicle();
  lookupStub.state.failWith = "Каталог не отвечает";
  try {
    const result = await openVehicle({ token: `NNN:VEHICLE:${car.qrPublicId}` }, staffHeaders("mechanic", mechanicA))
      .catch((error: unknown) => ({ status: 500, payload: { error: error instanceof Error ? error.message : String(error) } }));
    assert.equal(result.status, 200, `ожидали карточку без подбора, а получили ${result.status}: ${JSON.stringify(result.payload)}`);
  } finally {
    lookupStub.state.failWith = null;
  }
});
