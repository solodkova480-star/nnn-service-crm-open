import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * WhatsApp клиентам: отправка после ответа, честный статус канала, очередь
 * недоставленного и номера без WhatsApp (аудит 30.09: SPD-02, R7, F04, R1,
 * HTTP-01, BP-01, F13).
 *
 * Сценарий аварии 25–29.09: телефон сервиса вышел из WhatsApp, Wappi на каждую
 * отправку отвечает 401, а CRM пишет «Wappi подключён». Здесь проверяется, что
 * теперь: стойка не ждёт Wappi, после первого отказа сразу переходит на ручную
 * отправку, плашка краснеет, сообщения не теряются и досылаются планировщиком,
 * когда QR пересканировали, а номер без WhatsApp не дёргается бесконечно.
 *
 * База настоящая (SQLite), Wappi — заглушка tests/fixtures/wappi-stub.ts.
 */

// Next берёт AsyncLocalStorage из globalThis при загрузке своих модулей —
// ставим до первого импорта, чтобы after() работал как в настоящем запросе.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-whatsapp-outbox-")), "outbox.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-whatsapp-outbox-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";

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
const { sentMessages, resetSentMessages, setWappiState, wappiSendAttempts } = await import("../fixtures/wappi-stub.ts");
const outbox = await import("../../src/lib/whatsapp-outbox.server.ts");
const channel = await import("../../src/lib/whatsapp-channel.server.ts");
const { classifySendFailure } = await import("../../src/lib/customer-segments.server.ts");
const statusRoute = await import("../../src/app/api/whatsapp/status/route.ts");
const undeliveredRoute = await import("../../src/app/api/whatsapp/undelivered/route.ts");
const settingsRoute = await import("../../src/app/api/owner/settings/route.ts");

const db = getDb();
const actor = { actorType: "manager", actorId: 1 };

let sequence = 0;
/** Клиент, машина и закрытая работа — строке очереди есть к чему привязаться. */
async function jobFor(name: string) {
  sequence += 1;
  const phone = `+7701${String(5_000_000 + sequence).padStart(7, "0")}`;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run(name, phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles (customer_id, vin, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, ?, ?)`).run(customerId, `VINWA${String(sequence).padStart(12, "0")}`, `${700 + sequence} WA 02`, `qr_wa_${sequence}`, `client_wa_${sequence}`)).lastInsertRowid);
  const paymentId = Number((await db.prepare("INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, 1, 2000000, 'cash', 'cash', 'confirmed')").run(customerId)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, manager_id, payment_id, service_scope, status)
    VALUES (?, ?, ?, 1, ?, 'engine', 'completed')`).run(`NNN-WA-${sequence}`, customerId, vehicleId, paymentId)).lastInsertRowid);
  return { customerId, vehicleId, jobId, phone, code: `NNN-WA-${sequence}` };
}

async function outboxRow(id: number) {
  return db.prepare("SELECT status, attempts, last_reason AS lastReason, phone FROM whatsapp_outbox WHERE id = ?")
    .get<{ status: string; attempts: number; lastReason: string; phone: string }>(id);
}

function staffHeaders(role: "manager" | "owner"): Record<string, string> {
  return { "content-type": "application/json", cookie: `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role))}` };
}

async function channelStatus(): Promise<Record<string, unknown>> {
  const response = await statusRoute.GET(new Request("http://local.test/api/whatsapp/status", { headers: staffHeaders("manager") }));
  assert.equal(response.status, 200);
  return await response.json() as Record<string, unknown>;
}

/** Новый инстанс без памяти и без сохранённого состояния — как после выкладки. */
async function freshChannel() {
  channel.forgetChannelMemory();
  await db.prepare("DELETE FROM app_settings WHERE key = 'whatsapp_channel_status'").run().catch(() => undefined);
}

// Next хранит контекст запроса в этих хранилищах; after() кладёт задачу в
// afterContext. Здесь задачи собираются в список — «ответ ушёл», и дальше
// тест сам решает, когда их выполнить.
const require = createRequire(import.meta.url);
const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: AsyncLocalStorage<unknown> };
const { workUnitAsyncStorage } = require("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: AsyncLocalStorage<unknown> };
async function insideRequest<T>(work: () => Promise<T>): Promise<{ result: T; afterResponse: Array<() => unknown> }> {
  const afterResponse: Array<() => unknown> = [];
  const workStore = { afterContext: { after: (task: () => unknown) => { afterResponse.push(task); } } };
  const result = await workAsyncStorage.run(workStore, () => workUnitAsyncStorage.run({ type: "request" }, work));
  return { result, afterResponse };
}

test("SPD-02: ответ стойке уходит до Wappi, сообщение отправляется после ответа", async () => {
  resetSentMessages();
  await freshChannel();
  const job = await jobFor("После Ответа");
  const { result, afterResponse } = await insideRequest(() => outbox.dispatchClientWhatsapp({
    kind: "intake", jobId: job.jobId, customerId: job.customerId, phone: job.phone, message: "Заказ принят", actor,
  }));
  assert.deepEqual(result, { channel: "wappi", sent: true, queued: true }, "старые экраны читают sent — форма ответа прежняя");
  assert.equal(sentMessages.length, 0, "к Wappi до ответа не ходили");
  assert.equal(afterResponse.length, 1, "отправка отложена через after()");
  assert.equal((await channelStatus()).undelivered, 0, "уходящее прямо сейчас — не «не доставлено»");

  await Promise.all(afterResponse.map((task) => task()));
  assert.deepEqual(sentMessages.map((entry) => entry.message), ["Заказ принят"]);
  const row = await db.prepare("SELECT status FROM whatsapp_outbox WHERE job_id = ?").get<{ status: string }>(job.jobId);
  assert.equal(row?.status, "sent");
  const audit = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = 'whatsapp_intake_sent' AND entity_id = ?").get<{ total: number }>(String(job.jobId));
  assert.equal(Number(audit?.total), 1, "журнал дня видит отправку как раньше");
});

test("R7: после 401 стойка сразу на ручной отправке, Wappi не ждёт; плашка красная; не ушедшее «после ответа» досылается само", async () => {
  resetSentMessages();
  await freshChannel();
  const first = await jobFor("Первый После Аварии");
  const second = await jobFor("Второй После Аварии");
  setWappiState({ failWith: "Wappi HTTP 401: Not authorized in whatsapp" });

  // Канал ещё считается живым: стойка получила «уходит клиенту», а 401 пришёл
  // уже после ответа. Руками это сообщение никто не слал — его дошлёт планировщик.
  const { result: queued, afterResponse } = await insideRequest(() => outbox.dispatchClientWhatsapp({
    kind: "completion", jobId: first.jobId, customerId: first.customerId, phone: first.phone, message: "Бланк 1", actor,
  }));
  assert.deepEqual(queued, { channel: "wappi", sent: true, queued: true });
  await Promise.all(afterResponse.map((task) => task()));
  const firstRow = await db.prepare("SELECT id, status FROM whatsapp_outbox WHERE job_id = ? ORDER BY id DESC LIMIT 1").get<{ id: number; status: string }>(first.jobId);
  assert.equal(firstRow?.status, "pending", "отказ канала после ответа: сообщение не потеряно, ждёт");

  const attempts = wappiSendAttempts();
  const deferred = await outbox.dispatchClientWhatsapp({ kind: "completion", jobId: second.jobId, customerId: second.customerId, phone: second.phone, message: "Бланк 2", actor });
  assert.equal(deferred.channel, "manual", "кнопка ручной отправки остаётся на экране");
  assert.match(String(deferred.error), /отсканировать QR/);
  assert.equal(wappiSendAttempts(), attempts, "мёртвый Wappi второй раз не дёргали");
  const handedOff = await outboxRow(deferred.outboxId!);
  assert.equal(handedOff?.status, "failed", "сообщение отдано человеку — само не уйдёт");
  assert.equal(handedOff?.lastReason, "handoff");

  const status = await channelStatus();
  assert.equal(status.ok, false, "«подключён» больше не врёт");
  assert.equal(status.code, "not_authorized");
  assert.equal(status.undelivered, 2);
  assert.equal(status.waiting, 1, "уйдёт само — бланк, который стойка считала ушедшим");
  assert.equal(status.needsPerson, 1, "руками — то, что экран отдал человеку");

  // Планировщик при лежащем канале очередь не трогает.
  const idle = await outbox.processWhatsappOutbox(db, { channelAuthorized: false });
  assert.equal(idle.sent, 0);
  assert.equal(idle.left >= 1, true);

  // QR пересканировали — планировщик досылает только то, что никто не слал
  // вручную. Бланк 2 менеджер мог отправить по кнопке wa.me: второй такой же
  // клиенту не уходит.
  setWappiState({});
  const later = new Date(Date.now() + 16 * 60_000);
  const tally = await outbox.processWhatsappOutbox(db, { channelAuthorized: true, now: later });
  assert.equal(tally.sent, 1);
  assert.deepEqual(sentMessages.map((entry) => entry.message), ["Бланк 1"]);
  const resend = await db.prepare("SELECT details FROM audit_events WHERE action = 'whatsapp_completion_sent' AND entity_id = ? ORDER BY id DESC LIMIT 1").get<{ details: string }>(String(first.jobId));
  assert.match(String(resend?.details), /"resend":true/);
  assert.equal((await channelStatus()).ok, true, "удачная отправка возвращает «подключён»");

  // Менеджер не отправлял вручную и просит «Повторить» — теперь уходит.
  const retried = await undeliveredRoute.POST(new Request("http://local.test/api/whatsapp/undelivered", {
    method: "POST", headers: staffHeaders("manager"), body: JSON.stringify({ id: deferred.outboxId, action: "retry" }),
  }));
  assert.equal(retried.status, 200, await retried.clone().text());
  assert.deepEqual(sentMessages.map((entry) => entry.message), ["Бланк 1", "Бланк 2"]);
});

test("R7: отказ, увиденный сразу (вне after), тоже отдаёт строку человеку — дубля после починки канала нет", async () => {
  resetSentMessages();
  await freshChannel();
  const job = await jobFor("Сразу Отказ");
  setWappiState({ failWith: "Wappi HTTP 402: Payment required", failReason: "payment_required" });
  const failed = await outbox.dispatchClientWhatsapp({ kind: "intake", jobId: job.jobId, customerId: job.customerId, phone: job.phone, message: "Заказ принят", actor });
  assert.equal(failed.sent, false, "экран покажет кнопку ручной отправки");
  const row = await outboxRow(failed.outboxId!);
  assert.equal(row?.status, "failed");
  assert.equal(row?.lastReason, "handoff");
  setWappiState({});
  await outbox.processWhatsappOutbox(db, { channelAuthorized: true, now: new Date(Date.now() + 60 * 60_000) });
  assert.equal(sentMessages.filter((entry) => entry.message === "Заказ принят").length, 0, "планировщик строку, отданную человеку, не шлёт");
});

test("R7: сбой базы в отправке после ответа попадает в «Ошибки системы», а не только в логи", async () => {
  resetSentMessages();
  await freshChannel();
  const job = await jobFor("Сбой После Ответа");
  const { result, afterResponse } = await insideRequest(() => outbox.dispatchClientWhatsapp({
    kind: "intake", jobId: job.jobId, customerId: job.customerId, phone: job.phone, message: "Заказ принят", actor,
  }));
  assert.equal(result.queued, true);
  // База «моргнула» между ответом и отправкой: таблицы очереди не видно.
  await db.prepare("ALTER TABLE whatsapp_outbox RENAME TO whatsapp_outbox_away").run();
  try {
    await Promise.all(afterResponse.map((task) => task()));
  } finally {
    await db.prepare("ALTER TABLE whatsapp_outbox_away RENAME TO whatsapp_outbox").run();
  }
  const logged = await db.prepare("SELECT message, details FROM system_errors WHERE scope = 'whatsapp.outbox.after' ORDER BY id DESC LIMIT 1").get<{ message: string; details: string }>();
  assert.ok(logged, "сбой записан в журнал владельца");
  assert.match(String(logged?.message), /Не доставлено/);
  assert.match(String(logged?.details), /"outboxId":\d+/);
});

test("R1: разовый таймаут проверки профиля не переводит приёмки на ручную отправку", async () => {
  resetSentMessages();
  await freshChannel();
  const wappiDown = (reason: "timeout" | "not_authorized") => ({
    configured: true, authorized: false, profileHint: "…test", paidUntil: null, reason,
    detail: reason === "timeout" ? "Wappi не ответил за 5 секунд — дошло ли сообщение, неизвестно" : "Телефон сервиса отключился от WhatsApp — владелец должен отсканировать QR на wappi.pro",
  });
  // Канал жив по свежей проверке — один таймаут её не перетирает.
  await channel.rememberProfileCheck({ configured: true, authorized: true, detail: "Телефон профиля подключён", profileHint: "…test", paidUntil: null });
  const raw = await channel.rememberProfileCheck(wappiDown("timeout"));
  assert.equal(raw.ok, false, "владелец, нажавший «Проверить», видит, что Wappi не ответил");
  assert.equal((await channel.readChannelStatus(db))?.ok, true, "общее «подключён» осталось");
  assert.equal((await channel.channelSendMode(db)).mode, "up", "приёмки шлют сами");
  channel.forgetChannelMemory();
  assert.equal((await channel.readChannelStatus(db))?.ok, true, "и в базе тоже — другой инстанс видит то же");

  // Свежего «ок» нет: сбой проверки записан, но держит ручную отправку только пять минут.
  const sixMinutesAgo = new Date(Date.now() - 6 * 60_000).toISOString();
  await channel.rememberChannelStatus({ ok: false, code: "timeout", reason: "Wappi не ответил", paidUntil: null, checkedAt: sixMinutesAgo, source: "profile" }, db);
  assert.equal((await channel.channelSendMode(db)).mode, "up", "таймаут шестиминутной давности уже не держит");
  // Осознанный отказ профиля держит полчаса.
  await channel.rememberChannelStatus({ ok: false, code: "not_authorized", reason: "Телефон отключился", paidUntil: null, checkedAt: sixMinutesAgo, source: "profile" }, db);
  assert.equal((await channel.channelSendMode(db)).mode, "down", "телефон вышел из WhatsApp — ручная отправка до следующей проверки");
  await freshChannel();
});

test("F13: номер без WhatsApp помечается и больше не дёргается — ни бланком, ни напоминанием", async () => {
  resetSentMessages();
  await freshChannel();
  const job = await jobFor("Без Ватсапа");
  setWappiState({ failWith: "Wappi HTTP 400: no LID found" });
  const first = await outbox.dispatchClientWhatsapp({ kind: "completion", jobId: job.jobId, customerId: job.customerId, phone: job.phone, message: "Бланк", actor });
  assert.equal(first.sent, false);
  const row = await outboxRow(first.outboxId!);
  assert.equal(row?.status, "failed", "повторять бесполезно");
  assert.equal(row?.lastReason, "no_whatsapp");
  assert.equal((await channelStatus()).ok, true, "у одного клиента нет WhatsApp — канал при этом жив");

  setWappiState({});
  const attempts = wappiSendAttempts();
  const again = await outbox.dispatchClientWhatsapp({ kind: "intake", jobId: job.jobId, customerId: job.customerId, phone: job.phone, message: "Заказ принят", actor });
  assert.equal(again.channel, "manual");
  assert.match(String(again.error), /нет WhatsApp/);
  assert.equal((await outboxRow(again.outboxId!))?.status, "failed", "сообщение не потеряно — сразу в «Не доставлено», позвонить клиенту");
  const reminder = await outbox.sendToClientPhone(db, job.phone, "Пора менять масло");
  assert.equal(reminder.ok, false);
  assert.equal(classifySendFailure(reminder.ok ? "" : reminder.error, reminder.ok ? undefined : reminder.reason), "unsendable", "напоминание закроется как failed, а не вернётся в очередь");
  assert.equal(wappiSendAttempts(), attempts, "к Wappi с этим номером больше не ходили");

  // Менеджер уточнил номер и просит повторить — пометка снимается.
  const retried = await undeliveredRoute.POST(new Request("http://local.test/api/whatsapp/undelivered", {
    method: "POST", headers: staffHeaders("manager"), body: JSON.stringify({ id: first.outboxId, action: "retry" }),
  }));
  assert.equal(retried.status, 200, await retried.clone().text());
  assert.equal((await retried.json() as { status: string }).status, "sent");
  assert.ok(sentMessages.some((entry) => entry.phone === job.phone && entry.message === "Бланк"));
});

test("BP-01: список «Не доставлено» — с wa.me; «отправил вручную» закрывает строку, и планировщик её не шлёт", async () => {
  resetSentMessages();
  await freshChannel();
  const job = await jobFor("Список Недоставленных");
  const id = await outbox.enqueueClientMessage(db, { kind: "completion", jobId: job.jobId, customerId: job.customerId, phone: job.phone, message: "Ваш бланк", sendingNow: false });
  // Приёмка, пролежавшая в очереди больше суток, устаревает — решает человек.
  const stale = await outbox.enqueueClientMessage(db, { kind: "intake", jobId: job.jobId, customerId: job.customerId, phone: job.phone, message: "Заказ принят", sendingNow: false },
    new Date(Date.now() - 25 * 60 * 60_000));
  const tally = await outbox.processWhatsappOutbox(db, { channelAuthorized: false });
  assert.equal(tally.expired, 1);
  assert.equal((await outboxRow(stale))?.status, "expired");

  const response = await undeliveredRoute.GET(new Request("http://local.test/api/whatsapp/undelivered", { headers: staffHeaders("manager") }));
  assert.equal(response.status, 200);
  const { items } = await response.json() as { items: Array<{ id: number; status: string; jobCode: string; customerName: string; plate: string; waLink: string }> };
  const mine = items.filter((item) => item.id === id || item.id === stale);
  assert.equal(mine.length, 2);
  const pending = mine.find((item) => item.id === id)!;
  assert.equal(pending.jobCode, job.code);
  assert.equal(pending.customerName, "Список Недоставленных");
  assert.match(pending.plate, /WA 02/);
  assert.match(pending.waLink, /^https:\/\/wa\.me\/7701\d+\?text=/);

  const marked = await undeliveredRoute.POST(new Request("http://local.test/api/whatsapp/undelivered", {
    method: "POST", headers: staffHeaders("manager"), body: JSON.stringify({ id, action: "manual" }),
  }));
  assert.equal(marked.status, 200);
  assert.equal((await outboxRow(id))?.status, "manual");
  await outbox.processWhatsappOutbox(db, { channelAuthorized: true, now: new Date(Date.now() + 60 * 60_000) });
  assert.equal(sentMessages.filter((entry) => entry.message === "Ваш бланк").length, 0, "клиент не получит второе такое же");

  const twice = await undeliveredRoute.POST(new Request("http://local.test/api/whatsapp/undelivered", {
    method: "POST", headers: staffHeaders("manager"), body: JSON.stringify({ id, action: "dismiss" }),
  }));
  assert.equal(twice.status, 409, "закрытую строку повторно не трогаем");
  const anonymous = await undeliveredRoute.GET(new Request("http://local.test/api/whatsapp/undelivered"));
  assert.equal(anonymous.status, 401);
});

test("F04: жёлтая плашка — дата оплаты Wappi видна за неделю; настройки владельца не врут про «подключён»", async () => {
  resetSentMessages();
  await freshChannel();
  const paidUntil = new Date(Date.now() + 5 * 86_400_000).toISOString();
  setWappiState({ paidUntil });
  const alive = await channelStatus();
  assert.equal(alive.ok, true);
  assert.equal(alive.paidUntil, paidUntil);
  assert.equal(alive.daysLeft, 5);

  // Телефон вышел из WhatsApp: в настройках — «не подключён», хотя ключи на месте.
  await freshChannel();
  setWappiState({ authorized: false });
  const response = await settingsRoute.GET(new Request("http://local.test/api/owner/settings", { headers: staffHeaders("owner") }));
  assert.equal(response.status, 200);
  const { settings } = await response.json() as { settings: { whatsappConnected: boolean; whatsappConfigured: boolean; whatsappStatus: { ok: boolean; reason: string } | null } };
  assert.equal(settings.whatsappConnected, false);
  assert.equal(settings.whatsappConfigured, true, "кнопки проверки канала остаются доступны");
  assert.equal(settings.whatsappStatus?.ok, false);

  // Состояние кэшируется: пять минут Wappi второй раз не спрашиваем.
  setWappiState({});
  assert.equal((await channelStatus()).ok, false, "свежая проверка ещё действует");
  await freshChannel();
  assert.equal((await channelStatus()).ok, true);
  setWappiState({});
});
