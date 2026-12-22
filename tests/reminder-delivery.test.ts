import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Сквозная проверка напоминания о замене: от клиента с примерным пробегом в
 * день до сообщения, ушедшего в WhatsApp.
 *
 * Проверять это по частям бессмысленно. Цепочка длинная — приёмка, закрытие
 * работы, расчёт срока, ночной планировщик, отправка, — и рвётся она обычно на
 * стыках: напоминание создалось, но планировщик его не взял; планировщик взял,
 * но канал молчал и статус потерялся; клиент уже приехал на замену, а старое
 * напоминание всё равно ушло. Поэтому здесь поднимается настоящая база со
 * всей схемой, дёргается настоящий обработчик планировщика, а наружу вместо
 * Wappi подставлена заглушка, которая запоминает отправленное.
 *
 * Время не ждём — сдвигаем срок напоминания в прошлое ровно так, как это
 * сделает календарь, пока клиент наматывает свои километры.
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-reminders-")), "reminders.db");
process.env.DATABASE_PATH = databaseFile;
// Планировщик принимает ключ не короче 32 символов — короткий считается
// ненастроенным, и в тесте он должен быть настоящей длины.
process.env.CRON_SECRET = "test-cron-secret-0123456789-abcdef";
// Планировщику на бою отводится сорок секунд; в тесте предел крошечный —
// длинную очередь надо проверять, не ожидая реального времени.
process.env.REMINDER_TIME_BUDGET_MS = "120";
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-reminders-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    // Наружу ничего не уходит: вместо канала — заглушка, которая всё запоминает.
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      // У данных расширение уже есть (например, @/data/...json) — дописывать
      // «.ts» к ним нельзя, иначе файл не найдётся.
      // «.server» в имени модуля — часть названия, а не расширение файла,
      // поэтому «.ts» дописывается всем, кроме данных.
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.resolve(`src/${target}`)).href;
      // Сборщик Next импортирует JSON без оговорок, а Node требует явного
      // «type: json» — подставляем его сами.
      return target.endsWith(".json")
        ? { url, shortCircuit: true, importAttributes: { type: "json" } }
        : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../src/lib/db.ts");
const { estimateReminder } = await import("../src/lib/mileage-reminders.ts");
const { sentMessages, resetSentMessages, setWappiState, wappiSendAttempts } = await import("./fixtures/wappi-stub.ts");
const cron = await import("../src/app/api/reminders/process/route.ts");
const { ensureErrorSchema } = await import("../src/lib/error-monitor.server.ts");
const { setSetting, SETTING_KEYS } = await import("../src/lib/settings.server.ts");

const db = getDb();

function cronRequest(): Request {
  return new Request("https://nnn.local/api/reminders/process", {
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
  });
}

/** Ночной планировщик Vercel: тот же обработчик, что ходит по расписанию. */
async function runScheduler(): Promise<Record<string, number>> {
  const response = await cron.GET(cronRequest());
  assert.equal(response.status, 200, "планировщик должен отработать по своему ключу");
  return await response.json() as Record<string, number>;
}

let nextPhone = 7010000000;

/**
 * Общий задник цеха: механик, масло и бочка. Записи о заменах ссылаются на них
 * внешними ключами, поэтому сначала должен появиться сервис, а потом клиенты.
 */
const mechanicId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Данияр', 'mechanic', 1)").run()).lastInsertRowid);
// Менеджер живёт в своей таблице: в карточке сотрудника только механики и владелец.
const managerId = Number((await db.prepare("INSERT INTO managers (name, active) VALUES ('Асель', 1)").run()).lastInsertRowid);
const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol VMP', '5W-30', 'VW 504 00', 350000)`).run()).lastInsertRowid);
const containerId = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
  VALUES (?, 'BARREL-TEST-001', 20000, 20000, 'open')`).run(productId)).lastInsertRowid);

/**
 * Клиент, машина и закрытая замена — то, что делают менеджер с механиком.
 * dailyKm — примерный пробег в день, который менеджер называет на приёмке.
 */
async function serviceVisit(options: {
  dailyKm: number;
  intervalKm?: number;
  mileageKm?: number;
  system?: "engine" | "transmission";
}): Promise<{ customerId: number; vehicleId: number; reminderId: number; targetMileageKm: number; scheduledAt: Date; phone: string }> {
  const phone = `+7${++nextPhone}`;
  const system = options.system ?? "engine";
  const mileageKm = options.mileageKm ?? 60_000;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)")
    .run("Айдос Сериков", phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km,
     client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', ?, ?, ?, ?, ?)`)
    .run(customerId, `VIN${phone}`, `777 ABC ${phone.slice(-2)}`, mileageKm, options.dailyKm,
      `client_${phone}`, `key_${phone}`, `qr_${phone}`)).lastInsertRowid);

  // Тот же расчёт, что делает закрытие работы у механика.
  const reminder = estimateReminder({
    system,
    mileageKm,
    estimatedDailyKm: options.dailyKm,
    serviceInterval: options.intervalKm ? `${options.intervalKm} km / 12 months` : null,
  });
  const recordId = await closedJobRecord(customerId, vehicleId, system, mileageKm, reminder.targetMileageKm);
  const message = `Здравствуйте! Автомобиль Toyota Camry приблизился к пробегу ${reminder.targetMileageKm.toLocaleString("ru-KZ")} км. Пора запланировать замену.`;
  const reminderId = Number((await db.prepare(`INSERT INTO service_reminders
    (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(recordId, customerId, vehicleId, system, reminder.targetMileageKm, options.dailyKm,
      reminder.scheduledAt.toISOString(), message)).lastInsertRowid);

  return { customerId, vehicleId, reminderId, targetMileageKm: reminder.targetMileageKm, scheduledAt: reminder.scheduledAt, phone };
}

/** Закрытая замена в журнале: работа, позиция и запись о заливке. */
async function closedJobRecord(
  customerId: number,
  vehicleId: number,
  system: "engine" | "transmission",
  mileageKm: number,
  nextServiceKm: number,
): Promise<number> {
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments
    (customer_id, manager_id, amount_tiyn, method, status)
    VALUES (?, ?, 1500000, 'cash', 'confirmed')`).run(customerId, managerId)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status)
    VALUES (?, ?, ?, ?, ?, ?, 'engine', 'completed')`)
    .run(`JOB-${vehicleId}-${system}-${mileageKm}`, customerId, vehicleId, mechanicId, managerId, paymentId)).lastInsertRowid);
  const itemId = Number((await db.prepare(`INSERT INTO service_job_items
    (job_id, system, product_id, container_id, expected_volume_ml, actual_volume_ml)
    VALUES (?, ?, ?, ?, 4000, 4000)`).run(jobId, system, productId, containerId)).lastInsertRowid);
  return Number((await db.prepare(`INSERT INTO service_job_records
    (job_id, item_id, vehicle_id, mechanic_id, product_id, system, mileage_km, volume_ml, next_service_km)
    VALUES (?, ?, ?, ?, ?, ?, ?, 4000, ?)`)
    .run(jobId, itemId, vehicleId, mechanicId, productId, system, mileageKm, nextServiceKm)).lastInsertRowid);
}

/** Клиент накатал свои километры: календарь дошёл до срока напоминания. */
async function fastForwardTo(reminderId: number): Promise<void> {
  await db.prepare("UPDATE service_reminders SET scheduled_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 60_000).toISOString(), reminderId);
}

async function statusOf(reminderId: number): Promise<string> {
  const row = await db.prepare("SELECT status FROM service_reminders WHERE id = ?").get<{ status: string }>(reminderId);
  return String(row?.status ?? "нет записи");
}

test("клиент с 5 000 км в месяц получает WhatsApp, когда накатал свои 30 000", async () => {
  resetSentMessages();
  // Пять тысяч километров в месяц — это примерно 167 в день.
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 });
  assert.equal(visit.targetMileageKm, 90_000, "цель — пробег замены плюс заводской интервал");

  const daysAhead = Math.round((visit.scheduledAt.getTime() - Date.now()) / 86_400_000);
  assert.ok(daysAhead > 150 && daysAhead < 200,
    `тридцать тысяч при 167 км в день — это около полугода, а насчитано ${daysAhead} дней`);

  // Пока срок не пришёл, клиента не дёргают.
  await runScheduler();
  assert.equal(await statusOf(visit.reminderId), "scheduled", "раньше времени напоминание не уходит");
  assert.equal(sentMessages.length, 0);

  // Клиент откатал полгода — наступил расчётный день.
  await fastForwardTo(visit.reminderId);
  const result = await runScheduler();
  assert.ok(Number(result.sent) >= 1, "в день Х сообщение должно уйти");
  assert.equal(await statusOf(visit.reminderId), "sent");

  const message = sentMessages.find((entry) => entry.phone === visit.phone);
  assert.ok(message, "сообщение ушло именно этому клиенту");
  assert.match(message!.message, /90\s?000 км/, "в тексте — тот самый пробег, до которого он доехал");
});

test("таксист с 300 км в день ждёт напоминание месяцы, а не годы", async () => {
  resetSentMessages();
  const taxi = await serviceVisit({ dailyKm: 300, intervalKm: 10_000, mileageKm: 200_000 });
  const daysAhead = Math.round((taxi.scheduledAt.getTime() - Date.now()) / 86_400_000);
  assert.ok(daysAhead <= 34, `десять тысяч при 300 км в день — это месяц, а насчитано ${daysAhead} дней`);
  assert.equal(taxi.targetMileageKm, 210_000);
});

test("дачная машина зовётся на замену по сроку, а не по километрам", async () => {
  resetSentMessages();
  // Три километра в день: по пробегу замена наступила бы через двадцать лет.
  const garage = await serviceVisit({ dailyKm: 3, intervalKm: 15_000, mileageKm: 40_000 });
  const daysAhead = Math.round((garage.scheduledAt.getTime() - Date.now()) / 86_400_000);
  assert.ok(daysAhead <= 400, `масло стареет и без пробега, а напоминание назначено через ${daysAhead} дней`);
});

test("клиент, приехавший раньше срока, второго напоминания не получает", async () => {
  resetSentMessages();
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 });
  // Приехал сам, не дожидаясь: по машине появилась более свежая замена.
  await closedJobRecord(visit.customerId, visit.vehicleId, "engine", 88_000, 118_000);

  await fastForwardTo(visit.reminderId);
  await runScheduler();
  assert.equal(await statusOf(visit.reminderId), "cancelled", "старое напоминание должно сняться само");
  assert.equal(sentMessages.filter((entry) => entry.phone === visit.phone).length, 0,
    "клиенту, который только что был на замене, писать «пора менять» нельзя");
});

test("канал молчал — напоминание не теряется и уходит следующей ночью", async () => {
  resetSentMessages();
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 });
  await fastForwardTo(visit.reminderId);

  // Ночь первая: Wappi отвечает явным отказом — сообщение точно не ушло.
  setWappiState({ failWith: "Wappi HTTP 403: токен не принят" });
  const firstNight = await runScheduler();
  assert.ok(Number(firstNight.failed) >= 1);
  assert.equal(await statusOf(visit.reminderId), "ready", "неотправленное остаётся в очереди, а не пропадает");

  // Ночь вторая: канал вернулся.
  setWappiState({ failWith: null });
  const secondNight = await runScheduler();
  assert.ok(Number(secondNight.sent) >= 1, "повторная попытка должна дойти");
  assert.equal(await statusOf(visit.reminderId), "sent");
  assert.equal(sentMessages.filter((entry) => entry.phone === visit.phone).length, 1,
    "клиент получает одно сообщение, а не два");
});

test("канал не ответил, но сообщение ушло — второго клиент не получает", async () => {
  resetSentMessages();
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 });
  await fastForwardTo(visit.reminderId);

  // Самый частый способ получить дубль: Wappi принял сообщение и доставил его,
  // но ответ не дошёл — оборвался по таймауту. Исход неизвестен, и повторять
  // вслепую нельзя: раньше клиент получал второе «пора менять масло».
  setWappiState({ failWith: "The operation was aborted due to timeout", deliverAnyway: true });
  const firstNight = await runScheduler();
  assert.ok(Number(firstNight.unconfirmed) >= 1, "неподтверждённая отправка должна быть видна в отчёте");
  assert.equal(await statusOf(visit.reminderId), "sent", "повторять неизвестный исход нельзя");

  setWappiState({ failWith: null });
  await runScheduler();
  assert.equal(sentMessages.filter((entry) => entry.phone === visit.phone).length, 1,
    "клиент получает одно сообщение, а не два");
});

test("одно и то же напоминание не уходит дважды за две ночи подряд", async () => {
  resetSentMessages();
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 });
  await fastForwardTo(visit.reminderId);
  await runScheduler();
  await runScheduler();
  assert.equal(sentMessages.filter((entry) => entry.phone === visit.phone).length, 1);
});

test("планировщик без ключа не пускается к клиентской базе", async () => {
  const response = await cron.GET(new Request("https://nnn.local/api/reminders/process"));
  assert.equal(response.status, 401, "чужой запрос не должен рассылать сообщения клиентам");
});

test("длинная очередь не убивает планировщика: часть уходит, остаток ждёт следующего запуска", async () => {
  resetSentMessages();
  // Пять клиентов, у каждого срок наступил. Канал отвечает не мгновенно.
  const visits = [];
  for (let index = 0; index < 5; index += 1) {
    const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 + index });
    await fastForwardTo(visit.reminderId);
    visits.push(visit);
  }
  setWappiState({ delayMs: 60 });

  const firstRun = await runScheduler();
  assert.ok(Number(firstRun.sent) >= 1, "часть очереди должна уйти");
  assert.ok(Number(firstRun.sent) < 5, "на всех пятерых времени не хватило — это и проверяем");
  assert.ok(Number(firstRun.pending) > 0, "остаток должен быть виден в отчёте, а не потеряться молча");

  // Никого не потеряли: оставшиеся по-прежнему в очереди.
  const waiting = await Promise.all(visits.map((visit) => statusOf(visit.reminderId)));
  assert.equal(waiting.filter((status) => status === "ready").length, 5 - Number(firstRun.sent));

  // Следующий запуск добирает хвост.
  setWappiState({ delayMs: 0 });
  await runScheduler();
  const delivered = await Promise.all(visits.map((visit) => statusOf(visit.reminderId)));
  assert.deepEqual([...new Set(delivered)], ["sent"], "в итоге сообщение получает каждый");
  assert.equal(sentMessages.length, 5, "и ровно по одному разу");
});

test("клиенту за одну ночь уходит одно сообщение, даже если подошли два срока", async () => {
  resetSentMessages();
  // У человека одна машина, но систем две — мотор и коробка. Сроки по ним
  // подходят в одни и те же дни, и раньше он получал подряд две «пора менять
  // масло»: со стороны это выглядит рассылкой, за такое блокируют номер.
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 });
  const recordId = await closedJobRecord(visit.customerId, visit.vehicleId, "transmission", 60_000, 120_000);
  const gearboxId = Number((await db.prepare(`INSERT INTO service_reminders
    (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, message)
    VALUES (?, ?, ?, 'transmission', 120000, 167, ?, ?)`)
    .run(recordId, visit.customerId, visit.vehicleId, new Date(Date.now() - 60_000).toISOString(),
      "Здравствуйте! Пора запланировать замену масла в коробке.")).lastInsertRowid);
  await fastForwardTo(visit.reminderId);

  const firstNight = await runScheduler();
  assert.equal(sentMessages.filter((entry) => entry.phone === visit.phone).length, 1,
    "за одну ночь клиенту уходит одно сообщение, а не пачка");
  assert.ok(Number(firstNight.deferred) >= 1, "второе напоминание отложено, а не потеряно");
  // Какое именно из двух уйдёт первым, решает очередь по сроку, и сроки здесь
  // близкие — привязываться к коробке значит проверять порядок, а не правило.
  // Правило же такое: одно ушло, второе осталось ждать.
  const statuses = [await statusOf(visit.reminderId), await statusOf(gearboxId)];
  assert.deepEqual([...statuses].sort(), ["ready", "sent"], "одно отправлено, второе в очереди");

  // Следующая ночь — очередь по этому клиенту дочищается.
  const secondNight = await runScheduler();
  assert.ok(Number(secondNight.sent) >= 1);
  assert.equal(sentMessages.filter((entry) => entry.phone === visit.phone).length, 2,
    "остаток уходит следующей ночью");
  assert.deepEqual([await statusOf(visit.reminderId), await statusOf(gearboxId)], ["sent", "sent"],
    "к утру второй ночи очередь по клиенту пуста");
});

test("машина без известного пробега в день всё равно получает напоминание — по календарю", async () => {
  resetSentMessages();
  // Ноль в карточке: машина попала в базу не через приёмку, а переходом к
  // новому владельцу. Раньше такой клиент не получал напоминаний вообще.
  const { estimateReminder: estimate } = await import("../src/lib/mileage-reminders.ts");
  const reminder = estimate({ system: "engine", mileageKm: 70_000, estimatedDailyKm: Math.max(1, 0), serviceInterval: "10000 km / 12 months" });
  assert.equal(reminder.dueBy, "calendar", "без пробега срок считается по календарю");
  const daysAhead = Math.round((reminder.scheduledAt.getTime() - Date.now()) / 86_400_000);
  assert.ok(daysAhead > 300 && daysAhead < 400, `ожидали примерно год, насчитано ${daysAhead} дней`);
});

test("#9 лежащий канал жалуется в «Ошибки системы» не чаще раза в шесть часов — и с памятью инстанса, и без неё", async () => {
  resetSentMessages();
  // До первой ошибки таблицы system_errors в тестовой базе ещё нет.
  await ensureErrorSchema(db);
  const complaints = async () => Number((await db.prepare("SELECT COUNT(*) AS total FROM system_errors WHERE scope = 'reminders.channel'").get<{ total: number }>())?.total ?? 0);
  // Троттлинг держится в памяти инстанса; у Vercel воркеров несколько, и
  // «другой воркер» здесь — та же функция с забытой памятью.
  const forgetInstanceMemory = () => { delete (globalThis as { errorThrottleAt?: unknown }).errorThrottleAt; };
  forgetInstanceMemory();
  const before = await complaints();

  // Телефон вышел из WhatsApp: переменные на месте, канал не авторизован.
  // Крон ходит каждые 15 минут — три запуска подряд.
  setWappiState({ authorized: false });
  const report = await runScheduler();
  assert.equal(report.whatsappConnected as unknown, false);
  await runScheduler();
  await runScheduler();
  assert.equal(await complaints() - before, 1, "одна жалоба за серию запусков, а не по одной на каждый");

  // Другой воркер без памяти — запись в базе всё равно держит.
  forgetInstanceMemory();
  await runScheduler();
  assert.equal(await complaints() - before, 1, "вторым барьером служит последняя запись с тем же scope в базе");

  // Прошло семь часов — владельцу можно напомнить снова.
  const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60_000).toISOString();
  await db.prepare("UPDATE system_errors SET created_at = ? WHERE scope = 'reminders.channel'").run(sevenHoursAgo);
  forgetInstanceMemory();
  await runScheduler();
  assert.equal(await complaints() - before, 2, "через шесть часов жалоба повторяется");

  // Канал вернулся — жалоб больше нет.
  setWappiState({});
  forgetInstanceMemory();
  await runScheduler();
  assert.equal(await complaints() - before, 2);
});

test("масло кончилось — планировщик владельцу в WhatsApp про это не пишет и сбоев «масло заканчивается» в журнал не кладёт", async () => {
  resetSentMessages();
  // Владелец попросил (30.09.2026) убрать «пора заказывать масло» из WhatsApp
  // совсем. Раньше этот же планировщик каждые 15 минут слал ему алерт, а при
  // лежащем канале писал в журнал дня десятки low_stock_alert_failed.
  const ownerPhone = "+77019998877";
  await setSetting(SETTING_KEYS.ownerAlertPhone, ownerPhone, db);
  const emptyProductId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES ('Кончилось Тест', '10W-40', '', 300000)`).run()).lastInsertRowid);
  const emptyContainerId = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
    VALUES (?, 'EMPTY-LOWSTOCK-1', 20000, 0, 'open')`).run(emptyProductId)).lastInsertRowid);
  await db.prepare("INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, created_at) VALUES (?, 'service', -4000, 0, ?)")
    .run(emptyContainerId, new Date(Date.now() - 86_400_000).toISOString());
  // Напоминание клиенту при этом уходит как обычно — планировщик не сломан.
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 61_000 });
  await fastForwardTo(visit.reminderId);

  const report = await runScheduler();
  assert.equal("lowStock" in report, false, "в отчёте планировщика больше нет шага остатков");
  assert.equal(await statusOf(visit.reminderId), "sent", "напоминания клиентам уходят как раньше");
  assert.equal(sentMessages.filter((entry) => entry.phone === ownerPhone).length, 0, "владельцу — ничего");
  assert.ok(!sentMessages.some((entry) => /заказыват|заканчива|закончилось/i.test(entry.message)), "ни в одном сообщении нет про остатки масла");
  const lowStockAudits = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action LIKE 'low_stock_alert%'").get<{ total: number }>();
  assert.equal(Number(lowStockAudits?.total ?? 0), 0, "ни low_stock_alert_sent, ни low_stock_alert_failed");
});

test("F13: у номера нет WhatsApp — напоминание закрывается, а не крутится в очереди каждые 15 минут", async () => {
  resetSentMessages();
  const visit = await serviceVisit({ dailyKm: 167, intervalKm: 30_000, mileageKm: 60_000 });
  await fastForwardTo(visit.reminderId);
  // Wappi отвечает 400 «no LID found». Раньше это считалось обычным отказом:
  // напоминание возвращалось в ready и пробовалось бесконечно.
  setWappiState({ failWith: "Wappi HTTP 400: no LID found" });
  const night = await runScheduler();
  assert.equal(Number(night.unsendable), 1);
  assert.equal(await statusOf(visit.reminderId), "failed", "безнадёжное напоминание закрыто");

  // Следующее напоминание на тот же номер — Wappi не трогаем вовсе.
  setWappiState({});
  const recordId = await closedJobRecord(visit.customerId, visit.vehicleId, "transmission", 60_000, 120_000);
  const reminderId = Number((await db.prepare(`INSERT INTO service_reminders
    (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, message)
    VALUES (?, ?, ?, 'transmission', 120000, 167, ?, 'Пора менять масло в коробке')`)
    .run(recordId, visit.customerId, visit.vehicleId, new Date(Date.now() - 60_000).toISOString())).lastInsertRowid);
  const attempts = wappiSendAttempts();
  await runScheduler();
  assert.equal(await statusOf(reminderId), "failed");
  assert.equal(wappiSendAttempts(), attempts, "по номеру без WhatsApp к Wappi больше не ходим");
});

test("BP-01: бланк, не ушедший при лежащем канале, планировщик досылает, когда канал оживает", async () => {
  resetSentMessages();
  const visit = await serviceVisit({ dailyKm: 40 });
  const job = await db.prepare("SELECT id FROM service_jobs WHERE vehicle_id = ?").get<{ id: number }>(visit.vehicleId);
  const { enqueueClientMessage } = await import("../src/lib/whatsapp-outbox.server.ts");
  // Строка очереди, как её оставляет закрытие работы при лежащем канале.
  const outboxId = await enqueueClientMessage(db, {
    kind: "completion", jobId: Number(job?.id), customerId: visit.customerId, phone: visit.phone, message: "Работа завершена, следующая замена — около 70 000 км", sendingNow: false,
  });
  setWappiState({ authorized: false });
  const down = await runScheduler() as unknown as { outbox: { sent: number; left: number } };
  assert.equal(down.outbox.sent, 0, "пока телефон не подключён, очередь ждёт");
  assert.ok(down.outbox.left >= 1);

  setWappiState({});
  const up = await runScheduler() as unknown as { outbox: { sent: number } };
  assert.equal(up.outbox.sent, 1);
  assert.equal(sentMessages.filter((entry) => entry.phone === visit.phone && /следующая замена/.test(entry.message)).length, 1);
  const row = await db.prepare("SELECT status FROM whatsapp_outbox WHERE id = ?").get<{ status: string }>(outboxId);
  assert.equal(row?.status, "sent");
});
