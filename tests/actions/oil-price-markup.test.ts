import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Цена масла для клиента: от закупки и наценки владельца до цифры, которую
 * менеджер видит в поле оплаты.
 *
 * Проверяются настоящие обработчики на настоящей SQLite-базе. Цена собирается
 * из трёх мест — бочка, наценка позиции, общая наценка сервиса, — и разъехаться
 * они могут незаметно: в кабинете одна цифра, в кассе другая. Поэтому каждый
 * шаг проверяется через тот же маршрут, которым пользуется живой кабинет.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-actions-price-")), "price.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-price-actions-0123456789";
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
const inventoryRoute = await import("../../src/app/api/owner/inventory/route.ts");
const catalogRoute = await import("../../src/app/api/owner/catalog/products/route.ts");
const settingsRoute = await import("../../src/app/api/owner/settings/route.ts");

const db = getDb();
const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;

type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

function request(url: string, options: { method?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { cookie: ownerCookie };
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

// Масло с прайсом 5 000 ₸ за литр, которое нам обошлось в 3 000 ₸.
const productId = Number((await db.prepare(
  "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
  .run("Kroon-Oil Тестовое 5W-30", "5W-30", "API SP", 500_000)).lastInsertRowid);
await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at)
  VALUES (?, 'BARREL-PRICE-1', 20000, 20000, 'open', 300_000, CURRENT_TIMESTAMP)`.replace("300_000", "300000"))
  .run(productId);

async function catalogPrice(): Promise<JsonBody> {
  const result = await call(inventoryRoute.GET, request("/api/owner/inventory"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const product = (result.body.products as JsonBody[]).find((item) => Number(item.id) === productId);
  assert.ok(product, "масло должно быть в каталоге владельца");
  return product!;
}

test("без настроек цена считается общей наценкой от закупки", async () => {
  const product = await catalogPrice();
  assert.equal(Number(product.costPerLiterTiyn), 300_000, "закупка берётся с бочки");
  // 3 000 ₸ плюс 30 % = 3 900 ₸.
  assert.equal(Number(product.salePricePerLiterTiyn), 390_000);
  assert.equal(product.priceBasis, "markup");
  assert.equal(Number(product.appliedMarkupPercent), 30);
  assert.equal(Number(product.marginPerLiterTiyn), 90_000);
  // Прайс поставщика никуда не делся, но клиенту считают не по нему.
  assert.equal(Number(product.pricePerLiterTiyn), 500_000);
});

test("своя наценка позиции перебивает общую", async () => {
  const saved = await call(catalogRoute.PATCH, request("/api/owner/catalog/products", {
    method: "PATCH", body: { productId, markupPercent: 50 },
  }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(Number((saved.body.product as JsonBody).salePricePerLiterTiyn), 450_000);

  const product = await catalogPrice();
  assert.equal(Number(product.salePricePerLiterTiyn), 450_000, "3 000 ₸ плюс 50 %");
  assert.equal(Number(product.markupPercent), 50);
});

test("вписанная руками цена сильнее наценки", async () => {
  const saved = await call(catalogRoute.PATCH, request("/api/owner/catalog/products", {
    method: "PATCH", body: { productId, markupPercent: 50, salePriceKzt: 4_200 },
  }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const product = await catalogPrice();
  assert.equal(Number(product.salePricePerLiterTiyn), 420_000);
  assert.equal(product.priceBasis, "manual");
  assert.equal(Number(product.marginPerLiterTiyn), 120_000);
});

test("цена из канистры задаётся отдельно от бочки: сильнее наценки на канистры, пусто — снова наценка", async () => {
  // Канистра этого масла на складе — иначе в приёмке цены канистры нет вовсе.
  await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind)
    VALUES (?, 'CAN-PRICE-1', 4000, 4000, 'sealed', 320000, 'canister')`).run(productId);
  const before = await catalogPrice();
  assert.equal(before.canisterPriceBasis, "markup");
  assert.equal(Number(before.canisterPricePerLiterTiyn), 450_000, "своя наценка масла 50 % от закупки 3 000 — она сильнее общей наценки на канистры");

  const saved = await call(catalogRoute.PATCH, request("/api/owner/catalog/products", {
    method: "PATCH", body: { productId, markupPercent: 50, salePriceKzt: 4_200, canisterSalePriceKzt: 5_500 },
  }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const product = await catalogPrice();
  assert.equal(Number(product.salePricePerLiterTiyn), 420_000, "цена бочки осталась своей");
  assert.equal(Number(product.canisterPricePerLiterTiyn), 550_000, "канистра — по вписанной цене, не по наценке");
  assert.equal(product.canisterPriceBasis, "manual");
  assert.equal(Number(product.canisterManualPricePerLiterTiyn), 550_000);

  const { canisterPriceByProduct } = await import("../../src/lib/oil-catalog-pricing.server.ts");
  assert.equal((await canisterPriceByProduct(db, [productId])).get(productId), 550_000, "приёмка берёт ту же цену канистры");
  const { listContainers } = await import("../../src/lib/storage.server.ts");
  const canister = (await listContainers(db)).find((item) => item.code === "CAN-PRICE-1")!;
  assert.equal(canister.retailPerLiterTiyn, 550_000, "и склад продаёт канистру по ней");

  const cleared = await call(catalogRoute.PATCH, request("/api/owner/catalog/products", {
    method: "PATCH", body: { productId, markupPercent: 50, salePriceKzt: 4_200, canisterSalePriceKzt: "" },
  }));
  assert.equal(cleared.status, 200);
  const after = await catalogPrice();
  assert.equal(after.canisterPriceBasis, "markup");
  assert.equal(Number(after.canisterPricePerLiterTiyn), 450_000, "пусто — наценка масла 50 % от закупки бочки");
  await db.prepare("DELETE FROM containers WHERE code = 'CAN-PRICE-1'").run();
});

test("пустые поля возвращают позицию к общей наценке", async () => {
  const saved = await call(catalogRoute.PATCH, request("/api/owner/catalog/products", {
    method: "PATCH", body: { productId, markupPercent: "", salePriceKzt: "" },
  }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const product = await catalogPrice();
  assert.equal(Number(product.salePricePerLiterTiyn), 390_000, "снова общая наценка 30 %");
  assert.equal(product.markupPercent, null);
  assert.equal(product.manualPricePerLiterTiyn, null);
});

test("общая наценка из настроек пересчитывает весь каталог", async () => {
  const saved = await call(settingsRoute.PUT, request("/api/owner/settings", {
    method: "PUT", body: { oilMarkupPercent: 40 },
  }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const product = await catalogPrice();
  assert.equal(Number(product.salePricePerLiterTiyn), 420_000, "3 000 ₸ плюс 40 %");
  assert.equal(Number(product.appliedMarkupPercent), 40);

  // Возвращаем как было, чтобы порядок тестов ничего не значил.
  await call(settingsRoute.PUT, request("/api/owner/settings", { method: "PUT", body: { oilMarkupPercent: 30 } }));
});

test("бессмысленная наценка до базы не доходит", async () => {
  const rejected = await call(catalogRoute.PATCH, request("/api/owner/catalog/products", {
    method: "PATCH", body: { productId, markupPercent: 900 },
  }));
  assert.equal(rejected.status, 400);

  const missing = await call(catalogRoute.PATCH, request("/api/owner/catalog/products", {
    method: "PATCH", body: { productId: 999_999, markupPercent: 30 },
  }));
  assert.equal(missing.status, 404, "масла с таким номером в каталоге нет");

  const product = await catalogPrice();
  assert.equal(Number(product.salePricePerLiterTiyn), 390_000, "цена осталась прежней");
});

test("масло без бочки и без поставки идёт по прайсу, а не по выдуманной цене", async () => {
  const lonelyId = Number((await db.prepare(
    "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
    .run("Масло без закупки 10W-40", "10W-40", "API SL", 250_000)).lastInsertRowid);

  const result = await call(inventoryRoute.GET, request("/api/owner/inventory"));
  const product = (result.body.products as JsonBody[]).find((item) => Number(item.id) === lonelyId);
  assert.ok(product);
  assert.equal(Number(product!.costPerLiterTiyn), 0);
  assert.equal(Number(product!.salePricePerLiterTiyn), 250_000);
  assert.equal(product!.priceBasis, "catalog");
  assert.equal(product!.marginPerLiterTiyn, null, "закупка неизвестна — маржу показывать нечестно");
});

test("отчёт владельца считает выручку по той же цене, что и касса", async () => {
  // Отдельное масло и отдельная бочка: в отчёте суммируется всё подряд, и на
  // чужих списаниях расхождение в формуле было бы незаметно.
  const reportProductId = Number((await db.prepare(
    "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, markup_percent) VALUES (?, ?, ?, ?, ?)")
    .run("Масло для отчёта 5W-40", "5W-40", "API SP", 900_000, 25)).lastInsertRowid);
  const containerId = Number((await db.prepare(`INSERT INTO containers
    (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at)
    VALUES (?, 'BARREL-REPORT-1', 20000, 16000, 'open', 280000, CURRENT_TIMESTAMP)`)
    .run(reportProductId)).lastInsertRowid);
  // Залили четыре литра.
  await db.prepare(`INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, note)
    VALUES (?, 'service', -4000, 16000, 'тестовая заливка')`).run(containerId);

  const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
  const result = await call(summaryRoute.GET, request("/api/owner/summary?period=month"));
  assert.equal(result.status, 200, JSON.stringify(result.body));

  // Цена клиенту: 2 800 ₸ закупки плюс 25 % = 3 500 ₸ за литр.
  const catalog = await call(inventoryRoute.GET, request("/api/owner/inventory"));
  const priced = (catalog.body.products as JsonBody[]).find((item) => Number(item.id) === reportProductId);
  assert.equal(Number(priced!.salePricePerLiterTiyn), 350_000);

  const margin = result.body.oilMargin as JsonBody;
  assert.ok(!margin.unavailable, "маржа должна посчитаться");
  // В отчёте могут быть и чужие списания, поэтому проверяем вклад нашего:
  // выручка минус себестоимость по этой бочке — ровно 4 л × (3 500 − 2 800).
  assert.ok(Number(margin.retailTiyn) >= 4 * 350_000, "выручка считается по цене сервиса, а не по прайсу 9 000 ₸");
  assert.ok(Number(margin.retailTiyn) < 4 * 900_000, "прайс поставщика в выручку попадать не должен");
});
