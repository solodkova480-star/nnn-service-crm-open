import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Аудит бизнес-сценариев, «деньги средние»: #13 #14 #16 #38 #39 #40 #42 #56 #57.
 *
 * (1) Отмена после половины работы предлагает вернуть за несделанное и
 *     принимает частичную сумму. (2) Цена работы хранится в строке заказа, и
 *     владелец видит продажи ниже прайса. (3) Цена литра фиксируется при
 *     списании — смена наценки не переписывает маржу прошлых работ. (4) Снять
 *     услугу с закрытой работы нельзя. (5) Двойное «Добавить услугу» даёт одну
 *     доплату. (6) Отмена гарантийной переделки ставки не начисляет.
 *     (7) Возврат по открытому заказу уменьшает аванс в сводке.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/audit-money-middle.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-money-middle-")), "money-middle.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-money-middle-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-middle-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-middle-pin-0123456789";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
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
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { setSetting, SETTING_KEYS } = await import("../../src/lib/settings.server.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const jobCancelRoute = await import("../../src/app/api/manager/job-cancel/route.ts");
const jobServicesRoute = await import("../../src/app/api/manager/job-services/route.ts");
const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
const pricesRoute = await import("../../src/app/api/owner/extra-service-prices/route.ts");

const db = getDb();
const mechanic = await createMechanic({ name: "Ерлан Средний", phone: "+7 705 900 11 22", login: "erlan.middle", password: "mechanic-pass-2026" }, { actorType: "owner", actorId: "owner" }, db);
const cookieFor = (role: "manager" | "owner" | "mechanic", employeeId?: number) =>
  `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role, employeeId))}`;
const managerCookie = cookieFor("manager");
const ownerCookie = cookieFor("owner");
const mechanicCookie = cookieFor("mechanic", mechanic.id);

type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;
function request(url: string, options: { method?: string; body?: unknown; cookie?: string } = {}): Request {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"), headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}
async function call(handler: (request: Request) => Promise<Response>, req: Request) {
  const response = await handler(req);
  return { status: response.status, body: await response.json().catch(() => ({})) as JsonBody };
}

let sequence = 0;
/** Масло с ручной ценой поста 3 500 ₸/л и открытая бочка по закупке 2 000 ₸/л. */
async function newOil(salePerLiterKzt = 3_500) {
  sequence += 1;
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, sale_price_per_liter_tiyn) VALUES (?, '5W-30', 'API SP', 300000, ?)")
    .run(`Middle Oil №${sequence}`, salePerLiterKzt * 100)).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, opened_at) VALUES (?, ?, 200000, 200000, 'open', 200000, 'drum', CURRENT_TIMESTAMP)")
    .run(productId, `MID-DRUM-${sequence}`);
  return productId;
}

async function placeOrder(options: {
  items: Array<{ system: "engine" | "transmission"; productId: number; expectedVolumeMl: number }>;
  amountKzt: number; scope?: "engine" | "transmission" | "both";
  extraServices?: string[]; extraServicePrices?: Record<string, number>; warrantyForJobCode?: string; phone?: string; vin?: string; initialMileageKm?: number;
}) {
  sequence += 1;
  const phone = options.phone ?? `+7 705 8${String(100_000 + sequence).slice(-6)}`;
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    cookie: managerCookie,
    body: {
      name: "Клиент Средний", phone, vin: options.vin ?? `MIDDLEVIN${String(sequence).padStart(8, "0")}`, plate: `${400 + sequence} MID 02`,
      make: "Toyota", model: "Camry", year: 2018, color: "белый", initialMileageKm: options.initialMileageKm ?? 80_000, estimatedDailyKm: 50,
      withoutDocument: true, confirmNewVehicle: true, mechanicId: mechanic.id,
      serviceScope: options.scope ?? (options.items.length === 2 ? "both" : options.items[0]?.system ?? "engine"),
      amountKzt: options.amountKzt, paymentMethod: "cash", items: options.items,
      extraServices: options.extraServices ?? [], extraServicePrices: options.extraServicePrices ?? {},
      warrantyForJobCode: options.warrantyForJobCode ?? "",
    },
  }));
  assert.equal(result.status, 201, `заказ не оформлен: ${JSON.stringify(result.body)}`);
  const jobId = Number(result.body.jobId);
  const items = await db.prepare("SELECT id, system FROM service_job_items WHERE job_id = ? ORDER BY id").all<{ id: number; system: string }>(jobId);
  return { jobId, jobCode: String(result.body.jobCode), token: String(result.body.token), items, phone, vin: options.vin ?? `MIDDLEVIN${String(sequence).padStart(8, "0")}` };
}

async function openByQr(token: string) {
  const result = await call(consumeRoute.POST, request("/api/mechanic/consume", { cookie: mechanicCookie, body: { token } }));
  assert.equal(result.status, 200, `QR не открылся: ${JSON.stringify(result.body)}`);
}
async function closeJob(body: Record<string, unknown>) {
  return call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: mechanicCookie, body }));
}
async function summary() {
  const result = await call(summaryRoute.GET, request("/api/owner/summary", { cookie: ownerCookie }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
const metric = (body: JsonBody, key: string) => Number((body.metrics as Record<string, unknown>)[key]);

test("#13 отмена после половины работы: предложение = за несделанное, частичный возврат одной строкой", async () => {
  const oil = await newOil(3_500);
  // Двигатель 4 л + коробка 4 л по 3 500 = 28 000 ₸.
  const order = await placeOrder({ items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }, { system: "transmission", productId: oil, expectedVolumeMl: 4_000 }], amountKzt: 28_000 });
  await openByQr(order.token);
  const engine = order.items.find((item) => item.system === "engine")!;
  const half = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 80_100, items: [{ itemId: engine.id, actualVolumeMl: 4_000 }] });
  assert.equal(half.status, 200, JSON.stringify(half.body));

  const hint = await call(jobCancelRoute.GET, request(`/api/manager/job-cancel?jobId=${order.jobId}`, { cookie: managerCookie }));
  assert.equal(hint.status, 200, JSON.stringify(hint.body));
  assert.equal(Number(hint.body.doneItems), 1);
  assert.equal(Number(hint.body.availableTiyn), 2_800_000);
  // Сделанное: 4 л × 3 500 = 14 000 ₸ → предлагаем вернуть 14 000.
  assert.equal(Number(hint.body.doneValueTiyn), 1_400_000);
  assert.equal(Number(hint.body.suggestedRefundTiyn), 1_400_000);

  const cancelled = await call(jobCancelRoute.POST, request("/api/manager/job-cancel", {
    cookie: managerCookie, body: { jobId: order.jobId, reason: "Клиент отказался от коробки", refund: true, refundAmountKzt: 14_000 },
  }));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(Number(cancelled.body.refundedTiyn), 1_400_000, "вернули ровно за несделанное");
  const refunds = await db.prepare("SELECT amount_tiyn AS amountTiyn FROM payment_refunds WHERE job_id = ?").all<{ amountTiyn: number }>(order.jobId);
  assert.equal(refunds.length, 1);
  assert.equal(Number(refunds[0].amountTiyn), 1_400_000);
  // Больше принятого вернуть нельзя.
  const order2 = await placeOrder({ items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }], amountKzt: 14_000 });
  const tooMuch = await call(jobCancelRoute.POST, request("/api/manager/job-cancel", {
    cookie: managerCookie, body: { jobId: order2.jobId, reason: "Проверка лимита", refund: true, refundAmountKzt: 20_000 },
  }));
  assert.equal(tooMuch.status, 409, JSON.stringify(tooMuch.body));
  assert.match(String(tooMuch.body.error), /не больше/);
});

test("#14 цена работы хранится в строке заказа; владелец видит продажи ниже прайса", async () => {
  const saved = await call(pricesRoute.POST, request("/api/owner/extra-service-prices", { cookie: ownerCookie, body: { pricesKzt: { "engine-flush": 5_000, coolant: 8_000 } } }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const oil = await newOil(3_500);
  // Промывка по прайсу 5 000, антифриз договорились за 6 000 вместо 8 000.
  const order = await placeOrder({
    items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }], amountKzt: 25_000,
    extraServices: ["engine-flush", "coolant"], extraServicePrices: { coolant: 6_000 },
  });
  const rows = await db.prepare("SELECT service_id AS serviceId, labor_price_tiyn AS laborTiyn, list_price_tiyn AS listTiyn FROM service_job_extras WHERE job_id = ? ORDER BY service_id")
    .all<{ serviceId: string; laborTiyn: number; listTiyn: number }>(order.jobId);
  assert.deepEqual(rows.map((row) => [row.serviceId, Number(row.laborTiyn), Number(row.listTiyn)]), [["coolant", 600_000, 800_000], ["engine-flush", 500_000, 500_000]]);

  const body = await summary();
  const discount = body.laborDiscount as { jobs: number; discountTiyn: number };
  assert.equal(Number(discount.jobs), 1);
  assert.equal(Number(discount.discountTiyn), 200_000, "скидка 2 000 ₸ от прайса видна владельцу");

  // Доплата на посту — тоже со снимком прайса.
  const added = await call(jobServicesRoute.POST, request("/api/manager/job-services", {
    cookie: managerCookie, body: { jobId: order.jobId, serviceIds: ["diagnostics"], amountKzt: 3_000, paymentMethod: "cash", servicePrices: { diagnostics: 3_000 } },
  }));
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const diag = await db.prepare("SELECT labor_price_tiyn AS laborTiyn, list_price_tiyn AS listTiyn FROM service_job_extras WHERE job_id = ? AND service_id = 'diagnostics'")
    .get<{ laborTiyn: number; listTiyn: number }>(order.jobId);
  assert.equal(Number(diag?.laborTiyn), 300_000);
  assert.equal(Number(diag?.listTiyn), 0, "прайс на диагностику не задан — ноль, в скидку не попадает");
});

test("#16/#56 цена литра фиксируется при списании — смена наценки не переписывает маржу прошлых работ", async () => {
  // Масло без ручной цены: цена поста = закупка 2 000 × (1 + 30 %) = 2 600 ₸/л.
  sequence += 1;
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, '5W-40', 'API SN', 300000)")
    .run(`Markup Oil №${sequence}`)).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, opened_at) VALUES (?, ?, 200000, 200000, 'open', 200000, 'drum', CURRENT_TIMESTAMP)")
    .run(productId, `MARKUP-DRUM-${sequence}`);
  await setSetting(SETTING_KEYS.oilMarkupPercent, "30", db);
  const before = await summary();
  const order = await placeOrder({ items: [{ system: "engine", productId, expectedVolumeMl: 5_000 }], amountKzt: 13_000 });
  await openByQr(order.token);
  const done = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 80_200, items: [{ itemId: order.items[0].id, actualVolumeMl: 5_000 }] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const movement = await db.prepare("SELECT sale_price_per_liter_tiyn AS price FROM stock_movements WHERE job_id = ? AND type = 'service'").get<{ price: number }>(order.jobId);
  assert.equal(Number(movement?.price), 260_000, "в строке списания записана цена поста на этот момент");

  const after = await summary();
  const retailDelta = Number((after.oilMargin as { retailTiyn: number }).retailTiyn) - Number((before.oilMargin as { retailTiyn: number }).retailTiyn);
  assert.equal(retailDelta, 1_300_000, "5 л × 2 600 = 13 000 ₸ в марже");

  // Владелец поднял наценку до 60 %: прошлая работа остаётся по 2 600, а не по 3 200.
  await setSetting(SETTING_KEYS.oilMarkupPercent, "60", db);
  const later = await summary();
  const laterDelta = Number((later.oilMargin as { retailTiyn: number }).retailTiyn) - Number((before.oilMargin as { retailTiyn: number }).retailTiyn);
  assert.equal(laterDelta, 1_300_000, "маржа прошлой работы не поплыла за наценкой");
  await setSetting(SETTING_KEYS.oilMarkupPercent, "30", db);
});

test("#39 услугу с закрытой работы не снять — деталь уже на машине", async () => {
  const oil = await newOil(3_500);
  const order = await placeOrder({ items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }], amountKzt: 14_000, extraServices: ["engine-flush"] });
  await openByQr(order.token);
  const done = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 80_300, items: [{ itemId: order.items[0].id, actualVolumeMl: 4_000 }] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const removed = await call(jobServicesRoute.DELETE, request("/api/manager/job-services", { method: "DELETE", cookie: managerCookie, body: { jobId: order.jobId, serviceId: "engine-flush" } }));
  assert.equal(removed.status, 409, JSON.stringify(removed.body));
  assert.match(String(removed.body.error), /закрыта/);
  const still = await db.prepare("SELECT COUNT(*) AS total FROM service_job_extras WHERE job_id = ?").get<{ total: number }>(order.jobId);
  assert.equal(Number(still?.total), 1);
});

test("#40 двойной клик «Добавить услугу» даёт одну доплату и одну строку", async () => {
  const oil = await newOil(3_500);
  const order = await placeOrder({ items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }], amountKzt: 14_000 });
  const body = { jobId: order.jobId, serviceIds: ["coolant"], amountKzt: 8_000, paymentMethod: "cash" };
  const [first, second] = await Promise.all([
    call(jobServicesRoute.POST, request("/api/manager/job-services", { cookie: managerCookie, body })),
    call(jobServicesRoute.POST, request("/api/manager/job-services", { cookie: managerCookie, body })),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409], `${JSON.stringify(first.body)} / ${JSON.stringify(second.body)}`);
  const extras = await db.prepare("SELECT COUNT(*) AS total FROM service_job_extras WHERE job_id = ? AND service_id = 'coolant'").get<{ total: number }>(order.jobId);
  assert.equal(Number(extras?.total), 1);
  const payments = await db.prepare("SELECT COUNT(*) AS total FROM manager_payments WHERE reference LIKE ?").get<{ total: number }>(`Доплата по ${order.jobCode}%`);
  assert.equal(Number(payments?.total), 1, "доплата принята один раз");
});

test("#42 отмена гарантийной переделки тем же механиком ставки не начисляет", async () => {
  const oil = await newOil(3_500);
  const original = await placeOrder({ items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }], amountKzt: 14_000 });
  await openByQr(original.token);
  assert.equal((await closeJob({ token: original.token, jobId: original.jobId, mileageKm: 80_400, items: [{ itemId: original.items[0].id, actualVolumeMl: 4_000 }] })).status, 200);
  // Переделка по гарантии на той же машине: двигатель + коробка, механик закрыл только двигатель.
  const redo = await placeOrder({
    items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }, { system: "transmission", productId: oil, expectedVolumeMl: 4_000 }],
    amountKzt: 0, warrantyForJobCode: original.jobCode, phone: original.phone, vin: original.vin, initialMileageKm: 80_400,
  });
  await openByQr(redo.token);
  const engine = redo.items.find((item) => item.system === "engine")!;
  assert.equal((await closeJob({ token: redo.token, jobId: redo.jobId, mileageKm: 80_450, items: [{ itemId: engine.id, actualVolumeMl: 4_000 }] })).status, 200);
  const cancelled = await call(jobCancelRoute.POST, request("/api/manager/job-cancel", { cookie: managerCookie, body: { jobId: redo.jobId, reason: "Коробку решили не трогать", refund: false } }));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const earning = await db.prepare("SELECT COALESCE(SUM(amount_tiyn), 0) AS total FROM service_job_earnings WHERE job_id = ?").get<{ total: number }>(redo.jobId);
  assert.equal(Number(earning?.total), 0, "за переделку своего брака ставка не идёт — как и при закрытии");
});

test("#57 частичный возврат по открытому заказу уменьшает аванс в сводке", async () => {
  const oil = await newOil(3_500);
  const before = metric(await summary(), "pendingRevenueTiyn");
  const order = await placeOrder({ items: [{ system: "engine", productId: oil, expectedVolumeMl: 4_000 }], amountKzt: 20_000 });
  assert.equal(metric(await summary(), "pendingRevenueTiyn") - before, 2_000_000);
  const refunded = await call(refundRoute.POST, request("/api/manager/payment-refund", { cookie: managerCookie, body: { jobId: order.jobId, amountKzt: 5_000, reason: "Клиент отказался от промывки" } }));
  assert.equal(refunded.status, 200, JSON.stringify(refunded.body));
  assert.equal(metric(await summary(), "pendingRevenueTiyn") - before, 1_500_000, "аванс = принято − возвращено по открытым");
});
