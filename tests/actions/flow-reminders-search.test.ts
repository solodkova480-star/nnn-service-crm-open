import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * То, чем сервис живёт между визитами: напоминание «пора менять» и поиск
 * клиента на стойке.
 *
 * Здесь проверяется не кусок кода, а путь целиком — так, как он идёт в цеху:
 * менеджер входит по коду доступа, механику записывают закрытую работу,
 * из неё рождается напоминание, ночной планировщик его отправляет, а через
 * полгода этот же клиент звонит, и менеджер ищет его по телефону, VIN или
 * госномеру и читает историю визитов.
 *
 * Рвётся такая цепочка обычно на стыках: напоминание создалось, но срок
 * посчитан от балды; клиент только что был на замене, а «пора менять» всё
 * равно ушло; машину продали, а прежнему владельцу продолжают писать; клиент
 * в базе есть, но по «8707…» не находится, потому что записан как «+7 707…».
 *
 * База настоящая (SQLite со всей схемой), обработчики маршрутов настоящие,
 * сессии сотрудников выдаёт настоящий вход. Наружу не уходит ничего: WhatsApp
 * подменён заглушкой, которая запоминает отправленное, а внешний подбор по VIN
 * отвечает «источник недоступен».
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-flow-reminders-")), "flow.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-flow-reminders-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-flow-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-flow-pin-0123456789";
// Планировщик принимает ключ не короче 32 символов — короткий он считает
// ненастроенным и отвечает 503, даже не заглянув в очередь.
process.env.CRON_SECRET = "test-cron-secret-for-flow-reminders-0123456789";
// Никаких обходов входа и никакого боевого Postgres — только локальная база.
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;
delete process.env.MECHANIC_ACCOUNTS_JSON;
delete process.env.MECHANIC_ACCESS_PIN;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
// Приёмка и закрытие работы перепроверяют машину по внешним справочникам
// (jsfilter.jp и другие). Тест в сеть не ходит: источник «недоступен».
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
      return target.endsWith(".json")
        ? { url, shortCircuit: true, importAttributes: { type: "json" } }
        : { url, shortCircuit: true };
    }
    // Внутри маршрутов встречаются и соседские импорты без расширения
    // (вход сотрудника тянет свой счётчик попыток как "./account-throttle").
    // Сборщик Next дописывает «.ts» сам, а Node в ESM — нет, и модуль просто
    // не находится. Дописываем здесь, но только если такой файл правда есть.
    if (/^\.{1,2}\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) && context.parentURL?.startsWith("file:")) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (fs.existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { ensureMobileSchema } = await import("../../src/lib/mobile-auth.server.ts");
const { SERVICE_INTERVAL_KM } = await import("../../src/lib/mileage-reminders.ts");
const { sentMessages, resetSentMessages } = await import("../fixtures/wappi-stub.ts");
const loginRoute = await import("../../src/app/api/staff/login/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const schedulerRoute = await import("../../src/app/api/reminders/process/route.ts");
const customersRoute = await import("../../src/app/api/manager/customers/route.ts");
const transferRoute = await import("../../src/app/api/manager/vehicle-transfer/route.ts");

const db = getDb();
// Кабинеты клиентов заводятся на лету — карточка клиента спрашивает их таблицу.
await ensureMobileSchema(db);

// ───────────────────────── вспомогательное ─────────────────────────

/** Ответ маршрута в тестах: разбираем JSON как есть, поля проверяем утверждениями. */
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;
type RouteResult = { status: number; body: JsonBody };

function request(url: string, options: { method?: string; body?: unknown; cookie?: string } = {}): Request {
  const headers: Record<string, string> = { "x-real-ip": "10.10.0.7" };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
  });
}

/**
 * Вызов обработчика так, как его видит стойка: статус и JSON-тело. Упавший
 * исключением обработчик в бою — это пустая 500 и общая надпись на экране;
 * такой исход фиксируем как 500, а не роняем весь файл тестов.
 */
async function call(handler: (request: Request) => Promise<Response>, req: Request): Promise<RouteResult> {
  try {
    const response = await handler(req);
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  } catch (error) {
    return { status: 500, body: { error: `обработчик упал исключением: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

/** Настоящий вход сотрудника: тот же маршрут, та же кука, что и в браузере. */
async function signIn(credentials: Record<string, unknown>): Promise<string> {
  const response = await loginRoute.POST(request("/api/staff/login", { body: credentials }));
  assert.equal(response.status, 200, `вход сотрудника не удался: ${JSON.stringify(await response.json().catch(() => ({})))}`);
  const raw = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""];
  const cookie = raw.map(String).find((value) => value.startsWith(`${STAFF_COOKIE_NAME}=`));
  assert.ok(cookie, "вход должен ставить куку сессии — без неё следующий запрос анонимный");
  return cookie.split(";")[0];
}

const OWNER_ACTOR = { actorType: "owner", actorId: "owner" };
const mechanic = await createMechanic(
  { name: "Данияр Тестов", phone: "+7 705 400 00 01", login: "daniyar.flow", password: "mechanic-pass-2026" },
  OWNER_ACTOR,
  db,
);
const managerId = Number((await db.prepare("INSERT INTO managers (name, active) VALUES ('Асель', 1)").run()).lastInsertRowid);
const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol VMP 5W-30', '5W-30', 'VW 504 00', 350000)`).run()).lastInsertRowid);

const managerCookie = await signIn({ role: "manager", pin: process.env.MANAGER_ACCESS_PIN });
const ownerCookie = await signIn({ role: "owner", pin: process.env.OWNER_ACCESS_PIN });
const mechanicCookie = await signIn({ role: "mechanic", login: "daniyar.flow", password: "mechanic-pass-2026" });

let sequence = 0;

async function seedCustomer(options: { name?: string; phone?: string } = {}): Promise<{ customerId: number; phone: string; name: string }> {
  sequence += 1;
  const phone = options.phone ?? `+7701${String(2_000_000 + sequence).slice(-7)}`;
  const name = options.name ?? "Айдос Сериков";
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run(name, phone)).lastInsertRowid);
  return { customerId, phone, name };
}

async function seedVehicle(customerId: number, options: { dailyKm: number; mileageKm: number; plate?: string; vin?: string }) {
  sequence += 1;
  const vin = options.vin ?? `FLOWVIN${String(sequence).padStart(9, "0")}`;
  const plate = options.plate ?? `${200 + sequence} FLW 02`;
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, identifier_key, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, qr_public_id)
    VALUES (?, ?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', ?, ?, ?, ?)`)
    .run(customerId, vin, vin, plate, options.mileageKm, options.dailyKm, `client_${vin}`, `car_${vin}`)).lastInsertRowid);
  return { vehicleId, plate, vin };
}

type SeededJob = { jobId: number; itemId: number; amountTiyn: number };

/** Работа так, как её оставляет приёмка: оплата, задание, позиция масла со своей бочкой. */
async function seedJob(customerId: number, vehicleId: number, mileageKm: number): Promise<SeededJob> {
  sequence += 1;
  const amountTiyn = 1_800_000;
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments
    (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, ?, ?, 'cash', 'cash', 'confirmed')`)
    .run(customerId, managerId, amountTiyn)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km)
    VALUES (?, ?, ?, ?, ?, ?, 'engine', 'ready', ?)`)
    .run(`NNN-FLOW-${sequence}`, customerId, vehicleId, mechanic.id, managerId, paymentId, mileageKm)).lastInsertRowid);
  // Своя бочка на каждую работу: списание из чужой замаскировало бы нехватку масла.
  const containerId = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, opened_at)
    VALUES (?, ?, 20000, 20000, 'open', CURRENT_TIMESTAMP)`).run(productId, `BARREL-FLOW-${sequence}`)).lastInsertRowid);
  const itemId = Number((await db.prepare(`INSERT INTO service_job_items
    (job_id, system, product_id, container_id, expected_volume_ml, reference_volume_ml)
    VALUES (?, 'engine', ?, ?, 4000, 4000)`).run(jobId, productId, containerId)).lastInsertRowid);
  return { jobId, itemId, amountTiyn };
}

/** Менеджер записывает работу за механика (у того сел телефон) — запасной путь без QR. */
async function closeJob(job: SeededJob, mileageKm: number, volumeMl = 4_000): Promise<RouteResult> {
  return call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: managerCookie,
    body: {
      jobId: job.jobId,
      mileageKm,
      items: [{ itemId: job.itemId, actualVolumeMl: volumeMl }],
      standInReason: "у механика сел телефон, QR не отсканировать",
    },
  }));
}

type ReminderRow = { id: number; status: string; scheduledAt: string; targetMileageKm: number; dailyKm: number; message: string; customerId: number };

async function remindersOf(vehicleId: number): Promise<ReminderRow[]> {
  return db.prepare(`SELECT id, status, scheduled_at AS scheduledAt, target_mileage_km AS targetMileageKm,
      estimated_daily_km AS dailyKm, message, customer_id AS customerId
    FROM service_reminders WHERE vehicle_id = ? ORDER BY id`).all<ReminderRow>(vehicleId);
}

async function statusOf(reminderId: number): Promise<string> {
  const row = await db.prepare("SELECT status FROM service_reminders WHERE id = ?").get<{ status: string }>(reminderId);
  return String(row?.status ?? "нет записи");
}

/** Клиент накатал свои километры: календарь дошёл до расчётного дня. */
async function makeDue(reminderId: number): Promise<void> {
  await db.prepare("UPDATE service_reminders SET scheduled_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 3_600_000).toISOString(), reminderId);
}

/** Ночной планировщик: тот же обработчик, что дёргает cron по расписанию. */
async function runScheduler(): Promise<JsonBody> {
  const response = await schedulerRoute.GET(new Request("https://nnn.local/api/reminders/process", {
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
  }));
  assert.equal(response.status, 200, "планировщик должен отработать по ключу крона");
  return await response.json() as JsonBody;
}

/**
 * Сообщения «пора менять» этому клиенту. Карточка о завершённой работе уходит
 * тем же каналом, поэтому отделяем напоминания по тексту, а не по счётчику.
 */
function remindersSentTo(phone: string): string[] {
  return sentMessages
    .filter((entry) => entry.phone === phone && /пора запланировать замену/i.test(entry.message))
    .map((entry) => entry.message);
}

/** Сколько дней осталось до напоминания — считаем от данных, а не от «сегодня». */
function daysUntil(scheduledAt: string): number {
  return Math.round((Date.parse(scheduledAt) - Date.now()) / 86_400_000);
}

/** Запрос к разделу «Клиенты». null вместо куки — это анонимный запрос без входа. */
const searchCustomers = (query: string, cookie: string | null = managerCookie) =>
  call(customersRoute.GET, request(`/api/manager/customers?q=${encodeURIComponent(query)}`, { cookie: cookie ?? undefined }));
const openCard = (customerId: number, cookie: string | null = managerCookie) =>
  call(customersRoute.GET, request(`/api/manager/customers?id=${customerId}`, { cookie: cookie ?? undefined }));

// ───────────────────────── напоминания ─────────────────────────

test("напоминание: закрытая работа назначает срок по пробегу в день и интервалу, а малоезжей машине — по календарю", async () => {
  // Если срок считается неверно, клиента зовут либо через год после того, как
  // масло умерло, либо через месяц после замены — и он перестаёт верить смс.
  const client = await seedCustomer();
  const daily = await seedVehicle(client.customerId, { dailyKm: 50, mileageKm: 60_000 });
  const taxi = await seedVehicle(client.customerId, { dailyKm: 300, mileageKm: 200_000 });
  const garage = await seedVehicle(client.customerId, { dailyKm: 1, mileageKm: 40_000 });

  const closedDaily = await closeJob(await seedJob(client.customerId, daily.vehicleId, 60_000), 65_000);
  assert.equal(closedDaily.status, 200, JSON.stringify(closedDaily.body));

  const [everyday] = await remindersOf(daily.vehicleId);
  assert.ok(everyday, "закрытая работа обязана оставить напоминание — иначе клиента никто не позовёт");
  assert.equal(everyday.status, "scheduled");
  assert.equal(Number(everyday.targetMileageKm), 65_000 + SERVICE_INTERVAL_KM.engine, "цель — пробег замены плюс интервал");
  assert.equal(Number(everyday.dailyKm), 50, "в напоминании сохранён темп, по которому считали срок");
  // 5 000 км интервала при 50 км в день — сто дней. Допуск в сутки: работу
  // закрыли и проверяем спустя мгновение, но календарный день мог смениться.
  const everydayDays = daysUntil(everyday.scheduledAt);
  assert.ok(Math.abs(everydayDays - SERVICE_INTERVAL_KM.engine / 50) <= 1,
    `при 50 км в день пять тысяч набегают за сто дней, а назначено через ${everydayDays}`);
  assert.match(everyday.message, new RegExp(daily.plate), "в тексте — госномер, по нему клиент узнаёт свою машину");
  assert.match(everyday.message, /70\s?000 км/, "в тексте — пробег, до которого он доедет");

  const closedTaxi = await closeJob(await seedJob(client.customerId, taxi.vehicleId, 200_000), 200_000);
  assert.equal(closedTaxi.status, 200, JSON.stringify(closedTaxi.body));
  const [taxiReminder] = await remindersOf(taxi.vehicleId);
  const taxiDays = daysUntil(taxiReminder.scheduledAt);
  assert.ok(Math.abs(taxiDays - Math.ceil(SERVICE_INTERVAL_KM.engine / 300)) <= 1,
    `таксист наматывает пять тысяч за семнадцать дней, а назначено через ${taxiDays}`);

  const closedGarage = await closeJob(await seedJob(client.customerId, garage.vehicleId, 40_000), 40_000);
  assert.equal(closedGarage.status, 200, JSON.stringify(closedGarage.body));
  const [garageReminder] = await remindersOf(garage.vehicleId);
  const garageDays = daysUntil(garageReminder.scheduledAt);
  // По километрам дачная машина приехала бы через тринадцать лет. Масло стареет
  // и в гараже, поэтому её зовут по сроку — примерно через год.
  assert.ok(garageDays > 300 && garageDays < 400,
    `малоезжую машину зовут по календарю — примерно через год, а назначено через ${garageDays} дней`);
});

test("напоминание: в расчётный день планировщик отправляет его клиенту в WhatsApp", async () => {
  // Ради этого сообщения всё и делается: не ушло — клиент не вернулся.
  resetSentMessages();
  const client = await seedCustomer();
  const car = await seedVehicle(client.customerId, { dailyKm: 50, mileageKm: 60_000 });
  const closed = await closeJob(await seedJob(client.customerId, car.vehicleId, 60_000), 65_000);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const [reminder] = await remindersOf(car.vehicleId);

  // Раньше срока клиента не дёргают.
  await runScheduler();
  assert.equal(await statusOf(reminder.id), "scheduled", "до расчётного дня напоминание лежит в очереди");
  assert.equal(remindersSentTo(client.phone).length, 0, "писать «пора менять» через неделю после замены нельзя");

  // Наступил расчётный день.
  await makeDue(reminder.id);
  const report = await runScheduler();
  assert.ok(Number(report.sent) >= 1, `в день Х сообщение должно уйти, отчёт: ${JSON.stringify(report)}`);
  assert.equal(await statusOf(reminder.id), "sent", "отправленное помечается отправленным — иначе завтра уйдёт второе");

  const messages = remindersSentTo(client.phone);
  assert.equal(messages.length, 1, "клиент получает ровно одно напоминание");
  assert.match(messages[0], new RegExp(car.plate), "в тексте — госномер его машины");
  assert.match(messages[0], /70\s?000 км/, "в тексте — пробег, к которому он подъехал");
});

test("напоминание: одному клиенту за запуск уходит одно сообщение, второе ждёт следующей ночи", async () => {
  // У человека две машины, сроки по ним подходят в одни и те же дни. Три
  // одинаковых сообщения подряд читаются как рассылка: за такое жалуются и
  // блокируют номер сервиса.
  resetSentMessages();
  const client = await seedCustomer();
  const first = await seedVehicle(client.customerId, { dailyKm: 50, mileageKm: 60_000 });
  const second = await seedVehicle(client.customerId, { dailyKm: 50, mileageKm: 90_000 });
  assert.equal((await closeJob(await seedJob(client.customerId, first.vehicleId, 60_000), 65_000)).status, 200);
  assert.equal((await closeJob(await seedJob(client.customerId, second.vehicleId, 90_000), 95_000)).status, 200);

  const firstReminder = (await remindersOf(first.vehicleId))[0];
  const secondReminder = (await remindersOf(second.vehicleId))[0];
  await makeDue(firstReminder.id);
  await makeDue(secondReminder.id);

  await runScheduler();
  const afterFirstNight = [await statusOf(firstReminder.id), await statusOf(secondReminder.id)].sort();
  // Какая из двух машин окажется первой — дело очереди, важно соотношение.
  assert.deepEqual(afterFirstNight, ["ready", "sent"],
    `за один запуск уходит одно напоминание, второе остаётся в очереди, а получилось ${afterFirstNight.join(" + ")}`);
  assert.equal(remindersSentTo(client.phone).length, 1, "два сообщения подряд одному человеку — это уже рассылка");

  // Следующая ночь добирает хвост очереди.
  await runScheduler();
  assert.equal(await statusOf(firstReminder.id), "sent");
  assert.equal(await statusOf(secondReminder.id), "sent", "отложенное напоминание не теряется");
  const messages = remindersSentTo(client.phone);
  assert.equal(messages.length, 2);
  assert.deepEqual(
    [messages.some((text) => text.includes(first.plate)), messages.some((text) => text.includes(second.plate))],
    [true, true],
    "за две ночи клиент узнал про обе свои машины",
  );
});

test("напоминание: новая замена снимает старое — «пора менять» сразу после замены клиенту не уходит", async () => {
  // Человек приехал сам, не дожидаясь смс. Если старое напоминание останется в
  // очереди, он получит «пора менять масло» на выезде с подъёмника.
  resetSentMessages();
  const client = await seedCustomer();
  const car = await seedVehicle(client.customerId, { dailyKm: 50, mileageKm: 60_000 });
  assert.equal((await closeJob(await seedJob(client.customerId, car.vehicleId, 60_000), 65_000)).status, 200);
  const [previous] = await remindersOf(car.vehicleId);
  await makeDue(previous.id);

  // Вторая замена того же масла на той же машине.
  const repeat = await closeJob(await seedJob(client.customerId, car.vehicleId, 65_000), 69_000);
  assert.equal(repeat.status, 200, JSON.stringify(repeat.body));

  const reminders = await remindersOf(car.vehicleId);
  assert.equal(reminders.length, 2, "на каждую замену — своё напоминание");
  assert.equal(await statusOf(previous.id), "cancelled", "напоминание от прошлой замены должно сняться само");
  const fresh = reminders.find((row) => row.id !== previous.id)!;
  assert.equal(fresh.status, "scheduled");
  assert.equal(Number(fresh.targetMileageKm), 69_000 + SERVICE_INTERVAL_KM.engine, "новый срок считается от свежего пробега");
  assert.ok(daysUntil(fresh.scheduledAt) > 1, "свежее напоминание назначено на будущее, а не на сегодня");

  await runScheduler();
  assert.equal(remindersSentTo(client.phone).length, 0,
    "клиенту, который только что был на замене, «пора менять» писать нельзя");
});

test("напоминание: проданную машину прежнему владельцу не напоминают", async () => {
  // Машину продали, карточку переоформили. Если напоминание останется за
  // старым владельцем, он получит смс про чужую машину — с госномером и
  // пробегом, которых он уже не знает.
  resetSentMessages();
  const seller = await seedCustomer({ name: "Болат Прежний" });
  const car = await seedVehicle(seller.customerId, { dailyKm: 50, mileageKm: 60_000 });
  assert.equal((await closeJob(await seedJob(seller.customerId, car.vehicleId, 60_000), 65_000)).status, 200);
  const [reminder] = await remindersOf(car.vehicleId);
  await makeDue(reminder.id);

  const buyerPhone = "+7 708 611 22 33";
  const transferred = await call(transferRoute.POST, request("/api/manager/vehicle-transfer", {
    cookie: managerCookie,
    body: { vehicleId: car.vehicleId, phone: buyerPhone, name: "Ержан Новый" },
  }));
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body));

  const owner = await db.prepare("SELECT customer_id AS customerId FROM vehicles WHERE id = ?")
    .get<{ customerId: number }>(car.vehicleId);
  assert.notEqual(Number(owner?.customerId), seller.customerId, "машина числится за новым владельцем");
  assert.equal(await statusOf(reminder.id), "cancelled", "напоминание прежнему владельцу должно сняться при передаче машины");

  await runScheduler();
  assert.equal(remindersSentTo(seller.phone).length, 0, "прежнему владельцу про проданную машину не пишут");
  assert.equal(remindersSentTo("+77086112233").length, 0,
    "новому владельцу тоже нечего напоминать — он у нас ещё не обслуживался");
});

// ───────────────────────── поиск клиентов на стойке ─────────────────────────

test("поиск: клиент находится по телефону в любом написании — +7 707…, 8707…, 707…", async () => {
  // Клиент диктует номер как привык, а в базе он записан как его записали.
  // Не нашли — менеджер заводит второго такого же, и история визитов
  // раскалывается надвое.
  const client = await seedCustomer({ name: "Асхат Телефонов", phone: "+7 707 764 55 12" });
  await seedVehicle(client.customerId, { dailyKm: 40, mileageKm: 30_000 });

  for (const typed of ["+77077645512", "87077645512", "7077645512", "+7 707 764 55 12"]) {
    const found = await searchCustomers(typed);
    assert.equal(found.status, 200, JSON.stringify(found.body));
    const ids = (found.body.customers as Array<{ id: number }>).map((row) => Number(row.id));
    assert.ok(ids.includes(client.customerId), `по «${typed}» клиент не нашёлся: ${JSON.stringify(found.body.customers)}`);
  }

  // Одна буква совпадает с половиной базы — поиск ждёт, пока наберут больше.
  const tooShort = await searchCustomers("7");
  assert.equal(tooShort.status, 200);
  assert.deepEqual(tooShort.body.customers, [], "по одному символу стойку не грузим");
});

test("поиск: клиент находится по VIN целиком и по последним знакам", async () => {
  // VIN менеджер списывает со стекла или из техпаспорта — чаще всего хвост.
  const client = await seedCustomer({ name: "Ерлан Виннов" });
  const car = await seedVehicle(client.customerId, { dailyKm: 40, mileageKm: 20_000, vin: "JTMHV05J204124880" });

  const whole = await searchCustomers(car.vin);
  assert.equal(whole.status, 200, JSON.stringify(whole.body));
  assert.deepEqual((whole.body.customers as Array<{ id: number }>).map((row) => Number(row.id)), [client.customerId]);

  const tail = await searchCustomers("204124880");
  assert.equal(tail.status, 200);
  assert.ok((tail.body.customers as Array<{ id: number }>).some((row) => Number(row.id) === client.customerId),
    `по хвосту VIN клиент не нашёлся: ${JSON.stringify(tail.body.customers)}`);

  // Регистр на стекле не читается — ищем и строчными.
  const lower = await searchCustomers(car.vin.toLowerCase());
  assert.ok((lower.body.customers as Array<{ id: number }>).some((row) => Number(row.id) === client.customerId),
    "VIN строчными буквами должен находиться так же");
});

test("поиск: клиент находится по госномеру и по имени", async () => {
  // Госномер видно с порога, имя звучит в разговоре — это два самых частых
  // способа опознать человека, который уже стоит у стойки.
  const client = await seedCustomer({ name: "Мадина Курманбекова" });
  const car = await seedVehicle(client.customerId, { dailyKm: 40, mileageKm: 15_000, plate: "555 KZA 02" });

  for (const typed of [car.plate, "555KZA02", "555 kza 02"]) {
    const found = await searchCustomers(typed);
    assert.equal(found.status, 200, JSON.stringify(found.body));
    assert.ok((found.body.customers as Array<{ id: number }>).some((row) => Number(row.id) === client.customerId),
      `по госномеру «${typed}» клиент не нашёлся: ${JSON.stringify(found.body.customers)}`);
    const hit = (found.body.customers as Array<{ id: number; plates: string[] }>).find((row) => Number(row.id) === client.customerId)!;
    assert.deepEqual(hit.plates, [car.plate], "в строке результата виден госномер — по нему менеджер и узнаёт машину");
  }

  for (const typed of ["Курманбекова", "курманбекова", "Мадина"]) {
    const found = await searchCustomers(typed);
    assert.ok((found.body.customers as Array<{ id: number }>).some((row) => Number(row.id) === client.customerId),
      `по имени «${typed}» клиент не нашёлся: ${JSON.stringify(found.body.customers)}`);
  }
});

test("поиск: в карточке клиента видны его машины и история визитов — дата, что делали, какое масло, механик", async () => {
  // На этот вопрос менеджер отвечает по телефону: «что вам меняли в прошлый
  // раз». Без истории он отправляет человека вспоминать самому.
  const client = await seedCustomer({ name: "Санжар Историев" });
  const car = await seedVehicle(client.customerId, { dailyKm: 45, mileageKm: 60_000, plate: "808 HST 02" });
  const job = await seedJob(client.customerId, car.vehicleId, 60_000);
  const closed = await closeJob(job, 65_000, 4_100);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));

  const card = await openCard(client.customerId);
  assert.equal(card.status, 200, JSON.stringify(card.body));
  const customer = card.body.customer as {
    id: number; name: string; phone: string;
    vehicles: Array<{ id: number; vin: string; plate: string; make: string; model: string; mileageKm: number; visits: Array<Record<string, unknown>> }>;
  };
  assert.equal(Number(customer.id), client.customerId);
  assert.equal(customer.name, "Санжар Историев");
  assert.equal(customer.vehicles.length, 1, "в карточке — все машины клиента");

  const [vehicle] = customer.vehicles;
  assert.equal(vehicle.plate, car.plate);
  assert.equal(vehicle.vin, car.vin);
  assert.equal(Number(vehicle.mileageKm), 65_000, "пробег в карточке — тот, что механик сверил на замене");
  assert.equal(vehicle.visits.length, 1, "визит попал в историю");

  const [visit] = vehicle.visits as Array<{
    status: string; date: string | null; scopeLabel: string; mileageKm: number; mechanicName: string;
    amountTiyn: number | null; items: Array<{ systemLabel: string; productName: string; volumeMl: number; nextServiceKm: number | null }>;
  }>;
  assert.equal(visit.status, "completed");
  const completedAt = await db.prepare("SELECT completed_at AS completedAt FROM service_jobs WHERE id = ?")
    .get<{ completedAt: string }>(job.jobId);
  assert.ok(visit.date, "у визита должна быть дата — иначе история не читается");
  assert.equal(String(visit.date).slice(0, 10), String(completedAt?.completedAt).slice(0, 10), "дата визита — день закрытия работы");
  assert.equal(visit.scopeLabel, "Масло двигателя", "видно, что именно делали");
  assert.equal(Number(visit.mileageKm), 65_000);
  assert.equal(visit.mechanicName, "Данияр Тестов", "видно, кто делал — с этого начинается разбор рекламации");
  assert.equal(Number(visit.amountTiyn), job.amountTiyn);
  assert.equal(visit.items.length, 1);
  assert.equal(visit.items[0].productName, "Ravenol VMP 5W-30", "видно, какое масло залили");
  assert.equal(visit.items[0].systemLabel, "Двигатель");
  assert.equal(Number(visit.items[0].volumeMl), 4_100, "видно, сколько залили");
  assert.equal(Number(visit.items[0].nextServiceKm), 65_000 + SERVICE_INTERVAL_KM.engine, "видно, когда следующая замена");
});

test("поиск: механику раздел «Клиенты» закрыт, менеджеру и владельцу — открыт", async () => {
  // В карточке лежат телефоны, VIN и вся история сервиса. Механику для его
  // работы хватает QR: телефонная база клиентов ему не нужна и не должна
  // уехать вместе с ним, когда он уволится.
  const client = await seedCustomer({ name: "Айнур Доступова" });
  await seedVehicle(client.customerId, { dailyKm: 30, mileageKm: 10_000 });

  const anonymousSearch = await searchCustomers("Доступова", null);
  assert.equal(anonymousSearch.status, 401, "без входа сотрудника клиентскую базу не отдают");
  const anonymousCard = await openCard(client.customerId, null);
  assert.equal(anonymousCard.status, 401);

  const mechanicSearch = await searchCustomers("Доступова", mechanicCookie);
  assert.equal(mechanicSearch.status, 401, `механик не должен искать клиентов: ${JSON.stringify(mechanicSearch.body)}`);
  assert.equal(mechanicSearch.body.customers, undefined, "в отказе не должно быть ни одной карточки");
  const mechanicCard = await openCard(client.customerId, mechanicCookie);
  assert.equal(mechanicCard.status, 401, "и карточку по прямой ссылке механик открыть не может");
  assert.equal(mechanicCard.body.customer, undefined);

  const managerSearch = await searchCustomers("Доступова", managerCookie);
  assert.equal(managerSearch.status, 200);
  assert.ok((managerSearch.body.customers as Array<{ id: number }>).some((row) => Number(row.id) === client.customerId));
  const ownerCard = await openCard(client.customerId, ownerCookie);
  assert.equal(ownerCard.status, 200, "владелец видит то же, что менеджер");
  assert.equal(Number((ownerCard.body.customer as { id: number }).id), client.customerId);
});

test("поиск: выдача обрезана двадцатью карточками, а ИИН клиента целиком наружу не уходит", async () => {
  // Однофамильцев в базе десятки: без предела стойка тянула бы всю базу на
  // каждое нажатие клавиши. А ИИН — документ: менеджеру для сверки хватает
  // хвоста, целиком он не нужен ни на экране, ни в ответе сервера.
  const surname = "Тестбеков";
  for (let index = 1; index <= 22; index += 1) {
    await seedCustomer({ name: `${surname} Клиент ${index}` });
  }
  const found = await searchCustomers(surname);
  assert.equal(found.status, 200, JSON.stringify(found.body));
  const hits = found.body.customers as Array<{ id: number }>;
  assert.equal(Number(found.body.limit), 20, "маршрут сам говорит, каким пределом обрезал выдачу");
  assert.equal(hits.length, 20, `по однофамильцам отдаётся не больше двадцати карточек, а пришло ${hits.length}`);

  const client = await seedCustomer({ name: "Гульнара Иинова" });
  const iin = "880101300123";
  await db.prepare(`INSERT INTO client_accounts (iin, password_hash, name, phone, customer_id)
    VALUES (?, 'not-a-real-hash', ?, ?, ?)`).run(iin, client.name, client.phone, client.customerId);

  const card = await openCard(client.customerId);
  assert.equal(card.status, 200, JSON.stringify(card.body));
  const customer = card.body.customer as { hasCabinet: boolean; iinTail: string };
  assert.equal(customer.hasCabinet, true, "менеджер должен видеть, что кабинет уже заведён");
  assert.equal(customer.iinTail, "0123", "для сверки удостоверения хватает последних четырёх цифр");
  assert.ok(!JSON.stringify(card.body).includes(iin), "ИИН целиком не должен уезжать на экран стойки");
});
