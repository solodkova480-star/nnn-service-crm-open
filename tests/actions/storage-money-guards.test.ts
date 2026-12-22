import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Деньги и склад — защиты по аудиту 30.09.
 *
 * - Повтор той же продажи или возврата (ответ не дошёл, нажали ещё раз) не
 *   пишет вторую запись: сервер помнит ключ попытки и отдаёт прежний ответ.
 * - Такая же продажа тому же покупателю за 10 минут — вопрос, а не молчаливый
 *   дубль (19.09 так ушли две продажи по 27 л).
 * - Долг СТО за масло, залитое в машину клиента, «Возвратом» не закрывается:
 *   литров на руках нет. Для него — «Списать долг» владельцем, без склада.
 * - Сводка владельца на крупной продаже не теряет продажи со склада, а
 *   списанный долг не выдаёт за деньги в кассе.
 *
 * Настоящие обработчики на настоящей SQLite-базе.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-actions-money-guards-")), "guards.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-money-guards-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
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
const storageRoute = await import("../../src/app/api/storage/route.ts");
const orderRoute = await import("../../src/app/api/storage/order/route.ts");
const saleRoute = await import("../../src/app/api/storage/sale/route.ts");
const returnRoute = await import("../../src/app/api/storage/sale/return/route.ts");
const writeOffRoute = await import("../../src/app/api/storage/sale/writeoff/route.ts");
const buyersRoute = await import("../../src/app/api/storage/buyers/route.ts");
const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
const { recordWorkshopOilDebt } = await import("../../src/lib/storage.server.ts");

const db = getDb();
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;

type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

function request(url: string, options: { method?: string; body?: unknown; cookie?: string } = {}): Request {
  const headers: Record<string, string> = { cookie: options.cookie ?? managerCookie };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function call(handler: (request: Request) => Promise<Response>, req: Request) {
  const response = await handler(req);
  const body = await response.json().catch(() => ({})) as JsonBody;
  return { status: response.status, body, replayHeader: response.headers.get("Idempotent-Replay") };
}

async function remainingMl(containerId: number) {
  return Number((await db.prepare("SELECT remaining_ml AS remainingMl FROM containers WHERE id = ?").get<{ remainingMl: number }>(containerId))?.remainingMl);
}

async function count(sql: string, ...params: unknown[]) {
  return Number((await db.prepare(sql).get<{ n: number }>(...params))?.n ?? 0);
}

type Summary = {
  metrics: Record<string, number | boolean>;
  revenueByMethod: Array<{ method: string; amountTiyn: number }>;
  oilSales: { count: number; revenueTiyn: number; unpaidTiyn: number; costTiyn: number; writtenOffTiyn: number; writtenOffCount: number; unavailable: boolean };
  oilMargin: { costTiyn: number; retailTiyn: number; unavailable?: boolean };
  degraded: Array<{ block: string; label: string; reason: string }>;
};

async function summary(): Promise<Summary> {
  const result = await call(summaryRoute.GET, request("/api/owner/summary", { cookie: ownerCookie }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body as unknown as Summary;
}

// Масло и тара: бочка 200 л по закупке 2 465 ₸/л — как продажа № 44 от 29.09.
const productId = Number((await db.prepare(
  "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
  .run("Vega Lube Защита 5W-30", "5W-30", "API SP", 400_000)).lastInsertRowid);
const drumId = Number((await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at)
  VALUES (?, 'GUARD-DRUM', 'drum', 200000, 200000, 'open', 246500, CURRENT_TIMESTAMP)`).run(productId)).lastInsertRowid);

const buyerCreated = await call(buyersRoute.POST, request("/api/storage/buyers", { body: { name: "СТО Защита", phone: "+7 701 000 55 01", markupPercent: "0" } }));
assert.equal(buyerCreated.status, 200, JSON.stringify(buyerCreated.body));
const workshopId = Number((buyerCreated.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Защита")!.id);

test("повтор того же заказа с тем же ключом — прежний ответ, а не вторая продажа", async () => {
  const body = { lines: [{ type: "container", containerId: drumId, volumeMl: 27_000 }], buyerKind: "walk_in", paymentMethod: "cash", requestId: "req-order-000001" };
  const before = await remainingMl(drumId);
  const salesBefore = await count("SELECT COUNT(*) AS n FROM oil_sales WHERE container_id = ?", drumId);

  const first = await call(orderRoute.POST, request("/api/storage/order", { body }));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const again = await call(orderRoute.POST, request("/api/storage/order", { body }));
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.replayed, true);
  assert.equal(again.replayHeader, "true");
  assert.equal((again.body.order as JsonBody).orderCode, (first.body.order as JsonBody).orderCode, "тот же заказ");
  assert.equal(await remainingMl(drumId), before - 27_000, "масло списано один раз");
  assert.equal(await count("SELECT COUNT(*) AS n FROM oil_sales WHERE container_id = ?", drumId), salesBefore + 1, "продажа одна");

  // Тот же ключ, но другой заказ — это ошибка вкладки, а не повтор.
  const changed = await call(orderRoute.POST, request("/api/storage/order", { body: { ...body, lines: [{ type: "container", containerId: drumId, volumeMl: 5_000 }] } }));
  assert.equal(changed.status, 409, JSON.stringify(changed.body));
  assert.match(String(changed.body.error), /другим содержимым/);
  assert.equal(await remainingMl(drumId), before - 27_000);
});

test("два одновременных запроса с одним ключом — одна продажа, оба получают один заказ", async () => {
  const body = { lines: [{ type: "container", containerId: drumId, volumeMl: 3_000 }], buyerKind: "client", paymentMethod: "kaspi", requestId: "req-order-race-01" };
  const before = await remainingMl(drumId);
  const [left, right] = await Promise.all([
    call(orderRoute.POST, request("/api/storage/order", { body })),
    call(orderRoute.POST, request("/api/storage/order", { body })),
  ]);
  assert.equal(left.status, 201, JSON.stringify(left.body));
  assert.equal(right.status, 201, JSON.stringify(right.body));
  assert.equal((left.body.order as JsonBody).orderCode, (right.body.order as JsonBody).orderCode);
  assert.equal(await remainingMl(drumId), before - 3_000, "списано один раз");
});

test("такая же продажа тому же покупателю за 10 минут — вопрос в окне; подтверждение продаёт", async () => {
  const lines = [{ type: "container", containerId: drumId, volumeMl: 27_000 }];
  const first = await call(orderRoute.POST, request("/api/storage/order", { body: { lines, buyerKind: "workshop", workshopId, paid: false, paymentMethod: "cash", requestId: "req-dup-first-01" } }));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const firstCode = String((first.body.order as JsonBody).orderCode);
  const before = await remainingMl(drumId);

  // Страницу обновили и оформили заново — новая попытка, новый ключ.
  const second = await call(orderRoute.POST, request("/api/storage/order", { body: { lines, buyerKind: "workshop", workshopId, paid: false, paymentMethod: "cash", requestId: "req-dup-second-1" } }));
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.confirmRequired, true);
  assert.equal((second.body.duplicate as JsonBody).orderCode, firstCode);
  assert.match(String(second.body.error), /Такая же продажа/);
  assert.equal(await remainingMl(drumId), before, "без подтверждения ничего не списано");

  const confirmed = await call(orderRoute.POST, request("/api/storage/order", { body: { lines, buyerKind: "workshop", workshopId, paid: false, paymentMethod: "cash", requestId: "req-dup-second-1", confirmDuplicate: true } }));
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.notEqual((confirmed.body.order as JsonBody).orderCode, firstCode, "это новая продажа");
  assert.equal(await remainingMl(drumId), before - 27_000);

  // Другой покупатель с тем же маслом — не повтор.
  const other = await call(orderRoute.POST, request("/api/storage/order", { body: { lines, buyerKind: "client", paymentMethod: "cash", requestId: "req-dup-other-01" } }));
  assert.equal(other.status, 201, JSON.stringify(other.body));

  // Старая вкладка без ключа не умеет подтвердить — её не спрашиваем.
  const legacy = await call(saleRoute.POST, request("/api/storage/sale", { body: { containerId: drumId, volumeMl: 27_000, buyerKind: "client", paymentMethod: "cash" } }));
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
});

test("одиночная продажа тоже помнит ключ попытки", async () => {
  const body = { containerId: drumId, volumeMl: 1_000, buyerKind: "walk_in", paymentMethod: "card", requestId: "req-sale-single-1" };
  const before = await remainingMl(drumId);
  const first = await call(saleRoute.POST, request("/api/storage/sale", { body }));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const again = await call(saleRoute.POST, request("/api/storage/sale", { body }));
  assert.equal(again.status, 201);
  assert.equal(again.body.replayed, true);
  assert.equal((again.body.sale as JsonBody).id, (first.body.sale as JsonBody).id);
  assert.equal(await remainingMl(drumId), before - 1_000);
});

test("повтор возврата после обрыва — прежний ответ, а не «уже возвращена»", async () => {
  const sold = await call(saleRoute.POST, request("/api/storage/sale", { body: { containerId: drumId, volumeMl: 2_000, buyerKind: "walk_in", paymentMethod: "cash" } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const saleId = Number((sold.body.sale as JsonBody).id);
  const before = await remainingMl(drumId);
  const body = { saleId, reason: "Покупатель вернул нераспечатанное", requestId: "req-return-00001" };
  const first = await call(returnRoute.POST, request("/api/storage/sale/return", { body }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await call(returnRoute.POST, request("/api/storage/sale/return", { body }));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.replayed, true);
  assert.equal(await remainingMl(drumId), before + 2_000, "в тару вернулось один раз");
});

async function createJob(code: string) {
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run(`Клиент ${code}`, `+7701555${code.slice(-4)}`)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, 50, ?, ?, ?)`)
    .run(customerId, `VINGD${code.slice(-4)}000000000000`.slice(0, 17), `${code.slice(-3)} GD 02`, `client_gd_${code}`, `key_gd_${code}`, `qr_gd_${code}`)).lastInsertRowid);
  const mechanicId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES (?, 'mechanic', 1)").run(`Механик ${code}`)).lastInsertRowid);
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, 1, 2000000, 'cash', 'cash', 'confirmed')`).run(customerId)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km)
    VALUES (?, ?, ?, ?, 1, ?, 'engine', 'completed', 60000)`).run(code, customerId, vehicleId, mechanicId, paymentId)).lastInsertRowid);
  return { jobId, customerId, paymentId };
}

test("долг СТО за масло, залитое в работе: «Возврат» запрещён, «Списать долг» — только владелец, без склада, с причиной", async () => {
  const { jobId } = await createJob("NNN-GD-0001");
  const saleId = Number(await db.transaction((tx) => recordWorkshopOilDebt(tx, {
    containerId: drumId, productId, volumeMl: 4_500, pricePerLiterTiyn: 246_500, workshopId, jobId, jobCode: "NNN-GD-0001", soldBy: "employee:1",
  })));
  assert.ok(saleId > 0);
  const stockBefore = await remainingMl(drumId);
  const debtOf = async () => Number(((await call(storageRoute.GET, request("/api/storage"))).body.buyers as JsonBody[]).find((buyer) => Number(buyer.id) === workshopId)!.unpaidTiyn);
  const debtBefore = await debtOf();
  const summaryBefore = await summary();

  // Журнал дня знает работу — по ней экран прячет «Возврат».
  const day = await call((await import("../../src/app/api/storage/sales/route.ts")).GET, request("/api/storage/sales"));
  const listed = (day.body.sales as JsonBody[]).find((row) => Number(row.id) === saleId)!;
  assert.equal(Number(listed.jobId), jobId);
  assert.equal(listed.jobCode, "NNN-GD-0001");

  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "СТО заведено по ошибке" } }));
  assert.equal(returned.status, 409, JSON.stringify(returned.body));
  assert.match(String(returned.body.error), /залито в машину по работе NNN-GD-0001/);
  assert.equal(await remainingMl(drumId), stockBefore, "в бочку ничего не вернулось");

  const byManager = await call(writeOffRoute.POST, request("/api/storage/sale/writeoff", { body: { saleId, reason: "СТО заведено по ошибке" } }));
  assert.equal(byManager.status, 403, JSON.stringify(byManager.body));

  const tooShort = await call(writeOffRoute.POST, request("/api/storage/sale/writeoff", { cookie: ownerCookie, body: { saleId, reason: "нет" } }));
  assert.equal(tooShort.status, 400);

  const body = { saleId, reason: "СТО заведено по ошибке — клиент наш", requestId: "req-writeoff-001" };
  const written = await call(writeOffRoute.POST, request("/api/storage/sale/writeoff", { cookie: ownerCookie, body }));
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const row = await db.prepare("SELECT paid, payment_method AS paymentMethod, note, returned_at AS returnedAt FROM oil_sales WHERE id = ?")
    .get<{ paid: number; paymentMethod: string; note: string; returnedAt: string | null }>(saleId);
  assert.equal(Number(row?.paid), 1);
  assert.equal(row?.paymentMethod, "writeoff");
  assert.match(String(row?.note), /^Залито в работе NNN-GD-0001 · Долг списан: СТО заведено по ошибке/);
  assert.equal(row?.returnedAt, null, "это не возврат");
  assert.equal(await remainingMl(drumId), stockBefore, "склад не тронут");
  const amountTiyn = Math.round(4.5 * 246_500);
  assert.equal(debtBefore - await debtOf(), amountTiyn, "долг СТО уменьшился");
  const audit = await db.prepare("SELECT actor_type AS actorType, details FROM audit_events WHERE action = 'oil_sale_debt_written_off' AND entity_id = ?")
    .get<{ actorType: string; details: string }>(String(saleId));
  assert.equal(audit?.actorType, "owner");
  assert.match(String(audit?.details), /клиент наш/);

  // Повтор после обрыва — прежний ответ; новая попытка — понятный отказ.
  const replay = await call(writeOffRoute.POST, request("/api/storage/sale/writeoff", { cookie: ownerCookie, body }));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  const twice = await call(writeOffRoute.POST, request("/api/storage/sale/writeoff", { cookie: ownerCookie, body: { saleId, reason: "Ещё раз списать" } }));
  assert.equal(twice.status, 409);
  assert.match(String(twice.body.error), /уже списан/);
  const togglePaid = await call(saleRoute.PATCH, request("/api/storage/sale", { method: "PATCH", body: { saleId, paid: false } }));
  assert.equal(togglePaid.status, 409, "переключатель оплаты списание не отменяет");

  // Сводка: списанное не деньги — ни выручки, ни кассы; себестоимость остаётся.
  const summaryAfter = await summary();
  assert.equal(summaryAfter.oilSales.revenueTiyn - summaryBefore.oilSales.revenueTiyn, 0, "в выручку не попало");
  assert.equal(summaryBefore.oilSales.unpaidTiyn - summaryAfter.oilSales.unpaidTiyn, amountTiyn, "из долга ушло");
  assert.equal(summaryAfter.oilSales.writtenOffTiyn - summaryBefore.oilSales.writtenOffTiyn, amountTiyn);
  assert.equal(summaryAfter.oilSales.costTiyn, summaryBefore.oilSales.costTiyn, "закупка масла осталась в марже");
  assert.ok(!summaryAfter.revenueByMethod.some((row) => row.method === "writeoff"), "в кассе нет строки «writeoff»");
});

test("розница «к работе» (не СТО) по-прежнему возвращается в тару", async () => {
  const { jobId } = await createJob("NNN-GD-0002");
  const sold = await call(saleRoute.POST, request("/api/storage/sale", { body: { containerId: drumId, volumeMl: 1_000, buyerKind: "client", paymentMethod: "cash", jobId } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId: Number((sold.body.sale as JsonBody).id), reason: "Клиент вернул литровку" } }));
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
});

test("сводка владельца: 13 л по 2 465 ₸ (13 000 × 246 500 > int4) и слив 9 л — продажи со склада на месте, предупреждений нет", async () => {
  const before = await summary();
  // Продажа как № 44 от 29.09: 13 л по закупке 2 465 ₸/л.
  const sold = await call(orderRoute.POST, request("/api/storage/order", { body: {
    lines: [{ type: "container", containerId: drumId, volumeMl: 13_000 }], buyerKind: "workshop", workshopId, paid: false, paymentMethod: "cash",
  } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  // Заливка на посту 9 л из той же бочки: −9 000 × 246 500 тоже выше int4.
  await db.prepare(`INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, note, created_at)
    VALUES (?, 'service', -9000, 0, 'Проверка сводки', ?)`).run(drumId, new Date().toISOString());
  const after = await summary();

  assert.deepEqual(after.degraded, [], "все блоки посчитались");
  assert.equal(after.oilSales.unavailable, false);
  assert.equal(after.metrics.revenueIncomplete, false);
  assert.equal(after.oilSales.count - before.oilSales.count, 1);
  assert.equal(after.oilSales.costTiyn - before.oilSales.costTiyn, 3_204_500, "13 000 мл × 246 500 тиын / 1000");
  assert.equal(after.oilSales.unpaidTiyn - before.oilSales.unpaidTiyn, 3_204_500, "опт по закупке — под запись");
});

test("возврат денег по заказу: повтор с тем же ключом не уменьшает кассу второй раз", async () => {
  const { jobId, paymentId } = await createJob("NNN-GD-0003");
  const body = { jobId, amountKzt: 5_000, method: "cash", reason: "Недолили полстакана", requestId: "req-refund-00001" };
  const first = await call(refundRoute.POST, request("/api/manager/payment-refund", { body }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await call(refundRoute.POST, request("/api/manager/payment-refund", { body }));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.id, first.body.id);
  assert.equal(await count("SELECT COUNT(*) AS n FROM payment_refunds WHERE payment_id = ?", paymentId), 1, "возврат один");

  // Без ключа (старая вкладка) — как раньше: это новый возврат.
  const legacy = await call(refundRoute.POST, request("/api/manager/payment-refund", { body: { jobId, amountKzt: 1_000, method: "cash", reason: "Ещё компенсация" } }));
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.equal(await count("SELECT COUNT(*) AS n FROM payment_refunds WHERE payment_id = ?", paymentId), 2);
});

type Margin = { soldMl: number; costTiyn: number; retailTiyn: number };
const marginOf = async () => (await summary()).oilMargin as unknown as Margin;
const marginDelta = (after: Margin, before: Margin) => ({
  soldMl: after.soldMl - before.soldMl, costTiyn: after.costTiyn - before.costTiyn, retailTiyn: after.retailTiyn - before.retailTiyn,
});

test("маржа: масло клиента СТО, залитое в работе, считается один раз — по долгу; списанный долг — закупкой без розницы", async () => {
  const { jobId } = await createJob("NNN-GD-0004");
  const before = await marginOf();
  // Закрытие работы клиента СТО: списание под работу и строка долга — как в complete-job.
  const debtPriceTiyn = 246_500;
  await db.prepare(`INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn, created_at)
    VALUES (?, ?, 'service', -4000, 0, '', ?, ?)`).run(drumId, jobId, debtPriceTiyn, new Date().toISOString());
  const saleId = Number(await db.transaction((tx) => recordWorkshopOilDebt(tx, {
    containerId: drumId, productId, volumeMl: 4_000, pricePerLiterTiyn: debtPriceTiyn, workshopId, jobId, jobCode: "NNN-GD-0004", soldBy: "механик",
  })));
  const poured = marginDelta(await marginOf(), before);
  assert.deepEqual(poured, { soldMl: 4_000, costTiyn: 4 * 246_500, retailTiyn: 4 * debtPriceTiyn },
    "4 л, а не 8; закупка один раз; розница — сумма долга, а не цена поста плюс долг");

  const written = await call(writeOffRoute.POST, request("/api/storage/sale/writeoff", { cookie: ownerCookie, body: { saleId, reason: "СТО не заплатит — договорились" } }));
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const afterWriteOff = marginDelta(await marginOf(), before);
  assert.deepEqual(afterWriteOff, { soldMl: 4_000, costTiyn: 4 * 246_500, retailTiyn: 0 }, "списанный долг — масло ушло бесплатно: закупка есть, розницы нет");

  // Выгрузка для бухгалтера: списание — не «оплачено: да».
  const exportRoute = await import("../../src/app/api/owner/export/route.ts");
  const csvResponse = await exportRoute.GET(request("/api/owner/export?kind=oil-sales", { cookie: ownerCookie }));
  assert.equal(csvResponse.status, 200);
  const csvText = await csvResponse.text();
  assert.match(csvText, /долг списан/);
  assert.doesNotMatch(csvText, /writeoff/, "код способа оплаты наружу не выходит");
});

test("маржа: работа СТО без записанного долга остаётся в марже по списанию, как обычная", async () => {
  const { jobId } = await createJob("NNN-GD-0005");
  const before = await marginOf();
  await db.prepare(`INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn, created_at)
    VALUES (?, ?, 'service', -3000, 0, '', 300000, ?)`).run(drumId, jobId, new Date().toISOString());
  assert.deepEqual(marginDelta(await marginOf(), before), { soldMl: 3_000, costTiyn: 3 * 246_500, retailTiyn: 3 * 300_000 });
});

test("маржа: возвращённая продажа со склада не завышает розницу", async () => {
  const before = await marginOf();
  const sold = await call(saleRoute.POST, request("/api/storage/sale", { body: { containerId: drumId, volumeMl: 2_000, buyerKind: "walk_in", paymentMethod: "cash" } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const saleId = Number((sold.body.sale as JsonBody).id);
  const withSale = marginDelta(await marginOf(), before);
  assert.equal(withSale.soldMl, 2_000);
  assert.ok(withSale.retailTiyn > 0);
  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "Покупатель передумал" } }));
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  assert.deepEqual(marginDelta(await marginOf(), before), { soldMl: 0, costTiyn: 0, retailTiyn: 0 }, "литры, закупка и розница возврата уходят вместе");
});

test("BP-06: «Возврат денег» на сумму, уже возвращённую снятием услуги, не уменьшает кассу второй раз", async () => {
  const { jobId, paymentId, customerId } = await createJob("NNN-GD-0006");
  const { ensurePaymentRefundsSchema } = await import("../../src/lib/payment-refunds.server.ts");
  await ensurePaymentRefundsSchema(db);
  // Так пишет снятие услуги с отдельной доплатой (removeServiceFromJob).
  await db.prepare(`INSERT INTO payment_refunds (payment_id, job_id, customer_id, amount_tiyn, method, reason, actor_type, actor_id, created_at)
    VALUES (?, ?, ?, 800000, 'cash', ?, 'manager', 'manager', ?)`)
    .run(paymentId, jobId, customerId, "Снята услуга «Замена воздушного фильтра» с работы NNN-GD-0006", new Date().toISOString());
  const body = { jobId, amountKzt: 8_000, method: "cash", reason: "Верните клиенту за снятую услугу" };
  const repeated = await call(refundRoute.POST, request("/api/manager/payment-refund", { body }));
  assert.equal(repeated.status, 409, JSON.stringify(repeated.body));
  assert.match(String(repeated.body.error), /уже записан.*при снятии услуги/);
  assert.equal(await count("SELECT COUNT(*) AS n FROM payment_refunds WHERE job_id = ?", jobId), 1, "второго возврата нет");
  // Другая сумма — обычный возврат; владелец может и ту же сумму — решает он.
  const other = await call(refundRoute.POST, request("/api/manager/payment-refund", { body: { ...body, amountKzt: 1_500 } }));
  assert.equal(other.status, 200, JSON.stringify(other.body));
  const byOwner = await call(refundRoute.POST, request("/api/manager/payment-refund", { cookie: ownerCookie, body }));
  assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));
});

test("сводка: поломка блока — «ошибка расчёта» и одна строка в «Ошибках системы», а не строка на каждое обновление", async () => {
  // Блок «клиенты по СТО» читает wholesale_buyers; без таблицы запрос падает,
  // как после недоехавшей миграции. Повтор такого не лечит.
  await db.prepare("ALTER TABLE wholesale_buyers RENAME TO wholesale_buyers_away").run();
  const errorsFor = async () => count("SELECT COUNT(*) AS n FROM system_errors WHERE scope = 'owner/summary.clients'");
  try {
    const first = await summary();
    const block = first.degraded.find((entry) => entry.block === "clients");
    assert.equal(block?.reason, "calculation", "не «база не ответила — нажмите Обновить»");
    // Запись идёт после ответа (вне запроса Next — сразу, но без ожидания).
    for (let attempt = 0; attempt < 50 && await errorsFor() === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await errorsFor(), 1);
    await summary();
    await summary();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await errorsFor(), 1, "кабинет обновляет сводку раз в минуту — журнал не засоряется");
  } finally {
    await db.prepare("ALTER TABLE wholesale_buyers_away RENAME TO wholesale_buyers").run();
  }
});

test("SEC-02: списание долга пишет в журнал адрес и браузер", async () => {
  const { jobId } = await createJob("NNN-GD-0007");
  const saleId = Number(await db.transaction((tx) => recordWorkshopOilDebt(tx, {
    containerId: drumId, productId, volumeMl: 1_000, pricePerLiterTiyn: 246_500, workshopId, jobId, jobCode: "NNN-GD-0007", soldBy: "механик",
  })));
  const req = new Request("https://nnn.local/api/storage/sale/writeoff", {
    method: "POST",
    headers: { cookie: ownerCookie, "content-type": "application/json", "x-real-ip": "10.1.2.3", "user-agent": "Stand-PC Chrome" },
    body: JSON.stringify({ saleId, reason: "СТО закрылось" }),
  });
  const written = await call(writeOffRoute.POST, req);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const logged = await db.prepare("SELECT details FROM audit_events WHERE action = 'oil_sale_debt_written_off' AND entity_id = ?").get<{ details: string }>(String(saleId));
  assert.match(String(logged?.details), /"ip":"10\.1\.2\.3"/);
  assert.match(String(logged?.details), /"userAgent":"Stand-PC Chrome"/);
});
