import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Деньги и склад: сходится ли то, что видит владелец в сводке, с тем, что
 * физически произошло с бочкой и с кассой.
 *
 * Путь целиком, без обхода маршрутов: владелец принимает бочку → менеджер
 * оформляет заказ с этим маслом (объём резервируется, из бочки ничего не
 * уходит) → механик открывает задание своим QR и закрывает работу с
 * фактическим объёмом (масло списывается, резерв снимается) → сводка владельца
 * показывает закрытую работу, выручку, списанные литры и начисление механику.
 *
 * Всё на настоящей SQLite-базе со всей схемой и на настоящих обработчиках
 * маршрутов. Наружу не уходит ничего: WhatsApp подменён заглушкой, внешний
 * подбор автомобиля отвечает «источник недоступен» — так приёмка идёт по ветке
 * ручного выбора масла, и эталоном коридора объёма становится цифра менеджера.
 *
 * Тесты делят одну базу, поэтому ни один из них не проверяет сводку по
 * абсолютным числам: у каждого своё масло, своя бочка, свой клиент, а от
 * сводки берётся РАЗНИЦА между снимком до и снимком после. Так тест не зависит
 * ни от порядка выполнения, ни от чужих остатков, ни от времени суток.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-money-stock-")), "money-stock.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-money-stock-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-money-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-money-pin-0123456789";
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
const { STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { formatMoney } = await import("../../src/lib/format.ts");
const { resetSentMessages } = await import("../fixtures/wappi-stub.ts");
const loginRoute = await import("../../src/app/api/staff/login/route.ts");
const inventoryRoute = await import("../../src/app/api/owner/inventory/route.ts");
const containersRoute = await import("../../src/app/api/owner/containers/route.ts");
const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const jobCancelRoute = await import("../../src/app/api/manager/job-cancel/route.ts");
const jobItemCancelRoute = await import("../../src/app/api/manager/job-item-cancel/route.ts");

const db = getDb();

// ───────────────────────── вспомогательное ─────────────────────────

/** Ответ маршрута в тестах: разбираем JSON как есть, поля проверяем утверждениями. */
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;
type RouteResult = { status: number; body: JsonBody };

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
 * обработчик упал исключением — в бою это 500 и служебная страница вместо
 * JSON: ни владелец, ни механик не узнают, что случилось с деньгами и маслом.
 * Такой исход фиксируем как 500, а не роняем тест.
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

/**
 * Настоящий вход сотрудника: код доступа (или логин с паролем) уходит в
 * /api/staff/login, а кука из ответа переносится в следующие запросы — ровно
 * так, как это делает браузер на стойке.
 */
async function login(credentials: Record<string, unknown>): Promise<string> {
  const response = await loginRoute.POST(request("/api/staff/login", { body: credentials }));
  const raw = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie") ?? "";
  const cookie = raw.split(";")[0] ?? "";
  if (response.status !== 200 || !cookie.startsWith(`${STAFF_COOKIE_NAME}=`)) {
    throw new Error(`Вход «${String(credentials.role)}» не удался: ${response.status} ${JSON.stringify(await response.json().catch(() => ({})))}`);
  }
  return cookie;
}

const OWNER_ACTOR = { actorType: "owner", actorId: "owner" };
// Механику можно назначить работу только когда у него есть логин и пароль.
const mechanic = await createMechanic(
  { name: "Данияр Кассов", phone: "+7 705 900 00 11", login: "daniyar.money", password: "mechanic-pass-2026" },
  OWNER_ACTOR,
  db,
);
const mechanicId = mechanic.id;

const ownerCookie = await login({ role: "owner", pin: process.env.OWNER_ACCESS_PIN });
const managerCookie = await login({ role: "manager", pin: process.env.MANAGER_ACCESS_PIN });
const mechanicCookie = await login({ role: "mechanic", login: "daniyar.money", password: "mechanic-pass-2026" });

let sequence = 0;

/** Позиция прайса владельца: цена продажи за литр в тиынах. */
async function newProduct(label: string, viscosity: string, pricePerLiterTiyn: number): Promise<number> {
  sequence += 1;
  return Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
    .run(`Тест ${label} №${sequence}`, viscosity, "API SP", pricePerLiterTiyn)).lastInsertRowid);
}

type Barrel = { id: number; code: string; nominalMl: number; costPerLiterTiyn: number };

/** Бочка приходит на склад настоящей приёмкой владельца, а не вставкой в базу. */
async function receiveBarrel(options: { productId: number; nominalMl?: number; costPerLiterKzt?: number; code?: string }): Promise<Barrel> {
  sequence += 1;
  const code = options.code ?? `BARREL-MONEY-${sequence}`;
  const nominalMl = options.nominalMl ?? 20_000;
  const costPerLiterKzt = options.costPerLiterKzt ?? 1_200;
  const result = await call(inventoryRoute.POST, request("/api/owner/inventory", {
    cookie: ownerCookie,
    body: { productId: options.productId, code, nominalMl, status: "open", costPerLiterKzt },
  }));
  assert.equal(result.status, 201, `бочка не принята: ${JSON.stringify(result.body)}`);
  return { id: Number(result.body.container.id), code, nominalMl, costPerLiterTiyn: costPerLiterKzt * 100 };
}

type OrderItem = { id: number; system: string; containerId: number; expectedVolumeMl: number; referenceVolumeMl: number | null };
type PlacedOrder = { jobId: number; jobCode: string; token: string; paymentId: number; items: OrderItem[]; phone: string };

/**
 * Приёмка машины: клиент, автомобиль, оплата, задание механику и QR. Каждый
 * заказ получает своего клиента и свою машину — чужие записи на резерв и
 * выручку не влияют.
 */
async function placeOrder(options: {
  scope: "engine" | "transmission" | "both" | "filters";
  items: Array<{ system: "engine" | "transmission"; productId: number; expectedVolumeMl: number }>;
  amountKzt: number;
  paymentMethod?: "kaspi" | "transfer" | "cash" | "card" | "other";
  initialMileageKm?: number;
}): Promise<PlacedOrder> {
  sequence += 1;
  const phone = `+7 705 9${String(100_000 + sequence).slice(-6)}`;
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    cookie: managerCookie,
    body: {
      name: "Айдос Сериков",
      phone,
      vin: `MONEYVIN${String(sequence).padStart(8, "0")}`,
      plate: `${300 + sequence} MNY 02`,
      make: "Hyundai",
      model: "Accent",
      year: 2019,
      color: "серый",
      initialMileageKm: options.initialMileageKm ?? 64_000,
      estimatedDailyKm: 60,
      withoutDocument: true,
      confirmNewVehicle: true,
      mechanicId,
      serviceScope: options.scope,
      amountKzt: options.amountKzt,
      paymentMethod: options.paymentMethod ?? "cash",
      items: options.items,
    },
  }));
  assert.equal(result.status, 201, `заказ не оформлен: ${JSON.stringify(result.body)}`);
  const jobId = Number(result.body.jobId);
  const items = await db.prepare(`SELECT id, system, container_id AS containerId,
      expected_volume_ml AS expectedVolumeMl, reference_volume_ml AS referenceVolumeMl
    FROM service_job_items WHERE job_id = ? ORDER BY id`).all<OrderItem>(jobId);
  const job = await db.prepare("SELECT payment_id AS paymentId FROM service_jobs WHERE id = ?").get<{ paymentId: number }>(jobId);
  return { jobId, jobCode: String(result.body.jobCode), token: String(result.body.token), paymentId: Number(job?.paymentId), items, phone };
}

/** Механик сканирует QR задания — работа переходит в «в работе». */
async function openByQr(token: string, cookie = mechanicCookie): Promise<RouteResult> {
  return call(consumeRoute.POST, request("/api/mechanic/consume", { cookie, body: { token } }));
}

/** Закрытие работы: по QR (механик) или с правом отклонения (менеджер, владелец). */
async function closeJob(body: Record<string, unknown>, cookie = mechanicCookie): Promise<RouteResult> {
  return call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie, body }));
}

async function ownerSummary(): Promise<JsonBody> {
  const result = await call(summaryRoute.GET, request("/api/owner/summary", { cookie: ownerCookie }));
  assert.equal(result.status, 200, `сводка владельца не собралась: ${JSON.stringify(result.body)}`);
  return result.body;
}

function metric(summary: JsonBody, key: string): number {
  return Number((summary.metrics as Record<string, unknown>)[key]);
}

function margin(summary: JsonBody, key: string): number {
  return Number((summary.oilMargin as Record<string, unknown>)[key]);
}

type SummaryContainer = { id: number; code: string; remainingMl: number; reservedMl: number; availableMl: number; status: string };

function containerIn(summary: JsonBody, containerId: number): SummaryContainer {
  const found = (summary.containers as SummaryContainer[]).find((row) => Number(row.id) === containerId);
  assert.ok(found, `бочки #${containerId} нет в сводке владельца — владелец не видит собственный склад`);
  return {
    ...found,
    remainingMl: Number(found.remainingMl),
    reservedMl: Number(found.reservedMl),
    availableMl: Number(found.availableMl),
  };
}

function cashIn(summary: JsonBody, method: string): number {
  const row = (summary.revenueByMethod as Array<{ method: string; amountTiyn: number }>).find((entry) => entry.method === method);
  return Number(row?.amountTiyn ?? 0);
}

function refundsTotal(summary: JsonBody): number {
  return Number((summary.refunds as { totalTiyn?: number } | undefined)?.totalTiyn ?? 0);
}
function refundsBy(summary: JsonBody, method: string): number {
  const rows = ((summary.refunds as { byMethod?: Array<{ method: string; amountTiyn: number }> } | undefined)?.byMethod) ?? [];
  return Number(rows.find((entry) => entry.method === method)?.amountTiyn ?? 0);
}

function dueFor(summary: JsonBody, employeeId: number): number {
  const row = (summary.earningsByMechanic as Array<{ employeeId: number; dueTiyn: number }>)
    .find((entry) => Number(entry.employeeId) === employeeId);
  return Number(row?.dueTiyn ?? 0);
}

async function containerRow(containerId: number) {
  return db.prepare(`SELECT remaining_ml AS remainingMl, nominal_ml AS nominalMl, status,
      cost_per_liter_tiyn AS costPerLiterTiyn FROM containers WHERE id = ?`)
    .get<{ remainingMl: number; nominalMl: number; status: string; costPerLiterTiyn: number }>(containerId);
}

async function movementsFor(jobId: number) {
  return db.prepare(`SELECT container_id AS containerId, type, delta_ml AS deltaMl, balance_after_ml AS balanceMl
    FROM stock_movements WHERE job_id = ? ORDER BY id`)
    .all<{ containerId: number; type: string; deltaMl: number; balanceMl: number }>(jobId);
}

async function jobStatus(jobId: number): Promise<string> {
  return String((await db.prepare("SELECT status FROM service_jobs WHERE id = ?").get<{ status: string }>(jobId))?.status);
}

async function earningFor(jobId: number) {
  return db.prepare("SELECT employee_id AS employeeId, amount_tiyn AS amountTiyn, status FROM service_job_earnings WHERE job_id = ?")
    .get<{ employeeId: number; amountTiyn: number; status: string }>(jobId);
}

/** Сколько масла по работе реально ушло из бочек и сколько записано как залитое. */
async function pouredVsWrittenOff(jobId: number): Promise<{ poured: number; writtenOff: number }> {
  const poured = await db.prepare("SELECT COALESCE(SUM(actual_volume_ml), 0) AS ml FROM service_job_items WHERE job_id = ?")
    .get<{ ml: number }>(jobId);
  const writtenOff = await db.prepare("SELECT COALESCE(SUM(-delta_ml), 0) AS ml FROM stock_movements WHERE job_id = ?")
    .get<{ ml: number }>(jobId);
  return { poured: Number(poured?.ml ?? 0), writtenOff: Number(writtenOff?.ml ?? 0) };
}

// ───────────────────────── приход на склад ─────────────────────────

test("склад: принятая владельцем бочка увеличивает остаток ровно на номинал и попадает в журнал движений", async () => {
  // Если приход не записан движением, остаток бочки не с чем сверить: недостачу
  // потом не отличить от ошибки приёмки, и разговор с механиком упрётся в «ну
  // было же полно».
  const productId = await newProduct("Приход", "5W-30", 350_000);
  const before = await ownerSummary();
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000, costPerLiterKzt: 1_200 });

  const row = await containerRow(barrel.id);
  assert.equal(Number(row?.remainingMl), 20_000, "принятая бочка полная");
  assert.equal(Number(row?.nominalMl), 20_000);
  assert.equal(Number(row?.costPerLiterTiyn), 120_000, "закупка хранится в тиынах: 1 200 ₸ = 120 000 тиын");

  const receipt = await db.prepare(`SELECT type, delta_ml AS deltaMl, balance_after_ml AS balanceMl
    FROM stock_movements WHERE container_id = ? ORDER BY id`)
    .all<{ type: string; deltaMl: number; balanceMl: number }>(barrel.id);
  assert.equal(receipt.length, 1, "приход — ровно одна строка журнала");
  assert.equal(receipt[0].type, "receipt");
  assert.equal(Number(receipt[0].deltaMl), 20_000);
  assert.equal(Number(receipt[0].balanceMl), 20_000, "остаток после прихода записан вместе с движением");

  // Владелец видит новую бочку на складе целиком свободной.
  const after = await ownerSummary();
  const inSummary = containerIn(after, barrel.id);
  assert.equal(inSummary.remainingMl, 20_000);
  assert.equal(inSummary.reservedMl, 0, "под свежую бочку ещё никто не записан");
  assert.equal(inSummary.availableMl, 20_000);
  assert.equal(
    (after.containers as unknown[]).length,
    (before.containers as unknown[]).length + 1,
    "на складе стало ровно одной бочкой больше",
  );
});

test("склад: вторая приёмка с тем же кодом отклоняется — остаток не удваивается", async () => {
  // Дубль кода — это либо пересканированный QR, либо двойной клик. Пропусти
  // его, и на бумаге появится двадцать литров, которых нет в цеху.
  const productId = await newProduct("Дубль", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000, code: `BARREL-DUP-${Date.now()}` });

  const again = await call(inventoryRoute.POST, request("/api/owner/inventory", {
    cookie: ownerCookie,
    body: { productId, code: barrel.code, nominalMl: 20_000, status: "open", costPerLiterKzt: 1_200 },
  }));
  assert.equal(again.status, 409, `повтор кода бочки: ${JSON.stringify(again.body)}`);
  assert.match(String(again.body.error), /уже существует/i, "владелец должен понять, что такая бочка уже заведена");

  const total = await db.prepare("SELECT COUNT(*) AS total FROM containers WHERE code = ?").get<{ total: number }>(barrel.code);
  assert.equal(Number(total?.total), 1, "вторая бочка с тем же кодом не появилась");
  const movements = await db.prepare("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ?").get<{ total: number }>(barrel.id);
  assert.equal(Number(movements?.total), 1, "второго прихода в журнале тоже нет");
});

// ───────────────────────── резерв под заказ ─────────────────────────

test("резерв: приёмка машины держит масло, но из бочки не списывает, а деньги пока не выручка", async () => {
  // Между приёмкой и подъёмником масло уже обещано этой машине, но физически
  // ещё в бочке. Смешать эти два числа — значит либо продать один литраж
  // дважды, либо показать владельцу расход, которого не было.
  const productId = await newProduct("Резерв", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    amountKzt: 18_000,
  });
  assert.equal(order.items.length, 1);
  assert.equal(Number(order.items[0].containerId), barrel.id, "заказ назначен именно на принятую бочку");

  const physical = await containerRow(barrel.id);
  assert.equal(Number(physical?.remainingMl), 20_000, "приёмка масло не списывает — бочка полная");
  assert.deepEqual(await movementsFor(order.jobId), [], "движений по складу у неоткрытой работы быть не должно");

  const after = await ownerSummary();
  const inSummary = containerIn(after, barrel.id);
  assert.equal(inSummary.remainingMl, 20_000, "физический остаток не изменился");
  assert.equal(inSummary.reservedMl, 4_000, "четыре литра обещаны этой машине");
  assert.equal(inSummary.availableMl, 16_000, "доступно на новые заказы — на четыре литра меньше");

  // Деньги приняты, работа не сделана: это обязательство перед клиентом, а не
  // доход. Попадёт в выручку — владелец решит, что заработал, и распределит
  // деньги, которые ещё придётся отрабатывать или возвращать.
  assert.equal(metric(after, "pendingRevenueTiyn") - metric(before, "pendingRevenueTiyn"), 1_800_000,
    "оплата за открытую работу показана отдельной строкой «принято авансом»");
  assert.equal(metric(after, "jobRevenueTiyn") - metric(before, "jobRevenueTiyn"), 0,
    "в выручку деньги за несделанную работу попадать не должны");
  assert.equal(metric(after, "completedJobs") - metric(before, "completedJobs"), 0);
});

// ───────────────────────── сквозной путь ─────────────────────────

test("сквозной путь: бочка → заказ → закрытие механиком по QR → все числа сводки сходятся", async () => {
  resetSentMessages();
  const productId = await newProduct("Сквозной", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000, costPerLiterKzt: 1_200 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    amountKzt: 18_000,
    paymentMethod: "cash",
    initialMileageKm: 64_000,
  });
  const [item] = order.items;
  assert.equal(Number(item.referenceVolumeMl), 4_000, "справочник не ответил — эталоном коридора стала цифра менеджера");

  // Механик у подъёмника сканирует свой QR.
  const opened = await openByQr(order.token);
  assert.equal(opened.status, 200, `QR не открыл задание: ${JSON.stringify(opened.body)}`);
  assert.equal((opened.body.job as JsonBody).status, "in_progress");

  // Залил 4 100 мл — в коридоре 3 600–4 400, причина не нужна.
  const closed = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: item.id, actualVolumeMl: 4_100 }] });
  assert.equal(closed.status, 200, `работа не закрылась: ${JSON.stringify(closed.body)}`);
  assert.equal(closed.body.status, "completed");

  // Склад: списано ровно столько, сколько залито.
  const physical = await containerRow(barrel.id);
  assert.equal(Number(physical?.remainingMl), 20_000 - 4_100, "из бочки ушёл фактический объём");
  const movements = await movementsFor(order.jobId);
  assert.equal(movements.length, 1, "одна бочка — одно движение");
  assert.equal(movements[0].type, "service", "обычная замена — продажа масла, а не потеря");
  assert.equal(Number(movements[0].deltaMl), -4_100);
  assert.equal(Number(movements[0].balanceMl), 15_900, "остаток после списания записан вместе с движением");
  const balance = await pouredVsWrittenOff(order.jobId);
  assert.equal(balance.poured, balance.writtenOff, "сколько залито в машину — столько и списано со склада");

  // Сводка владельца: работа, деньги, литры, начисление.
  const after = await ownerSummary();
  assert.equal(metric(after, "completedJobs") - metric(before, "completedJobs"), 1, "закрытая работа попала в счётчик");
  assert.equal(metric(after, "jobRevenueTiyn") - metric(before, "jobRevenueTiyn"), 1_800_000,
    "выручка равна принятой оплате: 18 000 ₸ = 1 800 000 тиын");
  assert.equal(metric(after, "pendingRevenueTiyn") - metric(before, "pendingRevenueTiyn"), 0,
    "деньги перешли из «принято авансом» в выручку, а не задвоились");
  assert.equal(metric(after, "jobUsedMl") - metric(before, "jobUsedMl"), 4_100, "списанные литры — фактические");
  assert.equal(metric(after, "usedMl") - metric(before, "usedMl"), 4_100);
  assert.equal(cashIn(after, "cash") - cashIn(before, "cash"), 1_800_000, "касса за смену видит наличные этого заказа");

  const inSummary = containerIn(after, barrel.id);
  assert.equal(inSummary.remainingMl, 15_900);
  assert.equal(inSummary.reservedMl, 0, "резерв снят: работа закрыта");
  assert.equal(inSummary.availableMl, 15_900, "доступный остаток снова равен физическому");

  // Маржа по маслу: закупка 1 200 ₸/л. Масло здесь заведено запросом в базу,
  // как приходят позиции из прайсов поставщика, — своей цены продажи у него
  // нет, и клиенту оно считается по общей наценке сервиса: 1 200 ₸ плюс 30 %
  // это 1 560 ₸ за литр. Колонка price_per_liter_tiyn (3 500 ₸) — цена
  // поставщика, и в выручку она больше не идёт.
  assert.equal(margin(after, "soldMl") - margin(before, "soldMl"), 4_100);
  assert.equal(margin(after, "costTiyn") - margin(before, "costTiyn"), 492_000, "4,1 л по 1 200 ₸ = 4 920 ₸");
  assert.equal(margin(after, "retailTiyn") - margin(before, "retailTiyn"), 639_600, "4,1 л по 1 560 ₸ = 6 396 ₸");

  // Начисление механику — тому, кто работал, и в долг, пока не выплачено.
  const earning = await earningFor(order.jobId);
  assert.equal(Number(earning?.employeeId), mechanicId);
  assert.equal(Number(earning?.amountTiyn), 300_000, "ставка по умолчанию за одну позицию — 3 000 ₸");
  assert.equal(earning?.status, "accrued", "начислено, но ещё не выплачено");
  assert.equal(dueFor(after, mechanicId) - dueFor(before, mechanicId), 300_000, "в ведомости владельца долг механику вырос ровно на ставку");
});

// ───────────────────────── отмена возвращает резерв ─────────────────────────

test("отмена заказа возвращает резерв в доступный остаток, а не съедает масло", async () => {
  // Клиент оплатил и уехал не дождавшись. Без отмены бочка «пустеет» на бумаге
  // при полном физическом остатке, и приёмка начинает отвечать «нет доступной
  // бочки» на складе, забитом маслом.
  const productId = await newProduct("Отмена", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    amountKzt: 18_000,
  });
  assert.equal(containerIn(await ownerSummary(), barrel.id).availableMl, 16_000, "перед отменой масло обещано машине");

  const cancelled = await call(jobCancelRoute.POST, request("/api/manager/job-cancel", {
    cookie: managerCookie,
    body: { jobId: order.jobId, reason: "клиент уехал, не дождавшись подъёмника", refund: true },
  }));
  assert.equal(cancelled.status, 200, `отмена не прошла: ${JSON.stringify(cancelled.body)}`);
  assert.equal(Number(cancelled.body.releasedMl), 4_000, "менеджеру сказано, сколько масла вернулось в оборот");
  assert.equal(Number(cancelled.body.refundedTiyn), 1_800_000);

  const physical = await containerRow(barrel.id);
  assert.equal(Number(physical?.remainingMl), 20_000, "масло всё это время лежало в бочке и никуда не делось");
  assert.deepEqual(await movementsFor(order.jobId), [], "по отменённой работе движений по складу быть не может");
  assert.equal(await jobStatus(order.jobId), "cancelled");
  assert.equal(await earningFor(order.jobId), undefined, "за несделанную работу механику не начисляют");

  const after = await ownerSummary();
  const inSummary = containerIn(after, barrel.id);
  assert.equal(inSummary.reservedMl, 0, "резерв снят");
  assert.equal(inSummary.availableMl, 20_000, "бочка снова доступна целиком — её можно назначить следующей машине");
  assert.equal(metric(after, "pendingRevenueTiyn") - metric(before, "pendingRevenueTiyn"), 0,
    "возвращённые деньги ушли и из «принято авансом»");
  assert.equal(metric(after, "jobRevenueTiyn") - metric(before, "jobRevenueTiyn"), 0, "в выручку они не попали");
  // Платёж не сторнируется: деньги в кассу приходили, и приход по наличным
  // это помнит. Выдача — отдельная строка возвратов, и касса чистыми сходится.
  assert.equal(cashIn(after, "cash") - cashIn(before, "cash"), 1_800_000, "приход по наличным остался как был");
  assert.equal(refundsTotal(after) - refundsTotal(before), 1_800_000, "возврат виден отдельной строкой кассы");
  assert.equal(refundsBy(after, "cash") - refundsBy(before, "cash"), 1_800_000, "вернули тем же способом — наличными");
  // Платёж отменённого заказа в выручку не входил — и возврат по нему выручку не уменьшает
  // (иначе «чистыми» уходило в минус на пустой день). Он виден в возвратах кассы выше.
  assert.equal(metric(after, "netRevenueTiyn") - metric(before, "netRevenueTiyn"), 0, "чистая выручка не трогается возвратом по отменённому заказу");

  // QR отозван вместе с заказом: механик не откроет отменённую работу.
  const reopened = await openByQr(order.token);
  assert.equal(reopened.status, 409, `отозванный QR: ${JSON.stringify(reopened.body)}`);
  assert.equal(await jobStatus(order.jobId), "cancelled");
});

test("отмена позиции: жидкость коробки вернулась в бочку, работа закрыта по факту, начислено за одну позицию", async () => {
  // Заказ «двигатель и коробка», а по факту коробку не тронули: агрегат
  // оказался не тот. Если резерв не отпустить, ATF будет висеть обещанным
  // навсегда; если начислить за две позиции — механику заплатят за работу,
  // которой не было.
  const engineProductId = await newProduct("Мотор-пара", "5W-30", 350_000);
  const atfProductId = await newProduct("АТФ-пара", "ATF", 420_000);
  const engineBarrel = await receiveBarrel({ productId: engineProductId, nominalMl: 20_000 });
  const atfBarrel = await receiveBarrel({ productId: atfProductId, nominalMl: 20_000 });

  const order = await placeOrder({
    scope: "both",
    items: [
      { system: "engine", productId: engineProductId, expectedVolumeMl: 4_000 },
      { system: "transmission", productId: atfProductId, expectedVolumeMl: 3_000 },
    ],
    amountKzt: 40_000,
  });
  const engineItem = order.items.find((row) => row.system === "engine")!;
  const atfItem = order.items.find((row) => row.system === "transmission")!;

  assert.equal((await openByQr(order.token)).status, 200);
  const partial = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: engineItem.id, actualVolumeMl: 4_000 }] });
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.equal(partial.body.status, "partial", "работа остаётся открытой, пока коробка не закрыта");

  const cancelled = await call(jobItemCancelRoute.POST, request("/api/manager/job-item-cancel", {
    cookie: managerCookie,
    body: { itemId: atfItem.id, reason: "коробка оказалась другой модели, жидкость не подошла" },
  }));
  assert.equal(cancelled.status, 200, `позиция не отменена: ${JSON.stringify(cancelled.body)}`);
  assert.equal(Number(cancelled.body.releasedMl), 3_000);
  assert.equal(cancelled.body.jobClosed, true, "оставшихся позиций нет — работа закрывается по факту сделанного");

  const atfPhysical = await containerRow(atfBarrel.id);
  assert.equal(Number(atfPhysical?.remainingMl), 20_000, "бочка ATF нетронута");
  const enginePhysical = await containerRow(engineBarrel.id);
  assert.equal(Number(enginePhysical?.remainingMl), 16_000, "моторное масло списано один раз");

  const summary = await ownerSummary();
  assert.equal(containerIn(summary, atfBarrel.id).reservedMl, 0, "ATF больше никому не обещан");
  assert.equal(containerIn(summary, atfBarrel.id).availableMl, 20_000);
  assert.equal(containerIn(summary, engineBarrel.id).reservedMl, 0);

  assert.equal(await jobStatus(order.jobId), "completed");
  const balance = await pouredVsWrittenOff(order.jobId);
  assert.equal(balance.poured, 4_000);
  assert.equal(balance.writtenOff, 4_000, "списано ровно то, что залито; отменённая позиция ничего не списала");
  assert.equal(Number((await earningFor(order.jobId))?.amountTiyn), 300_000,
    "ставка за одну реально сделанную позицию, а не за две заказанные");
});

// ───────────────────────── нельзя залить больше, чем есть ─────────────────────────

test("залили больше, чем осталось в бочке: работа закрывается, бочка обнулена, а не в минусе, недостача — в журнале", async () => {
  // Дно бочки 4,2 л, машина взяла 4,4 л. Раньше это был отказ 409, и работа
  // висела открытой с маслом уже в машине. Владелец снял ограничения:
  // списывается ровно то, что было в бочке (в минус она не уходит — иначе
  // следующая машина приедет к «полной» пустой бочке), а 200 мл недостачи
  // записываются в журнал работы и в строку списания.
  const productId = await newProduct("Донышко", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 4_200 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    amountKzt: 18_000,
  });
  assert.equal(Number(order.items[0].containerId), barrel.id);
  assert.equal((await openByQr(order.token)).status, 200);

  // 4 400 мл — верхняя граница коридора (4 000 ± 400): предупреждение даёт
  // именно склад, а не проверка норматива.
  const closed = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: order.items[0].id, actualVolumeMl: 4_400 }] });
  assert.equal(closed.status, 200, `перелив: ${JSON.stringify(closed.body)}`);
  assert.equal(closed.body.status, "completed");
  const warnings = closed.body.warnings as string[];
  assert.ok(warnings.some((warning) => /4,2 л/.test(warning) && /недостача 0,2 л/.test(warning)), `механику сказано словами, чего не хватило: ${JSON.stringify(warnings)}`);
  assert.ok(!warnings.some((warning) => /вне коридора/.test(warning)), "4,4 л — в коридоре, про норматив не предупреждаем");

  const physical = await containerRow(barrel.id);
  assert.equal(Number(physical?.remainingMl), 0, "списано всё, что было, и в минус не ушло");
  const movements = await movementsFor(order.jobId);
  assert.equal(movements.length, 1);
  assert.equal(Number(movements[0].deltaMl), -4_200, "в журнале бочки — ровно её остаток");
  assert.equal(Number(movements[0].balanceMl), 0);
  const balance = await pouredVsWrittenOff(order.jobId);
  assert.equal(balance.poured, 4_400, "клиенту записано фактически залитое");
  assert.equal(balance.writtenOff, 4_200, "разница с книгой видна как недостача, а не спрятана");
  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'manager_job_completed' AND entity_id = ?")
    .get<{ details: string }>(String(order.jobId));
  const shortfalls = JSON.parse(String(audit?.details ?? "{}")).stockShortfalls as Array<Record<string, unknown>>;
  assert.equal(shortfalls?.[0]?.shortfallMl, 200, "недостача записана в журнал работы");

  const after = await ownerSummary();
  assert.equal(metric(after, "completedJobs") - metric(before, "completedJobs"), 1);
  assert.equal(metric(after, "jobRevenueTiyn") - metric(before, "jobRevenueTiyn"), 1_800_000, "закрытая работа — выручка");
  assert.equal(margin(after, "soldMl") - margin(before, "soldMl"), 4_200, "в маржу попало списанное из бочки");
  assert.equal(containerIn(after, barrel.id).reservedMl, 0, "резерв снят вместе с закрытием");
});

// ───────────────────────── только фильтры ─────────────────────────

test("работа «только фильтры»: масло не списано, но механику начислено по своей, пониженной ставке", async () => {
  // Машину не поднимают на слив и бочку не открывают. Начислишь полную ставку —
  // переплатишь за каждую такую работу; спишешь масло — потеряешь литры,
  // которых никто не видел.
  resetSentMessages();
  const before = await ownerSummary();
  const order = await placeOrder({ scope: "filters", items: [], amountKzt: 6_000, paymentMethod: "kaspi" });
  assert.equal(order.items.length, 0, "у работы «только фильтры» позиций масла нет вовсе");

  assert.equal((await openByQr(order.token)).status, 200);
  const closed = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [] });
  assert.equal(closed.status, 200, `фильтры не закрылись: ${JSON.stringify(closed.body)}`);
  assert.equal(closed.body.status, "completed");
  assert.equal(closed.body.nextServiceKm, null, "масло не меняли — срока следующей замены нет");

  assert.deepEqual(await movementsFor(order.jobId), [], "ни одного движения по складу");
  assert.equal(Number((await earningFor(order.jobId))?.amountTiyn), 150_000,
    "ставка за фильтры — 1 500 ₸, вдвое ниже ставки за замену масла");

  const after = await ownerSummary();
  assert.equal(metric(after, "completedJobs") - metric(before, "completedJobs"), 1);
  assert.equal(metric(after, "jobRevenueTiyn") - metric(before, "jobRevenueTiyn"), 600_000, "6 000 ₸ в выручке");
  assert.equal(metric(after, "usedMl") - metric(before, "usedMl"), 0, "списанных литров не прибавилось");
  assert.equal(margin(after, "soldMl") - margin(before, "soldMl"), 0);
  assert.equal(dueFor(after, mechanicId) - dueFor(before, mechanicId), 150_000, "в ведомости — те же 1 500 ₸");
  assert.equal(cashIn(after, "kaspi") - cashIn(before, "kaspi"), 600_000, "Kaspi и наличные в кассе разведены");
});

// ───────────────────────── коридор объёма ─────────────────────────

test("объём вне коридора: не отказ ни механику, ни владельцу — списывается фактический объём, отклонение и причина в журнале", async () => {
  // Пять литров вместо четырёх — это либо промах разрядом, либо долив после
  // промывки. Раньше механику здесь отказывали, а владельцу — без причины.
  // Теперь литраж выбирает сервис: отклонение уходит предупреждением, а
  // причина, если её написали, — в журнал, иначе недостача в бочке
  // превращается в «наверное, кто-то унёс».
  // Механик вне коридора — работа закрывается с предупреждением. Своё масло
  // и своя бочка, чтобы не путать сводку владельца ниже.
  const mechanicProductId = await newProduct("Коридор механика", "5W-30", 350_000);
  const mechanicBarrel = await receiveBarrel({ productId: mechanicProductId, nominalMl: 20_000, costPerLiterKzt: 1_200 });
  const mechanicOrder = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId: mechanicProductId, expectedVolumeMl: 4_000 }],
    amountKzt: 18_000,
  });
  assert.equal((await openByQr(mechanicOrder.token)).status, 200);
  const byMechanic = await closeJob({ token: mechanicOrder.token, jobId: mechanicOrder.jobId, mileageKm: 65_000, items: [{ itemId: mechanicOrder.items[0].id, actualVolumeMl: 5_000 }] });
  assert.equal(byMechanic.status, 200, `механик вне коридора: ${JSON.stringify(byMechanic.body)}`);
  assert.ok((byMechanic.body.warnings as string[]).some((warning) => /вне коридора 3600–4400 мл/.test(warning) && /указал механик/.test(warning)),
    JSON.stringify(byMechanic.body.warnings));
  assert.equal(Number((await containerRow(mechanicBarrel.id))?.remainingMl), 15_000, "списан факт — 5 л");

  const productId = await newProduct("Коридор", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000, costPerLiterKzt: 1_200 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    amountKzt: 18_000,
  });
  const [item] = order.items;
  assert.equal((await openByQr(order.token)).status, 200);

  // Коридор вокруг эталона 4 000 мл: допуск 10 %, но не меньше 300 мл → 3 600–4 400.
  const withReason = await closeJob(
    {
      token: order.token,
      jobId: order.jobId,
      mileageKm: 65_000,
      items: [{ itemId: item.id, actualVolumeMl: 5_000 }],
      volumeOverrideReason: "долив после промывки двигателя",
    },
    ownerCookie,
  );
  assert.equal(withReason.status, 200, `владелец с причиной: ${JSON.stringify(withReason.body)}`);

  // Списан фактический объём, а не норматив: иначе литр уходит в неучтённую недостачу.
  assert.equal(Number((await containerRow(barrel.id))?.remainingMl), 15_000);
  const balance = await pouredVsWrittenOff(order.jobId);
  assert.equal(balance.poured, 5_000);
  assert.equal(balance.writtenOff, 5_000, "залито = списано даже при отклонении от норматива");

  const after = await ownerSummary();
  assert.equal(metric(after, "jobUsedMl") - metric(before, "jobUsedMl"), 5_000, "в сводке — фактические литры, а не заказанные");
  assert.equal(margin(after, "costTiyn") - margin(before, "costTiyn"), 600_000, "5 л по 1 200 ₸ = 6 000 ₸ себестоимости");

  // Причина отклонения обязана остаться в журнале — иначе спор через месяц не разрешить.
  const audit = await db.prepare("SELECT details FROM audit_events WHERE action = 'manager_job_completed' AND entity_id = ?")
    .get<{ details: string }>(String(order.jobId));
  const checks = JSON.parse(String(audit?.details ?? "{}")).volumeChecks as Array<Record<string, unknown>>;
  assert.equal(checks?.[0]?.override, true);
  assert.equal(checks?.[0]?.overrideReason, "долив после промывки двигателя");
});

// ───────────────────────── тиыны и копейки ─────────────────────────

test("деньги в тиынах: нечётная сумма и нечётный объём доходят до сводки без потери копеек", async () => {
  // Вся касса хранится в тиынах и делится на сто только при показе. Один
  // отброшенный остаток на каждой работе — это несколько тысяч тенге в месяц,
  // которые не сойдутся ни с кассой, ни с ведомостью.
  const productId = await newProduct("Копейка", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000, costPerLiterKzt: 1_233 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    amountKzt: 17_999,
    paymentMethod: "card",
  });

  const payment = await db.prepare("SELECT amount_tiyn AS amountTiyn FROM manager_payments WHERE id = ?")
    .get<{ amountTiyn: number }>(order.paymentId);
  assert.equal(Number(payment?.amountTiyn), 1_799_900, "17 999 ₸ уходит в базу как 1 799 900 тиын — без округления до сотни тенге");

  assert.equal((await openByQr(order.token)).status, 200);
  // 4 106 мл — нечётный объём в коридоре 3 600–4 400.
  const closed = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: order.items[0].id, actualVolumeMl: 4_106 }] });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));

  const after = await ownerSummary();
  const revenueDeltaTiyn = metric(after, "jobRevenueTiyn") - metric(before, "jobRevenueTiyn");
  assert.equal(revenueDeltaTiyn, 1_799_900, "выручка равна принятой оплате тиын в тиын");
  assert.equal(cashIn(after, "card") - cashIn(before, "card"), 1_799_900, "касса по картам — та же цифра");
  assert.equal(metric(after, "revenueTiyn") - metric(before, "revenueTiyn"), 1_799_900,
    "итоговая выручка складывается из тех же тиынов, а не из округлённых тенге");

  // Обратный перевод в тенге на экране владельца не должен терять разряд.
  assert.equal(formatMoney(1_799_900).replace(/\D/gu, ""), "17999", "1 799 900 тиын показываются как 17 999 ₸");

  // Литры в деньги: 4 106 мл по 1 233 ₸/л = 5 062,698 ₸ = 506 269,8 тиына.
  // Дробный тиын округляется к ближайшему, а не отбрасывается: отбрасывание
  // дало бы 506 269 и копило бы недостачу по маржe с каждой работой.
  assert.equal(margin(after, "costTiyn") - margin(before, "costTiyn"), 506_270,
    "себестоимость залитого округлена к ближайшему тиыну");
  assert.equal(margin(after, "soldMl") - margin(before, "soldMl"), 4_106, "миллилитры не округляются вовсе");
  // Закупка 1 233 ₸ плюс общая наценка 30 % — это 1 602,9 ₸, в кассе 1 603 ₸
  // за литр: цена округляется до тенге, а не до копеек.
  assert.equal(margin(after, "retailTiyn") - margin(before, "retailTiyn"), 658_192, "4,106 л по 1 603 ₸ = 6 581,92 ₸");
  assert.equal(Number((await containerRow(barrel.id))?.remainingMl), 20_000 - 4_106, "в бочке — ровно остаток, до миллилитра");
});

// ───────────────────────── склад под открытой работой ─────────────────────────

test("владелец не спишет и не отправит в карантин масло, обещанное открытой работе", async () => {
  // Списание «на пролив» и карантин трогают ту же бочку, к которой уже едет
  // машина. Разреши — и механик приедет к пустой бочке с оплаченным заказом
  // на руках.
  const productId = await newProduct("Резерв-защита", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000 });
  const order = await placeOrder({
    scope: "engine",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    amountKzt: 18_000,
  });

  const tooMuch = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: ownerCookie,
    body: { containerId: barrel.id, action: "loss", volumeMl: 17_000, reason: "пролили при перекачке" },
  }));
  assert.equal(tooMuch.status, 409, `списание поверх резерва: ${JSON.stringify(tooMuch.body)}`);
  assert.match(String(tooMuch.body.error), /зарезервировано/i, "владельцу сказано, почему нельзя");
  assert.equal(Number((await containerRow(barrel.id))?.remainingMl), 20_000, "остаток не изменён");

  const quarantine = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: ownerCookie,
    body: { containerId: barrel.id, action: "status", status: "quarantine", reason: "подозрение на подделку партии" },
  }));
  assert.equal(quarantine.status, 409, `карантин под открытой работой: ${JSON.stringify(quarantine.body)}`);
  assert.match(String(quarantine.body.error), /открытым работам|закройте|отмените/i);
  assert.equal((await containerRow(barrel.id))?.status, "open", "бочка осталась рабочей");

  // Списать то, что свободно, владелец по-прежнему может.
  const allowed = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: ownerCookie,
    body: { containerId: barrel.id, action: "loss", volumeMl: 16_000, reason: "бочка потекла по шву" },
  }));
  assert.equal(allowed.status, 200, `списание в пределах свободного: ${JSON.stringify(allowed.body)}`);
  assert.equal(Number(allowed.body.balanceMl), 4_000);

  const loss = await db.prepare(`SELECT type, delta_ml AS deltaMl, note FROM stock_movements
    WHERE container_id = ? ORDER BY id DESC LIMIT 1`).get<{ type: string; deltaMl: number; note: string }>(barrel.id);
  assert.equal(loss?.type, "loss");
  assert.equal(Number(loss?.deltaMl), -16_000);
  assert.equal(loss?.note, "бочка потекла по шву", "причина недостачи хранится вместе с движением");

  const summary = await ownerSummary();
  const inSummary = containerIn(summary, barrel.id);
  assert.equal(inSummary.remainingMl, 4_000);
  assert.equal(inSummary.reservedMl, 4_000);
  assert.equal(inSummary.availableMl, 0, "всё, что осталось, обещано этой машине — новых заказов на бочку не примут");

  // Работа при этом закрывается: обещанные литры на месте.
  assert.equal((await openByQr(order.token)).status, 200);
  const closed = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: order.items[0].id, actualVolumeMl: 4_000 }] });
  assert.equal(closed.status, 200, `после списания свободного остатка работа должна закрыться: ${JSON.stringify(closed.body)}`);
  assert.equal(Number((await containerRow(barrel.id))?.remainingMl), 0);
});

test("инвентаризация: недостача попадает в журнал, но продажей и маржой не считается", async () => {
  // Пересчитали — в бочке меньше книжного остатка. Это недостача, а не
  // выручка: попади она в маржу, владелец увидел бы прибыль там, где потерял
  // полтора литра.
  const productId = await newProduct("Пересчёт", "5W-30", 350_000);
  const barrel = await receiveBarrel({ productId, nominalMl: 20_000, costPerLiterKzt: 1_200 });
  const before = await ownerSummary();

  const counted = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: ownerCookie,
    body: { containerId: barrel.id, action: "adjustment", volumeMl: 18_500, reason: "пересчёт на конец месяца" },
  }));
  assert.equal(counted.status, 200, `инвентаризация: ${JSON.stringify(counted.body)}`);
  assert.equal(Number(counted.body.deltaMl), -1_500, "владельцу показано расхождение, а не просто новый остаток");
  assert.equal(Number(counted.body.balanceMl), 18_500);

  const movement = await db.prepare(`SELECT type, delta_ml AS deltaMl, balance_after_ml AS balanceMl, note
    FROM stock_movements WHERE container_id = ? ORDER BY id DESC LIMIT 1`)
    .get<{ type: string; deltaMl: number; balanceMl: number; note: string }>(barrel.id);
  assert.equal(movement?.type, "adjustment");
  assert.equal(Number(movement?.deltaMl), -1_500);
  assert.equal(Number(movement?.balanceMl), 18_500, "остаток и журнал сходятся по определению");

  const after = await ownerSummary();
  assert.equal(containerIn(after, barrel.id).remainingMl, 18_500);
  assert.equal(margin(after, "soldMl") - margin(before, "soldMl"), 0, "пролитое масло не продано");
  assert.equal(margin(after, "retailTiyn") - margin(before, "retailTiyn"), 0, "и денег за него не пришло");
  assert.equal(metric(after, "usedMl") - metric(before, "usedMl"), 0, "в «списано по работам» недостача тоже не попадает");

  // Повторный пересчёт с тем же числом — «всё сошлось», а не ошибка и не второе движение.
  const again = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: ownerCookie,
    body: { containerId: barrel.id, action: "adjustment", volumeMl: 18_500, reason: "контрольный пересчёт вдвоём" },
  }));
  assert.equal(again.status, 200, `сошедшийся пересчёт: ${JSON.stringify(again.body)}`);
  assert.equal(Number(again.body.deltaMl), 0);
  assert.equal(again.body.matched, true);
  const total = await db.prepare("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ? AND type = 'adjustment'")
    .get<{ total: number }>(barrel.id);
  assert.equal(Number(total?.total), 1, "нулевое расхождение не плодит пустых движений");
});

// ───────────────────────── частичное закрытие ─────────────────────────

test("частичное закрытие: масло по двигателю уже ушло из бочки и попало в маржу, коробка остаётся обещанной", async () => {
  // Сделали двигатель, на коробку не хватило жидкости. Бочку мотора трогать
  // больше нельзя — из неё уже налито; бочку коробки трогать тоже нельзя — она
  // всё ещё обещана этой машине.
  const engineProductId = await newProduct("Мотор-частично", "5W-30", 350_000);
  const atfProductId = await newProduct("АТФ-частично", "ATF", 420_000);
  const engineBarrel = await receiveBarrel({ productId: engineProductId, nominalMl: 20_000, costPerLiterKzt: 1_200 });
  const atfBarrel = await receiveBarrel({ productId: atfProductId, nominalMl: 20_000, costPerLiterKzt: 1_500 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "both",
    items: [
      { system: "engine", productId: engineProductId, expectedVolumeMl: 4_000 },
      { system: "transmission", productId: atfProductId, expectedVolumeMl: 3_000 },
    ],
    amountKzt: 40_000,
  });
  const engineItem = order.items.find((row) => row.system === "engine")!;

  assert.equal((await openByQr(order.token)).status, 200);
  const partial = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: engineItem.id, actualVolumeMl: 4_000 }] });
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.equal(partial.body.status, "partial");

  assert.equal(Number((await containerRow(engineBarrel.id))?.remainingMl), 16_000, "моторное масло физически ушло");
  assert.equal(Number((await containerRow(atfBarrel.id))?.remainingMl), 20_000, "жидкость коробки на месте");

  const after = await ownerSummary();
  assert.equal(containerIn(after, engineBarrel.id).reservedMl, 0, "закрытая позиция резерв больше не держит");
  assert.equal(containerIn(after, engineBarrel.id).availableMl, 16_000);
  assert.equal(containerIn(after, atfBarrel.id).reservedMl, 3_000, "коробка всё ещё обещана этой машине");
  assert.equal(containerIn(after, atfBarrel.id).availableMl, 17_000);

  // Движение по складу состоялось, значит и маржа его видит.
  assert.equal(margin(after, "soldMl") - margin(before, "soldMl"), 4_000);
  assert.equal(margin(after, "costTiyn") - margin(before, "costTiyn"), 480_000, "4 л по 1 200 ₸");

  assert.equal(await jobStatus(order.jobId), "in_progress");
  assert.equal(Number((await earningFor(order.jobId))?.amountTiyn), 300_000, "ставка за закрытый двигатель начислена сразу — тому, кто закрыл (#21)");
  assert.equal(metric(after, "jobRevenueTiyn") - metric(before, "jobRevenueTiyn"), 0, "деньги за недоделанную работу — не выручка");
});

test("сводка: литры частично закрытой работы уже ушли со склада и должны попадать в «списано»", async () => {
  // Работа, где механик закрыл одну систему из двух, остаётся «в работе», а
  // масло из бочки уже ушло. Раньше сводка считала «списано» по статусу
  // работы и показывала ноль, хотя маржа тут же показывала те же литры
  // проданными: владелец сводил расход по одной цифре, недостачу видел по
  // другой и не мог понять, какая врёт. Обе теперь из журнала движений.
  const engineProductId = await newProduct("Мотор-недосчёт", "5W-30", 350_000);
  const atfProductId = await newProduct("АТФ-недосчёт", "ATF", 420_000);
  await receiveBarrel({ productId: engineProductId, nominalMl: 20_000 });
  await receiveBarrel({ productId: atfProductId, nominalMl: 20_000 });
  const before = await ownerSummary();

  const order = await placeOrder({
    scope: "both",
    items: [
      { system: "engine", productId: engineProductId, expectedVolumeMl: 4_000 },
      { system: "transmission", productId: atfProductId, expectedVolumeMl: 3_000 },
    ],
    amountKzt: 40_000,
  });
  const engineItem = order.items.find((row) => row.system === "engine")!;
  assert.equal((await openByQr(order.token)).status, 200);
  assert.equal((await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: engineItem.id, actualVolumeMl: 4_000 }] })).status, 200);

  const after = await ownerSummary();
  assert.equal(margin(after, "soldMl") - margin(before, "soldMl"), 4_000, "движение по складу состоялось");
  assert.equal(metric(after, "usedMl") - metric(before, "usedMl"), 4_000,
    "«списано» обязано показывать те же четыре литра, что и журнал движений");
});

test("отмена заказа после сделанной позиции: механику начисляется за то, что он уже сделал", async () => {
  // Клиент передумал доделывать вторую систему, когда первая уже сделана:
  // масло ушло, машина обслужена. Раньше отмена просто ставила статус
  // «отменён», и механик за сделанное не получал ничего — при том что отмена
  // ОДНОЙ позиции в такой же ситуации ставку начисляла. Два способа отменить
  // одно и то же расходились в деньгах механика.
  const engineProductId = await newProduct("Мотор-отмена", "5W-30", 350_000);
  const atfProductId = await newProduct("АТФ-отмена", "ATF", 420_000);
  const engineBarrel = await receiveBarrel({ productId: engineProductId, nominalMl: 20_000 });
  await receiveBarrel({ productId: atfProductId, nominalMl: 20_000 });

  const order = await placeOrder({
    scope: "both",
    items: [
      { system: "engine", productId: engineProductId, expectedVolumeMl: 4_000 },
      { system: "transmission", productId: atfProductId, expectedVolumeMl: 3_000 },
    ],
    amountKzt: 40_000,
  });
  const engineItem = order.items.find((row) => row.system === "engine")!;
  assert.equal((await openByQr(order.token)).status, 200);
  assert.equal((await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 65_000, items: [{ itemId: engineItem.id, actualVolumeMl: 4_000 }] })).status, 200);

  const cancelled = await call(jobCancelRoute.POST, request("/api/manager/job-cancel", {
    cookie: managerCookie,
    body: { jobId: order.jobId, reason: "клиент отказался от замены в коробке и уехал", refund: false },
  }));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(Number(cancelled.body.releasedMl), 3_000, "возвращается только незакрытая позиция");
  assert.equal(Number((await containerRow(engineBarrel.id))?.remainingMl), 16_000, "залитое масло обратно в бочку не возвращается");

  assert.equal(Number((await earningFor(order.jobId))?.amountTiyn), 300_000,
    "за реально сделанный двигатель механику начисляют, как и при отмене одной позиции");
});

test("удаление тары: тестовую бочку убирает только владелец, бочку с заливками — никто", async () => {
  const productId = await newProduct("Тест-бочка", "5W-30", 300_000);
  const testBarrel = await receiveBarrel({ productId, nominalMl: 200_000 });

  const byManager = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: managerCookie,
    body: { containerId: testBarrel.id, action: "delete", reason: "заводили для теста" },
  }));
  assert.equal(byManager.status, 409, JSON.stringify(byManager.body));
  assert.match(String(byManager.body.error), /только владелец/);
  assert.ok(await containerRow(testBarrel.id), "менеджер бочку не удалил");

  const deleted = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: ownerCookie,
    body: { containerId: testBarrel.id, action: "delete", reason: "заводили для теста" },
  }));
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.deleted, true);
  assert.equal(await containerRow(testBarrel.id), undefined, "бочка ушла со склада");
  const movements = await db.prepare("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ?").get<{ total: number }>(testBarrel.id);
  assert.equal(Number(movements?.total), 0, "приход по ней тоже удалён");
  const product = await db.prepare("SELECT id FROM products WHERE id = ?").get<{ id: number }>(productId);
  assert.ok(product, "масло в каталоге осталось");

  // Бочка, из которой лили клиенту, не удаляется — за ней работа и деньги.
  const workingBarrel = await receiveBarrel({ productId, nominalMl: 20_000 });
  const order = await placeOrder({ scope: "engine", items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }], amountKzt: 18_000 });
  assert.ok(order.jobId, "заказ создан");
  const refused = await call(containersRoute.POST, request("/api/owner/containers", {
    cookie: ownerCookie,
    body: { containerId: workingBarrel.id, action: "delete", reason: "хочу удалить" },
  }));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /удалить нельзя|открытые работы/);
  assert.ok(await containerRow(workingBarrel.id), "рабочая бочка на месте");
});
