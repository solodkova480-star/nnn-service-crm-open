import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Масло канистрами штуками (11.10.2026): менеджер отмечает «4 л + 1 л» —
 * клиент платит цену канистр целиком, канистры списываются при оплате и
 * забираются клиентом с остатком. «Готово» их второй раз не списывает
 * (доливает со склада только сверх купленного), отмена заказа и снятие
 * позиции возвращают их на полку запечатанными.
 *
 * Запуск: node --test --experimental-strip-types tests/actions/canister-picks.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-canister-picks-")), "picks.db");
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-canister-picks-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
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
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const { createMechanic } = await import("../../src/lib/employees.server.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const completeJobRoute = await import("../../src/app/api/mechanic/complete-job/route.ts");
const jobCancelRoute = await import("../../src/app/api/manager/job-cancel/route.ts");
const itemCancelRoute = await import("../../src/app/api/manager/job-item-cancel/route.ts");

const db = getDb();
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
const mechanicId = (await createMechanic({ name: "Канат Тестов", phone: "+7 705 000 00 41", login: "kanat.picks", password: "mechanic-pass-2026" },
  { actorType: "owner", actorId: "owner" }, db)).id;

type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;
async function call(handler: (request: Request) => Promise<Response>, url: string, body: unknown): Promise<{ status: number; body: JsonBody }> {
  const response = await handler(new Request(`https://nnn.local${url}`, {
    method: "POST", headers: { cookie: managerCookie, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

// Масло только в канистрах: закупка 5 000 ₸/л → по наценке канистры 40 % — 7 000 ₸/л.
// Литровые — с ценником 8 500 ₸ за литр (так её вбили при приходе).
const productId = Number((await db.prepare(`INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn)
  VALUES ('Канистровое 5W-30', '5W-30', 'API SP', 0)`).run()).lastInsertRowid);
async function canister(code: string, nominalMl: number, manualPerLiterTiyn: number | null = null): Promise<number> {
  return Number((await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, kind, cost_per_liter_tiyn, sale_price_per_liter_tiyn)
    VALUES (?, ?, ?, ?, 'sealed', 'canister', 500000, ?)`).run(productId, code, nominalMl, nominalMl, manualPerLiterTiyn)).lastInsertRowid);
}
const big = [await canister("CAN-4L-A", 4000), await canister("CAN-4L-B", 4000), await canister("CAN-4L-C", 4000)];
const small = [await canister("CAN-1L-A", 1000, 850000), await canister("CAN-1L-B", 1000, 850000)];

let carSequence = 0;
function intake(overrides: { picks?: Array<{ nominalMl: number; count: number }>; expectedVolumeMl?: number; amountKzt?: number; containerKind?: "drum" | "canister" } = {}) {
  carSequence += 1;
  const tag = String(carSequence).padStart(2, "0");
  return call(intakeRoute.POST, "/api/manager/intake", {
    name: `Клиент Канистр ${tag}`, phone: `+7701777${String(1000 + carSequence * 37).padStart(4, "0")}`,
    // VIN соседних машин различаются сильно: близкие приёмка считает опечаткой.
    vin: `KN${tag}Q${tag}W${tag}E${tag}R${tag}T`, plate: `${700 + carSequence * 11} KNS 02`,
    make: "Toyota", model: "Camry", year: 2019, color: "белый", initialMileageKm: 64_000, estimatedDailyKm: 60,
    withoutDocument: true, mechanicId, serviceScope: "engine", paymentMethod: "cash",
    amountKzt: overrides.amountKzt ?? 36_500,
    items: [{
      system: "engine", productId, expectedVolumeMl: overrides.expectedVolumeMl ?? 4_400,
      containerKind: overrides.containerKind ?? "canister",
      canisterPicks: overrides.picks ?? [{ nominalMl: 4000, count: 1 }, { nominalMl: 1000, count: 1 }],
    }],
  });
}
const container = (id: number) => db.prepare("SELECT remaining_ml AS remainingMl, status FROM containers WHERE id = ?").get<{ remainingMl: number; status: string }>(id);
const jobMovements = (jobId: number) => db.prepare("SELECT container_id AS containerId, type, delta_ml AS deltaMl, note FROM stock_movements WHERE job_id = ? ORDER BY id")
  .all<{ containerId: number; type: string; deltaMl: number; note: string }>(jobId);
const jobItem = (jobId: number) => db.prepare("SELECT id FROM service_job_items WHERE job_id = ?").get<{ id: number }>(jobId);

let firstJobId = 0;

test("канистры штуками: сумма — цена канистр целиком, канистры списаны при оплате, остаток — клиенту", async () => {
  // 4 л × 7 000 = 28 000 + 1 л × 8 500 = 36 500 ₸. По литрам вышло бы 4,4 л × 7 000 = 30 800 —
  // значит, 36 000 ₸ — уже ниже цены канистр, и приёмка просит причину скидки.
  const cheap = await intake({ amountKzt: 36_000 });
  assert.equal(cheap.status, 409, JSON.stringify(cheap.body));
  assert.equal(cheap.body.needsConfirmation, "priceOverrideReason", "сумма считается по канистрам, а не по литрам");

  const result = await intake();
  assert.equal(result.status, 201, JSON.stringify(result.body));
  firstJobId = Number(result.body.jobId);
  assert.ok((result.body.verificationWarnings as string[]).some((warning) => /остаток 0,6 л отдайте клиенту/.test(warning)), JSON.stringify(result.body.verificationWarnings));

  assert.deepEqual(await container(big[0]), { remainingMl: 0, status: "empty" }, "четвёрка продана целиком");
  assert.deepEqual(await container(small[0]), { remainingMl: 0, status: "empty" }, "литровка продана целиком");
  assert.deepEqual(await container(big[1]), { remainingMl: 4000, status: "sealed" }, "соседние канистры не тронуты");
  const movements = await jobMovements(firstJobId);
  assert.deepEqual(movements.map((row) => [row.containerId, row.type, Number(row.deltaMl)]), [[big[0], "service", -4000], [small[0], "service", -1000]]);
  const itemId = (await jobItem(firstJobId))!.id;
  assert.ok(movements.every((row) => row.note.startsWith(`[канистры позиции ${itemId}]`)), "строки помечены позицией — по метке их вернут при отмене");
});

test("«Готово»: купленные канистры второй раз не списываются; залили сверх — долив со склада", async () => {
  const item = await jobItem(firstJobId);
  const done = await call(completeJobRoute.POST, "/api/mechanic/complete-job", {
    jobId: firstJobId, mileageKm: 64_500, standInMechanicId: mechanicId, items: [{ itemId: Number(item?.id), actualVolumeMl: 4_400 }],
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await jobMovements(firstJobId)).length, 2, "только две строки продажи канистр — второго списания нет");

  // Купили одну четвёрку, а залили 4,3 л: 300 мл — со склада, из следующей канистры.
  const second = await intake({ picks: [{ nominalMl: 4000, count: 1 }], expectedVolumeMl: 4_000, amountKzt: 28_000 });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const secondJobId = Number(second.body.jobId);
  const secondItem = await jobItem(secondJobId);
  const closed = await call(completeJobRoute.POST, "/api/mechanic/complete-job", {
    jobId: secondJobId, mileageKm: 64_500, standInMechanicId: mechanicId, items: [{ itemId: Number(secondItem?.id), actualVolumeMl: 4_300 }],
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const movements = await jobMovements(secondJobId);
  assert.equal(movements.length, 2);
  assert.equal(Number(movements[0].deltaMl), -4000, "купленная четвёрка");
  assert.equal(Number(movements[1].deltaMl), -300, "долив сверх купленного — со склада");
});

test("канистр отмечено меньше, чем лить, — 400; столько канистр нет — 409 с числом на полке", async () => {
  const short = await intake({ picks: [{ nominalMl: 1000, count: 1 }], expectedVolumeMl: 4_000, amountKzt: 40_000 });
  assert.equal(short.status, 400, JSON.stringify(short.body));
  assert.match(String(short.body.error), /добавьте канистру/);

  const tooMany = await intake({ picks: [{ nominalMl: 1000, count: 5 }], expectedVolumeMl: 4_000, amountKzt: 60_000 });
  assert.equal(tooMany.status, 409, JSON.stringify(tooMany.body));
  assert.match(String(tooMany.body.error), /целых канистр по 1 л на складе 1, а отмечено 5/);
});

test("отмена заказа и снятие позиции возвращают канистры на полку запечатанными", async () => {
  const cancelled = await intake({ picks: [{ nominalMl: 1000, count: 1 }], expectedVolumeMl: 900, amountKzt: 8_500 });
  assert.equal(cancelled.status, 201, JSON.stringify(cancelled.body));
  assert.deepEqual(await container(small[1]), { remainingMl: 0, status: "empty" });
  const cancel = await call(jobCancelRoute.POST, "/api/manager/job-cancel", { jobId: Number(cancelled.body.jobId), reason: "Клиент уехал, не дождался" });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.deepEqual(await container(small[1]), { remainingMl: 1000, status: "sealed" }, "литровка снова на полке");

  const dropped = await intake({ picks: [{ nominalMl: 1000, count: 1 }], expectedVolumeMl: 900, amountKzt: 8_500 });
  assert.equal(dropped.status, 201, JSON.stringify(dropped.body));
  const item = await jobItem(Number(dropped.body.jobId));
  const drop = await call(itemCancelRoute.POST, "/api/manager/job-item-cancel", { itemId: Number(item?.id), reason: "Клиент передумал менять масло" });
  assert.equal(drop.status, 200, JSON.stringify(drop.body));
  assert.deepEqual(await container(small[1]), { remainingMl: 1000, status: "sealed" }, "после снятия позиции — тоже на полке");
});
