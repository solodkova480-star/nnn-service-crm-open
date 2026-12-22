import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Оценка клиента после замены: подписанная ссылка, публичный маршрут,
 * одна оценка на работу, алерт владельцу на низкую, сводка для кабинета.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/job-rating.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-rating-")), "rating.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-ratings-0123456789abc";
process.env.MANAGER_ACCESS_PIN = "manager-test-pin-0123456";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
// Wappi «подключён» заглушкой: алерт владельцу должен попытаться уйти.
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
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const { setSetting, SETTING_KEYS } = await import("../../src/lib/settings.server.ts");
const { ratingLink, ratingToken, verifyRatingToken, ratingsSummary } = await import("../../src/lib/job-ratings.server.ts");
const { buildCompletionMessage } = await import("../../src/lib/whatsapp-messages.ts");
const wappi = await import("../fixtures/wappi-stub.ts") as { sentMessages?: Array<{ phone: string; message: string }>; sent?: Array<{ phone: string; message: string }> };
const ratingRoute = await import("../../src/app/api/public/rating/route.ts");

const db = getDb();
const mechanic = await createMechanic({ name: "Данияр Тестов", phone: "+77010000001", login: "daniyar.rt", password: "secret-123" }, { actorType: "owner", actorId: "owner" }, db);
await setSetting(SETTING_KEYS.ownerAlertPhone, "+77770000000", db);
let sequence = 0;

async function newJob(status: "completed" | "ready" = "completed") {
  sequence += 1;
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES (?, ?)").run("Айдос Сериков", `+7702${String(3_000_000 + sequence).padStart(7, "0")}`)).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles (customer_id, vin, plate, make, model, year, color, mileage_km, qr_public_id, client_access_id)
    VALUES (?, ?, ?, 'Toyota', 'Camry', 2019, 'белый', 60000, ?, ?)`).run(customerId, `VINRATE${String(sequence).padStart(10, "0")}`, `${300 + sequence} RT 02`, `qr_rate_${sequence}`, `client_rate_${sequence}`)).lastInsertRowid);
  const paymentId = Number((await db.prepare("INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status) VALUES (?, 1, 2000000, 'kaspi', 'kaspi', 'confirmed')").run(customerId)).lastInsertRowid);
  const code = `NNN-RT-${String(sequence).padStart(4, "0")}`;
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, completed_at)
    VALUES (?, ?, ?, ?, 1, ?, 'engine', ?, ?)`).run(code, customerId, vehicleId, mechanic.id, paymentId, status, status === "completed" ? new Date().toISOString() : null)).lastInsertRowid);
  return { jobId, code, customerId };
}

async function get(token: string) {
  const response = await ratingRoute.GET(new Request(`https://nnn.test/api/public/rating?token=${encodeURIComponent(token)}`));
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}
async function post(body: unknown) {
  const response = await ratingRoute.POST(new Request("https://nnn.test/api/public/rating", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}
function sentMessages() {
  return wappi.sentMessages ?? wappi.sent ?? [];
}

test("ссылка подписана: свой токен проходит, подделанный и чужой номер — нет", () => {
  const token = ratingToken(42);
  assert.match(token, /^42-[A-Za-z0-9_-]{20}$/);
  assert.equal(verifyRatingToken(token), 42);
  assert.equal(verifyRatingToken(token.replace(/.$/, (char) => (char === "A" ? "B" : "A"))), null, "испорченная подпись не проходит");
  assert.equal(verifyRatingToken(`43-${token.split("-")[1]}`), null, "подпись от другой работы не подходит");
  assert.equal(verifyRatingToken("мусор"), null);
  assert.equal(ratingLink("https://example.com/", 42), `https://example.com/rate/${token}`);
  const message = buildCompletionMessage({ customerName: "Айдос", make: "Toyota", model: "Camry", plate: "111 AAA 02", mileageKm: 60000, nextServiceKm: 70000, items: [], ratingUrl: "https://nnn.test/rate/x" });
  assert.match(message, /Оцените работу одним нажатием: https:\/\/nnn\.test\/rate\/x/);
});

test("оценка 5 с комментарием: сохраняется, повтор меняет, а не дублирует; владельцу тревоги нет", async () => {
  const job = await newJob();
  const token = ratingToken(job.jobId);
  const context = await get(token);
  assert.equal(context.status, 200, JSON.stringify(context.body));
  assert.equal(context.body.jobCode, job.code);
  assert.equal(context.body.existing, null);

  const before = sentMessages().length;
  const first = await post({ token, score: 5, comment: "Быстро и чисто" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.alerted, false);
  const again = await post({ token, score: 4, comment: "Быстро, но подождал" });
  assert.equal(again.status, 200);
  const rows = await db.prepare("SELECT score, comment FROM job_ratings WHERE job_id = ?").all<{ score: number; comment: string }>(job.jobId);
  assert.deepEqual(rows, [{ score: 4, comment: "Быстро, но подождал" }], "одна строка на работу, последняя оценка побеждает");
  assert.equal(sentMessages().length, before, "хорошая оценка владельца не беспокоит");
  const shown = await get(token);
  assert.deepEqual(shown.body.existing, { score: 4, comment: "Быстро, но подождал" });
});

test("низкая оценка уходит владельцу в WhatsApp с телефоном клиента — один раз", async () => {
  const job = await newJob();
  const token = ratingToken(job.jobId);
  const before = sentMessages().length;
  const low = await post({ token, score: 2, comment: "Пятно масла на коврике" });
  assert.equal(low.status, 200, JSON.stringify(low.body));
  assert.equal(low.body.alerted, true);
  const alerts = sentMessages().slice(before);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].phone, "+77770000000");
  assert.match(alerts[0].message, /низкая оценка ★★☆☆☆/);
  assert.match(alerts[0].message, /Пятно масла на коврике/);
  assert.match(alerts[0].message, new RegExp(job.code));
  assert.match(alerts[0].message, /Позвонить: \+7702/);
  // Правка низкой на низкую — второго сообщения нет.
  const edited = await post({ token, score: 1, comment: "Пятно масла на коврике, и опоздали" });
  assert.equal(edited.body.alerted, false);
  assert.equal(sentMessages().length, before + 1);
});

test("незавершённую работу оценить нельзя, кривой токен — 404, оценка вне 1–5 — 400", async () => {
  const open = await newJob("ready");
  const notYet = await post({ token: ratingToken(open.jobId), score: 5, comment: "" });
  assert.equal(notYet.status, 409);
  assert.match(String(notYet.body.error), /ещё не завершена/);
  assert.equal((await get("999-AAAAAAAAAAAAAAAAAAAA")).status, 404);
  const done = await newJob();
  assert.equal((await post({ token: ratingToken(done.jobId), score: 6, comment: "" })).status, 400);
  assert.equal((await post({ token: ratingToken(done.jobId), score: 0, comment: "" })).status, 400);
});

test("сводка для владельца: средний балл, разбивка, свежие комментарии, по механикам", async () => {
  const summary = await ratingsSummary(db, { from: null, to: null });
  assert.ok(summary.count >= 2);
  assert.ok(summary.average !== null && summary.average > 0 && summary.average <= 5);
  assert.equal(summary.distribution[4] >= 1, true);
  assert.equal(summary.distribution[1] >= 1, true);
  assert.ok(summary.recent.some((row) => /коврике/.test(row.comment)));
  assert.equal(summary.byMechanic[0]?.name, "Данияр Тестов");
  const future = await ratingsSummary(db, { from: new Date(Date.now() + 60_000).toISOString(), to: null });
  assert.equal(future.count, 0);
  assert.equal(future.average, null);
});

test("#51 алерт владельцу о низкой оценке — один раз на работу, даже если клиент кликает 5 → 2 → 5 → 2", async () => {
  const job = await newJob();
  const token = ratingToken(job.jobId);
  const before = sentMessages().length;
  const first = await post({ token, score: 2, comment: "долго" });
  assert.equal(first.body.alerted, true);
  await post({ token, score: 5, comment: "" });
  const again = await post({ token, score: 2, comment: "передумал" });
  assert.equal(again.body.alerted, false, "второй раз владельца не дёргаем");
  assert.equal(sentMessages().length, before + 1);
  // #71: механик с малым числом оценок помечен — его среднее не сравнивают.
  const summary = await ratingsSummary(db, { from: null, to: null });
  for (const row of summary.byMechanic) assert.equal(row.ranked, row.count >= 5);
});
