import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Ключ планировщика на денежных и удаляющих маршрутах — 401 (аудит 30.09,
 * SEC-02). Раньше по CRON_SECRET можно было вернуть продажу, поставить
 * «оплачено» по долгу СТО, удалить СТО, слить позиции каталога, записать долг
 * задним числом и снять сессии базы — а в журнале оставалось «system».
 * Вход владельца по-прежнему работает, диагностика на чтение по ключу — тоже.
 * Запуск: node --test --experimental-strip-types tests/actions/cron-access.test.ts
 */

const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-cron-access-")), "cron-access.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-cron-access-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-test-pin-0123456";
process.env.MANAGER_ACCESS_PIN = "manager-test-pin-0123456";
process.env.CRON_SECRET = "cron-secret-for-access-test-0123456789abcdef";
delete process.env.MAINTENANCE_READ_SECRET;
delete process.env.OPENROUTER_API_KEY;
delete process.env.WAPPI_PROFILE_ID;
delete process.env.WAPPI_API_TOKEN;

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.resolve(`src/${target}`)).href;
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const sale = await import("../../src/app/api/storage/sale/route.ts");
const saleReturn = await import("../../src/app/api/storage/sale/return/route.ts");
const buyers = await import("../../src/app/api/storage/buyers/route.ts");
const catalogMerge = await import("../../src/app/api/owner/catalog/merge/route.ts");
const workshopDebt = await import("../../src/app/api/owner/workshop-oil-debt/route.ts");
const dbLocks = await import("../../src/app/api/maintenance/db-locks/route.ts");

const keyed = (pathname: string, method: string, body?: unknown) => new Request(`https://nnn.local${pathname}`, {
  method,
  headers: { authorization: `Bearer ${process.env.CRON_SECRET}`, "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const asOwner = (pathname: string, method: string, body?: unknown) => new Request(`https://nnn.local${pathname}`, {
  method,
  headers: { cookie: `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`, "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test("ключ планировщика: денежные и удаляющие операции — 401", async () => {
  const cases: Array<[string, Promise<Response>]> = [
    ["PATCH /api/storage/sale (оплачено по долгу)", sale.PATCH(keyed("/api/storage/sale", "PATCH", { saleId: 1, paid: true }))],
    ["POST /api/storage/sale/return (возврат)", saleReturn.POST(keyed("/api/storage/sale/return", "POST", { saleId: 1, reason: "проверка доступа" }))],
    ["DELETE /api/storage/buyers (удалить СТО)", buyers.DELETE(keyed("/api/storage/buyers", "DELETE", { workshopId: 1 }))],
    ["POST /api/owner/catalog/merge (слить позиции)", catalogMerge.POST(keyed("/api/owner/catalog/merge", "POST", { fromProductId: 1, intoProductId: 2, dryRun: true }))],
    ["GET /api/owner/workshop-oil-debt", workshopDebt.GET(keyed("/api/owner/workshop-oil-debt", "GET"))],
    ["POST /api/owner/workshop-oil-debt (долг задним числом)", workshopDebt.POST(keyed("/api/owner/workshop-oil-debt", "POST", { jobIds: [1] }))],
    ["POST /api/maintenance/db-locks (снять сессии)", dbLocks.POST(keyed("/api/maintenance/db-locks", "POST", { olderThanSeconds: 20 }))],
  ];
  for (const [label, pending] of cases) {
    const response = await pending;
    assert.equal(response.status, 401, label);
  }
});

test("вход владельца на те же маршруты работает", async () => {
  const debt = await workshopDebt.GET(asOwner("/api/owner/workshop-oil-debt", "GET"));
  assert.equal(debt.status, 200);
  const locks = await dbLocks.POST(asOwner("/api/maintenance/db-locks", "POST", {}));
  assert.equal(locks.status, 200, "на SQLite снимать нечего, но доступ есть");
  const missing = await buyers.DELETE(asOwner("/api/storage/buyers", "DELETE", { workshopId: 999_999 }));
  assert.notEqual(missing.status, 401, "владелец проходит проверку доступа");
});

test("диагностика на чтение по ключу открывается", async () => {
  const locks = await dbLocks.GET(keyed("/api/maintenance/db-locks", "GET"));
  assert.equal(locks.status, 200);
});
