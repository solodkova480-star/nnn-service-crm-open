import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Настоящий src/lib/wappi.server.ts против подменённого fetch: что видит
 * человек и что получает очередь на каждый ответ Wappi (HTTP-01).
 */

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

process.env.WAPPI_PROFILE_ID = "profile-test-1234";
process.env.WAPPI_API_TOKEN = "token-test";
const { sendWhatsappMessage, wappiStatus } = await import("../src/lib/wappi.server.ts");

const realFetch = globalThis.fetch;
function answer(status: number, body: unknown) {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
}
test.afterEach(() => { globalThis.fetch = realFetch; });

test("401 от Wappi — человеку «телефон отключился, отсканируйте QR», очереди — not_authorized", async () => {
  answer(401, { detail: "Not authorized in whatsapp" });
  const result = await sendWhatsappMessage("+77011234567", "текст");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "not_authorized");
  assert.equal(result.httpStatus, 401);
  assert.match(result.error, /^Телефон сервиса отключился от WhatsApp/);
  assert.doesNotMatch(result.error, /Wappi HTTP 401/);
});

test("402 — оплата, 400 no LID — нет WhatsApp у номера", async () => {
  answer(402, { detail: "Payment required" });
  const payment = await sendWhatsappMessage("+77011234567", "текст");
  assert.equal(!payment.ok && payment.reason, "payment_required");
  answer(400, { detail: "no LID found" });
  const noLid = await sendWhatsappMessage("+77011234567", "текст");
  assert.equal(!noLid.ok && noLid.reason, "no_whatsapp");
  assert.match(!noLid.ok ? noLid.error : "", /На этот номер нет WhatsApp/);
});

test("200 «done» — ушло; обрыв — «неизвестно», без английского текста", async () => {
  answer(200, { status: "done" });
  assert.deepEqual(await sendWhatsappMessage("+77011234567", "текст"), { ok: true });
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  const broken = await sendWhatsappMessage("+77011234567", "текст");
  assert.equal(!broken.ok && broken.reason, "network");
  assert.match(!broken.ok ? broken.error : "", /Нет связи с Wappi/);
});

test("статус профиля: дата оплаты отдаётся отдельным полем для жёлтой плашки", async () => {
  const paid = new Date(Date.now() + 3 * 86_400_000).toISOString();
  answer(200, { authorized: true, phone: "77010000000", name: "NNN-Service", payment_expired_at: paid });
  const status = await wappiStatus();
  assert.equal(status.authorized, true);
  assert.equal(status.paidUntil, paid);
  assert.match(status.detail, /заканчивается через 3 дн\./);
  answer(200, { authorized: false, app_status: "connecting" });
  const offline = await wappiStatus();
  assert.equal(offline.authorized, false);
  assert.equal(offline.reason, "not_authorized");
  assert.match(offline.detail, /отсканируйте QR/);
});
