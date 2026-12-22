import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Вечерняя сводка владельцу и прогноз остатков.
 *
 * Поднимается SQLite со всей схемой: закрытая сегодня работа, платёж
 * наличными, частичный возврат, списание масла, запись на завтра. Проверяется
 * текст сводки (касса по способам минус возвраты, механик, запись) и маршрут:
 * планировщик с ключом, владелец — предпросмотр. Про заканчивающееся масло в
 * сводке ничего быть не должно — владелец попросил убрать это из WhatsApp
 * (30.09.2026); прогноз остатков остаётся для склада в CRM.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/daily-digest.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-digest-")), "digest.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-digest-0123456789abc";
process.env.MANAGER_ACCESS_PIN = "manager-test-pin-0123456";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";
process.env.CRON_SECRET = "cron-secret-for-digest-tests-0123456789abcdef";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
// Wappi не подключён: сводка собирается, отправка честно пропускается.
delete process.env.WAPPI_PROFILE_ID;
delete process.env.WAPPI_API_TOKEN;

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.resolve(`src/${target}`)).href;
      return target.endsWith(".json")
        ? { url, shortCircuit: true, importAttributes: { type: "json" } }
        : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { buildDailyDigest, formatDailyDigest, serviceDayBounds, sendDailyDigest } = await import("../../src/lib/daily-digest.server.ts");
const { forecastProductStock, describeForecast } = await import("../../src/lib/stock-forecast.server.ts");
const { ensurePaymentRefundsSchema } = await import("../../src/lib/payment-refunds.server.ts");
const { ensureBookingsSchema } = await import("../../src/lib/bookings.server.ts");
const digestRoute = await import("../../src/app/api/owner/daily-digest/route.ts");

const db = getDb();
const mechanic = await createMechanic({ name: "Данияр Тестов", phone: "+77010000001", login: "daniyar.d", password: "secret-123" }, { actorType: "owner", actorId: "owner" }, db);
const now = new Date();
const bounds = serviceDayBounds(now);
// Середина сегодняшнего дня по Алматы — чтобы ничего не легло на границу суток.
const todayNoon = new Date(new Date(bounds.from).getTime() + 12 * 60 * 60_000).toISOString();
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60_000).toISOString();

test("границы дня сервиса — по Алматы, сервисные сутки заканчиваются сводкой в 20:00", () => {
  const sample = serviceDayBounds(new Date("2026-09-15T01:30:00.000Z"));
  // 01:30 UTC — уже 06:30 по Алматы 15 сентября. Сутки сводки: с 20:00 Алматы
  // 14-го (15:00 UTC) до 20:00 Алматы 15-го — работы после вечерней сводки
  // попадают в завтрашнюю, а не пропадают (аудит #67).
  assert.equal(sample.day, "2026-09-15");
  assert.equal(sample.from, "2026-09-14T15:00:00.000Z");
  assert.equal(sample.to, "2026-09-15T15:00:00.000Z");
  // «На завтра» — календарные сутки Алматы.
  assert.equal(sample.tomorrowFrom, "2026-09-15T19:00:00.000Z");
});

test("сводка: касса по способам минус возвраты, механик, расход масла, запись на завтра — без «пора заказывать»", async () => {
  await ensurePaymentRefundsSchema(db);
  await ensureBookingsSchema(db);
  const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Kixx G1', '5W-30', 'API SP', 350000)").run()).lastInsertRowid);
  const containerId = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn) VALUES (?, 'KIXX-1', 20000, 5000, 'open', 200000)").run(productId)).lastInsertRowid);
  // Расход: 14 литров за 10 дней истории (первое движение — 10 дней назад) → 1,4 л/день → 5 литров хватит на 3 дня.
  // По прогнозу склада это «пора заказывать» — и именно поэтому масло здесь:
  // сводка владельцу в WhatsApp всё равно не должна об этом упоминать.
  for (const [ml, when] of [[4000, daysAgo(10)], [4000, daysAgo(6)], [4000, daysAgo(2)], [2000, todayNoon]] as Array<[number, string]>) {
    await db.prepare("INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, created_at) VALUES (?, 'service', ?, 0, ?)").run(containerId, -ml, when);
  }

  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Айдос Сериков', '+77020001122')").run()).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles (customer_id, vin, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
    VALUES (?, 'VINDIGEST0000001', '111 DGS 02', 'Toyota', 'Camry', 2019, 'белый', 60000, 'qr_digest_1', 'client_digest_1')`).run(customerId)).lastInsertRowid);
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status, created_at)
    VALUES (?, 1, 2500000, 'cash', 'cash', 'confirmed', ?)`).run(customerId, todayNoon)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, created_at, completed_at)
    VALUES ('NNN-DGS-0001', ?, ?, ?, 1, ?, 'engine', 'completed', ?, ?)`).run(customerId, vehicleId, mechanic.id, paymentId, todayNoon, todayNoon)).lastInsertRowid);
  await db.prepare("INSERT INTO service_job_earnings (job_id, employee_id, amount_tiyn, created_at) VALUES (?, ?, 300000, ?)").run(jobId, mechanic.id, todayNoon);
  await db.prepare(`INSERT INTO payment_refunds (payment_id, job_id, customer_id, amount_tiyn, method, reason, actor_type, actor_id, created_at)
    VALUES (?, ?, ?, 300000, 'cash', 'Вернули за фильтр', 'manager', 'manager', ?)`).run(paymentId, jobId, customerId, todayNoon);
  // Вчерашний платёж в сегодняшнюю кассу не попадает.
  await db.prepare(`INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status, created_at)
    VALUES (?, 1, 9900000, 'kaspi', 'kaspi', 'confirmed', ?)`).run(customerId, daysAgo(1.5));
  const tomorrowTen = new Date(new Date(bounds.tomorrowFrom).getTime() + 10 * 60 * 60_000).toISOString();
  await db.prepare("INSERT INTO bookings (customer_id, vehicle_id, scheduled_at, note, status) VALUES (?, ?, ?, '', 'confirmed')").run(customerId, vehicleId, tomorrowTen);

  const digest = await buildDailyDigest(db, now);
  assert.equal(digest.day, bounds.day);
  assert.equal(digest.completedJobs, 1);
  assert.deepEqual(digest.cashIn, [{ method: "cash", amountTiyn: 2_500_000, payments: 1 }], "вчерашний Kaspi в сегодняшнюю кассу не входит");
  assert.equal(digest.refundsTiyn, 300_000);
  assert.equal(digest.netCashTiyn, 2_200_000);
  assert.equal(digest.jobRevenueTiyn, 2_500_000);
  assert.equal(digest.averageTicketTiyn, 2_500_000);
  assert.equal(digest.usedMl, 2_000, "за сегодня списано только сегодняшнее движение");
  assert.deepEqual(digest.mechanics, [{ name: "Данияр Тестов", jobs: 1, accruedTiyn: 300_000 }]);
  // Склад по-прежнему видит, что масло пора заказывать (прогноз и деление на
  // длину истории — аудит #68), а сводка это поле больше не несёт.
  const kixx = (await forecastProductStock(db, now)).find((item) => item.productName === "Kixx G1");
  assert.equal(kixx?.reorder, true, "прогноз склада остался прежним");
  assert.equal(kixx?.daysLeft, 3);
  assert.equal("reorder" in digest, false, "в сводке нет списка «пора заказывать»");
  assert.equal(digest.tomorrowBookings.length, 1);
  assert.equal(digest.tomorrowBookings[0].plate, "111 DGS 02");

  const text = formatDailyDigest(digest);
  assert.match(text, /Машин закрыто: 1/);
  assert.match(text, /наличные: 25\s000 ₸ \(1\)/);
  assert.match(text, /возвраты: −3\s000 ₸ \(1\)/);
  assert.match(text, /Итого чистыми: 22\s000 ₸/);
  assert.match(text, /Данияр Тестов: 1 машина · начислено 3\s000 ₸/);
  // Ни раздела, ни строк про остатки: ни «пора заказывать», ни «хватит на»,
  // ни «закончилось», ни названия масла из прогноза.
  assert.doesNotMatch(text, /заказыват|заканчива|закончилось|хватит на|л\/день|Kixx/i, "про остатки масла сводка молчит");
  assert.doesNotMatch(text, /🛢/u);
  assert.match(text, /Записаны на завтра: 1/);
  assert.match(text, /10:00 Айдос Сериков — Toyota Camry 111 DGS 02/);
  assert.doesNotMatch(text, /Оценки клиентов/, "оценок не было — блока нет");
});

test("прогноз: без расхода за окно — «не тратили», пустая бочка — «закончилось»", async () => {
  const idle = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Редкое 0W-20', '0W-20', '', 400000)").run()).lastInsertRowid);
  await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status) VALUES (?, 'RARE-1', 20000, 20000, 'sealed')").run(idle);
  const empty = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Кончилось', '10W-40', '', 300000)").run()).lastInsertRowid);
  const emptyContainer = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status) VALUES (?, 'EMPTY-1', 20000, 0, 'open')").run(empty)).lastInsertRowid);
  await db.prepare("INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, created_at) VALUES (?, 'service', -4000, 0, ?)").run(emptyContainer, daysAgo(1));

  const forecast = await forecastProductStock(db, now);
  const rare = forecast.find((item) => item.productId === idle)!;
  assert.equal(rare.daysLeft, null);
  assert.equal(rare.reorder, false);
  assert.equal(describeForecast(rare), "расхода за 14 дн. не было");
  const gone = forecast.find((item) => item.productId === empty)!;
  assert.equal(gone.availableMl, 0);
  assert.equal(gone.reorder, true);
  assert.equal(describeForecast(gone), "закончилось");
});

test("маршрут: планировщик с ключом получает отчёт об отправке, владелец — предпросмотр, чужой — 401", async () => {
  const scheduler = await digestRoute.GET(new Request("https://nnn.test/api/owner/daily-digest", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
  assert.equal(scheduler.status, 200);
  const report = await scheduler.json() as Record<string, unknown>;
  // Пропуск «wappi не подключён» — не успех: планировщик отвечает ok:false и пишет в «Ошибки системы» (#61).
  assert.equal(report.ok, false);
  assert.equal(report.sent, false, "Wappi не подключён — отправки нет");
  assert.match(String(report.skipped), /wappi/i);

  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const preview = await digestRoute.GET(new Request("https://nnn.test/api/owner/daily-digest", { headers: { cookie: ownerCookie } }));
  assert.equal(preview.status, 200);
  const body = await preview.json() as { text: string; digest: { day: string } };
  assert.match(body.text, /NNN SERVICE · итоги за/);
  assert.equal(body.digest.day, bounds.day);
  // Предпросмотр в кабинете — тот же текст, что уйдёт в WhatsApp: масла,
  // которые по прогнозу пора заказывать, в базе есть, но в тексте их нет.
  assert.doesNotMatch(body.text, /заказыват|заканчива|закончилось|хватит на/i);
  assert.equal("reorder" in body.digest, false);

  const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
  assert.equal((await digestRoute.GET(new Request("https://nnn.test/api/owner/daily-digest", { headers: { cookie: managerCookie } }))).status, 401);
  assert.equal((await digestRoute.GET(new Request("https://nnn.test/api/owner/daily-digest", { headers: { authorization: "Bearer wrong-secret" } }))).status, 401);

  const forced = await sendDailyDigest(db, { force: true, now });
  assert.equal(forced.sent, false);
  assert.match(forced.text, /итоги за/);
});
