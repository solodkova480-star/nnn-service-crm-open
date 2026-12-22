import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Аудит бизнес-сценариев, «склад до конца»: #24 #30 #54 #65 #68.
 *
 * (1) Донья дочищаются: при 3 л в открытой бочке и норме 4 л приёмка
 *     назначает открытую, механик добирает из запечатанной. (2) Цена канистры
 *     в приёмке — по той канистре, что назначится, а не минимальная по всем.
 *     (3) Тара с пересчётами не удаляется. (4) Масло в архиве вне прогноза.
 *     (5) Прогноз делит на длину истории и режет выброс.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/audit-storage.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-audit-storage-")), "audit-storage.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-audit-storage-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-storage-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-storage-pin-0123456789";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;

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
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { setSetting, SETTING_KEYS } = await import("../../src/lib/settings.server.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const jobCancelRoute = await import("../../src/app/api/manager/job-cancel/route.ts");
const jobServicesRoute = await import("../../src/app/api/manager/job-services/route.ts");
const refundRoute = await import("../../src/app/api/manager/payment-refund/route.ts");
const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
const pricesRoute = await import("../../src/app/api/owner/extra-service-prices/route.ts");

const db = getDb();
const mechanic = await createMechanic({ name: "Ерлан Складской", phone: "+7 705 900 11 22", login: "erlan.storage", password: "mechanic-pass-2026" }, { actorType: "owner", actorId: "owner" }, db);
const cookieFor = (role: "manager" | "owner" | "mechanic", employeeId?: number) =>
  `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role, employeeId))}`;
const managerCookie = cookieFor("manager");
const ownerCookie = cookieFor("owner");
const mechanicCookie = cookieFor("mechanic", mechanic.id);

type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;
function request(url: string, options: { method?: string; body?: unknown; cookie?: string } = {}): Request {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"), headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}
async function call(handler: (request: Request) => Promise<Response>, req: Request) {
  const response = await handler(req);
  return { status: response.status, body: await response.json().catch(() => ({})) as JsonBody };
}

let sequence = 0;
/** Масло с ручной ценой поста 3 500 ₸/л и открытая бочка по закупке 2 000 ₸/л. */
async function newOil(salePerLiterKzt = 3_500) {
  sequence += 1;
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, sale_price_per_liter_tiyn) VALUES (?, '5W-30', 'API SP', 300000, ?)")
    .run(`Storage Oil №${sequence}`, salePerLiterKzt * 100)).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, opened_at) VALUES (?, ?, 200000, 200000, 'open', 200000, 'drum', CURRENT_TIMESTAMP)")
    .run(productId, `STO-DRUM-${sequence}`);
  return productId;
}

async function placeOrder(options: {
  items: Array<{ system: "engine" | "transmission"; productId: number; expectedVolumeMl: number }>;
  amountKzt: number; scope?: "engine" | "transmission" | "both";
  extraServices?: string[]; extraServicePrices?: Record<string, number>; warrantyForJobCode?: string; phone?: string; vin?: string; initialMileageKm?: number;
}) {
  sequence += 1;
  const phone = options.phone ?? `+7 705 7${String(100_000 + sequence).slice(-6)}`;
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    cookie: managerCookie,
    body: {
      name: "Клиент Средний", phone, vin: options.vin ?? `STORAGEVIN${String(sequence).padStart(8, "0")}`, plate: `${400 + sequence} STO 02`,
      make: "Toyota", model: "Camry", year: 2018, color: "белый", initialMileageKm: options.initialMileageKm ?? 80_000, estimatedDailyKm: 50,
      withoutDocument: true, confirmNewVehicle: true, mechanicId: mechanic.id,
      serviceScope: options.scope ?? (options.items.length === 2 ? "both" : options.items[0]?.system ?? "engine"),
      amountKzt: options.amountKzt, paymentMethod: "cash", items: options.items,
      extraServices: options.extraServices ?? [], extraServicePrices: options.extraServicePrices ?? {},
      warrantyForJobCode: options.warrantyForJobCode ?? "",
    },
  }));
  assert.equal(result.status, 201, `заказ не оформлен: ${JSON.stringify(result.body)}`);
  const jobId = Number(result.body.jobId);
  const items = await db.prepare("SELECT id, system FROM service_job_items WHERE job_id = ? ORDER BY id").all<{ id: number; system: string }>(jobId);
  return { jobId, jobCode: String(result.body.jobCode), token: String(result.body.token), items, phone, vin: options.vin ?? `STORAGEVIN${String(sequence).padStart(8, "0")}` };
}

async function openByQr(token: string) {
  const result = await call(consumeRoute.POST, request("/api/mechanic/consume", { cookie: mechanicCookie, body: { token } }));
  assert.equal(result.status, 200, `QR не открылся: ${JSON.stringify(result.body)}`);
}
async function closeJob(body: Record<string, unknown>) {
  return call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie: mechanicCookie, body }));
}
async function summary() {
  const result = await call(summaryRoute.GET, request("/api/owner/summary", { cookie: ownerCookie }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
const metric = (body: JsonBody, key: string) => Number((body.metrics as Record<string, unknown>)[key]);

test("#24 донья дочищаются: 3 л в открытой + норма 4 л → назначена открытая, механик добрал из запечатанной", async () => {
  sequence += 1;
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, sale_price_per_liter_tiyn) VALUES (?, '5W-30', 'API SP', 300000, 350000)")
    .run(`Bottom Oil №${sequence}`)).lastInsertRowid);
  const bottom = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, opened_at) VALUES (?, ?, 200000, 3000, 'open', 200000, 'drum', CURRENT_TIMESTAMP)")
    .run(productId, `BOTTOM-${sequence}`)).lastInsertRowid);
  const sealed = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind) VALUES (?, ?, 200000, 200000, 'sealed', 200000, 'drum')")
    .run(productId, `SEALED-${sequence}`)).lastInsertRowid);
  const order = await placeOrder({ items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }], amountKzt: 14_000 });
  const item = await db.prepare("SELECT container_id AS containerId FROM service_job_items WHERE job_id = ?").get<{ containerId: number }>(order.jobId);
  assert.equal(Number(item?.containerId), bottom, "назначено донышко, а не запечатанная");
  await openByQr(order.token);
  const done = await closeJob({ token: order.token, jobId: order.jobId, mileageKm: 80_100, items: [{ itemId: order.items[0].id, actualVolumeMl: 4_000 }] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const rows = await db.prepare("SELECT id, remaining_ml AS remainingMl, status FROM containers WHERE id IN (?, ?) ORDER BY id").all<{ id: number; remainingMl: number; status: string }>(bottom, sealed);
  assert.equal(Number(rows[0].remainingMl), 0, "донышко ушло целиком");
  assert.equal(rows[0].status, "empty");
  assert.equal(Number(rows[1].remainingMl), 199_000, "литр добрали из новой");
  assert.equal(rows[1].status, "open");
});

test("#30 цена канистры в приёмке — по канистре, которая назначится первой, а не минимальная по всем", async () => {
  const { canisterPriceByProduct } = await import("../../src/lib/oil-catalog-pricing.server.ts");
  sequence += 1;
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, '0W-20', 'API SP', 300000)")
    .run(`Canister Oil №${sequence}`)).lastInsertRowid);
  // Старая канистра (пришла раньше) с ценником 4 000 ₸/л и новая, дешёвая партия с ценником 3 500 ₸/л.
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, sale_price_per_liter_tiyn) VALUES (?, ?, 4000, 4000, 'sealed', 250000, 'canister', 400000)").run(productId, `OLD-CAN-${sequence}`);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, sale_price_per_liter_tiyn) VALUES (?, ?, 4000, 4000, 'sealed', 220000, 'canister', 350000)").run(productId, `NEW-CAN-${sequence}`);
  const price = (await canisterPriceByProduct(db, [productId])).get(productId);
  assert.equal(price, 400_000, "первой уйдёт старая канистра — её ценник и показываем, а не минимальный");
});

test("#54 тару с пересчётом или списанием удалить нельзя — история остаётся", async () => {
  const containersRoute = await import("../../src/app/api/owner/containers/route.ts");
  sequence += 1;
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, '5W-40', 'API SN', 300000)").run(`Adjust Oil №${sequence}`)).lastInsertRowid);
  const containerId = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind) VALUES (?, ?, 20000, 19000, 'open', 200000, 'drum')").run(productId, `ADJ-${sequence}`)).lastInsertRowid);
  await db.prepare("INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, note) VALUES (?, 'adjustment', -1000, 19000, 'Пересчёт: недостача литр')").run(containerId);
  const removed = await call(containersRoute.POST, request("/api/owner/containers", { cookie: ownerCookie, body: { containerId, action: "delete", reason: "Ошибочно заведена" } }));
  assert.equal(removed.status, 409, JSON.stringify(removed.body));
  assert.match(String(removed.body.error), /пересчётов 1/);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ?").get<{ total: number }>(containerId))?.total), 1, "движение на месте");
});

test("#65 масло в архиве не кричит «пора заказывать»; #68 прогноз делит на длину истории и режет выброс", async () => {
  const { forecastProductStock, robustDailyMl } = await import("../../src/lib/stock-forecast.server.ts");
  const { findLowStockProducts } = await import("../../src/lib/low-stock-alert.server.ts");
  sequence += 1;
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, '10W-40', 'API SL', 200000)").run(`Legacy Oil №${sequence}`)).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind) VALUES (?, ?, 20000, 0, 'empty', 150000, 'drum')").run(productId, `LEGACY-${sequence}`);
  assert.ok((await forecastProductStock(db)).some((row) => row.productId === productId && row.reorder), "пустое масло без архива — сигнал");
  const archived = await call((await import("../../src/app/api/owner/catalog/products/route.ts")).PATCH, request("/api/owner/catalog/products", { method: "PATCH", cookie: ownerCookie, body: { productId, archived: true } }));
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.ok(!(await forecastProductStock(db)).some((row) => row.productId === productId), "в архиве — вне прогноза");
  assert.ok(!(await findLowStockProducts(db)).some((row) => Number(row.productId) === productId), "и вне списка низких остатков");

  // История 3 дня по 4 л, окно 14: раньше 12/14 = 0,86 л/день, теперь 12/3 = 4 л/день.
  assert.equal(robustDailyMl([4000, 4000, 4000], 3), 4000);
  // Одна оптовая продажа 60 л среди обычных 4–5 л за 10 дней: выброс режется.
  assert.equal(Math.round(robustDailyMl([4000, 5000, 60000, 4000], 10)), Math.round(13000 / 9));
  // Ровный расход не занижается.
  assert.equal(Math.round(robustDailyMl([4000, 4000, 4000, 2000], 10)), 1400);
});
