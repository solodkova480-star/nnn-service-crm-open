import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Объединение дублей каталога масла: бочки, продажи и позиции работ переезжают
 * на выжившую позицию, дубль удаляется; разная вязкость — отказ.
 * Запуск: node --test --experimental-strip-types tests/actions/catalog-merge.test.ts
 */
const projectRoot = path.resolve(import.meta.dirname, "../..");
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-merge-")), "merge.db");
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-merge-0123456789abcdef";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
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
const mergeRoute = await import("../../src/app/api/owner/catalog/merge/route.ts");
const { fullOilCatalogProducts } = await import("../../src/lib/full-oil-catalog.ts");
const db = getDb();
const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
const call = async (body: unknown, cookie = ownerCookie) => {
  const response = await mergeRoute.POST(new Request("https://nnn.local/api/owner/catalog/merge", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
};

const dupe = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб 5W-30', '5W-30', '', 241600)").run()).lastInsertRowid);
const keep = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб 5W-30 API SN/CF', '5W-30', 'API SN/CF', 241600)").run()).lastInsertRowid);
const other = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб 10W-40', '10W-40', 'API SN', 200000)").run()).lastInsertRowid);
await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn) VALUES (?, 'BR-VEGA-1', 200000, 200000, 'sealed', 241600)").run(dupe);
await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at) VALUES (?, 'BR-VEGA-2', 200000, 150000, 'open', 241600, CURRENT_TIMESTAMP)").run(dupe);

test("без входа — 401; разная вязкость — отказ; пробный прогон ничего не пишет", async () => {
  assert.equal((await call({ fromProductId: dupe, intoProductId: keep }, "")).status, 401);
  const wrong = await call({ fromProductId: dupe, intoProductId: other });
  assert.equal(wrong.status, 400);
  assert.match(String(wrong.body.error), /Разная вязкость/);
  const dry = await call({ fromName: "Тестлуб 5W-30", intoName: "Тестлуб 5W-30 API SN/CF", dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal((dry.body.moves as Record<string, number>)["тара"], 2);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM products WHERE id = ?").get<{ total: number }>(dupe))?.total), 1);
});

test("бочки переезжают на каталожную позицию, дубль удалён, аудит записан", async () => {
  const merged = await call({ fromName: "Тестлуб 5W-30", intoName: "Тестлуб 5W-30 API SN/CF" });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const containers = await db.prepare("SELECT code, product_id AS productId FROM containers WHERE code LIKE 'BR-VEGA-%' ORDER BY code").all<{ code: string; productId: number }>();
  assert.deepEqual(containers.map((row) => Number(row.productId)), [keep, keep]);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM products WHERE id = ?").get<{ total: number }>(dupe))?.total), 0);
  const auditRow = await db.prepare("SELECT details FROM audit_events WHERE action = 'catalog_products_merged' ORDER BY id DESC LIMIT 1").get<{ details: string }>();
  assert.match(String(auditRow?.details), /Тестлуб 5W-30 API SN\/CF/);
  const again = await call({ fromName: "Тестлуб 5W-30", intoName: "Тестлуб 5W-30 API SN/CF" });
  assert.equal(again.status, 404, "повторно объединять нечего");
});

test("каталожную позицию убрать нельзя — синхронизация воскресит её без тары; в обратную сторону слияние проходит", async () => {
  const catalog = fullOilCatalogProducts.find((product) => product.viscosity === "5W-30")!;
  assert.ok(catalog, "в каталоге кода есть 5W-30");
  const present = await db.prepare("SELECT id FROM products WHERE id = ?").get<{ id: number }>(catalog.id);
  if (!present) {
    await db.prepare("INSERT INTO products (id, name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?, ?)")
      .run(catalog.id, catalog.name, catalog.viscosity, catalog.approvals, catalog.pricePerLiterTiyn);
  }
  const manual = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб Накладная 5W-30', '5W-30', '', 241600)").run()).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn) VALUES (?, 'BR-CAT-1', 200000, 200000, 'sealed', 241600)").run(catalog.id);

  const wrongWay = await call({ fromProductId: catalog.id, intoProductId: manual });
  assert.equal(wrongWay.status, 400, JSON.stringify(wrongWay.body));
  assert.match(String(wrongWay.body.error), /Каталожную позицию убрать нельзя/);
  assert.equal((await call({ fromProductId: catalog.id, intoProductId: manual, dryRun: true })).status, 400, "пробный прогон отвечает тем же");
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM products WHERE id = ?").get<{ total: number }>(catalog.id))?.total), 1, "каталожная на месте");
  assert.equal(Number((await db.prepare("SELECT product_id AS productId FROM containers WHERE code = 'BR-CAT-1'").get<{ productId: number }>())?.productId), catalog.id);

  const rightWay = await call({ fromProductId: manual, intoProductId: catalog.id });
  assert.equal(rightWay.status, 200, JSON.stringify(rightWay.body));
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM products WHERE id = ?").get<{ total: number }>(manual))?.total), 0);
});

test("допуски дубля переезжают на выжившую, если у той пусто; свои допуски выжившей не перетираются", async () => {
  const bare = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб 0W-20', '0W-20', '  ', 300000)").run()).lastInsertRowid);
  const rich = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб 0W-20 Допуски', '0W-20', 'ACEA C5; API SP', 300000)").run()).lastInsertRowid);
  const merged = await call({ fromProductId: rich, intoProductId: bare });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.body.inheritedApprovals, "ACEA C5; API SP");
  assert.equal((await db.prepare("SELECT approvals FROM products WHERE id = ?").get<{ approvals: string }>(bare))?.approvals, "ACEA C5; API SP", "выжившая не осталась без допусков");

  const own = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб 5W-40 Свой', '5W-40', 'API SN', 250000)").run()).lastInsertRowid);
  const other = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестлуб 5W-40 Чужой', '5W-40', 'ACEA A3/B4', 250000)").run()).lastInsertRowid);
  const kept = await call({ fromProductId: other, intoProductId: own });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.inheritedApprovals ?? null, null);
  assert.equal((await db.prepare("SELECT approvals FROM products WHERE id = ?").get<{ approvals: string }>(own))?.approvals, "API SN");
});

test("цены дубля переезжают: вбитая цена канистры не теряется, своя цена выжившей не перетирается", async () => {
  // Как Divinol ASN на бою: бочка с ценой в одной карточке, канистры с ценой — в другой.
  const drumCard = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, sale_price_per_liter_tiyn) VALUES ('Тестлуб ASN', '5W-30', '', 0, 550000)").run()).lastInsertRowid);
  const canisterCard = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, sale_price_per_liter_tiyn, canister_sale_price_per_liter_tiyn) VALUES ('Тестлуб ASN', '5W-30', '', 0, 999900, 620000)").run()).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind) VALUES (?, 'CAN-ASN-1', 4000, 4000, 'sealed', 420900, 'canister')").run(canisterCard);
  const merged = await call({ fromProductId: canisterCard, intoProductId: drumCard });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const row = await db.prepare("SELECT sale_price_per_liter_tiyn AS drum, canister_sale_price_per_liter_tiyn AS canister FROM products WHERE id = ?").get<{ drum: number; canister: number }>(drumCard);
  assert.equal(Number(row?.drum), 550000, "своя цена бочки осталась");
  assert.equal(Number(row?.canister), 620000, "цена канистры пришла от дубля");
  assert.equal(Number((await db.prepare("SELECT product_id AS productId FROM containers WHERE code = 'CAN-ASN-1'").get<{ productId: number }>())?.productId), drumCard);
});

test("список дублей и «склеить все»: одно название — одна карточка, разные названия не трогаются", async () => {
  const a = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестмобил 3000 X1', '5W-40', '', 0)").run()).lastInsertRowid);
  const b = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, sale_price_per_liter_tiyn) VALUES ('ТЕСТМОБИЛ  3000 X1 ( )', '5w40', '', 0, 700000)").run()).lastInsertRowid);
  const different = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Тестмобил 3000 X1 SN GF-5', '5W-40', '', 0)").run()).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind) VALUES (?, 'CAN-TM-1', 4000, 4000, 'sealed', 468800, 'canister')").run(a);
  const list = await mergeRoute.GET(new Request("https://nnn.local/api/owner/catalog/merge", { headers: { cookie: ownerCookie } }));
  assert.equal(list.status, 200);
  const groups = (await list.json() as { groups: Array<{ survivor: { id: number }; others: Array<{ id: number }> }> }).groups;
  const members = (group: { survivor: { id: number }; others: Array<{ id: number }> }) => [group.survivor.id, ...group.others.map((other) => other.id)];
  const group = groups.find((item) => members(item).includes(a));
  assert.ok(group, "пара найдена");
  assert.equal(group!.survivor.id, b, "выживает карточка с вбитой ценой");
  assert.deepEqual(group!.others.map((other) => other.id), [a]);
  assert.ok(!groups.some((item) => members(item).includes(different)), "«SN GF-5» — другое название, не дубль");
  assert.equal((await mergeRoute.GET(new Request("https://nnn.local/api/owner/catalog/merge"))).status, 401);

  const all = await call({ all: true });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM products WHERE id = ?").get<{ total: number }>(a))?.total), 0);
  assert.equal(Number((await db.prepare("SELECT product_id AS productId FROM containers WHERE code = 'CAN-TM-1'").get<{ productId: number }>())?.productId), b);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM products WHERE id = ?").get<{ total: number }>(different))?.total), 1);
});
