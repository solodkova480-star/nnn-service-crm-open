import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Закрепляющий аудит 18.09.2026 — приёмка на стойке.
 *
 * #1 сумма сравнивается в целых тенге: подставленная round(тиыны / 100) не
 *    должна проигрывать тиынам (4,3 л × 3 308 ₸ = 14 224,4 ₸ → 14 224 ₸ проходит);
 * #2 госномер, набранный кириллицей, как ключ машины — латинизируется, а не
 *    режется регэкспом VIN;
 * #3 клиент СТО с индивидуальной наценкой — сумма по общему опту не отказ,
 *    а предупреждение;
 * #5 машина в работе у другого клиента — не «переоформить», а «открыто задание»;
 *    vehicle-transfer при открытом задании отказывает;
 * #11 vehicle-transfer выдаёт новому владельцу приглашение в кабинет, а не ссылку без входа.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/intake-audit-20260918.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-intake-audit-")), "intake-audit.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-intake-audit-0123456789";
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
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const transferRoute = await import("../../src/app/api/manager/vehicle-transfer/route.ts");
const buyersRoute = await import("../../src/app/api/storage/buyers/route.ts");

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

// Бочка с дробной ценой за литр в пересчёте на объём: 3 308 ₸/л × 4,3 л = 14 224,4 ₸.
const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Kraft 5W-30', '5W-30', 'API SP', 330800)").run()).lastInsertRowid);
await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at) VALUES (?, 'BARREL-AUD-1', 200000, 200000, 'open', 330800, CURRENT_TIMESTAMP)").run(productId);
// СТО с индивидуальной наценкой 10 %: общий опт — 0 %.
const workshopCreated = await call(buyersRoute.POST, request("/api/storage/buyers", { name: "СТО Десять Процентов", phone: "+7 707 555 66 77" }, ownerCookie));
assert.equal(workshopCreated.status, 200, JSON.stringify(workshopCreated.body));
const workshopId = Number((workshopCreated.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Десять Процентов")!.id);
await db.prepare("UPDATE wholesale_buyers SET markup_percent = 10 WHERE id = ?").run(workshopId);

const intakeBody = (extra: Record<string, unknown> = {}) => ({
  name: "Клиент Аудита", phone: "+7 701 800 00 01", vin: "", plate: "", make: "Toyota", model: "Camry", year: 2015, color: "серый",
  initialMileageKm: 120_000, estimatedDailyKm: 40, withoutDocument: true, serviceScope: "engine", paymentMethod: "cash",
  items: [{ system: "engine", productId, expectedVolumeMl: 4_300 }], ...extra,
});

test("#1 сумма в целых тенге: 14 224 ₸ за 4,3 л × 3 308 ₸ (14 224,4) проходит без причины скидки; 14 223 — просит причину", async () => {
  // Клиент СТО без наценки платит закупку: 4,3 × 330 800 = 1 422 440 тиын — стойка подставит 14 224.
  const workshopCreatedZero = await call(buyersRoute.POST, request("/api/storage/buyers", { name: "СТО Ноль", phone: "+7 707 555 66 78" }, ownerCookie));
  const zeroId = Number((workshopCreatedZero.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Ноль")!.id);
  const ok = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ vin: "100 AUD 02", plate: "100 AUD 02", workshopId: zeroId, amountKzt: 14_224 })));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const short = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Второй Аудита", phone: "+7 701 800 00 02", vin: "101 AUD 02", plate: "101 AUD 02", workshopId: zeroId, amountKzt: 14_223 })));
  assert.equal(short.status, 409, JSON.stringify(short.body));
  assert.match(String(short.body.error), /ниже закупочной/);
});

test("#2 госномер кириллицей как ключ машины: латинизируется, приёмка проходит, ключ — латиницей", async () => {
  const created = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Кириллица Тест", phone: "+7 701 800 00 03", vin: "778 КМН 02", plate: "778 КМН 02", amountKzt: 20_000,
  })));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const vehicle = await db.prepare("SELECT vin, identifier_key AS key, plate FROM vehicles WHERE customer_id = ?").get<{ vin: string; key: string; plate: string }>(Number(created.body.customerId));
  assert.equal(vehicle?.key, "778KMH02", "ключ — латиницей");
  assert.equal(vehicle?.vin, "778 KMH 02");
  assert.equal(vehicle?.plate, "778 KMH 02");
});

test("#3 клиент СТО с наценкой 10 %: сумма по общему опту — 409 workshopMarkup с ценой масла для стойки; с этой суммой — 201; ниже закупки — отказ", async () => {
  // 4,3 л × 3 308 ₸ закупки = 14 224 ₸; с наценкой СТО 10 % масло = round(3 308 × 1,1) = 3 639 ₸/л × 4,3 = 15 648 ₸ (округление литра до целых тенге).
  const short = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "От СТО Десять", phone: "+7 701 800 00 04", vin: "200 STO 02", plate: "200 STO 02", workshopId, amountKzt: 14_224,
  })));
  assert.equal(short.status, 409, JSON.stringify(short.body));
  assert.equal(short.body.needsConfirmation, "workshopMarkup");
  assert.equal(short.body.workshopMarkupPercent, 10);
  const expected = Number(short.body.oilCostKzt);
  assert.ok(expected > 14_224 && expected < 16_000, `цена масла с наценкой: ${expected}`);
  const ok = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "От СТО Десять", phone: "+7 701 800 00 04", vin: "200 STO 02", plate: "200 STO 02", workshopId, amountKzt: expected,
  })));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  // Ниже закупки — по-прежнему отказ без вариантов.
  const below = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "От СТО Десять Два", phone: "+7 701 800 00 05", vin: "201 STO 02", plate: "201 STO 02", workshopId, amountKzt: 14_000,
  })));
  assert.equal(below.status, 409, JSON.stringify(below.body));
  assert.match(String(below.body.error), /ниже закупочной/);
});

test("#6 ревью: кириллица без латинского двойника в ключе машины — 400 «неверный формат», а не тихо укороченный ключ", async () => {
  const wrong = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Раскладка Тест", phone: "+7 701 800 00 10", vin: "777 ВДЫ 02", plate: "777 ВДЫ 02", amountKzt: 20_000,
  })));
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.match(String(wrong.body.error), /VIN/i);
  const total = await db.prepare("SELECT COUNT(*) AS total FROM vehicles WHERE identifier_key = '777B02'").get<{ total: number }>();
  assert.equal(Number(total?.total), 0, "машина под искажённым ключом не заведена");
});

test("#3/#7 ревью: карточка клиента отключённого СТО — без бейджа и без опта (как считает сервер)", async () => {
  const customerRoute = await import("../../src/app/api/manager/customer/route.ts");
  const before = await call(customerRoute.POST, request("/api/manager/customer", { query: "+7 701 800 00 04" }));
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal((before.body.customer as JsonBody).workshopName, "СТО Десять Процентов");
  assert.equal((before.body.customer as JsonBody).workshopMarkupPercent, 10);
  await db.prepare("UPDATE wholesale_buyers SET active = 0 WHERE id = ?").run(workshopId);
  const after = await call(customerRoute.POST, request("/api/manager/customer", { query: "+7 701 800 00 04" }));
  assert.equal((after.body.customer as JsonBody).workshopName, null, "отключённый партнёр — клиент снова наш");
  await db.prepare("UPDATE wholesale_buyers SET active = 1 WHERE id = ?").run(workshopId);
});

test("#5 машина в работе у другого клиента: не «переоформить», а «открыто задание»; передача машины при открытом задании — отказ", async () => {
  const first = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Хозяин Машины", phone: "+7 701 800 00 06", vin: "JTNBK40K503099137", plate: "300 JOB 02", amountKzt: 20_000,
  })));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const vehicleId = Number((await db.prepare("SELECT id FROM vehicles WHERE identifier_key = 'JTNBK40K503099137'").get<{ id: number }>())?.id);
  const other = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Родственник", phone: "+7 701 800 00 07", vin: "JTNBK40K503099137", plate: "300 JOB 02", amountKzt: 20_000,
  })));
  assert.ok(other.status >= 400 && other.status < 500, JSON.stringify(other.body));
  assert.notEqual(other.body.needsConfirmation, "transferVehicle", "кнопки «переоформить» на машину под подъёмником быть не должно");
  assert.match(String(other.body.error), /уже открыто задание NNN-/);
  const transfer = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", { vehicleId, phone: "+7 701 800 00 07", name: "Родственник" }));
  assert.ok(transfer.status >= 400 && transfer.status < 500, JSON.stringify(transfer.body));
  assert.match(String(transfer.body.error), /идёт работа NNN-/);
  const owner = await db.prepare("SELECT customer_id AS customerId FROM vehicles WHERE id = ?").get<{ customerId: number }>(vehicleId);
  assert.equal(Number(owner?.customerId), Number(first.body.customerId), "владелец не сменился");
});

test("#11 передача машины без открытого задания: новому владельцу — приглашение в кабинет, а не ссылка без входа", async () => {
  const created = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Продавец", phone: "+7 701 800 00 08", vin: "JTNBK40K503011111", plate: "400 SEL 02", amountKzt: 20_000,
  })));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const vehicleId = Number((await db.prepare("SELECT id FROM vehicles WHERE identifier_key = 'JTNBK40K503011111'").get<{ id: number }>())?.id);
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE vehicle_id = ?").run(vehicleId);
  const transfer = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", { vehicleId, phone: "+7 701 800 00 09", name: "Покупатель" }));
  assert.equal(transfer.status, 200, JSON.stringify(transfer.body));
  assert.match(String(transfer.body.clientAccessUrl), /^https?:\/\/[^/]+\/invite\/[A-Za-z0-9_-]+$/, "одноразовое приглашение");
  assert.equal(transfer.body.cabinetIsInvite, true);
  assert.match(String(transfer.body.message), /Покупатель, здравствуйте! Это NNN SERVICE/);
  assert.match(String(transfer.body.message), /Ссылка одноразовая/);
  assert.doesNotMatch(String(transfer.body.message), /client\?token=/);
});

test("#1 ревью: переоформление из конфликта приёмки (issueInvite:false) не сжигает приглашение — его выпишет приёмка", async () => {
  const created = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Продавец Два", phone: "+7 701 800 00 11", vin: "JTNBK40K503022509", plate: "401 SEL 02", amountKzt: 20_000,
  })));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const vehicleId = Number((await db.prepare("SELECT id FROM vehicles WHERE identifier_key = 'JTNBK40K503022509'").get<{ id: number }>())?.id);
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE vehicle_id = ?").run(vehicleId);
  const transfer = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", { vehicleId, phone: "+7 701 800 00 12", name: "Покупатель Два", issueInvite: false }));
  assert.equal(transfer.status, 200, JSON.stringify(transfer.body));
  assert.equal(transfer.body.cabinetIsInvite, false);
  assert.match(String(transfer.body.message), /придёт отдельным сообщением/);
  const invites = await db.prepare("SELECT COUNT(*) AS total FROM client_invites WHERE customer_id = ?").get<{ total: number }>(Number(transfer.body.customerId));
  assert.equal(Number(invites?.total ?? 0), 0, "приглашение не выписано");
  // Приёмка нового владельца выписывает его сама.
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Покупатель Два", phone: "+7 701 800 00 12", vehicleId, vin: "JTNBK40K503022509", plate: "401 SEL 02", amountKzt: 20_000,
  })));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  assert.match(String(intake.body.clientAccessUrl), /^https?:\/\/[^/]+\/invite\//, "ключ от кабинета — в подтверждении приёмки");
});

test("объём введён вручную: 9,5 л против 8,2 по справочнику — заказ создаётся без причин и подтверждений", async () => {
  // Audi Q7: менеджер видит мотор, справочник усреднённый. Раньше приёмка
  // отвечала 409 и требовала написать причину — стойка вставала намертво.
  const created = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Ауди Ручной Объём", phone: "+7 701 800 00 20", vin: "WAUZZZ4L58D012345", plate: "907 QRT 02", confirmNewVehicle: true,
    make: "Audi", model: "Q7", year: 2014, amountKzt: 45_000,
    items: [{ system: "engine", productId, expectedVolumeMl: 9_500, selectionEvidence: { capacity: "8.2 l" } }],
  })));
  assert.equal(created.status, 201, JSON.stringify(created.body));
});
