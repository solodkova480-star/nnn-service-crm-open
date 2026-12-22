import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Бухгалтерия владельца (08.10.2026): касса за период по способам оплаты,
 * реестр продаж по строкам, возвраты и книга Excel для бухгалтера.
 *
 * Сценарий на живой базе: заказ за наличные с промывкой, заказ СТО «без цены»
 * на 0 ₸, продажа масла со склада по Kaspi, опт СТО в долг и частичный
 * возврат. Касса отчёта должна совпасть с платежами до тиына, строки заказа —
 * с его оплатой, а заказ СТО — не попасть в кассу.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/accounting-report.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-accounting-")), "accounting.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-accounting-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;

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
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { ensureCustomerMergeSchema } = await import("../../src/lib/customer-merge.server.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const buyersRoute = await import("../../src/app/api/storage/buyers/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
const accountingRoute = await import("../../src/app/api/owner/accounting/route.ts");

const db = getDb();
await ensureCustomerMergeSchema(db);
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

function request(url: string, body?: unknown, cookie = managerCookie): Request {
  return new Request(`https://nnn.local${url}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(handler: (request: Request) => Promise<Response>, req: Request) {
  const response = await handler(req);
  return { status: response.status, body: await response.json().catch(() => ({})) as JsonBody };
}

const workshop = await call(buyersRoute.POST, request("/api/storage/buyers", { name: "СТО Учёт", phone: "+7 707 222 33 44" }, ownerCookie));
assert.equal(workshop.status, 200, JSON.stringify(workshop.body));
const workshopId = Number((workshop.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Учёт")!.id);
const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Divinol Multilight', '5W-40', 'API SN', 300000)").run()).lastInsertRowid);
const barrelId = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at) VALUES (?, 'BARREL-ACC-1', 200000, 200000, 'open', 200000, CURRENT_TIMESTAMP)").run(productId)).lastInsertRowid);
await db.prepare("INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml) VALUES (?, 'receipt', 200000, 200000)").run(barrelId);
const mechanicId = (await createMechanic({ name: "Асет Учётов", phone: "+7 705 000 00 31", login: "aset.acc", password: "mechanic-pass-2026" }, { actorType: "owner", actorId: "test" }, db)).id;

const period = () => {
  const from = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const to = new Date(Date.now() + 24 * 3_600_000).toISOString();
  return `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
};

let cashJobId = 0;

test("заказ за наличные с промывкой: 4 л масла + работа, закрыт механиком", async () => {
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Данияр Учёт", phone: "+7 701 555 00 01", vin: "777 ACC 02", plate: "777 ACC 02", make: "Toyota", model: "Camry", year: 2018, color: "белый",
    initialMileageKm: 90_000, estimatedDailyKm: 40, withoutDocument: true,
    serviceScope: "engine", amountKzt: 15_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
    extraServices: ["engine-flush"], extraServicePrices: { "engine-flush": 3_000 },
  }));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  cashJobId = Number(intake.body.jobId);
  const item = await db.prepare("SELECT id FROM service_job_items WHERE job_id = ?").get<{ id: number }>(cashJobId);
  const closed = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    jobId: cashJobId, mileageKm: 90_000, items: [{ itemId: item!.id, actualVolumeMl: 4_000 }], standInReason: "записал менеджер", standInMechanicId: mechanicId,
  }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
});

test("заказ СТО «без цены» на 0 ₸ и продажи со склада: Kaspi оплачено, опт СТО в долг", async () => {
  const sto = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Ерлан СТО-Учёт", phone: "+7 701 555 00 02", vin: "512 STK 05", plate: "512 STK 05", make: "Kia", model: "Rio", year: 2017, color: "серый",
    initialMileageKm: 60_000, estimatedDailyKm: 40, withoutDocument: true,
    stoNoCharge: { workshopId }, serviceScope: "engine", amountKzt: 0, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 3_500 }],
  }));
  assert.equal(sto.status, 201, JSON.stringify(sto.body));
  // Канистра с собой по Kaspi и опт соседнему СТО под запись.
  await db.prepare(`INSERT INTO oil_sales (container_id, product_id, volume_ml, price_per_liter_tiyn, cost_per_liter_tiyn, amount_tiyn, buyer_kind, payment_method, paid)
    VALUES (?, ?, 1000, 350000, 200000, 350000, 'walk_in', 'kaspi', 1)`).run(barrelId, productId);
  await db.prepare(`INSERT INTO oil_sales (container_id, product_id, volume_ml, price_per_liter_tiyn, cost_per_liter_tiyn, amount_tiyn, buyer_kind, workshop_id, payment_method, paid)
    VALUES (?, ?, 5000, 250000, 200000, 1250000, 'workshop', ?, 'cash', 0)`).run(barrelId, productId, workshopId);
});

test("частичный возврат 2 000 ₸ наличными по заказу", async () => {
  const refund = await call(refundRoute.POST, request("/api/manager/payment-refund", { jobId: cashJobId, amountKzt: 2_000, method: "cash", reason: "скидка постоянному клиенту" }));
  assert.equal(refund.status, 200, JSON.stringify(refund.body));
});

test("касса за период: по способам, возвраты отдельно, заказ СТО без оплаты в кассу не попал", async () => {
  const response = await call(accountingRoute.GET, request(`/api/owner/accounting?${period()}`, undefined, ownerCookie));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const cash = response.body.cash as { rows: Array<{ method: string; inTiyn: number; refundsTiyn: number; netTiyn: number; jobsTiyn: number; oilSalesTiyn: number }>; total: { inTiyn: number; refundsTiyn: number; netTiyn: number } };
  const cashRow = cash.rows.find((row) => row.method === "cash")!;
  const kaspiRow = cash.rows.find((row) => row.method === "kaspi")!;
  assert.equal(cashRow.jobsTiyn, 1_500_000, "наличные по заказу — 15 000 ₸");
  assert.equal(cashRow.refundsTiyn, 200_000, "возврат 2 000 ₸");
  assert.equal(cashRow.netTiyn, 1_300_000);
  assert.equal(kaspiRow.oilSalesTiyn, 350_000, "канистра по Kaspi");
  assert.equal(cash.total.inTiyn, 1_850_000, "в кассу: 15 000 + 3 500; опт в долг и заказ СТО — нет");
  assert.equal(cash.total.netTiyn, 1_650_000);
  const facts = response.body.facts as { unpaidTiyn: number; stoFreeJobs: number; stoFreeLitres: number; salesServicesTiyn: number; salesGoodsTiyn: number };
  assert.equal(facts.unpaidTiyn, 1_250_000, "опт СТО в долг — отдельной строкой");
  assert.equal(facts.stoFreeJobs, 1);
  assert.equal(facts.stoFreeLitres, 3.5);
  assert.equal(facts.salesServicesTiyn, 300_000, "промывка — услуга по своей цене");
  assert.equal(facts.salesGoodsTiyn, 1_200_000 + 350_000, "масло заказа — остаток оплаты, плюс канистра");
});

test("реестр продаж: строки заказа сходятся с оплатой, масло в литрах, заказ СТО помечен", async () => {
  const { buildAccountingReport } = await import("../../src/lib/accounting.server.ts");
  const from = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const to = new Date(Date.now() + 24 * 3_600_000).toISOString();
  const report = await buildAccountingReport(db, { from, to });
  const jobCode = (await db.prepare("SELECT code FROM service_jobs WHERE id = ?").get<{ code: string }>(cashJobId))!.code;
  const jobLines = report.sales.filter((line) => line.document === jobCode);
  assert.equal(jobLines.reduce((sum, line) => sum + line.amountTiyn, 0), 1_500_000, "сумма строк = оплате заказа");
  const oil = jobLines.find((line) => line.unit === "л")!;
  assert.equal(oil.quantity, 4);
  assert.equal(oil.amountTiyn, 1_200_000);
  assert.equal(jobLines.find((line) => line.itemKind === "услуга")?.amountTiyn, 300_000);
  const stoLine = report.sales.find((line) => line.payState.includes("без оплаты"))!;
  assert.ok(stoLine, "заказ СТО в реестре есть");
  assert.equal(stoLine.inCash, false);
  assert.equal(stoLine.buyerKind, "workshop");
  assert.match(stoLine.payState, /СТО «СТО Учёт»/);
  assert.equal(report.refunds.length, 1);
  assert.equal(report.purchases.some((line) => line.code.startsWith("BARREL-ACC-1")), true, "приход бочки в поступлениях");
  const barrel = report.stock.find((line) => line.name.startsWith("Divinol Multilight"))!;
  assert.ok(barrel, "масло в движении склада");
  assert.equal(barrel.closing, 196, "200 л − 4 л залито; заказ СТО ещё не залит, продажи со склада внесены без движения");
});

test("книга Excel: файл xlsx с семью листами; менеджеру отчёт закрыт", async () => {
  const response = await accountingRoute.GET(request(`/api/owner/accounting?${period()}&format=xlsx`, undefined, ownerCookie));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /spreadsheetml/);
  assert.match(response.headers.get("content-disposition") ?? "", /nnn-buhgalteriya_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.xlsx/);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.subarray(0, 2).toString(), "PK");
  const workbook = unzipEntry(bytes, "xl/workbook.xml");
  for (const name of ["Касса", "Касса по дням", "Реестр продаж", "Возвраты", "Поступления", "Накладные", "Склад"]) assert.ok(workbook.includes(`name="${name}"`), name);
  assert.match(unzipEntry(bytes, "xl/worksheets/sheet3.xml"), /Divinol Multilight/);

  const forbidden = await accountingRoute.GET(request(`/api/owner/accounting?${period()}`, undefined, managerCookie));
  assert.ok([401, 403].includes(forbidden.status), `менеджеру выручка не отдаётся, статус ${forbidden.status}`);
});

/** Достаёт файл из ZIP по центральному каталогу — без сторонних библиотек. */
function unzipEntry(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4B, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    const nameLength = zip.readUInt16LE(offset + 28);
    const extra = zip.readUInt16LE(offset + 30);
    const comment = zip.readUInt16LE(offset + 32);
    const local = zip.readUInt32LE(offset + 42);
    const size = zip.readUInt32LE(offset + 20);
    const entryName = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (entryName === name) {
      const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      return inflateRawSync(zip.subarray(dataStart, dataStart + size)).toString("utf8");
    }
    offset += 46 + nameLength + extra + comment;
  }
  throw new Error(`В книге нет ${name}`);
}
