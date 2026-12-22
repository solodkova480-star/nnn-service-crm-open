import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Сегменты клиентов по сроку замены и рассылка «пора менять масло».
 *
 * Четыре машины: замена вчера (вовремя), срок через неделю (скоро), срок
 * прошёл 20 дней назад (опаздывает), 90 дней назад (потерян). Проверяется
 * раскладка, худший сегмент у клиента с двумя машинами, тексты, рассылка через
 * заглушку Wappi с антиспамом (30 дней, не больше 30 за раз) и отметка
 * «написал вручную».
 *
 * Запуск: node --test --experimental-strip-types tests/actions/customer-segments.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-segments-")), "segments.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-segments-0123456789abc";
process.env.MANAGER_ACCESS_PIN = "manager-test-pin-0123456";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";
process.env.WAPPI_PROFILE_ID = "test-profile";
process.env.WAPPI_API_TOKEN = "test-token";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server" || specifier === "./wappi.server.ts") return { url: wappiStub, shortCircuit: true };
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
const { buildSegments, sendOutreach, outreachMessage, classify, enqueueOutreach, processOutreachQueue, outreachQueueState } = await import("../../src/lib/customer-segments.server.ts");
const { sentMessages, resetSentMessages, setWappiState } = await import("../fixtures/wappi-stub.ts");
const segmentsRoute = await import("../../src/app/api/manager/customer-segments/route.ts");

const db = getDb();
const now = new Date("2026-09-15T08:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
const mechanicId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Данияр', 'mechanic', 1)").run()).lastInsertRowid);
const productId = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES ('Kixx', '5W-30', '', 350000)").run()).lastInsertRowid);
const containerId = Number((await db.prepare("INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status) VALUES (?, 'SEG-BARREL', 200000, 200000, 'open')").run(productId)).lastInsertRowid);
let sequence = 0;

/** Клиент с машиной, замена `visitDaysAgo` дней назад и напоминание на `dueInDays` от сегодня. */
async function customerWithVehicle(input: { name: string; visitDaysAgo: number; dueInDays: number | null; phone?: string; customerId?: number }) {
  sequence += 1;
  const customerId = input.customerId ?? Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run(input.name, input.phone ?? `+7702${String(4_000_000 + sequence).padStart(7, "0")}`)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km, qr_public_id, client_access_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, 40, ?, ?)`).run(customerId, `VINSEG${String(sequence).padStart(11, "0")}`, `${500 + sequence} SG 02`, `qr_seg_${sequence}`, `client_seg_${sequence}`)).lastInsertRowid);
  const paymentId = Number((await db.prepare("INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, 1, 2000000, 'cash', 'cash', 'confirmed')").run(customerId)).lastInsertRowid);
  const visitedAt = daysAgo(input.visitDaysAgo);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, created_at, completed_at)
    VALUES (?, ?, ?, ?, 1, ?, 'engine', 'completed', ?, ?)`).run(`NNN-SEG-${sequence}`, customerId, vehicleId, mechanicId, paymentId, visitedAt, visitedAt)).lastInsertRowid);
  const itemId = Number((await db.prepare("INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml, actual_volume_ml) VALUES (?, 'engine', ?, ?, 4000, 4000)").run(jobId, productId, containerId)).lastInsertRowid);
  const recordId = Number((await db.prepare(`INSERT INTO service_job_records (job_id, item_id, vehicle_id, mechanic_id, product_id, system, mileage_km, volume_ml, next_service_km, created_at)
    VALUES (?, ?, ?, ?, ?, 'engine', 60000, 4000, 70000, ?)`).run(jobId, itemId, vehicleId, mechanicId, productId, visitedAt)).lastInsertRowid);
  if (input.dueInDays !== null) {
    await db.prepare(`INSERT INTO service_reminders (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, status, message, created_at)
      VALUES (?, ?, ?, 'engine', 70000, 40, ?, 'scheduled', 'Пора', ?)`).run(recordId, customerId, vehicleId, new Date(now.getTime() + input.dueInDays * 86_400_000).toISOString(), visitedAt);
  }
  return { customerId, vehicleId };
}

const onTime = await customerWithVehicle({ name: "Вовремя Клиент", visitDaysAgo: 1, dueInDays: 180 });
const soon = await customerWithVehicle({ name: "Скоро Клиент", visitDaysAgo: 170, dueInDays: 7 });
const late = await customerWithVehicle({ name: "Опаздывает Клиент", visitDaysAgo: 200, dueInDays: -20 });
const lost = await customerWithVehicle({ name: "Потерян Клиент", visitDaysAgo: 300, dueInDays: -90 });
// Две машины у одного клиента: одна вовремя, другая опаздывает — клиент опаздывает.
const twoCars = await customerWithVehicle({ name: "Две Машины", visitDaysAgo: 2, dueInDays: 170 });
await customerWithVehicle({ name: "Две Машины", visitDaysAgo: 220, dueInDays: -10, customerId: twoCars.customerId });
// Без напоминания в базе — срок по умолчанию: полгода или 10 000 км при 40 км/день, что раньше.
const noReminder = await customerWithVehicle({ name: "Без Напоминания", visitDaysAgo: 300, dueInDays: null });
// Гонка в транзакции закрытия работы: напоминание создано на секунду РАНЬШЕ completed_at
// (так и происходит в complete-job) — связь по номеру работы, а не по датам, должна его видеть.
const raceCustomer = await customerWithVehicle({ name: "Гонка Транзакции", visitDaysAgo: 30, dueInDays: 7 });
await db.prepare(`UPDATE service_reminders SET created_at = ? WHERE vehicle_id = ?`).run(new Date(new Date(daysAgo(30)).getTime() - 1000).toISOString(), raceCustomer.vehicleId);
// Две машины: одна вовремя (меньший id), вторая «скоро» — клиент должен быть в «скоро», а не в «вовремя».
const twoSoon = await customerWithVehicle({ name: "Две Машины Скоро", visitDaysAgo: 3, dueInDays: 170 });
await customerWithVehicle({ name: "Две Машины Скоро", visitDaysAgo: 170, dueInDays: 5, customerId: twoSoon.customerId });
// Машина без единой замены — не сегментируется.
const neverCustomer = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Никогда Не Был', '+77029999999')").run()).lastInsertRowid);
await db.prepare(`INSERT INTO vehicles (customer_id, vin, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
  VALUES (?, 'VINNEVER00000001', '999 NV 02', 'Kia', 'Rio', 2020, 'серый', 30000, 'qr_never', 'client_never')`).run(neverCustomer);

test("границы сегментов", () => {
  assert.equal(classify(new Date(now.getTime() + 30 * 86_400_000), now), "active");
  assert.equal(classify(new Date(now.getTime() + 14 * 86_400_000), now), "due_soon");
  // Окно «скоро» — ровно 14 суток: 14 дней и 12 часов вперёд — ещё «вовремя» (#73).
  assert.equal(classify(new Date(now.getTime() + 14.5 * 86_400_000), now), "active");
  assert.equal(classify(new Date(now.getTime() + 13.5 * 86_400_000), now), "due_soon");
  assert.equal(classify(now, now), "overdue");
  assert.equal(classify(new Date(now.getTime() - 60 * 86_400_000), now), "overdue");
  assert.equal(classify(new Date(now.getTime() - 61 * 86_400_000), now), "lost");
});

test("раскладка: вовремя / скоро / опаздывает / потерян; худший сегмент у клиента с двумя машинами; без замен — не считается", async () => {
  const report = await buildSegments(db, now);
  const bySegment = (segment: string) => report.entries.filter((entry) => entry.segment === segment).map((entry) => entry.name).sort();
  assert.deepEqual(bySegment("due_soon"), ["Гонка Транзакции", "Две Машины Скоро", "Скоро Клиент"]);
  const race = report.entries.find((entry) => entry.customerId === raceCustomer.customerId)!;
  assert.equal(race.daysOverdue, -7, "срок взят из напоминания (через 7 дней), а не из запасной формулы");
  assert.deepEqual(bySegment("overdue"), ["Две Машины", "Опаздывает Клиент"]);
  // Без напоминания срок считается по умолчанию: раньше из «6 месяцев» и «10 000 км при 40 км/день»
  // — то есть полгода после замены 300 дней назад → просрочка ~118 дней → потерян.
  assert.deepEqual(bySegment("lost"), ["Без Напоминания", "Потерян Клиент"]);
  assert.equal(report.counts.active, 1, "вовремя — один (клиент с машиной «скоро» сюда не попадает)");
  assert.equal(report.entries.some((entry) => entry.name === "Никогда Не Был"), false);
  const twoCarsEntry = report.entries.find((entry) => entry.customerId === twoCars.customerId)!;
  assert.equal(twoCarsEntry.daysOverdue, 10, "показана та машина, что опаздывает");
  const lateEntry = report.entries.find((entry) => entry.customerId === late.customerId)!;
  assert.equal(lateEntry.daysOverdue, 20);
  assert.equal(lateEntry.lastOutreachAt, null);
  assert.ok(onTime.customerId && soon.customerId && lost.customerId && noReminder.customerId);
});

test("тексты сообщений — по сегменту, с именем, машиной и следующим шагом", () => {
  const base = { name: "Айдос Сериков", make: "Toyota", model: "Camry", plate: "111 AAA 02", hasCabinet: false } as const;
  assert.match(outreachMessage({ ...base, segment: "due_soon", daysOverdue: -7 }), /^Айдос, здравствуйте! Это NNN SERVICE\. .*ближайшие две недели.*Ответьте на это сообщение/);
  assert.match(outreachMessage({ ...base, segment: "overdue", daysOverdue: 21 }), /уже прошёл \(21 день\)/);
  assert.match(outreachMessage({ ...base, segment: "lost", daysOverdue: 90, hasCabinet: true }), /давно не виделись.*в приложении NNN SERVICE/);
});

test("рассылка сегменту через Wappi: уходит каждому раз в 30 дней, журнал заполняется, повтор пропускает", async () => {
  resetSentMessages();
  const first = await sendOutreach(db, { segment: "overdue", actor: { actorType: "manager", actorId: "manager" } }, now);
  assert.equal(first.sent, 2, JSON.stringify(first));
  assert.equal(first.skipped.length, 0);
  assert.equal(sentMessages.length, 2);
  assert.ok(sentMessages.every((message) => /Срок замены масла .* уже прошёл/.test(message.message)));

  const again = await sendOutreach(db, { segment: "overdue", actor: { actorType: "manager", actorId: "manager" } }, now);
  assert.equal(again.sent, 0, "второй раз тем же людям не пишем");
  assert.equal(again.skipped.length, 2);
  assert.match(again.skipped[0].reason, /30 дней/);

  const report = await buildSegments(db, now);
  const lateEntry = report.entries.find((entry) => entry.customerId === late.customerId)!;
  assert.equal(lateEntry.lastOutreachAt, now.toISOString());

  const later = new Date(now.getTime() + 31 * 86_400_000);
  const afterCooldown = await sendOutreach(db, { customerIds: [late.customerId], actor: { actorType: "manager", actorId: "manager" } }, later);
  assert.equal(afterCooldown.sent, 1, "через 31 день можно снова");
});

test("маршрут: отчёт с текстами, ручная отметка, рассылка выбранным; механику — 401", async () => {
  const cookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
  const report = await segmentsRoute.GET(new Request("https://nnn.test/api/manager/customer-segments", { headers: { cookie } }));
  assert.equal(report.status, 200);
  const body = await report.json() as { entries: Array<{ customerId: number; message: string }>; counts: Record<string, number>; whatsappConnected: boolean };
  assert.ok(body.entries.every((entry) => entry.message.includes("NNN SERVICE")));
  assert.equal(body.whatsappConnected, true);

  const manual = await segmentsRoute.POST(new Request("https://nnn.test/api/manager/customer-segments", {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ action: "manual", customerId: soon.customerId, vehicleId: soon.vehicleId, segment: "due_soon", message: "написал сам" }),
  }));
  assert.equal(manual.status, 200);
  const marked = await db.prepare("SELECT channel FROM customer_outreach WHERE customer_id = ? ORDER BY id DESC LIMIT 1").get<{ channel: string }>(soon.customerId);
  assert.equal(marked?.channel, "manual");

  resetSentMessages();
  // Клик ставит в очередь и отвечает сразу; отправляет планировщик (#37).
  const send = await segmentsRoute.POST(new Request("https://nnn.test/api/manager/customer-segments", {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ action: "send", customerIds: [soon.customerId, lost.customerId] }),
  }));
  const outcome = await send.json() as { queued: number; sent: number; skipped: unknown[]; error?: string };
  assert.equal(send.status, 200, JSON.stringify(outcome));
  assert.equal(outcome.queued, 1, "«скоро» только что отмечен вручную — пропущен, «потерян» в очереди");
  assert.equal(outcome.skipped.length, 1);
  assert.equal(sentMessages.length, 0, "из клика ничего не уходит");
  // Второй клик — дублей нет: «уже в очереди».
  const twice = await enqueueOutreach(db, { customerIds: [lost.customerId], actor: { actorType: "manager", actorId: "m" } }, now);
  assert.equal(twice.queued, 0);
  assert.match(twice.skipped[0].reason, /уже в очереди/);
  const processed = await processOutreachQueue(db, { now });
  assert.equal(processed.sent, 1, JSON.stringify(processed));
  assert.equal(sentMessages.length, 1);
  assert.equal(processed.left, 0);
  const state = await outreachQueueState(db, now);
  assert.equal(state.queued, 0);
  assert.equal(state.sentToday, 1);
  const lostEntry = (await buildSegments(db, now)).entries.find((entry) => entry.customerId === lost.customerId)!;
  assert.equal(lostEntry.lastOutreachAt, now.toISOString(), "кулдаун пошёл с отправки");

  const mechanicCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("mechanic", mechanicId))}`;
  assert.equal((await segmentsRoute.GET(new Request("https://nnn.test/api/manager/customer-segments", { headers: { cookie: mechanicCookie } }))).status, 401);
});

test("#35 автонапоминание учитывается в кулдауне рассылки; #36 после передачи машины визиты прежнего владельца не считаются", async () => {
  // Клиенту ушло автонапоминание сегодня — рассылка его пропустит.
  const reminded = await customerWithVehicle({ name: "Напомнили Сегодня", visitDaysAgo: 210, dueInDays: -30 });
  await db.prepare("UPDATE service_reminders SET status = 'sent', sent_at = ? WHERE vehicle_id = ?").run(now.toISOString(), reminded.vehicleId);
  const entry = (await buildSegments(db, now)).entries.find((item) => item.customerId === reminded.customerId)!;
  assert.equal(entry.lastOutreachAt, now.toISOString(), "дата автонапоминания видна как «писали»");
  const queued = await enqueueOutreach(db, { customerIds: [reminded.customerId], actor: { actorType: "manager", actorId: "m" } }, now);
  assert.equal(queued.queued, 0);
  assert.match(queued.skipped[0].reason, /30 дней/);

  // Машину передали новому владельцу: у него визитов нет — в сегменты не попадает, «давно не виделись» не получает.
  const seller = await customerWithVehicle({ name: "Продавец", visitDaysAgo: 300, dueInDays: -90 });
  const buyerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Покупатель', '+77025550001')").run()).lastInsertRowid);
  await db.prepare("UPDATE vehicles SET customer_id = ? WHERE id = ?").run(buyerId, seller.vehicleId);
  const report = await buildSegments(db, now);
  assert.equal(report.entries.some((item) => item.customerId === buyerId), false, "новый владелец не «потерян» по чужим визитам");
  assert.equal(report.entries.some((item) => item.customerId === seller.customerId), false, "у продавца этой машины больше нет");
});

test("#72 сводка владельца считает возврат клиентов после напоминаний и рассылок", async () => {
  const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
  // Два напоминания 40 дней назад: одна машина вернулась через 10 дней, вторая — нет.
  const came = await customerWithVehicle({ name: "Вернулся После Смс", visitDaysAgo: 400, dueInDays: -40 });
  const gone = await customerWithVehicle({ name: "Не Вернулся", visitDaysAgo: 400, dueInDays: -40 });
  await db.prepare("UPDATE service_reminders SET status = 'sent', sent_at = ? WHERE vehicle_id IN (?, ?)").run(daysAgo(40), came.vehicleId, gone.vehicleId);
  const paymentId = Number((await db.prepare("INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, 1, 2000000, 'cash', 'cash', 'confirmed')").run(came.customerId)).lastInsertRowid);
  await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, created_at, completed_at)
    VALUES ('NNN-SEG-RET', ?, ?, ?, 1, ?, 'engine', 'completed', ?, ?)`).run(came.customerId, came.vehicleId, mechanicId, paymentId, daysAgo(30), daysAgo(30));
  const cookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const response = await summaryRoute.GET(new Request("https://nnn.test/api/owner/summary", { headers: { cookie } }));
  assert.equal(response.status, 200);
  const body = await response.json() as { messaging: { reminders: { sent: number; matured: number; returned: number } } };
  assert.ok(body.messaging.reminders.sent >= 2, JSON.stringify(body.messaging));
  assert.ok(body.messaging.reminders.matured >= 2);
  assert.equal(body.messaging.reminders.returned, 1, "вернулся один из двух — 50 %");
});

test("#8 очередь рассылки: 403 от Wappi и негодный номер — failed без кулдауна; лежащий канал очередь не трогает; таймаут — «не подтверждено»", async () => {
  resetSentMessages();
  const queueRow = (customerId: number) => db.prepare("SELECT status, error FROM outreach_queue WHERE customer_id = ? ORDER BY id DESC LIMIT 1").get<{ status: string; error: string }>(customerId);
  const outreachRows = async (customerId: number) => Number((await db.prepare("SELECT COUNT(*) AS total FROM customer_outreach WHERE customer_id = ?").get<{ total: number }>(customerId))?.total ?? 0);

  // Телефон Wappi вышел из WhatsApp: переменные на месте, канал не авторизован.
  const refused = await customerWithVehicle({ name: "Отказ Канала", visitDaysAgo: 200, dueInDays: -20 });
  const queued = await enqueueOutreach(db, { customerIds: [refused.customerId], actor: { actorType: "manager", actorId: "m" } }, now);
  assert.equal(queued.queued, 1, JSON.stringify(queued));

  setWappiState({ authorized: false, failWith: "Wappi HTTP 403: токен не принят" });
  const down = await processOutreachQueue(db, { now });
  assert.equal(sentMessages.length, 0, "при лежащем канале к Wappi не ходим");
  assert.equal(down.sent, 0);
  assert.equal(down.failed, 0);
  assert.equal(down.left, 1, "очередь ждёт, ничего не списано");
  assert.match(String(down.skipped), /не авторизован/);
  assert.equal((await queueRow(refused.customerId))?.status, "queued");
  // Планировщик передаёт состояние канала сам — второй раз Wappi не спрашиваем, но очередь тоже не трогаем.
  const downByFlag = await processOutreachQueue(db, { now, channelAuthorized: false });
  assert.equal(downByFlag.left, 1);
  assert.equal((await queueRow(refused.customerId))?.status, "queued");

  // Статус «авторизован», а отправка отвечает 403 — раньше это уходило в sent с записью в customer_outreach.
  setWappiState({ failWith: "Wappi HTTP 403: токен не принят" });
  const rejected = await processOutreachQueue(db, { now });
  assert.equal(rejected.sent, 0, "403 — это не «отправлено»");
  assert.equal(rejected.failed, 1, JSON.stringify(rejected));
  const rejectedRow = await queueRow(refused.customerId);
  assert.equal(rejectedRow?.status, "failed");
  assert.match(String(rejectedRow?.error), /HTTP 403/);
  assert.equal(await outreachRows(refused.customerId), 0, "кулдаун не пошёл — клиент ничего не получал");
  const entry = (await buildSegments(db, now)).entries.find((item) => item.customerId === refused.customerId)!;
  assert.equal(entry.lastOutreachAt, null);
  // После починки канала менеджер ставит снова — и сообщение уходит.
  const again = await enqueueOutreach(db, { customerIds: [refused.customerId], actor: { actorType: "manager", actorId: "m" } }, now);
  assert.equal(again.queued, 1, "failed не блокирует повторную постановку");
  setWappiState({});
  const delivered = await processOutreachQueue(db, { now });
  assert.equal(delivered.sent, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal(await outreachRows(refused.customerId), 1);

  // Негодный номер: до сети не дошло — failed, повторять незачем.
  const badPhone = await customerWithVehicle({ name: "Кривой Номер", visitDaysAgo: 200, dueInDays: -20 });
  await enqueueOutreach(db, { customerIds: [badPhone.customerId], actor: { actorType: "manager", actorId: "m" } }, now);
  setWappiState({ failWith: "Номер телефона неполный" });
  const unsendable = await processOutreachQueue(db, { now });
  assert.equal(unsendable.failed, 1, JSON.stringify(unsendable));
  assert.equal((await queueRow(badPhone.customerId))?.status, "failed");
  assert.equal(await outreachRows(badPhone.customerId), 0);

  // Таймаут: сообщение могло дойти — повтор вслепую хуже пропуска, как у напоминаний.
  const timedOut = await customerWithVehicle({ name: "Таймаут Канала", visitDaysAgo: 200, dueInDays: -20 });
  await enqueueOutreach(db, { customerIds: [timedOut.customerId], actor: { actorType: "manager", actorId: "m" } }, now);
  setWappiState({ failWith: "The operation was aborted due to timeout", deliverAnyway: true });
  const unknown = await processOutreachQueue(db, { now });
  assert.equal(unknown.sent, 1, JSON.stringify(unknown));
  const unknownRow = await queueRow(timedOut.customerId);
  assert.equal(unknownRow?.status, "sent");
  assert.match(String(unknownRow?.error), /^не подтверждено/);
  assert.equal(await outreachRows(timedOut.customerId), 1, "кулдаун пошёл — второго сообщения не будет");
  resetSentMessages();
});
