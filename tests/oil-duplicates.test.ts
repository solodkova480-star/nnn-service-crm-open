import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";
import { findSameOil, groupOilDuplicates, normalizeOilName, oilDuplicateKey } from "../src/lib/oil-duplicates.ts";
import { createCatalogOil, parseCatalogOil } from "../src/lib/owner-catalog.ts";

/**
 * Одно масло — одна карточка: правило «то же масло» и приход в существующую
 * карточку вместо второй (как было с канистрами 4 л и 1 л KRAFT на бою).
 */
test("то же масло: регистр, пробелы и пустые скобки не мешают; другое название — другое масло", () => {
  assert.equal(normalizeOilName("LUBE GDI ( )"), "lube gdi");
  assert.equal(normalizeOilName("  Divinol   ASN "), "divinol asn");
  assert.equal(oilDuplicateKey({ name: "KRAFT 5W-30", viscosity: "5w30" }), oilDuplicateKey({ name: "kraft 5w-30", viscosity: "5W-30" }));
  assert.notEqual(oilDuplicateKey({ name: "LUBE GDI", viscosity: "5W-30" }), oilDuplicateKey({ name: "LUBE GDI SN GF-5", viscosity: "5W-30" }));
  assert.notEqual(oilDuplicateKey({ name: "Divinol ASN", viscosity: "5W-30" }), oilDuplicateKey({ name: "Divinol ASN", viscosity: "5W-40" }));
  assert.notEqual(oilDuplicateKey({ name: "Total", viscosity: "ATF", category: "oil" }), oilDuplicateKey({ name: "Total", viscosity: "ATF", category: "psf" }));
  assert.equal(findSameOil([{ id: 5, name: "Divinol ASN", viscosity: "5W-30" }, { id: 3, name: "divinol asn", viscosity: "5W-30" }], { name: "DIVINOL ASN", viscosity: "5W-30" })?.id, 3);
});

test("группы дублей: выживает каталожная, затем с ценой, затем с бочкой; две каталожные не склеиваются", () => {
  const base = { viscosity: "5W-30", category: "oil", liveDrums: 0, liveCanisters: 0, containers: 0, isCatalog: false, hasManualPrice: false };
  const groups = groupOilDuplicates([
    { ...base, id: 38, name: "Divinol ASN", liveCanisters: 2, containers: 3 },
    { ...base, id: 37, name: "Divinol ASN", liveDrums: 1, containers: 1 },
    { ...base, id: 40, name: "KRAFT 5W-30", liveCanisters: 4, containers: 4 },
    { ...base, id: 39, name: "KRAFT 5W-30", liveCanisters: 4, containers: 4, hasManualPrice: true },
    { ...base, id: 1, name: "Cat Oil", isCatalog: true },
    { ...base, id: 2, name: "Cat Oil", isCatalog: true },
    { ...base, id: 60, name: "Single" },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find((group) => group.survivor.name === "Divinol ASN")?.survivor.id, 37, "с бочкой");
  assert.equal(groups.find((group) => group.survivor.name === "KRAFT 5W-30")?.survivor.id, 39, "с ценой");
});

function catalogDb() {
  const native = new Database(":memory:");
  native.exec(`
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, viscosity TEXT NOT NULL, approvals TEXT NOT NULL,
      price_per_liter_tiyn INTEGER NOT NULL, markup_percent REAL, sale_price_per_liter_tiyn INTEGER,
      category TEXT NOT NULL DEFAULT 'oil', archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE containers (id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL, code TEXT NOT NULL UNIQUE, nominal_ml INTEGER NOT NULL,
      remaining_ml INTEGER NOT NULL, status TEXT NOT NULL, cost_per_liter_tiyn INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'drum',
      sale_price_per_liter_tiyn INTEGER, opened_at TEXT);
    CREATE TABLE stock_movements (id INTEGER PRIMARY KEY, container_id INTEGER NOT NULL, order_id INTEGER, job_id INTEGER, type TEXT NOT NULL,
      delta_ml INTEGER NOT NULL, balance_after_ml INTEGER NOT NULL);
  `);
  return { native, crm: createSqliteCrmDatabase(native) };
}
const noAudit = async (_tx: CrmDatabase, _productId: number, _action: string, _details: Record<string, unknown>) => {};

test("приход того же масла кладёт тару в существующую карточку, а не заводит вторую", async (context) => {
  const { native, crm } = catalogDb();
  context.after(() => native.close());
  const receive = async (name: string, ml: number, code: string, price = 0) => {
    const parsed = parseCatalogOil({ name, viscosity: "5W-30", approvals: "", pricePerLiterTiyn: price, initialMl: ml, available: false, status: "sealed", containerCode: code, kind: "canister", quantity: 1, costPerLiterKzt: 2960 });
    assert.ok(parsed.success);
    if (!parsed.success) throw new Error("parse");
    return createCatalogOil(crm, parsed.data, noAudit);
  };
  const count = (sql: string) => Number((native.prepare(sql).get() as { total: number }).total);
  const first = await receive("KRAFT 5W-30", 4000, "CAN-KRAFT-1");
  const second = await receive("kraft  5w-30", 1000, "CAN-KRAFT-2", 650000);
  assert.equal(first.joinedExisting, false);
  assert.equal(second.joinedExisting, true);
  assert.equal(second.id, first.id);
  assert.equal(count("SELECT COUNT(*) AS total FROM products"), 1, "одна карточка");
  assert.deepEqual((native.prepare("SELECT product_id AS productId FROM containers ORDER BY code").all() as Array<{ productId: number }>).map((row) => Number(row.productId)), [first.id, first.id]);
  const price = () => Number((native.prepare("SELECT sale_price_per_liter_tiyn AS price FROM products WHERE id = ?").get(first.id) as { price: number }).price);
  assert.equal(price(), 650000, "цена со второго прихода встала, раз своей не было");
  const third = await receive("KRAFT 5W-30", 4000, "CAN-KRAFT-3", 999900);
  assert.equal(third.id, first.id);
  assert.equal(price(), 650000, "вбитую цену не перетирает");
  const other = await receive("KRAFT 5W-30 Pro", 4000, "CAN-KRAFT-4");
  assert.notEqual(other.id, first.id, "другое название — другая карточка");
});
