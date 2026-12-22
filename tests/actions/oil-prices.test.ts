import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Выгрузка цен масел (09.10.2026): цена клиенту — та же, что у стойки
 * (бочка по наценке бочки, канистра по наценке канистры), рядом закупка и
 * остаток на складе. Без секрета и без входа владельца — 401.
 * Запуск: node --test --experimental-strip-types tests/actions/oil-prices.test.ts
 */

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-oil-prices-")), "prices.db");
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-oil-prices-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";
process.env.CRON_SECRET = "cron-secret-for-oil-prices-test-0123456789abcdef";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.resolve(`src/${target}`)).href;
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const route = await import("../../src/app/api/maintenance/oil-prices/route.ts");
const db = getDb();

type Priced = {
  id: number; costPerLiterTiyn: number; salePricePerLiterTiyn: number; canisterPricePerLiterTiyn: number;
  stock: { drums: number; drumMl: number; canisters: number; canisterMl: number; canisterCostPerLiterTiyn: number | null } | null;
};

test("цены масел: бочка и канистра по наценкам стойки, остаток склада; без ключа — 401", async () => {
  const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES ('Прайс Тест 5W-30', '5W-30', 'API SP', 450000)`).run()).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, opened_at, cost_per_liter_tiyn)
    VALUES (?, 'BARREL-PRICE-1', 208000, 150000, 'open', CURRENT_TIMESTAMP, 300000)`).run(productId);
  await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind, cost_per_liter_tiyn)
    VALUES (?, 'CAN-PRICE-1', 4000, 4000, 'sealed', 'canister', 300000)`).run(productId);

  await db.prepare(`INSERT INTO warehouse_items (sku, name, category, quantity, cost_tiyn, sale_price_tiyn)
    VALUES ('SM-PRICE-1', 'Фильтр масляный SCT SM 101', 'Фильтр масляный', 3, 250000, 450000)`).run();

  const denied = await route.GET(new Request("https://nnn.local/api/maintenance/oil-prices"));
  assert.equal(denied.status, 401);

  const response = await route.GET(new Request("https://nnn.local/api/maintenance/oil-prices", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
  assert.equal(response.status, 200);
  const body = await response.json() as {
    markups: { drum: number; canister: number }; products: Priced[];
    containers: Array<{ code: string; retailPerLiterTiyn: number }>; parts: Array<{ sku: string; salePriceTiyn: number }>;
  };
  const product = body.products.find((entry) => entry.id === productId);
  assert.ok(product, "масло в выгрузке");
  assert.equal(product.costPerLiterTiyn, 300_000, "закупка — от живой бочки");
  assert.equal(product.salePricePerLiterTiyn, Math.round(300_000 * (1 + body.markups.drum / 100)), "из бочки — по наценке бочки");
  assert.ok(product.canisterPricePerLiterTiyn > product.salePricePerLiterTiyn, "из канистры дороже: наценка канистры выше");
  assert.deepEqual({ drums: product.stock?.drums, drumMl: product.stock?.drumMl, canisters: product.stock?.canisters, canisterMl: product.stock?.canisterMl },
    { drums: 1, drumMl: 150_000, canisters: 1, canisterMl: 4_000 });
  assert.equal(product.stock?.canisterCostPerLiterTiyn, 300_000, "закупка канистры — от её собственной цены");
  const canister = body.containers.find((container) => container.code === "CAN-PRICE-1");
  assert.equal(canister?.retailPerLiterTiyn, Math.round(300_000 * (1 + body.markups.canister / 100)), "канистра «с собой» — по наценке канистры");
  assert.ok(body.parts.some((part) => part.sku === "SM-PRICE-1" && part.salePriceTiyn === 450_000), "фильтр со своей ценой склада");
});

test("фасовки канистр для списка на приёмке: у каждого объёма своя цена, штуки посчитаны", async () => {
  const { canisterPacksByProduct } = await import("../../src/lib/oil-catalog-pricing.server.ts");
  const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES ('Фасовки Тест 0W-20', '0W-20', 'API SP', 0)`).run()).lastInsertRowid);
  // Литровая с ценником 17 000 ₸ за литр (так её вбили при приходе), две четвёрки — по наценке канистры.
  await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind, cost_per_liter_tiyn, sale_price_per_liter_tiyn)
    VALUES (?, 'PACK-1L', 1000, 1000, 'sealed', 'canister', 650000, 1700000)`).run(productId);
  for (const code of ["PACK-4L-A", "PACK-4L-B"]) {
    await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind, cost_per_liter_tiyn)
      VALUES (?, ?, 4000, 4000, 'sealed', 'canister', 580000)`).run(productId, code);
  }
  const packs = (await canisterPacksByProduct(db)).get(productId);
  assert.deepEqual(packs?.map((pack) => [pack.nominalMl, pack.count]), [[1000, 1], [4000, 2]]);
  assert.equal(packs?.[0].pricePerLiterTiyn, 1_700_000, "литровая — по своему ценнику: менеджер увидит 17 000 ₸ за канистру");
  assert.equal(packs?.[1].pricePerLiterTiyn, Math.round(580_000 * 1.4), "четвёрка — по наценке канистры 40 %");
});
