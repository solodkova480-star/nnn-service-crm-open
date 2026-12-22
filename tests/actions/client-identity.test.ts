import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Клиент и машина без сюрпризов (аудит #8, #9).
 *
 * (1) Машина, заведённая без техпаспорта (ключ = госномер), при появлении VIN
 *     дописывается, а не раздваивается. (2) После объединения дублей передача
 *     машины, запись со стойки и смена телефона находят живую карточку, а не
 *     объединённую.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/client-identity.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-identity-")), "identity.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-identity-0123456789abc";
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
const { findCustomers } = await import("../../src/lib/customer-search.server.ts");
const { findLiveCustomerByPhone } = await import("../../src/lib/customer-lookup.server.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const transferRoute = await import("../../src/app/api/manager/vehicle-transfer/route.ts");
const bookingsRoute = await import("../../src/app/api/manager/bookings/route.ts");
const contactRoute = await import("../../src/app/api/manager/customer-contact/route.ts");

const db = getDb();
await ensureCustomerMergeSchema(db);
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

function request(url: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Request {
  return new Request(`https://nnn.local${url}`, {
    method, headers: { cookie: managerCookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(handler: (request: Request) => Promise<Response>, req: Request) {
  const response = await handler(req);
  return { status: response.status, body: await response.json().catch(() => ({})) as JsonBody };
}

const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Kroon-Oil Identity', '5W-30', 'API SP', 350000)").run()).lastInsertRowid);
await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at) VALUES (?, 'BARREL-ID-1', 200000, 200000, 'open', 250000, CURRENT_TIMESTAMP)").run(productId);

const intakeBody = (extra: Record<string, unknown>) => ({
  name: "Айдос Без Паспорта", phone: "+7 701 800 00 01", make: "Kia", model: "Rio", year: 2019, color: "белый",
  initialMileageKm: 50_000, estimatedDailyKm: 40, withoutDocument: true, serviceScope: "engine", amountKzt: 20_000, paymentMethod: "cash",
  items: [{ system: "engine", productId, expectedVolumeMl: 4_000 }], ...extra,
});

test("#8 машина без VIN получает VIN в ту же карточку, а не вторую", async () => {
  // Первый визит без техпаспорта: экран подставляет госномер вместо VIN.
  const first = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ vin: "002BBB02", plate: "002 BBB 02" })));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const vehicleId = Number(first.body.vehicleId);
  const customerId = Number(first.body.customerId);
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(Number(first.body.jobId));

  // Второй визит с техпаспортом: менеджер выбрал эту машину в карточке и вписал настоящий VIN.
  const second = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    vin: "KNADN512AC6000002", plate: "002 BBB 02", vehicleId, initialMileageKm: 55_000,
  })));
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(Number(second.body.vehicleId), vehicleId, "та же карточка машины");
  const vehicles = await db.prepare("SELECT id, vin, identifier_key AS key, plate FROM vehicles WHERE customer_id = ? ORDER BY id").all<{ id: number; vin: string; key: string; plate: string }>(customerId);
  assert.equal(vehicles.length, 1, "второй карточки с тем же госномером нет");
  assert.equal(vehicles[0].vin, "KNADN512AC6000002");
  assert.equal(vehicles[0].key, "KNADN512AC6000002");
  const attached = await db.prepare("SELECT details FROM audit_events WHERE action = 'vehicle_vin_attached' AND entity_id = ?").get<{ details: string }>(String(vehicleId));
  assert.ok(attached, "в журнале видно, что VIN дописан");

  // Третий визит уже по VIN находит ту же машину без vehicleId.
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE vehicle_id = ?").run(vehicleId);
  const third = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ vin: "KNADN512AC6000002", plate: "002 BBB 02", initialMileageKm: 60_000 })));
  assert.equal(third.status, 201, JSON.stringify(third.body));
  assert.equal(Number(third.body.vehicleId), vehicleId);
});

test("#8 выбранная машина уже с VIN, а вписан другой — отказ словами, не вторая карточка", async () => {
  const seed = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Сакен Двухвиновый", phone: "+7 701 800 00 02", vin: "XWEHC812AL0000777", plate: "777 XXX 02" })));
  assert.equal(seed.status, 201, JSON.stringify(seed.body));
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(Number(seed.body.jobId));
  const wrong = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Сакен Двухвиновый", phone: "+7 701 800 00 02", vin: "XWEHC812AL0008652", plate: "777 XXX 02", vehicleId: Number(seed.body.vehicleId), initialMileageKm: 51_000,
  })));
  assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
  assert.match(String(wrong.body.error), /уже записан VIN XWEHC812AL0000777/);
  const count = await db.prepare("SELECT COUNT(*) AS total FROM vehicles WHERE customer_id = ?").get<{ total: number }>(Number(seed.body.customerId));
  assert.equal(Number(count?.total), 1);
});

test("#9 после объединения дублей передача машины, запись и смена телефона идут на живую карточку", async () => {
  // Клиент с двумя карточками: старый номер (A) и новый (B); владелец объединил A → B.
  const oldPhone = "+7 701 900 00 01";
  const newPhone = "+7 701 900 00 02";
  const a = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Бауыржан Старый', ?)").run(oldPhone)).lastInsertRowid);
  const b = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Бауыржан Новый', ?)").run(newPhone)).lastInsertRowid);
  await db.prepare("UPDATE customers SET merged_into_id = ? WHERE id = ?").run(b, a);
  assert.equal((await findLiveCustomerByPhone(db, oldPhone))?.id, b, "по старому номеру находится живая карточка B");

  // Другой клиент продаёт Бауыржану машину; менеджер вводит старый номер.
  const seller = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Продавец Машины", phone: "+7 701 900 00 09", vin: "JTDBR32E720000103", plate: "103 AAA 02" })));
  assert.equal(seller.status, 201, JSON.stringify(seller.body));
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(Number(seller.body.jobId));
  const transferred = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", { vehicleId: Number(seller.body.vehicleId), phone: oldPhone, name: "Бауыржан" }));
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
  const owner = await db.prepare("SELECT customer_id AS customerId FROM vehicles WHERE id = ?").get<{ customerId: number }>(Number(seller.body.vehicleId));
  assert.equal(Number(owner?.customerId), b, "машина у живой карточки, не у объединённой");
  const hits = await findCustomers(db, "103 AAA 02");
  assert.equal(hits.length, 1, "машина находится в поиске по госномеру");
  assert.equal(hits[0].id, b);

  // Запись со стойки по старому номеру — тоже на B.
  const tomorrowNoon = new Date(Date.now() + 86_400_000); tomorrowNoon.setUTCHours(7, 0, 0, 0);
  const booked = await call(bookingsRoute.POST, request("/api/manager/bookings", { phone: oldPhone, scheduledAt: tomorrowNoon.toISOString(), note: "" }));
  assert.equal(booked.status, 201, JSON.stringify(booked.body));
  const booking = await db.prepare("SELECT customer_id AS customerId FROM bookings ORDER BY id DESC LIMIT 1").get<{ customerId: number }>();
  assert.equal(Number(booking?.customerId), b);

  // Живой карточке можно вернуть её старый номер: объединённый дубль — не «занято».
  const renamed = await call(contactRoute.POST, request("/api/manager/customer-contact", { customerId: b, phone: oldPhone, name: "Бауыржан Новый" }));
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  // А номер другого живого клиента — занят.
  const taken = await call(contactRoute.POST, request("/api/manager/customer-contact", { customerId: b, phone: "+7 701 900 00 09" }));
  assert.equal(taken.status, 409, JSON.stringify(taken.body));
  assert.match(String(taken.body.error), /уже у клиента/);
});

test("#33 госномер кириллицей хранится латиницей и находится обоими написаниями; #46 машина без номера оформляется", async () => {
  const cyrillic = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Кирилл Кириллица", phone: "+7 701 800 00 33", vin: "XTA210990Y0000033", plate: "733 АВС 02" })));
  assert.equal(cyrillic.status, 201, JSON.stringify(cyrillic.body));
  const stored = await db.prepare("SELECT plate FROM vehicles WHERE id = ?").get<{ plate: string }>(Number(cyrillic.body.vehicleId));
  assert.equal(stored?.plate, "733 ABC 02", "кириллические двойники ушли в латиницу");
  assert.equal((await findCustomers(db, "733АВС02")).length, 1, "находится кириллицей");
  assert.equal((await findCustomers(db, "733 ABC 02")).length, 1, "и латиницей");

  // Старые записи с кириллицей тоже находятся обоими написаниями.
  const legacyCustomer = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Старый Номер', '+77018000034')").run()).lastInsertRowid);
  await db.prepare(`INSERT INTO vehicles (customer_id, vin, identifier_key, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
    VALUES (?, 'LEGACYCYR0000034', 'LEGACYCYR0000034', '555 КМН 02', 'Lada', 'Granta', 2015, 'белый', 90000, 'qr_cyr_34', 'client_cyr_34')`).run(legacyCustomer);
  assert.equal((await findCustomers(db, "555 KMH 02")).some((hit) => hit.id === legacyCustomer), true, "старая кириллица находится латиницей");
  assert.equal((await findCustomers(db, "555КМН02")).some((hit) => hit.id === legacyCustomer), true, "и кириллицей");

  // Без госномера — по VIN; вторая такая же машина без номера не упирается в дубль.
  const noPlate = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Транзит Новый", phone: "+7 701 800 00 46", vin: "JTDBR32E720000046", plate: "" })));
  assert.equal(noPlate.status, 201, JSON.stringify(noPlate.body));
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(Number(noPlate.body.jobId));
  const noPlate2 = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Транзит Второй", phone: "+7 701 800 00 47", vin: "Z94CB41BAER002024", plate: "" })));
  assert.equal(noPlate2.status, 201, JSON.stringify(noPlate2.body));
});

test("#48 передача машины на служебный номер «Бывшие владельцы» — отказ словами, карточка-дубль не заводится", async () => {
  const { ARCHIVE_PHONE } = await import("../../src/lib/vehicle-release.server.ts");
  const owner = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Владелец Передачи", phone: "+7 701 800 00 48", vin: "KMHDN45D22U000048", plate: "048 AAA 02" })));
  assert.equal(owner.status, 201, JSON.stringify(owner.body));
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(Number(owner.body.jobId));
  const before = Number((await db.prepare("SELECT COUNT(*) AS total FROM customers WHERE phone = ?").get<{ total: number }>(ARCHIVE_PHONE))?.total ?? 0);
  const transferred = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", { vehicleId: Number(owner.body.vehicleId), phone: ARCHIVE_PHONE, name: "Бывшие владельцы" }));
  assert.equal(transferred.status, 409, JSON.stringify(transferred.body));
  assert.match(String(transferred.body.error), /служебный номер/);
  const after = Number((await db.prepare("SELECT COUNT(*) AS total FROM customers WHERE phone = ?").get<{ total: number }>(ARCHIVE_PHONE))?.total ?? 0);
  assert.equal(after, before, "второй карточки «Бывшие владельцы» нет");
});

test("#31 приглашение после продажи машины не тянет её в гараж прежнего владельца; #32 слияние переносит приглашения и рассылки", async () => {
  const { createInvite, acceptInvite, readInvite } = await import("../../src/lib/client-invites.server.ts");
  const { ensureOutreachSchema } = await import("../../src/lib/customer-segments.server.ts");
  const first = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Продавец Приглашения", phone: "+7 701 800 00 31", vin: "WVWZZZ1KZAW000031", plate: "031 BBB 02" })));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  await db.prepare("UPDATE service_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(Number(first.body.jobId));
  const sellerId = Number(first.body.customerId);
  const vehicleId = Number(first.body.vehicleId);
  const invite = await createInvite({ customerId: sellerId, vehicleId }, db);
  // Машина продана до того, как продавец открыл ссылку.
  const sold = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", { vehicleId, phone: "+7 701 800 00 32", name: "Покупатель Приглашения" }));
  assert.equal(sold.status, 200, JSON.stringify(sold.body));
  const account = await acceptInvite({ secret: invite.secret, login: "seller.invite", password: "secret-31" }, db);
  const garage = await db.prepare("SELECT COUNT(*) AS total FROM client_account_vehicles WHERE account_id = ?").get<{ total: number }>(account.accountId);
  assert.equal(Number(garage?.total), 0, "чужая теперь машина в гараж не привязана");

  // #32: приглашение и рассылка переезжают при слиянии, ссылка садится на живую карточку.
  await ensureOutreachSchema(db);
  const dupA = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Дубль А', '+77018000091')").run()).lastInsertRowid);
  const dupB = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Дубль Б', '+77018000092')").run()).lastInsertRowid);
  const pending = await createInvite({ customerId: dupA }, db);
  await db.prepare("INSERT INTO customer_outreach (customer_id, vehicle_id, segment, channel, message, actor_type, actor_id, sent_at) VALUES (?, NULL, 'lost', 'whatsapp', 'текст', 'manager', 'm', ?)").run(dupA, new Date().toISOString());
  const duplicatesRoute = await import("../../src/app/api/owner/duplicates/route.ts");
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const merged = await duplicatesRoute.POST(new Request("https://nnn.local/api/owner/duplicates", { method: "POST", headers: { cookie: ownerCookie, "content-type": "application/json" }, body: JSON.stringify({ keepId: dupB, mergeId: dupA }) }));
  const mergedBody = await merged.json() as { moved?: Record<string, number>; error?: string };
  assert.equal(merged.status, 200, JSON.stringify(mergedBody));
  assert.equal(mergedBody.moved?.client_invites, 1, "приглашение переехало");
  assert.equal(mergedBody.moved?.customer_outreach, 1, "кулдаун рассылки переехал");
  const read = await readInvite(pending.secret, db);
  assert.equal(read?.customerId, dupB, "ссылка ведёт на живую карточку");
});

test("длинная серия из декодера и подпись источника не валят приёмку — обрезаются; ошибка полей — по-русски с именем поля", async () => {
  // Kia Seltos: декодер VIN отдаёт в «серии» все комплектации разом (300+ символов),
  // приёмка отвечала «Too big: expected string to have <=120 characters» — клиента было не завести.
  const longSeries = "Seltos LX 2.0 IVT FWD, Seltos S 2.0 IVT FWD, Seltos S 2.0 IVT AWD, Seltos EX 2.0 IVT AWD, Seltos S Turbo 1.6 T-GDI DCT AWD, Seltos SX Turbo 1.6 T-GDI DCT AWD, Seltos Nightfall Edition 1.6 T-GDI DCT AWD, Seltos X-Line 1.6 T-GDI DCT AWD";
  assert.ok(longSeries.length > 120);
  const seltos = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({
    name: "Бауыржан Селтос", phone: "+7 701 800 00 77", vin: "KNDEUCAA4M7004395", plate: "777 SEL 02", make: "Kia", model: "Seltos",
    series: longSeries, trim: longSeries, driveType: "AWD ".repeat(40).trim(),
    items: [{ system: "engine", productId, expectedVolumeMl: 4_000, selectionSource: `Olyslager (Motul Oil Advisor) · ${longSeries}` }],
  })));
  assert.equal(seltos.status, 201, JSON.stringify(seltos.body));
  const stored = await db.prepare("SELECT series, trim FROM vehicles WHERE vin = 'KNDEUCAA4M7004395'").get<{ series: string; trim: string }>();
  assert.ok(stored, "машина заведена");
  assert.ok(String(stored?.series ?? "").length <= 120, "серия обрезана до лимита, а не отвергнута");

  const shortName = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Б", phone: "+7 701 800 00 78", vin: "KNDEUCAA4M7006766", plate: "778 SEL 02" })));
  assert.equal(shortName.status, 400);
  assert.match(String(shortName.body.error), /Имя клиента: слишком коротко/);
  const longPhone = await call(intakeRoute.POST, request("/api/manager/intake", intakeBody({ name: "Бауыржан", phone: "+7 701 800 00 78 доб. 12345", vin: "KNDEUCAA4M7006766", plate: "778 SEL 02" })));
  assert.equal(longPhone.status, 400);
  assert.match(String(longPhone.body.error), /Телефон: слишком длинно/);
  assert.doesNotMatch(String(longPhone.body.error), /Too big/);
});
