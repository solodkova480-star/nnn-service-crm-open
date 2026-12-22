import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Фильтры на полке (03.11.2026): продажа списывает штуку и ложится в кассу со
 * способом оплаты (раньше «Продать» на вкладке запчастей давал «способ не
 * указан»); заканчивающиеся фильтры видны на складе, на стойке менеджера и
 * строкой в вечерней сводке — без отдельного WhatsApp.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/parts-low-stock.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-parts-low-")), "parts.db");
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-parts-low-stock-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.WAPPI_API_TOKEN;
delete process.env.WAPPI_PROFILE_ID;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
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
const { findLowStockParts, lowStockPartsText } = await import("../../src/lib/warehouse.ts");
const { buildAccountingReport } = await import("../../src/lib/accounting.server.ts");
const { buildDailyDigest, formatDailyDigest } = await import("../../src/lib/daily-digest.server.ts");
const { setSetting, SETTING_KEYS } = await import("../../src/lib/settings.server.ts");
const warehouseRoute = await import("../../src/app/api/owner/warehouse/route.ts");
const orderRoute = await import("../../src/app/api/storage/order/route.ts");
const bootstrapRoute = await import("../../src/app/api/manager/bootstrap/route.ts");

const db = getDb();
const owner = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
const manager = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
const post = (handler: (request: Request) => Promise<Response>, url: string, body: unknown, cookie = owner) => handler(new Request(`https://nnn.local${url}`, {
  method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
}));

async function filter(sku: string, quantity: number, salePriceTiyn = 130_000, available = true) {
  const response = await post(warehouseRoute.POST, "/api/owner/warehouse", {
    action: "create", sku, name: "Фильтр масляный", category: "Фильтр масляный", unit: "шт", quantity, costTiyn: 72_500, salePriceTiyn, available,
  });
  assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
  return (await response.json() as { item: { id: number } }).item.id;
}

test("продажа фильтра с полки: штука списана, продажа в кассе со способом оплаты", async () => {
  const itemId = await filter("SPH 4025", 2);
  const sold = await post(orderRoute.POST, "/api/storage/order", {
    lines: [{ type: "part", itemId, quantity: 1 }], buyerKind: "walk_in", paymentMethod: "kaspi", paid: true, note: "", requestId: "parts-sale-test-1",
  }, manager);
  assert.equal(sold.status, 201, JSON.stringify(await sold.clone().json()));
  const item = await db.prepare("SELECT quantity FROM warehouse_items WHERE id = ?").get<{ quantity: number }>(itemId);
  assert.equal(Number(item?.quantity), 1, "со склада ушла одна штука");
  const sale = await db.prepare("SELECT quantity, amount_tiyn AS amountTiyn, payment_method AS method, paid FROM storage_part_sales WHERE item_id = ?")
    .get<{ quantity: number; amountTiyn: number; method: string; paid: number }>(itemId);
  assert.deepEqual({ quantity: Number(sale?.quantity), amountTiyn: Number(sale?.amountTiyn), method: sale?.method, paid: Number(sale?.paid) },
    { quantity: 1, amountTiyn: 130_000, method: "kaspi", paid: 1 });
  const report = await buildAccountingReport(db, { from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString() });
  const kaspi = report.cash.rows.find((row) => row.method === "kaspi");
  assert.equal(kaspi?.partSalesTiyn, 130_000, `1 300 ₸ за фильтр — в Kaspi, а не «способ не указан»: ${JSON.stringify(report.cash.rows)}`);
  assert.ok(!report.cash.rows.some((row) => row.method === "none" || row.method === "other"), "без продаж «способ не указан»");

  // Последняя штука ушла — продать больше, чем есть, нельзя.
  const tooMany = await post(orderRoute.POST, "/api/storage/order", {
    lines: [{ type: "part", itemId, quantity: 5 }], buyerKind: "walk_in", paymentMethod: "cash", paid: true, note: "", requestId: "parts-sale-test-2",
  }, manager);
  assert.equal(tooMany.status, 409);
});

test("заканчивающиеся фильтры: в продаже и не больше порога; снятые с продажи не тревожат", async () => {
  await filter("SPH 4030", 0);
  await filter("STG 1058", 1);
  await filter("SPH 4031", 10);
  await filter("SPK 801", 0, 0, false);
  const low = await findLowStockParts(db, 1);
  assert.deepEqual(low.map((part) => part.sku), ["SPH-4030", "SPH-4025", "STG-1058"], "сначала закончившиеся, снятый с продажи SPK 801 не в списке");
  assert.match(lowStockPartsText(low, 2), /^SPH-4030 — 0 шт, SPH-4025 — 1 шт и ещё 1$/);
  assert.deepEqual((await findLowStockParts(db, 0)).map((part) => part.sku), ["SPH-4030"], "порог 0 — только закончившиеся");
});

test("стойка менеджера и вечерняя сводка предупреждают о заканчивающихся фильтрах", async () => {
  await setSetting(SETTING_KEYS.partsLowStockQuantity, "1", db);
  const bootstrap = await bootstrapRoute.GET(new Request("https://nnn.local/api/manager/bootstrap", { headers: { cookie: manager } }));
  assert.equal(bootstrap.status, 200);
  const warnings = (await bootstrap.json() as { configurationWarnings: string[] }).configurationWarnings;
  assert.ok(warnings.some((warning) => /Заканчиваются фильтры \(3\): SPH-4030 — 0 шт/.test(warning)), warnings.join(" | "));

  const text = formatDailyDigest(await buildDailyDigest(db));
  assert.match(text, /📦 Заканчиваются фильтры \(3\): SPH-4030 — 0 шт, SPH-4025 — 1 шт, STG-1058 — 1 шт — пора заказать/);
});
