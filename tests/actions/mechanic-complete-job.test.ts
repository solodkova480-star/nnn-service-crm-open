import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Кнопка «Завершить все работы» на экране механика
 * (src/app/mechanic/page.tsx, completeManagerJob → /api/mechanic/complete-job).
 *
 * Проверяется полный цикл: задание выпущено → открыто по QR (настоящий
 * consume) → закрыто с позициями масла, доп. услугами, без пробега, частично
 * (одна из двух позиций) и целиком. По каждому исходу — что легло в базу
 * (бочки, журнал списаний, записи о замене, напоминания, начисление, смена)
 * и какой код получает экран: 401/400/403/409, а не 500.
 *
 * База настоящая (SQLite со всей схемой), обработчики настоящие. WhatsApp —
 * заглушка из tests/fixtures/wappi-stub.ts, которая помнит отправленное.
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-complete-job-")), "complete-job.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-complete-job-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";
process.env.MOBILE_TOKEN_SECRET = "test-mobile-secret-for-complete-job-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
/**
 * src/lib/fluid-draw.server.ts:27 объявляет поле класса прямо в конструкторе
 * (`constructor(public readonly availableMl: number, …)`). Режим
 * --experimental-strip-types такой синтаксис не принимает — поэтому маршрут
 * закрытия работы до сих пор нельзя было импортировать ни из одного теста в
 * tests/*.test.ts. Здесь этот один файл переводится в JS полным трансформом.
 */
const fluidDrawModule = pathToFileURL(path.resolve("src/lib/fluid-draw.server.ts")).href;
registerHooks({
  load(url, context, nextLoad) {
    if (url !== fluidDrawModule) return nextLoad(url, context);
    const source = fs.readFileSync(fileURLToPath(url), "utf8");
    return { format: "module", source: stripTypeScriptTypes(source, { mode: "transform" }), shortCircuit: true };
  },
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
const { sha256 } = await import("../../src/lib/receipt-verifier.ts");
const { sentMessages, resetSentMessages, setWappiState } = await import("../fixtures/wappi-stub.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");
const completeRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");

const db = getDb();

type StaffRole = "mechanic" | "manager" | "owner";

function staffHeaders(role: StaffRole, employeeId?: number): Record<string, string> {
  const token = createStaffSession(role, employeeId);
  return { "content-type": "application/json", cookie: `${STAFF_COOKIE_NAME}=${encodeURIComponent(token)}` };
}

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
const complete = (body: unknown, headers?: Record<string, string>) => post(completeRoute.POST, "/api/mechanic/complete-job", body, headers);

// Задник цеха.
const mechanicA = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Данияр', 'mechanic', 1)").run()).lastInsertRowid);
const mechanicB = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Ержан', 'mechanic', 1)").run()).lastInsertRowid);
const managerId = Number((await db.prepare("INSERT INTO managers (name, active) VALUES ('Асель', 1)").run()).lastInsertRowid);
const engineOil = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol VMP', '5W-30', 'VW 504 00', 350000)`).run()).lastInsertRowid);
const engineBarrel = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
  VALUES (?, 'BARREL-CJ-ENGINE', 200000, 200000, 'open')`).run(engineOil)).lastInsertRowid);
const atf = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol ATF WS', 'ATF', 'Toyota WS', 420000)`).run()).lastInsertRowid);
const atfBarrel = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
  VALUES (?, 'BARREL-CJ-ATF', 200000, 200000, 'open')`).run(atf)).lastInsertRowid);

let sequence = 0;

async function newVehicle(mileageKm = 80000): Promise<{ customerId: number; vehicleId: number; phone: string }> {
  sequence += 1;
  const phone = `+7703${String(sequence).padStart(7, "0")}`;
  const vin = `JTNBCJ${String(sequence).padStart(11, "0")}`;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run("Айдос Сериков", phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', ?, 40, ?, ?, ?)`)
    .run(customerId, vin, `777 CJ ${String(sequence).padStart(2, "0")}`, mileageKm, `client_cj_${sequence}`, vin, `car_cj_${sequence}_${randomBytes(4).toString("hex")}`)).lastInsertRowid);
  return { customerId, vehicleId, phone };
}

type IssuedJob = {
  jobId: number; token: string; tokenId: number; customerId: number; vehicleId: number; phone: string;
  engineItemId: number | null; transmissionItemId: number | null;
};

/** Задание с QR — как его выпускает приёмка: статус ready, токен на 48 часов. */
async function issueJob(options: {
  mechanicId?: number;
  scope?: "engine" | "transmission" | "both" | "filters";
  mileageKm?: number;
  engineContainerId?: number;
  engineProductId?: number;
  expectedEngineMl?: number;
} = {}): Promise<IssuedJob> {
  const vehicle = await newVehicle(options.mileageKm ?? 80000);
  const mechanicId = options.mechanicId ?? mechanicA;
  const scope = options.scope ?? "engine";
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, 1800000, 'kaspi', 'kaspi', 'confirmed')`).run(vehicle.customerId, managerId)).lastInsertRowid);
  sequence += 1;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km, service_filters)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`)
    .run(`NNN-CJ-${sequence}`, vehicle.customerId, vehicle.vehicleId, mechanicId, managerId, paymentId, scope, options.mileageKm ?? 80000,
      JSON.stringify({ oil: [{ partNumber: "W 712/95", source: "MANN" }] }))).lastInsertRowid);
  let engineItemId: number | null = null;
  let transmissionItemId: number | null = null;
  if (scope === "engine" || scope === "both") {
    const expected = options.expectedEngineMl ?? 4000;
    engineItemId = Number((await db.prepare(`INSERT INTO service_job_items
      (job_id, system, product_id, container_id, expected_volume_ml, reference_volume_ml, selection_evidence)
      VALUES (?, 'engine', ?, ?, ?, ?, ?)`)
      .run(jobId, options.engineProductId ?? engineOil, options.engineContainerId ?? engineBarrel, expected, expected,
        JSON.stringify({ serviceInterval: "10000 km / 12 months" }))).lastInsertRowid);
  }
  if (scope === "transmission" || scope === "both") {
    transmissionItemId = Number((await db.prepare(`INSERT INTO service_job_items
      (job_id, system, variant_code, product_id, container_id, expected_volume_ml, reference_volume_ml)
      VALUES (?, 'transmission', 'U760E', ?, ?, 3500, 3500)`).run(jobId, atf, atfBarrel)).lastInsertRowid);
  }
  const token = randomBytes(32).toString("base64url");
  const tokenId = Number((await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at) VALUES (?, ?, ?)")
    .run(jobId, sha256(token), new Date(Date.now() + 48 * 60 * 60_000).toISOString())).lastInsertRowid);
  return { jobId, token, tokenId, customerId: vehicle.customerId, vehicleId: vehicle.vehicleId, phone: vehicle.phone, engineItemId, transmissionItemId };
}

/** Задание, которое механик уже открыл своим QR — через настоящий consume. */
async function openedJob(options: Parameters<typeof issueJob>[0] = {}): Promise<IssuedJob> {
  const job = await issueJob(options);
  const opened = await consume({ token: job.token }, staffHeaders("mechanic", options.mechanicId ?? mechanicA));
  assert.equal(opened.status, 200, `QR не открылся: ${JSON.stringify(opened.payload)}`);
  return job;
}

async function jobStatus(jobId: number): Promise<string> {
  return String((await db.prepare("SELECT status FROM service_jobs WHERE id = ?").get<{ status: string }>(jobId))?.status);
}

async function remaining(containerId: number): Promise<number> {
  return Number((await db.prepare("SELECT remaining_ml AS ml FROM containers WHERE id = ?").get<{ ml: number }>(containerId))?.ml);
}

async function count(sql: string, ...params: unknown[]): Promise<number> {
  return Number((await db.prepare(sql).get<{ total: number }>(...params))?.total ?? 0);
}

// ---------------------------------------------------------------------------

test("без входа сотрудника — 401", async () => {
  const job = await openedJob();
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [] });
  assert.equal(result.status, 401);
});

test("битое тело — 400 «Проверьте пробег и фактические объёмы», а не 500", async () => {
  const job = await openedJob();
  const headers = staffHeaders("mechanic", mechanicA);
  const noItems = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500 }, headers);
  assert.equal(noItems.status, 400);
  assert.equal(noItems.payload.error, "Проверьте пробег и фактические объёмы");
  // Литраж — любой разумный (50 мл долива тоже), схема отсекает только мусор:
  // ноль и больше 200 л.
  const zero = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 0 }] }, headers);
  assert.equal(zero.status, 400, "ноль миллилитров отсекает схема");
  const overBarrel = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 200_001 }] }, headers);
  assert.equal(overBarrel.status, 400, "больше 200 л отсекает схема");
  assert.equal(await jobStatus(job.jobId), "in_progress");
  const notJson = await complete("{", headers);
  assert.equal(notJson.status, 400);
});

test("механик без QR — 403: работу закрывает менеджер у стойки", async () => {
  // С 08.10.2026 QR задания людям не показывают: «Готово» жмёт менеджер. Механик
  // со своим входом, но без токена, работу не закроет — и должен понять, к кому идти.
  const job = await openedJob();
  const result = await complete({ jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 403);
  assert.match(String(result.payload.error), /закрывает менеджер.*«Готово»/);
  assert.doesNotMatch(String(result.payload.error), /QR/, "про QR задания механику больше не говорим");
});

test("QR выпущен, но задание не открывалось — 409 «Нет действующего доступа к этой работе»", async () => {
  // complete-job/route.ts:136 требует used_at: закрыть можно только то, что открыл.
  const job = await issueJob();
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409);
  assert.equal(result.payload.error, "Нет действующего доступа к этой работе");
  assert.equal(await jobStatus(job.jobId), "ready");
});

test("QR от другой работы — 409, чужая позиция не списывается", async () => {
  const own = await openedJob();
  const other = await openedJob();
  const result = await complete({ token: own.token, jobId: other.jobId, mileageKm: 80500, items: [{ itemId: other.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409, "токен привязан к jobId (WHERE token_hash=? AND job_id=?)");
  assert.equal(await jobStatus(other.jobId), "in_progress");
});

test("полное закрытие «двигатель + коробка» с пробегом: масло списано, записи и напоминания созданы, клиенту ушёл WhatsApp", async () => {
  resetSentMessages();
  const job = await openedJob({ scope: "both", mileageKm: 80000 });
  const engineBefore = await remaining(engineBarrel);
  const atfBefore = await remaining(atfBarrel);

  const result = await complete({
    token: job.token, jobId: job.jobId, mileageKm: 80450,
    items: [
      { itemId: job.engineItemId, actualVolumeMl: 4200 },
      { itemId: job.transmissionItemId, actualVolumeMl: 3400 },
    ],
    extraServices: ["coolant", "wipers", "not-a-service", "coolant"],
  }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.status, "completed");
  assert.equal(result.payload.mileageKm, 80450);
  const nextService = result.payload.nextService as Array<{ system: string; nextServiceKm: number }>;
  assert.equal(nextService.length, 2, "у двигателя и коробки свои сроки");
  assert.equal(nextService.find((entry) => entry.system === "engine")?.nextServiceKm, 90450, "заводской интервал 10 000 км из selection_evidence");
  assert.ok((nextService.find((entry) => entry.system === "transmission")?.nextServiceKm ?? 0) > 100000, "коробке интервал в разы длиннее");
  assert.equal(result.payload.nextServiceKm, 90450, "ближайшая замена — двигатель");
  assert.deepEqual(result.payload.extraServices, ["Замена антифриза", "Замена щёток стеклоочистителя"], "чужие коды отброшены, дубли схлопнуты");
  assert.deepEqual(result.payload.whatsapp, { channel: "wappi", sent: true });

  // База.
  assert.equal(await jobStatus(job.jobId), "completed");
  assert.equal(await remaining(engineBarrel), engineBefore - 4200);
  assert.equal(await remaining(atfBarrel), atfBefore - 3400);
  assert.equal(await count("SELECT COUNT(*) AS total FROM stock_movements WHERE job_id = ? AND type = 'service'", job.jobId), 2);
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_job_records WHERE job_id = ?", job.jobId), 2);
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_reminders WHERE vehicle_id = ? AND status = 'scheduled'", job.vehicleId), 2);
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_job_extras WHERE job_id = ?", job.jobId), 2);
  const earning = await db.prepare("SELECT amount_tiyn AS amount, employee_id AS employeeId FROM service_job_earnings WHERE job_id = ?").get<{ amount: number; employeeId: number }>(job.jobId);
  assert.equal(earning?.amount, 600000, "две позиции по 3 000 ₸");
  assert.equal(earning?.employeeId, mechanicA);
  const reading = await db.prepare("SELECT source, verification_status AS status FROM mileage_readings WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1").get<{ source: string; status: string }>(job.vehicleId);
  assert.deepEqual(reading, { source: "mechanic_verified", status: "verified" });
  assert.equal(Number((await db.prepare("SELECT mileage_km AS km FROM vehicles WHERE id = ?").get<{ km: number }>(job.vehicleId))?.km), 80450);
  assert.equal(await count("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE mechanic_id = ? AND ended_at IS NULL", mechanicA), 1, "смена открылась сама по первой закрытой работе");
  assert.equal(await count("SELECT COUNT(*) AS total FROM client_notifications WHERE customer_id = ? AND kind = 'job_completed'", job.customerId), 1);

  const message = sentMessages.find((entry) => entry.phone === job.phone);
  assert.ok(message, "клиенту ушла карточка в WhatsApp");
  assert.match(message!.message, /90\s?450/, "в карточке — ближайшая замена");
});

test("частичное закрытие: залили двигатель, коробку не успели — работа открыта, QR действует, доделываем позже", async () => {
  resetSentMessages();
  const job = await openedJob({ scope: "both" });
  const headers = staffHeaders("mechanic", mechanicA);

  const partial = await complete({
    token: job.token, jobId: job.jobId, mileageKm: 80300,
    items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }],
  }, headers);
  assert.equal(partial.status, 200, JSON.stringify(partial.payload));
  assert.equal(partial.payload.status, "partial");
  assert.deepEqual(partial.payload.pending, [{ itemId: job.transmissionItemId, system: "transmission" }]);
  assert.match(String(partial.payload.message), /Осталось закрыть: коробка/);
  // QR задания людям больше не показывают, а кнопки «Готово» у механика нет —
  // ему говорят вернуться к работе здесь же или сказать менеджеру.
  assert.match(String(partial.payload.message), /остаётся в очереди/);
  assert.doesNotMatch(String(partial.payload.message), /QR/);
  assert.doesNotMatch(String(partial.payload.message), /«Готово»/, "механика не отправляем искать кнопку стойки");
  assert.equal(await jobStatus(job.jobId), "in_progress", "работа не закрыта, пока не сделана коробка");
  // Ставка — по позициям в момент их закрытия (аудит #21): за двигатель начислено сразу.
  assert.equal(await count("SELECT COALESCE(SUM(amount_tiyn), 0) AS total FROM service_job_earnings WHERE job_id = ?", job.jobId), 300000, "за закрытый двигатель ставка начислена сразу");
  assert.equal(sentMessages.filter((entry) => entry.phone === job.phone).length, 0, "клиенту рано слать «готово»");

  // Механик возвращается к машине и сканирует тот же QR ещё раз.
  const reopened = await consume({ token: job.token }, headers);
  assert.equal(reopened.status, 200, "QR должен продолжать открывать работу");
  const reopenedJob = reopened.payload.job as { items: Array<{ id: number; system: string }>; completedItems: Array<{ id: number; system: string }> };
  assert.deepEqual(reopenedJob.items.map((item) => item.system), ["transmission"], "к заливке — только оставшаяся позиция");
  assert.deepEqual(reopenedJob.completedItems.map((item) => item.system), ["engine"], "сделанное показано отдельной строкой");

  // Двигатель второй раз залить нельзя.
  const twice = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, headers);
  assert.equal(twice.status, 409);
  assert.equal(twice.payload.error, "Эта позиция уже закрыта или не принадлежит работе");

  const finished = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.transmissionItemId, actualVolumeMl: 3500 }] }, headers);
  assert.equal(finished.status, 200, JSON.stringify(finished.payload));
  assert.equal(finished.payload.status, "completed");
  assert.equal(await jobStatus(job.jobId), "completed");
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_job_records WHERE job_id = ?", job.jobId), 2);
  const earning = await db.prepare("SELECT COALESCE(SUM(amount_tiyn), 0) AS amount, COUNT(*) AS rows FROM service_job_earnings WHERE job_id = ?").get<{ amount: number; rows: number }>(job.jobId);
  assert.equal(Number(earning?.amount), 600000, "итого за обе позиции");
  assert.equal(Number(earning?.rows), 1, "тот же механик — строка одна, сумма дописана");
  assert.equal(await count("SELECT COUNT(*) AS total FROM mileage_readings WHERE vehicle_id = ? AND source = 'mechanic_verified'", job.vehicleId), 2, "пробег записан при каждом заходе");
});

test("заказ с маслом не закрыть без объёмов: иначе масло не списано, а ставка начислена", async () => {
  // Пустой список позиций разрешён схемой ради услуги «только фильтры». Для
  // заказа с маслом он закрывал работу без единого списания: бочка оставалась
  // полной, бланк уходил клиенту, ставка механику начислялась.
  const job = await openedJob({ scope: "engine" });
  const before = await remaining(engineBarrel);
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80200, items: [] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409, JSON.stringify(result.payload));
  assert.match(String(result.payload.error), /сколько масла залито/i, "отказ должен объяснять, чего не хватает");
  assert.equal(await remaining(engineBarrel), before, "бочку не трогали");
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_job_records WHERE job_id = ?", job.jobId), 0);
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_job_earnings WHERE job_id = ?", job.jobId), 0,
    "ставка за незакрытую работу не начисляется");
  const status = await db.prepare("SELECT status FROM service_jobs WHERE id = ?").get<{ status: string }>(job.jobId);
  assert.equal(status?.status, "in_progress", "работа осталась открытой — механик вернётся и закроет её как надо");
});

test("без пробега: работа закрывается, одометр не трогается, отметка «сверено» не ставится", async () => {
  const job = await openedJob({ mileageKm: 80000 });
  const readingsBefore = await count("SELECT COUNT(*) AS total FROM mileage_readings WHERE vehicle_id = ?", job.vehicleId);
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: null, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.status, "completed");
  assert.equal(result.payload.mileageKm, null, "в ответе честно: пробег не назван");
  assert.equal(result.payload.nextServiceKm, 90000, "следующая замена считается от последнего известного пробега");
  assert.equal(await count("SELECT COUNT(*) AS total FROM mileage_readings WHERE vehicle_id = ?", job.vehicleId), readingsBefore, "сверка не записана");
  assert.equal(Number((await db.prepare("SELECT mileage_km AS km FROM vehicles WHERE id = ?").get<{ km: number }>(job.vehicleId))?.km), 80000);
  const message = sentMessages.find((entry) => entry.phone === job.phone);
  assert.ok(message);
  assert.doesNotMatch(message!.message, /пробег\s+\d/, "в карточке нет выдуманного пробега");
});

test("«только фильтры»: закрывается без позиций, следующей замены по маслу нет, ставка — за фильтры", async () => {
  const job = await openedJob({ scope: "filters" });
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80100, items: [], extraServices: ["cabin-filter"] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.status, "completed");
  assert.equal(result.payload.nextServiceKm, null);
  assert.deepEqual(result.payload.nextService, []);
  const earning = await db.prepare("SELECT amount_tiyn AS amount FROM service_job_earnings WHERE job_id = ?").get<{ amount: number }>(job.jobId);
  assert.equal(earning?.amount, 150000, "фильтры — половина ставки");
  const message = sentMessages.find((entry) => entry.phone === job.phone);
  assert.ok(message);
  assert.doesNotMatch(message!.message, /следующая замена/i);
});

test("чужой механик с QR коллеги — 403, ничего не списано", async () => {
  const job = await openedJob({ mechanicId: mechanicA });
  const before = await remaining(engineBarrel);
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicB));
  assert.equal(result.status, 403);
  assert.equal(result.payload.error, "Работа назначена другому механику");
  assert.equal(await remaining(engineBarrel), before);
  assert.equal(await jobStatus(job.jobId), "in_progress");
});

// Раньше: механику 403, менеджеру без причины 400. Владелец снял ограничения —
// литраж выбирает сервис, отклонение от коридора уходит предупреждением в
// ответ и в журнал, а списывается фактический объём.
test("объём вне коридора: механику и менеджеру без причины — 200 с предупреждением, списан факт, отклонение в журнале", async () => {
  // Норматив 4 000 мл, коридор ±10 % (минимум ±300) → 3 600–4 400.
  const job = await openedJob();
  const before = await remaining(engineBarrel);
  const mechanic = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 5200 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(mechanic.status, 200, JSON.stringify(mechanic.payload));
  assert.equal(mechanic.payload.status, "completed");
  const warnings = mechanic.payload.warnings as string[];
  assert.ok(warnings.some((warning) => /вне коридора 3600–4400 мл/.test(warning) && /указал механик/.test(warning)), JSON.stringify(warnings));
  assert.equal(await remaining(engineBarrel), before - 5200, "списан фактический объём, а не норматив");
  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'manager_job_completed' AND entity_id = ?").get<{ details: string }>(String(job.jobId));
  const details = JSON.parse(audit?.details ?? "{}") as { volumeChecks?: Array<Record<string, unknown>>; warnings?: string[] };
  assert.equal(details.volumeChecks?.[0]?.override, true, "отклонение помечено в журнале");
  assert.match(String(details.volumeChecks?.[0]?.warning), /вне коридора/);
  assert.ok(details.warnings?.some((warning) => /вне коридора/.test(warning)), "предупреждение лежит в журнале работы");

  // Менеджер за механика, без причины и без QR — тоже не отказ.
  const standInJob = await issueJob({ mechanicId: mechanicA });
  const managerNoReason = await complete({ jobId: standInJob.jobId, mileageKm: 80500, items: [{ itemId: standInJob.engineItemId, actualVolumeMl: 1500 }], standInReason: "Телефон механика сел" }, staffHeaders("manager"));
  assert.equal(managerNoReason.status, 200, JSON.stringify(managerNoReason.payload));
  assert.ok((managerNoReason.payload.warnings as string[]).some((warning) => /указал менеджер, причина не указана/.test(warning)));

  const reasonJob = await openedJob();
  const managerWithReason = await complete({ token: reasonJob.token, jobId: reasonJob.jobId, mileageKm: 80500, items: [{ itemId: reasonJob.engineItemId, actualVolumeMl: 5200 }], volumeOverrideReason: "Сухой агрегат после ремонта" }, staffHeaders("manager"));
  assert.equal(managerWithReason.status, 200, JSON.stringify(managerWithReason.payload));
  assert.ok((managerWithReason.payload.warnings as string[]).some((warning) => /Сухой агрегат после ремонта/.test(warning)));
});

test("пробег ниже сверенного механиком — 409 с цифрой, работа остаётся открытой", async () => {
  const job = await openedJob({ mileageKm: 80000 });
  await db.prepare(`INSERT INTO mileage_readings (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
    VALUES (?, 90000, 'mechanic_verified', 'verified', 'employee', ?, 'прошлая замена')`).run(job.vehicleId, mechanicA);
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 85000, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 409);
  assert.match(String(result.payload.error), /Пробег ниже сверенного механиком: 90\s?000 км/);
  assert.equal(await jobStatus(job.jobId), "in_progress");
});

test("скачок пробега > 30 000 км: без подтверждения 409 code=mileage_jump, с подтверждением 200", async () => {
  const job = await openedJob({ mileageKm: 80000 });
  const headers = staffHeaders("mechanic", mechanicA);
  const jump = await complete({ token: job.token, jobId: job.jobId, mileageKm: 120000, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, headers);
  assert.equal(jump.status, 409);
  assert.equal(jump.payload.code, "mileage_jump", "по этому коду экран показывает диалог «Пробег указан верно»");
  assert.match(String(jump.payload.error), /сверьте одометр и подтвердите/);

  const confirmed = await complete({ token: job.token, jobId: job.jobId, mileageKm: 120000, mileageConfirmed: true, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, headers);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload));
  assert.equal(confirmed.payload.nextServiceKm, 130000);
});

test("«Готово» у стойки без QR и без причины (08.10.2026): работа закрыта, QR гасится, ставка — назначенному механику", async () => {
  // Механика выбрал менеджер на приёмке, механик ничего не сканировал:
  // задание в статусе ready, менеджер жмёт «Готово».
  const job = await issueJob({ mechanicId: mechanicA });
  const result = await complete({ jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("manager"));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.status, "completed");
  assert.equal(await jobStatus(job.jobId), "completed");
  const token = await db.prepare("SELECT used_at AS usedAt FROM service_job_tokens WHERE id = ?").get<{ usedAt: string | null }>(job.tokenId);
  assert.ok(token?.usedAt, "выданный QR погашен, а не удалён");
  const earning = await db.prepare("SELECT employee_id AS employeeId FROM service_job_earnings WHERE job_id = ?").get<{ employeeId: number }>(job.jobId);
  assert.equal(earning?.employeeId, mechanicA, "начисление уходит назначенному механику, а не менеджеру");
  const reading = await db.prepare("SELECT note FROM mileage_readings WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1").get<{ note: string }>(job.vehicleId);
  assert.equal(String(reading?.note), "Пробег записал менеджер за механика", "без комментария — без двоеточия в хвосте");
  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'manager_job_completed' AND entity_id = ?").get<{ details: string }>(String(job.jobId));
  const details = JSON.parse(audit?.details ?? "{}") as Record<string, unknown>;
  assert.equal(details.standIn, true);
  assert.equal(details.standInReason, "");
});

// Раньше нехватка по книге была отказом 409 insufficient_fluid, и работа
// висела открытой с маслом уже в машине. Теперь закрытие списывает, сколько
// есть (бочка в минус не уходит), а недостачу пишет в журнал и в ответ.
test("масла не хватает: работа закрывается, списано сколько было, недостача в журнале и в ответе", async () => {
  const scarceOil = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES ('Редкое масло', '0W-16', 'API SP', 500000)`).run()).lastInsertRowid);
  const scarceBarrel = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
    VALUES (?, 'BARREL-CJ-SCARCE', 20000, 3000, 'open')`).run(scarceOil)).lastInsertRowid);
  const job = await openedJob({ engineProductId: scarceOil, engineContainerId: scarceBarrel, expectedEngineMl: 3000 });
  // Залили 3 300 — в коридоре (±300), но в единственной бочке всего 3 000.
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 3300 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.status, "completed");
  assert.ok((result.payload.warnings as string[]).some((warning) => /недостача 0,3 л/.test(warning)), JSON.stringify(result.payload.warnings));
  assert.equal(await remaining(scarceBarrel), 0, "списано всё, что было, — не больше");
  assert.equal(String((await db.prepare("SELECT status FROM containers WHERE id = ?").get<{ status: string }>(scarceBarrel))?.status), "empty");
  assert.equal(await jobStatus(job.jobId), "completed");
  const movement = await db.prepare("SELECT delta_ml AS deltaMl, balance_after_ml AS balanceMl, note FROM stock_movements WHERE job_id = ?")
    .get<{ deltaMl: number; balanceMl: number; note: string }>(job.jobId);
  assert.equal(Number(movement?.deltaMl), -3000, "в журнале бочки — ровно то, что в ней было");
  assert.equal(Number(movement?.balanceMl), 0, "в минус бочка не ушла");
  assert.match(String(movement?.note), /Недостача 300 мл/);
  const record = await db.prepare("SELECT volume_ml AS volumeMl FROM service_job_records WHERE job_id = ?").get<{ volumeMl: number }>(job.jobId);
  assert.equal(Number(record?.volumeMl), 3300, "клиенту в историю — фактически залитое");
  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'manager_job_completed' AND entity_id = ?").get<{ details: string }>(String(job.jobId));
  const details = JSON.parse(audit?.details ?? "{}") as { stockShortfalls?: Array<Record<string, unknown>> };
  assert.equal(details.stockShortfalls?.[0]?.shortfallMl, 300, "недостача записана в журнал работы");
  assert.equal(details.stockShortfalls?.[0]?.drawnMl, 3000);
});

test("масло дочищено из назначенной бочки и добрано из следующей — две строки списания", async () => {
  const chainOil = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES ('Цепочка масло', '5W-40', 'API SN', 300000)`).run()).lastInsertRowid);
  const bottom = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, opened_at)
    VALUES (?, 'BARREL-CJ-BOTTOM', 20000, 1500, 'open', '2026-09-01T00:00:00.000Z')`).run(chainOil)).lastInsertRowid);
  const fresh = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
    VALUES (?, 'BARREL-CJ-FRESH', 20000, 20000, 'sealed')`).run(chainOil)).lastInsertRowid);
  const job = await openedJob({ engineProductId: chainOil, engineContainerId: bottom, expectedEngineMl: 4000 });
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(await remaining(bottom), 0);
  assert.equal(String((await db.prepare("SELECT status FROM containers WHERE id = ?").get<{ status: string }>(bottom))?.status), "empty");
  assert.equal(await remaining(fresh), 17500);
  assert.equal(await count("SELECT COUNT(*) AS total FROM stock_movements WHERE job_id = ?", job.jobId), 2);
});

test("повторное закрытие уже закрытой работы — 409, второго списания и начисления нет", async () => {
  const job = await openedJob();
  const headers = staffHeaders("mechanic", mechanicA);
  const body = { token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] };
  assert.equal((await complete(body, headers)).status, 200);
  const before = await remaining(engineBarrel);
  const again = await complete(body, headers);
  assert.equal(again.status, 409);
  assert.equal(again.payload.error, "Работа не открыта или уже завершена");
  assert.equal(await remaining(engineBarrel), before);
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_job_earnings WHERE job_id = ?", job.jobId), 1);
});

test("QR со сроком в прошлом, но открытый — работу закрыть можно (срок на закрытии не проверяется)", async () => {
  const job = await openedJob();
  await db.prepare("UPDATE service_job_tokens SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(), job.tokenId);
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.status, "completed");
});

test("WhatsApp упал — работа всё равно закрыта, в ответе видно, что сообщение не ушло", async () => {
  resetSentMessages();
  setWappiState({ failWith: "канал недоступен" });
  try {
    const job = await openedJob();
    const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.equal(result.payload.status, "completed");
    const whatsapp = result.payload.whatsapp as { channel: string; sent: boolean; error?: string; outboxId?: number };
    assert.equal(whatsapp.channel, "wappi");
    assert.equal(whatsapp.sent, false);
    assert.equal(whatsapp.error, "канал недоступен");
    assert.ok(Number(whatsapp.outboxId) > 0, "в ответе — строка очереди: экран может отметить «отправлено вручную»");
    assert.equal(await jobStatus(job.jobId), "completed", "сбой канала не откатывает закрытую работу");
    const audit = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = 'whatsapp_completion_failed' AND entity_id = ?").get<{ total: number }>(String(job.jobId));
    assert.equal(Number(audit?.total), 1);
    // Невнятный отказ — «дошло ли, неизвестно»: бланк не теряется, но и
    // вслепую второй раз не шлётся — его видно в «Не доставлено».
    const row = await db.prepare("SELECT status, kind, job_id AS jobId FROM whatsapp_outbox WHERE id = ?").get<{ status: string; kind: string; jobId: number }>(Number(whatsapp.outboxId));
    assert.deepEqual({ ...row, jobId: Number(row?.jobId) }, { status: "unconfirmed", kind: "completion", jobId: job.jobId });
  } finally {
    setWappiState({ failWith: null });
  }
});

test("Wappi не настроен — работа закрывается, канал manual, без попытки отправки", async () => {
  resetSentMessages();
  setWappiState({ connected: false });
  try {
    const job = await openedJob();
    const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    assert.deepEqual(result.payload.whatsapp, { channel: "manual", sent: false });
    assert.equal(sentMessages.filter((entry) => entry.phone === job.phone).length, 0);
  } finally {
    setWappiState({});
  }
});

test("новая замена снимает старые напоминания по той же системе — клиент не получит два сообщения", async () => {
  const first = await openedJob({ scope: "engine", mileageKm: 80000 });
  const headers = staffHeaders("mechanic", mechanicA);
  assert.equal((await complete({ token: first.token, jobId: first.jobId, mileageKm: 80000, items: [{ itemId: first.engineItemId, actualVolumeMl: 4000 }] }, headers)).status, 200);
  const scheduledBefore = await count("SELECT COUNT(*) AS total FROM service_reminders WHERE vehicle_id = ? AND system = 'engine' AND status = 'scheduled'", first.vehicleId);
  assert.equal(scheduledBefore, 1);

  // Та же машина приезжает снова: второе задание на тот же vehicle_id.
  sequence += 1;
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, 1800000, 'cash', 'cash', 'confirmed')`).run(first.customerId, managerId)).lastInsertRowid);
  const secondJobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km)
    VALUES (?, ?, ?, ?, ?, ?, 'engine', 'ready', 89000)`).run(`NNN-CJ-${sequence}`, first.customerId, first.vehicleId, mechanicA, managerId, paymentId)).lastInsertRowid);
  const secondItemId = Number((await db.prepare(`INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml, reference_volume_ml)
    VALUES (?, 'engine', ?, ?, 4000, 4000)`).run(secondJobId, engineOil, engineBarrel)).lastInsertRowid);
  const secondToken = randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at) VALUES (?, ?, ?)").run(secondJobId, sha256(secondToken), new Date(Date.now() + 48 * 60 * 60_000).toISOString());
  assert.equal((await consume({ token: secondToken }, headers)).status, 200);
  assert.equal((await complete({ token: secondToken, jobId: secondJobId, mileageKm: 89000, items: [{ itemId: secondItemId, actualVolumeMl: 4000 }] }, headers)).status, 200);

  assert.equal(await count("SELECT COUNT(*) AS total FROM service_reminders WHERE vehicle_id = ? AND system = 'engine' AND status = 'scheduled'", first.vehicleId), 1, "активно ровно одно напоминание");
  assert.equal(await count("SELECT COUNT(*) AS total FROM service_reminders WHERE vehicle_id = ? AND system = 'engine' AND status = 'cancelled'", first.vehicleId), 1, "старое снято");
});

test("чек-лист осмотра: отметки сохранены, клиенту в бланке «Механик обратил внимание», стойке — рекомендация, ссылка на оценку в бланке", async () => {
  resetSentMessages();
  const { recentRecommendations, inspectionsByJob } = await import("../../src/lib/job-inspections.server.ts");
  const { customerCard } = await import("../../src/lib/customer-search.server.ts");
  const job = await openedJob({ scope: "engine", mileageKm: 80000 });
  const result = await complete({
    token: job.token, jobId: job.jobId, mileageKm: 80300,
    items: [{ itemId: job.engineItemId, actualVolumeMl: 4200 }],
    inspection: [
      { key: "brake_pads", state: "critical", note: "осталось 2 мм" },
      { key: "coolant", state: "attention" },
      { key: "tires", state: "ok" },
      { key: "unknown_thing", state: "critical" },
      { key: "brake_pads", state: "attention", note: "на самом деле скоро" },
    ],
  }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.deepEqual(result.payload.recommendations, ["⚠ Тормозные колодки — скоро потребует внимания (на самом деле скоро)", "⚠ Антифриз — скоро потребует внимания"],
    "неизвестный пункт отброшен, повтор по колодкам заменил первую отметку, «ок» в рекомендации не идёт");

  const saved = (await inspectionsByJob(db, [job.jobId])).get(job.jobId) ?? [];
  assert.equal(saved.length, 3, "три известных пункта, одна строка на пункт");
  assert.equal(saved.find((entry) => entry.key === "brake_pads")?.state, "attention");
  assert.equal(saved.find((entry) => entry.key === "tires")?.state, "ok");

  const message = sentMessages.find((entry) => entry.phone === job.phone);
  assert.ok(message);
  assert.match(message!.message, /Механик обратил внимание:/);
  assert.match(message!.message, /Тормозные колодки — скоро потребует внимания \(на самом деле скоро\)/);
  assert.match(message!.message, /Оцените работу одним нажатием: https:\/\/[^\s]+\/rate\/\d+-[A-Za-z0-9_-]{20}/, "ссылка на оценку подписана номером работы");

  const standing = await recentRecommendations(db);
  const mine = standing.find((entry) => entry.jobId === job.jobId);
  assert.ok(mine, "стойка видит рекомендацию по только что закрытой работе");
  assert.deepEqual(mine!.items.map((item) => item.key), ["brake_pads", "coolant"]);
  assert.equal(mine!.phone, job.phone);

  const card = await customerCard(db, job.customerId);
  const visit = card?.vehicles[0]?.visits.find((entry) => entry.jobId === job.jobId);
  assert.deepEqual(visit?.recommendations?.map((item) => item.key), ["brake_pads", "coolant"], "и карточка клиента помнит, что советовал механик");
});

test("чек-лист с одними «ок» — рекомендаций нет, в бланке блока нет; без чек-листа работа закрывается как раньше", async () => {
  resetSentMessages();
  const job = await openedJob({ scope: "engine", mileageKm: 80000 });
  const result = await complete({
    token: job.token, jobId: job.jobId, mileageKm: 80300,
    items: [{ itemId: job.engineItemId, actualVolumeMl: 4200 }],
    inspection: [{ key: "brake_pads", state: "ok" }, { key: "leaks", state: "ok" }],
  }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.deepEqual(result.payload.recommendations, []);
  const message = sentMessages.find((entry) => entry.phone === job.phone);
  assert.doesNotMatch(message!.message, /Механик обратил внимание/);
  assert.equal(await count("SELECT COUNT(*) AS total FROM job_inspections WHERE job_id = ?", job.jobId), 2, "«ок» тоже хранится — это подтверждение, что смотрели");
});

test("добор идёт из бочки того же вида: запечатанная розничная канистра не трогается, пока есть запечатанная бочка", async () => {
  const kindOil = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES ('Вид тары масло', '5W-30', 'API SP', 300000)`).run()).lastInsertRowid);
  const bottom = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind, opened_at)
    VALUES (?, 'BARREL-KIND-BOTTOM', 20000, 3000, 'open', 'drum', '2026-09-01T00:00:00.000Z')`).run(kindOil)).lastInsertRowid);
  const freshDrum = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind)
    VALUES (?, 'BARREL-KIND-FRESH', 200000, 200000, 'sealed', 'drum')`).run(kindOil)).lastInsertRowid);
  // Литровая канистра на полке: раньше она шла раньше бочки — как самая маленькая по остатку среди запечатанных.
  const canister = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind)
    VALUES (?, 'CAN-KIND-1L', 1000, 1000, 'sealed', 'canister')`).run(kindOil)).lastInsertRowid);
  const job = await openedJob({ engineProductId: kindOil, engineContainerId: bottom, expectedEngineMl: 4000 });
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(await remaining(bottom), 0, "початая бочка дочищена");
  assert.equal(await remaining(freshDrum), 199000, "литр добран из запечатанной бочки");
  assert.equal(await remaining(canister), 1000, "розничная канистра нетронута");
  assert.equal(String((await db.prepare("SELECT status FROM containers WHERE id = ?").get<{ status: string }>(canister))?.status), "sealed");
});

test("если бочек того же вида не хватает — добор из канистры разрешён, но в последнюю очередь", async () => {
  const onlyCans = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES ('Только канистры', '0W-20', 'API SP', 400000)`).run()).lastInsertRowid);
  const bottom = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind, opened_at)
    VALUES (?, 'BARREL-ONLY-BOTTOM', 20000, 3500, 'open', 'drum', '2026-09-01T00:00:00.000Z')`).run(onlyCans)).lastInsertRowid);
  const canister = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind)
    VALUES (?, 'CAN-ONLY-4L', 4000, 4000, 'sealed', 'canister')`).run(onlyCans)).lastInsertRowid);
  const job = await openedJob({ engineProductId: onlyCans, engineContainerId: bottom, expectedEngineMl: 4000 });
  const result = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80500, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(await remaining(bottom), 0);
  assert.equal(await remaining(canister), 3500, "полбанки долили из канистры — лучше, чем не закрыть работу");
});

test("#21 переиздали QR после половины: второму механику ставка только за коробку, первому — за двигатель", async () => {
  // Данияр открыл работу и закрыл двигатель.
  const job = await openedJob({ scope: "both" });
  const first = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(first.status, 200, JSON.stringify(first.payload));
  // Смена кончилась — менеджер переиздал QR: работа вернулась в очередь без механика.
  await db.prepare("DELETE FROM service_job_tokens WHERE job_id = ?").run(job.jobId);
  await db.prepare("UPDATE service_jobs SET status = 'ready', mechanic_id = NULL WHERE id = ?").run(job.jobId);
  const token = randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at) VALUES (?, ?, ?)")
    .run(job.jobId, sha256(token), new Date(Date.now() + 48 * 60 * 60_000).toISOString());
  // Ержан забирает работу и доделывает коробку.
  const reopened = await consume({ token }, staffHeaders("mechanic", mechanicB));
  assert.equal(reopened.status, 200, JSON.stringify(reopened.payload));
  const finished = await complete({ token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.transmissionItemId, actualVolumeMl: 3500 }] }, staffHeaders("mechanic", mechanicB));
  assert.equal(finished.status, 200, JSON.stringify(finished.payload));
  const earnings = await db.prepare("SELECT employee_id AS employeeId, amount_tiyn AS amount FROM service_job_earnings WHERE job_id = ? ORDER BY id")
    .all<{ employeeId: number; amount: number }>(job.jobId);
  assert.deepEqual(earnings.map((row) => [Number(row.employeeId), Number(row.amount)]), [[mechanicA, 300000], [mechanicB, 300000]],
    "каждому — за свою позицию, а не всё второму");
});

test("#22 рекомендации с первой половины попадают в бланк при финальном закрытии; #43 стойка отмечает исход", async () => {
  const { recentRecommendations, handleRecommendation, recommendationOutcomes } = await import("../../src/lib/job-inspections.server.ts");
  const job = await openedJob({ scope: "both" });
  const headers = staffHeaders("mechanic", mechanicA);
  // Двигатель — с чек-листом: колодки на замену.
  const partial = await complete({
    token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }],
    inspection: [{ key: "brake_pads", state: "critical", note: "осталось 2 мм" }],
  }, headers);
  assert.equal(partial.status, 200, JSON.stringify(partial.payload));
  // Коробка — уже без чек-листа: капот второй раз не открывали.
  const finished = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.transmissionItemId, actualVolumeMl: 3500 }] }, headers);
  assert.equal(finished.status, 200, JSON.stringify(finished.payload));
  const lines = finished.payload.recommendations as string[];
  assert.ok(lines.some((line) => /колодк/i.test(line)), `в бланке нет колодок: ${JSON.stringify(lines)}`);

  // На стойке карточка стоит, пока менеджер не отметит исход, — и не исчезает через 36 часов.
  await db.prepare("UPDATE service_jobs SET completed_at = ? WHERE id = ?").run(new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(), job.jobId);
  const standing = await recentRecommendations(db);
  assert.ok(standing.some((entry) => entry.jobId === job.jobId), "через трое суток рекомендация ещё на стойке");
  const handled = await handleRecommendation(db, job.jobId, "declined", { actorType: "manager", actorId: "1" });
  assert.equal(handled, 1);
  assert.ok(!(await recentRecommendations(db)).some((entry) => entry.jobId === job.jobId), "после отметки карточка ушла со стойки");
  assert.equal((await recommendationOutcomes(db, [job.jobId])).get(job.jobId)?.outcome, "declined", "исход виден в истории визита");
});

test("#70 дневной пробег калибруется по двум сверенным показаниям и идёт в напоминание", async () => {
  // Первая замена: механик сверил 80 000; менеджер на приёмке назвал 40 км/день.
  const first = await openedJob({ scope: "engine", mileageKm: 80_000 });
  await db.prepare("UPDATE vehicles SET estimated_daily_km = 40 WHERE id = ?").run(first.vehicleId);
  const done = await complete({ token: first.token, jobId: first.jobId, mileageKm: 80_000, items: [{ itemId: first.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(done.status, 200, JSON.stringify(done.payload));
  // Прошло 30 дней, машина проехала 3 000 км — это 100 км/день, а не 40.
  await db.prepare("UPDATE mileage_readings SET created_at = ? WHERE vehicle_id = ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString(), first.vehicleId);
  await db.prepare("UPDATE service_jobs SET completed_at = ? WHERE id = ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString(), first.jobId);
  const secondJobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km, service_filters)
    VALUES (?, ?, ?, ?, ?, (SELECT payment_id FROM service_jobs WHERE id = ?), 'engine', 'ready', 83000, '{}')`)
    .run(`NNN-CJ-CAL-${first.jobId}`, first.customerId, first.vehicleId, mechanicA, managerId, first.jobId)).lastInsertRowid);
  const itemId = Number((await db.prepare("INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml, reference_volume_ml) VALUES (?, 'engine', ?, ?, 4000, 4000)")
    .run(secondJobId, engineOil, engineBarrel)).lastInsertRowid);
  const token = randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at) VALUES (?, ?, ?)").run(secondJobId, sha256(token), new Date(Date.now() + 48 * 60 * 60_000).toISOString());
  assert.equal((await consume({ token }, staffHeaders("mechanic", mechanicA))).status, 200);
  const second = await complete({ token, jobId: secondJobId, mileageKm: 83_000, items: [{ itemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(second.status, 200, JSON.stringify(second.payload));
  const vehicle = await db.prepare("SELECT estimated_daily_km AS dailyKm FROM vehicles WHERE id = ?").get<{ dailyKm: number }>(first.vehicleId);
  assert.equal(Number(vehicle?.dailyKm), 100, "3 000 км за 30 дней — 100 км/день");
  const reminder = await db.prepare("SELECT estimated_daily_km AS dailyKm FROM service_reminders WHERE vehicle_id = ? AND status = 'scheduled' ORDER BY id DESC LIMIT 1").get<{ dailyKm: number }>(first.vehicleId);
  assert.equal(Number(reminder?.dailyKm), 100, "напоминание этой же работы считано от новой цифры");
});

test("аудит 18.09 #6: закрытие в два захода — бланк клиенту со всеми позициями, срок и по двигателю, и по коробке", async () => {
  resetSentMessages();
  setWappiState({ connected: true, authorized: true });
  const job = await openedJob({ scope: "both" });
  const headers = staffHeaders("mechanic", mechanicA);
  const first = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, headers);
  assert.equal(first.status, 200, JSON.stringify(first.payload));
  assert.equal(first.payload.status, "partial");
  const finished = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.transmissionItemId, actualVolumeMl: 3500 }] }, headers);
  assert.equal(finished.status, 200, JSON.stringify(finished.payload));
  assert.equal(finished.payload.status, "completed");
  const nextService = finished.payload.nextService as Array<{ system: string; nextServiceKm: number }>;
  assert.deepEqual(nextService.map((entry) => entry.system).sort(), ["engine", "transmission"], "сроки по обеим системам, а не только по коробке из последнего запроса");
  assert.equal(nextService.find((entry) => entry.system === "engine")?.nextServiceKm, 90300, "двигатель — по заводскому интервалу первой половины");
  assert.equal(finished.payload.nextServiceKm, 90300, "ближайшая замена — двигатель");
  const message = sentMessages.filter((entry) => entry.phone === job.phone).at(-1)?.message ?? "";
  assert.match(message, /Моторное масло: Ravenol VMP · 4 л/, "моторное масло из первой половины — в бланке");
  assert.match(message, /Масло в коробке: Ravenol ATF WS · 3,5 л/);
  assert.match(message, /Двигатель — около 90\s300 км/, "срок по двигателю — в бланке (разделитель тысяч — неразрывный пробел)");
});

test("аудит 18.09 #7: после отзыва QR (ready, без механика) «снять позицию и закрыть по сделанному» закрывает работу на того, кто её делал, и шлёт бланк", async () => {
  resetSentMessages();
  setWappiState({ connected: true, authorized: true });
  const jobItemCancelRoute = await import("../../src/app/api/manager/job-item-cancel/route.ts");
  const job = await openedJob({ scope: "both" });
  const first = await complete({ token: job.token, jobId: job.jobId, mileageKm: 80300, items: [{ itemId: job.engineItemId, actualVolumeMl: 4000 }] }, staffHeaders("mechanic", mechanicA));
  assert.equal(first.status, 200, JSON.stringify(first.payload));
  // Менеджер отозвал QR: работа вернулась в очередь без механика.
  await db.prepare("DELETE FROM service_job_tokens WHERE job_id = ?").run(job.jobId);
  await db.prepare("UPDATE service_jobs SET status = 'ready', mechanic_id = NULL WHERE id = ?").run(job.jobId);
  // Клиент отказался от коробки — снимаем позицию.
  const cancelled = await post(jobItemCancelRoute.POST, "/api/manager/job-item-cancel", { itemId: job.transmissionItemId, reason: "клиент отказался от замены в коробке" }, staffHeaders("manager"));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.payload));
  assert.equal(cancelled.payload.jobClosed, true, "работа закрыта, а не зависла в очереди без позиций");
  const row = await db.prepare("SELECT status, mechanic_id AS mechanicId FROM service_jobs WHERE id = ?").get<{ status: string; mechanicId: number | null }>(job.jobId);
  assert.equal(row?.status, "completed");
  assert.equal(Number(row?.mechanicId), mechanicA, "механик — тот, кто закрыл двигатель");
  const message = sentMessages.filter((entry) => entry.phone === job.phone).at(-1)?.message ?? "";
  assert.match(message, /работа по Toyota Camry .* завершена/, "клиенту ушёл бланк по сделанному");
  assert.match(message, /Моторное масло: Ravenol VMP · 4 л/);
  assert.doesNotMatch(message, /Масло в коробке/, "снятой позиции в бланке нет");
  assert.equal(await count("SELECT COUNT(*) AS total FROM client_notifications WHERE vehicle_id = ? AND kind = 'job_completed'", job.vehicleId), 1, "уведомление в приложение");
});
