import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Кнопки менеджера, которые владелец жмёт целый день: «Открыть/закрыть
 * смену», «Записать работу» за механика без QR и «Оформить заказ».
 *
 * Проверяются настоящие обработчики роутов на настоящей SQLite-базе со всей
 * схемой. Наружу ничего не уходит: WhatsApp подменён заглушкой, которая
 * запоминает отправленное, а внешний подбор автомобиля отвечает «источник
 * недоступен» — так приёмка идёт по ветке ручного выбора масла, как в цеху
 * при упавшем справочнике.
 *
 * Тесты идут по порядку и делят одну базу, но каждый заводит себе своего
 * клиента, машину, работу и бочку — чужие остатки на результат не влияют.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-actions-manager-")), "manager.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-manager-actions-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
// Никаких обходов входа и никакого боевого Postgres — только локальная база.
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;
delete process.env.MECHANIC_ACCOUNTS_JSON;
delete process.env.MECHANIC_ACCESS_PIN;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
// Приёмка перепроверяет машину по внешним справочникам (jsfilter.jp и другие).
// Тест в сеть не ходит: источник «недоступен», масло сохраняется как ручной выбор.
const vehicleLookupStub = `data:text/javascript,${encodeURIComponent("export async function lookupVehicle() { return null; }")}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
    if (specifier === "@/lib/vehicle-lookup") return { url: vehicleLookupStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.join(projectRoot, "src", target)).href;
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
const { SERVICE_INTERVAL_KM } = await import("../../src/lib/mileage-reminders.ts");
const { sha256 } = await import("../../src/lib/receipt-verifier.ts");
const { sentMessages, resetSentMessages } = await import("../fixtures/wappi-stub.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const shiftsRoute = await import("../../src/app/api/manager/shifts/route.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");

const db = getDb();

// ───────────────────────── вспомогательное ─────────────────────────

type StaffRole = "manager" | "mechanic" | "owner";
/** Ответ маршрута в тестах: разбираем JSON как есть, поля проверяем утверждениями. */
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;
type RouteResult = { status: number; body: JsonBody };

function cookieFor(role: StaffRole, employeeId?: number): string {
  return `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role, employeeId))}`;
}

function request(url: string, options: { method?: string; body?: unknown; cookie?: string } = {}): Request {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
  });
}

/**
 * Вызов обработчика так, как его видит стойка: статус и JSON-тело. Если
 * обработчик упал исключением — в бою это 500 и HTML-страница вместо JSON,
 * менеджер увидит только общую надпись. Такой исход фиксируем как 500.
 */
async function call(handler: (request: Request) => Promise<Response>, req: Request): Promise<RouteResult> {
  try {
    const response = await handler(req);
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  } catch (error) {
    return { status: 500, body: { error: `обработчик упал исключением: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

const managerCookie = cookieFor("manager");
const ownerCookie = cookieFor("owner");

const OWNER_ACTOR = { actorType: "owner", actorId: "owner" };
// Механики с логином и паролем — им можно назначать работу.
const mechanicId = (await createMechanic({ name: "Данияр Тестов", phone: "+7 705 000 00 01", login: "daniyar.actions", password: "mechanic-pass-2026" }, OWNER_ACTOR, db)).id;
const secondMechanicId = (await createMechanic({ name: "Арман Тестов", phone: "+7 705 000 00 02", login: "arman.actions", password: "mechanic-pass-2026" }, OWNER_ACTOR, db)).id;
const flowMechanicId = (await createMechanic({ name: "Бекзат Тестов", phone: "+7 705 000 00 03", login: "bekzat.actions", password: "mechanic-pass-2026" }, OWNER_ACTOR, db)).id;
const mechanicCookie = cookieFor("mechanic", mechanicId);

async function newProduct(name: string, viscosity: string, approvals: string, pricePerLiterTiyn: number): Promise<number> {
  return Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
    .run(name, viscosity, approvals, pricePerLiterTiyn)).lastInsertRowid);
}

let sequence = 0;

async function newContainer(productId: number, remainingMl = 20_000): Promise<number> {
  sequence += 1;
  return Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, opened_at)
    VALUES (?, ?, 20000, ?, 'open', CURRENT_TIMESTAMP)`).run(productId, `BARREL-ACT-${sequence}`, remainingMl)).lastInsertRowid);
}

const engineProductId = await newProduct("Ravenol VMP 5W-30", "5W-30", "VW 504 00", 350_000);
const transmissionProductId = await newProduct("Ravenol ATF T-IV", "ATF", "Toyota T-IV", 400_000);

async function seedCustomerVehicle(options: { mileageKm?: number; dailyKm?: number } = {}) {
  sequence += 1;
  const phone = `+7701${String(1_000_000 + sequence).padStart(7, "0")}`;
  const vin = `TESTVIN${String(sequence).padStart(10, "0")}`;
  const plate = `${100 + sequence} TST 02`;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run("Айдос Сериков", phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, identifier_key, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, qr_public_id)
    VALUES (?, ?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', ?, ?, ?, ?)`)
    .run(customerId, vin, vin, plate, options.mileageKm ?? 60_000, options.dailyKm ?? 60, `client_${vin}`, `car_${vin}`)).lastInsertRowid);
  return { customerId, vehicleId, phone, plate, vin };
}

type SeededJob = {
  jobId: number;
  code: string;
  customerId: number;
  vehicleId: number;
  phone: string;
  plate: string;
  items: Array<{ id: number; system: "engine" | "transmission"; containerId: number; expectedVolumeMl: number }>;
};

/**
 * Работа так, как её оставляет приёмка: оплата, задание, позиции масла с
 * назначенными бочками и выданный механику QR. Каждая работа получает свои
 * бочки — списание из чужих в тестах не должно маскировать нехватку масла.
 */
async function seedJob(options: {
  scope?: "engine" | "transmission" | "both" | "filters";
  status?: "ready" | "in_progress" | "completed" | "cancelled";
  mechanic?: number;
  mileageKm?: number;
  engineVolumeMl?: number;
  engineProduct?: number;
  engineContainerRemainingMl?: number;
} = {}): Promise<SeededJob> {
  const scope = options.scope ?? "engine";
  const status = options.status ?? "ready";
  const mechanic = options.mechanic ?? mechanicId;
  const { customerId, vehicleId, phone, plate } = await seedCustomerVehicle({ mileageKm: options.mileageKm });
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments
    (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, 1, 1800000, 'cash', 'cash', 'confirmed')`)
    .run(customerId)).lastInsertRowid);
  sequence += 1;
  const code = `NNN-ACT-${sequence}`;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km, completed_at)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
    .run(code, customerId, vehicleId, mechanic, paymentId, scope, status, options.mileageKm ?? 60_000,
      status === "completed" ? new Date().toISOString() : null)).lastInsertRowid);
  const items: SeededJob["items"] = [];
  const systems: Array<"engine" | "transmission"> = scope === "both" ? ["engine", "transmission"] : scope === "filters" ? [] : [scope];
  for (const system of systems) {
    const productId = system === "engine" ? (options.engineProduct ?? engineProductId) : transmissionProductId;
    const containerId = await newContainer(productId, system === "engine" ? (options.engineContainerRemainingMl ?? 20_000) : 20_000);
    const expectedVolumeMl = system === "engine" ? (options.engineVolumeMl ?? 4_000) : 3_000;
    const itemId = Number((await db.prepare(`INSERT INTO service_job_items
      (job_id, system, product_id, container_id, expected_volume_ml, reference_volume_ml)
      VALUES (?, ?, ?, ?, ?, ?)`).run(jobId, system, productId, containerId, expectedVolumeMl, expectedVolumeMl)).lastInsertRowid);
    items.push({ id: itemId, system, containerId, expectedVolumeMl });
  }
  // QR задания: у открытой механиком работы он уже отсканирован.
  const token = `job-token-${jobId}-${"x".repeat(24)}`;
  await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at, used_at) VALUES (?, ?, ?, ?)")
    .run(jobId, sha256(token), new Date(Date.now() + 48 * 3_600_000).toISOString(), status === "in_progress" ? new Date().toISOString() : null);
  return { jobId, code, customerId, vehicleId, phone, plate, items };
}

async function jobRow(jobId: number) {
  return db.prepare("SELECT status, completed_at AS completedAt, mechanic_id AS mechanicId FROM service_jobs WHERE id = ?")
    .get<{ status: string; completedAt: string | null; mechanicId: number }>(jobId);
}

async function containerRemaining(containerId: number): Promise<number> {
  return Number((await db.prepare("SELECT remaining_ml AS remaining FROM containers WHERE id = ?").get<{ remaining: number }>(containerId))?.remaining);
}

async function earningsFor(jobId: number) {
  return db.prepare("SELECT employee_id AS employeeId, amount_tiyn AS amountTiyn FROM service_job_earnings WHERE job_id = ?")
    .get<{ employeeId: number; amountTiyn: number }>(jobId);
}

async function closeOpenShifts(mechanic: number): Promise<void> {
  await db.prepare("UPDATE mechanic_shifts SET ended_at = ? WHERE mechanic_id = ? AND ended_at IS NULL")
    .run(new Date().toISOString(), mechanic).catch(() => undefined);
}

function standIn(job: SeededJob, overrides: Record<string, unknown> = {}) {
  return {
    jobId: job.jobId,
    mileageKm: 65_000,
    items: job.items.map((item) => ({ itemId: item.id, actualVolumeMl: item.expectedVolumeMl })),
    standInReason: "у механика сел телефон",
    ...overrides,
  };
}

// ───────────────────────── смены ─────────────────────────

test("смены: без входа сотрудника — 401; механику табель менеджера не доступен", async () => {
  assert.equal((await call(shiftsRoute.GET, request("/api/manager/shifts"))).status, 401);
  assert.equal((await call(shiftsRoute.POST, request("/api/manager/shifts", { body: { mechanicId, action: "open" } }))).status, 401);
  assert.equal((await call(shiftsRoute.GET, request("/api/manager/shifts", { cookie: mechanicCookie }))).status, 401,
    "механик не должен видеть табель всех — это экран менеджера");
  const asMechanic = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: mechanicCookie, body: { mechanicId, action: "open" } }));
  assert.equal(asMechanic.status, 401, "механик не может открыть смену сам себе");
});

test("смены: мусор в теле запроса — 400 словами, а не 500", async () => {
  const broken = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: "{это не json" }));
  assert.equal(broken.status, 400, `битый JSON: ${JSON.stringify(broken.body)}`);
  assert.match(String(broken.body.error), /механика|действие/i, "менеджер должен понять, что именно не так");
  const wrongAction = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId, action: "pause" } }));
  assert.equal(wrongAction.status, 400);
  const noMechanic = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { action: "open" } }));
  assert.equal(noMechanic.status, 400);
});

test("смены: открыть → повторно открыть (та же смена) → закрыть → закрыть без открытой (409)", async () => {
  await closeOpenShifts(mechanicId);
  const opened = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId, action: "open" } }));
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.ok(Number(opened.body.shift?.id) > 0, "в ответе — номер смены");
  assert.equal(opened.body.shift.endedAt, null);
  assert.equal(opened.body.shift.stats.jobs, 0, "свежая смена без работ");

  const row = await db.prepare("SELECT id, ended_at AS endedAt FROM mechanic_shifts WHERE mechanic_id = ? AND ended_at IS NULL")
    .get<{ id: number; endedAt: string | null }>(mechanicId);
  assert.equal(Number(row?.id), Number(opened.body.shift.id), "смена записана в базу");

  // Табель видит открытую смену.
  const listed = await call(shiftsRoute.GET, request("/api/manager/shifts", { cookie: managerCookie }));
  assert.equal(listed.status, 200);
  const mine = (listed.body.mechanics as Array<Record<string, unknown>>).find((entry) => Number(entry.mechanicId) === mechanicId);
  assert.ok(mine, "механик есть в табеле");
  assert.equal(mine!.onShift, true);
  assert.equal(Number(mine!.shiftId), Number(opened.body.shift.id));
  assert.ok(mine!.today && typeof mine!.today === "object", "выработка за сегодня приходит вместе со строкой");

  // Второй клик по «Открыть» не заводит вторую смену.
  const again = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId, action: "open" } }));
  assert.equal(again.status, 200);
  assert.equal(Number(again.body.shift.id), Number(opened.body.shift.id), "повторное открытие возвращает ту же смену");
  const openCount = await db.prepare("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE mechanic_id = ? AND ended_at IS NULL").get<{ total: number }>(mechanicId);
  assert.equal(Number(openCount?.total), 1);

  const closed = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId, action: "close" } }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.ok(closed.body.shift.endedAt, "у закрытой смены есть время окончания");
  assert.equal(Number(closed.body.shift.id), Number(opened.body.shift.id));

  const afterClose = await call(shiftsRoute.GET, request("/api/manager/shifts", { cookie: managerCookie }));
  const mineAfter = (afterClose.body.mechanics as Array<Record<string, unknown>>).find((entry) => Number(entry.mechanicId) === mechanicId);
  assert.equal(mineAfter!.onShift, false);
  assert.equal(mineAfter!.shiftId, null);

  const closedTwice = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId, action: "close" } }));
  assert.equal(closedTwice.status, 409, "закрывать нечего — это конфликт, а не успех и не 500");
  assert.match(String(closedTwice.body.error), /нет открытой смены/i);
});

test("смены: владелец управляет сменами так же, как менеджер", async () => {
  await closeOpenShifts(secondMechanicId);
  const opened = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: ownerCookie, body: { mechanicId: secondMechanicId, action: "open" } }));
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const closed = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: ownerCookie, body: { mechanicId: secondMechanicId, action: "close" } }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
});

test("смены: смену нельзя открыть механику, которого нет в базе", async () => {
  const ghost = 987_654;
  const opened = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId: ghost, action: "open" } }));
  const orphan = await db.prepare("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE mechanic_id = ?").get<{ total: number }>(ghost);
  assert.ok(opened.status >= 400 && opened.status < 500,
    `смена для несуществующего механика должна отклоняться (400/404), а сервер ответил ${opened.status}: ${JSON.stringify(opened.body)}`);
  assert.equal(Number(orphan?.total), 0, "в базе не должно появиться смены-сироты, которую нельзя закрыть из табеля");
});

// ───────────────────────── «Записать работу» ─────────────────────────

test("записать работу: без входа — 401; механик без QR — 403; мусор в теле — 400", async () => {
  const job = await seedJob();
  assert.equal((await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { body: standIn(job) }))).status, 401);

  const asMechanic = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: mechanicCookie, body: standIn(job) }));
  assert.equal(asMechanic.status, 403, "механик без QR закрыть работу не должен — «Готово» жмёт менеджер у стойки");
  // Отказ говорит, к кому идти, а не требует QR, которого механику больше не показывают.
  assert.match(String(asMechanic.body.error), /менеджер.*«Готово»/);

  const broken = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: "{{{" }));
  assert.equal(broken.status, 400, `битый JSON: ${JSON.stringify(broken.body)}`);
  // 50 мл долива теперь законный литраж; мусор — это ноль и больше 200 л.
  const badVolume = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie, body: standIn(job, { items: [{ itemId: job.items[0].id, actualVolumeMl: 0 }] }),
  }));
  assert.equal(badVolume.status, 400, "ноль миллилитров — это не заливка, а мусор в теле");
  assert.equal((await jobRow(job.jobId))?.status, "ready", "после отказов работа осталась в очереди");
});

test("«Готово» у стойки: причина не нужна (08.10.2026) — без неё работа закрывается, короткий комментарий тоже принимается", async () => {
  // Механика выбирает менеджер, и закрытие у стойки — обычный путь, а не
  // исключение «у механика сел телефон». Требовать причину — лишний шаг.
  const job = await seedJob();
  const missing = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(job, { standInReason: "" }) }));
  assert.equal(missing.status, 200, JSON.stringify(missing.body));
  assert.equal((await jobRow(job.jobId))?.status, "completed");
  const second = await seedJob();
  const short = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(second, { standInReason: "ок" }) }));
  assert.equal(short.status, 200, JSON.stringify(short.body));
  assert.equal((await jobRow(second.jobId))?.status, "completed");
});

test("записать работу: менеджер закрывает заказ «ожидает механика» — масло списано, ставка начислена, WhatsApp ушёл, смена открылась сама", async () => {
  resetSentMessages();
  await closeOpenShifts(mechanicId);
  const job = await seedJob({ mileageKm: 60_000 });
  const [item] = job.items;
  const result = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie,
    body: standIn(job, {
      mileageKm: 65_000,
      items: [{ itemId: item.id, actualVolumeMl: 4_100 }],
      // Неизвестный код «nonsense» должен отбрасываться молча.
      extraServices: ["cabin-filter", "wipers", "nonsense"],
    }),
  }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, "completed");
  assert.equal(result.body.mileageKm, 65_000);
  assert.equal(result.body.nextServiceKm, 65_000 + SERVICE_INTERVAL_KM.engine, "срок следующей замены — пробег плюс интервал");
  assert.deepEqual(result.body.extraServices, ["Замена салонного фильтра", "Замена щёток стеклоочистителя"]);
  assert.equal(result.body.whatsapp?.sent, true, "клиенту ушла карточка работы");

  // Работа закрыта, механик в ней — назначенный, а не менеджер.
  const row = await jobRow(job.jobId);
  assert.equal(row?.status, "completed");
  assert.ok(row?.completedAt, "время закрытия записано");
  assert.equal(Number(row?.mechanicId), mechanicId);

  // Масло списано из назначенной бочки одной строкой журнала.
  assert.equal(await containerRemaining(item.containerId), 20_000 - 4_100);
  const movement = await db.prepare("SELECT type, delta_ml AS deltaMl FROM stock_movements WHERE job_id = ?").get<{ type: string; deltaMl: number }>(job.jobId);
  assert.equal(movement?.type, "service");
  assert.equal(Number(movement?.deltaMl), -4_100);
  const itemRow = await db.prepare("SELECT actual_volume_ml AS actual FROM service_job_items WHERE id = ?").get<{ actual: number }>(item.id);
  assert.equal(Number(itemRow?.actual), 4_100);

  // Запись о замене и напоминание на будущее.
  const record = await db.prepare("SELECT id, mileage_km AS mileageKm, next_service_km AS nextKm FROM service_job_records WHERE job_id = ?")
    .get<{ id: number; mileageKm: number; nextKm: number }>(job.jobId);
  assert.equal(Number(record?.mileageKm), 65_000);
  assert.equal(Number(record?.nextKm), 65_000 + SERVICE_INTERVAL_KM.engine);
  const reminder = await db.prepare("SELECT status FROM service_reminders WHERE service_record_id = ?").get<{ status: string }>(Number(record?.id));
  assert.equal(reminder?.status, "scheduled", "напоминание клиенту запланировано");

  // Ставка — механику, а не тому, кто нажал кнопку.
  const earning = await earningsFor(job.jobId);
  assert.equal(Number(earning?.employeeId), mechanicId);
  assert.equal(Number(earning?.amountTiyn), 300_000, "ставка по умолчанию за одну позицию");

  // Пробег сверен и подписан причиной подмены.
  const vehicle = await db.prepare("SELECT mileage_km AS mileageKm FROM vehicles WHERE id = ?").get<{ mileageKm: number }>(job.vehicleId);
  assert.equal(Number(vehicle?.mileageKm), 65_000);
  const reading = await db.prepare(`SELECT source, note, recorded_by_id AS recordedBy FROM mileage_readings
    WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1`).get<{ source: string; note: string; recordedBy: number }>(job.vehicleId);
  assert.equal(reading?.source, "mechanic_verified");
  assert.match(String(reading?.note), /сел телефон/, "причина подмены в отметке пробега");
  assert.equal(Number(reading?.recordedBy), mechanicId);

  // QR, выданный при приёмке, погашен: работа закрыта без него.
  const token = await db.prepare("SELECT used_at AS usedAt FROM service_job_tokens WHERE job_id = ?").get<{ usedAt: string | null }>(job.jobId);
  assert.ok(token?.usedAt, "неиспользованный QR помечен использованным");

  // Журнал: кто и почему записал работу за механика.
  const audit = await db.prepare(`SELECT actor_type AS actorType, details FROM audit_events
    WHERE action = 'manager_job_completed' AND entity_id = ?`).get<{ actorType: string; details: string }>(String(job.jobId));
  assert.equal(audit?.actorType, "manager");
  const details = JSON.parse(String(audit?.details ?? "{}"));
  assert.equal(details.standIn, true);
  assert.equal(details.standInReason, "у механика сел телефон");
  assert.deepEqual(details.extraServices, ["cabin-filter", "wipers"]);

  // Дополнительные услуги — отдельными строками, с подписями.
  const extras = await db.prepare("SELECT service_id AS serviceId, label FROM service_job_extras WHERE job_id = ? ORDER BY id")
    .all<{ serviceId: string; label: string }>(job.jobId);
  assert.deepEqual(extras.map((extra) => extra.serviceId), ["cabin-filter", "wipers"]);

  // Менеджер забыл открыть смену — она открылась по факту работы.
  const shift = await db.prepare("SELECT note FROM mechanic_shifts WHERE mechanic_id = ? AND ended_at IS NULL").get<{ note: string }>(mechanicId);
  assert.ok(shift, "смена открыта автоматически");
  assert.match(String(shift?.note), /автоматически/i);

  // WhatsApp: тому клиенту, про ту машину, с тем сроком.
  const message = sentMessages.find((entry) => entry.phone === job.phone);
  assert.ok(message, "сообщение ушло клиенту этой работы");
  assert.ok(message!.message.includes(job.plate), "в тексте — госномер машины");
  assert.match(message!.message, /65\s?000 км/, "в тексте — пробег при замене");
  assert.match(message!.message, /Замена салонного фильтра/, "в тексте — что сделали дополнительно");
});

test("записать работу: пробег не назван (null) — закрывается от последнего известного, отметка «сверено» не ставится", async () => {
  const job = await seedJob({ mileageKm: 60_000 });
  const before = await db.prepare("SELECT COUNT(*) AS total FROM mileage_readings WHERE vehicle_id = ?").get<{ total: number }>(job.vehicleId);
  const result = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(job, { mileageKm: null }) }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, "completed");
  assert.equal(result.body.mileageKm, null, "в ответе честно: пробег не измерен");
  assert.equal(result.body.nextServiceKm, 60_000 + SERVICE_INTERVAL_KM.engine, "срок считается от последнего известного пробега");

  const vehicle = await db.prepare("SELECT mileage_km AS mileageKm FROM vehicles WHERE id = ?").get<{ mileageKm: number }>(job.vehicleId);
  assert.equal(Number(vehicle?.mileageKm), 60_000, "пробег машины не тронут");
  const after = await db.prepare("SELECT COUNT(*) AS total FROM mileage_readings WHERE vehicle_id = ?").get<{ total: number }>(job.vehicleId);
  assert.equal(Number(after?.total), Number(before?.total), "отметки «сверено механиком» не появилось");
  const record = await db.prepare("SELECT mileage_km AS mileageKm FROM service_job_records WHERE job_id = ?").get<{ mileageKm: number }>(job.jobId);
  assert.equal(Number(record?.mileageKm), 60_000);

  // И вовсе без поля mileageKm — тоже проходит.
  const another = await seedJob({ mileageKm: 70_000 });
  const body = standIn(another) as Record<string, unknown>;
  delete body.mileageKm;
  const omitted = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body }));
  assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
  assert.equal(omitted.body.mileageKm, null);
});

test("записать работу: завершённая и отменённая — 409; несуществующая — не 500", async () => {
  const done = await seedJob({ status: "completed" });
  const doneAgain = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(done) }));
  assert.equal(doneAgain.status, 409, JSON.stringify(doneAgain.body));
  assert.match(String(doneAgain.body.error), /завершена|отменена/i);

  const cancelled = await seedJob({ status: "cancelled" });
  const cancelledAgain = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(cancelled) }));
  assert.equal(cancelledAgain.status, 409);
  assert.equal((await jobRow(cancelled.jobId))?.status, "cancelled", "отменённая так и осталась отменённой");

  const ghost = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie, body: { jobId: 999_999, mileageKm: 1_000, items: [], standInReason: "у механика сел телефон" },
  }));
  assert.ok([404, 409].includes(ghost.status), `несуществующая работа: ожидали 404/409, получили ${ghost.status}: ${JSON.stringify(ghost.body)}`);
  assert.match(String(ghost.body.error), /не найдена/i);
});

// Раньше менеджеру без причины отвечали 400. Теперь литраж выбирает сервис:
// работа записывается, отклонение — предупреждением в ответ и в журнал,
// причина (если написали) едет вместе с ним.
test("записать работу: объём вне коридора — без причины записывается с предупреждением, с причиной причина в журнале", async () => {
  // Норматив 4 000 мл, допуск 10 % → коридор 3 600–4 400.
  const job = await seedJob({ engineVolumeMl: 4_000 });
  const [item] = job.items;
  const noReason = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie, body: standIn(job, { items: [{ itemId: item.id, actualVolumeMl: 5_200 }] }),
  }));
  assert.equal(noReason.status, 200, JSON.stringify(noReason.body));
  assert.ok((noReason.body.warnings as string[]).some((warning) => /вне коридора 3600–4400 мл/.test(warning) && /причина не указана/.test(warning)),
    JSON.stringify(noReason.body.warnings));
  assert.equal(await containerRemaining(item.containerId), 20_000 - 5_200, "списан фактический объём");
  assert.equal((await jobRow(job.jobId))?.status, "completed");

  const reasoned = await seedJob({ engineVolumeMl: 4_000 });
  const [reasonedItem] = reasoned.items;
  const accepted = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie,
    body: standIn(reasoned, { items: [{ itemId: reasonedItem.id, actualVolumeMl: 5_200 }], volumeOverrideReason: "долив после промывки двигателя" }),
  }));
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(await containerRemaining(reasonedItem.containerId), 20_000 - 5_200);
  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'manager_job_completed' AND entity_id = ?").get<{ details: string }>(String(reasoned.jobId));
  const checks = JSON.parse(String(audit?.details ?? "{}")).volumeChecks as Array<Record<string, unknown>>;
  assert.equal(checks?.[0]?.override, true, "отклонение помечено в журнале");
  assert.equal(checks?.[0]?.overrideReason, "долив после промывки двигателя");
  assert.match(String(checks?.[0]?.warning), /долив после промывки двигателя/);
});

// Раньше нехватка по книге была 409 insufficient_fluid: масло уже в машине, а
// работу не записать. Теперь списывается, сколько есть, и недостача — в журнал.
test("записать работу: масла в бочках не хватает — работа записана, бочка обнулена, а не в минусе, недостача в журнале", async () => {
  // Отдельный продукт: у него ровно одна бочка с тремя литрами.
  const scarceProductId = await newProduct("Ravenol Scarce 0W-20", "0W-20", "API SP", 350_000);
  const job = await seedJob({ engineProduct: scarceProductId, engineContainerRemainingMl: 3_000, engineVolumeMl: 4_000 });
  const [item] = job.items;
  const result = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(job) }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, "completed");
  assert.ok((result.body.warnings as string[]).some((warning) => /недостача 1 л/.test(warning)), JSON.stringify(result.body.warnings));
  assert.equal(await containerRemaining(item.containerId), 0, "списаны все 3 л, в минус бочка не ушла");
  assert.equal((await jobRow(job.jobId))?.status, "completed");
  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'manager_job_completed' AND entity_id = ?").get<{ details: string }>(String(job.jobId));
  const shortfalls = JSON.parse(String(audit?.details ?? "{}")).stockShortfalls as Array<Record<string, unknown>>;
  assert.equal(shortfalls?.[0]?.shortfallMl, 1_000, "недостача литра записана в журнал работы");
});

test("записать работу: скачок пробега больше 30 000 км — 409 mileage_jump, с подтверждением закрывается", async () => {
  const job = await seedJob({ mileageKm: 60_000 });
  const suspicious = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(job, { mileageKm: 95_000 }) }));
  assert.equal(suspicious.status, 409, JSON.stringify(suspicious.body));
  assert.equal(suspicious.body.code, "mileage_jump", "по этому коду стойка показывает окно подтверждения");
  assert.match(String(suspicious.body.error), /95\s?000/);
  assert.equal((await jobRow(job.jobId))?.status, "ready");

  const confirmed = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie, body: standIn(job, { mileageKm: 95_000, mileageConfirmed: true }),
  }));
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.mileageKm, 95_000);
});

test("записать работу: пробег ниже сверенного механиком — 409, а не молчаливая перезапись", async () => {
  const job = await seedJob({ mileageKm: 60_000 });
  await db.prepare(`INSERT INTO mileage_readings (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
    VALUES (?, 62000, 'mechanic_verified', 'verified', 'employee', ?, 'прошлая замена')`).run(job.vehicleId, mechanicId);
  const result = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(job, { mileageKm: 61_000 }) }));
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.match(String(result.body.error), /ниже сверенного/i);
});

test("записать работу: частичное закрытие — двигатель записан, коробка ждёт; вторым заходом закрывается целиком", async () => {
  const job = await seedJob({ scope: "both" });
  const engine = job.items.find((item) => item.system === "engine")!;
  const transmission = job.items.find((item) => item.system === "transmission")!;

  const partial = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie, body: standIn(job, { items: [{ itemId: engine.id, actualVolumeMl: 4_000 }] }),
  }));
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.equal(partial.body.status, "partial");
  assert.deepEqual(partial.body.pending?.map((entry: { system: string }) => entry.system), ["transmission"]);
  assert.match(String(partial.body.message), /коробка/i, "менеджеру говорят, что осталось");
  assert.match(String(partial.body.message), /«Готово»/, "менеджеру — чем закрыть остаток у стойки");
  assert.equal((await jobRow(job.jobId))?.status, "in_progress", "работа открыта, пока не закрыта коробка");
  assert.equal(await containerRemaining(engine.containerId), 16_000);
  assert.equal(await containerRemaining(transmission.containerId), 20_000, "жидкость коробки не списана");
  assert.equal(Number((await earningsFor(job.jobId))?.amountTiyn), 300_000, "ставка за закрытый двигатель начислена сразу (#21)");

  // Двигатель второй раз закрыть нельзя.
  const twice = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie, body: standIn(job, { items: [{ itemId: engine.id, actualVolumeMl: 4_000 }] }),
  }));
  assert.equal(twice.status, 409, JSON.stringify(twice.body));
  assert.match(String(twice.body.error), /уже закрыта/i);

  const finished = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie, body: standIn(job, { items: [{ itemId: transmission.id, actualVolumeMl: 3_000 }] }),
  }));
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(finished.body.status, "completed");
  assert.equal((await jobRow(job.jobId))?.status, "completed");
  assert.equal(Number((await earningsFor(job.jobId))?.amountTiyn), 600_000, "ставка за обе позиции");
  const nextBySystem = Object.fromEntries((finished.body.nextService as Array<{ system: string; nextServiceKm: number }>).map((entry) => [entry.system, entry.nextServiceKm]));
  assert.equal(nextBySystem.transmission, 65_000 + SERVICE_INTERVAL_KM.transmission, "у коробки свой, длинный интервал");
});

test("записать работу: заказ с маслом нельзя закрыть без единой позиции — иначе масло не списано, а ставка начислена", async () => {
  const job = await seedJob();
  const result = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: managerCookie, body: standIn(job, { items: [] }) }));
  const row = await jobRow(job.jobId);
  assert.ok(result.status >= 400 && result.status < 500,
    `в заказе есть позиция масла, а объёмов не передано — сервер должен отказать (400/409), а он ответил ${result.status}: ${JSON.stringify(result.body)}`);
  assert.notEqual(row?.status, "completed", "работа не должна считаться выполненной: масло не списано, записи о замене нет");
  assert.equal(await earningsFor(job.jobId), undefined, "ставку за незалитое масло начислять нельзя");
});

test("записать работу: услуга «только фильтры» закрывается без позиций и с пониженной ставкой (владельцем)", async () => {
  resetSentMessages();
  const job = await seedJob({ scope: "filters", mileageKm: 60_000 });
  const result = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: ownerCookie, body: { jobId: job.jobId, mileageKm: 61_000, items: [], standInReason: "механик без телефона в цеху" },
  }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, "completed");
  assert.equal(result.body.nextServiceKm, null, "масло не меняли — срока следующей замены нет");
  assert.equal(Number((await earningsFor(job.jobId))?.amountTiyn), 150_000, "ставка за фильтры ниже ставки за масло");
  const message = sentMessages.find((entry) => entry.phone === job.phone);
  assert.ok(message, "клиенту ушла карточка и по фильтрам");
  assert.doesNotMatch(message!.message, /Следующая замена/, "про несуществующую замену масла клиенту не пишут");
});

// ───────────────────────── оформление заказа ─────────────────────────

const intakeBody = {
  name: "Айдос Сериков",
  phone: "+7 701 555 12 34",
  vin: "Z94CB41AAGR123456",
  plate: "555 KZA 02",
  make: "Hyundai",
  model: "Accent",
  year: 2019,
  color: "серый",
  initialMileageKm: 64_000,
  estimatedDailyKm: 60,
  withoutDocument: true,
  mechanicId: flowMechanicId,
  serviceScope: "engine",
  amountKzt: 18_000,
  paymentMethod: "cash",
  items: [{ system: "engine", productId: engineProductId, expectedVolumeMl: 4_000 }],
};
const intakeContainerId = await newContainer(engineProductId);
let flowJob: { jobId: number; jobCode: string; itemId: number } | null = null;

test("приёмка: без входа — 401; механик оформлять заказ не может", async () => {
  assert.equal((await call(intakeRoute.POST, request("/api/manager/intake", { body: intakeBody }))).status, 401);
  assert.equal((await call(intakeRoute.POST, request("/api/manager/intake", { cookie: mechanicCookie, body: intakeBody }))).status, 401);
});

test("приёмка: битый JSON в теле — 400 словами, а не 500", async () => {
  const result = await call(intakeRoute.POST, request("/api/manager/intake", { cookie: managerCookie, body: "{это не json" }));
  assert.equal(result.status, 400, `ожидали 400, получили ${result.status}: ${JSON.stringify(result.body)}`);
});

test("приёмка: для услуги «двигатель» без позиции масла — 400 с понятным текстом", async () => {
  const result = await call(intakeRoute.POST, request("/api/manager/intake", { cookie: managerCookie, body: { ...intakeBody, items: [] } }));
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.match(String(result.body.error), /масло|объём/i);
});

test("приёмка: несуществующему механику работу не назначить — 409, приёмка откатывается целиком", async () => {
  // Механика без логина назначать можно (08.10.2026, закрывает менеджер у
  // стойки) — это проверяет flow-mechanic-shift. Здесь — механика нет вовсе.
  const result = await call(intakeRoute.POST, request("/api/manager/intake", { cookie: managerCookie, body: { ...intakeBody, mechanicId: 999_999 } }));
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.match(String(result.body.error), /механик/i);
  const created = await db.prepare("SELECT COUNT(*) AS total FROM customers WHERE phone = '+77015551234'").get<{ total: number }>();
  assert.equal(Number(created?.total), 0, "клиент не заведён — транзакция откатилась");
});

test("приёмка: сумма ниже нашей цены на масло — 409 с подсказкой", async () => {
  // 4 л по 3 500 ₸ = 14 000 ₸; пять тысяч — явная ошибка в цене. Цену сервис
  // назначает сам: закупка плюс наценка владельца, а не прайс поставщика.
  const result = await call(intakeRoute.POST, request("/api/manager/intake", { cookie: managerCookie, body: { ...intakeBody, amountKzt: 5_000 } }));
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.match(String(result.body.error), /ниже нашей цены на масло/i);
  assert.equal(result.body.needsConfirmation, "priceOverrideReason", "скидку можно провести с причиной");
});

test("приёмка: клиент, машина и масло из бочки — заказ создан, QR выдан, клиенту ушло подтверждение", async () => {
  resetSentMessages();
  const result = await call(intakeRoute.POST, request("/api/manager/intake", { cookie: managerCookie, body: intakeBody }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.status, "ready");
  assert.match(String(result.body.jobCode), /^NNN-/);
  assert.ok(String(result.body.token).length >= 20, "QR-токен механика выдан");
  assert.ok(String(result.body.qrDataUrl).startsWith("data:image/png"), "картинка QR готова к печати");
  assert.equal(result.body.customerPhone, "+77015551234", "телефон приведён к единому виду");
  assert.equal(result.body.mechanicName, "Бекзат Тестов");
  assert.equal(result.body.whatsapp?.sent, true);
  assert.ok((result.body.verificationWarnings as string[]).some((warning) => /перепроверка автомобиля недоступна/i.test(warning)),
    "менеджеру честно сказано, что справочник не ответил и масло сохранено как ручной выбор");

  const assigned = result.body.assignedItems as Array<Record<string, unknown>>;
  assert.equal(assigned.length, 1);
  assert.equal(Number(assigned[0].containerId), intakeContainerId, "масло назначено из бочки этого продукта");
  assert.equal(assigned[0].productName, "Ravenol VMP 5W-30");

  // База: клиент, машина, работа, позиция, оплата, QR, пробег.
  const customer = await db.prepare("SELECT id, name FROM customers WHERE phone = '+77015551234'").get<{ id: number; name: string }>();
  assert.equal(customer?.name, "Айдос Сериков");
  const vehicle = await db.prepare("SELECT id, customer_id AS customerId, identifier_key AS key, mileage_km AS mileageKm, estimated_daily_km AS dailyKm FROM vehicles WHERE vin = 'Z94CB41AAGR123456'")
    .get<{ id: number; customerId: number; key: string; mileageKm: number; dailyKm: number }>();
  assert.equal(Number(vehicle?.customerId), Number(customer?.id));
  assert.equal(vehicle?.key, "Z94CB41AAGR123456");
  assert.equal(Number(vehicle?.mileageKm), 64_000);
  assert.equal(Number(vehicle?.dailyKm), 60, "пробег в день сохранён — по нему считается напоминание");

  const job = await db.prepare("SELECT id, status, mechanic_id AS mechanicId, payment_id AS paymentId, service_scope AS scope FROM service_jobs WHERE code = ?")
    .get<{ id: number; status: string; mechanicId: number; paymentId: number; scope: string }>(result.body.jobCode);
  assert.equal(job?.status, "ready");
  assert.equal(Number(job?.mechanicId), flowMechanicId);
  assert.equal(job?.scope, "engine");
  const item = await db.prepare("SELECT id, container_id AS containerId, expected_volume_ml AS expected, reference_volume_ml AS reference, actual_volume_ml AS actual FROM service_job_items WHERE job_id = ?")
    .get<{ id: number; containerId: number; expected: number; reference: number; actual: number | null }>(Number(job?.id));
  assert.equal(Number(item?.containerId), intakeContainerId);
  assert.equal(Number(item?.expected), 4_000);
  assert.equal(Number(item?.reference), 4_000, "справочник не ответил — эталоном коридора стала цифра менеджера");
  assert.equal(item?.actual, null);
  assert.equal(await containerRemaining(intakeContainerId), 20_000, "приёмка масло только резервирует, списывает закрытие работы");

  const payment = await db.prepare("SELECT amount_tiyn AS amount, method, payment_method AS paymentMethod, status FROM manager_payments WHERE id = ?")
    .get<{ amount: number; method: string; paymentMethod: string; status: string }>(Number(job?.paymentId));
  assert.equal(Number(payment?.amount), 1_800_000);
  assert.equal(payment?.method, "cash");
  assert.equal(payment?.paymentMethod, "cash", "наличные не превращаются в перевод");
  assert.equal(payment?.status, "confirmed");

  const token = await db.prepare("SELECT token_hash AS hash, used_at AS usedAt FROM service_job_tokens WHERE job_id = ?").get<{ hash: string; usedAt: string | null }>(Number(job?.id));
  assert.equal(token?.hash, sha256(String(result.body.token)), "в базе — отпечаток выданного QR");
  assert.equal(token?.usedAt, null);

  const reading = await db.prepare("SELECT source, verification_status AS status, mileage_km AS mileageKm FROM mileage_readings WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ source: string; status: string; mileageKm: number }>(Number(vehicle?.id));
  assert.equal(reading?.source, "customer_reported");
  assert.equal(reading?.status, "unverified", "пробег со слов клиента не притворяется сверенным");

  const audit = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = 'service_job_created' AND entity_id = ?").get<{ total: number }>(String(job?.id));
  assert.equal(Number(audit?.total), 1);

  const message = sentMessages.find((entry) => entry.phone === "+77015551234");
  assert.ok(message, "подтверждение ушло клиенту");
  assert.ok(message!.message.includes(String(result.body.jobCode)), "в сообщении — код заказа");
  assert.match(message!.message, /Бекзат Тестов/, "в сообщении — имя механика");

  flowJob = { jobId: Number(job?.id), jobCode: String(result.body.jobCode), itemId: Number(item?.id) };
});

test("приёмка: повторная приёмка той же машины при открытом задании — 409 с кодом задания, второй оплаты нет", async () => {
  assert.ok(flowJob, "нужен заказ из предыдущего шага");
  const paymentsBefore = await db.prepare("SELECT COUNT(*) AS total FROM manager_payments").get<{ total: number }>();
  const result = await call(intakeRoute.POST, request("/api/manager/intake", { cookie: managerCookie, body: intakeBody }));
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.ok(String(result.body.error).includes(flowJob!.jobCode), "менеджеру называют существующее задание");
  assert.match(String(result.body.error), /второй раз платить не нужно/i);
  const paymentsAfter = await db.prepare("SELECT COUNT(*) AS total FROM manager_payments").get<{ total: number }>();
  assert.equal(Number(paymentsAfter?.total), Number(paymentsBefore?.total), "второй платёж не появился");
  const jobs = await db.prepare("SELECT COUNT(*) AS total FROM service_jobs WHERE vehicle_id = (SELECT id FROM vehicles WHERE vin = 'Z94CB41AAGR123456')").get<{ total: number }>();
  assert.equal(Number(jobs?.total), 1, "у машины по-прежнему одно задание");
});

test("сквозной: приёмка → смена открыта → менеджер записал работу за механика → табель показывает выработку за смену", async () => {
  assert.ok(flowJob, "нужен заказ из приёмки");
  await closeOpenShifts(flowMechanicId);
  const opened = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId: flowMechanicId, action: "open" } }));
  assert.equal(opened.status, 200, JSON.stringify(opened.body));

  const recorded = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie,
    body: { jobId: flowJob!.jobId, mileageKm: 64_500, items: [{ itemId: flowJob!.itemId, actualVolumeMl: 4_000 }], standInReason: "у механика нет интернета" },
  }));
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(recorded.status === 200 && recorded.body.status, "completed");
  assert.equal(await containerRemaining(intakeContainerId), 16_000, "четыре литра ушли из бочки, назначенной при приёмке");

  const table = await call(shiftsRoute.GET, request("/api/manager/shifts", { cookie: managerCookie }));
  assert.equal(table.status, 200);
  const row = (table.body.mechanics as JsonBody[]).find((entry) => Number(entry.mechanicId) === flowMechanicId);
  assert.ok(row, "механик в табеле");
  assert.equal(row!.onShift, true);
  assert.equal(row!.shift?.jobs, 1, "работа попала в выработку текущей смены");
  assert.equal(row!.shift?.vehicles, 1);
  assert.equal(row!.shift?.engineChanges, 1);
  assert.equal(row!.shift?.litres, 4);
  assert.equal(row!.shift?.earningsTiyn, 300_000);
  assert.ok(row!.today?.jobs >= 1, "и в выработке за сегодня");

  const closed = await call(shiftsRoute.POST, request("/api/manager/shifts", { cookie: managerCookie, body: { mechanicId: flowMechanicId, action: "close" } }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.shift.stats.jobs, 1, "итог закрытой смены — одна работа");
  assert.equal(closed.body.shift.stats.earningsTiyn, 300_000);
});
