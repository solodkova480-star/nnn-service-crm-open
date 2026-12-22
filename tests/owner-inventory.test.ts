import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

import {
  DuplicateContainerCodeError,
  InventoryProductNotFoundError,
  MAX_CONTAINER_NOMINAL_ML,
  MIN_CONTAINER_NOMINAL_ML,
  normalizeContainerCode,
  parseInventoryReceipt,
  receiveInventoryBatch,
  receiveInventoryContainer,
  batchContainerCode,
} from "../src/lib/owner-inventory.ts";

function inventoryDb() {
  const db = new Database(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, viscosity TEXT NOT NULL);
    CREATE TABLE containers (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id),
      code TEXT NOT NULL UNIQUE,
      nominal_ml INTEGER NOT NULL CHECK (nominal_ml > 0),
      remaining_ml INTEGER NOT NULL CHECK (remaining_ml >= 0),
      status TEXT NOT NULL CHECK (status IN ('sealed','open','empty','quarantine')),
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
    CREATE TABLE audit_events (id INTEGER PRIMARY KEY, container_id INTEGER NOT NULL, details TEXT NOT NULL);
    INSERT INTO products (id, name, viscosity) VALUES (1, 'United Oil GOLD', '5W-30');
  `);
  return { native: db, crm: createSqliteCrmDatabase(db) };
}

function receiveWithAudit(db: CrmDatabase, input: Parameters<typeof receiveInventoryContainer>[1]) {
  return receiveInventoryContainer(db, input, async (tx, containerId, details) => {
    await tx.prepare("INSERT INTO audit_events (container_id, details) VALUES (?, ?)").run(containerId, JSON.stringify(details));
  });
}

test("normalizes a container code to one unique canonical spelling", () => {
  assert.equal(normalizeContainerCode("  barrel uo-001 "), "BARREL-UO-001");
  assert.equal(normalizeContainerCode("бочка 20/1"), "БОЧКА-20/1");
});

test("accepts a sealed or immediately opened real container", () => {
  assert.deepEqual(parseInventoryReceipt({
    productId: 7,
    code: " uo gl4.2026/01 ",
    nominalMl: 20_000,
    status: "open",
  }), {
    success: true,
    data: { productId: 7, code: "UO-GL4.2026/01", nominalMl: 20_000, status: "open" },
  });
});

test("rejects unrealistic volume, missing product and unsafe code", () => {
  const tooSmall = parseInventoryReceipt({ productId: 1, code: "ABC", nominalMl: MIN_CONTAINER_NOMINAL_ML - 1, status: "sealed" });
  assert.equal(tooSmall.success, false);
  if (!tooSmall.success) assert.match(tooSmall.error, /Объём тары/);

  const tooLarge = parseInventoryReceipt({ productId: 1, code: "ABC", nominalMl: MAX_CONTAINER_NOMINAL_ML + 1, status: "sealed" });
  assert.equal(tooLarge.success, false);

  const noProduct = parseInventoryReceipt({ productId: 0, code: "ABC", nominalMl: 20_000, status: "sealed" });
  assert.equal(noProduct.success, false);

  const unsafeCode = parseInventoryReceipt({ productId: 1, code: "ABC#01", nominalMl: 20_000, status: "sealed" });
  assert.deepEqual(unsafeCode, {
    success: false,
    error: "В коде бочки разрешены буквы, цифры, точка, дефис, подчёркивание и косая черта",
  });
});

test("accepts sub-litre containers: brake fluid DOT-4 comes in 0.5 l bottles", () => {
  // Порог 100 мл — как у накладной (unitMl < 100) и продажи (volumeMl min 100):
  // повторный приход того же товара по каталогу шёл через parseInventoryReceipt
  // и падал на литре, хотя новую позицию с 0,5 л уже принимали.
  assert.equal(MIN_CONTAINER_NOMINAL_ML, 100);
  const bottle = parseInventoryReceipt({ productId: 1, code: "DOT4-05", nominalMl: 500, status: "sealed", quantity: 12 });
  assert.equal(bottle.success, true);
  if (bottle.success) assert.equal(bottle.data.nominalMl, 500);
  assert.equal(parseInventoryReceipt({ productId: 1, code: "DOT4-05", nominalMl: 99, status: "sealed" }).success, false);
});

test("rejects extra fields instead of silently accepting client-controlled data", () => {
  const result = parseInventoryReceipt({
    productId: 1,
    code: "BARREL-001",
    nominalMl: 20_000,
    status: "sealed",
    remainingMl: 1,
  });
  assert.equal(result.success, false);
});

test("atomically creates container, receipt movement and audit event", async (context) => {
  const { native, crm } = inventoryDb();
  context.after(() => native.close());

  const container = await receiveWithAudit(crm, { productId: 1, code: "BARREL-001", nominalMl: 20_000, status: "open" });
  assert.equal(container.remainingMl, 20_000);
  assert.deepEqual(native.prepare(`SELECT code, nominal_ml AS nominalMl, remaining_ml AS remainingMl, status,
      opened_at IS NOT NULL AS opened FROM containers`).get(), {
    code: "BARREL-001", nominalMl: 20_000, remainingMl: 20_000, status: "open", opened: 1,
  });
  assert.deepEqual(native.prepare("SELECT type, delta_ml AS deltaMl, balance_after_ml AS balanceAfterMl FROM stock_movements").get(), {
    type: "receipt", deltaMl: 20_000, balanceAfterMl: 20_000,
  });
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM audit_events").get() as { count: number }).count, 1);
});

test("rolls the whole receipt back if audit cannot be written", async (context) => {
  const { native, crm } = inventoryDb();
  context.after(() => native.close());

  await assert.rejects(() => receiveInventoryContainer(
    crm,
    { productId: 1, code: "BARREL-ROLLBACK", nominalMl: 20_000, status: "sealed" },
    async () => { throw new Error("audit unavailable"); },
  ), /audit unavailable/);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM containers").get() as { count: number }).count, 0);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM stock_movements").get() as { count: number }).count, 0);
});

test("rejects a normalized duplicate and an unknown catalog product", async (context) => {
  const { native, crm } = inventoryDb();
  context.after(() => native.close());
  await receiveWithAudit(crm, { productId: 1, code: "BARREL-001", nominalMl: 20_000, status: "sealed" });

  await assert.rejects(
    () => receiveWithAudit(crm, { productId: 1, code: normalizeContainerCode("barrel 001"), nominalMl: 20_000, status: "sealed" }),
    DuplicateContainerCodeError,
  );
  await assert.rejects(
    () => receiveWithAudit(crm, { productId: 999, code: "BARREL-999", nominalMl: 20_000, status: "sealed" }),
    InventoryProductNotFoundError,
  );
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM containers").get() as { count: number }).count, 1);
});

test("numbers a batch of canisters -01…-NN and keeps a single unit's code as typed", () => {
  assert.equal(batchContainerCode("UO-5L", 0, 1), "UO-5L");
  assert.equal(batchContainerCode("UO-5L", 0, 12), "UO-5L-01");
  assert.equal(batchContainerCode("UO-5L", 11, 12), "UO-5L-12");
  assert.equal(batchContainerCode("UO-5L", 0, 120), "UO-5L-001");
});

test("receives a batch of canisters in one transaction with a receipt movement per unit", async (context) => {
  const { native, crm } = inventoryDb();
  context.after(() => native.close());

  const received = await receiveInventoryBatch(crm,
    { productId: 1, code: "UO-5L", nominalMl: 5_000, status: "sealed", kind: "canister", quantity: 3 },
    async (tx, containerId, details) => {
      await tx.prepare("INSERT INTO audit_events (container_id, details) VALUES (?, ?)").run(containerId, JSON.stringify(details));
    });
  assert.deepEqual(received.map((unit) => unit.code), ["UO-5L-01", "UO-5L-02", "UO-5L-03"]);
  assert.deepEqual(native.prepare("SELECT code, kind, remaining_ml AS remainingMl FROM containers ORDER BY id").all(), [
    { code: "UO-5L-01", kind: "canister", remainingMl: 5_000 },
    { code: "UO-5L-02", kind: "canister", remainingMl: 5_000 },
    { code: "UO-5L-03", kind: "canister", remainingMl: 5_000 },
  ]);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE type = 'receipt'").get() as { count: number }).count, 3);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM audit_events").get() as { count: number }).count, 3);
});

test("rolls the whole batch back when one code in it is already taken", async (context) => {
  const { native, crm } = inventoryDb();
  context.after(() => native.close());
  await receiveWithAudit(crm, { productId: 1, code: "UO-5L-02", nominalMl: 5_000, status: "sealed", kind: "canister" });

  await assert.rejects(() => receiveInventoryBatch(crm,
    { productId: 1, code: "UO-5L", nominalMl: 5_000, status: "sealed", kind: "canister", quantity: 3 },
    async () => {}), DuplicateContainerCodeError);
  assert.deepEqual(native.prepare("SELECT code FROM containers").all(), [{ code: "UO-5L-02" }]);
  assert.equal((native.prepare("SELECT COUNT(*) AS count FROM stock_movements").get() as { count: number }).count, 1);
});

/** Каждый prepare() — одно обращение к базе; внутри транзакции тоже считаем. */
function countingDb(inner: CrmDatabase, log: string[]): CrmDatabase {
  return {
    dialect: inner.dialect,
    prepare(query) {
      log.push(query.replace(/\s+/g, " ").trim());
      return inner.prepare(query);
    },
    transaction(callback) {
      return inner.transaction((tx) => callback(countingDb(tx, log)));
    },
  };
}

test("receives a batch of N units with a fixed number of core queries, N movements and an audit row per unit", async (context) => {
  const { native, crm } = inventoryDb();
  context.after(() => native.close());
  const quantity = 24;
  const log: string[] = [];

  const received = await receiveInventoryBatch(countingDb(crm, log),
    { productId: 1, code: "DOT4-05", nominalMl: 500, status: "sealed", kind: "canister", quantity, costPerLiterKzt: 3_000, salePricePerLiterKzt: 5_000 },
    async (tx, containerId, details) => {
      await tx.prepare("INSERT INTO audit_events (container_id, details) VALUES (?, ?)").run(containerId, JSON.stringify(details));
    });
  assert.equal(received.length, quantity);
  assert.deepEqual(received.map((unit) => unit.code).slice(0, 2), ["DOT4-05-01", "DOT4-05-02"]);

  const containers = native.prepare(`SELECT id, code, nominal_ml AS nominalMl, remaining_ml AS remainingMl, status, kind,
      cost_per_liter_tiyn AS costTiyn, sale_price_per_liter_tiyn AS saleTiyn, opened_at AS openedAt FROM containers ORDER BY id`).all() as Array<Record<string, unknown>>;
  assert.equal(containers.length, quantity);
  for (const row of containers) {
    // CHECK containers_state_consistent: sealed ⇒ remaining = nominal, opened_at NULL.
    assert.equal(row.remainingMl, 500);
    assert.equal(row.nominalMl, 500);
    assert.equal(row.status, "sealed");
    assert.equal(row.openedAt, null);
    assert.equal(row.kind, "canister");
    assert.equal(row.costTiyn, 300_000);
    assert.equal(row.saleTiyn, 500_000);
  }
  // id в ответе — реальные id вставленных строк, а не позиция в партии.
  assert.deepEqual(received.map((unit) => unit.id), containers.map((row) => row.id));

  const movements = native.prepare("SELECT container_id AS containerId, type, delta_ml AS deltaMl, balance_after_ml AS balanceAfterMl FROM stock_movements ORDER BY id").all() as Array<Record<string, unknown>>;
  assert.equal(movements.length, quantity);
  assert.deepEqual(new Set(movements.map((row) => row.containerId)), new Set(containers.map((row) => row.id)));
  for (const row of movements) assert.deepEqual([row.type, row.deltaMl, row.balanceAfterMl], ["receipt", 500, 500]);

  // Аудит — по строке на единицу: сверка накладной (reprice) ищет тару по entity_id.
  const audits = native.prepare("SELECT container_id AS containerId, details FROM audit_events ORDER BY id").all() as Array<{ containerId: number; details: string }>;
  assert.equal(audits.length, quantity);
  assert.deepEqual(audits.map((row) => row.containerId), containers.map((row) => row.id));
  const movementIdByContainer = new Map((native.prepare("SELECT id, container_id AS containerId FROM stock_movements").all() as Array<{ id: number; containerId: number }>).map((row) => [row.containerId, row.id]));
  for (const row of audits) {
    const details = JSON.parse(row.details) as { code: string; stockMovementId: number; costPerLiterTiyn: number };
    assert.equal(details.stockMovementId, movementIdByContainer.get(row.containerId));
    assert.equal(details.costPerLiterTiyn, 300_000);
    assert.match(details.code, /^DOT4-05-\d\d$/);
  }

  // Ядро приёмки не растёт с партией: проверка кодов, продукт, тара, движения —
  // четыре запроса на 24 единицы, а не по пять на каждую.
  const core = log.filter((query) => !/audit_events/i.test(query));
  assert.equal(core.length, 4, core.join(" | "));
  assert.equal(core.filter((query) => /^INSERT INTO containers/i.test(query)).length, 1);
  assert.equal(core.filter((query) => /^INSERT INTO stock_movements/i.test(query)).length, 1);
});

test("parses the batch quantity and refuses zero or absurd counts", () => {
  const ok = parseInventoryReceipt({ productId: 1, code: "UO-5L", nominalMl: 5_000, status: "sealed", kind: "canister", quantity: 24 });
  assert.equal(ok.success, true);
  if (ok.success) assert.equal(ok.data.quantity, 24);
  assert.equal(parseInventoryReceipt({ productId: 1, code: "UO-5L", nominalMl: 5_000, status: "sealed", quantity: 0 }).success, false);
  assert.equal(parseInventoryReceipt({ productId: 1, code: "UO-5L", nominalMl: 5_000, status: "sealed", quantity: 501 }).success, false);
});
