import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";
import {
  createWarehouseItem,
  DuplicateWarehouseSkuError,
  ensureWarehouseSchema,
  parseWarehouseMutation,
  receiveWarehouseStock,
  sellWarehouseStock,
  setWarehouseAvailability,
  WarehouseInsufficientQuantityError,
  WarehouseUnavailableError,
} from "../src/lib/warehouse.ts";

function warehouseDb() {
  const native = new Database(":memory:");
  native.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE warehouse_items (
      id INTEGER PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      unit TEXT NOT NULL,
      quantity REAL NOT NULL,
      cost_tiyn INTEGER NOT NULL,
      sale_price_tiyn INTEGER NOT NULL,
      availability TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE warehouse_movements (
      id INTEGER PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES warehouse_items(id),
      type TEXT NOT NULL,
      delta_quantity REAL NOT NULL,
      balance_after_quantity REAL NOT NULL,
      unit_cost_tiyn INTEGER NOT NULL,
      unit_sale_price_tiyn INTEGER NOT NULL,
      reference TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE audit_events (id INTEGER PRIMARY KEY, action TEXT NOT NULL, item_id INTEGER NOT NULL, details TEXT NOT NULL);
  `);
  return { native, crm: createSqliteCrmDatabase(native) };
}

async function writeAudit(tx: CrmDatabase, itemId: number, action: string, details: Record<string, unknown>) {
  await tx.prepare("INSERT INTO audit_events (action, item_id, details) VALUES (?, ?, ?)")
    .run(action, itemId, JSON.stringify(details));
}

test("normalizes a piece-goods SKU and rejects client-owned extra fields", () => {
  const parsed = parseWarehouseMutation({
    action: "create", sku: " eng honda/001 ", name: "Honda K20A", category: "Двигатель", unit: "шт",
    quantity: 1, costTiyn: 18000000, salePriceTiyn: 25000000, available: true,
  });
  assert.deepEqual(parsed, {
    success: true,
    data: {
      action: "create", sku: "ENG-HONDA/001", name: "Honda K20A", category: "Двигатель", unit: "шт",
      quantity: 1, costTiyn: 18000000, salePriceTiyn: 25000000, available: true,
    },
  });
  assert.equal(parseWarehouseMutation({ action: "sale", itemId: 1, quantity: 1, reference: "x", note: "", balanceAfterQuantity: 0 }).success, false);
});

test("can bootstrap the private warehouse schema for a fresh local database", async (context) => {
  const native = new Database(":memory:");
  context.after(() => native.close());
  await ensureWarehouseSchema(createSqliteCrmDatabase(native));
  const tables = native.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('warehouse_items','warehouse_movements') ORDER BY name").all() as Array<{ name: string }>;
  assert.deepEqual(tables, [{ name: "warehouse_items" }, { name: "warehouse_movements" }]);
});

test("records creation, receipt and sale as atomic quantity movements", async (context) => {
  const { native, crm } = warehouseDb();
  context.after(() => native.close());
  const item = await createWarehouseItem(crm, {
    sku: "ENGINE-K20A-001", name: "Honda K20A", category: "Двигатель", unit: "шт",
    quantity: 1, costTiyn: 18000000, salePriceTiyn: 25000000, available: true,
  }, writeAudit);
  assert.equal(item.id, 1);
  await receiveWarehouseStock(crm, item.id, 2, "INV-1", "Приход", writeAudit);
  await sellWarehouseStock(crm, item.id, 1.5, "SALE-1", "Продажа", writeAudit);
  assert.deepEqual(native.prepare("SELECT quantity, availability FROM warehouse_items WHERE id=1").get(), { quantity: 1.5, availability: "available" });
  assert.deepEqual(native.prepare(`SELECT type, delta_quantity AS deltaQuantity, balance_after_quantity AS balanceAfterQuantity
    FROM warehouse_movements ORDER BY id`).all(), [
    { type: "receipt", deltaQuantity: 1, balanceAfterQuantity: 1 },
    { type: "receipt", deltaQuantity: 2, balanceAfterQuantity: 3 },
    { type: "sale", deltaQuantity: -1.5, balanceAfterQuantity: 1.5 },
  ]);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM audit_events").get() as { count: number }).count, 3);
});

test("will not sell disabled or overdrawn stock and rejects duplicate SKU", async (context) => {
  const { native, crm } = warehouseDb();
  context.after(() => native.close());
  const input = {
    sku: "FILTER-T62", name: "Масляный фильтр T62", category: "Фильтр", unit: "шт",
    quantity: 1, costTiyn: 100000, salePriceTiyn: 180000, available: true,
  };
  const item = await createWarehouseItem(crm, input, writeAudit);
  await assert.rejects(() => createWarehouseItem(crm, input, writeAudit), DuplicateWarehouseSkuError);
  await assert.rejects(() => sellWarehouseStock(crm, item.id, 2, "", "", writeAudit), WarehouseInsufficientQuantityError);
  await setWarehouseAvailability(crm, item.id, false, writeAudit);
  await assert.rejects(() => sellWarehouseStock(crm, item.id, 1, "", "", writeAudit), WarehouseUnavailableError);
  assert.equal((native.prepare("SELECT quantity AS count FROM warehouse_items WHERE id=1").get() as { count: number }).count, 1);
});

test("rolls a whole warehouse creation back when audit persistence fails", async (context) => {
  const { native, crm } = warehouseDb();
  context.after(() => native.close());
  await assert.rejects(() => createWarehouseItem(crm, {
    sku: "ROLLBACK-1", name: "Тест", category: "Тест", unit: "шт", quantity: 1,
    costTiyn: 1, salePriceTiyn: 2, available: true,
  }, async () => { throw new Error("audit unavailable"); }), /audit unavailable/);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM warehouse_items").get() as { count: number }).count, 0);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM warehouse_movements").get() as { count: number }).count, 0);
});
