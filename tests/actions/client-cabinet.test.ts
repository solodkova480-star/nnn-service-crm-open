import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Кабинет клиента целиком: приглашение от менеджера → создание кабинета по
 * ссылке → «мой гараж» (/api/mobile/me) → карточка машины → ввод пробега.
 * Плюс вход по логину/ИИН, чужие и протухшие токены и продление сессии.
 *
 * Поднимается настоящая SQLite со всей схемой, дёргаются настоящие обработчики
 * роутов (import route.ts → GET/POST с new Request). Наружу ничего не уходит:
 * WhatsApp и поиск фото машины в Wikimedia подменены заглушками.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/client-cabinet.test.ts
 */

// Только локальная база: даже если в окружении разработчика есть боевой URL,
// тест к нему не подключится.
delete process.env.SUPABASE_DB_URL;
delete process.env.VERCEL;
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-client-cabinet-")), "cabinet.db");
process.env.DATABASE_PATH = databaseFile;
// Токены клиента подписываются MOBILE_TOKEN_SECRET, а без него — STAFF_SESSION_SECRET.
delete process.env.MOBILE_TOKEN_SECRET;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-client-cabinet-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
// Карточка машины ищет фото в Wikimedia Commons (8 секунд таймаута на запрос).
// В тесте сети нет — подменяем модуль целиком, без внешних файлов.
const vehicleImageStub = `data:text/javascript,${encodeURIComponent([
  "export function vehicleImageKey(make, model, year, color) { return [make, model, year ?? '', color ?? ''].join('|'); }",
  "export async function cachedVehicleImages() { return new Map(); }",
  "export async function findVehicleImage() { return null; }",
].join("\n"))}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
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
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { CLIENT_COOKIE_NAME, createClientToken, ensureMobileSchema, hashPassword, readClientToken } = await import("../../src/lib/mobile-auth.server.ts");
const { resetRateLimits } = await import("../../src/lib/rate-limit.ts");
const { sentMessages, resetSentMessages } = await import("../fixtures/wappi-stub.ts");
const managerInvite = await import("../../src/app/api/manager/client-invite/route.ts");
const clientInvite = await import("../../src/app/api/client/invite/route.ts");
const mobileLogin = await import("../../src/app/api/mobile/auth/login/route.ts");
const mobileMe = await import("../../src/app/api/mobile/me/route.ts");
const mobileVehicle = await import("../../src/app/api/mobile/vehicles/[id]/route.ts");
const mobileMileage = await import("../../src/app/api/mobile/vehicles/[id]/mileage/route.ts");

const db = getDb();
const ORIGIN = "https://nnn.local";

type Json = Record<string, unknown>;

function request(pathname: string, init: { method?: string; body?: unknown; rawBody?: string; cookie?: string; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const hasBody = init.body !== undefined || init.rawBody !== undefined;
  if (hasBody) headers["content-type"] = "application/json";
  if (init.cookie) headers.cookie = init.cookie;
  return new Request(`${ORIGIN}${pathname}`, {
    method: init.method ?? (hasBody ? "POST" : "GET"),
    headers,
    body: init.rawBody ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  });
}

async function payload(response: Response): Promise<Json> {
  const text = await response.text();
  try { return JSON.parse(text) as Json; } catch { return { rawText: text }; }
}

function staffCookie(role: "manager" | "owner"): string {
  return `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role))}`;
}

function cookieFor(token: string): string {
  return `${CLIENT_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

/** Cookie сессии клиента из ответа — или null, если сервер её не ставил. */
function sessionCookieFrom(response: Response): string | null {
  const header = response.headers.getSetCookie().find((entry) => entry.startsWith(`${CLIENT_COOKIE_NAME}=`));
  if (!header) return null;
  return header.split(";")[0];
}

function tokenFromCookie(cookie: string): string {
  return decodeURIComponent(cookie.slice(CLIENT_COOKIE_NAME.length + 1));
}

function vehicleContext(id: string | number) {
  return { params: Promise.resolve({ id: String(id) }) };
}

let nextPhone = 7010000000;
let nextLogin = 0;

/** Клиент и его машина — то, что менеджер заводит на приёмке. */
async function customerWithVehicle(options: { mileageKm?: number; dailyKm?: number } = {}) {
  const phone = `+7${++nextPhone}`;
  const name = "Айдос Сериков";
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run(name, phone)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km,
     client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', ?, ?, ?, ?, ?)`)
    .run(customerId, `VIN${phone}`, `777 ABC ${phone.slice(-2)}`, options.mileageKm ?? 60_000, options.dailyKm ?? 50,
      `client_${phone}`, `key_${phone}`, `qr_${phone}`)).lastInsertRowid);
  return { customerId, vehicleId, phone, name };
}

/** Менеджер выписывает приглашение — тот же роут, что кнопка «Пригласить в кабинет». */
async function issueInvite(input: { name: string; phone: string; vehicleId?: number }): Promise<{ secret: string; body: Json }> {
  const response = await managerInvite.POST(request("/api/manager/client-invite", { body: input, cookie: staffCookie("manager") }));
  const body = await payload(response);
  assert.equal(response.status, 200, `менеджер должен выписать приглашение: ${JSON.stringify(body)}`);
  // Приглашение — на /invite/<секрет>, вне /client: старые сборки приложения
  // перехватывают /client/* и экрана приглашения не знают.
  const match = String(body.link).match(/^https?:\/\/[^/]+\/invite\/([A-Za-z0-9_-]{20,})$/);
  assert.ok(match, `в ответе должна быть ссылка на /invite/<секрет>, а пришло ${body.link}`);
  return { secret: match![1], body };
}

/** Клиент открыл ссылку и придумал логин с паролем. */
async function acceptInvite(secret: string, login?: string, password = "secret123"): Promise<{ cookie: string; token: string; login: string; body: Json }> {
  const chosen = login ?? `invited.user${++nextLogin}`;
  const response = await clientInvite.POST(request("/api/client/invite", { body: { token: secret, login: chosen, password } }));
  const body = await payload(response);
  assert.equal(response.status, 200, `кабинет должен создаться: ${JSON.stringify(body)}`);
  const cookie = sessionCookieFrom(response);
  assert.ok(cookie, "вместе с ответом должна прийти cookie сессии — иначе после «Открыть кабинет» гараж ответит 401");
  return { cookie: cookie!, token: tokenFromCookie(cookie!), login: chosen, body };
}

/** Полный путь до кабинета: приёмка → приглашение → логин/пароль → cookie. */
async function openCabinet(options: { mileageKm?: number; dailyKm?: number; login?: string } = {}) {
  const fixture = await customerWithVehicle(options);
  const invite = await issueInvite({ name: fixture.name, phone: fixture.phone, vehicleId: fixture.vehicleId });
  const cabinet = await acceptInvite(invite.secret, options.login);
  const me = await payload(await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie })));
  const accountId = Number((me.account as Json).id);
  return { ...fixture, ...cabinet, secret: invite.secret, accountId };
}

test("менеджер без входа сотрудника приглашение не выпишет", async () => {
  resetRateLimits();
  const response = await managerInvite.POST(request("/api/manager/client-invite", { body: { name: "Кто-то", phone: "+77010000001" } }));
  assert.equal(response.status, 401);
  assert.equal((await payload(response)).error, "Нужен вход сотрудника");
});

test("приглашение → кабинет → мой гараж → машина → пробег", async () => {
  resetRateLimits();
  resetSentMessages();
  const { customerId, vehicleId, phone, name } = await customerWithVehicle({ mileageKm: 60_000, dailyKm: 50 });

  // 1. Менеджер приглашает уже известного клиента: карточка не должна задвоиться.
  const invite = await issueInvite({ name, phone, vehicleId });
  assert.equal(Number(invite.body.customerId), customerId, "приглашение ложится на существующую карточку, а не создаёт вторую с тем же телефоном");
  assert.ok(sentMessages.some((entry) => entry.phone === phone && entry.message.includes(invite.secret)),
    "ссылка должна уйти клиенту в WhatsApp");
  const customers = await db.prepare("SELECT COUNT(*) AS total FROM customers WHERE phone = ?").get<{ total: number }>(phone);
  assert.equal(Number(customers?.total), 1);

  // 2. Клиент открывает ссылку — видит своё имя и хвост телефона.
  const preview = await clientInvite.GET(request(`/api/client/invite?token=${encodeURIComponent(invite.secret)}`));
  assert.equal(preview.status, 200);
  const previewBody = await payload(preview);
  assert.equal(previewBody.name, name);
  assert.equal(previewBody.phone, `···${phone.slice(-4)}`, "телефон показывается не целиком — ссылку могли переслать");
  assert.equal(previewBody.hasVehicle, true);

  // 3. Придумал логин и пароль — сразу в кабинете, без второго ввода пароля.
  const cabinet = await acceptInvite(invite.secret, "aidos01");
  assert.equal(cabinet.body.ok, true);
  assert.equal(cabinet.body.name, name);
  const used = await db.prepare("SELECT used_at FROM client_invites WHERE customer_id = ?").get<{ used_at: string | null }>(customerId);
  assert.ok(used?.used_at, "приглашение погашено");

  // 4. Мой гараж: аккаунт привязан к карточке, машина из приглашения на месте.
  const me = await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie }));
  assert.equal(me.status, 200);
  const garage = await payload(me);
  const account = garage.account as Json;
  assert.equal(account.name, name);
  assert.equal(Number(account.customerId), customerId, "связка с карточкой CRM подтверждена приглашением");
  const vehicles = garage.vehicles as Json[];
  assert.equal(vehicles.length, 1, "в гараже ровно одна машина — та, что указал менеджер");
  assert.equal(Number(vehicles[0].id), vehicleId);
  assert.equal(vehicles[0].make, "Toyota");
  assert.equal(Number(vehicles[0].mileageKm), 60_000);

  // 5. Карточка машины: история пуста, QR для механика нарисован.
  const car = await mobileVehicle.GET(request(`/api/mobile/vehicles/${vehicleId}`, { cookie: cabinet.cookie }), vehicleContext(vehicleId));
  assert.equal(car.status, 200);
  const vehicle = (await payload(car)).vehicle as Json;
  assert.equal(Number(vehicle.id), vehicleId);
  assert.equal(vehicle.plate, `777 ABC ${phone.slice(-2)}`);
  assert.deepEqual(vehicle.history, [], "замен ещё не было");
  assert.ok(String(vehicle.vehicleQrDataUrl).startsWith("data:image/"), "QR машины должен прийти картинкой");

  // 6. Клиент сообщает пробег.
  const saved = await mobileMileage.POST(request(`/api/mobile/vehicles/${vehicleId}/mileage`, { body: { mileageKm: 61_500 }, cookie: cabinet.cookie }), vehicleContext(vehicleId));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json().catch(() => ({}))));
  assert.equal(Number((await payload(saved)).mileageKm), 61_500);
  const stored = await db.prepare("SELECT mileage_km AS mileageKm FROM vehicles WHERE id = ?").get<{ mileageKm: number }>(vehicleId);
  assert.equal(Number(stored?.mileageKm), 61_500, "пробег в карточке машины обновился");
  const reading = await db.prepare(`SELECT mileage_km AS mileageKm, source, verification_status AS status, recorded_by_type AS byType, recorded_by_id AS byId
    FROM mileage_readings WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1`).get<{ mileageKm: number; source: string; status: string; byType: string; byId: number }>(vehicleId);
  assert.deepEqual(
    { mileageKm: Number(reading?.mileageKm), source: reading?.source, status: reading?.status, byType: reading?.byType, byId: Number(reading?.byId) },
    { mileageKm: 61_500, source: "customer_reported", status: "unverified", byType: "customer", byId: Number(account.id) },
    "отметка записана как «со слов клиента», а не как сверенная механиком",
  );
  const audited = await db.prepare("SELECT COUNT(*) AS total FROM audit_events WHERE action = 'client_mileage_reported' AND entity_id = ?")
    .get<{ total: number }>(String(vehicleId));
  assert.equal(Number(audited?.total), 1, "в журнале аудита есть след");

  // 7. Гараж показывает новый пробег.
  const refreshed = (await payload(await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie })))).vehicles as Json[];
  assert.equal(Number(refreshed[0].mileageKm), 61_500);

  // 8. «Столько же» — принимается: машина могла простоять в гараже.
  const same = await mobileMileage.POST(request(`/api/mobile/vehicles/${vehicleId}/mileage`, { body: { mileageKm: 61_500 }, cookie: cabinet.cookie }), vehicleContext(vehicleId));
  assert.equal(same.status, 200);
});

test("приглашение без машины: кабинет пустой, машина появляется после приёмки", async () => {
  resetRateLimits();
  const phone = `+7${++nextPhone}`;
  const invite = await issueInvite({ name: "Бекзат Нурланов", phone });
  const preview = await payload(await clientInvite.GET(request(`/api/client/invite?token=${encodeURIComponent(invite.secret)}`)));
  assert.equal(preview.hasVehicle, false);

  const cabinet = await acceptInvite(invite.secret);
  const empty = await payload(await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie })));
  assert.deepEqual(empty.vehicles, [], "машин пока нет — и это не ошибка");
  const customerId = Number((empty.account as Json).customerId);
  assert.ok(customerId > 0, "карточка CRM всё равно привязана — иначе машина с приёмки в кабинет не попадёт");

  // Клиент приехал, менеджер оформил машину на его телефон.
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, '001 KZ 02', 'Kia', 'Rio', 2021, 'серый', 30000, 40, ?, ?, ?)`)
    .run(customerId, `VIN-late-${phone}`, `client_late_${phone}`, `key_late_${phone}`, `qr_late_${phone}`)).lastInsertRowid);
  const filled = await payload(await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie })));
  assert.deepEqual((filled.vehicles as Json[]).map((vehicle) => Number(vehicle.id)), [vehicleId], "машина появилась без всяких кодов");
});

test("ссылка одноразовая, ошибки приглашения — 400/404, а не 500", async () => {
  resetRateLimits();
  const { name, phone, vehicleId } = await customerWithVehicle();
  const invite = await issueInvite({ name, phone, vehicleId });

  // Невалидные тела до использования ссылки.
  const badJson = await clientInvite.POST(request("/api/client/invite", { rawBody: "<html>504 Gateway Time-out</html>" }));
  assert.equal(badJson.status, 400, "битый JSON — это 400, а не падение");
  const shortPassword = await clientInvite.POST(request("/api/client/invite", { body: { token: invite.secret, login: "goodlogin", password: "123" } }));
  assert.equal(shortPassword.status, 400);
  assert.match(String((await payload(shortPassword)).error), /пароль/i);
  const badLogin = await clientInvite.POST(request("/api/client/invite", { body: { token: invite.secret, login: "Руслан!", password: "secret123" } }));
  assert.equal(badLogin.status, 400);
  assert.match(String((await payload(badLogin)).error), /логин/i);
  // Ни одна из неудач не должна была погасить ссылку.
  assert.equal((await clientInvite.GET(request(`/api/client/invite?token=${encodeURIComponent(invite.secret)}`))).status, 200,
    "после ошибки валидации ссылка продолжает действовать");

  // Логин, который уже занят другим клиентом.
  const other = await openCabinet({ login: "taken.login" });
  assert.ok(other.accountId > 0);
  const taken = await clientInvite.POST(request("/api/client/invite", { body: { token: invite.secret, login: "TAKEN.LOGIN", password: "secret123" } }));
  assert.equal(taken.status, 400, "занятый логин (в любом регистре) — понятная ошибка");
  assert.match(String((await payload(taken)).error), /занят/i);

  // Успех — и ссылка сгорает.
  await acceptInvite(invite.secret);
  const reread = await clientInvite.GET(request(`/api/client/invite?token=${encodeURIComponent(invite.secret)}`));
  assert.equal(reread.status, 404);
  const reuse = await clientInvite.POST(request("/api/client/invite", { body: { token: invite.secret, login: "second.try", password: "secret123" } }));
  assert.equal(reuse.status, 400, "пересланная копия ссылки чужому кабинет не откроет");
  assert.match(String((await payload(reuse)).error), /не действует/i);

  // Мусор и пустота.
  assert.equal((await clientInvite.GET(request("/api/client/invite?token=this-is-not-a-real-invite-token"))).status, 404);
  assert.equal((await clientInvite.GET(request("/api/client/invite"))).status, 404);
});

test("без сессии кабинет отвечает 401 с текстом, а не 500", async () => {
  resetRateLimits();
  const { vehicleId } = await customerWithVehicle();
  for (const [label, response] of [
    ["me", await mobileMe.GET(request("/api/mobile/me"))],
    ["vehicle", await mobileVehicle.GET(request(`/api/mobile/vehicles/${vehicleId}`), vehicleContext(vehicleId))],
    ["mileage", await mobileMileage.POST(request(`/api/mobile/vehicles/${vehicleId}/mileage`, { body: { mileageKm: 70_000 } }), vehicleContext(vehicleId))],
    ["garbage cookie", await mobileMe.GET(request("/api/mobile/me", { cookie: cookieFor("mobile.garbage.signature") }))],
    ["staff cookie instead of client", await mobileMe.GET(request("/api/mobile/me", { cookie: staffCookie("owner") }))],
  ] as const) {
    assert.equal(response.status, 401, `${label}: без клиентской сессии должен быть 401`);
    assert.ok(String((await payload(response)).error).length > 0, `${label}: ошибка должна быть текстом для человека`);
  }
});

test("чужой токен: чужая машина — 404, чужая подпись и отозванное поколение — 401", async () => {
  resetRateLimits();
  const alice = await openCabinet({ mileageKm: 50_000 });
  const bob = await openCabinet({ mileageKm: 80_000 });

  // Алиса с честной сессией лезет в машину Боба.
  const peek = await mobileVehicle.GET(request(`/api/mobile/vehicles/${bob.vehicleId}`, { cookie: alice.cookie }), vehicleContext(bob.vehicleId));
  assert.equal(peek.status, 404, "чужая машина не должна открываться даже с валидной сессией");
  const tamper = await mobileMileage.POST(request(`/api/mobile/vehicles/${bob.vehicleId}/mileage`, { body: { mileageKm: 90_000 }, cookie: alice.cookie }), vehicleContext(bob.vehicleId));
  assert.equal(tamper.status, 404);
  const bobMileage = await db.prepare("SELECT mileage_km AS mileageKm FROM vehicles WHERE id = ?").get<{ mileageKm: number }>(bob.vehicleId);
  assert.equal(Number(bobMileage?.mileageKm), 80_000, "пробег Боба не тронут");
  // Гараж Алисы — только её машина.
  const garage = (await payload(await mobileMe.GET(request("/api/mobile/me", { cookie: alice.cookie })))).vehicles as Json[];
  assert.deepEqual(garage.map((vehicle) => Number(vehicle.id)), [alice.vehicleId]);

  // Токен, подписанный другим секретом (другой сервер, утёкший старый ключ).
  const realSecret = process.env.STAFF_SESSION_SECRET;
  process.env.STAFF_SESSION_SECRET = "another-secret-that-is-long-enough-0123456789";
  const forged = createClientToken(alice.accountId, 1);
  process.env.STAFF_SESSION_SECRET = realSecret;
  assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: cookieFor(forged) }))).status, 401, "чужая подпись не проходит");

  // Токен на несуществующий аккаунт.
  assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: cookieFor(createClientToken(999_999, 1)) }))).status, 401);

  // Смена пароля поднимает поколение токенов — старая сессия на чужом телефоне гаснет.
  await db.prepare("UPDATE client_accounts SET token_version = 2 WHERE id = ?").run(alice.accountId);
  assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: alice.cookie }))).status, 401, "старое поколение отозвано");
  assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: cookieFor(createClientToken(alice.accountId, 2)) }))).status, 200, "новое поколение работает");
});

test("вход по логину, придуманному по приглашению (форма /client/login)", async () => {
  resetRateLimits();
  // Клиент завёл кабинет по ссылке из WhatsApp и придумал логин с буквами —
  // именно такой подсказывает страница приглашения («например, ruslan01»).
  const cabinet = await openCabinet({ login: "ruslan01" });
  // Через неделю он вводит этот логин на /client/login. Сайт и приложение с
  // 1.4.5 шлют его полем login.
  const response = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: cabinet.login, password: "secret123" } }));
  const body = await payload(response);
  assert.equal(response.status, 200, `вход по логину должен работать, а сервер ответил ${response.status}: ${JSON.stringify(body)}`);
  assert.ok(sessionCookieFrom(response), "после входа ставится cookie кабинета");
  assert.equal(Number((body.account as Json).id), cabinet.accountId);

  // Приложения до 1.4.5 шлют тот же логин полем iin — их не бросаем.
  const legacy = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { iin: cabinet.login, password: "secret123" } }));
  assert.equal(legacy.status, 200, "старое приложение с полем iin тоже входит по логину");
});

test("приглашение отдаёт токен и аккаунт в теле — приложение принимает ссылку из WhatsApp у себя", async () => {
  resetRateLimits();
  const cabinet = await openCabinet({ login: "app.invite01" });
  assert.ok(String(cabinet.body.token).startsWith("mobile."), "в ответе приглашения должен быть токен для приложения");
  assert.equal(Number((cabinet.body.account as Json).id), cabinet.accountId, "и аккаунт — приложение сохраняет его в сессию");
  const viaBearer = await mobileMe.GET(request("/api/mobile/me", { headers: { authorization: `Bearer ${cabinet.body.token}` } }));
  assert.equal(viaBearer.status, 200, "по токену из тела открывается гараж");
});

test("тексты входа, восстановления и отказа в регистрации не говорят про ИИН", async () => {
  resetRateLimits();
  const mobileRegister = await import("../../src/app/api/mobile/auth/register/route.ts");
  const mobileReset = await import("../../src/app/api/mobile/auth/reset/route.ts");
  const texts: string[] = [];

  const broken = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { password: "x" } }));
  assert.equal(broken.status, 400);
  texts.push(String((await payload(broken)).error));

  const noSession = await mobileMe.GET(request("/api/mobile/me"));
  assert.equal(noSession.status, 401);
  texts.push(String((await payload(noSession)).error));

  const register = await mobileRegister.POST(request("/api/mobile/auth/register", { body: { iin: "668009761708", password: "secret123", name: "Кто-то", phone: "+77010000000" } }));
  assert.equal(register.status, 403, "самостоятельная регистрация закрыта");
  const registerBody = await payload(register);
  assert.match(String(registerBody.error), /по ссылке из WhatsApp/);
  texts.push(String(registerBody.error));

  const resetEmpty = await mobileReset.POST(request("/api/mobile/auth/reset", { body: {} }));
  assert.equal(resetEmpty.status, 400);
  texts.push(String((await payload(resetEmpty)).error));
  const confirmEmpty = await mobileReset.PUT(request("/api/mobile/auth/reset", { method: "PUT", body: { code: "123456", newPassword: "secret123" } }));
  assert.equal(confirmEmpty.status, 400);
  texts.push(String((await payload(confirmEmpty)).error));

  for (const text of texts) assert.ok(!/ИИН/i.test(text), `клиент не должен видеть «ИИН»: ${text}`);
});

const IIN_A = "668009761708";

/**
 * Старый аккаунт самостоятельной регистрации — такие ещё лежат в базе, хотя
 * заводить их больше нечем (registerClient удалён): ИИН, пароль, логина нет.
 */
async function legacyIinAccount(iin: string, phone: string, name = "Болат Ахметов"): Promise<number> {
  await ensureMobileSchema(db);
  return Number((await db.prepare(`INSERT INTO client_accounts (iin, password_hash, name, phone, customer_id, customer_link_status)
    VALUES (?, ?, ?, ?, NULL, 'unconfirmed')`).run(iin, hashPassword("secret123"), name, phone)).lastInsertRowid);
}

test("старый аккаунт по ИИН входит через поле логина: успех, неверный пароль — 401, кривое тело — 400", async () => {
  resetRateLimits();
  const phone = `+7${++nextPhone}`;
  const legacyId = await legacyIinAccount(IIN_A, phone);
  assert.ok(legacyId > 0);

  const ok = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { iin: IIN_A, password: "secret123" } }));
  assert.equal(ok.status, 200);
  const okBody = await payload(ok);
  assert.ok(String(okBody.token).startsWith("mobile."), "приложению отдаётся токен");
  const cookie = sessionCookieFrom(ok);
  assert.ok(cookie, "сайту ставится cookie");
  assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: cookie! }))).status, 200, "по cookie с входа открывается гараж");
  assert.equal((await mobileMe.GET(request("/api/mobile/me", { headers: { authorization: `Bearer ${okBody.token}` } }))).status, 200, "по Bearer из приложения — тоже");

  const wrong = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { iin: IIN_A, password: "wrong-password" } }));
  assert.equal(wrong.status, 401);
  assert.equal((await payload(wrong)).error, "Неверный логин или пароль");
  assert.equal(sessionCookieFrom(wrong), null, "при отказе cookie не ставится");

  const unknown = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { iin: "526018159081", password: "secret123" } }));
  assert.equal(unknown.status, 401);

  const broken = await mobileLogin.POST(request("/api/mobile/auth/login", { rawBody: "<html>504</html>" }));
  assert.equal(broken.status, 400, "HTML вместо JSON — это 400 с текстом");
  // Подсказка — про логин: слово «ИИН» из интерфейса убрано целиком.
  const brokenText = String((await payload(broken)).error);
  assert.match(brokenText, /логин/);
  assert.ok(!/ИИН/.test(brokenText), "в тексте ошибки не должно быть «ИИН»");
  // Старый аккаунт вводит ИИН в поле «Логин» — сайт шлёт его полем login.
  const viaLoginField = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: IIN_A, password: "secret123" } }));
  assert.equal(viaLoginField.status, 200, "двенадцать цифр в поле логина находят старый аккаунт");
  const noPassword = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { iin: IIN_A, password: "" } }));
  assert.equal(noPassword.status, 400);
});

test("старый кабинет без логина: ИИН наружу не уходит, логин придумывается один раз и дальше вход по нему", async () => {
  resetRateLimits();
  const mobileMeLogin = await import("../../src/app/api/mobile/me/login/route.ts");
  const iin = "990101300123";
  const accountId = await legacyIinAccount(iin, `+7${++nextPhone}`, "Старый Клиент");

  const signedIn = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: iin, password: "secret123" } }));
  assert.equal(signedIn.status, 200);
  const account = (await payload(signedIn)).account as Json;
  // Приложения до 1.4.5 рисовали «ИИН 123456****12» из ответа сервера.
  assert.equal("iin" in account, false, "ИИН в ответе клиенту не уходит");
  assert.equal(account.login, null, "логина нет — кабинет попросит его придумать");
  const cookie = sessionCookieFrom(signedIn)!;
  const me = await payload(await mobileMe.GET(request("/api/mobile/me", { cookie })));
  assert.equal("iin" in (me.account as Json), false, "и в гараже тоже");

  await openCabinet({ login: "taken.by.other" });
  const taken = await mobileMeLogin.POST(request("/api/mobile/me/login", { body: { login: "Taken.By.Other" }, cookie }));
  assert.equal(taken.status, 409, "занятый логин — понятный отказ");
  assert.match(String((await payload(taken)).error), /занят/);
  const bad = await mobileMeLogin.POST(request("/api/mobile/me/login", { body: { login: "Руслан!" }, cookie }));
  assert.equal(bad.status, 409, "правило логина то же, что в приглашении");

  const set = await mobileMeLogin.POST(request("/api/mobile/me/login", { body: { login: "Old.Client" }, cookie }));
  const setBody = await payload(set);
  assert.equal(set.status, 200, JSON.stringify(setBody));
  assert.equal((setBody.account as Json).login, "old.client");
  const again = await mobileMeLogin.POST(request("/api/mobile/me/login", { body: { login: "another.one" }, cookie }));
  assert.equal(again.status, 409, "существующий логин этим путём не меняется");

  const byLogin = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: "old.client", password: "secret123" } }));
  assert.equal(byLogin.status, 200, "дальше клиент входит придуманным логином");
  assert.equal(Number(((await payload(byLogin)).account as Json).id), accountId);
  assert.equal((await mobileMeLogin.POST(request("/api/mobile/me/login", { body: { login: "x.y.z" } }))).status, 401);
});

test("сброс пароля менеджером: из двух кабинетов на номер берётся подтверждённый, старому без логина логин придумывают тут же", async () => {
  resetRateLimits();
  const managerPassword = await import("../../src/app/api/manager/client-password/route.ts");
  const manager = staffCookie("manager");
  // Типичная пара: кабинет по приглашению и старая регистрация по ИИН на тот же номер.
  const cabinet = await openCabinet({ login: "pair.invited" });
  await legacyIinAccount("990101300777", cabinet.phone, "Старая регистрация");
  const reset = await managerPassword.POST(request("/api/manager/client-password", { body: { phone: cabinet.phone, newPassword: "fresh-pass-1" }, cookie: manager }));
  const resetBody = await payload(reset);
  assert.equal(reset.status, 200, `раньше здесь было 409 «укажите ИИН нужного»: ${JSON.stringify(resetBody)}`);
  assert.equal(resetBody.login, "pair.invited", "менеджер видит логин и диктует его клиенту вместе с паролем");
  assert.equal((await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: "pair.invited", password: "fresh-pass-1" } }))).status, 200);

  // Старый кабинет без логина: пароль без логина бесполезен — сервер переспрашивает.
  const phone = `+7${++nextPhone}`;
  const oldId = await legacyIinAccount("990101300888", phone, "Без Логина");
  const ask = await managerPassword.POST(request("/api/manager/client-password", { body: { phone, newPassword: "fresh-pass-2" }, cookie: manager }));
  const askBody = await payload(ask);
  assert.equal(ask.status, 409);
  assert.equal(askBody.code, "login_required");
  assert.ok(!/ИИН/.test(String(askBody.error)), `менеджера не просят про ИИН: ${askBody.error}`);
  const done = await managerPassword.POST(request("/api/manager/client-password", { body: { phone, newPassword: "fresh-pass-2", newLogin: "No.Login.Yet" }, cookie: manager }));
  const doneBody = await payload(done);
  assert.equal(done.status, 200, JSON.stringify(doneBody));
  assert.equal(doneBody.login, "no.login.yet");
  const byNewLogin = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: "no.login.yet", password: "fresh-pass-2" } }));
  assert.equal(byNewLogin.status, 200);
  assert.equal(Number(((await payload(byNewLogin)).account as Json).id), oldId);
});

test("менеджер меняет клиенту логин и пароль из карточки: вместе и по отдельности, занятый логин — отказ", async () => {
  resetRateLimits();
  const managerPassword = await import("../../src/app/api/manager/client-password/route.ts");
  const manager = staffCookie("manager");
  const cabinet = await openCabinet({ login: "rename.from" });
  const other = await openCabinet({ login: "rename.taken" });

  // Только логин — пароль прежний, клиент входит новым логином со старым паролем.
  const renamed = await managerPassword.POST(request("/api/manager/client-password", { body: { customerId: cabinet.customerId, newLogin: "Rename.To" }, cookie: manager }));
  const renamedBody = await payload(renamed);
  assert.equal(renamed.status, 200, JSON.stringify(renamedBody));
  assert.equal(renamedBody.login, "rename.to");
  assert.equal(renamedBody.loginChanged, true);
  assert.equal(renamedBody.passwordChanged, false);
  assert.equal((await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: "rename.to", password: "secret123" } }))).status, 200);
  assert.equal((await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: "rename.from", password: "secret123" } }))).status, 401, "старый логин больше не входит");

  // Логин и пароль разом.
  const both = await managerPassword.POST(request("/api/manager/client-password", { body: { customerId: cabinet.customerId, newLogin: "rename.final", newPassword: "brand-new-9" }, cookie: manager }));
  assert.equal(both.status, 200, JSON.stringify(await payload(both)));
  assert.equal((await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: "rename.final", password: "brand-new-9" } }))).status, 200);

  // Чужой логин — понятный отказ, свой не меняется.
  const clash = await managerPassword.POST(request("/api/manager/client-password", { body: { customerId: cabinet.customerId, newLogin: "rename.taken" }, cookie: manager }));
  const clashBody = await payload(clash);
  assert.equal(clash.status, 409);
  assert.match(String(clashBody.error), /занят/);
  assert.equal((await mobileLogin.POST(request("/api/mobile/auth/login", { body: { login: other.login, password: "secret123" } }))).status, 200, "чужой кабинет не тронут");

  // Ни логина, ни пароля — нечего менять.
  assert.equal((await managerPassword.POST(request("/api/manager/client-password", { body: { customerId: cabinet.customerId }, cookie: manager }))).status, 400);
});

test("повторное приглашение клиенту с кабинетом называет его логин", async () => {
  resetRateLimits();
  const cabinet = await openCabinet({ login: "known.login" });
  const again = await managerInvite.POST(request("/api/manager/client-invite", { body: { name: cabinet.name, phone: cabinet.phone }, cookie: staffCookie("manager") }));
  const body = await payload(again);
  assert.equal(body.existingAccount, true);
  assert.match(String(body.message), /Ваш логин: known\.login/, "без логина клиент ходил по кругу «пришлите ссылку» — «вот вход»");
  assert.ok(!/ИИН/.test(String(body.message)));
});

test("подбор пароля к одному аккаунту упирается в 429", async () => {
  resetRateLimits();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { iin: IIN_A, password: `guess-${attempt}` } }));
    assert.equal(response.status, 401, `попытка ${attempt + 1} — обычный отказ`);
  }
  const blocked = await mobileLogin.POST(request("/api/mobile/auth/login", { body: { iin: IIN_A, password: "secret123" } }));
  assert.equal(blocked.status, 429, "одиннадцатая попытка — даже с верным паролем — режется");
  assert.ok(blocked.headers.get("retry-after"), "клиенту говорят, когда повторить");
  assert.match(String((await payload(blocked)).error), /Слишком много попыток/);
});

test("продление сессии: свежую не трогаем, на исходе — перевыпускаем, просроченную — 401", async () => {
  resetRateLimits();
  const cabinet = await openCabinet();
  const issued = readClientToken(request("/x", { cookie: cabinet.cookie }));
  assert.ok(issued, "токен из cookie читается");

  // Свежая сессия (90 дней впереди) — Set-Cookie в ответе не нужен.
  const fresh = await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie }));
  assert.equal(fresh.status, 200);
  assert.equal(sessionCookieFrom(fresh), null, "на каждый запрос токен не перевыпускается");

  const realNow = Date.now;
  const DAY = 86_400_000;
  try {
    // Прошло 70 дней: до конца меньше трети срока — кабинет должен продлить сам.
    Date.now = () => realNow() + 70 * DAY;
    const renewed = await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie }));
    assert.equal(renewed.status, 200, "старый токен ещё действует");
    const renewedCookie = sessionCookieFrom(renewed);
    assert.ok(renewedCookie, "на исходе срока сервер выписывает новую cookie");
    const renewedClaim = readClientToken(request("/x", { cookie: renewedCookie! }));
    assert.ok(renewedClaim, "новый токен читается");
    assert.equal(renewedClaim!.accountId, issued!.accountId, "тот же аккаунт");
    assert.ok(renewedClaim!.expiresAt > issued!.expiresAt + 60 * DAY / 1000, "срок отодвинулся ещё на ~90 дней от сегодня");

    // Прошло 91 день: исходная сессия истекла, продлённая — живёт.
    Date.now = () => realNow() + 91 * DAY;
    assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: cabinet.cookie }))).status, 401, "просроченный токен не пускает");
    assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: renewedCookie! }))).status, 200, "тот, кто заходил, остался в кабинете");

    // Через 200 дней без единого захода — вход заново, как и обещано.
    Date.now = () => realNow() + 200 * DAY;
    assert.equal((await mobileMe.GET(request("/api/mobile/me", { cookie: renewedCookie! }))).status, 401);
  } finally {
    Date.now = realNow;
  }
});

test("ввод пробега: 400 на мусор, 409 ниже отметки сервиса и на дикий скачок", async () => {
  resetRateLimits();
  const cabinet = await openCabinet({ mileageKm: 60_000 });
  const { vehicleId, cookie } = cabinet;
  const post = (body: unknown, id: string | number = vehicleId, rawBody?: string) =>
    mobileMileage.POST(request(`/api/mobile/vehicles/${id}/mileage`, rawBody === undefined ? { body, cookie } : { rawBody, cookie }), vehicleContext(id));

  assert.equal((await post(undefined, vehicleId, "<html>504</html>")).status, 400, "HTML вместо JSON — 400");
  assert.equal((await post({ mileageKm: "много" })).status, 400);
  assert.equal((await post({ mileageKm: -5 })).status, 400);
  assert.equal((await post({ mileageKm: 12.5 })).status, 400);
  assert.equal((await post({ mileageKm: 70_000 }, "abc")).status, 404, "не число в адресе — 404, не 500");
  assert.equal((await post({ mileageKm: 70_000 }, 999_999)).status, 404);

  // Механик сверил одометр: 70 000. Ниже этой отметки клиент опуститься не может.
  await db.prepare(`INSERT INTO mileage_readings (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
    VALUES (?, 70000, 'mechanic_verified', 'verified', 'employee', 1, 'сверено при замене')`).run(vehicleId);
  await db.prepare("UPDATE vehicles SET mileage_km = 70000 WHERE id = ?").run(vehicleId);

  const below = await post({ mileageKm: 65_000 });
  assert.equal(below.status, 409);
  assert.match(String((await payload(below)).error), /70\s?000/, "в ошибке названа отметка сервиса");

  const jump = await post({ mileageKm: 130_000 });
  assert.equal(jump.status, 409, "скачок больше 50 000 от сверки — просим перепроверить");
  assert.match(String((await payload(jump)).error), /скачок/i);

  // Храповика нет: два приёмлемых шага подряд не дают уехать за предел от сверки.
  assert.equal((await post({ mileageKm: 110_000 })).status, 200);
  assert.equal((await post({ mileageKm: 125_000 })).status, 409, "опора — отметка механика, а не собственная предыдущая цифра клиента");

  const stored = await db.prepare("SELECT mileage_km AS mileageKm FROM vehicles WHERE id = ?").get<{ mileageKm: number }>(vehicleId);
  assert.equal(Number(stored?.mileageKm), 110_000);
});
