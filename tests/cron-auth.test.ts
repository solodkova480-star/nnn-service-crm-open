import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";

import { isCronRequest, MAINTENANCE_READ_PATHS, SCHEDULED_TASK_PATHS } from "../src/lib/cron-auth.ts";

/**
 * Служебный ключ (CRON_SECRET) действует только там, где он нужен: четыре
 * плановые задачи из vercel.json и диагностика на чтение. Денежные и
 * удаляющие операции ключом не открываются, какой бы маршрут его ни спросил
 * (аудит 30.09, SEC-02).
 * Запуск: node --test --experimental-strip-types tests/cron-auth.test.ts
 */

const CRON = "cron-secret-for-auth-tests-0123456789abcdef";
const READ = "maintenance-read-secret-0123456789abcdef";
const previous = { cron: process.env.CRON_SECRET, read: process.env.MAINTENANCE_READ_SECRET };

before(() => {
  process.env.CRON_SECRET = CRON;
  delete process.env.MAINTENANCE_READ_SECRET;
});

after(() => {
  if (previous.cron === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = previous.cron;
  if (previous.read === undefined) delete process.env.MAINTENANCE_READ_SECRET;
  else process.env.MAINTENANCE_READ_SECRET = previous.read;
});

const keyed = (pathname: string, method = "GET", secret = CRON) => new Request(`https://nnn.local${pathname}`, { method, headers: { authorization: `Bearer ${secret}` } });

test("список плановых задач совпадает с vercel.json — новая задача без записи сюда ключом не откроется", () => {
  const vercel = JSON.parse(fs.readFileSync(path.resolve("vercel.json"), "utf8")) as { crons: Array<{ path: string }> };
  assert.deepEqual([...SCHEDULED_TASK_PATHS].sort(), vercel.crons.map((cron) => cron.path.split("?")[0]).sort());
});

test("плановые задачи: ключ пускает любым методом, чужой ключ — нет", () => {
  for (const pathname of SCHEDULED_TASK_PATHS) {
    assert.equal(isCronRequest(keyed(pathname)), true, pathname);
    assert.equal(isCronRequest(keyed(pathname, "POST")), true, `${pathname} POST`);
    assert.equal(isCronRequest(keyed(`${pathname}/`)), true, `${pathname} с хвостовой косой`);
    assert.equal(isCronRequest(keyed(pathname, "GET", `${CRON}x`)), false, `${pathname} чужой ключ`);
    assert.equal(isCronRequest(new Request(`https://nnn.local${pathname}`)), false, `${pathname} без ключа`);
  }
});

test("денежные и удаляющие маршруты ключом не открываются", () => {
  const money: Array<[string, string]> = [
    ["/api/storage/sale", "PATCH"],
    ["/api/storage/sale/return", "POST"],
    ["/api/storage/buyers", "DELETE"],
    ["/api/owner/catalog/merge", "POST"],
    ["/api/owner/workshop-oil-debt", "POST"],
    ["/api/owner/workshop-oil-debt", "GET"],
    ["/api/owner/containers", "DELETE"],
    ["/api/manager/payment-correction", "POST"],
  ];
  for (const [pathname, method] of money) assert.equal(isCronRequest(keyed(pathname, method)), false, `${method} ${pathname}`);
});

test("диагностика: ключ — только на чтение", () => {
  for (const pathname of MAINTENANCE_READ_PATHS) {
    assert.equal(isCronRequest(keyed(pathname)), true, `GET ${pathname}`);
    assert.equal(isCronRequest(keyed(pathname, "POST")), false, `POST ${pathname}`);
  }
  assert.equal(isCronRequest(keyed("/api/maintenance/db-locks", "POST")), false, "снятие сессий базы — только владелец");
  assert.equal(isCronRequest(keyed("/api/maintenance/supply-reconcile", "POST")), false, "применение сверки удаляет тару — только владелец");
});

test("отдельный ключ диагностики читает диагностику и больше ничего", () => {
  assert.equal(isCronRequest(keyed("/api/maintenance/recent", "GET", READ)), false, "пока не задан — не действует");
  process.env.MAINTENANCE_READ_SECRET = READ;
  try {
    assert.equal(isCronRequest(keyed("/api/maintenance/recent", "GET", READ)), true);
    assert.equal(isCronRequest(keyed("/api/maintenance/recent", "GET", CRON)), true, "CRON_SECRET читает диагностику по-прежнему");
    assert.equal(isCronRequest(keyed("/api/maintenance/db-locks", "POST", READ)), false);
    assert.equal(isCronRequest(keyed("/api/reminders/process", "GET", READ)), false, "планировщиком ключ чтения не становится");
    assert.equal(isCronRequest(keyed("/api/storage/sale", "PATCH", READ)), false);
    process.env.MAINTENANCE_READ_SECRET = "short";
    assert.equal(isCronRequest(keyed("/api/maintenance/recent", "GET", "short")), false, "короткий ключ не принимается");
  } finally {
    delete process.env.MAINTENANCE_READ_SECRET;
  }
});

test("короткий или пустой CRON_SECRET не открывает ничего", () => {
  process.env.CRON_SECRET = "short-secret";
  const originalError = console.error;
  console.error = () => undefined;
  try {
    assert.equal(isCronRequest(keyed("/api/reminders/process", "GET", "short-secret")), false);
    process.env.CRON_SECRET = "";
    assert.equal(isCronRequest(new Request("https://nnn.local/api/reminders/process", { headers: { authorization: "Bearer " } })), false);
  } finally {
    console.error = originalError;
    process.env.CRON_SECRET = CRON;
  }
});
