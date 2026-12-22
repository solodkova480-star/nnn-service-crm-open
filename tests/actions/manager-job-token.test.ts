import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Карточка задания у менеджера: кнопки «Новый QR» и «Отозвать QR».
 *
 * Обе дёргают один маршрут — POST /api/manager/job-token с { jobId, action }.
 * Здесь поднимается настоящая SQLite-база со всей схемой и вызывается
 * настоящий обработчик. Проверяем то, что обещает карточка:
 *  - «Новый QR» отдаёт картинку (data-URL PNG), код задания и срок — ровно те
 *    поля, из которых page.tsx собирает панель `reissuedQr`;
 *  - новый QR открывает работу у механика (через настоящий /api/mechanic/consume),
 *    а старый после этого мёртв;
 *  - «Отозвать QR» убирает токены, открытую работу возвращает в очередь, и
 *    после отзыва можно выпустить новый;
 *  - закрытое, отменённое и несуществующее задание — 409, кривое тело — 400,
 *    без сессии или с сессией механика — 401; ни один случай не даёт 500.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/manager-job-token.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-job-token-")), "job-token.db");
process.env.DATABASE_PATH = databaseFile;
// Тест ходит только в локальную SQLite: боевые подключения отключаем, даже
// если они есть в окружении разработчика.
delete process.env.SUPABASE_DB_URL;
delete process.env.DATABASE_URL;
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-job-token-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";
// Домен для ссылки внутри QR берётся из окружения, а не из заголовков.
process.env.APP_PUBLIC_ORIGIN = "https://crm.nnn-test.kz";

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
      return target.endsWith(".json")
        ? { url, shortCircuit: true, importAttributes: { type: "json" } }
        : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { sha256 } = await import("../../src/lib/receipt-verifier.ts");
const jobTokenRoute = await import("../../src/app/api/manager/job-token/route.ts");
const consumeRoute = await import("../../src/app/api/mechanic/consume/route.ts");

const db = getDb();
assert.equal(db.dialect, "sqlite", "тест должен идти в локальную SQLite, а не в бой");

const MECHANIC_TOKEN_TTL_MS = 48 * 60 * 60_000;

/** Общий задник цеха: механик, менеджер, масло и бочка. */
const mechanicId = Number((await db.prepare("INSERT INTO employees (name, role, active) VALUES ('Данияр', 'mechanic', 1)").run()).lastInsertRowid);
const managerId = Number((await db.prepare("INSERT INTO managers (name, active) VALUES ('Асель', 1)").run()).lastInsertRowid);
const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Ravenol VMP', '5W-30', 'VW 504 00', 350000)`).run()).lastInsertRowid);
const containerId = Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status)
  VALUES (?, 'BARREL-JT-001', 20000, 20000, 'open')`).run(productId)).lastInsertRowid);

let sequence = 0;

type JobStatus = "ready" | "in_progress" | "completed" | "cancelled";

/**
 * Задание в очереди — то, что оставляет после себя приёмка: клиент, машина,
 * платёж, работа, позиция масла и (если нужно) уже выпущенный QR-токен.
 * У задания в работе токен помечен использованным — так его оставляет
 * механик, открыв работу.
 */
async function createJob(status: JobStatus, options: { withToken?: boolean } = {}): Promise<{ id: number; code: string; token: string | null }> {
  sequence += 1;
  const suffix = String(sequence).padStart(4, "0");
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)")
    .run("Айдос Сериков", `+7701200${suffix}`)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles
    (customer_id, vin, plate, make, model, year, color, mileage_km, estimated_daily_km, client_access_id, identifier_key, qr_public_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, 50, ?, ?, ?)`)
    .run(customerId, `VINJT${suffix}0000000000`, `777 JT ${suffix}`, `client_jt_${suffix}`, `key_jt_${suffix}`, `qr_jt_${suffix}`)).lastInsertRowid);
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments
    (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, 1500000, 'kaspi', 'kaspi', 'confirmed')`).run(customerId, managerId)).lastInsertRowid);
  const code = `JT-${suffix}`;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs
    (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km)
    VALUES (?, ?, ?, ?, ?, ?, 'engine', ?, 60000)`)
    .run(code, customerId, vehicleId, mechanicId, managerId, paymentId, status)).lastInsertRowid);
  await db.prepare(`INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml)
    VALUES (?, 'engine', ?, ?, 4000)`).run(jobId, productId, containerId);

  let token: string | null = null;
  if (options.withToken) {
    token = randomBytes(32).toString("base64url");
    const usedAt = status === "ready" ? null : new Date().toISOString();
    await db.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at, used_at) VALUES (?, ?, ?, ?)")
      .run(jobId, sha256(token), new Date(Date.now() + MECHANIC_TOKEN_TTL_MS).toISOString(), usedAt);
  }
  return { id: jobId, code, token };
}

function cookieFor(role: "manager" | "owner" | "mechanic", employeeId?: number): string {
  return `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession(role, employeeId))}`;
}

const managerCookie = cookieFor("manager");

type TokenPayload = {
  error?: string;
  jobCode?: string;
  status?: string;
  revokedTokens?: number;
  returnedToQueue?: boolean;
  token?: string;
  expiresAt?: string;
  qrDataUrl?: string;
};

/** Ровно тот запрос, что шлёт manageJobToken() в src/app/manager/page.tsx. */
async function manageToken(body: unknown, cookie: string | null = managerCookie, rawBody?: string): Promise<{ status: number; contentType: string; payload: TokenPayload }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const response = await jobTokenRoute.POST(new Request("https://crm.nnn-test.kz/api/manager/job-token", {
    method: "POST",
    headers,
    body: rawBody ?? JSON.stringify(body),
  }));
  const payload = await response.json().catch(() => ({})) as TokenPayload;
  return { status: response.status, contentType: response.headers.get("content-type") ?? "", payload };
}

/** Механик наводит камеру на QR: то, что делает страница /mechanic. */
async function mechanicOpens(token: string): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await consumeRoute.POST(new Request("https://crm.nnn-test.kz/api/mechanic/consume", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieFor("mechanic", mechanicId) },
    body: JSON.stringify({ token }),
  }));
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, payload };
}

async function tokensOf(jobId: number): Promise<Array<{ token_hash: string; used_at: string | null; expires_at: string }>> {
  return db.prepare("SELECT token_hash, used_at, expires_at FROM service_job_tokens WHERE job_id = ? ORDER BY id")
    .all<{ token_hash: string; used_at: string | null; expires_at: string }>(jobId);
}

async function statusOf(jobId: number): Promise<string> {
  const row = await db.prepare("SELECT status FROM service_jobs WHERE id = ?").get<{ status: string }>(jobId);
  return String(row?.status ?? "нет записи");
}

async function auditActions(jobId: number): Promise<string[]> {
  const rows = await db.prepare("SELECT action FROM audit_events WHERE entity_type = 'service_job' AND entity_id = ? ORDER BY id")
    .all<{ action: string }>(String(jobId));
  return rows.map((row) => row.action);
}

/** QR приходит картинкой: data-URL с настоящим PNG внутри. */
function assertQrImage(qrDataUrl: unknown): void {
  assert.equal(typeof qrDataUrl, "string", "qrDataUrl должен быть строкой — это src для <img>");
  const value = String(qrDataUrl);
  assert.match(value, /^data:image\/png;base64,/, "карточка ждёт data-URL картинки PNG");
  const png = Buffer.from(value.slice("data:image/png;base64,".length), "base64");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "внутри data-URL должен быть PNG, а не пустая строка");
  assert.ok(png.length > 500, `QR на 320px не может быть ${png.length} байт`);
}

test("«Новый QR» по заданию, которое ждёт механика: ответ содержит всё, что рисует карточка", async () => {
  const job = await createJob("ready", { withToken: true });
  const oldHash = sha256(job.token!);

  const { status, contentType, payload } = await manageToken({ jobId: job.id, action: "reissue" });
  assert.equal(status, 200, `ожидали 200, получили ${status}: ${payload.error ?? ""}`);
  assert.match(contentType, /application\/json/, "клиент делает response.json() — ответ обязан быть JSON");

  // Поля, из которых page.tsx собирает панель reissuedQr: jobCode, qrDataUrl, expiresAt.
  assert.equal(payload.jobCode, job.code);
  assertQrImage(payload.qrDataUrl);
  assert.equal(typeof payload.token, "string");
  assert.ok(payload.token!.length >= 40, "токен на 32 байта в base64url — не меньше 43 символов");
  const ttlMs = new Date(String(payload.expiresAt)).getTime() - Date.now();
  assert.ok(Math.abs(ttlMs - MECHANIC_TOKEN_TTL_MS) < 60_000, `срок действия должен быть 48 часов, а не ${Math.round(ttlMs / 3_600_000)} ч`);
  assert.equal(payload.revokedTokens, 1, "старый QR при выпуске нового отзывается");
  assert.equal(payload.returnedToQueue, false);
  assert.equal(payload.status, "ready");

  // В базе — ровно один живой токен, и это новый.
  const tokens = await tokensOf(job.id);
  assert.equal(tokens.length, 1, "старый токен удалён, новый записан");
  assert.equal(tokens[0].token_hash, sha256(payload.token!), "в базе хранится хэш именно выданного токена");
  assert.notEqual(tokens[0].token_hash, oldHash);
  assert.equal(tokens[0].used_at, null, "новый QR ещё никем не открыт");
  assert.equal(await statusOf(job.id), "ready");
  assert.ok((await auditActions(job.id)).includes("job_token_reissued"), "выпуск нового QR попадает в журнал");
});

test("новый QR действительно открывает работу у механика, а старый после выпуска мёртв", async () => {
  const job = await createJob("ready", { withToken: true });
  const { status, payload } = await manageToken({ jobId: job.id, action: "reissue" });
  assert.equal(status, 200);

  const stale = await mechanicOpens(job.token!);
  assert.equal(stale.status, 409, "по старому QR механик не должен войти");
  assert.equal(typeof stale.payload.error, "string");

  const fresh = await mechanicOpens(payload.token!);
  assert.equal(fresh.status, 200, `новый QR должен открыть работу: ${String(fresh.payload.error ?? "")}`);
  assert.equal(fresh.payload.status, "job_authorized");
  assert.equal((fresh.payload.job as Record<string, unknown>).code, job.code);
  assert.equal(await statusOf(job.id), "in_progress", "после сканирования работа переходит в «в работе»");
});

test("«Отозвать QR» у ожидающего задания: токен исчезает, механик по старому QR не входит, статус остаётся ready", async () => {
  const job = await createJob("ready", { withToken: true });
  const { status, payload } = await manageToken({ jobId: job.id, action: "revoke" });
  assert.equal(status, 200, payload.error);
  assert.equal(payload.jobCode, job.code);
  assert.equal(payload.revokedTokens, 1);
  assert.equal(payload.returnedToQueue, false, "работа и так ждала механика — в очередь возвращать нечего");
  assert.equal(payload.qrDataUrl, undefined, "при отзыве картинки нет — клиент сбрасывает reissuedQr");

  assert.equal((await tokensOf(job.id)).length, 0, "активных токенов не осталось");
  assert.equal(await statusOf(job.id), "ready");
  const attempt = await mechanicOpens(job.token!);
  assert.equal(attempt.status, 409, "отозванный QR не открывает работу");
  assert.ok((await auditActions(job.id)).includes("job_token_revoked"));
});

test("отзыв у работы, которую механик уже открыл: она возвращается в очередь", async () => {
  const job = await createJob("in_progress", { withToken: true });
  const { status, payload } = await manageToken({ jobId: job.id, action: "revoke" });
  assert.equal(status, 200, payload.error);
  assert.equal(payload.returnedToQueue, true, "клиент по этому флагу пишет «работа вернулась в очередь — выдайте новый QR»");
  assert.equal(payload.revokedTokens, 1);
  assert.equal(await statusOf(job.id), "ready", "иначе работу нельзя ни закрыть, ни переоткрыть");
  assert.equal((await tokensOf(job.id)).length, 0);
  const attempt = await mechanicOpens(job.token!);
  assert.equal(attempt.status, 409, "продолжить по старому QR тоже нельзя");
});

test("после отзыва можно выпустить новый QR — и по нему механик открывает работу", async () => {
  const job = await createJob("ready", { withToken: true });
  const revoke = await manageToken({ jobId: job.id, action: "revoke" });
  assert.equal(revoke.status, 200, revoke.payload.error);
  assert.equal((await tokensOf(job.id)).length, 0);

  const reissue = await manageToken({ jobId: job.id, action: "reissue" });
  assert.equal(reissue.status, 200, reissue.payload.error);
  assert.equal(reissue.payload.revokedTokens, 0, "отзывать было нечего — это не ошибка");
  assertQrImage(reissue.payload.qrDataUrl);
  assert.equal((await tokensOf(job.id)).length, 1);

  const opened = await mechanicOpens(reissue.payload.token!);
  assert.equal(opened.status, 200, String(opened.payload.error ?? ""));
  assert.equal(await statusOf(job.id), "in_progress");
});

test("отзыв у задания без активных QR не падает: revokedTokens = 0", async () => {
  const job = await createJob("ready");
  const { status, payload } = await manageToken({ jobId: job.id, action: "revoke" });
  assert.equal(status, 200, payload.error);
  assert.equal(payload.revokedTokens, 0, "клиент по нулю пишет «активных QR не было»");
  assert.equal(payload.returnedToQueue, false);
});

test("«Новый QR» по работе в статусе in_progress (через API): работа возвращается в очередь, выдан новый токен", async () => {
  // На карточке кнопки «Новый QR» для работы «в работе» нет — но маршрут это
  // разрешает и обязан вести себя предсказуемо: старый токен отозван, статус ready.
  const job = await createJob("in_progress", { withToken: true });
  const { status, payload } = await manageToken({ jobId: job.id, action: "reissue" });
  assert.equal(status, 200, payload.error);
  assert.equal(payload.returnedToQueue, true);
  assert.equal(payload.revokedTokens, 1);
  assertQrImage(payload.qrDataUrl);
  assert.equal(await statusOf(job.id), "ready");
  const tokens = await tokensOf(job.id);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].used_at, null);
});

test("завершённое задание: ни новый QR, ни отзыв — 409 с понятным текстом, токены не трогаются", async () => {
  const job = await createJob("completed", { withToken: true });
  const before = await tokensOf(job.id);

  const reissue = await manageToken({ jobId: job.id, action: "reissue" });
  assert.equal(reissue.status, 409, "закрытой работе новый QR не положен, но это не 500");
  assert.match(String(reissue.payload.error), /заверш|отмен/i, "клиент показывает payload.error — текст должен объяснять причину");
  assert.equal(reissue.payload.qrDataUrl, undefined);

  const revoke = await manageToken({ jobId: job.id, action: "revoke" });
  assert.equal(revoke.status, 409);
  assert.match(String(revoke.payload.error), /заверш|отмен/i);

  assert.deepEqual(await tokensOf(job.id), before, "у закрытой работы история токенов остаётся как была");
  assert.equal(await statusOf(job.id), "completed");
});

test("отменённое задание: 409, статус не меняется", async () => {
  const job = await createJob("cancelled");
  const { status, payload } = await manageToken({ jobId: job.id, action: "reissue" });
  assert.equal(status, 409);
  assert.match(String(payload.error), /заверш|отмен/i);
  assert.equal(await statusOf(job.id), "cancelled");
  assert.equal((await tokensOf(job.id)).length, 0);
});

test("несуществующее (чужое) задание: 409 «Задание не найдено», а не 500", async () => {
  const { status, payload } = await manageToken({ jobId: 987654321, action: "reissue" });
  assert.notEqual(status, 500, "ошибка данных не должна превращаться в 500");
  assert.equal(status, 409);
  assert.match(String(payload.error), /не найдено/i);
});

test("без сессии сотрудника — 401, база не тронута", async () => {
  const job = await createJob("ready", { withToken: true });
  const before = await tokensOf(job.id);

  const anonymous = await manageToken({ jobId: job.id, action: "reissue" }, null);
  assert.equal(anonymous.status, 401);
  assert.equal(typeof anonymous.payload.error, "string", "клиент покажет payload.error — он должен быть");

  const forged = await manageToken({ jobId: job.id, action: "revoke" }, `${STAFF_COOKIE_NAME}=${encodeURIComponent("bogus.signature")}`);
  assert.equal(forged.status, 401);

  assert.deepEqual(await tokensOf(job.id), before, "без входа токены не меняются");
  assert.equal(await statusOf(job.id), "ready");
});

test("механик не управляет QR: его сессия получает 401", async () => {
  const job = await createJob("ready", { withToken: true });
  const { status } = await manageToken({ jobId: job.id, action: "revoke" }, cookieFor("mechanic", mechanicId));
  assert.equal(status, 401, "отзывать и выпускать QR могут только менеджер и владелец");
  assert.equal((await tokensOf(job.id)).length, 1);
});

test("владелец управляет QR так же, как менеджер", async () => {
  const job = await createJob("ready", { withToken: true });
  const { status, payload } = await manageToken({ jobId: job.id, action: "reissue" }, cookieFor("owner"));
  assert.equal(status, 200, payload.error);
  assertQrImage(payload.qrDataUrl);
});

test("кривое тело запроса — 400 с текстом, а не 500", async () => {
  const cases: Array<{ label: string; body?: unknown; raw?: string }> = [
    { label: "пустой объект", body: {} },
    { label: "jobId строкой", body: { jobId: "12", action: "reissue" } },
    { label: "неизвестное действие", body: { jobId: 1, action: "delete" } },
    { label: "jobId ноль", body: { jobId: 0, action: "revoke" } },
    { label: "jobId отрицательный", body: { jobId: -5, action: "revoke" } },
    { label: "не JSON", raw: "это не json" },
    { label: "пустое тело", raw: "" },
  ];
  for (const item of cases) {
    const { status, payload } = await manageToken(item.body, managerCookie, item.raw);
    assert.equal(status, 400, `${item.label}: ожидали 400, получили ${status}`);
    assert.equal(typeof payload.error, "string", `${item.label}: клиент показывает payload.error`);
  }
});

test("двойной клик по «Новый QR»: живым остаётся только второй токен — первый молча умирает", async () => {
  // Кнопка на карточке не блокируется на время запроса, поэтому два клика
  // подряд — реальный сценарий. Маршрут ведёт себя корректно (в базе один
  // токен), но менеджер, показавший механику ПЕРВЫЙ QR, покажет уже мёртвый.
  const job = await createJob("ready", { withToken: true });
  const first = await manageToken({ jobId: job.id, action: "reissue" });
  const second = await manageToken({ jobId: job.id, action: "reissue" });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.notEqual(first.payload.token, second.payload.token);
  assert.equal((await tokensOf(job.id)).length, 1, "в базе не накапливаются токены");

  const staleAttempt = await mechanicOpens(first.payload.token!);
  assert.equal(staleAttempt.status, 409, "первый QR уже отозван вторым выпуском");
  const freshAttempt = await mechanicOpens(second.payload.token!);
  assert.equal(freshAttempt.status, 200, String(freshAttempt.payload.error ?? ""));
});

test("ссылка внутри QR ведёт на страницу механика доверенного домена", async () => {
  // Саму картинку не декодируем; проверяем контракт: домен берётся из
  // APP_PUBLIC_ORIGIN, а не из заголовков запроса — иначе подменённый Host
  // отправил бы механика на чужой сайт. Маршрут строит payload как
  // `${origin}/mechanic?token=...`; убеждаемся, что даже с чужим Host QR тот же.
  const job = await createJob("ready");
  const spoofed = await jobTokenRoute.POST(new Request("https://crm.nnn-test.kz/api/manager/job-token", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: managerCookie, host: "evil.example", "x-forwarded-host": "evil.example" },
    body: JSON.stringify({ jobId: job.id, action: "reissue" }),
  }));
  assert.equal(spoofed.status, 200);
  const payload = await spoofed.json() as TokenPayload;
  assertQrImage(payload.qrDataUrl);
  // Тот же токен, закодированный под доверенным доменом, даёт ту же картинку.
  const QRCode = (await import("qrcode")).default;
  const expected = await QRCode.toDataURL(`https://crm.nnn-test.kz/mechanic?token=${encodeURIComponent(payload.token!)}`,
    { width: 320, margin: 2, errorCorrectionLevel: "M", color: { dark: "#10231b", light: "#ffffff" } });
  assert.equal(payload.qrDataUrl, expected, "QR должен указывать на доверенный домен, а не на Host из запроса");
});
