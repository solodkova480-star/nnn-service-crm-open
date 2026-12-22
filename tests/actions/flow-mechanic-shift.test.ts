import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Путь механика целиком — так, как он идёт в цеху каждый день.
 *
 * Владелец завёл человека с логином и паролем → механик вошёл → менеджер
 * открыл ему смену и оформил заказ → механик отсканировал QR задания, увидел
 * машину и что заливать → закрыл работу с фактическим объёмом → масло ушло со
 * склада, начисление записано, клиенту уехала карточка → менеджер видит
 * выработку в табеле и закрывает смену.
 *
 * Каждое звено здесь — настоящий обработчик маршрута на настоящей SQLite-базе
 * со всей схемой. Наружу не уходит ничего: WhatsApp подменён заглушкой,
 * которая запоминает отправленное, а внешний подбор автомобиля отвечает
 * «источник недоступен» — приёмка идёт по ветке ручного выбора масла, как в
 * цеху при упавшем справочнике.
 *
 * Сессии сотрудников настоящие: механик получает куку через /api/staff/login и
 * дальше ходит с ней, как со своего телефона. Каждый тест заводит себе своего
 * механика, клиента, машину и бочку, поэтому порядок выполнения на результат
 * не влияет и чужие остатки ничего не маскируют.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-flow-mechanic-")), "flow-mechanic.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-mechanic-flow-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-flow-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-flow-pin-0123456789";
// Никаких обходов входа, никакого боевого Postgres и никаких механиков из
// переменных окружения: механик входит только тем логином, который завёл
// владелец, — иначе тест проверял бы не тот путь, по которому живёт сервис.
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;
delete process.env.MECHANIC_ACCOUNTS_JSON;
delete process.env.MECHANIC_ACCESS_PIN;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
// Приёмка перепроверяет машину по внешним справочникам (jsfilter.jp и другие).
// Тест в сеть не ходит: источник «недоступен», масло сохраняется как ручной выбор.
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
    // Маршрут входа тянет соседний модуль без расширения (./account-throttle).
    // Сборщик Next такое дописывает сам, запуск через Node — нет, и без этой
    // подстановки вход сотрудника вообще нельзя было бы проверить тестом.
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier) && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (fs.existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { ensureEmployeeSchema } = await import("../../src/lib/employees.server.ts");
const { closedShiftStats, ensureShiftSchema, shiftStartedAt, startOfServiceDay } = await import("../../src/lib/mechanic-shifts.server.ts");
const { SERVICE_INTERVAL_KM } = await import("../../src/lib/mileage-reminders.ts");
const { sentMessages, resetSentMessages } = await import("../fixtures/wappi-stub.ts");
const employeesRoute = await import("../../src/app/api/owner/employees/route.ts");
const loginRoute = await import("../../src/app/api/staff/login/route.ts");
const shiftsRoute = await import("../../src/app/api/manager/shifts/route.ts");
const bootstrapRoute = await import("../../src/app/api/manager/bootstrap/route.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const mechanicShiftRoute = await import("../../src/app/api/mechanic/shift/route.ts");
const jobTokenRoute = await import("../../src/app/api/manager/job-token/route.ts");
const jobReassignRoute = await import("../../src/app/api/manager/job-reassign/route.ts");

const db = getDb();
// Колонки учётной записи (логин, пароль) и таблица смен добавляются на лету
// самими маршрутами. Тест местами смотрит в базу напрямую, поэтому дожидаемся
// их до первого запроса.
await ensureEmployeeSchema(db);
await ensureShiftSchema(db);

// ───────────────────────── вспомогательное ─────────────────────────

/** Ответ маршрута в тестах: разбираем JSON как есть, поля проверяем утверждениями. */
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;
type RouteResult = { status: number; body: JsonBody; response: Response | null };

function request(url: string, options: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
  });
}

/**
 * Вызов обработчика так, как его видит экран: статус и JSON-тело. Если
 * обработчик упал исключением — в бою это пустая пятисотка и надпись «ответ
 * сервера 500» у механика под подъёмником. Такой исход фиксируем как 500, а не
 * роняем весь файл.
 */
async function call(handler: (request: Request) => Promise<Response>, req: Request): Promise<RouteResult> {
  try {
    const response = await handler(req);
    const body = await response.clone().json().catch(() => ({}));
    return { status: response.status, body, response };
  } catch (error) {
    return { status: 500, body: { error: `обработчик упал исключением: ${error instanceof Error ? error.message : String(error)}` }, response: null };
  }
}

const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;

let sequence = 0;

/** Кука сессии из ответа входа — ровно та, что уедет в браузер механика. */
function sessionCookieFrom(response: Response | null): string {
  if (!response) return "";
  const raw = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""];
  for (const entry of raw) {
    const pair = String(entry).split(";")[0]?.trim() ?? "";
    if (pair.split("=")[0] === STAFF_COOKIE_NAME) return pair;
  }
  return "";
}

type Mechanic = { id: number; name: string; login: string; password: string; phone: string };

/**
 * Владелец заводит механика своей кнопкой — с логином и паролем, как в панели.
 * Логин латиницей: панель не принимает кириллический, и заводить механика
 * «как получится» тест не должен.
 */
async function hireMechanic(shortName: string, slug: string): Promise<Mechanic> {
  sequence += 1;
  const name = `${shortName} Тестов`;
  const login = `${slug}.flow${sequence}`;
  const password = `flow-pass-${sequence}-2026`;
  const phone = `+7705${String(4_000_000 + sequence).padStart(7, "0")}`;
  const created = await call(employeesRoute.POST, request("/api/owner/employees", {
    cookie: ownerCookie, body: { name, phone, login, password },
  }));
  assert.equal(created.status, 201, `механик не завёлся: ${JSON.stringify(created.body)}`);
  return { id: Number(created.body.mechanic.id), name, login, password, phone };
}

/** Вход механика логином и паролем. Адрес у каждого свой — счётчик попыток общий на адрес. */
async function loginMechanic(login: string, password: string): Promise<RouteResult & { cookie: string }> {
  sequence += 1;
  const result = await call(loginRoute.POST, request("/api/staff/login", {
    body: { role: "mechanic", login, password },
    headers: { "x-real-ip": `10.20.${Math.floor(sequence / 250) % 250}.${sequence % 250}` },
  }));
  return { ...result, cookie: sessionCookieFrom(result.response) };
}

type CarIdentity = { vin: string; plate: string; phone: string; customerName: string };

/**
 * Данные машины для приёмки. VIN у соседних заказов разведён на три правки:
 * приёмка считает номера, отличающиеся меньше, опечаткой и просит подтвердить
 * «это точно другая машина» — тест не должен спотыкаться об эту защиту.
 */
function newCar(): CarIdentity {
  sequence += 1;
  const tag = String(sequence).padStart(3, "0");
  return {
    vin: `FLOW${tag}A${tag}B${tag}`,
    plate: `${300 + sequence} FLW 02`,
    phone: `+7702${String(3_000_000 + sequence).padStart(7, "0")}`,
    customerName: `Клиент Потока ${tag}`,
  };
}

/** Своё масло и своя бочка на каждый заказ: чужие остатки не должны прятать недолив. */
async function seedOil(remainingMl = 20_000): Promise<{ productId: number; containerId: number }> {
  sequence += 1;
  const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
    VALUES (?, '5W-30', 'API SP', 350000)`).run(`Ravenol Flow ${sequence}`)).lastInsertRowid);
  const containerId = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, opened_at)
    VALUES (?, ?, 20000, ?, 'open', CURRENT_TIMESTAMP)`).run(productId, `BARREL-FLOW-${sequence}`, remainingMl)).lastInsertRowid);
  return { productId, containerId };
}

type PlacedOrder = {
  status: number;
  body: JsonBody;
  car: CarIdentity;
  productId: number;
  containerId: number;
  expectedVolumeMl: number;
  mileageKm: number;
};

/** Приёмка менеджера: клиент, машина, оплата, назначенный механик и QR задания. */
async function placeOrder(options: {
  /** Пусто — обычная приёмка: заказ оформляется без механика, его заберёт тот, кто отсканирует QR. */
  mechanicId?: number;
  car?: CarIdentity;
  oil?: { productId: number; containerId: number };
  expectedVolumeMl?: number;
  mileageKm?: number;
  cookie?: string;
}): Promise<PlacedOrder> {
  const car = options.car ?? newCar();
  const oil = options.oil ?? await seedOil();
  const expectedVolumeMl = options.expectedVolumeMl ?? 4_000;
  const mileageKm = options.mileageKm ?? 64_000;
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    cookie: options.cookie ?? managerCookie,
    body: {
      name: car.customerName,
      phone: car.phone,
      vin: car.vin,
      plate: car.plate,
      make: "Toyota",
      model: "Camry",
      year: 2019,
      color: "белый",
      initialMileageKm: mileageKm,
      estimatedDailyKm: 60,
      withoutDocument: true,
      ...(options.mechanicId ? { mechanicId: options.mechanicId } : {}),
      serviceScope: "engine",
      amountKzt: 18_000,
      paymentMethod: "cash",
      items: [{ system: "engine", productId: oil.productId, expectedVolumeMl }],
    },
  }));
  return { status: result.status, body: result.body, car, ...oil, expectedVolumeMl, mileageKm };
}

const consume = (token: string, cookie: string) =>
  call(consumeRoute.POST, request("/api/mechanic/consume", { cookie, body: { token } }));

const completeJob = (cookie: string, body: unknown) =>
  call(completeJobRoute.POST, request("/api/mechanic/complete-job", { cookie, body }));

const shiftsTable = (cookie = managerCookie) => call(shiftsRoute.GET, request("/api/manager/shifts", { cookie }));

const shiftAction = (mechanicId: number, action: "open" | "close", cookie = managerCookie) =>
  call(shiftsRoute.POST, request("/api/manager/shifts", { cookie, body: { mechanicId, action } }));

function rowFor(table: RouteResult, mechanicId: number): JsonBody {
  const row = (table.body.mechanics as JsonBody[]).find((entry) => Number(entry.mechanicId) === mechanicId);
  assert.ok(row, `механик ${mechanicId} не найден в табеле`);
  return row as JsonBody;
}

async function containerRemaining(containerId: number): Promise<number> {
  return Number((await db.prepare("SELECT remaining_ml AS remaining FROM containers WHERE id = ?")
    .get<{ remaining: number }>(containerId))?.remaining);
}

async function jobStatus(jobId: number): Promise<string> {
  return String((await db.prepare("SELECT status FROM service_jobs WHERE id = ?").get<{ status: string }>(jobId))?.status);
}

/** Полный проход одной машины: отсканировать QR и закрыть работу нормативным объёмом. */
async function runJob(mechanic: { cookie: string }, order: PlacedOrder, mileageKm: number): Promise<RouteResult> {
  const opened = await consume(String(order.body.token), mechanic.cookie);
  assert.equal(opened.status, 200, `QR не открылся: ${JSON.stringify(opened.body)}`);
  const item = (opened.body.job.items as JsonBody[])[0];
  return completeJob(mechanic.cookie, {
    token: order.body.token,
    jobId: Number(order.body.jobId),
    mileageKm,
    items: [{ itemId: Number(item.id), actualVolumeMl: order.expectedVolumeMl }],
  });
}

// ───────────────────────── сквозной путь механика ─────────────────────────

test("путь механика: владелец завёл → механик вошёл → смена открыта → QR отсканирован → работа закрыта → выработка в табеле", async () => {
  resetSentMessages();
  const mechanic = await hireMechanic("Данияр", "daniyar");

  // 1. Механик входит своим логином — до этого он в системе просто фамилия.
  const login = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.role, "mechanic");
  assert.equal(Number(login.body.employeeId), mechanic.id, "сессия выдана именно этому человеку — по ней считается его выработка");
  assert.equal(login.body.employeeName, mechanic.name, "механик видит на экране своё имя, а не чужое");
  assert.ok(login.cookie, "без куки сессии телефон механика дальше никуда не попадёт");

  // 2. Менеджер открывает ему смену.
  const opened = await shiftAction(mechanic.id, "open");
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const shiftId = Number(opened.body.shift.id);
  assert.ok(shiftId > 0);
  assert.equal(opened.body.shift.stats.jobs, 0, "смена начинается с нуля");

  // 3. Менеджер оформляет заказ и назначает работу этому механику.
  const order = await placeOrder({ mechanicId: mechanic.id, mileageKm: 64_000 });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  assert.equal(order.body.mechanicName, mechanic.name, "в заказе — назначенный механик");
  assert.ok(String(order.body.token).length >= 20, "QR задания выдан");
  const jobId = Number(order.body.jobId);

  // 4. Механик сканирует QR: видит машину, что заливать и сколько.
  const scanned = await consume(String(order.body.token), login.cookie);
  assert.equal(scanned.status, 200, JSON.stringify(scanned.body));
  assert.equal(scanned.body.status, "job_authorized");
  const job = scanned.body.job as JsonBody;
  assert.equal(Number(job.jobId), jobId);
  assert.equal(job.status, "in_progress", "сканирование переводит работу в «в работе» — менеджер видит это в очереди");
  assert.equal(job.resumed, false, "это первое сканирование");
  assert.equal(job.plate, order.car.plate, "механик сверяет госномер с машиной на подъёмнике");
  assert.equal(job.make, "Toyota");
  assert.equal(job.customerName, order.car.customerName);
  assert.equal(job.mechanicName, mechanic.name);
  assert.equal(Number(job.mileageKm), 64_000, "пробег с приёмки — от него механик отталкивается");
  assert.equal(job.canOverrideVolume, false, "механик не вправе отклоняться от норматива сам");
  const items = job.items as JsonBody[];
  assert.equal(items.length, 1, "одна позиция: двигатель");
  assert.equal(Number(items[0].expectedVolumeMl), 4_000, "сколько лить");
  assert.ok(String(items[0].productName).length > 0, "какое масло лить");
  assert.ok(String(items[0].containerCode).length > 0, "из какой бочки лить");
  assert.equal(await jobStatus(jobId), "in_progress");

  // 5. Механик закрывает работу фактическим объёмом.
  const finished = await completeJob(login.cookie, {
    token: order.body.token,
    jobId,
    mileageKm: 64_500,
    items: [{ itemId: Number(items[0].id), actualVolumeMl: 4_000 }],
  });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(finished.body.status, "completed");
  assert.equal(finished.body.mileageKm, 64_500);
  assert.equal(finished.body.nextServiceKm, 64_500 + SERVICE_INTERVAL_KM.engine, "срок следующей замены — пробег плюс интервал");
  assert.equal(finished.body.whatsapp?.sent, true, "клиенту ушла карточка работы");
  assert.equal(await jobStatus(jobId), "completed");

  // Масло списано со склада ровно один раз и ровно столько, сколько залили.
  assert.equal(await containerRemaining(order.containerId), 20_000 - 4_000, "остаток бочки уменьшился на залитое");
  const movements = await db.prepare("SELECT type, delta_ml AS deltaMl FROM stock_movements WHERE job_id = ?")
    .all<{ type: string; deltaMl: number }>(jobId);
  assert.equal(movements.length, 1, "одно движение по складу на одну заливку");
  assert.equal(movements[0].type, "service");
  assert.equal(Number(movements[0].deltaMl), -4_000);

  // Начисление — назначенному механику, а не тому, кто оформлял заказ.
  const earning = await db.prepare("SELECT employee_id AS employeeId, amount_tiyn AS amountTiyn FROM service_job_earnings WHERE job_id = ?")
    .get<{ employeeId: number; amountTiyn: number }>(jobId);
  assert.equal(Number(earning?.employeeId), mechanic.id);
  assert.equal(Number(earning?.amountTiyn), 300_000, "ставка по умолчанию за одну позицию");

  // Клиенту ушло сообщение про его машину, а не про соседнюю.
  const message = sentMessages.find((entry) => entry.phone === order.car.phone.replace(/\s/g, ""));
  assert.ok(message, "карточка ушла клиенту этой работы");
  assert.ok(message!.message.includes(order.car.plate), "в тексте — госномер машины");

  // 6. Менеджер видит выработку механика за смену.
  const table = await shiftsTable();
  assert.equal(table.status, 200, JSON.stringify(table.body));
  const row = rowFor(table, mechanic.id);
  assert.equal(row.name, mechanic.name);
  assert.equal(row.onShift, true);
  assert.equal(Number(row.shiftId), shiftId);
  assert.equal(row.shift?.jobs, 1, "работа попала в выработку текущей смены");
  assert.equal(row.shift?.vehicles, 1);
  assert.equal(row.shift?.engineChanges, 1);
  assert.equal(row.shift?.litres, 4, "четыре литра — столько же, сколько ушло из бочки");
  assert.equal(row.shift?.earningsTiyn, 300_000);

  // 7. Менеджер закрывает смену — итог совпадает с тем, что было в табеле.
  const closed = await shiftAction(mechanic.id, "close");
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(Number(closed.body.shift.id), shiftId);
  assert.ok(closed.body.shift.endedAt, "у закрытой смены есть время окончания");
  assert.equal(closed.body.shift.stats.jobs, 1);
  assert.equal(closed.body.shift.stats.litres, 4);
  assert.equal(closed.body.shift.stats.earningsTiyn, 300_000);

  const afterClose = rowFor(await shiftsTable(), mechanic.id);
  assert.equal(afterClose.onShift, false, "после закрытия смены механик не числится в цеху");
  assert.equal(afterClose.shiftId, null);
});

test("вход: логин механика не зависит от регистра — Caps Lock у подъёмника не должен отбивать смену", async () => {
  // Логин печатают на телефоне в перчатках. Владелец завёл «данияр.flow», а
  // механик набрал с большой буквы — если это другой человек для системы, он
  // стоит у машины и не может открыть задание.
  const mechanic = await hireMechanic("Ержан", "yerzhan");
  const shouted = await loginMechanic(mechanic.login.toUpperCase(), mechanic.password);
  assert.equal(shouted.status, 200, JSON.stringify(shouted.body));
  assert.equal(Number(shouted.body.employeeId), mechanic.id);

  // Пароль — наоборот, точный: чужой регистр пароля внутрь не пускает.
  const wrongPassword = await loginMechanic(mechanic.login, mechanic.password.toUpperCase());
  assert.equal(wrongPassword.status, 401, "пароль сверяется как есть, без поблажек");
  assert.equal(wrongPassword.cookie, "", "неудачный вход не выдаёт сессию");
});

test("QR задания показывает прошлую замену этой машины — механику есть от чего отсчитывать пробег", async () => {
  // Без прошлой замены на экране механик не поймает ни скрученный одометр, ни
  // клиента, приехавшего через тысячу километров «по гарантии».
  const mechanic = await hireMechanic("Бекзат", "bekzat");
  const login = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  const first = await placeOrder({ mechanicId: mechanic.id, mileageKm: 64_000 });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const firstDone = await runJob(login, first, 65_000);
  assert.equal(firstDone.status, 200, JSON.stringify(firstDone.body));

  // Через полгода та же машина приезжает снова — тот же VIN, тот же клиент.
  const second = await placeOrder({ mechanicId: mechanic.id, car: first.car, mileageKm: 70_000 });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const scanned = await consume(String(second.body.token), login.cookie);
  assert.equal(scanned.status, 200, JSON.stringify(scanned.body));
  const job = scanned.body.job as JsonBody;

  const previous = job.previousService as JsonBody | null;
  assert.ok(previous, "прошлая замена этой машины должна быть на экране");
  assert.equal(Number(previous!.mileageKm), 65_000, "на каком пробеге меняли в прошлый раз");
  assert.ok(String(previous!.productName).length > 0, "и чем меняли");
  assert.equal(previous!.mechanicName, mechanic.name, "и кто менял — с этого человека спрос по гарантии");
  assert.equal(Number(job.lastVerifiedMileage), 65_000, "последний сверённый механиком пробег — нижняя граница одометра");
  assert.equal(Number(job.mileageKm), 70_000, "а это цифра с сегодняшней приёмки");
});

// ───────────────────────── двое в цеху одновременно ─────────────────────────

test("двое механиков на одной смене: выработка каждого считается отдельно и не смешивается", async () => {
  // В цеху два подъёмника. Если табель сложит их работу в одну строку или
  // отдаст чужие литры, зарплата считается по выдуманным числам.
  const first = await hireMechanic("Асхат", "askhat");
  const second = await hireMechanic("Мадияр", "madiyar");
  const firstLogin = await loginMechanic(first.login, first.password);
  const secondLogin = await loginMechanic(second.login, second.password);
  assert.equal(firstLogin.status, 200, JSON.stringify(firstLogin.body));
  assert.equal(secondLogin.status, 200, JSON.stringify(secondLogin.body));

  assert.equal((await shiftAction(first.id, "open")).status, 200);
  assert.equal((await shiftAction(second.id, "open")).status, 200);

  // Разные объёмы: подмена выработки сразу видна по литрам.
  const firstOrder = await placeOrder({ mechanicId: first.id, expectedVolumeMl: 4_000, mileageKm: 50_000 });
  const secondOrder = await placeOrder({ mechanicId: second.id, expectedVolumeMl: 3_500, mileageKm: 80_000 });
  assert.equal(firstOrder.status, 201, JSON.stringify(firstOrder.body));
  assert.equal(secondOrder.status, 201, JSON.stringify(secondOrder.body));

  const firstDone = await runJob(firstLogin, firstOrder, 50_400);
  const secondDone = await runJob(secondLogin, secondOrder, 80_600);
  assert.equal(firstDone.status, 200, JSON.stringify(firstDone.body));
  assert.equal(secondDone.status, 200, JSON.stringify(secondDone.body));

  const table = await shiftsTable();
  const firstRow = rowFor(table, first.id);
  const secondRow = rowFor(table, second.id);

  assert.equal(firstRow.onShift, true);
  assert.equal(secondRow.onShift, true);
  assert.notEqual(Number(firstRow.shiftId), Number(secondRow.shiftId), "смены у них разные");

  assert.equal(firstRow.shift?.jobs, 1);
  assert.equal(firstRow.shift?.litres, 4, "первому — его четыре литра");
  assert.equal(firstRow.shift?.earningsTiyn, 300_000);
  assert.equal(secondRow.shift?.jobs, 1);
  assert.equal(secondRow.shift?.litres, 3.5, "второму — его три с половиной, а не сумма на двоих");
  assert.equal(secondRow.shift?.earningsTiyn, 300_000);

  // Каждое начисление подписано своим человеком.
  const earnings = await db.prepare(`SELECT job_id AS jobId, employee_id AS employeeId FROM service_job_earnings
    WHERE job_id IN (?, ?)`).all<{ jobId: number; employeeId: number }>(Number(firstOrder.body.jobId), Number(secondOrder.body.jobId));
  const byJob = new Map(earnings.map((entry) => [Number(entry.jobId), Number(entry.employeeId)]));
  assert.equal(byJob.get(Number(firstOrder.body.jobId)), first.id);
  assert.equal(byJob.get(Number(secondOrder.body.jobId)), second.id);

  // Смена одного закрывается, не задевая другого.
  const closedFirst = await shiftAction(first.id, "close");
  assert.equal(closedFirst.status, 200, JSON.stringify(closedFirst.body));
  assert.equal(closedFirst.body.shift.stats.litres, 4);
  const afterOne = await shiftsTable();
  assert.equal(rowFor(afterOne, first.id).onShift, false);
  assert.equal(rowFor(afterOne, second.id).onShift, true, "второй как работал, так и работает");
  assert.equal(rowFor(afterOne, second.id).shift?.jobs, 1, "и его выработка на месте");

  assert.equal((await shiftAction(second.id, "close")).status, 200);
});

test("смену закрыли раньше, чем механик доделал машину — работа не пропадает из отчёта", async () => {
  // Менеджер уходит домой и закрывает смены. Механик доделывает последнюю
  // машину после этого. Если работа не попадёт ни в одну смену, человек её
  // сделал, а в отчёте владельца её нет — и в зарплате тоже.
  const mechanic = await hireMechanic("Нурлан", "nurlan");
  const login = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  const opened = await shiftAction(mechanic.id, "open");
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const shiftId = Number(opened.body.shift.id);

  const during = await placeOrder({ mechanicId: mechanic.id, mileageKm: 30_000 });
  assert.equal(during.status, 201, JSON.stringify(during.body));
  assert.equal((await runJob(login, during, 30_500)).status, 200);

  const closed = await shiftAction(mechanic.id, "close");
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.shift.stats.jobs, 1, "в закрытую смену попала работа, сделанная до закрытия");

  // Работа после закрытия смены.
  const late = await placeOrder({ mechanicId: mechanic.id, mileageKm: 41_000 });
  assert.equal(late.status, 201, JSON.stringify(late.body));
  assert.equal((await runJob(login, late, 41_300)).status, 200);

  const row = rowFor(await shiftsTable(), mechanic.id);
  assert.equal(row.onShift, true, "смена открылась сама по факту закрытой работы");
  assert.notEqual(Number(row.shiftId), shiftId, "это новая смена, а не воскресшая старая");
  assert.equal(row.shift?.jobs, 1, "поздняя работа учтена в ней");
  assert.equal(row.shift?.earningsTiyn, 300_000, "и начисление за неё не потеряно");

  const auto = await db.prepare("SELECT note FROM mechanic_shifts WHERE mechanic_id = ? AND ended_at IS NULL")
    .get<{ note: string }>(mechanic.id);
  assert.match(String(auto?.note), /автоматически/i, "в табеле видно, что смену открыл не менеджер");

  assert.equal((await shiftAction(mechanic.id, "close")).status, 200);
});

test("утренняя смена начинается с нуля, даже если вчера смену открыла автоматика", async () => {
  /**
   * Смена, открытая по факту закрытой работы (shiftForCompletedJob), не
   * закрывается никем: менеджер уже ушёл и кнопку «Закрыть» не нажмёт. Утром
   * он жмёт «Открыть смену» — openShift видит незакрытую вчерашнюю и отдаёт
   * ЕЁ же. В итоге новый рабочий день начинается со вчерашней смены, а
   * вчерашняя поздняя работа считается выработкой сегодняшней смены. По этим
   * числам владелец платит.
   *
   * Как должно быть: явное «Открыть смену» после провисевшей ночь смены
   * начинает новую и с нулевой выработкой.
   */
  const mechanic = await hireMechanic("Ерлан", "yerlan");
  const login = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  const late = await placeOrder({ mechanicId: mechanic.id, mileageKm: 20_000 });
  assert.equal(late.status, 201, JSON.stringify(late.body));
  assert.equal((await runJob(login, late, 20_400)).status, 200);

  const auto = await db.prepare("SELECT id FROM mechanic_shifts WHERE mechanic_id = ? AND ended_at IS NULL")
    .get<{ id: number }>(mechanic.id);
  assert.ok(auto, "работа после закрытой смены открывает смену сама");
  // Время задаём от границы служебных суток, а не «минус двадцать часов».
  // Двадцать часов назад — это вчерашний вечер только до полудня: запущенный
  // вечером тест отсчитывал их к сегодняшней ночи, смена оказывалась
  // сегодняшней, и проверка падала на ровном месте. Два часа до начала
  // служебного дня — вчера в любой час суток.
  const lastEvening = new Date(startOfServiceDay(new Date()).getTime() - 2 * 60 * 60_000).toISOString();
  await db.prepare("UPDATE mechanic_shifts SET started_at = ? WHERE id = ?").run(lastEvening, Number(auto!.id));

  const morning = await shiftAction(mechanic.id, "open");
  assert.equal(morning.status, 200, JSON.stringify(morning.body));
  assert.notEqual(Number(morning.body.shift.id), Number(auto!.id), "утренняя смена — новая, а не вчерашняя незакрытая");
  assert.equal(morning.body.shift.stats.jobs, 0, "вчерашняя поздняя работа не должна попадать в выработку нового дня");
});

// ───────────────────────── границы чужого ─────────────────────────

test("механик не распоряжается сменами: ни своей, ни чужой — это кнопка менеджера", async () => {
  // Смена — табель, который смотрит владелец. Закрыв её перед неудачным
  // заказом и открыв новую, механик подправил бы картину под себя.
  const mine = await hireMechanic("Санжар", "sanzhar");
  const other = await hireMechanic("Талгат", "talgat");
  const login = await loginMechanic(mine.login, mine.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  assert.equal((await shiftAction(other.id, "open")).status, 200);

  const closeOther = await shiftAction(other.id, "close", login.cookie);
  assert.equal(closeOther.status, 401, `механик закрыл чужую смену: ${JSON.stringify(closeOther.body)}`);
  const openMine = await shiftAction(mine.id, "open", login.cookie);
  assert.equal(openMine.status, 401, "и себе смену открыть не может");
  const mineOpened = await db.prepare("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE mechanic_id = ?")
    .get<{ total: number }>(mine.id);
  assert.equal(Number(mineOpened?.total), 0, "отказ должен быть настоящим: смены в табеле не появилось");
  const own = await call(mechanicShiftRoute.POST, request("/api/mechanic/shift", { cookie: login.cookie, method: "POST" }));
  assert.equal(own.status, 403, "своя кнопка смены у механика закрыта");
  assert.match(String(own.body.error), /менеджер/i, "и ему сказано, к кому идти");

  const table = await shiftsTable(login.cookie);
  assert.equal(table.status, 401, "табель всего цеха — экран менеджера, не механика");

  const stillOpen = await db.prepare("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE mechanic_id = ? AND ended_at IS NULL")
    .get<{ total: number }>(other.id);
  assert.equal(Number(stillOpen?.total), 1, "чужая смена осталась открытой");

  assert.equal((await shiftAction(other.id, "close")).status, 200);
});

test("чужой QR: механик не откроет и не закроет задание соседа — 403, задание остаётся нетронутым", async () => {
  // QR лежит распечатанным на стойке, и взять чужой проще простого. Если это
  // сработает, машину сделает один, а деньги и ответственность уйдут другому.
  const assigned = await hireMechanic("Кайрат", "kairat");
  const stranger = await hireMechanic("Руслан", "ruslan");
  const assignedLogin = await loginMechanic(assigned.login, assigned.password);
  const strangerLogin = await loginMechanic(stranger.login, stranger.password);
  assert.equal(assignedLogin.status, 200, JSON.stringify(assignedLogin.body));
  assert.equal(strangerLogin.status, 200, JSON.stringify(strangerLogin.body));

  const order = await placeOrder({ mechanicId: assigned.id });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const jobId = Number(order.body.jobId);

  const stolen = await consume(String(order.body.token), strangerLogin.cookie);
  assert.equal(stolen.status, 403, JSON.stringify(stolen.body));
  assert.equal(stolen.body.error, "Работа назначена другому механику");
  assert.equal(await jobStatus(jobId), "ready", "чужое сканирование не открывает работу");
  const token = await db.prepare("SELECT used_at AS usedAt FROM service_job_tokens WHERE job_id = ?")
    .get<{ usedAt: string | null }>(jobId);
  assert.equal(token?.usedAt, null, "и не гасит QR — свой механик ещё придёт");

  // Свой открывает то же задание без помех.
  const mine = await consume(String(order.body.token), assignedLogin.cookie);
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  const itemId = Number((mine.body.job.items as JsonBody[])[0].id);

  // Даже с чужим QR на руках посторонний работу не закроет.
  const stolenClose = await completeJob(strangerLogin.cookie, {
    token: order.body.token, jobId, mileageKm: 64_500, items: [{ itemId, actualVolumeMl: order.expectedVolumeMl }],
  });
  assert.equal(stolenClose.status, 403, JSON.stringify(stolenClose.body));
  assert.equal(await jobStatus(jobId), "in_progress", "работа так и осталась открытой у своего механика");
  assert.equal(await containerRemaining(order.containerId), 20_000, "и масло со склада не ушло");

  const earnings = await db.prepare("SELECT COUNT(*) AS total FROM service_job_earnings WHERE job_id = ?")
    .get<{ total: number }>(jobId);
  assert.equal(Number(earnings?.total), 0, "чужая попытка ничего никому не начислила");
});

test("механик видит только свою выработку — чужой номер в запросе сводки игнорируется", async () => {
  // Сводка открывается по ссылке, номер механика правится в адресной строке за
  // секунду. Зарплата соседа — не то, что механик должен читать с телефона.
  const mine = await hireMechanic("Азамат", "azamat");
  const other = await hireMechanic("Дархан", "darkhan");
  const login = await loginMechanic(mine.login, mine.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  const otherLogin = await loginMechanic(other.login, other.password);
  const otherOrder = await placeOrder({ mechanicId: other.id, mileageKm: 55_000 });
  assert.equal(otherOrder.status, 201, JSON.stringify(otherOrder.body));
  assert.equal((await runJob(otherLogin, otherOrder, 55_400)).status, 200);

  const peek = await call(mechanicShiftRoute.GET, request(`/api/mechanic/shift?mechanicId=${other.id}`, { cookie: login.cookie }));
  assert.equal(peek.status, 200, JSON.stringify(peek.body));
  assert.equal(peek.body.mechanicName, mine.name, "показана своя сводка, а не та, что попросили в адресе");
  assert.equal(peek.body.today.jobs, 0, "чужая работа в свою выработку не попадает");
  assert.deepEqual(peek.body.recentJobs, [], "и чужих машин в истории нет");

  // Менеджеру смотреть чужую сводку можно — это его работа.
  const asManager = await call(mechanicShiftRoute.GET, request(`/api/mechanic/shift?mechanicId=${other.id}`, { cookie: managerCookie }));
  assert.equal(asManager.status, 200, JSON.stringify(asManager.body));
  assert.equal(asManager.body.mechanicName, other.name);
  assert.equal(asManager.body.today.jobs, 1);

  assert.equal((await shiftAction(other.id, "close")).status, 200);
});

// ───────────────────────── кого нельзя пускать в работу ─────────────────────────

test("механик без пароля: сам войти не может, но менеджер ставит ему работу и закрывает её у стойки — QR не нужен", async () => {
  // С 08.10.2026 механика выбирает менеджер на приёмке, а «Готово» жмёт у
  // стойки. Телефон и пароль механику для этого не нужны: карточка без
  // пароля — обычный механик в списке, ставка и фамилия в бланке за ним.
  sequence += 1;
  const name = `Бауыржан Безпароля ${sequence}`;
  const login = `nopass.flow${sequence}`;
  const mechanicId = Number((await db.prepare(`INSERT INTO employees (name, role, active, phone, login)
    VALUES (?, 'mechanic', 1, ?, ?)`).run(name, `+7707${String(5_000_000 + sequence).padStart(7, "0")}`, login)).lastInsertRowid);

  const attempt = await loginMechanic(login, "любой-пароль-2026");
  assert.equal(attempt.status, 401, `вход без заведённого пароля прошёл: ${JSON.stringify(attempt.body)}`);
  assert.equal(attempt.cookie, "", "сессия не выдана");

  const bootstrap = await call(bootstrapRoute.GET, request("/api/manager/bootstrap", { cookie: managerCookie }));
  assert.equal(bootstrap.status, 200, JSON.stringify(bootstrap.body));
  const listed = (bootstrap.body.mechanics as JsonBody[]).find((entry) => Number(entry.id) === mechanicId);
  assert.ok(listed, "механик без пароля есть в списке назначения");
  assert.equal(listed.hasLogin, false, "справочно видно, что сам он в приложение не войдёт");
  assert.ok(!(bootstrap.body.configurationWarnings as string[]).some((warning) => warning.includes(name)),
    "отсутствие пароля больше не повод для предупреждения");

  const order = await placeOrder({ mechanicId });
  assert.equal(order.status, 201, `работу не поставили механику без входа: ${JSON.stringify(order.body)}`);
  assert.equal(order.body.mechanicName, name);
  const jobId = Number(order.body.jobId);
  const assigned = await db.prepare("SELECT mechanic_id AS mechanicId, status FROM service_jobs WHERE id = ?").get<{ mechanicId: number; status: string }>(jobId);
  assert.equal(Number(assigned?.mechanicId), mechanicId, "задание сразу у выбранного механика");
  assert.equal(assigned?.status, "ready");

  // «Готово» у стойки: без QR и без причины.
  const item = await db.prepare("SELECT id FROM service_job_items WHERE job_id = ?").get<{ id: number }>(jobId);
  const finished = await completeJob(managerCookie, {
    jobId, mileageKm: 64_400, standInMechanicId: mechanicId,
    items: [{ itemId: Number(item?.id), actualVolumeMl: 4_000 }],
  });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(await jobStatus(jobId), "completed");
  const earning = await db.prepare("SELECT employee_id AS employeeId FROM service_job_earnings WHERE job_id = ?").get<{ employeeId: number }>(jobId);
  assert.equal(Number(earning?.employeeId), mechanicId, "ставка — механику, которого выбрал менеджер");
});

test("смена механика в очереди: задание переходит другому, ставка при «Готово» — новому; закрытое и уволенному не передать", async () => {
  const first = await hireMechanic("Ерлан", "erlan");
  const second = await hireMechanic("Тимур", "timur");
  const order = await placeOrder({ mechanicId: first.id });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const jobId = Number(order.body.jobId);
  const reassign = (body: unknown, cookie = managerCookie) =>
    call(jobReassignRoute.POST, request("/api/manager/job-reassign", { cookie, body }));

  // Механик сам себе задания не раздаёт.
  const login = await loginMechanic(second.login, second.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const byMechanic = await reassign({ jobId, mechanicId: second.id }, login.cookie);
  assert.ok([401, 403].includes(byMechanic.status), `механик переназначил задание: ${byMechanic.status}`);

  const moved = await reassign({ jobId, mechanicId: second.id, reason: "Ерлан ушёл на обед" });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.from, first.name);
  assert.equal(moved.body.to, second.name);
  assert.equal(moved.body.changed, true);
  const row = await db.prepare("SELECT mechanic_id AS mechanicId FROM service_jobs WHERE id = ?").get<{ mechanicId: number }>(jobId);
  assert.equal(Number(row?.mechanicId), second.id);
  const audit = await db.prepare(`SELECT details FROM audit_events WHERE action = 'job_mechanic_assigned' AND entity_id = ?`).get<{ details: string }>(String(jobId));
  assert.ok(audit, "смена механика записана в журнал");
  assert.match(String(audit?.details), /обед/, "комментарий менеджера — в журнале");

  const again = await reassign({ jobId, mechanicId: second.id });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.changed, false, "тот же механик — без лишней записи");

  const item = await db.prepare("SELECT id FROM service_job_items WHERE job_id = ?").get<{ id: number }>(jobId);
  const finished = await completeJob(managerCookie, {
    jobId, mileageKm: 64_300, standInMechanicId: second.id,
    items: [{ itemId: Number(item?.id), actualVolumeMl: 4_000 }],
  });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  const earning = await db.prepare("SELECT employee_id AS employeeId FROM service_job_earnings WHERE job_id = ?").get<{ employeeId: number }>(jobId);
  assert.equal(Number(earning?.employeeId), second.id, "ставка — тому, кто стоит на задании при «Готово»");

  const afterDone = await reassign({ jobId, mechanicId: first.id });
  assert.equal(afterDone.status, 409, "закрытое задание не переназначить");

  const fired = await hireMechanic("Арман", "arman");
  assert.equal((await call(employeesRoute.PATCH, request("/api/owner/employees", {
    cookie: ownerCookie, method: "PATCH", body: { id: fired.id, active: false },
  }))).status, 200);
  const next = await placeOrder({ mechanicId: first.id });
  assert.equal(next.status, 201, JSON.stringify(next.body));
  const toFired = await reassign({ jobId: Number(next.body.jobId), mechanicId: fired.id });
  assert.equal(toFired.status, 409, "уволенному задание не передать");
  assert.match(String(toFired.body.error), /механик/i);
});

test("отключённый механик: пропадает из списка назначения, смену ему не открыть и заказ на него не оформить", async () => {
  // Человек уволился. Пока его карточка где-то остаётся выбираемой, на него
  // уйдёт заказ, который никто не сделает.
  const mechanic = await hireMechanic("Ильяс", "ilyas");
  const beforeBootstrap = await call(bootstrapRoute.GET, request("/api/manager/bootstrap", { cookie: managerCookie }));
  assert.equal(beforeBootstrap.status, 200, JSON.stringify(beforeBootstrap.body));
  assert.ok((beforeBootstrap.body.mechanics as JsonBody[]).some((entry) => Number(entry.id) === mechanic.id),
    "пока механик работает, он в списке назначения");

  const disabled = await call(employeesRoute.PATCH, request("/api/owner/employees", {
    cookie: ownerCookie, method: "PATCH", body: { id: mechanic.id, active: false },
  }));
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(disabled.body.mechanic.active, false);

  const afterBootstrap = await call(bootstrapRoute.GET, request("/api/manager/bootstrap", { cookie: managerCookie }));
  assert.equal(afterBootstrap.status, 200, JSON.stringify(afterBootstrap.body));
  assert.ok(!(afterBootstrap.body.mechanics as JsonBody[]).some((entry) => Number(entry.id) === mechanic.id),
    "отключённого механика в списке назначения быть не должно");

  const order = await placeOrder({ mechanicId: mechanic.id });
  assert.equal(order.status, 409, `заказ ушёл уволенному: ${JSON.stringify(order.body)}`);
  assert.match(String(order.body.error), /механик/i);

  const shift = await shiftAction(mechanic.id, "open");
  assert.equal(shift.status, 409, `смена открылась уволенному: ${JSON.stringify(shift.body)}`);
  assert.match(String(shift.body.error), /отключ|не найден/i);
  const shifts = await db.prepare("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE mechanic_id = ?")
    .get<{ total: number }>(mechanic.id);
  assert.equal(Number(shifts?.total), 0, "в табеле не должно появиться смены на уволенного");

  const attempt = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal(attempt.status, 401, "уволенный не входит, даже помня пароль");
});

test("механика отключили посреди смены — его сессия перестаёт открывать задания, а смену менеджер может закрыть", async () => {
  // Отзыв доступа должен действовать сразу, а не через двенадцать часов, когда
  // истечёт сессия. При этом открытая смена не должна повиснуть навсегда:
  // пропав из табеля, она копила бы часы уволенного.
  const mechanic = await hireMechanic("Темирлан", "temirlan");
  const login = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal((await shiftAction(mechanic.id, "open")).status, 200);

  const order = await placeOrder({ mechanicId: mechanic.id });
  assert.equal(order.status, 201, JSON.stringify(order.body));

  const disabled = await call(employeesRoute.PATCH, request("/api/owner/employees", {
    cookie: ownerCookie, method: "PATCH", body: { id: mechanic.id, active: false },
  }));
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));

  const scanned = await consume(String(order.body.token), login.cookie);
  assert.equal(scanned.status, 403, JSON.stringify(scanned.body));
  assert.match(String(scanned.body.error), /отключена/i);
  assert.equal(await jobStatus(Number(order.body.jobId)), "ready", "задание осталось нетронутым — менеджер переназначит его живому механику");

  const table = await shiftsTable();
  const row = rowFor(table, mechanic.id);
  assert.equal(row.onShift, true, "открытая смена уволенного видна менеджеру — иначе её нечем закрыть");
  const closed = await shiftAction(mechanic.id, "close");
  assert.equal(closed.status, 200, `смену уволенного не закрыть: ${JSON.stringify(closed.body)}`);
  assert.ok(closed.body.shift.endedAt);
});

// ───────────────────────── работа достаётся тому, кто взял ─────────────────────────

test("заказ оформляется без механика, а забирает его тот, кто отсканировал QR", async () => {
  // Раньше менеджер выбирал механика на стойке. Теперь клиенту просто выдают
  // QR, и машина достаётся тому, кто первым поднёс к нему телефон.
  const mechanic = await hireMechanic("Бауыржан", "baurzhan");
  const login = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  const order = await placeOrder({ mileageKm: 91_000 });
  assert.equal(order.status, 201, JSON.stringify(order.body));

  const beforeScan = await db.prepare("SELECT mechanic_id AS mechanicId FROM service_jobs WHERE id = ?")
    .get<{ mechanicId: number | null }>(Number(order.body.jobId));
  assert.equal(beforeScan?.mechanicId ?? null, null, "до сканирования работа не должна быть ни за кем");

  const opened = await consume(String(order.body.token), login.cookie);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));

  const afterScan = await db.prepare("SELECT mechanic_id AS mechanicId FROM service_jobs WHERE id = ?")
    .get<{ mechanicId: number | null }>(Number(order.body.jobId));
  assert.equal(Number(afterScan?.mechanicId), mechanic.id, "работу должен забрать тот, кто отсканировал");
});

test("второй механик, поднёсший телефон к тому же QR, получает отказ с именем первого", async () => {
  // Два телефона у одного QR — обычное дело в цехе. Машина при этом одна, и
  // достаться она должна одному: иначе двое начнут одну работу, а деньги
  // посчитаются кому-то одному наугад.
  const first = await hireMechanic("Ерлан", "yerlan-claim");
  const second = await hireMechanic("Санжар", "sanzhar-claim");
  const firstLogin = await loginMechanic(first.login, first.password);
  const secondLogin = await loginMechanic(second.login, second.password);

  const order = await placeOrder({ mileageKm: 77_000 });
  assert.equal(order.status, 201, JSON.stringify(order.body));

  const taken = await consume(String(order.body.token), firstLogin.cookie);
  assert.equal(taken.status, 200, JSON.stringify(taken.body));

  const late = await consume(String(order.body.token), secondLogin.cookie);
  assert.notEqual(late.status, 200, "чужую работу второй механик открыть не должен");

  const owner = await db.prepare("SELECT mechanic_id AS mechanicId FROM service_jobs WHERE id = ?")
    .get<{ mechanicId: number | null }>(Number(order.body.jobId));
  assert.equal(Number(owner?.mechanicId), first.id, "работа остаётся за тем, кто успел первым");
});

test("отзыв QR возвращает машину в цех свободной", async () => {
  // Механик открыл работу и ушёл: смена кончилась, вызвали на другую машину.
  // Менеджер отзывает QR — и машину должен суметь взять любой другой, иначе
  // она осталась бы закреплённой за тем, кто к ней больше не подойдёт.
  const first = await hireMechanic("Айдос", "aidos-revoke");
  const second = await hireMechanic("Мурат", "murat-revoke");
  const firstLogin = await loginMechanic(first.login, first.password);
  const secondLogin = await loginMechanic(second.login, second.password);

  const order = await placeOrder({ mileageKm: 55_000 });
  assert.equal((await consume(String(order.body.token), firstLogin.cookie)).status, 200);

  const revoked = await call(jobTokenRoute.POST, request("/api/manager/job-token", {
    cookie: managerCookie,
    body: { jobId: Number(order.body.jobId), action: "reissue" },
  }));
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

  const free = await db.prepare("SELECT mechanic_id AS mechanicId, status FROM service_jobs WHERE id = ?")
    .get<{ mechanicId: number | null; status: string }>(Number(order.body.jobId));
  assert.equal(free?.mechanicId ?? null, null, "после отзыва QR работа не должна оставаться за прежним механиком");
  assert.equal(free?.status, "ready");

  const retaken = await consume(String(revoked.body.token), secondLogin.cookie);
  assert.equal(retaken.status, 200, `новый QR должен открыться у другого механика: ${JSON.stringify(retaken.body)}`);
});

test("закрытая смена помнит свой итог, а не пересчитывает его заново", async () => {
  // Владелец платит по табелю. Пока смена шла, цифры считались по её границам;
  // после закрытия день закреплён и от поздних записей не плывёт.
  const mechanic = await hireMechanic("Ринат", "rinat-closed");
  const login = await loginMechanic(mechanic.login, mechanic.password);
  assert.equal((await shiftAction(mechanic.id, "open")).status, 200);

  const order = await placeOrder({ mileageKm: 120_000 });
  assert.equal((await runJob(login, order, 120_400)).status, 200);

  const closed = await shiftAction(mechanic.id, "close");
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const stats = (closed.body.shift as JsonBody).stats as JsonBody;
  assert.equal(Number(stats.jobs), 1, "машина за смену должна быть посчитана");

  const stored = await db.prepare("SELECT closed_jobs AS jobs FROM mechanic_shifts WHERE id = ?")
    .get<{ jobs: number | null }>(Number((closed.body.shift as JsonBody).id));
  assert.equal(Number(stored?.jobs), 1, "итог смены обязан быть записан в саму смену");
});

test("итог закрытой смены не меняется от поздней записи", () => {
  // Смысл фиксации: день закреплён. Пересчёт по времени дал бы другое число,
  // стоит закрыть ещё одну работу тем же числом задним числом — а владелец по
  // этим цифрам платит.
  const frozen = closedShiftStats({
    closedJobs: 3, closedVehicles: 3, closedEngineChanges: 2,
    closedTransmissionChanges: 1, closedFiltersOnly: 0, closedLitres: 14.5, closedEarningsTiyn: 900_000,
  });
  assert.ok(frozen, "записанный итог должен читаться");
  assert.equal(frozen!.jobs, 3);
  assert.equal(frozen!.litres, 14.5);
  assert.equal(frozen!.earningsTiyn, 900_000);

  // Смены, закрытые до появления колонок, итога не имеют — для них остаётся
  // пересчёт, и подменять его нулями нельзя.
  assert.equal(closedShiftStats({ closedJobs: null }), null);
  assert.equal(closedShiftStats({}), null);
});

test("момент начала смены читается одинаково из обеих баз", () => {
  // Postgres отдаёт timestamptz объектом даты, SQLite — текстом, причём старые
  // записи с пробелом вместо «T». Раньше строковая замена била по первому
  // пробелу в «Sat Sep 13 2026 …» и давала недействительную дату: проверка
  // «смена сегодняшняя» всегда была ложной, и смена рвалась на каждом открытии.
  const iso = "2026-09-13T04:00:00.000Z";
  assert.equal(shiftStartedAt(new Date(iso)), iso);
  assert.equal(shiftStartedAt(iso), iso);
  assert.equal(shiftStartedAt("2026-09-13 04:00:00"), new Date("2026-09-13T04:00:00").toISOString());
});
