import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";
import { createCatalogOil, parseCatalogOil } from "../src/lib/owner-catalog.ts";

function catalogDb() {
  const native = new Database(":memory:");
  native.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      viscosity TEXT NOT NULL,
      approvals TEXT NOT NULL,
      price_per_liter_tiyn INTEGER NOT NULL,
      markup_percent REAL,
      sale_price_per_liter_tiyn INTEGER,
      category TEXT NOT NULL DEFAULT 'oil'
    );
    CREATE TABLE containers (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id),
      code TEXT NOT NULL UNIQUE,
      nominal_ml INTEGER NOT NULL,
      remaining_ml INTEGER NOT NULL,
      status TEXT NOT NULL,
      cost_per_liter_tiyn INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'drum',
      sale_price_per_liter_tiyn INTEGER,
      opened_at TEXT
    );
    CREATE TABLE stock_movements (
      id INTEGER PRIMARY KEY,
      container_id INTEGER NOT NULL REFERENCES containers(id),
      order_id INTEGER,
      job_id INTEGER,
      type TEXT NOT NULL,
      delta_ml INTEGER NOT NULL,
      balance_after_ml INTEGER NOT NULL
    );
    CREATE TABLE audit_events (id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL, action TEXT NOT NULL, details TEXT NOT NULL);
  `);
  return { native, crm: createSqliteCrmDatabase(native) };
}

async function audit(tx: CrmDatabase, productId: number, action: string, details: Record<string, unknown>) {
  await tx.prepare("INSERT INTO audit_events (product_id, action, details) VALUES (?, ?, ?)")
    .run(productId, action, JSON.stringify(details));
}

test("requires a real volume before a new oil can be marked available", () => {
  assert.deepEqual(parseCatalogOil({
    name: "Kron", viscosity: "5W-30", approvals: "API SP", pricePerLiterTiyn: 450000,
    initialMl: 0, available: true, containerCode: "",
  }), { success: false, error: "Чтобы отметить товар в наличии, укажите литраж больше нуля" });
});

test("тип не-масляной жидкости приводится к одному написанию", () => {
  const brake = parseCatalogOil({ name: "UNITED GLYCOL BRAKE FLUID", viscosity: "dot 4", category: "brake_fluid", approvals: "", pricePerLiterTiyn: 0, initialMl: 0, available: false, containerCode: "" });
  assert.ok(brake.success);
  if (brake.success) assert.equal(brake.data.viscosity, "DOT-4");
  const psf = parseCatalogOil({ name: "United PSF", viscosity: "psf", category: "psf", approvals: "", pricePerLiterTiyn: 0, initialMl: 0, available: false, containerCode: "" });
  assert.ok(psf.success);
  if (psf.success) assert.equal(psf.data.viscosity, "PSF");
});

test("creates an oil catalog record and an immediately usable container atomically", async (context) => {
  const { native, crm } = catalogDb();
  context.after(() => native.close());
  const parsed = parseCatalogOil({
    name: "Kron Oil Premium", viscosity: "5w-30", approvals: "API SP · ACEA C3", pricePerLiterTiyn: 450000,
    initialMl: 20_000, available: true, containerCode: " kron 5w30 001 ",
    costPerLiterKzt: 3_200,
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  const product = await createCatalogOil(crm, parsed.data, audit);
  assert.equal(product.container?.code, "KRON-5W30-001");
  assert.deepEqual(native.prepare("SELECT name, viscosity, approvals, price_per_liter_tiyn AS pricePerLiterTiyn FROM products").get(), {
    name: "Kron Oil Premium", viscosity: "5W-30", approvals: "API SP · ACEA C3", pricePerLiterTiyn: 450000,
  });
  // Закупочная цена записывается сразу: без неё бочка навсегда остаётся с
  // нулевой себестоимостью, и маржа по этому маслу не считается ничем.
  assert.deepEqual(native.prepare(`SELECT nominal_ml AS nominalMl, remaining_ml AS remainingMl, status,
    cost_per_liter_tiyn AS costPerLiterTiyn, opened_at IS NOT NULL AS opened FROM containers`).get(), {
    nominalMl: 20000, remainingMl: 20000, status: "open", costPerLiterTiyn: 320000, opened: 1,
  });
  assert.deepEqual(native.prepare("SELECT type, delta_ml AS deltaMl, balance_after_ml AS balanceAfterMl FROM stock_movements").get(), {
    type: "receipt", deltaMl: 20000, balanceAfterMl: 20000,
  });
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM audit_events").get() as { count: number }).count, 1);
});
