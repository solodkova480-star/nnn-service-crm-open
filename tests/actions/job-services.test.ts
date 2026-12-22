import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Услуги сверх масла назначает менеджер — при приёмке или позже, когда клиент
 * на посту передумал. Проверяется, что одна и та же запись доезжает до всех:
 * в очередь менеджера, в задание механика и в историю клиента, а доплата
 * ложится отдельным платежом.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-actions-services-")), "services.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-services-actions-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;
delete process.env.MECHANIC_ACCOUNTS_JSON;
delete process.env.MECHANIC_ACCESS_PIN;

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
      return target.endsWith(".json")
        ? { url, shortCircuit: true, importAttributes: { type: "json" } }
        : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const bootstrapRoute = await import("../../src/app/api/manager/bootstrap/route.ts");
const servicesRoute = await import("../../src/app/api/manager/job-services/route.ts");
const partsMatchRoute = await import("../../src/app/api/manager/parts-match/route.ts");
const { listJobServices } = await import("../../src/lib/job-services.server.ts");

const db = getDb();
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;

type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

function request(url: string, options: { method?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { cookie: managerCookie };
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
  return { status: response.status, body };
}

const productId = Number((await db.prepare(
  "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
  .run("Kroon-Oil Услуги 5W-30", "5W-30", "API SP", 350_000)).lastInsertRowid);
await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at)
  VALUES (?, 'BARREL-SVC-1', 20000, 20000, 'open', 250000, CURRENT_TIMESTAMP)`).run(productId);

let jobId = 0;
let jobCode = "";

test("приёмка записывает оплаченные фильтры в задание сразу", async () => {
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: {
      name: "Айдос Сериков", phone: "+7 701 555 77 88", vin: "Z94CB41AAGR775311", plate: "777 SVC 02",
      make: "Hyundai", model: "Accent", year: 2019, color: "серый", initialMileageKm: 64_000, estimatedDailyKm: 60,
      withoutDocument: true, serviceScope: "engine", amountKzt: 25_000, paymentMethod: "cash",
      items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
      // Клиент оплатил у стойки масло и масляный фильтр; воздушный — тоже.
      extraServices: ["oil-filter", "air-filter", "не-услуга"],
    },
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  jobId = Number(result.body.jobId);
  jobCode = String(result.body.jobCode);

  const stored = (await listJobServices(db, [jobId])).get(jobId) ?? [];
  assert.deepEqual(stored.map((service) => service.id), ["oil-filter", "air-filter"], "мусорный код отброшен, оплаченные записаны");
  assert.ok(stored.every((service) => service.addedBy === "manager"), "услуги назначил менеджер");
});

test("очередь менеджера показывает услуги работы", async () => {
  const result = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const job = (result.body.queue as JsonBody[]).find((item) => Number(item.id) === jobId);
  assert.ok(job, "работа в очереди");
  assert.deepEqual((job!.extraServices as JsonBody[]).map((service) => service.id), ["oil-filter", "air-filter"]);
});

test("клиент передумал на посту: услуга добавляется к оплаченному заказу с доплатой", async () => {
  const before = await db.prepare("SELECT COUNT(*) AS total FROM manager_payments").get<{ total: number }>();

  const added = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId, serviceIds: ["cabin-filter", "oil-filter"], amountKzt: 3_500, paymentMethod: "kaspi" },
  }));
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual((added.body.added as JsonBody[]).map((service) => service.id), ["cabin-filter"], "масляный уже был — не дублируется");
  assert.ok(added.body.paymentId, "доплата легла отдельным платежом");

  const after = await db.prepare("SELECT COUNT(*) AS total FROM manager_payments").get<{ total: number }>();
  assert.equal(Number(after?.total) - Number(before?.total), 1);
  const payment = await db.prepare("SELECT amount_tiyn AS amountTiyn, payment_method AS method, reference FROM manager_payments WHERE id = ?")
    .get<{ amountTiyn: number; method: string; reference: string }>(Number(added.body.paymentId));
  assert.equal(Number(payment?.amountTiyn), 350_000);
  assert.equal(payment?.method, "kaspi");
  assert.match(String(payment?.reference), new RegExp(jobCode), "в назначении платежа — код работы");

  const stored = (await listJobServices(db, [jobId])).get(jobId) ?? [];
  assert.deepEqual(stored.map((service) => service.id), ["oil-filter", "air-filter", "cabin-filter"]);
});

test("повтор уже назначенных услуг без доплаты — понятный отказ, а не тихое ничего", async () => {
  const repeat = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId, serviceIds: ["oil-filter"], amountKzt: 0 },
  }));
  assert.equal(repeat.status, 409);
  assert.match(String(repeat.body.error), /уже есть/);
});

test("услуги работы читаются по её номеру — для карточки и задания", async () => {
  const result = await call(servicesRoute.GET, request(`/api/manager/job-services?jobId=${jobId}`));
  assert.equal(result.status, 200);
  const labels = (result.body.services as JsonBody[]).map((service) => service.label);
  assert.deepEqual(labels, ["Замена масляного фильтра", "Замена воздушного фильтра", "Замена салонного фильтра"]);
});

test("отменённой работе услуги не добавляются", async () => {
  await db.prepare("UPDATE service_jobs SET status = 'cancelled' WHERE id = ?").run(jobId);
  const result = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId, serviceIds: ["coolant"], amountKzt: 0 },
  }));
  assert.equal(result.status, 409);
  assert.match(String(result.body.error), /отменена/);
});

test("приёмка из канистры берёт канистру и считает по её цене", async () => {
  // Канистра 4 л того же масла, закупка дороже бочки: 3 000 против 2 500 ₸/л.
  await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind)
    VALUES (?, 'CAN-SVC-1', 4000, 4000, 'sealed', 300000, 'canister')`).run(productId);

  const cheap = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: {
      name: "Болат Канистров", phone: "+7 701 555 99 00", vin: "Z94CB41AAGR887682", plate: "888 CAN 02",
      make: "Hyundai", model: "Accent", year: 2019, color: "белый", initialMileageKm: 40_000, estimatedDailyKm: 50,
      withoutDocument: true, serviceScope: "engine", amountKzt: 10_000, paymentMethod: "cash",
      items: [{ system: "engine", productId, expectedVolumeMl: 4_000, containerKind: "canister" }],
    },
  }));
  // Из канистры литр дороже: 3 000 ₸ плюс 40 % = 4 200 ₸, четыре литра — 16 800 ₸.
  // Десять тысяч ниже — приёмка просит причину скидки.
  assert.equal(cheap.status, 409, JSON.stringify(cheap.body));
  assert.equal(Number(cheap.body.oilCostTiyn), 4 * 420_000, "цена посчитана по канистре, а не по бочке");

  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: {
      name: "Болат Канистров", phone: "+7 701 555 99 00", vin: "Z94CB41AAGR887682", plate: "888 CAN 02",
      make: "Hyundai", model: "Accent", year: 2019, color: "белый", initialMileageKm: 40_000, estimatedDailyKm: 50,
      withoutDocument: true, serviceScope: "engine", amountKzt: 20_000, paymentMethod: "cash",
      items: [{ system: "engine", productId, expectedVolumeMl: 4_000, containerKind: "canister" }],
    },
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const assigned = (result.body.assignedItems as JsonBody[])[0];
  assert.equal(assigned.containerCode, "CAN-SVC-1", "позиция закреплена за канистрой, не за бочкой");
});

// Раньше отсутствие выбранного вида тары было отказом 409. Владелец снял
// ограничения: масло этого же товара в бочке есть — заказ оформляется на неё,
// а менеджер прямо видит, что канистр нет и что сумму стоит проверить.
test("канистры нужного масла нет — приёмка назначает бочку того же масла и говорит об этом прямо", async () => {
  const lonelyProduct = Number((await db.prepare(
    "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
    .run("Только бочка 10W-40", "10W-40", "API SL", 250_000)).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind)
    VALUES (?, 'DRUM-ONLY-1', 20000, 20000, 'open', 200000, 'drum')`).run(lonelyProduct);

  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: {
      name: "Ержан Бочкин", phone: "+7 701 555 11 22", vin: "Z94CB41AAGR999999", plate: "999 DRM 02",
      make: "Hyundai", model: "Accent", year: 2018, color: "чёрный", initialMileageKm: 90_000, estimatedDailyKm: 40,
      withoutDocument: true, serviceScope: "engine", amountKzt: 20_000, paymentMethod: "cash",
      items: [{ system: "engine", productId: lonelyProduct, expectedVolumeMl: 4_000, containerKind: "canister" }],
    },
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal((result.body.assignedItems as JsonBody[])[0].containerCode, "DRUM-ONLY-1", "назначена бочка того же масла");
  assert.ok((result.body.verificationWarnings as string[]).some((warning) => /канистр этого масла на складе нет/i.test(warning) && /DRUM-ONLY-1/.test(warning)),
    JSON.stringify(result.body.verificationWarnings));
});

/**
 * Фильтр — это деталь. Услуга «замена масляного фильтра» закрывается позицией
 * склада запчастей: списывается штукой при оплате, артикул уезжает механику и
 * клиенту, снятие услуги возвращает деталь на полку.
 */
const filterItemId = Number((await db.prepare(`INSERT INTO warehouse_items (sku, name, category, unit, quantity, cost_tiyn, sale_price_tiyn)
  VALUES ('SM-106', 'SCT SM-106 масляный фильтр', 'Фильтры', 'шт', 2, 180000, 350000)`).run()).lastInsertRowid);
await db.prepare(`INSERT INTO warehouse_items (sku, name, category, unit, quantity, cost_tiyn, sale_price_tiyn)
  VALUES ('SB-2138', 'SCT SB-2138 воздушный фильтр', 'Фильтры', 'шт', 5, 150000, 300000)`).run();
await db.prepare(`INSERT INTO warehouse_items (sku, name, category, unit, quantity, cost_tiyn, sale_price_tiyn)
  VALUES ('WD40-200', 'Смазка WD-40 200 мл', 'Химия', 'шт', 9, 90000, 150000)`).run();

async function itemQuantity(id: number) {
  const row = await db.prepare("SELECT quantity FROM warehouse_items WHERE id = ?").get<{ quantity: number }>(id);
  return Number(row?.quantity);
}

test("сверка подбора со складом: артикул каталога находит деталь в любом написании", async () => {
  const result = await call(partsMatchRoute.POST, request("/api/manager/parts-match", {
    body: { partNumbers: ["sm 106 / W 712/75", "SB2138", "T62"] },
  }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const matches = result.body.matches as Record<string, JsonBody[]>;
  assert.equal(matches.SM106?.[0]?.id, filterItemId, "«sm 106» = SM-106 на складе");
  assert.equal(matches.SB2138?.[0]?.sku, "SB-2138");
  assert.equal(matches.W71275, undefined, "чего нет на складе — нет и в сверке");
  assert.equal(matches.T62, undefined, "короткий номер без точного совпадения не матчится на пол-склада");
  const catalog = result.body.catalog as JsonBody[];
  assert.ok(catalog.some((part) => part.sku === "SM-106") && catalog.some((part) => part.sku === "SB-2138"), "фильтры в каталоге");
  assert.ok(!catalog.some((part) => part.sku === "WD40-200"), "химия к фильтрам не относится");
});

let partJobId = 0;
let partJobCode = "";

test("приёмка с фильтром со склада: деталь списана, артикул и цена — на услуге", async () => {
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: {
      name: "Марат Фильтров", phone: "+7 701 555 33 44", vin: "Z94CB41AAGR331054", plate: "333 FLT 02",
      make: "Hyundai", model: "Accent", year: 2020, color: "белый", initialMileageKm: 40_000, estimatedDailyKm: 50,
      withoutDocument: true, serviceScope: "engine", amountKzt: 28_500, paymentMethod: "kaspi",
      items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
      extraServices: ["oil-filter", "air-filter"],
      // Масляный — со склада, воздушный — клиент привёз свой.
      extraParts: { "oil-filter": filterItemId },
    },
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  partJobId = Number(result.body.jobId);
  partJobCode = String(result.body.jobCode);

  const stored = (await listJobServices(db, [partJobId])).get(partJobId) ?? [];
  const oil = stored.find((service) => service.id === "oil-filter");
  assert.equal(oil?.partSku, "SM-106");
  assert.equal(oil?.partPriceTiyn, 350_000, "цена зафиксирована на строке");
  assert.equal(oil?.warehouseItemId, filterItemId);
  assert.equal(stored.find((service) => service.id === "air-filter")?.partSku, "", "без детали — пустой артикул");
  assert.equal(await itemQuantity(filterItemId), 1, "одна штука списана");
  const movement = await db.prepare("SELECT type, delta_quantity AS delta, reference FROM warehouse_movements WHERE item_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ type: string; delta: number; reference: string }>(filterItemId);
  assert.equal(movement?.type, "sale");
  assert.equal(Number(movement?.delta), -1);
  assert.equal(movement?.reference, partJobCode, "движение по складу ссылается на работу");
});

test("очередь и задание показывают артикул детали", async () => {
  const result = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  const job = (result.body.queue as JsonBody[]).find((item) => Number(item.id) === partJobId);
  const oil = (job!.extraServices as JsonBody[]).find((service) => service.id === "oil-filter");
  assert.equal(oil?.partSku, "SM-106");
  assert.equal(oil?.partPriceTiyn, 350_000);
});

test("деталь к работе, а не к фильтру — отказ без списания", async () => {
  const result = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId: partJobId, serviceIds: ["coolant"], parts: { coolant: filterItemId } },
  }));
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.match(String(result.body.error), /не привязывается/);
  assert.equal(await itemQuantity(filterItemId), 1, "склад не тронут");
});

test("последний фильтр уходит с доплатой, следующему клиенту — честный отказ", async () => {
  const added = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId: partJobId, serviceIds: ["transmission-filter"], parts: { "transmission-filter": filterItemId }, amountKzt: 3_500, paymentMethod: "cash" },
  }));
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(await itemQuantity(filterItemId), 0);
  const stored = (await listJobServices(db, [partJobId])).get(partJobId) ?? [];
  assert.equal(stored.find((service) => service.id === "transmission-filter")?.partSku, "SM-106");

  const empty = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId: partJobId, serviceIds: ["cabin-filter"], parts: { "cabin-filter": filterItemId } },
  }));
  assert.equal(empty.status, 409, JSON.stringify(empty.body));
  assert.match(String(empty.body.error), /не осталось/);
  const after = (await listJobServices(db, [partJobId])).get(partJobId) ?? [];
  assert.ok(!after.some((service) => service.id === "cabin-filter"), "услуга без детали не записалась — транзакция откатилась");
});

test("снятие услуги: деталь возвращается на склад, доплата под неё возвращается строкой возврата (BP-06)", async () => {
  const stored = (await listJobServices(db, [partJobId])).get(partJobId) ?? [];
  const transmission = stored.find((service) => service.id === "transmission-filter");
  assert.ok(transmission?.paymentId, "доплата была привязана к услуге");

  const removed = await call(servicesRoute.DELETE, request("/api/manager/job-services", {
    method: "DELETE", body: { jobId: partJobId, serviceId: "transmission-filter" },
  }));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.partReturned, true);
  assert.equal(removed.body.cancelledPaymentKzt, 3_500, "менеджер видит, сколько вернуть");
  assert.equal(await itemQuantity(filterItemId), 1, "фильтр снова на полке");
  const movement = await db.prepare("SELECT type, delta_quantity AS delta, reference FROM warehouse_movements WHERE item_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ type: string; delta: number; reference: string }>(filterItemId);
  assert.equal(movement?.type, "adjustment");
  assert.equal(Number(movement?.delta), 1);
  assert.equal(movement?.reference, partJobCode);
  // Платёж остаётся принятым — деньги в тот день действительно приняли, и
  // касса того дня не худеет задним числом. Возврат — отдельной строкой.
  const payment = await db.prepare("SELECT status FROM manager_payments WHERE id = ?").get<{ status: string }>(Number(transmission!.paymentId));
  assert.equal(payment?.status, "confirmed");
  const refunds = await db.prepare("SELECT id, amount_tiyn AS amountTiyn, reason FROM payment_refunds WHERE payment_id = ?")
    .all<{ id: number; amountTiyn: number; reason: string }>(Number(transmission!.paymentId));
  assert.equal(refunds.length, 1, "возврат записан сам, одной строкой");
  assert.equal(Number(refunds[0].amountTiyn), 350_000);
  assert.match(refunds[0].reason, /Снята услуга/);
  assert.equal(Number(removed.body.refundId), Number(refunds[0].id));
  const rest = (await listJobServices(db, [partJobId])).get(partJobId) ?? [];
  assert.ok(!rest.some((service) => service.id === "transmission-filter"));

  // Менеджер по старой памяти жмёт «Возврат денег» на всю сумму заказа: по
  // доплате уже вернули всё, и второй раз касса за неё не уменьшается.
  const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
  const state = await refundRoute.GET(new Request(`https://nnn.local/api/manager/payment-refund?jobId=${partJobId}`, { headers: { cookie: managerCookie } }));
  const refundState = await state.json() as { payments: Array<{ paymentId: number; kind: string; availableTiyn: number }> };
  const extra = refundState.payments.find((row) => row.paymentId === Number(transmission!.paymentId));
  assert.equal(extra?.availableTiyn, 0, "по снятой доплате возвращать больше нечего");
});

test("снятие услуги без детали и без доплаты — просто убирает строку", async () => {
  const removed = await call(servicesRoute.DELETE, request("/api/manager/job-services", {
    method: "DELETE", body: { jobId: partJobId, serviceId: "air-filter" },
  }));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.partReturned, false);
  assert.equal(removed.body.cancelledPaymentKzt, 0);
  const again = await call(servicesRoute.DELETE, request("/api/manager/job-services", {
    method: "DELETE", body: { jobId: partJobId, serviceId: "air-filter" },
  }));
  assert.equal(again.status, 409, "повторное снятие — понятный отказ");
});

/**
 * Инвариант кассы (аудит #1–#4): касса по способам = все платежи заказов +
 * продажи масла со склада; выручка работы = основной платёж + доплаты; фильтр со
 * склада под работой не считается второй раз; отмена с возвратом возвращает
 * все платежи заказа и кладёт неиспользованные детали обратно на полку.
 */
test("выручка = все платежи заказа, фильтр под работой не задваивается, отмена возвращает и доплату, и деталь", async () => {
  const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
  const cancelRoute = await import("../../src/app/api/manager/job-cancel/route.ts");
  const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const summary = async () => {
    const response = await summaryRoute.GET(new Request("https://nnn.local/api/owner/summary", { headers: { cookie: ownerCookie } }));
    assert.equal(response.status, 200);
    return await response.json() as { metrics: Record<string, number>; revenueByMethod: Array<{ method: string; amountTiyn: number }>; refunds: { totalTiyn: number; cancelledKeptTiyn: number } };
  };
  const cashByMethod = (state: Awaited<ReturnType<typeof summary>>) => state.revenueByMethod.reduce((sum, row) => sum + Number(row.amountTiyn), 0);
  const before = await summary();

  // Свежая деталь на полке: две штуки.
  const partId = Number((await db.prepare(`INSERT INTO warehouse_items (sku, name, category, unit, quantity, cost_tiyn, sale_price_tiyn)
    VALUES ('SM-777', 'SCT SM-777 масляный фильтр', 'Фильтры', 'шт', 2, 180000, 350000)`).run()).lastInsertRowid);

  // Приёмка: масло + фильтр со склада одним платежом 25 000 (Kaspi).
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: {
      name: "Инвариант Кассов", phone: "+7 701 777 00 01", vin: "Z94CB41AAGR773425", plate: "777 INV 02",
      make: "Hyundai", model: "Accent", year: 2021, color: "серый", initialMileageKm: 30_000, estimatedDailyKm: 40,
      withoutDocument: true, serviceScope: "engine", amountKzt: 25_000, paymentMethod: "kaspi",
      items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
      extraServices: ["oil-filter"], extraParts: { "oil-filter": partId },
    },
  }));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  const invJobId = Number(intake.body.jobId);
  assert.equal(await itemQuantity(partId), 1, "фильтр списан под работу");

  // На посту клиент добавил антифриз — доплата 5 000 наличными.
  const added = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId: invJobId, serviceIds: ["coolant"], amountKzt: 5_000, paymentMethod: "cash" },
  }));
  assert.equal(added.status, 200, JSON.stringify(added.body));

  const open = await summary();
  assert.equal(cashByMethod(open) - cashByMethod(before), 3_000_000, "касса выросла на оба платежа: 25 000 + 5 000");
  assert.equal(Number(open.metrics.pendingRevenueTiyn) - Number(before.metrics.pendingRevenueTiyn), 3_000_000, "аванс по открытой работе — оба платежа, не только основной");
  assert.equal(Number(open.metrics.warehouseRevenueTiyn) - Number(before.metrics.warehouseRevenueTiyn), 0, "фильтр под работу — не продажа с полки, в выручку второй раз не идёт");
  assert.equal(Number(open.metrics.warehouseSales) - Number(before.metrics.warehouseSales), 0);

  // Возврат по заказу знает оба платежа.
  const state = await refundRoute.GET(new Request(`https://nnn.local/api/manager/payment-refund?jobId=${invJobId}`, { headers: { cookie: managerCookie } }));
  const refundState = await state.json() as { paidTiyn: number; availableTiyn: number; payments: Array<{ kind: string; amountTiyn: number }> };
  assert.equal(refundState.paidTiyn, 3_000_000);
  assert.equal(refundState.availableTiyn, 3_000_000);
  assert.deepEqual(refundState.payments.map((payment) => [payment.kind, payment.amountTiyn]), [["main", 2_500_000], ["extra", 500_000]]);

  // Клиент передумал целиком: отмена с возвратом — 30 000, а не 25 000; фильтр обратно на полку.
  const cancelled = await cancelRoute.POST(new Request("https://nnn.local/api/manager/job-cancel", {
    method: "POST", headers: { cookie: managerCookie, "content-type": "application/json" },
    body: JSON.stringify({ jobId: invJobId, reason: "Клиент передумал целиком", refund: true }),
  }));
  const cancelBody = await cancelled.json() as { refundedTiyn: number; refundedPayments: number; partsReturned: number };
  assert.equal(cancelled.status, 200, JSON.stringify(cancelBody));
  assert.equal(cancelBody.refundedTiyn, 3_000_000, "вернулись и основной платёж, и доплата");
  assert.equal(cancelBody.refundedPayments, 2);
  assert.equal(cancelBody.partsReturned, 1);
  assert.equal(await itemQuantity(partId), 2, "фильтр снова на полке — его не ставили");

  const after = await summary();
  assert.equal(cashByMethod(after) - cashByMethod(before), 3_000_000, "приход в кассу остался — деньги принимали");
  assert.equal(after.refunds.totalTiyn - before.refunds.totalTiyn, 3_000_000, "и возвраты на всю сумму");
  assert.equal(after.refunds.cancelledKeptTiyn - before.refunds.cancelledKeptTiyn, 0, "за отменённый заказ денег не осталось");
  assert.equal(Number(after.metrics.pendingRevenueTiyn) - Number(before.metrics.pendingRevenueTiyn), 0);
  assert.equal(Number(after.metrics.netRevenueTiyn) - Number(before.metrics.netRevenueTiyn), 0, "выручка не тронута: заказа как не было");
  // Инвариант: касса = выручка работ + аванс + оставленное по отменённым + доплаты по закрытым (уже внутри выручки) — по этому клиенту всё вернули, разница только в возвратах.
  const cashDelta = cashByMethod(after) - cashByMethod(before);
  const refundsDelta = after.refunds.totalTiyn - before.refunds.totalTiyn;
  assert.equal(cashDelta - refundsDelta, 0, "чистая касса по этому клиенту — ноль");
});
