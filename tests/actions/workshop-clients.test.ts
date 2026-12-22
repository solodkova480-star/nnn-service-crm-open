import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Клиенты СТО-партнёров (18.09.2026).
 *
 * СТО меняет клиенту контрактный мотор и заливает наше обкаточное масло; через
 * 1 000 км он приезжает к нам на первую замену. Проверяется весь путь: запись
 * клиента без заказа → напоминание об обкатке → приёмка по телефону с той же
 * машиной без дублей и блокеров → закрытие работы гасит обкаточное; чужая
 * машина — мягкий 409 с владельцем и переоформление; телефон СТО — отказ.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/workshop-clients.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-workshop-")), "workshop.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-workshop-0123456789abc";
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
const { BREAK_IN_INTERVAL_KM, BREAK_IN_SERVICE_INTERVAL } = await import("../../src/lib/mileage-reminders.ts");
const { normalizePhone } = await import("../../src/lib/phone.ts");
const registerRoute = await import("../../src/app/api/manager/vehicle-register/route.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const transferRoute = await import("../../src/app/api/manager/vehicle-transfer/route.ts");
const customerRoute = await import("../../src/app/api/manager/customer/route.ts");
const buyersRoute = await import("../../src/app/api/storage/buyers/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");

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

// СТО-партнёр, масло на посту и механик для закрытия работы.
const workshopCreated = await call(buyersRoute.POST, request("/api/storage/buyers", { name: "СТО Мотор-Сервис", phone: "+7 707 111 22 33" }, ownerCookie));
assert.equal(workshopCreated.status, 200, JSON.stringify(workshopCreated.body));
const workshopId = Number((workshopCreated.body.buyers as JsonBody[]).find((buyer) => buyer.name === "СТО Мотор-Сервис")!.id);
const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('United Oil Обкатка', '10W-40', 'API SN', 300000)").run()).lastInsertRowid);
await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at) VALUES (?, 'BARREL-WS-1', 200000, 200000, 'open', 250000, CURRENT_TIMESTAMP)").run(productId);
const mechanicId = (await createMechanic({ name: "Бауыржан Тестов", phone: "+7 705 000 00 09", login: "bauka.workshop", password: "mechanic-pass-2026" }, { actorType: "owner", actorId: "test" }, db)).id;

const CLIENT_PHONE = "+7 701 900 00 01";
const registerBody = (extra: Record<string, unknown> = {}) => ({
  name: "Ерлан Контрактный", phone: CLIENT_PHONE, vin: "921 WSC 02", plate: "921 WSC 02", make: "Toyota", model: "Camry", year: 2012, color: "чёрный",
  engineDisplacementCc: "2494", enginePowerKw: "133", initialMileageKm: 180_000, estimatedDailyKm: 50, workshopId, breakIn: true, manualDocument: true, ...extra,
});

let vehicleId = 0;
let customerId = 0;

test("список СТО для стойки — GET /api/storage/buyers", async () => {
  const listed = await call(buyersRoute.GET, request("/api/storage/buyers"));
  assert.equal(listed.status, 200);
  assert.ok((listed.body.buyers as JsonBody[]).some((buyer) => Number(buyer.id) === workshopId));
});

test("клиент СТО без заказа: карточка с отметкой СТО, машина по госномеру, техпаспорт вручную, пробег, напоминание об обкатке", async () => {
  const created = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody()));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.createdCustomer, true);
  assert.equal(created.body.createdVehicle, true);
  assert.equal(created.body.documentMode, "manual");
  assert.equal(created.body.workshopName, "СТО Мотор-Сервис");
  vehicleId = Number(created.body.vehicleId);
  customerId = Number(created.body.customerId);

  const customer = await db.prepare("SELECT workshop_id AS workshopId, name FROM customers WHERE id = ?").get<{ workshopId: number | null; name: string }>(customerId);
  assert.equal(Number(customer?.workshopId), workshopId, "карточка помечена «от СТО»");
  const vehicle = await db.prepare("SELECT identifier_key AS key, document_status AS documentStatus, mileage_km AS mileageKm, engine_displacement_cc AS cc FROM vehicles WHERE id = ?")
    .get<{ key: string; documentStatus: string; mileageKm: number; cc: number }>(vehicleId);
  assert.equal(vehicle?.key, "921WSC02", "без VIN ключ машины — госномер");
  assert.equal(vehicle?.documentStatus, "manual");
  assert.equal(Number(vehicle?.mileageKm), 180_000);
  const reading = await db.prepare("SELECT note FROM mileage_readings WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1").get<{ note: string }>(vehicleId);
  assert.match(reading?.note ?? "", /обкаточного масла на СТО «СТО Мотор-Сервис»/);

  const reminder = await db.prepare("SELECT service_record_id AS recordId, customer_id AS customerId, status, target_mileage_km AS target, scheduled_at AS scheduledAt, message FROM service_reminders WHERE vehicle_id = ?")
    .get<{ recordId: number | null; customerId: number; status: string; target: number; scheduledAt: string; message: string }>(vehicleId);
  assert.ok(reminder, "напоминание об обкатке создано");
  assert.equal(reminder!.recordId, null, "обкаточное живёт без записи о работе");
  assert.equal(Number(reminder!.customerId), customerId);
  assert.equal(reminder!.status, "scheduled");
  assert.equal(Number(reminder!.target), 180_000 + BREAK_IN_INTERVAL_KM);
  assert.ok(new Date(reminder!.scheduledAt).getTime() >= Date.now() + 23 * 3_600_000, "не раньше чем через сутки");
  assert.match(reminder!.message, /Обкатка после замены мотора на СТО «СТО Мотор-Сервис» на Toyota Camry \(921 WSC 02\)/);
  assert.equal(created.body.reminder.targetMileageKm, 181_000);
});

test("телефон СТО вместо телефона клиента — отказ, карточка не заводится", async () => {
  const before = Number((await db.prepare("SELECT COUNT(*) AS total FROM customers").get<{ total: number }>())?.total ?? 0);
  const refused = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ phone: "+7 707 111 22 33", vin: "888 XYZ 02", plate: "888 XYZ 02" })));
  assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /телефон СТО «СТО Мотор-Сервис»/);
  const after = Number((await db.prepare("SELECT COUNT(*) AS total FROM customers").get<{ total: number }>())?.total ?? 0);
  assert.equal(after, before);
});

test("повторная запись той же машины — одна карточка, старое обкаточное гаснет, новое ставится; нельзя без отметки о документе", async () => {
  const noDocument = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ manualDocument: false })));
  assert.equal(noDocument.status, 400, JSON.stringify(noDocument.body));
  const again = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ initialMileageKm: 180_500 })));
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.createdVehicle, false);
  assert.equal(Number(again.body.vehicleId), vehicleId);
  const vehicles = await db.prepare("SELECT COUNT(*) AS total FROM vehicles WHERE customer_id = ?").get<{ total: number }>(customerId);
  assert.equal(Number(vehicles?.total), 1);
  const reminders = await db.prepare("SELECT status FROM service_reminders WHERE vehicle_id = ? ORDER BY id").all<{ status: string }>(vehicleId);
  assert.deepEqual(reminders.map((row) => row.status), ["cancelled", "scheduled"]);
  const lower = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ initialMileageKm: 100 })));
  assert.ok(lower.status >= 400 && lower.status < 500);
  assert.match(String(lower.body.error), /Пробег ниже/);
});

test("наш клиент, заехавший на СТО за мотором, остаётся нашим: отметка и имя существующей карточки не переписываются", async () => {
  const ours = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Сакен Наш", phone: "+7 701 900 00 02", vin: "555 OUR 02", plate: "555 OUR 02", workshopId: null, breakIn: false, withoutDocument: true, manualDocument: false })));
  assert.equal(ours.status, 201, JSON.stringify(ours.body));
  const viaWorkshop = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Сакен Другое Имя", phone: "+7 701 900 00 02", vin: "555 OUR 02", plate: "555 OUR 02", initialMileageKm: 181_000 })));
  assert.equal(viaWorkshop.status, 201, JSON.stringify(viaWorkshop.body));
  assert.equal(viaWorkshop.body.createdCustomer, false);
  const card = await db.prepare("SELECT workshop_id AS workshopId, name FROM customers WHERE id = ?").get<{ workshopId: number | null; name: string }>(Number(ours.body.customerId));
  assert.equal(card?.workshopId ?? null, null, "«наш» остаётся нашим");
  assert.equal(card?.name, "Сакен Наш", "имя существующей карточки не трогаем");
  const reminder = await db.prepare("SELECT COUNT(*) AS total FROM service_reminders WHERE vehicle_id = ? AND service_record_id IS NULL AND status = 'scheduled'").get<{ total: number }>(Number(ours.body.vehicleId));
  assert.equal(Number(reminder?.total), 1, "обкаточное напоминание поставлено и нашему клиенту");
});

test("карточка клиента отдаёт СТО и статус техпаспорта машины", async () => {
  const card = await call(customerRoute.POST, request("/api/manager/customer", { query: CLIENT_PHONE }));
  assert.equal(card.status, 200, JSON.stringify(card.body));
  assert.equal(card.body.found, true);
  assert.equal((card.body.customer as JsonBody).workshopName, "СТО Мотор-Сервис");
  assert.equal(Number((card.body.customer as JsonBody).workshopId), workshopId);
  const vehicle = (card.body.vehicles as JsonBody[]).find((row) => Number(row.id) === vehicleId)!;
  assert.equal(vehicle.documentStatus, "manual");
});

test("клиент приехал после обкатки: приёмка по телефону с той же машиной и настоящим VIN — без дублей, обкаточное гаснет, новое напоминание заводское", async () => {
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Ерлан Контрактный", phone: CLIENT_PHONE, vehicleId, vin: "JTNBK40K503012345", plate: "921 WSC 02", make: "Toyota", model: "Camry", year: 2012, color: "чёрный",
    initialMileageKm: 181_200, estimatedDailyKm: 50, manualDocument: true, serviceScope: "engine", amountKzt: 25_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_500 }],
  }));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  const vehicles = await db.prepare("SELECT id, vin, identifier_key AS key, document_status AS documentStatus FROM vehicles WHERE customer_id = ?").all<{ id: number; vin: string; key: string; documentStatus: string }>(customerId);
  assert.equal(vehicles.length, 1, "VIN дописан в ту же карточку, второй машины нет");
  assert.equal(vehicles[0].vin, "JTNBK40K503012345");
  assert.equal(vehicles[0].key, "JTNBK40K503012345");
  const attached = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = 'vehicle_vin_attached' AND entity_id = ?").get<{ total: number }>(String(vehicleId));
  assert.equal(Number(attached?.total), 1);
  const created = await db.prepare("SELECT details FROM audit_events WHERE action = 'service_job_created' ORDER BY id DESC LIMIT 1").get<{ details: string }>();
  const details = JSON.parse(String(created?.details ?? "{}")) as { documentMode?: string; workshopId?: number | null };
  assert.equal(details.documentMode, "manual");
  assert.equal(details.workshopId ?? null, null, "существующей карточке отметку СТО приёмка не переписывает");

  const jobId = Number(intake.body.jobId);
  const items = await db.prepare("SELECT id, expected_volume_ml AS expectedVolumeMl FROM service_job_items WHERE job_id = ?").all<{ id: number; expectedVolumeMl: number }>(jobId);
  const closed = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    jobId, mileageKm: 181_200, items: items.map((item) => ({ itemId: item.id, actualVolumeMl: item.expectedVolumeMl })),
    standInReason: "первая замена после обкатки, записал менеджер", standInMechanicId: mechanicId,
  }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const reminders = await db.prepare("SELECT service_record_id AS recordId, status, target_mileage_km AS target FROM service_reminders WHERE vehicle_id = ? ORDER BY id")
    .all<{ recordId: number | null; status: string; target: number }>(vehicleId);
  const breakIns = reminders.filter((row) => row.recordId === null);
  assert.ok(breakIns.length >= 1 && breakIns.every((row) => row.status === "cancelled"), "обкаточные погашены первой заменой у нас");
  const regular = reminders.filter((row) => row.recordId !== null);
  assert.equal(regular.length, 1);
  assert.equal(regular[0].status, "scheduled");
  assert.ok(Number(regular[0].target) >= 181_200 + 5_000, "дальше — обычный интервал, не обкаточный");
});

test("обкаточное масло льём мы: интервал первой замены в позиции, закрытие работы ставит напоминание на +1 000 км с текстом про обкатку", async () => {
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Марат Обкатка", phone: "+7 701 900 00 03", vin: "444 BRK 02", plate: "444 BRK 02", make: "Hyundai", model: "Sonata", year: 2015, color: "серый",
    initialMileageKm: 90_000, estimatedDailyKm: 60, withoutDocument: true, workshopId, breakIn: true, serviceScope: "engine", amountKzt: 25_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
  }));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  const jobId = Number(intake.body.jobId);
  const item = await db.prepare("SELECT id, expected_volume_ml AS expectedVolumeMl, selection_evidence AS evidence FROM service_job_items WHERE job_id = ?").get<{ id: number; expectedVolumeMl: number; evidence: string }>(jobId);
  const evidence = JSON.parse(String(item?.evidence ?? "{}")) as { serviceInterval?: string; breakIn?: boolean };
  assert.equal(evidence.serviceInterval, BREAK_IN_SERVICE_INTERVAL);
  assert.equal(evidence.breakIn, true);
  const card = await db.prepare("SELECT workshop_id AS workshopId FROM customers WHERE phone = ?").get<{ workshopId: number | null }>(normalizePhone("+7 701 900 00 03"));
  assert.equal(Number(card?.workshopId), workshopId, "новой карточке — отметка СТО");

  const closed = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    jobId, mileageKm: 90_000, items: [{ itemId: item!.id, actualVolumeMl: item!.expectedVolumeMl }], standInReason: "записал менеджер", standInMechanicId: mechanicId,
  }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const reminder = await db.prepare("SELECT target_mileage_km AS target, message FROM service_reminders WHERE vehicle_id = (SELECT id FROM vehicles WHERE identifier_key = '444BRK02') AND status = 'scheduled'")
    .get<{ target: number; message: string }>();
  assert.equal(Number(reminder?.target), 90_000 + BREAK_IN_INTERVAL_KM);
  assert.match(reminder?.message ?? "", /Обкатка мотора .* подходит к концу/);
});

test("машина за другой карточкой: мягкий 409 с владельцем, переоформление переносит обкаточное, отметка СТО — только новой карточке", async () => {
  // Машина записана на Ерлана (клиент СТО). Приезжает Динара с тем же VIN и своим телефоном.
  const conflict = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Динара Новая", phone: "+7 701 900 00 04", vin: "JTNBK40K503012345", plate: "921 WSC 02", make: "Toyota", model: "Camry", year: 2012, color: "чёрный",
    initialMileageKm: 182_000, estimatedDailyKm: 50, withoutDocument: true, serviceScope: "engine", amountKzt: 25_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_500 }],
  }));
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.needsConfirmation, "transferVehicle");
  const owner = conflict.body.conflictVehicle as JsonBody;
  assert.equal(Number(owner.vehicleId), vehicleId);
  assert.equal(owner.ownerName, "Ерлан Контрактный");
  assert.equal(owner.ownerWorkshopName, "СТО Мотор-Сервис");
  assert.match(String(owner.ownerPhoneMasked), /^··· \d\d \d\d$/, "чужой номер целиком не показывается — только хвост");
  assert.equal(String(conflict.body.error), "VIN/FRAME уже привязан к другому клиенту — нужна проверка владельца", "текст прежний — старый экран не сломается");

  // Регистрация без заказа упирается в то же.
  const registerConflict = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Динара Новая", phone: "+7 701 900 00 04", vin: "JTNBK40K503012345", initialMileageKm: 182_000 })));
  assert.equal(registerConflict.status, 409);
  assert.equal(registerConflict.body.needsConfirmation, "transferVehicle");

  // Ставим Ерлану новое обкаточное (мотор поменяли ещё раз) и переоформляем машину на Динару через СТО.
  const reBreakIn = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ vin: "JTNBK40K503012345", initialMileageKm: 181_900 })));
  assert.equal(reBreakIn.status, 201, JSON.stringify(reBreakIn.body));
  const transfer = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", { vehicleId, phone: "+7 701 900 00 04", name: "Динара Новая", workshopId }));
  assert.equal(transfer.status, 200, JSON.stringify(transfer.body));
  const dinara = await db.prepare("SELECT id, workshop_id AS workshopId FROM customers WHERE phone = ?").get<{ id: number; workshopId: number | null }>(normalizePhone("+7 701 900 00 04"));
  assert.equal(Number(dinara?.workshopId), workshopId, "созданный получатель помечен СТО");
  const moved = await db.prepare("SELECT customer_id AS customerId, status FROM service_reminders WHERE vehicle_id = ? AND service_record_id IS NULL ORDER BY id DESC LIMIT 1").get<{ customerId: number; status: string }>(vehicleId);
  assert.equal(Number(moved?.customerId), Number(dinara?.id), "обкаточное переехало к новому владельцу");
  assert.equal(moved?.status, "scheduled");
  const regular = await db.prepare("SELECT status FROM service_reminders WHERE vehicle_id = ? AND service_record_id IS NOT NULL").all<{ status: string }>(vehicleId);
  assert.ok(regular.every((row) => row.status === "cancelled"), "обычные напоминания прежнего владельца погашены");

  // Теперь приёмка Динары проходит: та же машина, дублей нет.
  const ok = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Динара Новая", phone: "+7 701 900 00 04", vehicleId, vin: "JTNBK40K503012345", plate: "921 WSC 02", make: "Toyota", model: "Camry", year: 2012, color: "чёрный",
    initialMileageKm: 182_000, estimatedDailyKm: 50, withoutDocument: true, serviceScope: "engine", amountKzt: 25_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_500 }],
  }));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const total = await db.prepare("SELECT COUNT(*) AS total FROM vehicles WHERE identifier_key = 'JTNBK40K503012345'").get<{ total: number }>();
  assert.equal(Number(total?.total), 1);
});

test("схема SQLite: у service_reminders.service_record_id нет NOT NULL, индекс планировщика на месте", async () => {
  const info = await db.prepare("PRAGMA table_info(service_reminders)").all<{ name: string; notnull: number }>();
  const column = info.find((row) => row.name === "service_record_id");
  assert.ok(column);
  assert.equal(Number(column!.notnull), 0, "service_record_id без NOT NULL");
  const index = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_service_reminders_due'").get<{ name: string }>();
  assert.ok(index, "индекс планировщика на месте");
});

test("кириллический госномер как ключ и повтор по FRAME не ломают карточку; обкатка записывается на выбранную машину", async () => {
  // «А123ВС02» кириллицей: ключ латинизируется, как и госномер — одна машина при любом написании.
  const cyr = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Айгерим Кирилл", phone: "+7 701 900 00 05", vin: "А123ВС02", plate: "А123ВС02", initialMileageKm: 50_000 })));
  assert.equal(cyr.status, 201, JSON.stringify(cyr.body));
  const car = await db.prepare("SELECT identifier_key AS key, plate, vin FROM vehicles WHERE id = ?").get<{ key: string; plate: string; vin: string }>(Number(cyr.body.vehicleId));
  assert.equal(car?.key, "A123BC02");
  assert.equal(car?.plate, "A123BC02");
  const lat = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Айгерим Кирилл", phone: "+7 701 900 00 05", vin: "A123BC02", plate: "A123BC02", initialMileageKm: 50_100 })));
  assert.equal(lat.status, 201, JSON.stringify(lat.body));
  assert.equal(Number(lat.body.vehicleId), Number(cyr.body.vehicleId), "латиницей и кириллицей — одна машина");

  // Повтор по FRAME без госномера: госномер, марка и модель не стираются.
  const byFrame = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Айгерим Кирилл", phone: "+7 701 900 00 05", vin: "A123BC02", plate: "", make: "", model: "", initialMileageKm: 50_200 })));
  assert.ok(byFrame.status === 201 || byFrame.status === 400, JSON.stringify(byFrame.body));
  const kept = await db.prepare("SELECT plate, make, model FROM vehicles WHERE id = ?").get<{ plate: string; make: string; model: string }>(Number(cyr.body.vehicleId));
  assert.equal(kept?.plate, "A123BC02");
  assert.equal(kept?.make, "Toyota");

  // Обкатка на уже выбранную машину клиента — по vehicleId, без поиска по ключу.
  const onVehicle = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Айгерим Кирилл", phone: "+7 701 900 00 05", vin: "A123BC02", plate: "A123BC02", vehicleId: Number(cyr.body.vehicleId), initialMileageKm: 50_300 })));
  assert.equal(onVehicle.status, 201, JSON.stringify(onVehicle.body));
  assert.equal(onVehicle.body.createdVehicle, false);
  const total = await db.prepare("SELECT COUNT(*) AS total FROM vehicles WHERE customer_id = ?").get<{ total: number }>(Number(cyr.body.customerId));
  assert.equal(Number(total?.total), 1);
});

test("приёмка без выбора машины: VIN клиента дописывается в его госномерную карточку, а не заводит вторую", async () => {
  const reg = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Нурлан Госномер", phone: "+7 701 900 00 06", vin: "333 NNN 02", plate: "333 NNN 02", initialMileageKm: 70_000 })));
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Нурлан Госномер", phone: "+7 701 900 00 06", vin: "KMHDN45D12U123456", plate: "333 NNN 02", make: "Toyota", model: "Camry", year: 2012, color: "чёрный",
    initialMileageKm: 70_500, estimatedDailyKm: 50, manualDocument: true, serviceScope: "engine", amountKzt: 25_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_500 }],
  }));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  const cars = await db.prepare("SELECT vin, identifier_key AS key FROM vehicles WHERE customer_id = ?").all<{ vin: string; key: string }>(Number(reg.body.customerId));
  assert.equal(cars.length, 1, "вторая карточка не появилась");
  assert.equal(cars[0].key, "KMHDN45D12U123456");
});

test("клиент СТО платит за масло по опту (закупка, 0 %), наш клиент — с маржой; сумма по закупке у нашего — отказ", async () => {
  // Бочка BARREL-WS-1: закупка 2 500 ₸/л. 4 л по закупке = 10 000 ₸ + работы 0.
  const workshopClient = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Асель ОтСТО", phone: "+7 701 900 00 07", vin: "700 STO 02", plate: "700 STO 02", make: "Kia", model: "Rio", year: 2018, color: "белый",
    initialMileageKm: 40_000, estimatedDailyKm: 40, withoutDocument: true, workshopId, serviceScope: "engine", amountKzt: 10_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
  }));
  assert.equal(workshopClient.status, 201, JSON.stringify(workshopClient.body));
  assert.ok((workshopClient.body.verificationWarnings as string[]).some((warning) => /по опту/.test(warning)), "стойке сказано, что масло по опту");
  const audited = await db.prepare("SELECT details FROM audit_events WHERE action = 'service_job_created' ORDER BY id DESC LIMIT 1").get<{ details: string }>();
  const details = JSON.parse(String(audited?.details ?? "{}")) as { workshopPricing?: { oilCostTiyn: number } | null };
  assert.equal(details.workshopPricing?.oilCostTiyn, 1_000_000, "4 л × 2 500 ₸ закупки = 10 000 ₸ в тиынах");

  // Наш клиент с той же суммой — ниже цены сервиса (с наценкой), без причины скидки — отказ.
  const ours = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Болат Наш", phone: "+7 701 900 00 08", vin: "800 OUR 02", plate: "800 OUR 02", make: "Kia", model: "Rio", year: 2018, color: "белый",
    initialMileageKm: 40_000, estimatedDailyKm: 40, withoutDocument: true, serviceScope: "engine", amountKzt: 10_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
  }));
  assert.equal(ours.status, 409, JSON.stringify(ours.body));
  assert.match(String(ours.body.error), /ниже нашей цены/);
});

test("объём и мощность из техпаспорта: «1.6», 35 000 и мусор не роняют запись клиента — в базу идёт NULL, разумные значения пишутся", async () => {
  // На бою engine_displacement_cc — integer с CHECK 1..30000, engine_power_kw — numeric > 0:
  // «1.6» давала 22P02, 35 000 — 23514, и стойка получала «Не удалось записать клиента».
  const litres = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Жанар Объём", phone: "+7 701 900 00 09", vin: "600 CCX 02", plate: "600 CCX 02", engineDisplacementCc: "1.6", enginePowerKw: "35000", initialMileageKm: 30_000 })));
  assert.equal(litres.status, 201, JSON.stringify(litres.body));
  const engine = (id: number) => db.prepare("SELECT engine_displacement_cc AS cc, engine_power_kw AS kw FROM vehicles WHERE id = ?").get<{ cc: number | null; kw: number | null }>(id);
  const created = await engine(Number(litres.body.vehicleId));
  assert.equal(created?.cc ?? null, null, "«1.6» — литры, а не см³: ни 1.6, ни 2 в integer-колонку не пишем");
  assert.equal(created?.kw ?? null, null, "35 000 кВт — не мощность");

  // Разумные значения записываются: объём — целое, мощность — с дробью, как в техпаспорте.
  const sane = await call(registerRoute.POST, request("/api/manager/vehicle-register", registerBody({ name: "Жанар Объём", phone: "+7 701 900 00 09", vin: "600 CCX 02", plate: "600 CCX 02", engineDisplacementCc: 1598, enginePowerKw: "90.5", initialMileageKm: 30_100 })));
  assert.equal(sane.status, 201, JSON.stringify(sane.body));
  assert.equal(Number(sane.body.vehicleId), Number(litres.body.vehicleId));
  assert.deepEqual(await engine(Number(sane.body.vehicleId)), { cc: 1598, kw: 90.5 });

  // За пределами CHECK и без полей вовсе — записанное не затирается, запись проходит.
  const over = await call(registerRoute.POST, request("/api/manager/vehicle-register", { ...registerBody({ name: "Жанар Объём", phone: "+7 701 900 00 09", vin: "600 CCX 02", plate: "600 CCX 02", initialMileageKm: 30_200 }), engineDisplacementCc: "35000", enginePowerKw: "-5" }));
  assert.equal(over.status, 201, JSON.stringify(over.body));
  const omitted = registerBody({ name: "Жанар Объём", phone: "+7 701 900 00 09", vin: "600 CCX 02", plate: "600 CCX 02", initialMileageKm: 30_300 }) as Record<string, unknown>;
  delete omitted.engineDisplacementCc;
  delete omitted.enginePowerKw;
  const without = await call(registerRoute.POST, request("/api/manager/vehicle-register", omitted));
  assert.equal(without.status, 201, JSON.stringify(without.body));
  assert.deepEqual(await engine(Number(sane.body.vehicleId)), { cc: 1598, kw: 90.5 }, "мусор и пустота не затирают подтверждённый мотор");
});

test("масло за счёт СТО: с клиента только работы, после заливки — долг СТО по опту во вкладке «Опт»; без флага долга нет", async () => {
  const { listWholesaleBuyers } = await import("../../src/lib/storage.server.ts");
  const before = (await listWholesaleBuyers(db)).find((buyer) => buyer.id === workshopId);
  // Бочка BARREL-WS-1: закупка 2 500 ₸/л, опт 0 % → 4 л = 10 000 ₸ в долг СТО.
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Сергей ЗаСчётСТО", phone: "+7 701 900 00 11", vin: "911 DBT 02", plate: "911 DBT 02", make: "Kia", model: "Cerato", year: 2016, color: "белый",
    initialMileageKm: 70_000, estimatedDailyKm: 40, withoutDocument: true, workshopId, oilOnWorkshopAccount: true,
    serviceScope: "engine", amountKzt: 0, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
  }));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  assert.ok((intake.body.verificationWarnings as string[]).some((warning) => /в долг СТО/.test(warning)), "стойке сказано, что масло уйдёт в долг СТО");
  const jobId = Number(intake.body.jobId);
  const item = await db.prepare("SELECT id, expected_volume_ml AS expectedVolumeMl, selection_evidence AS evidence FROM service_job_items WHERE job_id = ?")
    .get<{ id: number; expectedVolumeMl: number; evidence: string }>(jobId);
  const debt = (JSON.parse(String(item?.evidence ?? "{}")) as { workshopDebt?: { workshopId: number } }).workshopDebt;
  assert.equal(Number(debt?.workshopId), workshopId, "позиция знает, кому выставить счёт");
  // До заливки долга нет: заказ могут отменить.
  assert.equal((await db.prepare("SELECT COUNT(*) AS total FROM oil_sales WHERE job_id = ?").get<{ total: number }>(jobId))?.total, 0);

  const closed = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    jobId, mileageKm: 70_000, items: [{ itemId: item!.id, actualVolumeMl: 4_000 }], standInReason: "записал менеджер", standInMechanicId: mechanicId,
  }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const sale = await db.prepare("SELECT buyer_kind AS buyerKind, workshop_id AS workshopId, volume_ml AS volumeMl, price_per_liter_tiyn AS pricePerLiterTiyn, amount_tiyn AS amountTiyn, paid, order_code AS orderCode FROM oil_sales WHERE job_id = ?")
    .get<{ buyerKind: string; workshopId: number; volumeMl: number; pricePerLiterTiyn: number; amountTiyn: number; paid: number; orderCode: string }>(jobId);
  assert.ok(sale, "долг за масло записан");
  assert.equal(sale!.buyerKind, "workshop");
  assert.equal(Number(sale!.workshopId), workshopId);
  assert.equal(Number(sale!.volumeMl), 4_000, "по фактически залитому объёму");
  assert.equal(Number(sale!.pricePerLiterTiyn), 250000, "по опту: закупка 2 500 ₸/л, 0 %");
  assert.equal(Number(sale!.amountTiyn), 1_000_000, "4 л × 2 500 ₸ = 10 000 ₸");
  assert.equal(Number(sale!.paid), 0, "под запись");
  assert.match(String(sale!.orderCode), /^NNN-/, "видно, из какой работы долг");
  const after = (await listWholesaleBuyers(db)).find((buyer) => buyer.id === workshopId);
  assert.equal(Number(after?.unpaidTiyn ?? 0) - Number(before?.unpaidTiyn ?? 0), 1_000_000, "долг СТО вырос на стоимость масла");
  assert.equal(Number(after?.unpaidLitres ?? 0) - Number(before?.unpaidLitres ?? 0), 4, "и на залитые литры");

  // Тот же клиент СТО, но платит сам: долга у СТО не появляется.
  const paidByClient = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Сергей ЗаСчётСТО", phone: "+7 701 900 00 11", vin: "911 DBT 02", plate: "911 DBT 02", make: "Kia", model: "Cerato", year: 2016, color: "белый",
    initialMileageKm: 71_000, estimatedDailyKm: 40, withoutDocument: true, oilOnWorkshopAccount: false,
    serviceScope: "engine", amountKzt: 20_000, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
  }));
  assert.equal(paidByClient.status, 201, JSON.stringify(paidByClient.body));
  const secondJobId = Number(paidByClient.body.jobId);
  const secondItem = await db.prepare("SELECT id FROM service_job_items WHERE job_id = ?").get<{ id: number }>(secondJobId);
  const secondClosed = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    jobId: secondJobId, mileageKm: 71_000, items: [{ itemId: secondItem!.id, actualVolumeMl: 4_000 }], standInReason: "записал менеджер", standInMechanicId: mechanicId,
  }));
  assert.equal(secondClosed.status, 200, JSON.stringify(secondClosed.body));
  assert.equal((await db.prepare("SELECT COUNT(*) AS total FROM oil_sales WHERE job_id = ?").get<{ total: number }>(secondJobId))?.total, 0, "клиент заплатил сам — долга СТО нет");
});

test("СТО — масло без цены: заказ на 0 ₸ проходит, масло списано, долга нет, отчёт «СТО» показывает литры по СТО и маслу", async () => {
  const stoUsageRoute = await import("../../src/app/api/storage/sto-usage/route.ts");
  const intake = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Ерлан БезЦены", phone: "+7 701 900 00 21", vin: "921 STO 02", plate: "921 STO 02", make: "Toyota", model: "Camry", year: 2015, color: "серый",
    initialMileageKm: 120_000, estimatedDailyKm: 40, withoutDocument: true, breakIn: true,
    stoNoCharge: { workshopId }, oilOnWorkshopAccount: true,
    serviceScope: "engine", amountKzt: 0, paymentMethod: "cash",
    items: [{ system: "engine", productId, expectedVolumeMl: 4_500 }],
  }));
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  assert.ok((intake.body.verificationWarnings as string[]).some((warning) => /без цены/.test(warning)), "стойке сказано, что цена мимо CRM");
  const jobId = Number(intake.body.jobId);
  const item = await db.prepare("SELECT id, selection_evidence AS evidence FROM service_job_items WHERE job_id = ?").get<{ id: number; evidence: string }>(jobId);
  const evidence = JSON.parse(String(item?.evidence ?? "{}")) as { stoNoCharge?: { workshopId: number; workshopName: string }; workshopDebt?: unknown; breakIn?: boolean };
  assert.equal(Number(evidence.stoNoCharge?.workshopId), workshopId, "позиция помечена СТО");
  assert.equal(evidence.workshopDebt, undefined, "долг не назначен, даже если пришёл флаг «за счёт СТО»");
  assert.equal(evidence.breakIn, true);

  // Пока не залито — в отчёте «ждёт заливки».
  const report = async () => {
    const response = await stoUsageRoute.GET(new Request("https://nnn.local/api/storage/sto-usage", { headers: { cookie: managerCookie } }));
    assert.equal(response.status, 200);
    return (await response.json() as { report: { total: { cars: number; volumeMl: number; breakInMl: number; pendingMl: number }; byWorkshop: Array<{ key: string; volumeMl: number; oils: Array<{ label: string }> }> } }).report;
  };
  const pending = await report();
  assert.equal(pending.total.pendingMl, 4_500);
  assert.equal(pending.total.volumeMl, 0);

  const closed = await call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    jobId, mileageKm: 120_000, items: [{ itemId: item!.id, actualVolumeMl: 4_300 }], standInReason: "записал менеджер", standInMechanicId: mechanicId,
  }));
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal((await db.prepare("SELECT COUNT(*) AS total FROM oil_sales WHERE job_id = ?").get<{ total: number }>(jobId))?.total, 0, "долга СТО нет — цену выбивают мимо CRM");
  const movement = await db.prepare("SELECT delta_ml AS deltaMl, note FROM stock_movements WHERE job_id = ?").get<{ deltaMl: number; note: string }>(jobId);
  assert.equal(Number(movement?.deltaMl), -4_300, "масло списано со склада по факту");
  assert.match(String(movement?.note), /без цены/);

  const done = await report();
  assert.equal(done.total.volumeMl, 4_300, "по факту заливки");
  assert.equal(done.total.breakInMl, 4_300, "обкаточное отдельно");
  assert.equal(done.total.pendingMl, 0);
  const workshop = done.byWorkshop.find((row) => Number(row.key) === workshopId);
  assert.equal(workshop?.volumeMl, 4_300);
  assert.match(String(workshop?.oils[0]?.label), /United Oil Обкатка/);
  assert.equal((await stoUsageRoute.GET(new Request("https://nnn.local/api/storage/sto-usage"))).status, 401);

  const unknown = await call(intakeRoute.POST, request("/api/manager/intake", {
    name: "Ерлан БезЦены", phone: "+7 701 900 00 21", vin: "921 STO 02", plate: "921 STO 02", make: "Toyota", model: "Camry", year: 2015, color: "серый",
    initialMileageKm: 121_000, estimatedDailyKm: 40, withoutDocument: true, stoNoCharge: { workshopId: 999_999 },
    serviceScope: "engine", amountKzt: 0, paymentMethod: "cash", items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }],
  }));
  assert.equal(unknown.status, 400, "чужое/удалённое СТО — понятный отказ");
});
