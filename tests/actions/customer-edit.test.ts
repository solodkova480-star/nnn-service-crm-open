import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Правка клиента и его машин из раздела «Клиенты» (30.09.2026).
 *
 * Владелец: «сделай, чтобы клиента можно было редактировать». Проверяется:
 * ФИО/телефон/СТО с журналом «было → стало»; чужой номер — 409 с
 * предложением объединить; объединённая и служебная карточки не правятся;
 * машина без VIN при смене госномера получает новый ключ, как при
 * регистрации; VIN или госномер другой машины — 409 со ссылкой на перенос;
 * VIN проверяется мягко (предупреждение, а не отказ); старый контракт
 * customer-contact, которым пользуется приёмка, не сломан.
 *
 * После ревью: механику вход закрыт; госномер — конфликт, только когда он
 * чей-то ключ (машина без VIN), а переставленный именной номер между машинами
 * с VIN сохраняется с предупреждением; перенос предлагается только по VIN;
 * гонка за номер/VIN — понятный 409, а не 500; смена телефона переводит
 * неотправленное в очереди WhatsApp на новый номер и не трогает чужой
 * неподтверждённый аккаунт; отметка СТО — отдельное действие журнала с
 * предупреждением; пределы полей — как у приёмки.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/customer-edit.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-customer-edit-")), "customer-edit.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-customer-edit-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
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
const { ensureMobileSchema } = await import("../../src/lib/mobile-auth.server.ts");
const { ensureWhatsappOutboxSchema } = await import("../../src/lib/whatsapp-outbox.server.ts");
const customerEditServer = await import("../../src/lib/customer-edit.server.ts");
type CrmDatabase = import("../../src/lib/database.ts").CrmDatabase;
const { normalizeVehicleIdentifier } = await import("../../src/lib/vehicle-identifier.ts");
const { vinFormatWarnings, CUSTOMER_EDIT_API, VEHICLE_EDIT_API } = await import("../../src/lib/customer-edit.ts");
const { DAY_ACTIONS } = await import("../../src/lib/day-report-build.ts");
const customerEditRoute = await import("../../src/app/api/manager/customer-edit/route.ts");
const vehicleEditRoute = await import("../../src/app/api/manager/vehicle-edit/route.ts");
const customerContactRoute = await import("../../src/app/api/manager/customer-contact/route.ts");

const db = getDb();
await ensureMobileSchema(db);
await ensureWhatsappOutboxSchema(db);
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
const mechanicCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("mechanic", 1))}`;
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

function request(url: string, body?: unknown, cookie: string | null = managerCookie): Request {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(handler: (request: Request) => Promise<Response>, req: Request) {
  const response = await handler(req);
  return { status: response.status, body: await response.json().catch(() => ({})) as JsonBody };
}
const editCustomer = (body: unknown, cookie?: string) => call(customerEditRoute.POST, request(CUSTOMER_EDIT_API, body, cookie));
const editVehicle = (body: unknown, cookie?: string) => call(vehicleEditRoute.POST, request(VEHICLE_EDIT_API, body, cookie));

async function insertCustomer(phone: string, name: string): Promise<number> {
  return Number((await db.prepare("INSERT INTO customers (phone, name) VALUES (?, ?)").run(phone, name)).lastInsertRowid);
}
async function insertVehicle(customerId: number, vin: string, plate: string, make: string, model: string): Promise<number> {
  return Number((await db.prepare(`INSERT INTO vehicles
      (customer_id, vin, identifier_key, plate, make, model, year, color, mileage_km, estimated_daily_km, qr_public_id, client_access_id)
    VALUES (?, ?, ?, ?, ?, ?, 2012, 'чёрный', 150000, 40, ?, ?)`)
    .run(customerId, vin, normalizeVehicleIdentifier(vin), plate, make, model, `car_${randomUUID()}`, `client_${randomUUID()}`)).lastInsertRowid);
}
async function vehicleRow(id: number) {
  return db.prepare(`SELECT vin, identifier_key AS identifierKey, plate, make, model, year, color,
      engine_displacement_cc AS cc, engine_power_kw AS kw, engine_code AS engineCode, estimated_daily_km AS dailyKm
    FROM vehicles WHERE id = ?`)
    .get<{ vin: string; identifierKey: string; plate: string; make: string; model: string; year: number | null; color: string; cc: number | null; kw: number | null; engineCode: string; dailyKm: number }>(id);
}
async function lastAudit(action: string, entityId: number) {
  const row = await db.prepare("SELECT actor_type AS actorType, details FROM audit_events WHERE action = ? AND entity_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ actorType: string; details: string }>(action, String(entityId));
  return row ? { actorType: row.actorType, details: JSON.parse(row.details) as JsonBody } : null;
}
async function auditCount(action: string, entityId: number) {
  const row = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = ? AND entity_id = ?").get<{ total: number }>(action, String(entityId));
  return Number(row?.total ?? 0);
}

// СТО-партнёры: действующее и отключённое.
const workshopId = Number((await db.prepare("INSERT INTO wholesale_buyers (name, phone, active) VALUES ('СТО Мотор-Сервис', '+77071112233', 1)").run()).lastInsertRowid);
const closedWorkshopId = Number((await db.prepare("INSERT INTO wholesale_buyers (name, phone, active) VALUES ('СТО Закрытое', '+77074445566', 0)").run()).lastInsertRowid);

// Клиент с двумя машинами: одна без техпаспорта (ключ — госномер), другая по VIN.
const customerId = await insertCustomer("+77019000001", "Ерлан Тестов");
const plateCarId = await insertVehicle(customerId, "921 WSC 02", "921 WSC 02", "Toyota", "Camry");
const vinCarId = await insertVehicle(customerId, "XW8ZZZ61ZEG012345", "555 AAA 02", "Volkswagen", "Polo");
// Другой клиент со своей машиной — для конфликтов.
const otherCustomerId = await insertCustomer("+77019000002", "Асель Другая");
const otherCarVin = "KMHDN41BP5U123456";
const otherCarId = await insertVehicle(otherCustomerId, otherCarVin, "111 BBB 02", "Hyundai", "Elantra");
// Объединённый дубль и служебная карточка «Бывшие владельцы».
const mergedCustomerId = await insertCustomer("+77019000003", "Ерлан Дубль");
await db.prepare("UPDATE customers SET merged_into_id = ? WHERE id = ?").run(customerId, mergedCustomerId);
const archiveCustomerId = await insertCustomer("+70000000000", "Бывшие владельцы");
const archivedCarId = await insertVehicle(archiveCustomerId, "JTDBR32E720012345", "777 CCC 02", "Toyota", "Corolla");
// Аккаунт приложения и напоминание, в тексте которых — имя и госномер.
await db.prepare("INSERT INTO client_accounts (password_hash, name, phone, customer_id) VALUES ('x', 'Ерлан Тестов', '+77019000001', ?)").run(customerId);
// Неподтверждённый аккаунт на ту же карточку: завёл сам кто-то на старый
// номер — новый номер клиента ему не принадлежит.
const squatterId = Number((await db.prepare(`INSERT INTO client_accounts (iin, password_hash, name, phone, customer_id, customer_link_status)
  VALUES ('000000000077', 'x', 'Посторонний', '+77019000001', ?, 'unconfirmed')`).run(customerId)).lastInsertRowid);
// Очередь WhatsApp: подтверждение приёмки ждёт отправки на старый номер, а
// уже ушедшее сообщение трогать нечего.
const outboxRow = async (status: string) => Number((await db.prepare(`INSERT INTO whatsapp_outbox
    (kind, job_id, customer_id, phone, message, status, created_at, next_at, expires_at)
  VALUES ('intake', NULL, ?, '+77019000001', 'Ваш кабинет: ссылка', ?, ?, ?, ?)`)
  .run(customerId, status, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString())).lastInsertRowid);
const pendingOutboxId = await outboxRow("pending");
const failedOutboxId = await outboxRow("failed");
const sentOutboxId = await outboxRow("sent");
const inYear = new Date(Date.now() + 365 * 86_400_000).toISOString();
const plateReminderId = Number((await db.prepare(`INSERT INTO service_reminders
    (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, status, message)
  VALUES (NULL, ?, ?, 'engine', 155000, 40, ?, 'scheduled', ?)`)
  .run(customerId, plateCarId, inYear, "Здравствуйте, Ерлан Тестов! По расчёту NNN SERVICE автомобиль Toyota Camry (921 WSC 02) приблизился к пробегу 155 000 км. Пора запланировать замену моторного масла.")).lastInsertRowid);
const vinReminderId = Number((await db.prepare(`INSERT INTO service_reminders
    (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, status, message)
  VALUES (NULL, ?, ?, 'engine', 155000, 40, ?, 'scheduled', 'Здравствуйте, Ерлан Тестов! Пора на замену.')`)
  .run(customerId, vinCarId, inYear)).lastInsertRowid);

test("без входа сотрудника окно не открывается и ничего не сохраняет", async () => {
  const card = await call(customerEditRoute.GET, request(`${CUSTOMER_EDIT_API}?customerId=${customerId}`, undefined, null));
  assert.equal(card.status, 401);
  assert.equal(card.body.ok, false);
  const saved = await call(vehicleEditRoute.POST, request(VEHICLE_EDIT_API, { vehicleId: plateCarId, make: "Lexus" }, null));
  assert.equal(saved.status, 401);
  assert.equal((await vehicleRow(plateCarId))?.make, "Toyota");
});

test("механику правка карточек закрыта: карточка, клиент и машина — 401", async () => {
  const card = await call(customerEditRoute.GET, request(`${CUSTOMER_EDIT_API}?customerId=${customerId}`, undefined, mechanicCookie));
  assert.equal(card.status, 401);
  assert.equal(card.body.ok, false);
  const customer = await editCustomer({ customerId, name: "Механик Правил" }, mechanicCookie);
  assert.equal(customer.status, 401);
  const vehicle = await editVehicle({ vehicleId: plateCarId, make: "Lexus" }, mechanicCookie);
  assert.equal(vehicle.status, 401);
  assert.equal((await vehicleRow(plateCarId))?.make, "Toyota");
  const name = await db.prepare("SELECT name FROM customers WHERE id = ?").get<{ name: string }>(customerId);
  assert.equal(name?.name, "Ерлан Тестов");
});

test("окно открывается: карточка, машины (у машины без VIN поле VIN пустое), только действующие СТО", async () => {
  const card = await call(customerEditRoute.GET, request(`${CUSTOMER_EDIT_API}?customerId=${customerId}`));
  assert.equal(card.status, 200, JSON.stringify(card.body));
  assert.equal(card.body.ok, true);
  assert.equal(card.body.customer.name, "Ерлан Тестов");
  assert.equal(card.body.customer.workshopId, null);
  assert.equal(card.body.workshopEditable, true);
  const vehicles = card.body.vehicles as JsonBody[];
  assert.equal(vehicles.length, 2);
  assert.equal(vehicles.find((row) => row.id === plateCarId)?.vin, "", "без техпаспорта «VIN» — это госномер, в окне поле пустое");
  assert.equal(vehicles.find((row) => row.id === vinCarId)?.vin, "XW8ZZZ61ZEG012345");
  const workshops = card.body.workshops as JsonBody[];
  assert.ok(workshops.some((row) => row.id === workshopId));
  assert.ok(!workshops.some((row) => row.id === closedWorkshopId), "отключённое СТО в списке не предлагается");
});

test("ФИО, телефон и СТО: журнал «было → стало», телефон в приложении и имя в напоминании обновлены", async () => {
  const saved = await editCustomer({ customerId, name: "Ерлан Исправленный", phone: "8 701 900 00 11", workshopId });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.changed, true);
  assert.equal(saved.body.customer.phone, "+77019000011");
  assert.equal(saved.body.customer.workshopName, "СТО Мотор-Сервис");
  assert.ok((saved.body.warnings as string[]).some((text) => /цене этого СТО/.test(text)), "менеджер видит, что цена масла теперь по СТО");
  assert.ok((saved.body.warnings as string[]).some((text) => /WhatsApp.*\(2\).*новый номер/.test(text)), JSON.stringify(saved.body.warnings));

  const customer = await db.prepare("SELECT name, phone, workshop_id AS workshopId FROM customers WHERE id = ?").get<{ name: string; phone: string; workshopId: number }>(customerId);
  assert.deepEqual({ ...customer, workshopId: Number(customer?.workshopId) }, { name: "Ерлан Исправленный", phone: "+77019000011", workshopId });
  const account = await db.prepare("SELECT phone, name FROM client_accounts WHERE customer_id = ? AND customer_link_status = 'confirmed'").get<{ phone: string; name: string }>(customerId);
  assert.equal(account?.phone, "+77019000011", "восстановление пароля не должно уйти на старый номер");
  assert.equal(account?.name, "Ерлан Исправленный", "опечатка в имени не остаётся в профиле приложения");
  const squatter = await db.prepare("SELECT phone, name FROM client_accounts WHERE id = ?").get<{ phone: string; name: string }>(squatterId);
  assert.deepEqual({ ...squatter }, { phone: "+77019000001", name: "Посторонний" }, "неподтверждённому аккаунту новый номер клиента не достаётся");
  const reminder = await db.prepare("SELECT message FROM service_reminders WHERE id = ?").get<{ message: string }>(plateReminderId);
  assert.match(reminder?.message ?? "", /^Здравствуйте, Ерлан Исправленный!/);

  // Неотправленное подтверждение с приглашением уйдёт на исправленный номер, а не постороннему.
  const outboxPhone = async (id: number) => (await db.prepare("SELECT phone FROM whatsapp_outbox WHERE id = ?").get<{ phone: string }>(id))?.phone;
  assert.equal(await outboxPhone(pendingOutboxId), "+77019000011");
  assert.equal(await outboxPhone(failedOutboxId), "+77019000011", "кнопка wa.me в «Недоставленных» ведёт на новый номер");
  assert.equal(await outboxPhone(sentOutboxId), "+77019000001", "ушедшее сообщение — история, его не переписываем");

  const logged = await lastAudit("customer_updated", customerId);
  assert.equal(logged?.actorType, "manager");
  const changes = logged?.details.changes as JsonBody[];
  assert.deepEqual(changes.map((change) => [change.label, change.from, change.to]), [
    ["ФИО", "Ерлан Тестов", "Ерлан Исправленный"],
    ["Телефон", "+77019000001", "+77019000011"],
  ]);
  // Отметка СТО меняет цену масла — отдельное действие, заметное в «Дне по операциям».
  const workshopLogged = await lastAudit("customer_workshop_changed", customerId);
  assert.equal(workshopLogged?.actorType, "manager");
  assert.deepEqual((workshopLogged?.details.changes as JsonBody[]).map((change) => [change.label, change.from, change.to]), [
    ["Клиент от СТО", "наш клиент", "СТО Мотор-Сервис"],
  ]);
  assert.equal(DAY_ACTIONS.customer_workshop_changed?.tone, "warning");
});

test("сохранение без изменений — changed: false и без записи в журнал", async () => {
  const before = await auditCount("customer_updated", customerId);
  const beforeWorkshop = await auditCount("customer_workshop_changed", customerId);
  const saved = await editCustomer({ customerId, name: "Ерлан Исправленный", phone: "+7 701 900 00 11", workshopId });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.changed, false);
  assert.equal(await auditCount("customer_updated", customerId), before);
  assert.equal(await auditCount("customer_workshop_changed", customerId), beforeWorkshop);
});

test("номер другого клиента — 409 с предложением объединить, карточка не тронута", async () => {
  const saved = await editCustomer({ customerId, phone: "+7 701 900 00 02" });
  assert.equal(saved.status, 409, JSON.stringify(saved.body));
  assert.equal(saved.body.ok, false);
  assert.equal(saved.body.conflict.kind, "phone");
  assert.equal(saved.body.conflict.otherCustomerId, otherCustomerId);
  assert.match(saved.body.error, /Асель Другая/);
  assert.match(saved.body.error, /объедините/);
  const customer = await db.prepare("SELECT phone FROM customers WHERE id = ?").get<{ phone: string }>(customerId);
  assert.equal(customer?.phone, "+77019000011");
});

test("телефон самого СТО на карточке его клиента и отключённое СТО — отказ", async () => {
  const workshopPhone = await editCustomer({ customerId, phone: "+7 707 111 22 33" });
  assert.equal(workshopPhone.status, 409, JSON.stringify(workshopPhone.body));
  assert.match(workshopPhone.body.error, /телефон СТО/);
  const closed = await editCustomer({ customerId, workshopId: closedWorkshopId });
  assert.equal(closed.status, 409, JSON.stringify(closed.body));
  assert.match(closed.body.error, /отключено/);
});

test("снять отметку СТО — клиент снова наш, в журнале видно, откуда снята; открытый заказ — предупреждение", async () => {
  const paymentId = Number((await db.prepare("INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, 1, 1000000, 'cash', 'cash', 'confirmed')")
    .run(customerId)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status)
    VALUES ('NNN-EDIT-OPEN', ?, ?, 1, 1, ?, 'engine', 'ready')`).run(customerId, vinCarId, paymentId)).lastInsertRowid);
  const updatedBefore = await auditCount("customer_updated", customerId);
  const saved = await editCustomer({ customerId, workshopId: null }, ownerCookie);
  await db.prepare("UPDATE service_jobs SET status = 'completed' WHERE id = ?").run(jobId);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.customer.workshopId, null);
  assert.ok((saved.body.warnings as string[]).some((text) => /обычному прайсу/.test(text)));
  assert.ok((saved.body.warnings as string[]).some((text) => /NNN-EDIT-OPEN.*не пересчитается/.test(text)), JSON.stringify(saved.body.warnings));
  assert.equal(await auditCount("customer_updated", customerId), updatedBefore, "ФИО и телефон не менялись — «Изменил карточку» не пишется");
  const logged = await lastAudit("customer_workshop_changed", customerId);
  assert.equal(logged?.actorType, "owner");
  assert.equal(logged?.details.openJobCode, "NNN-EDIT-OPEN");
  assert.deepEqual((logged?.details.changes as JsonBody[]).map((change) => [change.from, change.to]), [["СТО Мотор-Сервис", "наш клиент"]]);
});

test("объединённая и служебная карточки не правятся — ни клиент, ни его машина", async () => {
  const merged = await editCustomer({ customerId: mergedCustomerId, name: "Кто-то Другой" });
  assert.equal(merged.status, 409, JSON.stringify(merged.body));
  assert.match(merged.body.error, /объединена/);
  const archive = await editCustomer({ customerId: archiveCustomerId, name: "Архив" });
  assert.equal(archive.status, 409);
  assert.match(archive.body.error, /Бывшие владельцы/);
  const archivedCar = await editVehicle({ vehicleId: archivedCarId, color: "синий" });
  assert.equal(archivedCar.status, 409);
  assert.match(archivedCar.body.error, /Бывшие владельцы/);
  const card = await call(customerEditRoute.GET, request(`${CUSTOMER_EDIT_API}?customerId=${mergedCustomerId}`));
  assert.equal(card.status, 409);
  assert.equal(card.body.ok, false);
});

test("старый контракт customer-contact (им пользуется приёмка) не сломан", async () => {
  const saved = await call(customerContactRoute.POST, request("/api/manager/customer-contact", { customerId: otherCustomerId, name: "Асель Новая" }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.changed, true);
  assert.equal(saved.body.name, "Асель Новая");
});

test("машина без VIN: новый госномер (кириллицей) — ключ идёт за номером, напоминание с новым номером", async () => {
  const saved = await editVehicle({ vehicleId: plateCarId, plate: "921 ВСА 02" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.vehicle.plate, "921 BCA 02", "кириллические двойники — в латиницу, как у приёмки");
  assert.equal(saved.body.vehicle.vin, "");
  const vehicle = await vehicleRow(plateCarId);
  assert.equal(vehicle?.identifierKey, "921BCA02", "ключ пересчитан так же, как при регистрации машины по госномеру");
  assert.equal(vehicle?.vin, "921 BCA 02");
  const reminder = await db.prepare("SELECT message FROM service_reminders WHERE id = ?").get<{ message: string }>(plateReminderId);
  assert.match(reminder?.message ?? "", /Toyota Camry \(921 BCA 02\)/);
  const logged = await lastAudit("vehicle_updated", plateCarId);
  assert.equal(logged?.details.identifierKeyFrom, "921WSC02");
  assert.equal(logged?.details.identifierKeyTo, "921BCA02");
  assert.deepEqual((logged?.details.changes as JsonBody[]).map((change) => [change.label, change.from, change.to]), [["Госномер", "921 WSC 02", "921 BCA 02"]]);
});

test("госномер на русской раскладке и объём литрами — понятный отказ 400, машина не тронута", async () => {
  const layout = await editVehicle({ vehicleId: plateCarId, plate: "921 ДЫ 02" });
  assert.equal(layout.status, 400, JSON.stringify(layout.body));
  assert.match(layout.body.error, /раскладку/);
  const liters = await editVehicle({ vehicleId: vinCarId, engineDisplacementCc: 1.6 });
  assert.equal(liters.status, 400, JSON.stringify(liters.body));
  assert.match(liters.body.error, /1600/);
  const noKey = await editVehicle({ vehicleId: plateCarId, plate: "" });
  assert.equal(noKey.status, 400, "у машины без VIN госномер — ключ, стереть его нельзя");
  assert.equal((await vehicleRow(plateCarId))?.plate, "921 BCA 02");
});

test("VIN другой машины — 409 со ссылкой на перенос, ничего не записано", async () => {
  const saved = await editVehicle({ vehicleId: plateCarId, vin: otherCarVin.toLowerCase(), color: "белый" });
  assert.equal(saved.status, 409, JSON.stringify(saved.body));
  assert.equal(saved.body.conflict.kind, "vin");
  assert.equal(saved.body.conflict.otherVehicleId, otherCarId);
  assert.equal(saved.body.conflict.otherCustomerId, otherCustomerId);
  assert.match(saved.body.error, /Передать машину/);
  const vehicle = await vehicleRow(plateCarId);
  assert.equal(vehicle?.identifierKey, "921BCA02");
  assert.equal(vehicle?.color, "чёрный", "отказ откатывает всю правку, а не только VIN");
});

test("госномер — конфликт, только когда он чей-то ключ; именной номер между машинами с VIN переставляется", async () => {
  // Отдельный клиент: машина с VIN и машина без техпаспорта (ключ — номер).
  const plateOwnerId = await insertCustomer("+77019000021", "Номер Переставил");
  const withVinId = await insertVehicle(plateOwnerId, "WVWZZZ6RZCY123456", "100 AAA 02", "Volkswagen", "Polo");
  const noVinId = await insertVehicle(plateOwnerId, "200 AAA 02", "200 AAA 02", "Lada", "Granta");
  // У другого клиента — ещё и машина без VIN; на «Бывших владельцах» — проданная без VIN.
  const otherNoVinId = await insertVehicle(otherCustomerId, "222 BBB 02", "222 BBB 02", "Daewoo", "Nexia");
  await insertVehicle(archiveCustomerId, "888 CCC 02", "888 CCC 02", "Toyota", "Mark II");

  // Обе с VIN, та у другого клиента: сохраняем, подсказка убрать номер там; переноса нет.
  const shared = await editVehicle({ vehicleId: withVinId, plate: "111 bbb 02" });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.equal(shared.body.vehicle.plate, "111 BBB 02");
  assert.ok((shared.body.warnings as string[]).some((text) => /записан и у машины Hyundai Elantra.*уберите его там/.test(text)), JSON.stringify(shared.body.warnings));

  // Номер со старой машины, проданной через приложение (на «Бывших владельцах», с VIN).
  const fromSold = await editVehicle({ vehicleId: withVinId, plate: "777 CCC 02" });
  assert.equal(fromSold.status, 200, JSON.stringify(fromSold.body));
  assert.ok((fromSold.body.warnings as string[]).some((text) => /проданной машины Toyota Corolla/.test(text)), JSON.stringify(fromSold.body.warnings));

  // Проданная записана без VIN: её править нельзя, машине с VIN номер не мешает — только предупреждение.
  const fromSoldNoVin = await editVehicle({ vehicleId: withVinId, plate: "888 ccc 02" });
  assert.equal(fromSoldNoVin.status, 200, JSON.stringify(fromSoldNoVin.body));
  assert.ok((fromSoldNoVin.body.warnings as string[]).some((text) => /приёмка без VIN по этому номеру найдёт её/.test(text)), JSON.stringify(fromSoldNoVin.body.warnings));
  assert.equal((await vehicleRow(withVinId))?.plate, "888 CCC 02");

  // Номер — ключ живой машины без VIN у другого клиента: приёмка находит по нему её. Отказ без переноса.
  const keyOfOther = await editVehicle({ vehicleId: withVinId, plate: "222 BBB 02" });
  assert.equal(keyOfOther.status, 409, JSON.stringify(keyOfOther.body));
  assert.equal(keyOfOther.body.conflict.kind, "plate");
  assert.equal(keyOfOther.body.conflict.otherCustomerId, otherCustomerId);
  assert.equal(keyOfOther.body.conflict.otherVehicleId, undefined, "по номеру перенос не предлагается");
  assert.match(keyOfOther.body.error, /ключ машины Daewoo Nexia/);
  assert.equal((await vehicleRow(withVinId))?.plate, "888 CCC 02");
  assert.equal((await vehicleRow(otherNoVinId))?.plate, "222 BBB 02");

  // Машина без VIN узнаётся по номеру: номер машины с VIN ей не дать — выход один, вписать ей VIN.
  const noVinTaken = await editVehicle({ vehicleId: noVinId, plate: "111 BBB 02" });
  assert.equal(noVinTaken.status, 409, JSON.stringify(noVinTaken.body));
  assert.equal(noVinTaken.body.conflict.kind, "plate");
  assert.equal(noVinTaken.body.conflict.otherVehicleId, undefined);
  assert.match(noVinTaken.body.error, /впишите ей VIN/);
  // Номер проданной машины без VIN — это уже совпадение ключей; карточку «Бывших владельцев» открывать незачем.
  const soldKey = await editVehicle({ vehicleId: noVinId, plate: "888 CCC 02" });
  assert.equal(soldKey.status, 409, JSON.stringify(soldKey.body));
  assert.equal(soldKey.body.conflict.otherCustomerId, undefined);
  assert.match(soldKey.body.error, /впишите этой машине VIN/);
  const noVinRow = await vehicleRow(noVinId);
  assert.deepEqual({ plate: noVinRow?.plate, key: noVinRow?.identifierKey }, { plate: "200 AAA 02", key: "200AAA02" });

  // Вписали VIN — и тот же номер проданной машины сохраняется, с предупреждением.
  const withNewVin = await editVehicle({ vehicleId: noVinId, vin: "XTA219010C0123456", plate: "777 CCC 02" });
  assert.equal(withNewVin.status, 200, JSON.stringify(withNewVin.body));
  assert.equal((await vehicleRow(noVinId))?.identifierKey, "XTA219010C0123456");
  assert.ok((withNewVin.body.warnings as string[]).some((text) => /проданной машины/.test(text)));

  // Номер со своей же старой машины — не «машина заведена дважды», а подсказка убрать его там.
  const ownOld = await editVehicle({ vehicleId: noVinId, plate: "888 CCC 02" });
  assert.equal(ownOld.status, 200, JSON.stringify(ownOld.body));
  assert.ok((ownOld.body.warnings as string[]).some((text) => /Volkswagen Polo \(VIN WVWZZZ6RZCY123456\) этого же клиента — если номер переставили с неё/.test(text)),
    JSON.stringify(ownOld.body.warnings));
});

test("стереть VIN у машины, чей номер записан у машины с VIN, — отказ: без VIN их не отличить", async () => {
  const ownerId = await insertCustomer("+77019000031", "Два Номера");
  const firstId = await insertVehicle(ownerId, "JN1TANT31U0012345", "333 DDD 02", "Nissan", "X-Trail");
  const secondId = await insertVehicle(ownerId, "JN1TANT31U0095796", "333 DDD 02", "Nissan", "X-Trail");
  const cleared = await editVehicle({ vehicleId: secondId, vin: "" });
  assert.equal(cleared.status, 409, JSON.stringify(cleared.body));
  assert.equal(cleared.body.conflict.kind, "plate");
  assert.equal(cleared.body.conflict.otherCustomerId, ownerId, "та машина — этого же клиента");
  assert.equal((await vehicleRow(secondId))?.identifierKey, "JN1TANT31U0095796");
  assert.equal((await vehicleRow(firstId))?.identifierKey, "JN1TANT31U0012345");
});

test("VIN вписан машине без VIN — ключ теперь VIN; буква O в VIN — предупреждение, а не отказ", async () => {
  const saved = await editVehicle({ vehicleId: plateCarId, vin: "JTNBE46KO73012345" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.vehicle.vin, "JTNBE46KO73012345");
  assert.ok((saved.body.warnings as string[]).some((text) => /I, O и Q/.test(text)), JSON.stringify(saved.body.warnings));
  const vehicle = await vehicleRow(plateCarId);
  assert.equal(vehicle?.identifierKey, "JTNBE46KO73012345");
  assert.equal(vehicle?.plate, "921 BCA 02", "госномер остался, ключом стал VIN");
  const logged = await lastAudit("vehicle_updated", plateCarId);
  assert.deepEqual((logged?.details.changes as JsonBody[]).map((change) => [change.label, change.from, change.to]), [["VIN", "", "JTNBE46KO73012345"]]);
  assert.deepEqual(vinFormatWarnings("1M8GDM9A9KP049568"), [], "VIN со сходящимся контрольным разрядом — без предупреждений");
  assert.deepEqual(vinFormatWarnings("GX110-6012345"), [], "японский номер кузова короче 17 знаков — это не ошибка");
  assert.ok(vinFormatWarnings("1M8GDM9AXKP04278").some((text) => /16 знаков/.test(text)), "пропущенный знак — предупреждение");
});

test("мотор, год, цвет, км в день: было → стало; пусто у числа — «не знаем»; ездит больше — напоминание раньше", async () => {
  const saved = await editVehicle({
    vehicleId: vinCarId, make: "Volkswagen", model: "Polo Sedan", year: 2014, color: "белый",
    engineDisplacementCc: 1598, enginePowerKw: 81, engineCode: "CFNA", estimatedDailyKm: 150,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const vehicle = await vehicleRow(vinCarId);
  assert.deepEqual({ model: vehicle?.model, year: vehicle?.year, color: vehicle?.color, cc: vehicle?.cc, kw: vehicle?.kw, engineCode: vehicle?.engineCode, dailyKm: vehicle?.dailyKm },
    { model: "Polo Sedan", year: 2014, color: "белый", cc: 1598, kw: 81, engineCode: "CFNA", dailyKm: 150 });
  const reminder = await db.prepare("SELECT scheduled_at AS scheduledAt, estimated_daily_km AS dailyKm FROM service_reminders WHERE id = ?")
    .get<{ scheduledAt: string; dailyKm: number }>(vinReminderId);
  assert.ok(Date.parse(reminder!.scheduledAt) < Date.parse(inYear), "150 км в день — до цели 5 000 км меньше года");
  assert.equal(Number(reminder?.dailyKm), 150);
  const labels = ((await lastAudit("vehicle_updated", vinCarId))?.details.changes as JsonBody[]).map((change) => change.label);
  assert.deepEqual(labels, ["Модель", "Год", "Цвет", "Объём, см³", "Мощность, кВт", "Код мотора", "Км в день"], "марка не менялась — в журнале её нет");

  const cleared = await editVehicle({ vehicleId: vinCarId, engineDisplacementCc: null, estimatedDailyKm: null });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.vehicle.engineDisplacementCc, null);
  assert.equal(cleared.body.vehicle.estimatedDailyKm, null);
  const after = await vehicleRow(vinCarId);
  assert.equal(after?.cc, null);
  assert.equal(Number(after?.dailyKm), 0, "«не знаем» хранится нулём, как у машины, заведённой без приёмки");
});

test("пределы полей — как у приёмки: иначе следующая приёмка по машине упала бы отказом", async () => {
  const longVin = await editVehicle({ vehicleId: vinCarId, vin: "XW8ZZZ61ZEG0123456789" });
  assert.equal(longVin.status, 400, JSON.stringify(longVin.body));
  assert.match(longVin.body.error, /не длиннее 20/);
  const shortMake = await editVehicle({ vehicleId: vinCarId, make: "V" });
  assert.equal(shortMake.status, 400, JSON.stringify(shortMake.body));
  assert.match(shortMake.body.error, /марка/);
  const longModel = await editVehicle({ vehicleId: vinCarId, model: `Polo ${"Comfortline ".repeat(7)}` });
  assert.equal(longModel.status, 400, JSON.stringify(longModel.body));
  assert.match(longModel.body.error, /не длиннее 80/);
  const vehicle = await vehicleRow(vinCarId);
  assert.deepEqual({ vin: vehicle?.vin, make: vehicle?.make, model: vehicle?.model }, { vin: "XW8ZZZ61ZEG012345", make: "Volkswagen", model: "Polo Sedan" });
});

test("правка поверх скана техпаспорта: отметка скана остаётся, в журнале — «вручную поверх скана»", async () => {
  const scannedId = await insertVehicle(otherCustomerId, "KNAFK411BA5123456", "444 EEE 02", "Kia", "Cerato");
  await db.prepare("UPDATE vehicles SET document_status = 'file' WHERE id = ?").run(scannedId);
  const saved = await editVehicle({ vehicleId: scannedId, engineCode: "G4FC" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const status = await db.prepare("SELECT document_status AS documentStatus FROM vehicles WHERE id = ?").get<{ documentStatus: string }>(scannedId);
  assert.equal(status?.documentStatus, "file", "скан в карточке никуда не делся — приёмка не должна просить его снова");
  const logged = await lastAudit("vehicle_updated", scannedId);
  assert.equal(logged?.details.overDocument, true);
  const spec = DAY_ACTIONS.vehicle_updated;
  const ctx = { d: logged?.details ?? {}, row: { entityId: String(scannedId) } } as unknown as Parameters<NonNullable<typeof spec.detail>>[0];
  assert.match(spec.detail?.(ctx) ?? "", /поверх скана техпаспорта/);
  // Цвет — не данные техпаспорта для подбора: без пометки.
  await editVehicle({ vehicleId: scannedId, color: "серый" });
  assert.equal((await lastAudit("vehicle_updated", scannedId))?.details.overDocument, undefined);
});

/**
 * Гонка: номер или VIN занимают между проверкой и UPDATE. Проверку «прячем»
 * обёрткой — как будто чужая запись закоммитилась сразу после неё, — и ждём
 * понятный 409 от уникального индекса, а не аварию 500.
 */
function racing(real: CrmDatabase, hide: RegExp): CrmDatabase {
  const wrap = (inner: CrmDatabase): CrmDatabase => ({
    dialect: inner.dialect,
    prepare(query: string) {
      const statement = inner.prepare(query);
      if (!hide.test(query)) return statement;
      return { get: async () => undefined, all: async () => [], run: (...params: unknown[]) => statement.run(...params) };
    },
    transaction<T>(callback: (tx: CrmDatabase) => Promise<T>): Promise<T> {
      return inner.transaction((tx) => callback(wrap(tx)));
    },
  });
  return wrap(real);
}

test("гонка за VIN и телефон — 409 «только что заняли», ничего не записано", async () => {
  const actor = { actorType: "manager", actorId: "manager" };
  const raceOwnerId = await insertCustomer("+77019000041", "Гонка Тестов");
  const raceCarId = await insertVehicle(raceOwnerId, "Z94CB41AAGR123456", "555 FFF 02", "Hyundai", "Solaris");
  const vinRace = await customerEditServer.editVehicle(racing(db, /v\.identifier_key = \?/), { vehicleId: raceCarId, vin: otherCarVin }, actor);
  assert.equal(vinRace.status, 409, JSON.stringify(vinRace.body));
  assert.match(String((vinRace.body as JsonBody).error), /только что записали/);
  assert.equal((await vehicleRow(raceCarId))?.identifierKey, "Z94CB41AAGR123456");

  const phoneRace = await customerEditServer.editCustomer(racing(db, /merged_into_id AS mergedIntoId FROM customers|FROM customers WHERE id <> \?/),
    { customerId: raceOwnerId, phone: "+77019000002" }, actor);
  assert.equal(phoneRace.status, 409, JSON.stringify(phoneRace.body));
  assert.match(String((phoneRace.body as JsonBody).error), /только что записали/);
  const phone = await db.prepare("SELECT phone FROM customers WHERE id = ?").get<{ phone: string }>(raceOwnerId);
  assert.equal(phone?.phone, "+77019000041");
});

test("правки видны в «Дне по операциям»: фраза и «было → стало»", async () => {
  for (const [action, entityId] of [["customer_updated", customerId], ["customer_workshop_changed", customerId], ["vehicle_updated", plateCarId]] as const) {
    const spec = DAY_ACTIONS[action];
    assert.ok(spec, `нет фразы для ${action}`);
    const logged = await lastAudit(action, entityId);
    const ctx = { d: logged?.details ?? {}, row: { entityId: String(entityId) } } as unknown as Parameters<NonNullable<typeof spec.detail>>[0];
    const title = typeof spec.title === "function" ? spec.title(ctx) : spec.title;
    const detail = spec.detail?.(ctx) ?? "";
    if (action === "customer_updated") {
      assert.match(title, /Изменил карточку клиента «Ерлан Исправленный»/);
      assert.match(detail, /ФИО: Ерлан Тестов → Ерлан Исправленный; Телефон: \+77019000001 → \+77019000011/);
    } else if (action === "customer_workshop_changed") {
      assert.match(title, /Изменил отметку «клиент от СТО» у «Ерлан Исправленный»/);
      assert.match(detail, /Клиент от СТО: СТО Мотор-Сервис → наш клиент · открыт заказ NNN-EDIT-OPEN/);
    } else {
      assert.match(title, /Изменил данные машины 921 BCA 02/);
      assert.match(detail, /VIN: — → JTNBE46KO73012345/);
    }
  }
});
