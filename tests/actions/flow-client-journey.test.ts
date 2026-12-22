import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Путь клиента целиком — от первой приёмки до входа в свой кабинет.
 *
 * Владелец описывает это так: «клиент приехал первый раз, ему должна прийти
 * ОДНА ссылка, он по ней заводит кабинет и дальше входит логином и паролем».
 * Здесь эта цепочка проходится настоящими обработчиками на настоящей базе:
 * приёмка менеджера → WhatsApp с приглашением → открытие приглашения →
 * создание кабинета → повторный вход → «мой гараж» → закрытие работы
 * механиком → повторная приёмка той же машины.
 *
 * Отдельно проверяются границы, на которых клиент теряет доступ или, наоборот,
 * получает чужое: одноразовость ссылки, просроченная ссылка, чужой гараж и
 * попытка открыть карточку машины без входа.
 *
 * База настоящая (SQLite со всей схемой), сессии сотрудников настоящие — вход
 * через /api/staff/login. Наружу не уходит ничего: WhatsApp, внешний подбор по
 * VIN и поиск фото машины подменены заглушками.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/flow-client-journey.test.ts
 */

// Только локальная база: даже если у разработчика в окружении есть боевой
// Postgres, тест к нему не подключится.
delete process.env.SUPABASE_DB_URL;
delete process.env.VERCEL;
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.MECHANIC_ACCOUNTS_JSON;
delete process.env.MECHANIC_ACCESS_PIN;

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-client-journey-")), "journey.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-client-journey-0123456789";
process.env.MOBILE_TOKEN_SECRET = "test-mobile-secret-for-client-journey-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-for-journey-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-for-journey-0123456789";
// Домен ссылок задан явно: иначе он берётся из Host запроса, и проверка
// «в сообщении ссылка на кабинет» зависела бы от окружения, а не от кода.
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://example.com";
delete process.env.APP_PUBLIC_ORIGIN;
delete process.env["NEXT_PUBLIC_APP_URL"];
delete process.env.VERCEL_PROJECT_PRODUCTION_URL;

const CABINET_ORIGIN = "https://example.com";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
// Приёмка перепроверяет машину по внешним справочникам (jsfilter.jp и другие).
// В тесте сети нет: источник «не ответил», масло идёт как ручной выбор менеджера.
const vehicleLookupStub = `data:text/javascript,${encodeURIComponent("export async function lookupVehicle() { return null; }")}`;
// Карточка машины в кабинете ищет фото в Wikimedia (8 секунд на запрос).
const vehicleImageStub = `data:text/javascript,${encodeURIComponent([
  "export function vehicleImageKey(make, model, year, color) { return [make, model, year ?? '', color ?? ''].join('|'); }",
  "export async function cachedVehicleImages() { return new Map(); }",
  "export async function findVehicleImage() { return null; }",
].join("\n"))}`;
/**
 * src/lib/fluid-draw.server.ts объявляет поля класса прямо в конструкторе
 * (`constructor(public readonly availableMl: number, …)`). Режим
 * --experimental-strip-types такой синтаксис не принимает, а закрытие работы
 * этот модуль тянет — переводим один файл полным трансформом.
 */
const fluidDrawModule = pathToFileURL(path.resolve("src/lib/fluid-draw.server.ts")).href;

registerHooks({
  load(url, context, nextLoad) {
    if (url !== fluidDrawModule) return nextLoad(url, context);
    const source = fs.readFileSync(fileURLToPath(url), "utf8");
    return { format: "module", source: stripTypeScriptTypes(source, { mode: "transform" }), shortCircuit: true };
  },
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
    if (specifier === "@/lib/vehicle-lookup") return { url: vehicleLookupStub, shortCircuit: true };
    if (specifier === "@/lib/vehicle-image.server") return { url: vehicleImageStub, shortCircuit: true };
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
const { CLIENT_COOKIE_NAME } = await import("../../src/lib/mobile-auth.server.ts");
const { STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { INVITE_TTL_HOURS } = await import("../../src/lib/client-invites.server.ts");
const { resetRateLimits } = await import("../../src/lib/rate-limit.ts");
const { sentMessages, resetSentMessages } = await import("../fixtures/wappi-stub.ts");
const staffLoginRoute = await import("../../src/app/api/staff/login/route.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const clientInviteRoute = await import("../../src/app/api/client/invite/route.ts");
const clientSummaryRoute = await import("../../src/app/api/client/summary/route.ts");
const mobileLoginRoute = await import("../../src/app/api/mobile/auth/login/route.ts");
const mobileMeRoute = await import("../../src/app/api/mobile/me/route.ts");
const mobileResetRoute = await import("../../src/app/api/mobile/auth/reset/route.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");

const db = getDb();
const ORIGIN = "https://nnn.local";

type Json = Record<string, unknown>;
type Result = { status: number; body: Json; response: Response };

function request(pathname: string, init: { method?: string; body?: unknown; rawBody?: string; cookie?: string } = {}): Request {
  const headers: Record<string, string> = {};
  const hasBody = init.body !== undefined || init.rawBody !== undefined;
  if (hasBody) headers["content-type"] = "application/json";
  if (init.cookie) headers.cookie = init.cookie;
  return new Request(`${ORIGIN}${pathname}`, {
    method: init.method ?? (hasBody ? "POST" : "GET"),
    headers,
    body: init.rawBody ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });
}

/**
 * Вызов настоящего обработчика так, как его видит телефон клиента: статус и
 * JSON. Исключение наружу — это в бою 500 с HTML вместо ответа, и человек
 * видит не текст, а ошибку разбора; такой исход фиксируем как 500.
 */
async function call(handler: (request: Request) => Promise<Response>, req: Request): Promise<Result> {
  try {
    const response = await handler(req);
    const clone = response.clone();
    let body: Json;
    try { body = await clone.json() as Json; } catch { body = { rawText: await response.clone().text() }; }
    return { status: response.status, body, response };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `обработчик упал исключением: ${message}` }, response: new Response(null, { status: 500 }) };
  }
}

/** Cookie сессии клиента из ответа — или null, если сервер её не поставил. */
function clientCookieFrom(response: Response): string | null {
  const header = response.headers.getSetCookie().find((entry) => entry.startsWith(`${CLIENT_COOKIE_NAME}=`));
  return header ? header.split(";")[0] : null;
}

function staffCookieFrom(response: Response): string {
  const header = response.headers.getSetCookie().find((entry) => entry.startsWith(`${STAFF_COOKIE_NAME}=`));
  assert.ok(header, "вход сотрудника должен ставить cookie сессии");
  return header!.split(";")[0];
}

// ───────────────────── задник цеха: сотрудники, масло, бочка ─────────────────────

const mechanic = await createMechanic(
  { name: "Данияр Тестов", phone: "+7 705 400 00 01", login: "daniyar.journey", password: "mechanic-pass-2026" },
  { actorType: "owner", actorId: "owner" },
  db,
);
const engineProductId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol VMP 5W-30', '5W-30', 'VW 504 00', 350000)`).run()).lastInsertRowid);
// Одна большая бочка на весь файл: каждая приёмка резервирует четыре литра,
// и нехватка масла не должна ломать тесты про кабинет клиента.
await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, opened_at)
  VALUES (?, 'BARREL-JOURNEY', 400000, 400000, 'open', CURRENT_TIMESTAMP)`).run(engineProductId);

// Сессии сотрудников — настоящие: менеджер входит кодом доступа, механик
// логином и паролем, ровно как со стойки и с телефона в цеху.
const managerCookie = staffCookieFrom((await call(staffLoginRoute.POST, request("/api/staff/login", {
  body: { role: "manager", pin: process.env.MANAGER_ACCESS_PIN },
}))).response);
const mechanicCookie = staffCookieFrom((await call(staffLoginRoute.POST, request("/api/staff/login", {
  body: { role: "mechanic", login: "daniyar.journey", password: "mechanic-pass-2026" },
}))).response);

// ───────────────────────────── данные клиента ─────────────────────────────

let sequence = 0;

type ClientData = { name: string; phone: string; normalizedPhone: string; vin: string; plate: string };

/** Новый клиент с новой машиной — такой, какого менеджер видит впервые. */
function newClient(): ClientData {
  sequence += 1;
  const tail = String(sequence).padStart(4, "0");
  const digits = `7701${String(1_000_000 + sequence)}`;
  return {
    name: "Айдос Сериков",
    phone: `+${digits}`,
    normalizedPhone: `+${digits}`,
    vin: `JRNVIN${tail}0000000`,
    plate: `${tail} JRN 02`,
  };
}

function intakeBody(client: ClientData, over: Json = {}): Json {
  return {
    name: client.name,
    phone: client.phone,
    vin: client.vin,
    plate: client.plate,
    make: "Toyota",
    model: "Camry",
    year: 2019,
    color: "белый",
    initialMileageKm: 60_000,
    estimatedDailyKm: 50,
    withoutDocument: true,
    // Похожие VIN в базе теста плодятся сами; менеджер сверил документ.
    confirmNewVehicle: true,
    mechanicId: mechanic.id,
    serviceScope: "engine",
    amountKzt: 18_000,
    paymentMethod: "cash",
    items: [{ system: "engine", productId: engineProductId, expectedVolumeMl: 4_000 }],
    ...over,
  };
}

/** Приёмка менеджера — та же кнопка «Оформить заказ». */
async function intake(client: ClientData, over: Json = {}): Promise<Result> {
  return call(intakeRoute.POST, request("/api/manager/intake", { cookie: managerCookie, body: intakeBody(client, over) }));
}

/** Сообщения, ушедшие именно этому клиенту (номер приведён к единому виду). */
function messagesTo(client: ClientData): string[] {
  return sentMessages.filter((entry) => entry.phone === client.normalizedPhone).map((entry) => entry.message);
}

// Приглашение — на /invite/<ключ>, вне /client: старые сборки приложения
// перехватывают /client/* и экрана приглашения не знают.
const INVITE_LINK = /https:\/\/example\.com\/invite\/([A-Za-z0-9_-]{20,})/;

/** Секрет приглашения из сообщения клиенту — так его достаёт сам человек. */
function inviteSecretFrom(message: string): string {
  const match = message.match(INVITE_LINK);
  assert.ok(match, `в сообщении клиенту нет ссылки-приглашения: ${message}`);
  return match![1];
}

async function readInvite(secret: string): Promise<Result> {
  return call(clientInviteRoute.GET, request(`/api/client/invite?token=${encodeURIComponent(secret)}`));
}

async function acceptInvite(secret: string, login: string, password: string): Promise<Result> {
  return call(clientInviteRoute.POST, request("/api/client/invite", { body: { token: secret, login, password } }));
}

let loginSequence = 0;
function newLogin(): string {
  loginSequence += 1;
  return `aidos.${loginSequence}`;
}

const PASSWORD = "kabinet-2026";

type Journey = { client: ClientData; secret: string; jobCode: string; jobToken: string; vehicleId: number; customerId: number };

/**
 * Первый визит: приёмка прошла, приглашение ушло в WhatsApp.
 *
 * Каждый тест поднимает себе своего клиента с нуля — так порядок выполнения и
 * остатки чужих тестов на результат не влияют.
 */
async function firstVisit(): Promise<Journey> {
  resetRateLimits();
  resetSentMessages();
  const client = newClient();
  const result = await intake(client);
  assert.equal(result.status, 201, `приёмка должна пройти: ${JSON.stringify(result.body)}`);
  const messages = messagesTo(client);
  assert.equal(messages.length, 1, "клиенту уходит ровно одно сообщение о приёмке");
  const row = await db.prepare("SELECT id, customer_id AS customerId, vehicle_id AS vehicleId FROM service_jobs WHERE code = ?")
    .get<{ id: number; customerId: number; vehicleId: number }>(String(result.body.jobCode));
  assert.ok(row, "работа должна лежать в базе");
  return {
    client,
    secret: inviteSecretFrom(messages[0]),
    jobCode: String(result.body.jobCode),
    jobToken: String(result.body.token),
    vehicleId: Number(row!.vehicleId),
    customerId: Number(row!.customerId),
  };
}

/** Клиент завёл кабинет по приглашению: логин, пароль и готовая сессия. */
async function cabinetFor(journey: Journey): Promise<{ login: string; cookie: string }> {
  const login = newLogin();
  const accepted = await acceptInvite(journey.secret, login, PASSWORD);
  assert.equal(accepted.status, 200, `кабинет должен создаться: ${JSON.stringify(accepted.body)}`);
  const cookie = clientCookieFrom(accepted.response);
  assert.ok(cookie, "после создания кабинета должна ставиться сессия");
  return { login, cookie: cookie! };
}

/** Механик открывает задание по QR и закрывает работу — как у подъёмника. */
async function mechanicClosesJob(journey: Journey, mileageKm = 60_400): Promise<Result> {
  const job = await db.prepare("SELECT id FROM service_jobs WHERE code = ?").get<{ id: number }>(journey.jobCode);
  const item = await db.prepare("SELECT id FROM service_job_items WHERE job_id = ? ORDER BY id LIMIT 1").get<{ id: number }>(Number(job?.id));
  const opened = await call(consumeRoute.POST, request("/api/mechanic/consume", { cookie: mechanicCookie, body: { token: journey.jobToken } }));
  assert.equal(opened.status, 200, `механик должен открыть задание по QR: ${JSON.stringify(opened.body)}`);
  return call(completeJobRoute.POST, request("/api/mechanic/complete-job", {
    cookie: mechanicCookie,
    body: { token: journey.jobToken, jobId: Number(job?.id), mileageKm, items: [{ itemId: Number(item?.id), actualVolumeMl: 4_000 }] },
  }));
}

async function inviteCount(customerId: number): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS total FROM client_invites WHERE customer_id = ?").get<{ total: number }>(customerId);
  return Number(row?.total ?? 0);
}

async function accessIdOf(vehicleId: number): Promise<string> {
  const row = await db.prepare("SELECT client_access_id AS accessId FROM vehicles WHERE id = ?").get<{ accessId: string }>(vehicleId);
  assert.ok(row?.accessId, "у машины должен быть постоянный код");
  return String(row!.accessId);
}

// ═══════════════════════════ путь клиента ═══════════════════════════

test("приёмка нового клиента: в WhatsApp уходит ОДНА ссылка-приглашение, а не постоянный код машины", async () => {
  // Владелец жаловался: «пришла ссылка, механик доделал — пришла ещё одна».
  // И главное: старая ссылка /client?token=<код машины> не истекала и
  // открывала VIN, госномер и историю любому, кому её переслали в чат.
  resetRateLimits();
  resetSentMessages();
  const client = newClient();
  const result = await intake(client);
  assert.equal(result.status, 201, JSON.stringify(result.body));

  assert.match(String(result.body.clientAccessUrl), INVITE_LINK, "менеджеру в ответе — та же ссылка-приглашение");
  const messages = messagesTo(client);
  assert.equal(messages.length, 1, "одно сообщение, а не два разных адреса");
  assert.match(messages[0], INVITE_LINK, "в сообщении — ссылка на создание кабинета");
  assert.doesNotMatch(messages[0], /\/client\?token=/, "постоянный код машины как ключ от карточки больше не рассылается");
  assert.ok(messages[0].includes(String(result.body.clientAccessUrl)), "клиенту ушла ровно та ссылка, которую видит менеджер");

  const customerId = Number((await db.prepare("SELECT customer_id AS customerId FROM service_jobs WHERE code = ?")
    .get<{ customerId: number }>(String(result.body.jobCode)))?.customerId);
  assert.equal(await inviteCount(customerId), 1, "на первый визит выписывается ровно одно приглашение");
});

test("клиент открыл приглашение: видит своё имя и маску телефона, номер целиком ссылка не раскрывает", async () => {
  // Ссылку могли переслать или открыть с чужого телефона. Человек должен
  // узнать себя — и при этом посторонний не должен прочитать чужой номер.
  const journey = await firstVisit();
  const read = await readInvite(journey.secret);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.name, journey.client.name, "клиент должен увидеть своё имя");
  assert.equal(read.body.phone, `···${journey.client.normalizedPhone.slice(-4)}`, "телефон показывается только последними четырьмя цифрами");
  assert.equal(read.body.hasVehicle, true, "приглашение выписано вместе с машиной — она привяжется сама");
  assert.doesNotMatch(JSON.stringify(read.body), new RegExp(journey.client.normalizedPhone.slice(1, 8)), "полный номер в ответе не раскрывается");
});

test("клиент задал логин и пароль: аккаунт создан, сессия выдана сразу, машина уже в гараже", async () => {
  // Заставлять человека вводить только что придуманный пароль второй раз —
  // верный способ потерять его на первом же шаге.
  const journey = await firstVisit();
  const login = newLogin();
  const accepted = await acceptInvite(journey.secret, login, PASSWORD);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.ok, true);
  assert.equal(accepted.body.name, journey.client.name);

  const cookie = clientCookieFrom(accepted.response);
  assert.ok(cookie, "сессия ставится сразу — клиент попадает в кабинет без второго ввода пароля");

  const account = await db.prepare("SELECT id, login, customer_id AS customerId FROM client_accounts WHERE login = ?")
    .get<{ id: number; login: string; customerId: number }>(login);
  assert.ok(account, "аккаунт должен появиться в базе");
  assert.equal(Number(account!.customerId), journey.customerId, "кабинет привязан к карточке клиента из приёмки");
  const linked = await db.prepare("SELECT vehicle_id AS vehicleId FROM client_account_vehicles WHERE account_id = ?")
    .all<{ vehicleId: number }>(account!.id);
  assert.deepEqual(linked.map((row) => Number(row.vehicleId)), [journey.vehicleId], "машина привязана без ввода каких-либо кодов");

  const used = await db.prepare("SELECT used_at AS usedAt FROM client_invites WHERE customer_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ usedAt: string | null }>(journey.customerId);
  assert.ok(used?.usedAt, "приглашение погашено — второй раз по нему не войти");

  const me = await call(mobileMeRoute.GET, request("/api/mobile/me", { cookie: cookie! }));
  assert.equal(me.status, 200, `выданная сессия должна открывать кабинет: ${JSON.stringify(me.body)}`);
});

test("клиент входит заново по логину и паролю — попадает в свой кабинет; с чужим паролем не входит", async () => {
  // Ссылка сгорела, приложение переустановили — единственный способ вернуться
  // это логин и пароль. Если он не работает, клиент теряет кабинет навсегда.
  const journey = await firstVisit();
  const { login } = await cabinetFor(journey);

  resetRateLimits();
  const logged = await call(mobileLoginRoute.POST, request("/api/mobile/auth/login", { body: { iin: login, password: PASSWORD } }));
  assert.equal(logged.status, 200, JSON.stringify(logged.body));
  assert.ok(String(logged.body.token).length > 20, "выдан токен для приложения");
  assert.equal((logged.body.account as Json)?.name, journey.client.name);
  const cookie = clientCookieFrom(logged.response);
  assert.ok(cookie, "сайт с экрана «Домой» помнит вход по cookie");

  const me = await call(mobileMeRoute.GET, request("/api/mobile/me", { cookie: cookie! }));
  assert.equal(me.status, 200, JSON.stringify(me.body));

  resetRateLimits();
  const wrong = await call(mobileLoginRoute.POST, request("/api/mobile/auth/login", { body: { iin: login, password: "не-тот-пароль" } }));
  assert.equal(wrong.status, 401, "чужой пароль не пускает");
  assert.match(String(wrong.body.error), /Неверный логин или пароль/);
});

test("в гараже — своя машина и только своя: чужая в кабинет не попадает", async () => {
  // Гараж собирается по карточке клиента и по привязкам. Ошибка здесь
  // означает, что клиент видит чужой VIN, госномер и историю обслуживания.
  const mine = await firstVisit();
  const myCabinet = await cabinetFor(mine);
  const stranger = await firstVisit();
  await cabinetFor(stranger);

  const me = await call(mobileMeRoute.GET, request("/api/mobile/me", { cookie: myCabinet.cookie }));
  assert.equal(me.status, 200, JSON.stringify(me.body));
  const vehicles = me.body.vehicles as Array<{ id: number; vin: string; plate: string }>;
  assert.deepEqual(vehicles.map((vehicle) => Number(vehicle.id)), [mine.vehicleId], "в гараже ровно одна машина — своя");
  assert.equal(vehicles[0].vin, mine.client.vin);
  assert.equal(vehicles[0].plate, mine.client.plate.toUpperCase());
  assert.ok(!vehicles.some((vehicle) => Number(vehicle.id) === stranger.vehicleId), "чужая машина в гараж не просочилась");
});

test("механик закрыл работу: клиенту приходит карточка с адресом входа, а не второе приглашение", async () => {
  // Именно на это жаловался владелец: «механик доделал — пришла ещё одна
  // ссылка». Второе приглашение заводит ВТОРОЙ аккаунт на тот же телефон,
  // после чего восстановление пароля по номеру ломается навсегда.
  const journey = await firstVisit();
  await cabinetFor(journey);

  resetSentMessages();
  const completed = await mechanicClosesJob(journey);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(completed.body.status, "completed");

  const messages = messagesTo(journey.client);
  assert.equal(messages.length, 1, "после работы клиенту уходит одна карточка");
  assert.doesNotMatch(messages[0], INVITE_LINK, "второго приглашения быть не должно — кабинет у клиента уже есть");
  assert.ok(messages[0].includes(`${CABINET_ORIGIN}/client/login`), "в карточке — обычный адрес входа");
  assert.equal(await inviteCount(journey.customerId), 1, "в базе по-прежнему одно приглашение за всё время");
});

test("повторная приёмка той же машины: нового приглашения не выписывается, уходит адрес входа", async () => {
  // Постоянный клиент приезжает раз в полгода. Ключ от кабинета ему выдают
  // один раз в жизни, дальше — только адрес входа.
  const journey = await firstVisit();
  await cabinetFor(journey);
  assert.equal((await mechanicClosesJob(journey)).status, 200, "первую работу нужно закрыть, иначе вторая приёмка упрётся в открытое задание");

  resetRateLimits();
  resetSentMessages();
  const again = await intake(journey.client, { initialMileageKm: 70_000 });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(String(again.body.clientAccessUrl), `${CABINET_ORIGIN}/client/login`, "в приёмке второй раз — адрес входа, а не ключ");

  const messages = messagesTo(journey.client);
  assert.equal(messages.length, 1);
  assert.doesNotMatch(messages[0], INVITE_LINK, "второе приглашение не выписывается");
  assert.equal(await inviteCount(journey.customerId), 1, "в базе одно приглашение и после второго визита");

  const accounts = await db.prepare("SELECT COUNT(*) AS total FROM client_accounts WHERE customer_id = ?")
    .get<{ total: number }>(journey.customerId);
  assert.equal(Number(accounts?.total), 1, "второй аккаунт на тот же телефон не появился");
});

// ═══════════════════════════ границы доступа ═══════════════════════════

test("приглашение одноразовое: второй заход по той же ссылке отказывает понятным текстом", async () => {
  // Ссылка лежит в чате. Если она срабатывает дважды, то каждый, кому её
  // переслали, заводит себе кабинет на чужую машину.
  const journey = await firstVisit();
  await cabinetFor(journey);

  const second = await readInvite(journey.secret);
  assert.equal(second.status, 404, JSON.stringify(second.body));
  assert.equal(second.body.error, "Ссылка не действует: срок истёк или по ней уже зашли");

  const reuse = await acceptInvite(journey.secret, newLogin(), PASSWORD);
  assert.equal(reuse.status, 400, JSON.stringify(reuse.body));
  assert.equal(reuse.body.error, "Ссылка не действует: срок истёк или по ней уже зашли");
  assert.equal(clientCookieFrom(reuse.response), null, "по погашенной ссылке сессия не выдаётся");

  const accounts = await db.prepare("SELECT COUNT(*) AS total FROM client_accounts WHERE customer_id = ?")
    .get<{ total: number }>(journey.customerId);
  assert.equal(Number(accounts?.total), 1, "второго кабинета на то же приглашение не завелось");
});

test("просроченное приглашение не пускает: ни показать, ни принять", async () => {
  // Срок задаётся явно через базу — тест не должен зависеть от того, в какое
  // время суток его запустили.
  const journey = await firstVisit();
  await db.prepare("UPDATE client_invites SET expires_at = ? WHERE customer_id = ?")
    .run(new Date(Date.now() - 60 * 60_000).toISOString(), journey.customerId);

  const read = await readInvite(journey.secret);
  assert.equal(read.status, 404, JSON.stringify(read.body));
  assert.equal(read.body.error, "Ссылка не действует: срок истёк или по ней уже зашли");

  const accepted = await acceptInvite(journey.secret, newLogin(), PASSWORD);
  assert.equal(accepted.status, 400, JSON.stringify(accepted.body));
  assert.equal(accepted.body.error, "Ссылка не действует: срок истёк или по ней уже зашли");

  const accounts = await db.prepare("SELECT COUNT(*) AS total FROM client_accounts WHERE customer_id = ?")
    .get<{ total: number }>(journey.customerId);
  assert.equal(Number(accounts?.total), 0, "по просроченной ссылке кабинет не заводится");
});

test("чужой клиент со своим кабинетом не открывает эту машину по её постоянному коду", async () => {
  // Код машины остался в QR механика и в привязке машины к кабинету. Как ключ
  // от карточки он работать не должен: пересланная ссылка отдавала бы чужой
  // VIN, госномер, пробег и всю историю.
  const mine = await firstVisit();
  const myCabinet = await cabinetFor(mine);
  const stranger = await firstVisit();
  const strangerCabinet = await cabinetFor(stranger);
  const accessId = await accessIdOf(mine.vehicleId);

  const foreign = await call(clientSummaryRoute.GET, request(`/api/client/summary?token=${encodeURIComponent(accessId)}`, { cookie: strangerCabinet.cookie }));
  assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
  assert.equal(foreign.body.error, "Автомобиль не найден", "чужому не подтверждают даже существование машины");

  const own = await call(clientSummaryRoute.GET, request(`/api/client/summary?token=${encodeURIComponent(accessId)}`, { cookie: myCabinet.cookie }));
  assert.equal(own.status, 200, `владельцу его же ссылка открывается: ${JSON.stringify(own.body)}`);
  const ownVehicle = own.body.vehicle as { id: number; plate: string; vin: string };
  assert.equal(Number(ownVehicle.id), mine.vehicleId);
  assert.equal(ownVehicle.plate, mine.client.plate.toUpperCase());
  assert.equal(ownVehicle.vin, mine.client.vin.slice(-6), "VIN показывается последними шестью знаками, не целиком");
});

test("без сессии карточка машины не открывается: 401 с объяснением, куда идти", async () => {
  // Старые ссылки из WhatsApp лежат у людей в чатах. Человек должен понять,
  // что ничего не сломалось — просто теперь вход по логину и паролю.
  const journey = await firstVisit();
  const accessId = await accessIdOf(journey.vehicleId);

  resetRateLimits();
  const anonymous = await call(clientSummaryRoute.GET, request(`/api/client/summary?token=${encodeURIComponent(accessId)}`));
  assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));
  assert.match(String(anonymous.body.error), /Войдите в личный кабинет/, "текст должен звать на вход, а не пугать ошибкой");

  const noToken = await call(clientSummaryRoute.GET, request("/api/client/summary"));
  assert.equal(noToken.status, 400, "без кода машины — 400 словами, а не 500");
});

test("клиент, не успевший открыть просроченное приглашение, получает на второй приёмке рабочую ссылку, а не тупик", async () => {
  // Человек не успел открыть ссылку за двое суток и приехал к нам снова.
  // Кабинета у него нет, прежняя ссылка мертва — и если отвечать ему адресом
  // входа, войти будет нечем: тупик у стойки, где его как раз обслуживают.
  // Раньше так и было: выдача смотрела на сам факт «приглашение когда-то
  // выписывали». Теперь смотрит на живое — просроченное не в счёт.
  const journey = await firstVisit();
  // Ссылка пролежала в переписке непрочитанной и сгорела.
  await db.prepare("UPDATE client_invites SET expires_at = ? WHERE customer_id = ?")
    .run(new Date(Date.now() - 60 * 60_000).toISOString(), journey.customerId);

  resetSentMessages();
  // Следующее сообщение сервиса — карточка после работы. В ней и должна прийти
  // живая ссылка: кабинета у человека нет, а адрес входа ему бесполезен.
  assert.equal((await mechanicClosesJob(journey)).status, 200);

  const withLink = messagesTo(journey.client).find((text) => INVITE_LINK.test(text));
  assert.ok(withLink, `кабинета нет и старая ссылка мертва — клиент должен получить новую: ${messagesTo(journey.client).join(" || ")}`);
  const fresh = await readInvite(inviteSecretFrom(withLink));
  assert.equal(fresh.status, 200, "новая ссылка должна открываться");
});

test("приглашение обещает клиенту ровно тот срок, сколько живёт ссылка", async () => {
  // Срок вписывали в текст руками, и он разошёлся с настоящим: ссылка жила
  // двое суток, а сообщение обещало трое. Клиент, открывший переписку на
  // третий день, упирался в «ссылка не действует» и шёл звонить менеджеру.
  // Теперь число одно на оба места — этот тест сторожит, чтобы они не
  // разъехались снова.
  assert.equal(INVITE_TTL_HOURS, 48, "срок жизни приглашения — двое суток");
  const journey = await firstVisit();
  const message = messagesTo(journey.client)[0];
  assert.match(message, /дво(е|их)\s+сут|двух\s+сут/i, `в сообщении обещан неверный срок: ${message}`);
  assert.doesNotMatch(message, /трое суток/i, "трое суток ссылка не живёт");
});

test("клиент с логином (без ИИН) забыл пароль: код по номеру телефона, новый пароль — и приложение сразу пускает", async () => {
  // Аккаунты по приглашению живут без ИИН. Экран «Забыли пароль» в
  // приложении спрашивал ИИН — такому клиенту восстановить вход было нечем.
  const journey = await firstVisit();
  const { login } = await cabinetFor(journey);
  resetRateLimits(); resetSentMessages();
  const asked = await call(mobileResetRoute.POST, request("/api/mobile/auth/reset", { body: { phone: journey.client.phone } }));
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const message = sentMessages.filter((entry) => entry.phone === journey.client.normalizedPhone).at(-1)?.message ?? "";
  const code = /(\d{6})/.exec(message)?.[1];
  assert.ok(code, `код пришёл в WhatsApp: ${message}`);

  resetRateLimits();
  const changed = await call(mobileResetRoute.PUT, new Request("https://nnn.local/api/mobile/auth/reset", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ phone: journey.client.phone, code, newPassword: "новый-пароль-2026" }),
  }));
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal((changed.body.account as Json)?.name, journey.client.name, "карточка аккаунта в ответе — приложение впускает сразу");

  resetRateLimits();
  const logged = await call(mobileLoginRoute.POST, request("/api/mobile/auth/login", { body: { iin: login, password: "новый-пароль-2026" } }));
  assert.equal(logged.status, 200, "новый пароль работает по логину");
});
