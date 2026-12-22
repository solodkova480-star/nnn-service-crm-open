import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * «Убрать ограничения» — просьба владельца NNN Service (29.09.2026).
 *
 * Масло и литраж выбирает сервис: требования и допуски справочника — только
 * информация. Сервер больше не отказывает ни на приёмке, ни на закрытии
 * работы из-за:
 *  - литража вне старого коридора 0,1–20 л (теперь 1 мл … 200 л);
 *  - масла чужой вязкости / без подтверждённого допуска;
 *  - объёма, расходящегося со справочником даже в разы;
 *  - невыбранного варианта коробки при нескольких в справочнике;
 *  - остатка в таре меньше литража;
 *  - факта вне коридора механика (authorizeServiceVolume).
 * Всё это — предупреждения в ответе и в доказательстве выбора. Отказ
 * остаётся, когда тары этого масла нет вовсе: списывать не из чего.
 *
 * Запуск: node --test --experimental-strip-types tests/intake-unblocked.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-intake-unblocked-")), "intake-unblocked.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-intake-unblocked-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;
delete process.env.VERCEL;

type FakeLookup = Record<string, unknown>;
const lookups = new Map<string, FakeLookup>();
// Подбор по VIN подменяется: ответ берётся из таблицы теста по ключу машины.
(globalThis as unknown as { __nnnIntakeLookups: Map<string, FakeLookup> }).__nnnIntakeLookups = lookups;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
const vehicleLookupStub = `data:text/javascript,${encodeURIComponent(
  "export async function lookupVehicle(vin) { const key = String(vin).toUpperCase().replace(/[^A-Z0-9]/g, ''); return globalThis.__nnnIntakeLookups?.get(key) ?? null; }",
)}`;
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

const { getDb } = await import("../src/lib/db.ts");
const { createStaffSession, readStaffSession, authorizeServiceVolume, STAFF_COOKIE_NAME } = await import("../src/lib/staff-auth.ts");
const { ensureCustomerMergeSchema } = await import("../src/lib/customer-merge.server.ts");
const { FLUID_VOLUME_MAX_ML, FLUID_VOLUME_MIN_ML } = await import("../src/lib/extra-services.ts");
const intakeRoute = await import("../src/app/api/manager/intake/route.ts");
const legacyCompleteRoute = await import("../src/app/api/mechanic/complete/route.ts");
const { sha256 } = await import("../src/lib/receipt-verifier.ts");

const db = getDb();
await ensureCustomerMergeSchema(db);
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

async function intake(body: Record<string, unknown>) {
  const response = await intakeRoute.POST(new Request("https://nnn.local/api/manager/intake", {
    method: "POST",
    headers: { cookie: managerCookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json().catch(() => ({})) as JsonBody };
}

async function newProduct(name: string, viscosity: string, approvals: string): Promise<number> {
  return Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, 200000)")
    .run(name, viscosity, approvals)).lastInsertRowid);
}

let barrelSequence = 0;
async function newBarrel(productId: number, remainingMl: number): Promise<number> {
  barrelSequence += 1;
  return Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, opened_at)
    VALUES (?, ?, 200000, ?, 'open', 100000, 'drum', CURRENT_TIMESTAMP)`).run(productId, `UNB-${barrelSequence}`, remainingMl)).lastInsertRowid);
}

const engineOil = await newProduct("Тест Мотор 10W-40", "10W-40", "API SL");
await newBarrel(engineOil, 200_000);
const atf = await newProduct("Тест ATF WS", "ATF WS", "Toyota WS");
await newBarrel(atf, 200_000);

let clientSequence = 0;
/**
 * Тело приёмки. Ключ машины — госномер (клиент без техпаспорта), сумма с
 * запасом: денежные отказы здесь не проверяются и не должны мешать.
 */
function intakeBody(extra: Record<string, unknown> = {}) {
  clientSequence += 1;
  const plate = `${String(300 + clientSequence)} UNB 02`;
  return {
    name: `Клиент Без Ограничений ${clientSequence}`, phone: `+7 702 900 ${String(10 + clientSequence).padStart(2, "0")} ${String(10 + clientSequence).padStart(2, "0")}`,
    vin: plate, plate, make: "Toyota", model: "Camry", year: 2016, color: "белый",
    initialMileageKm: 150_000, estimatedDailyKm: 50, withoutDocument: true, confirmNewVehicle: true,
    serviceScope: "engine", paymentMethod: "cash", amountKzt: 5_000_000,
    items: [{ system: "engine", productId: engineOil, expectedVolumeMl: 4_400 }],
    ...extra,
  };
}

/** Ответ подбора по VIN — как его отдаёт каталог: спецификации жидкостей с ёмкостью. */
function fakeLookup(plate: string, oilSpecifications: Array<Record<string, unknown>>) {
  const empty = { oil: [], air: [], fuel: [], cabin: [], transmission: [] };
  lookups.set(plate.toUpperCase().replace(/[^A-Z0-9]/g, ""), {
    vehicle: { make: "Toyota", model: "Camry", fuelType: "Gasoline", engineDisplacementCc: 2494 },
    applications: [{ make: "Toyota", model: "Camry" }],
    oilSpecifications: oilSpecifications.map((spec) => ({ note: "", source: "Тестовый справочник", approvals: [], ...spec })),
    oilFilters: [],
    serviceFilters: empty,
    serviceFilterNotes: {},
  });
}

async function itemEvidence(jobId: number): Promise<Record<string, unknown>> {
  const row = await db.prepare("SELECT selection_evidence AS evidence FROM service_job_items WHERE job_id = ?").get<{ evidence: string }>(jobId);
  return JSON.parse(String(row?.evidence ?? "{}")) as Record<string, unknown>;
}

test("граница литража — от мусора, а не от справочника: 1 мл … 200 л", () => {
  assert.equal(FLUID_VOLUME_MIN_ML, 1);
  assert.equal(FLUID_VOLUME_MAX_ML, 200_000);
});

test("литраж 50 мл и 150 000 мл проходит приёмку; 0 и больше 200 л — понятный отказ по-русски", async () => {
  const drop = await intake(intakeBody({ items: [{ system: "engine", productId: engineOil, expectedVolumeMl: 50 }] }));
  assert.equal(drop.status, 201, JSON.stringify(drop.body));
  assert.equal(Number((drop.body.assignedItems as JsonBody[])[0].expectedVolumeMl), 50);

  const truck = await intake(intakeBody({ items: [{ system: "engine", productId: engineOil, expectedVolumeMl: 150_000 }] }));
  assert.equal(truck.status, 201, JSON.stringify(truck.body));
  const stored = await db.prepare("SELECT expected_volume_ml AS ml FROM service_job_items WHERE job_id = ?").get<{ ml: number }>(Number(truck.body.jobId));
  assert.equal(Number(stored?.ml), 150_000, "150 л грузовика записаны как есть");

  const zero = await intake(intakeBody({ items: [{ system: "engine", productId: engineOil, expectedVolumeMl: 0 }] }));
  assert.equal(zero.status, 400, JSON.stringify(zero.body));
  assert.match(String(zero.body.error), /больше нуля и не больше 200 л/);
  const tooMuch = await intake(intakeBody({ items: [{ system: "engine", productId: engineOil, expectedVolumeMl: 200_001 }] }));
  assert.equal(tooMuch.status, 400, JSON.stringify(tooMuch.body));
  assert.doesNotMatch(String(tooMuch.body.error), /Too big/);
});

test("масло чужой вязкости: заказ создаётся, в предупреждениях и в доказательстве выбора — расхождение со справочником", async () => {
  const body = intakeBody();
  fakeLookup(String(body.plate), [
    { system: "engine", component: "Двигатель", viscosity: "0W-20", approvals: ["API SP", "ILSAC GF-6A"], capacity: "4.4 l" },
  ]);
  const result = await intake(body);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const warnings = result.body.verificationWarnings as string[];
  assert.ok(warnings.some((warning) => /вязкость выбранного масла 10W-40 не совпадает с рекомендованной 0W-20/.test(warning)), JSON.stringify(warnings));
  assert.ok(warnings.some((warning) => /совместимость выбранного масла не подтверждена/.test(warning)), "допуск — информация, а не отказ");
  const evidence = await itemEvidence(Number(result.body.jobId));
  assert.equal(evidence.viscosity, "0W-20", "требование справочника сохранено как информация");
  assert.equal(evidence.productViscosity, "10W-40");
  assert.equal(evidence.viscosityDiffers, true);
});

test("строка справочника по сторонним каталогам (4A31) не делает масло и объём «подтверждёнными сервером»", async () => {
  const sj = await newProduct("Тест Мотор 10W-30 SJ", "10W-30", "API SJ");
  await newBarrel(sj, 200_000);
  const thirdParty = { system: "engine", component: "Моторное масло", viscosity: "10W-30", approvals: ["API SJ"], capacity: "3.5 л с фильтром", source: "По сторонним каталогам, подтвердить · maintbook.jp, motorist.expert", verification: "third_party" };

  const body = intakeBody({ items: [{ system: "engine", productId: sj, expectedVolumeMl: 3_500 }] });
  fakeLookup(String(body.plate), [thirdParty]);
  const result = await intake(body);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const warnings = result.body.verificationWarnings as string[];
  assert.ok(warnings.some((warning) => /масло и объём по сторонним каталогам — подтвердить по сервисной книжке, литраж по щупу/.test(warning)), JSON.stringify(warnings));
  const item = (result.body.assignedItems as JsonBody[])[0];
  assert.equal(item.selectionConfidence, "manual", "совпадение со сторонней строкой — не подтверждение");
  assert.equal(item.volumeVerified, false, "механик не должен прочитать «Объём подтверждён сервером»");
  assert.equal(item.manualVolumeOverride, true);
  const evidence = await itemEvidence(Number(result.body.jobId));
  assert.equal(evidence.volumeVerified, false);
  assert.equal(evidence.manualVolumeOverride, true);
  assert.equal(evidence.specificationVerification, "third_party");
  assert.equal(evidence.serverCapacityMl, 3_500, "справочный объём сохранён как информация");

  // Та же строка из руководства производителя — подтверждается, как раньше.
  const factoryBody = intakeBody({ items: [{ system: "engine", productId: sj, expectedVolumeMl: 3_500 }] });
  fakeLookup(String(factoryBody.plate), [{ ...thirdParty, source: "Руководство по эксплуатации", verification: undefined }]);
  const factory = await intake(factoryBody);
  assert.equal(factory.status, 201, JSON.stringify(factory.body));
  const factoryItem = (factory.body.assignedItems as JsonBody[])[0];
  assert.equal(factoryItem.volumeVerified, true);
  assert.equal(factoryItem.selectionConfidence, "confirmed");
});

test("объём в разы мимо справочника — не 409, а предупреждение и цифры для стойки", async () => {
  const body = intakeBody({ items: [{ system: "engine", productId: engineOil, expectedVolumeMl: 50 }] });
  fakeLookup(String(body.plate), [
    { system: "engine", component: "Двигатель", viscosity: "10W-40", capacity: "4.4 l" },
  ]);
  const result = await intake(body);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.ok((result.body.verificationWarnings as string[]).some((warning) => /справочник указывает 4,4 л — расхождение в разы/.test(warning)),
    JSON.stringify(result.body.verificationWarnings));
  const details = result.body.volumeConflictDetails as JsonBody[];
  assert.equal(details.length, 1);
  assert.equal(Number(details[0].referenceVolumeMl), 4_400, "справочный объём отдан отдельным полем");
  const evidence = await itemEvidence(Number(result.body.jobId));
  assert.equal(evidence.expectedVolumeMl, 50, "в работу ушёл литраж менеджера");
});

test("несколько вариантов коробки, вариант не выбран — заказ создаётся по выбору менеджера; выбранный вариант берётся", async () => {
  const variants = [
    { system: "transmission", component: "АКПП", variantCode: "U760E", viscosity: "ATF WS", capacity: "3.5 l" },
    { system: "transmission", component: "АКПП", variantCode: "U660E", viscosity: "ATF WS", capacity: "3.9 l" },
  ];
  const unchosen = intakeBody({ serviceScope: "transmission", items: [{ system: "transmission", productId: atf, expectedVolumeMl: 3_500 }] });
  fakeLookup(String(unchosen.plate), variants);
  const result = await intake(unchosen);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.ok((result.body.verificationWarnings as string[]).some((warning) => /2 варианта коробки \(U760E, U660E\), вариант не выбран/.test(warning)),
    JSON.stringify(result.body.verificationWarnings));
  assert.equal((result.body.assignedItems as JsonBody[])[0].selectionSource, "Ручной выбор менеджера");

  const chosen = intakeBody({ serviceScope: "transmission", items: [{ system: "transmission", productId: atf, expectedVolumeMl: 3_900, variantCode: "U660E" }] });
  fakeLookup(String(chosen.plate), variants);
  const picked = await intake(chosen);
  assert.equal(picked.status, 201, JSON.stringify(picked.body));
  const evidence = await itemEvidence(Number(picked.body.jobId));
  assert.equal(evidence.variantCode, "U660E");
  assert.equal(evidence.serverCapacityMl, 3_900, "ёмкость — от выбранного варианта");
});

test("в таре меньше литража — заказ создаётся с предупреждением; тары этого масла нет вовсе — понятный отказ", async () => {
  const scarce = await newProduct("Тест Редкое 5W-30", "5W-30", "API SP");
  const barrel = await newBarrel(scarce, 3_000);
  const short = await intake(intakeBody({ items: [{ system: "engine", productId: scarce, expectedVolumeMl: 4_000 }] }));
  assert.equal(short.status, 201, JSON.stringify(short.body));
  assert.equal(Number((short.body.assignedItems as JsonBody[])[0].containerId), barrel, "назначена тара, где масло есть физически");
  assert.ok((short.body.verificationWarnings as string[]).some((warning) => /в таре этого масла осталось 3 л, списано будет 4 л — проверьте остаток/.test(warning)),
    JSON.stringify(short.body.verificationWarnings));

  // Всё свободное уже обещано первому заказу — второй всё равно оформляется на ту же бочку.
  const reserved = await intake(intakeBody({ items: [{ system: "engine", productId: scarce, expectedVolumeMl: 1_000 }] }));
  assert.equal(reserved.status, 201, JSON.stringify(reserved.body));
  assert.equal(Number((reserved.body.assignedItems as JsonBody[])[0].containerId), barrel);

  const ghost = await newProduct("Тест Нет На Складе 0W-16", "0W-16", "API SP");
  const refused = await intake(intakeBody({ items: [{ system: "engine", productId: ghost, expectedVolumeMl: 4_000 }] }));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /«Тест Нет На Складе 0W-16» нет на складе/);
  assert.match(String(refused.body.error), /списывать не из чего/);
});

test("старый заказ (/api/mechanic/complete): вне коридора и больше остатка бочки — закрыт, бочка обнулена, а не в минусе", async () => {
  const mechanicId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Механик Старых Заказов', 'mechanic', 1)").run()).lastInsertRowid);
  const oil = await newProduct("Тест Старый Заказ 5W-40", "5W-40", "API SN");
  const barrel = await newBarrel(oil, 3_000);
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Старый Клиент', '+77029990001')").run()).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, identifier_key, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, qr_public_id)
    VALUES (?, 'LEGACYUNB00000001', 'LEGACYUNB00000001', '900 OLD 02', 'Toyota', 'Corolla', 2012, 'серый', 100000, 40, 'client_legacy_unb', 'car_legacy_unb')`)
    .run(customerId)).lastInsertRowid);
  const orderId = Number((await db.prepare(`INSERT INTO orders
    (code, customer_id, vehicle_id, mechanic_id, status, payment_status, service_name, amount_tiyn, expected_volume_ml, container_id, mileage_km)
    VALUES ('ORD-UNB-1', ?, ?, ?, 'authorized', 'reconciled', 'Замена масла', 1500000, 4000, ?, 100000)`)
    .run(customerId, vehicleId, mechanicId, barrel)).lastInsertRowid);
  const receiptId = Number((await db.prepare(`INSERT INTO receipts
    (order_id, transaction_id, file_sha256, original_name, mime_type, amount_tiyn, recipient, paid_at, status)
    VALUES (?, 'TX-UNB-1', ?, 'чек.pdf', 'application/pdf', 1500000, 'NNN', ?, 'verified')`)
    .run(orderId, "a".repeat(64), new Date().toISOString())).lastInsertRowid);
  const token = `legacy-token-${"z".repeat(24)}`;
  await db.prepare("INSERT INTO service_tokens (order_id, receipt_id, token_hash, expires_at, used_at) VALUES (?, ?, ?, ?, ?)")
    .run(orderId, receiptId, sha256(token), new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());

  const mechanicCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("mechanic", mechanicId))}`;
  const response = await legacyCompleteRoute.POST(new Request("https://nnn.local/api/mechanic/complete", {
    method: "POST",
    headers: { cookie: mechanicCookie, "content-type": "application/json" },
    // 5 л при нормативе 4 л (коридор 3 600–4 400) и 3 л в бочке.
    body: JSON.stringify({ token, orderId, actualVolumeMl: 5_000, mileageKm: 105_000 }),
  }));
  const body = await response.json() as JsonBody;
  assert.equal(response.status, 200, JSON.stringify(body));
  const warnings = body.warnings as string[];
  assert.ok(warnings.some((warning) => /вне коридора 3600–4400 мл/.test(warning)), JSON.stringify(warnings));
  assert.ok(warnings.some((warning) => /недостача 2000 мл/.test(warning)), JSON.stringify(warnings));
  const container = await db.prepare("SELECT remaining_ml AS ml, status FROM containers WHERE id = ?").get<{ ml: number; status: string }>(barrel);
  assert.equal(Number(container?.ml), 0, "в минус бочка не ушла");
  assert.equal(container?.status, "empty");
  const record = await db.prepare("SELECT volume_ml AS ml FROM service_records WHERE order_id = ?").get<{ ml: number }>(orderId);
  assert.equal(Number(record?.ml), 5_000, "в истории — фактически залитое");
});

test("authorizeServiceVolume вне коридора — ok:true и предупреждение, а не отказ", () => {
  const mechanic = readStaffSession(createStaffSession("mechanic", 7), ["mechanic"]);
  assert.ok(mechanic);
  const inside = authorizeServiceVolume({ session: mechanic, expectedVolumeMl: 4_000, actualVolumeMl: 4_200 });
  assert.equal(inside.ok, true);
  assert.equal(inside.override, false);
  assert.equal(inside.warning, undefined);
  const outside = authorizeServiceVolume({ session: mechanic, expectedVolumeMl: 4_000, actualVolumeMl: 9_000 });
  assert.equal(outside.ok, true);
  assert.equal(outside.override, true);
  assert.match(String(outside.warning), /Объём 9000 мл вне коридора 3600–4400 мл \(эталон 4000 мл\) — записан фактический, указал механик, причина не указана/);
});
