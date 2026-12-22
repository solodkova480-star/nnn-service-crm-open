import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Неподтверждённый аккаунт на карточке клиента — не кабинет.
 *
 * Старые самостоятельные регистрации могли записать customer_id при
 * customer_link_status <> 'confirmed': карточку такой аккаунт не видит, а вот
 * проверки «кабинет уже есть» в роутах стойки считали его кабинетом. Менеджер
 * видел «У клиента уже есть кабинет», кнопка приглашения пряталась, в WhatsApp
 * уходила голая ссылка на вход — и настоящий клиент оставался без кабинета
 * навсегда. Здесь дёргаются настоящие обработчики роутов на SQLite.
 *
 * Запуск: node --test --experimental-strip-types tests/client-invites-routes.test.ts
 */

delete process.env.SUPABASE_DB_URL;
delete process.env.VERCEL;
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-invite-routes-")), "invites.db");
delete process.env.MOBILE_TOKEN_SECRET;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-invite-routes-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;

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
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../src/lib/staff-auth.ts");
const { ensureMobileSchema } = await import("../src/lib/mobile-auth.server.ts");
const { normalizePhone } = await import("../src/lib/phone.ts");
const customerRoute = await import("../src/app/api/manager/customer/route.ts");
const inviteRoute = await import("../src/app/api/manager/client-invite/route.ts");

const db = getDb();
await ensureMobileSchema(db);
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
type Json = Record<string, unknown>;

async function call(handler: (request: Request) => Promise<Response>, url: string, body: unknown) {
  const response = await handler(new Request(`https://nnn.local${url}`, {
    method: "POST", headers: { cookie: managerCookie, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json().catch(() => ({})) as Json };
}

const PHONE = "+7 701 555 00 11";
const phone = normalizePhone(PHONE);
const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Айдос Сериков', ?)").run(phone)).lastInsertRowid);
await db.prepare(`INSERT INTO vehicles (customer_id, vin, identifier_key, plate, make, model, mileage_km, estimated_daily_km, client_access_id, qr_public_id)
  VALUES (?, 'JTNBK40K503013479', 'JTNBK40K503013479', '777 ABC 02', 'Toyota', 'Camry', 60000, 50, 'client_secret_code_0000000001', 'car_qr_public_0000000001')`).run(customerId);
// Сквоттер: зарегистрировался сам на этот номер, customer_id записан, связка не подтверждена.
const squatterId = Number((await db.prepare(`INSERT INTO client_accounts (iin, password_hash, name, phone, customer_id, customer_link_status, token_version)
  VALUES ('000000000001', 'x', 'Сквоттер', ?, ?, 'unconfirmed', 1)`).run(phone, customerId)).lastInsertRowid);

test("карточка клиента: неподтверждённый аккаунт не считается приложением", async () => {
  const card = await call(customerRoute.POST, "/api/manager/customer", { query: PHONE });
  assert.equal(card.status, 200, JSON.stringify(card.body));
  assert.equal(card.body.found, true);
  assert.equal((card.body.customer as Json).hasApp, false, "стойка должна видеть кнопку приглашения");
});

test("приглашение выписывается несмотря на неподтверждённый аккаунт; подтверждённый — закрывает", async () => {
  const invited = await call(inviteRoute.POST, "/api/manager/client-invite", { name: "Айдос Сериков", phone: PHONE });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));
  assert.notEqual(invited.body.existingAccount, true, "ответ «кабинет уже есть» здесь — тупик для клиента");
  // Приглашение — на /invite/<ключ>, вне /client: старые сборки приложения
  // перехватывают /client/* и экрана приглашения не знают.
  assert.match(String(invited.body.link), /^https?:\/\/[^/]+\/invite\/[A-Za-z0-9_-]{20,}$/, "в WhatsApp должна уйти ссылка с ключом, а не голый /client/login");
  assert.equal(Number(invited.body.customerId), customerId, "вторая карточка на тот же номер не заводится");

  await db.prepare("UPDATE client_accounts SET customer_link_status = 'confirmed' WHERE id = ?").run(squatterId);
  const card = await call(customerRoute.POST, "/api/manager/customer", { query: PHONE });
  assert.equal((card.body.customer as Json).hasApp, true);
  const blocked = await call(inviteRoute.POST, "/api/manager/client-invite", { name: "Айдос Сериков", phone: PHONE });
  assert.equal(blocked.status, 200, JSON.stringify(blocked.body));
  assert.equal(blocked.body.existingAccount, true);
  assert.match(String(blocked.body.link), /\/client\/login$/);
});
