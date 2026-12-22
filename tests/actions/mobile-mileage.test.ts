import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Пробег из приложения клиента: темп по двум отметкам и целостность записи.
 *
 * Вчера 100 000 на приёмке, сегодня клиент вводит 149 000 (скачок до 50 000
 * пропускается) — 49 000 км/день. Раньше эта цифра уезжала в
 * vehicles.estimated_daily_km и service_reminders.estimated_daily_km; на бою
 * там CHECK (≤ 5000), UPDATE падал уже после INSERT в историю — клиент видел
 * «сервис недоступен», отметка в истории лежала, mileage_km не обновлялся.
 * Теперь неправдоподобный темп прогноз не трогает, а отметка, машина и
 * напоминания пишутся одной транзакцией.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/mobile-mileage.test.ts
 */

delete process.env.SUPABASE_DB_URL;
delete process.env.VERCEL;
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-mobile-mileage-")), "mileage.db");
delete process.env.MOBILE_TOKEN_SECRET;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-mobile-mileage-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.resolve(`src/${target}`)).href;
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createClientToken, ensureMobileSchema } = await import("../../src/lib/mobile-auth.server.ts");
const mileageRoute = await import("../../src/app/api/mobile/vehicles/[id]/mileage/route.ts");

const db = getDb();
await ensureMobileSchema(db);
type Json = Record<string, unknown>;

/** Дата в форме SQLite CURRENT_TIMESTAMP — чтобы сортировка по created_at не путала форматы. */
function stamp(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
}

let nextPhone = 7015550000;
/** Клиент с подтверждённым кабинетом, машина и отметка сотрудника на приёмке «вчера». */
async function cabinetWithVehicle(mileageKm: number) {
  const phone = `+7${++nextPhone}`;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Айдос Сериков', ?)").run(phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, identifier_key, plate, make, model, mileage_km, estimated_daily_km, mileage_estimated_at, client_access_id, qr_public_id)
    VALUES (?, ?, ?, '777 ABC 02', 'Toyota', 'Camry', ?, 50, ?, ?, ?)`)
    .run(customerId, `VIN${phone}`, `VIN${phone}`, mileageKm, stamp(1), `client_${phone}_0000000000`, `car_${phone}_0000000000`)).lastInsertRowid);
  await db.prepare(`INSERT INTO mileage_readings (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note, created_at)
    VALUES (?, ?, 'mechanic_verified', 'verified', 'employee', 1, 'Приёмка', ?)`).run(vehicleId, mileageKm, stamp(1));
  const accountId = Number((await db.prepare(`INSERT INTO client_accounts (iin, password_hash, name, phone, customer_id, customer_link_status, token_version)
    VALUES (?, 'x', 'Айдос Сериков', ?, ?, 'confirmed', 1)`).run(String(nextPhone).padStart(12, "0"), phone, customerId)).lastInsertRowid);
  const reminderId = Number((await db.prepare(`INSERT INTO service_reminders
    (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, status, message)
    VALUES (NULL, ?, ?, 'engine', ?, 50, ?, 'scheduled', 'Пора менять масло')`)
    .run(customerId, vehicleId, mileageKm + 5_000, new Date(Date.now() + 100 * 86_400_000).toISOString())).lastInsertRowid);
  return { customerId, vehicleId, accountId, reminderId, token: createClientToken(accountId, 1) };
}

async function report(vehicleId: number, token: string, mileageKm: number) {
  const response = await mileageRoute.POST(
    new Request(`https://nnn.local/api/mobile/vehicles/${vehicleId}/mileage`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ mileageKm }),
    }),
    { params: Promise.resolve({ id: String(vehicleId) }) },
  );
  return { status: response.status, body: await response.json().catch(() => ({})) as Json };
}

async function vehicleState(vehicleId: number) {
  const row = await db.prepare("SELECT mileage_km AS mileageKm, estimated_daily_km AS dailyKm FROM vehicles WHERE id = ?").get<{ mileageKm: number; dailyKm: number }>(vehicleId);
  return { mileageKm: Number(row?.mileageKm), dailyKm: Number(row?.dailyKm) };
}

test("49 000 км/день — опечатка, а не темп: пробег принят, estimated_daily_km не тронут", async () => {
  const { vehicleId, token, reminderId } = await cabinetWithVehicle(100_000);
  const saved = await report(vehicleId, token, 149_000);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(Number(saved.body.mileageKm), 149_000);
  assert.equal(saved.body.estimatedDailyKm, undefined, "неправдоподобный темп клиенту не показываем");

  assert.deepEqual(await vehicleState(vehicleId), { mileageKm: 149_000, dailyKm: 50 }, "пробег обновлён, темп остался менеджерский");
  const reminder = await db.prepare("SELECT estimated_daily_km AS dailyKm FROM service_reminders WHERE id = ?").get<{ dailyKm: number }>(reminderId);
  assert.equal(Number(reminder?.dailyKm), 50, "напоминание не пересчитано по опечатке");
  const readings = await db.prepare("SELECT COUNT(*) AS total FROM mileage_readings WHERE vehicle_id = ?").get<{ total: number }>(vehicleId);
  assert.equal(Number(readings?.total), 2, "сама отметка в истории есть");
});

test("правдоподобный темп ложится в машину и напоминание", async () => {
  const { vehicleId, token, reminderId } = await cabinetWithVehicle(100_000);
  // Отметка сотрудника — десять дней назад, клиент проехал 1 000 км: 100 км/день.
  await db.prepare("UPDATE mileage_readings SET created_at = ? WHERE vehicle_id = ?").run(stamp(10), vehicleId);
  const saved = await report(vehicleId, token, 101_000);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(Number(saved.body.estimatedDailyKm), 100);
  assert.deepEqual(await vehicleState(vehicleId), { mileageKm: 101_000, dailyKm: 100 });
  const reminder = await db.prepare("SELECT estimated_daily_km AS dailyKm, scheduled_at AS scheduledAt FROM service_reminders WHERE id = ?")
    .get<{ dailyKm: number; scheduledAt: string }>(reminderId);
  assert.equal(Number(reminder?.dailyKm), 100);
  // До цели 4 000 км при 100 км/день — 40 дней, раньше плановых ста.
  const inDays = (new Date(reminder!.scheduledAt).getTime() - Date.now()) / 86_400_000;
  assert.ok(inDays > 39 && inDays <= 40.5, `напоминание должно сдвинуться на ~40 дней, а стоит через ${inDays.toFixed(1)}`);
});

test("упал UPDATE машины — отметка в историю не попадает: одна транзакция", async () => {
  const { vehicleId, token } = await cabinetWithVehicle(200_000);
  // Имитируем отказ базы на шаге после INSERT (на бою это CHECK-ограничение).
  await db.prepare(`CREATE TRIGGER test_mileage_abort BEFORE UPDATE ON vehicles
    WHEN NEW.mileage_km = 230000 BEGIN SELECT RAISE(ABORT, 'test: update refused'); END`).run();
  try {
    const failed = await report(vehicleId, token, 230_000);
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    const orphan = await db.prepare("SELECT COUNT(*) AS total FROM mileage_readings WHERE vehicle_id = ? AND mileage_km = 230000").get<{ total: number }>(vehicleId);
    assert.equal(Number(orphan?.total), 0, "половинчатого состояния быть не должно: отметки без обновления машины нет");
    assert.deepEqual(await vehicleState(vehicleId), { mileageKm: 200_000, dailyKm: 50 });
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS test_mileage_abort").run();
  }
  // После снятия отказа та же отметка проходит целиком.
  const saved = await report(vehicleId, token, 230_000);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await vehicleState(vehicleId)).mileageKm, 230_000);
});
