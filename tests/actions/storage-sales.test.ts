import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Склад: бочки и канистры, продажа со склада, опт под запись.
 *
 * Настоящие обработчики на настоящей SQLite-базе. Каждая продажа — это и
 * списание с полки, и деньги в кассе; разъехаться они могут только незаметно,
 * поэтому остаток, движение и запись о продаже проверяются вместе.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-actions-storage-")), "storage.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-storage-actions-0123456789";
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
const saleRoute = await import("../../src/app/api/storage/sale/route.ts");
const buyersRoute = await import("../../src/app/api/storage/buyers/route.ts");
const containersRoute = await import("../../src/app/api/storage/containers/route.ts");
const catalogRoute = await import("../../src/app/api/storage/catalog/route.ts");
const salesRoute = await import("../../src/app/api/storage/sales/route.ts");
const productsRoute = await import("../../src/app/api/storage/products/route.ts");
const orderRoute = await import("../../src/app/api/storage/order/route.ts");
const { createWarehouseItem } = await import("../../src/lib/warehouse.ts");

const db = getDb();
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;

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
  return { status: response.status, body };
}

const productId = Number((await db.prepare(
  "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
  .run("Kroon-Oil Складское 5W-30", "5W-30", "API SP", 500_000)).lastInsertRowid);

async function storage() {
  const result = await call(storageRoute.GET, request("/api/storage"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

// Склад приезжает частями: продажи дня и каталог — отдельными запросами.
async function salesOfToday() {
  const result = await call(salesRoute.GET, request("/api/storage/sales"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function catalog() {
  const result = await call(productsRoute.GET, request("/api/storage/products"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.products as JsonBody[];
}

test("приход: бочка и канистра различаются по объёму сами", async () => {
  const drum = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId, code: "DRUM-1", nominalMl: 20_000, status: "open", costPerLiterKzt: 3_000 },
  }));
  assert.equal(drum.status, 201, JSON.stringify(drum.body));
  assert.equal((drum.body.container as JsonBody).kind, "drum");

  const canister = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId, code: "CAN-1", nominalMl: 4_000, status: "sealed", costPerLiterKzt: 3_500 },
  }));
  assert.equal(canister.status, 201, JSON.stringify(canister.body));
  assert.equal((canister.body.container as JsonBody).kind, "canister");

  // На локальной базе есть демонстрационные бочки, поэтому смотрим на свои по
  // кодам, а не пересчитываем склад целиком.
  const data = await storage();
  const containers = data.containers as JsonBody[];
  assert.equal(containers.find((item) => item.code === "DRUM-1")?.kind, "drum");
  assert.equal(containers.find((item) => item.code === "CAN-1")?.kind, "canister");
});

test("у бочки и канистры разная цена литра, у опта — своя", async () => {
  const data = await storage();
  const containers = data.containers as JsonBody[];
  const drum = containers.find((item) => item.code === "DRUM-1")!;
  const canister = containers.find((item) => item.code === "CAN-1")!;

  // Бочка: 3 000 ₸ плюс 30 % общей наценки.
  assert.equal(Number(drum.retailPerLiterTiyn), 390_000);
  // Канистра: 3 500 ₸ плюс 40 % наценки на канистры.
  assert.equal(Number(canister.retailPerLiterTiyn), 490_000);
  // Опт для СТО: по закупке той же тары, без маржи (0 % по умолчанию; владелец может задать свой процент).
  assert.equal(Number(drum.wholesalePerLiterTiyn), 300_000);
  assert.equal(Number(canister.wholesalePerLiterTiyn), 350_000);
});

test("канистра целиком покупателю с улицы: списана, оплачена, стала пустой", async () => {
  const data = await storage();
  const canister = (data.containers as JsonBody[]).find((item) => item.code === "CAN-1")!;

  const sold = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: Number(canister.id), volumeMl: 4_000, buyerKind: "walk_in", paymentMethod: "kaspi" },
  }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const sale = sold.body.sale as JsonBody;
  assert.equal(Number(sale.amountTiyn), 4 * 490_000, "4 л по цене канистры");
  assert.equal(sale.paid, true, "покупатель с улицы платит сразу");

  const row = await db.prepare("SELECT remaining_ml AS remainingMl, status FROM containers WHERE id = ?")
    .get<{ remainingMl: number; status: string }>(Number(canister.id));
  assert.equal(Number(row?.remainingMl), 0);
  assert.equal(row?.status, "empty", "пустая канистра не должна висеть открытой");

  const movement = await db.prepare("SELECT type, delta_ml AS deltaMl FROM stock_movements WHERE container_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ type: string; deltaMl: number }>(Number(canister.id));
  assert.equal(movement?.type, "retail");
  assert.equal(Number(movement?.deltaMl), -4_000);
});

test("опт под запись копится как долг СТО и закрывается одним расчётом", async () => {
  const created = await call(buyersRoute.POST, request("/api/storage/buyers", {
    body: { name: "СТО Мотор", phone: "+7 701 000 00 00", markupPercent: "10" },
  }));
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const workshop = (created.body.buyers as JsonBody[]).find((item) => item.name === "СТО Мотор")!;

  const data = await storage();
  const drum = (data.containers as JsonBody[]).find((item) => item.code === "DRUM-1")!;
  const sold = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: Number(drum.id), volumeMl: 5_000, buyerKind: "workshop", workshopId: Number(workshop.id), paid: false },
  }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const sale = sold.body.sale as JsonBody;
  // Своя наценка СТО 10 % от закупки бочки 3 000 ₸ — 3 300 ₸ за литр.
  assert.equal(Number(sale.pricePerLiterTiyn), 330_000);
  assert.equal(Number(sale.amountTiyn), 5 * 330_000);
  assert.equal(sale.paid, false);

  const after = await storage();
  const debtor = (after.buyers as JsonBody[]).find((item) => Number(item.id) === Number(workshop.id))!;
  assert.equal(Number(debtor.unpaidTiyn), 5 * 330_000, "долг виден в списке СТО");
  const today = await salesOfToday();
  assert.equal(Number((today.summary as JsonBody).unpaidTiyn), 5 * 330_000, "и в итоге дня");

  const settled = await call(buyersRoute.PATCH, request("/api/storage/buyers", {
    method: "PATCH", body: { workshopId: Number(workshop.id), paymentMethod: "cash" },
  }));
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.equal(Number(settled.body.settledTiyn), 5 * 330_000);
  const cleared = (settled.body.buyers as JsonBody[]).find((item) => Number(item.id) === Number(workshop.id))!;
  assert.equal(Number(cleared.unpaidTiyn), 0);
});

test("ниже закупки не продаём, больше свободного не отпускаем", async () => {
  const data = await storage();
  const drum = (data.containers as JsonBody[]).find((item) => item.code === "DRUM-1")!;

  const cheap = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: Number(drum.id), volumeMl: 1_000, buyerKind: "walk_in", pricePerLiterKzt: 2_000 },
  }));
  assert.equal(cheap.status, 409, "2 000 ₸ при закупке 3 000 — это недостача, а не продажа");

  const tooMuch = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: Number(drum.id), volumeMl: 50_000, buyerKind: "walk_in" },
  }));
  assert.equal(tooMuch.status, 409, "в бочке нет пятидесяти литров");

  const row = await db.prepare("SELECT remaining_ml AS remainingMl FROM containers WHERE id = ?")
    .get<{ remainingMl: number }>(Number(drum.id));
  assert.equal(Number(row?.remainingMl), 15_000, "после двух отказов остаток не тронут: 20 − 5 л опта");
});

test("новое масло вручную попадает в каталог сразу с тарой и закупкой", async () => {
  const added = await call(catalogRoute.POST, request("/api/storage/catalog", {
    body: {
      name: "Lukoil Genesis Armortech 5W-40", viscosity: "5W-40", approvals: "API SP; ACEA C3",
      pricePerLiterTiyn: 450_000, costPerLiterKzt: 2_900, initialMl: 4_000, available: true, containerCode: "",
    },
  }));
  assert.equal(added.status, 201, JSON.stringify(added.body));

  const data = await storage();
  const product = (await catalog()).find((item) => item.name === "Lukoil Genesis Armortech 5W-40");
  assert.ok(product, "масло видно в каталоге склада");
  const canister = (data.containers as JsonBody[]).find((item) => Number(item.productId) === Number(product!.id));
  assert.ok(canister, "тара заведена вместе с маслом");
  assert.equal(canister!.kind, "canister", "четыре литра — канистра");
  assert.equal(Number(canister!.costPerLiterTiyn), 290_000);
});

test("итог дня сходится с продажами", async () => {
  const data = await salesOfToday();
  const summary = data.summary as JsonBody;
  // Возвращённые продажи в журнале остаются, но в итог дня не входят.
  const sales = (data.sales as JsonBody[]).filter((sale) => !sale.returnedAt);
  assert.equal(Number(summary.sales), sales.length);
  assert.equal(Number(summary.revenueTiyn), sales.reduce((total, sale) => total + Number(sale.amountTiyn), 0));
  assert.equal(Number(summary.litres) * 1000, sales.reduce((total, sale) => total + Number(sale.volumeMl), 0));
});

test("механику склад не открывается", async () => {
  const mechanicCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("mechanic", 1))}`;
  const result = await call(storageRoute.GET, request("/api/storage", { cookie: mechanicCookie }));
  assert.equal(result.status, 401);
});

test("ценник при приходе: канистра продаётся ровно по названной цене, опт — по своей наценке, ценник правится операцией", async () => {
  const ownerContainersRoute = await import("../../src/app/api/owner/containers/route.ts");
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  // Канистра 4 л за 14 990 ₸ — экран прислал цену за литр: 3 747,50 ₸.
  const received = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId, code: "CAN-PRICED", nominalMl: 4_000, status: "sealed", costPerLiterKzt: 2_500, salePricePerLiterKzt: 3747.5, kind: "canister" },
  }));
  assert.equal(received.status, 201, JSON.stringify(received.body));
  assert.equal(Number((received.body.container as JsonBody).salePricePerLiterTiyn), 374_750);

  const data = await storage();
  const canister = (data.containers as JsonBody[]).find((item) => item.code === "CAN-PRICED")!;
  assert.equal(Number(canister.retailPerLiterTiyn), 374_750, "ценник сильнее наценки 40 % и без округления до целых за литр");
  assert.equal(Number(canister.manualPricePerLiterTiyn), 374_750);
  assert.equal(Number(canister.wholesalePerLiterTiyn), 250_000, "опт считается от закупки (0 %), ценник его не трогает");

  const sold = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: Number(canister.id), volumeMl: 4_000, buyerKind: "walk_in", paymentMethod: "cash" },
  }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  assert.equal(Number((sold.body.sale as JsonBody).amountTiyn), 1_499_000, "клиент платит ровно 14 990 ₸, как на ценнике");

  // Вторая канистра без ценника — по наценке; потом ценник ставится операцией.
  const plain = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId, code: "CAN-PLAIN", nominalMl: 4_000, status: "sealed", costPerLiterKzt: 2_500, kind: "canister" },
  }));
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  const plainId = Number((plain.body.container as JsonBody).id);
  let listed = (await storage()).containers as JsonBody[];
  assert.equal(Number(listed.find((item) => item.code === "CAN-PLAIN")!.retailPerLiterTiyn), 350_000, "2 500 + 40 % наценки на канистры");

  const priced = await call(ownerContainersRoute.POST, request("/api/owner/containers", {
    body: { containerId: plainId, action: "price", salePricePerLiterKzt: 4_000, reason: "Ценник с полки поставщика" },
  }));
  assert.equal(priced.status, 200, JSON.stringify(priced.body));
  listed = (await storage()).containers as JsonBody[];
  assert.equal(Number(listed.find((item) => item.code === "CAN-PLAIN")!.retailPerLiterTiyn), 400_000);

  const cleared = await call(ownerContainersRoute.POST, request("/api/owner/containers", {
    body: { containerId: plainId, action: "price", salePricePerLiterKzt: 0, reason: "Вернули расчёт по наценке" },
    cookie: ownerCookie,
  }));
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  listed = (await storage()).containers as JsonBody[];
  assert.equal(Number(listed.find((item) => item.code === "CAN-PLAIN")!.retailPerLiterTiyn), 350_000, "ноль снимает ценник — снова наценка");
  assert.equal(listed.find((item) => item.code === "CAN-PLAIN")!.manualPricePerLiterTiyn, null);

  // Приёмка: цена канистры по маслу берётся с ценника, пока такая канистра жива.
  const { canisterPriceByProduct } = await import("../../src/lib/oil-catalog-pricing.server.ts");
  await call(ownerContainersRoute.POST, request("/api/owner/containers", {
    body: { containerId: plainId, action: "price", salePricePerLiterKzt: 3_900, reason: "Ценник для приёмки" },
  }));
  const byProduct = await canisterPriceByProduct(db, [productId]);
  assert.equal(byProduct.get(productId), 390_000, "самая дешёвая живая канистра с ценником задаёт цену в приёмке");
});

test("прайс работ сверх масла: владелец задаёт, менеджер читает, чужие услуги отбрасываются", async () => {
  const pricesRoute = await import("../../src/app/api/owner/extra-service-prices/route.ts");
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const empty = await call(pricesRoute.GET, request("/api/owner/extra-service-prices"));
  assert.equal(empty.status, 200);
  const services = empty.body.services as JsonBody[];
  assert.ok(services.length >= 10);
  assert.equal(services.every((service) => Number(service.priceTiyn) === 0), true, "пока прайс не задан — нули");

  const forbidden = await call(pricesRoute.POST, request("/api/owner/extra-service-prices", { body: { pricesKzt: { coolant: 8000 } } }));
  assert.equal(forbidden.status, 401, "менеджер прайс не меняет");

  const negative = await call(pricesRoute.POST, request("/api/owner/extra-service-prices", { body: { pricesKzt: { wipers: -5 } }, cookie: ownerCookie }));
  assert.equal(negative.status, 400, "отрицательная цена — ошибка ввода, а не ноль молча");

  const saved = await call(pricesRoute.POST, request("/api/owner/extra-service-prices", {
    body: { pricesKzt: { coolant: 8000, "oil-filter": 1500, "not-a-service": 999, wipers: 0 } }, cookie: ownerCookie,
  }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const after = (saved.body.services as JsonBody[]);
  assert.equal(Number(after.find((service) => service.id === "coolant")?.priceTiyn), 800_000);
  assert.equal(Number(after.find((service) => service.id === "oil-filter")?.priceTiyn), 150_000);
  assert.equal(Number(after.find((service) => service.id === "wipers")?.priceTiyn), 0, "ноль — цена не задана");
  assert.equal(after.some((service) => service.id === "not-a-service"), false);

  const { loadExtraServicePrices } = await import("../../src/lib/extra-service-prices.server.ts");
  const prices = await loadExtraServicePrices(db);
  assert.equal(prices.coolant, 800_000);
  assert.equal(prices["engine-flush"], 0);
});

test("возврат продажи: масло обратно в тару, продажа помечена, итог дня — отдельной строкой; второй раз нельзя", async () => {
  const returnRoute = await import("../../src/app/api/storage/sale/return/route.ts");
  const received = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId, code: "CAN-RETURN", nominalMl: 4_000, status: "sealed", costPerLiterKzt: 2_500, kind: "canister" },
  }));
  assert.equal(received.status, 201, JSON.stringify(received.body));
  const canisterId = Number((received.body.container as JsonBody).id);
  const sold = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: canisterId, volumeMl: 4_000, buyerKind: "walk_in", paymentMethod: "cash" },
  }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const saleId = Number((sold.body.sale as JsonBody).id);
  const emptied = await db.prepare("SELECT remaining_ml AS remainingMl, status FROM containers WHERE id = ?").get<{ remainingMl: number; status: string }>(canisterId);
  assert.deepEqual({ remainingMl: Number(emptied?.remainingMl), status: emptied?.status }, { remainingMl: 0, status: "empty" });

  const tooShort = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "нет" } }));
  assert.equal(tooShort.status, 400);

  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "Не подошло по допуску, вернул нераспечатанную" } }));
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  const sale = returned.body.sale as JsonBody;
  assert.equal(Number(sale.restoredMl), 4_000);
  assert.ok(sale.returnedAt, "продажа помечена возвращённой");
  const restored = await db.prepare("SELECT remaining_ml AS remainingMl, status FROM containers WHERE id = ?").get<{ remainingMl: number; status: string }>(canisterId);
  assert.deepEqual({ remainingMl: Number(restored?.remainingMl), status: restored?.status }, { remainingMl: 4_000, status: "open" }, "канистра снова полная и открыта — её можно продать ещё раз");
  const movement = await db.prepare("SELECT type, delta_ml AS deltaMl, note FROM stock_movements WHERE container_id = ? ORDER BY id DESC LIMIT 1").get<{ type: string; deltaMl: number; note: string }>(canisterId);
  assert.equal(movement?.type, "adjustment");
  assert.equal(Number(movement?.deltaMl), 4_000);
  assert.match(String(movement?.note), /Возврат продажи #/);

  const again = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "Ещё раз вернуть" } }));
  assert.equal(again.status, 409);
  assert.match(String(again.body.error), /уже возвращена/);

  const day = { body: await salesOfToday() };
  const summary = day.body.summary as JsonBody;
  assert.ok(Number(summary.returnedCount) >= 1, "возврат виден в итоге дня отдельной строкой");
  assert.ok(Number(summary.returnedTiyn) >= 1_400_000);
  const row = (day.body.sales as JsonBody[]).find((entry) => Number(entry.id) === saleId)!;
  assert.ok(row.returnedAt);
  assert.equal(row.returnReason, "Не подошло по допуску, вернул нераспечатанную");
});

test("возврат опта «под запись» снимает долг СТО; расчёт возвращённое не списывает", async () => {
  const returnRoute = await import("../../src/app/api/storage/sale/return/route.ts");
  const created = await call(buyersRoute.POST, request("/api/storage/buyers", { body: { name: "СТО Возврат", phone: "+7 701 000 00 99", markupPercent: "10" } }));
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const workshopId = Number((created.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Возврат")!.id);
  const drum = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId, code: "DRUM-DEBT", nominalMl: 20_000, status: "open", costPerLiterKzt: 3_000 },
  }));
  const drumId = Number((drum.body.container as JsonBody).id);
  const sold = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: drumId, volumeMl: 10_000, buyerKind: "workshop", workshopId, paymentMethod: "transfer", paid: false },
  }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const saleId = Number((sold.body.sale as JsonBody).id);
  const debtBefore = ((await storage()).buyers as JsonBody[]).find((buyer) => Number(buyer.id) === workshopId)!;
  assert.ok(Number(debtBefore.unpaidTiyn) > 0, "долг под запись виден");

  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "СТО вернуло масло, не подошло" } }));
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  const debtAfter = ((await storage()).buyers as JsonBody[]).find((buyer) => Number(buyer.id) === workshopId)!;
  assert.equal(Number(debtAfter.unpaidTiyn), 0, "возвращённое масло — не долг");

  const { settleWorkshop } = await import("../../src/lib/storage.server.ts");
  const settled = await settleWorkshop(db, workshopId, "cash");
  assert.deepEqual(settled, { settledTiyn: 0, sales: 0 }, "расчёт не берёт денег за возвращённое");
});

test("продажа масла со склада попадает в кассу и выручку владельца, возврат — вычитается", async () => {
  const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
  const returnRoute = await import("../../src/app/api/storage/sale/return/route.ts");
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const summary = async () => {
    const response = await summaryRoute.GET(new Request("https://nnn.local/api/owner/summary", { headers: { cookie: ownerCookie } }));
    assert.equal(response.status, 200);
    return await response.json() as { metrics: Record<string, number>; revenueByMethod: Array<{ method: string; amountTiyn: number; payments: number }>; oilSales: { count: number; revenueTiyn: number; returnedTiyn: number }; refunds: { totalTiyn: number } };
  };
  const cash = (state: Awaited<ReturnType<typeof summary>>) => Number(state.revenueByMethod.find((row) => row.method === "cash")?.amountTiyn ?? 0);
  const before = await summary();

  const received = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId, code: "CAN-OWNER", nominalMl: 4_000, status: "sealed", costPerLiterKzt: 2_500, salePricePerLiterKzt: 3_500, kind: "canister" },
  }));
  const canisterId = Number((received.body.container as JsonBody).id);
  const sold = await call(saleRoute.POST, request("/api/storage/sale", {
    body: { containerId: canisterId, volumeMl: 4_000, buyerKind: "walk_in", paymentMethod: "cash" },
  }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const saleId = Number((sold.body.sale as JsonBody).id);

  const afterSale = await summary();
  assert.equal(cash(afterSale) - cash(before), 1_400_000, "14 000 ₸ наличными легли в кассу владельца");
  assert.equal(Number(afterSale.metrics.revenueTiyn) - Number(before.metrics.revenueTiyn), 1_400_000, "и в выручку");
  assert.equal(afterSale.oilSales.count - before.oilSales.count, 1);
  assert.equal(afterSale.oilSales.revenueTiyn - before.oilSales.revenueTiyn, 1_400_000);

  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "Покупатель вернул канистру" } }));
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  const afterReturn = await summary();
  assert.equal(cash(afterReturn) - cash(before), 1_400_000, "приход остаётся в кассе дня продажи — как у платежей по заказам");
  assert.equal(afterReturn.refunds.totalTiyn - before.refunds.totalTiyn, 1_400_000, "возврат — отдельной строкой кассы");
  assert.equal(Number(afterReturn.metrics.netRevenueTiyn) - Number(before.metrics.netRevenueTiyn), 0, "чистая выручка не выросла");
  assert.equal(afterReturn.oilSales.returnedTiyn - before.oilSales.returnedTiyn, 1_400_000);
});

test("цена в приёмке = цена на складе: ценник на бочке виден на приёмке и во вкладке «Цены», канистра с полки не притворяется бочкой", async () => {
  const bootstrapRoute = await import("../../src/app/api/manager/bootstrap/route.ts");
  const oilId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Divinol Ценник 5W-40', '5W-40', 'API SN', 400_000)").run()).lastInsertRowid);
  // Бочка по закупке 2 000 ₸/л — по наценке 30 % вышло бы 2 600. На складе поставили ценник 3 900.
  const drum = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId: oilId, code: "BR-PRICED-DRUM", nominalMl: 200_000, status: "open", costPerLiterKzt: 2_000, salePricePerLiterKzt: 3_900, kind: "drum" },
  }));
  assert.equal(drum.status, 201, JSON.stringify(drum.body));
  const storageRow = ((await storage()).containers as JsonBody[]).find((item) => item.code === "BR-PRICED-DRUM")!;
  assert.equal(Number(storageRow.retailPerLiterTiyn), 390_000, "склад: по ценнику");

  const bootstrap = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  assert.equal(bootstrap.status, 200, JSON.stringify(bootstrap.body));
  const forIntake = (bootstrap.body.products as JsonBody[]).find((item) => Number(item.id) === oilId)!;
  assert.equal(Number(forIntake.salePricePerLiterTiyn), 390_000, "приёмка: та же цена, что на складе, а не закупка + 30 %");
  assert.equal(forIntake.priceBasis, "manual");
  assert.equal(Number(forIntake.drumContainerPricePerLiterTiyn), 390_000);
  assert.equal(forIntake.containerCode, "BR-PRICED-DRUM");
  const priced = (await catalog()).find((item) => Number(item.id) === oilId)!;
  assert.equal(Number(priced.salePricePerLiterTiyn), 390_000, "вкладка «Цены»: то же число");
  assert.equal(Number(priced.drumContainerPricePerLiterTiyn), 390_000);

  // Масло, у которого на складе только канистры: автобочки нет, цена «из канистры» — канистровая, а «бочка» не считается по канистре.
  const canOnly = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Kroon Только Канистры 0W-20', '0W-20', 'API SP', 500_000)").run()).lastInsertRowid);
  const can = await call(containersRoute.POST, request("/api/storage/containers", {
    body: { productId: canOnly, code: "CAN-ONLY-4L", nominalMl: 4_000, status: "sealed", costPerLiterKzt: 3_000, salePricePerLiterKzt: 4_500, kind: "canister" },
  }));
  assert.equal(can.status, 201, JSON.stringify(can.body));
  const again = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  const canRow = (again.body.products as JsonBody[]).find((item) => Number(item.id) === canOnly)!;
  assert.equal(canRow.containerId, null, "канистра — не автобочка на посту");
  assert.equal(Number(canRow.canisterPricePerLiterTiyn), 450_000, "из канистры — по ценнику канистры");
  assert.notEqual(Number(canRow.salePricePerLiterTiyn), Math.round(Math.round(300_000 * 1.3) / 100) * 100, "цена «из бочки» не считается наценкой бочки от закупки канистры");
});

test("заказ-наряд со склада: масло литрами, антифриз канистрой и фильтр штукой — одна продажа, одна оплата, один код", async () => {
  // Баука: «антифриз, фильтры отдельно, масло отдельно продаю — неудобно, надо всё одним заказ-нарядом».
  const oilProduct = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Kroon-Oil Заказ 5W-30', '5W-30', 'API SP', 300000)").run()).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, sale_price_per_liter_tiyn, opened_at)
    VALUES (?, 'ORD-DRUM', 'drum', 20000, 20000, 'open', 200000, 300000, CURRENT_TIMESTAMP)`).run(oilProduct);
  const antifreeze = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, category) VALUES ('CWORKS Antifreeze Заказ', 'Super Long Life', '', 0, 'antifreeze')").run()).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, sale_price_per_liter_tiyn)
    VALUES (?, 'ORD-AF', 'canister', 5000, 5000, 'sealed', 90000, 100000)`).run(antifreeze);
  const filter = await createWarehouseItem(db, { sku: "ORD-W712", name: "Фильтр масляный MANN W 712/95", category: "Фильтр масляный", unit: "шт", quantity: 3, costTiyn: 250_000, salePriceTiyn: 350_000, available: true }, async () => undefined);
  const drumId = Number((await db.prepare("SELECT id FROM containers WHERE code = 'ORD-DRUM'").get<{ id: number }>())?.id);
  const afId = Number((await db.prepare("SELECT id FROM containers WHERE code = 'ORD-AF'").get<{ id: number }>())?.id);

  const sold = await call(orderRoute.POST, request("/api/storage/order", { body: {
    lines: [
      { type: "container", containerId: drumId, volumeMl: 4_000 },
      { type: "container", containerId: afId, volumeMl: 5_000 },
      { type: "part", itemId: filter.id, quantity: 1 },
    ],
    buyerKind: "walk_in", paymentMethod: "kaspi", note: "Заказ целиком",
  } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const order = sold.body.order as { orderCode: string; totalTiyn: number; sales: Array<{ containerCode: string; amountTiyn: number; orderCode: string }>; parts: Array<{ sku: string; amountTiyn: number }>; paid: boolean };
  assert.match(order.orderCode, /^S-[A-Z0-9]{5,8}$/);
  assert.equal(order.sales.length, 2);
  assert.equal(order.parts.length, 1);
  // 4 л × 3 000 + 5 л × 1 000 + фильтр 3 500 = 20 500 ₸.
  assert.equal(order.totalTiyn, 1_200_000 + 500_000 + 350_000);
  assert.ok(order.sales.every((sale) => sale.orderCode === order.orderCode), "строки масла — под кодом заказа");
  assert.equal(Number((await db.prepare("SELECT remaining_ml AS ml FROM containers WHERE code = 'ORD-DRUM'").get<{ ml: number }>())?.ml), 16_000);
  assert.equal((await db.prepare("SELECT status FROM containers WHERE code = 'ORD-AF'").get<{ status: string }>())?.status, "empty", "канистра антифриза ушла целиком");
  assert.equal(Number((await db.prepare("SELECT quantity FROM warehouse_items WHERE id = ?").get<{ quantity: number }>(filter.id))?.quantity), 2, "фильтр списан со склада запчастей");
  const movement = await db.prepare("SELECT reference FROM warehouse_movements WHERE item_id = ? AND type = 'sale'").get<{ reference: string }>(filter.id);
  assert.equal(movement?.reference, order.orderCode, "движение склада помечено кодом заказа");

  // Журнал дня видит и жидкости, и деталь, выручка — вместе.
  const day = await call(salesRoute.GET, request(`/api/storage/sales?day=${new Date().toLocaleDateString("en-CA")}`));
  assert.equal(day.status, 200);
  const parts = day.body.parts as Array<{ sku: string; orderCode: string; amountTiyn: number }>;
  assert.ok(parts.some((part) => part.sku === "ORD-W712" && part.orderCode === order.orderCode));
  const summary = day.body.summary as { partsCount: number; partsRevenueTiyn: number; revenueTiyn: number };
  assert.ok(summary.partsCount >= 1);
  assert.ok(summary.partsRevenueTiyn >= 350_000);

  // Любая строка не прошла — не записано ничего: нет столько антифриза → откат и масла, и фильтра.
  const before = Number((await db.prepare("SELECT remaining_ml AS ml FROM containers WHERE code = 'ORD-DRUM'").get<{ ml: number }>())?.ml);
  const failed = await call(orderRoute.POST, request("/api/storage/order", { body: {
    lines: [{ type: "container", containerId: drumId, volumeMl: 1_000 }, { type: "container", containerId: afId, volumeMl: 1_000 }, { type: "part", itemId: filter.id, quantity: 1 }],
    buyerKind: "walk_in", paymentMethod: "cash",
  } }));
  assert.equal(failed.status, 409, JSON.stringify(failed.body));
  assert.equal(Number((await db.prepare("SELECT remaining_ml AS ml FROM containers WHERE code = 'ORD-DRUM'").get<{ ml: number }>())?.ml), before, "масло не списано — заказ откатился целиком");
  assert.equal(Number((await db.prepare("SELECT quantity FROM warehouse_items WHERE id = ?").get<{ quantity: number }>(filter.id))?.quantity), 2, "фильтр тоже на месте");

  // Деталь без цены клиенту в заказ не продать — пока не вписали цену.
  const unpriced = await createWarehouseItem(db, { sku: "ORD-NOPRICE", name: "Фильтр без цены", category: "Фильтр", unit: "шт", quantity: 2, costTiyn: 100_000, salePriceTiyn: 0, available: true }, async () => undefined);
  const noPrice = await call(orderRoute.POST, request("/api/storage/order", { body: { lines: [{ type: "part", itemId: unpriced.id, quantity: 1 }], buyerKind: "walk_in", paymentMethod: "cash" } }));
  assert.equal(noPrice.status, 409);
  assert.match(String(noPrice.body.error), /нет цены/);
  const priced = await call(orderRoute.POST, request("/api/storage/order", { body: { lines: [{ type: "part", itemId: unpriced.id, quantity: 1, unitPriceKzt: 2_000 }], buyerKind: "walk_in", paymentMethod: "cash" } }));
  assert.equal(priced.status, 201, JSON.stringify(priced.body));
  assert.equal((priced.body.order as { totalTiyn: number }).totalTiyn, 200_000);
});

test("склад показывает, на сколько денег товара лежит: тара по остатку и детали по количеству, без карантина и без цены", async () => {
  // Баука: «добавь в склад, на сколько миллионов товара есть — общую стоимость, которую мы покупали».
  const { storageValuation } = await import("../../src/lib/storage-valuation.ts");
  const pure = storageValuation([
    { category: "oil", status: "open", remainingMl: 10_000, costPerLiterTiyn: 200_000, retailPerLiterTiyn: 300_000 },        // 10 л × 2 000 = 20 000 ₸ / 30 000 ₸
    { category: "oil", status: "sealed", remainingMl: 4_000, costPerLiterTiyn: 250_000, retailPerLiterTiyn: 400_000 },        // 4 л × 2 500 = 10 000 ₸ / 16 000 ₸
    { category: "antifreeze", status: "sealed", remainingMl: 5_000, costPerLiterTiyn: 90_000, retailPerLiterTiyn: 100_000 }, // 5 л × 900 = 4 500 ₸ / 5 000 ₸
    { category: "oil", status: "quarantine", remainingMl: 200_000, costPerLiterTiyn: 200_000, retailPerLiterTiyn: 300_000 }, // карантин — не товар
    { category: "oil", status: "open", remainingMl: 3_000, costPerLiterTiyn: 0, retailPerLiterTiyn: 300_000 },               // без закупки — в сумму не идёт, считается отдельно
  ], { costTiyn: 750_000, retailTiyn: 1_050_000, count: 3, missingCost: 1 });
  assert.equal(pure.oil.costTiyn, 3_000_000);
  assert.equal(pure.fluids.costTiyn, 450_000);
  assert.equal(pure.costTiyn, 3_000_000 + 450_000 + 750_000);
  assert.equal(pure.retailTiyn, 3_000_000 + 1_600_000 + 900_000 + 500_000 + 1_050_000);
  assert.equal(pure.oil.containers, 3, "карантин не считается");
  assert.equal(pure.missingCost, 2);

  // Через /api/storage: бочка 20 л по 2 000 + фильтр 3 шт по 2 500 = 40 000 + 7 500.
  const product = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Divinol Оценка 5W-40', '5W-40', 'API SP', 300000)").run()).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, sale_price_per_liter_tiyn, opened_at)
    VALUES (?, 'VAL-DRUM', 'drum', 20000, 20000, 'open', 200000, 300000, CURRENT_TIMESTAMP)`).run(product);
  await createWarehouseItem(db, { sku: "VAL-FILTER", name: "Фильтр для оценки", category: "Фильтр масляный", unit: "шт", quantity: 3, costTiyn: 250_000, salePriceTiyn: 350_000, available: true }, async () => undefined);
  const before = await call(storageRoute.GET, request("/api/storage"));
  assert.equal(before.status, 200);
  const valuation = before.body.valuation as { costTiyn: number; retailTiyn: number; parts: { costTiyn: number; items: number } };
  assert.ok(valuation.parts.costTiyn >= 750_000, `детали: ${valuation.parts.costTiyn}`);
  assert.ok(valuation.parts.items >= 1);
  assert.ok(valuation.costTiyn >= 4_000_000 + 750_000, `итого по закупке: ${valuation.costTiyn}`);
  assert.ok(valuation.retailTiyn >= 6_000_000 + 1_050_000, `итого по продаже: ${valuation.retailTiyn}`);
  // Продали 5 л — товара стало меньше ровно на 5 × 2 000.
  const drumId = Number((await db.prepare("SELECT id FROM containers WHERE code = 'VAL-DRUM'").get<{ id: number }>())?.id);
  const sold = await call(orderRoute.POST, request("/api/storage/order", { body: { lines: [{ type: "container", containerId: drumId, volumeMl: 5_000 }], buyerKind: "walk_in", paymentMethod: "cash" } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const after = await call(storageRoute.GET, request("/api/storage"));
  assert.equal((after.body.valuation as { costTiyn: number }).costTiyn, valuation.costTiyn - 1_000_000);
});

test("долг СТО в списке покупателей — масло и детали заказ-нарядом вместе; расчёт гасит и то, и другое (#15)", async () => {
  const created = await call(buyersRoute.POST, request("/api/storage/buyers", { body: { name: "СТО Детали", phone: "+7 701 000 00 15", markupPercent: "0" } }));
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const workshopId = Number((created.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Детали")!.id);
  const oilProduct = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Kroon-Oil Долг 5W-30', '5W-30', 'API SP', 300000)").run()).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at)
    VALUES (?, 'DEBT-DRUM', 'drum', 20000, 20000, 'open', 200000, CURRENT_TIMESTAMP)`).run(oilProduct);
  const drumId = Number((await db.prepare("SELECT id FROM containers WHERE code = 'DEBT-DRUM'").get<{ id: number }>())?.id);
  const filter = await createWarehouseItem(db, { sku: "DEBT-W712", name: "Фильтр под запись", category: "Фильтр масляный", unit: "шт", quantity: 5, costTiyn: 200_000, salePriceTiyn: 300_000, available: true }, async () => undefined);

  // Заказ-наряд под запись: 2 л масла по закупке (0 %) + 2 фильтра по прайсу.
  const sold = await call(orderRoute.POST, request("/api/storage/order", { body: {
    lines: [{ type: "container", containerId: drumId, volumeMl: 2_000 }, { type: "part", itemId: filter.id, quantity: 2 }],
    buyerKind: "workshop", workshopId, paymentMethod: "transfer", paid: false,
  } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const order = sold.body.order as { paid: boolean; sales: Array<{ amountTiyn: number }>; parts: Array<{ amountTiyn: number; paid: boolean }> };
  assert.equal(order.paid, false);
  const oilTiyn = order.sales.reduce((sum, sale) => sum + sale.amountTiyn, 0);
  const partsTiyn = order.parts.reduce((sum, part) => sum + part.amountTiyn, 0);
  assert.equal(oilTiyn, 2 * 200_000);
  assert.equal(partsTiyn, 2 * 300_000);

  const debtor = ((await storage()).buyers as JsonBody[]).find((buyer) => Number(buyer.id) === workshopId)!;
  assert.equal(Number(debtor.unpaidTiyn), oilTiyn + partsTiyn, "долг — масло плюс детали, иначе кнопки «Получить» на детали нет");
  assert.equal(Number(debtor.unpaidPartsTiyn), partsTiyn, "из них детали — отдельной цифрой для подписи");
  assert.equal(Number(debtor.unpaidLitres), 2, "литры — только по маслу");

  // Второй заказ только деталями: подзапрос не перемножает строки с маслом.
  const partsOnly = await call(orderRoute.POST, request("/api/storage/order", { body: {
    lines: [{ type: "part", itemId: filter.id, quantity: 1 }], buyerKind: "workshop", workshopId, paymentMethod: "transfer", paid: false,
  } }));
  assert.equal(partsOnly.status, 201, JSON.stringify(partsOnly.body));
  const twice = ((await storage()).buyers as JsonBody[]).find((buyer) => Number(buyer.id) === workshopId)!;
  assert.equal(Number(twice.unpaidTiyn), oilTiyn + partsTiyn + 300_000);
  assert.equal(Number(twice.unpaidPartsTiyn), partsTiyn + 300_000);

  const settled = await call(buyersRoute.PATCH, request("/api/storage/buyers", { method: "PATCH", body: { workshopId, paymentMethod: "cash" } }));
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.equal(Number(settled.body.settledTiyn), oilTiyn + partsTiyn + 300_000, "расчёт берёт столько же, сколько показывал долг");
  const cleared = (settled.body.buyers as JsonBody[]).find((buyer) => Number(buyer.id) === workshopId)!;
  assert.equal(Number(cleared.unpaidTiyn), 0);
  assert.equal(Number(cleared.unpaidPartsTiyn), 0);
});

test("тара без закупки и без прайса не продаётся за 0 ₸ — только с вписанной ценой (#17)", async () => {
  const unpriced = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Безымянное 10W-40', '10W-40', '', 0)").run()).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn)
    VALUES (?, 'CAN-ZERO', 'canister', 4000, 4000, 'sealed', 0)`).run(unpriced);
  const canisterId = Number((await db.prepare("SELECT id FROM containers WHERE code = 'CAN-ZERO'").get<{ id: number }>())?.id);
  const listed = ((await storage()).containers as JsonBody[]).find((item) => item.code === "CAN-ZERO")!;
  assert.equal(Number(listed.retailPerLiterTiyn), 0, "цены у тары действительно нет");

  const free = await call(saleRoute.POST, request("/api/storage/sale", { body: { containerId: canisterId, volumeMl: 4_000, buyerKind: "walk_in", paymentMethod: "cash" } }));
  assert.equal(free.status, 409, JSON.stringify(free.body));
  assert.match(String(free.body.error), /нет цены/);
  const untouched = await db.prepare("SELECT remaining_ml AS remainingMl, status FROM containers WHERE id = ?").get<{ remainingMl: number; status: string }>(canisterId);
  assert.deepEqual({ remainingMl: Number(untouched?.remainingMl), status: untouched?.status }, { remainingMl: 4_000, status: "sealed" }, "масло не списано");
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM oil_sales WHERE container_id = ?").get<{ n: number }>(canisterId))?.n), 0, "продажи на 0 ₸ нет");

  // Через заказ-наряд — тот же отказ: строка тары идёт тем же расчётом.
  const viaOrder = await call(orderRoute.POST, request("/api/storage/order", { body: { lines: [{ type: "container", containerId: canisterId, volumeMl: 1_000 }], buyerKind: "walk_in", paymentMethod: "cash" } }));
  assert.equal(viaOrder.status, 409);
  assert.match(String(viaOrder.body.error), /нет цены/);

  const priced = await call(saleRoute.POST, request("/api/storage/sale", { body: { containerId: canisterId, volumeMl: 4_000, buyerKind: "walk_in", paymentMethod: "cash", pricePerLiterKzt: 1_500 } }));
  assert.equal(priced.status, 201, JSON.stringify(priced.body));
  assert.equal(Number((priced.body.sale as JsonBody).amountTiyn), 4 * 150_000, "с вписанной ценой продаётся");
});

test("детали заказ-наряда в сводке владельца и вечерней сводке — по факту (ручная цена, оплата, способ), без удвоения; опт под запись — в дебиторке (#18)", async () => {
  const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
  const { buildDailyDigest, serviceDayBounds } = await import("../../src/lib/daily-digest.server.ts");
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  type Summary = {
    metrics: Record<string, number>; revenueByMethod: Array<{ method: string; amountTiyn: number; payments: number }>;
    partSales: { count: number; revenueTiyn: number; unpaidTiyn: number; costTiyn: number; unavailable: boolean };
  };
  const summary = async () => {
    const response = await summaryRoute.GET(new Request("https://nnn.local/api/owner/summary", { headers: { cookie: ownerCookie } }));
    assert.equal(response.status, 200);
    return await response.json() as Summary;
  };
  const byMethod = (state: Summary, method: string) => Number(state.revenueByMethod.find((row) => row.method === method)?.amountTiyn ?? 0);
  // Заказ пишется «сейчас»; сутки сводки заканчиваются в 20:00 по Алматы — после этого «сейчас» уже завтрашний день.
  const at = new Date();
  const digestNow = at.toISOString() < serviceDayBounds(at).to ? at : new Date(at.getTime() + 24 * 60 * 60_000);
  const digest = () => buildDailyDigest(db, digestNow);
  const digestCash = (state: Awaited<ReturnType<typeof digest>>) => Number(state.cashIn.find((row) => row.method === "cash")?.amountTiyn ?? 0);

  const filter = await createWarehouseItem(db, { sku: "FACT-W712", name: "Фильтр по факту", category: "Фильтр масляный", unit: "шт", quantity: 10, costTiyn: 200_000, salePriceTiyn: 500_000, available: true }, async () => undefined);
  const before = await summary();
  const digestBefore = await digest();

  // Покупатель с улицы, 2 шт по договорной 3 000 ₸ вместо прайса 5 000 ₸, наличными.
  const sold = await call(orderRoute.POST, request("/api/storage/order", { body: {
    lines: [{ type: "part", itemId: filter.id, quantity: 2, unitPriceKzt: 3_000 }], buyerKind: "walk_in", paymentMethod: "cash",
  } }));
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const order = sold.body.order as { orderCode: string; totalTiyn: number };
  assert.equal(order.totalTiyn, 600_000);
  // Движение склада при этом хранит прайс 5 000 — по нему отчёт считать нельзя.
  const movement = await db.prepare("SELECT unit_sale_price_tiyn AS price, reference FROM warehouse_movements WHERE item_id = ? AND type = 'sale'").get<{ price: number; reference: string }>(filter.id);
  assert.equal(Number(movement?.price), 500_000);
  assert.equal(movement?.reference, order.orderCode);

  const afterCash = await summary();
  assert.equal(Number(afterCash.metrics.revenueTiyn) - Number(before.metrics.revenueTiyn), 600_000, "выручка — по факту 6 000 ₸, а не 10 000 по прайсу и не 16 000 дважды");
  assert.equal(Number(afterCash.metrics.warehouseRevenueTiyn) - Number(before.metrics.warehouseRevenueTiyn), 600_000);
  assert.equal(Number(afterCash.metrics.warehouseSales) - Number(before.metrics.warehouseSales), 1, "одна строка продажи, не две");
  assert.equal(byMethod(afterCash, "cash") - byMethod(before, "cash"), 600_000, "наличные за детали видны в кассе дня");
  assert.equal(afterCash.partSales.revenueTiyn - before.partSales.revenueTiyn, 600_000);
  assert.equal(afterCash.partSales.costTiyn - before.partSales.costTiyn, 400_000);
  assert.equal(afterCash.partSales.unavailable, false);

  const digestAfterCash = await digest();
  assert.equal(digestAfterCash.warehouseRevenueTiyn - digestBefore.warehouseRevenueTiyn, 600_000, "вечерняя сводка — та же цифра по факту");
  assert.equal(digestAfterCash.warehouseSales - digestBefore.warehouseSales, 1);
  assert.equal(digestCash(digestAfterCash) - digestCash(digestBefore), 600_000, "и в кассе сводки наличные за детали");

  // Опт СТО под запись: 1 шт по прайсу — в выручку и кассу не идёт, в дебиторку идёт.
  const created = await call(buyersRoute.POST, request("/api/storage/buyers", { body: { name: "СТО Факт", phone: "+7 701 000 00 18", markupPercent: "0" } }));
  const workshopId = Number((created.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Факт")!.id);
  const credit = await call(orderRoute.POST, request("/api/storage/order", { body: {
    lines: [{ type: "part", itemId: filter.id, quantity: 1 }], buyerKind: "workshop", workshopId, paymentMethod: "transfer", paid: false,
  } }));
  assert.equal(credit.status, 201, JSON.stringify(credit.body));
  const afterCredit = await summary();
  assert.equal(Number(afterCredit.metrics.revenueTiyn), Number(afterCash.metrics.revenueTiyn), "неоплаченный опт в выручку не попал");
  assert.equal(byMethod(afterCredit, "transfer"), byMethod(afterCash, "transfer"), "и в кассу не попал");
  assert.equal(afterCredit.partSales.unpaidTiyn - afterCash.partSales.unpaidTiyn, 500_000, "а в дебиторке виден");
  const digestAfterCredit = await digest();
  assert.equal(Number(digestAfterCredit.warehouseUnpaidTiyn ?? 0) - Number(digestBefore.warehouseUnpaidTiyn ?? 0), 500_000);
  assert.equal(digestAfterCredit.warehouseRevenueTiyn, digestAfterCash.warehouseRevenueTiyn);

  // Полка вручную (владелец, без заказ-наряда) считается как раньше — по движению.
  const { sellWarehouseStock } = await import("../../src/lib/warehouse.ts");
  await sellWarehouseStock(db, filter.id, 1, "чек-77", "продажа с полки вручную", async () => undefined);
  const afterShelf = await summary();
  assert.equal(Number(afterShelf.metrics.warehouseRevenueTiyn) - Number(afterCredit.metrics.warehouseRevenueTiyn), 500_000, "ручная полка — по прайсу движения, как и была");
});

test("продажа СТО записана как оплаченная по ошибке: кнопка «В долг» переводит её в долг и обратно", async () => {
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const workshop = await call(buyersRoute.POST, request("/api/storage/buyers", { body: { name: "СТО Долговое", phone: "+7 707 900 11 22" }, cookie: ownerCookie }));
  const workshopId = Number((workshop.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Долговое")!.id);
  const barrel = await call(containersRoute.POST, request("/api/storage/containers", { body: {
    productId, code: "DRUM-DEBT-1", nominalMl: 208_000, status: "open", costPerLiterKzt: 2_000,
  }, cookie: ownerCookie }));
  assert.equal(barrel.status, 201, JSON.stringify(barrel.body));
  const containerId = Number((barrel.body.container as JsonBody).id);

  // Менеджер не снял галочку «оплачено» — долг не появился.
  const sale = await call(saleRoute.POST, request("/api/storage/sale", { body: {
    containerId, volumeMl: 27_000, buyerKind: "workshop", workshopId, paymentMethod: "cash", paid: true, note: "опт",
  } }));
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const saleId = Number((sale.body.sale as JsonBody).id);
  const debtOf = async () => {
    const buyers = await call(buyersRoute.GET, request("/api/storage/buyers"));
    return Number((buyers.body.buyers as JsonBody[]).find((buyer) => Number(buyer.id) === workshopId)?.unpaidTiyn ?? 0);
  };
  assert.equal(await debtOf(), 0, "оплаченная продажа долга не даёт");

  const toDebt = await call(saleRoute.PATCH, request("/api/storage/sale", { method: "PATCH", body: { saleId, paid: false } }));
  assert.equal(toDebt.status, 200, JSON.stringify(toDebt.body));
  // Опт для СТО — по закупке, без наценки: 27 л × 2 000 ₸.
  assert.equal(await debtOf(), 27 * 2_000 * 100, "27 л по опту легли в долг СТО");

  const back = await call(saleRoute.PATCH, request("/api/storage/sale", { method: "PATCH", body: { saleId, paid: true } }));
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(await debtOf(), 0, "деньги пришли — долг снят");

  // Розничную продажу в долг не переводим: под запись берут только СТО.
  const retail = await call(saleRoute.POST, request("/api/storage/sale", { body: {
    containerId, volumeMl: 1_000, buyerKind: "walk_in", paymentMethod: "cash", paid: true, note: "розница",
  } }));
  const retailId = Number((retail.body.sale as JsonBody).id);
  const refused = await call(saleRoute.PATCH, request("/api/storage/sale", { method: "PATCH", body: { saleId: retailId, paid: false } }));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /только СТО/);
});

test("тару, которую приняли по ошибке и уже продавали, можно удалить после возврата продажи", async () => {
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const ownerContainers = await import("../../src/app/api/owner/containers/route.ts");
  const returnRoute = await import("../../src/app/api/storage/sale/return/route.ts");
  const barrel = await call(containersRoute.POST, request("/api/storage/containers", { body: {
    productId, code: "DRUM-DUP-1", nominalMl: 208_000, status: "open", costPerLiterKzt: 2_000,
  }, cookie: ownerCookie }));
  assert.equal(barrel.status, 201, JSON.stringify(barrel.body));
  const containerId = Number((barrel.body.container as JsonBody).id);
  const sale = await call(saleRoute.POST, request("/api/storage/sale", { body: {
    containerId, volumeMl: 27_000, buyerKind: "walk_in", paymentMethod: "cash", paid: true, note: "ошибочная продажа",
  } }));
  const saleId = Number((sale.body.sale as JsonBody).id);

  // Пока продажа живая — удалять нельзя, и сервер подсказывает, что делать.
  const refused = await call(ownerContainers.POST, request("/api/owner/containers", { body: {
    containerId, action: "delete", reason: "приняли дважды, убираем дубль",
  }, cookie: ownerCookie }));
  assert.equal(refused.status >= 400, true, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /Оформите возврат/);

  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "продали по ошибке, масло вернулось" } }));
  assert.equal(returned.status, 200, JSON.stringify(returned.body));

  const deleted = await call(ownerContainers.POST, request("/api/owner/containers", { body: {
    containerId, action: "delete", reason: "приняли дважды, убираем дубль",
  }, cookie: ownerCookie }));
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM containers WHERE id = ?").get<{ total: number }>(containerId))?.total), 0, "тара удалена");
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM oil_sales WHERE container_id = ?").get<{ total: number }>(containerId))?.total), 0, "возвращённая продажа ушла вместе с тарой");
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ?").get<{ total: number }>(containerId))?.total), 0, "движения тоже");
});

test("СТО, заведённое по ошибке, удаляется — но только когда за ним ничего не числится", async () => {
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const created = await call(buyersRoute.POST, request("/api/storage/buyers", { body: { name: "СТО Ошибочное", phone: "+7 707 000 00 11" }, cookie: ownerCookie }));
  const workshopId = Number((created.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Ошибочное")!.id);
  const barrel = await call(containersRoute.POST, request("/api/storage/containers", { body: {
    productId, code: "DRUM-DEL-1", nominalMl: 208_000, status: "open", costPerLiterKzt: 2_000,
  }, cookie: ownerCookie }));
  const containerId = Number((barrel.body.container as JsonBody).id);
  const sale = await call(saleRoute.POST, request("/api/storage/sale", { body: {
    containerId, volumeMl: 4_000, buyerKind: "workshop", workshopId, paymentMethod: "cash", paid: true, note: "ошиблись покупателем",
  } }));
  const saleId = Number((sale.body.sale as JsonBody).id);

  // Пока отпуск живой — удалять нельзя, даже владельцу.
  const refused = await call(buyersRoute.DELETE, request("/api/storage/buyers", { method: "DELETE", body: { workshopId }, cookie: ownerCookie }));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /оформите возврат|рассчитайтесь/i);

  // Менеджеру удаление недоступно даже после возврата.
  const returnRoute = await import("../../src/app/api/storage/sale/return/route.ts");
  const returned = await call(returnRoute.POST, request("/api/storage/sale/return", { body: { saleId, reason: "ошиблись покупателем, масло на месте" } }));
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  const byManager = await call(buyersRoute.DELETE, request("/api/storage/buyers", { method: "DELETE", body: { workshopId } }));
  assert.equal(byManager.status, 401, JSON.stringify(byManager.body));

  const removed = await call(buyersRoute.DELETE, request("/api/storage/buyers", { method: "DELETE", body: { workshopId }, cookie: ownerCookie }));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((removed.body.removed as JsonBody).name, "СТО Ошибочное");
  assert.equal((removed.body.buyers as JsonBody[]).some((buyer) => Number(buyer.id) === workshopId), false, "из списка ушёл");
  // Возвращённая продажа осталась в журнале дня, но уже без СТО.
  const orphan = await db.prepare("SELECT workshop_id AS workshopId, returned_at AS returnedAt FROM oil_sales WHERE id = ?").get<{ workshopId: number | null; returnedAt: string | null }>(saleId);
  assert.equal(orphan?.workshopId, null);
  assert.ok(orphan?.returnedAt, "и осталась возвращённой");
});
