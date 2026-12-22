import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Жидкость под услугу: «Замена антифриза» — это литры со склада жидкостей.
 * Менеджер выбирает канистру и объём, литры списываются при оплате (как фильтр
 * штукой), цена клиенту фиксируется в строке услуги. Снятие услуги или отмена
 * заказа до работ возвращает литры в ту же тару. Антифриз к промывке не
 * привязывается (у промывки жидкости нет). Масло к «замене антифриза» и
 * литраж больше остатка — выбор сервиса: предупреждение, а не отказ.
 */

const projectRoot = path.resolve(import.meta.dirname, "../..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-actions-fluids-")), "fluids.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-fluid-actions-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;
delete process.env.MECHANIC_ACCOUNTS_JSON;
delete process.env.MECHANIC_ACCESS_PIN;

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
      return target.endsWith(".json")
        ? { url, shortCircuit: true, importAttributes: { type: "json" } }
        : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getDb } = await import("../../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../../src/lib/staff-auth.ts");
const intakeRoute = await import("../../src/app/api/manager/intake/route.ts");
const bootstrapRoute = await import("../../src/app/api/manager/bootstrap/route.ts");
const servicesRoute = await import("../../src/app/api/manager/job-services/route.ts");
const cancelRoute = await import("../../src/app/api/manager/job-cancel/route.ts");
const { listJobServices } = await import("../../src/lib/job-services.server.ts");
const { EXTRA_SERVICES } = await import("../../src/lib/extra-services.ts");

const db = getDb();
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;

type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

function request(url: string, options: { method?: string; body?: unknown } = {}): Request {
  const headers: Record<string, string> = { cookie: managerCookie };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://nnn.local${url}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function call(handler: (request: Request) => Promise<Response>, req: Request) {
  const response = await handler(req);
  const body = await response.json().catch(() => ({})) as JsonBody;
  return { status: response.status, body };
}

const remaining = async (code: string) => Number((await db.prepare("SELECT remaining_ml AS ml, status FROM containers WHERE code = ?").get<{ ml: number; status: string }>(code))?.ml ?? -1);
const containerStatus = async (code: string) => String((await db.prepare("SELECT status FROM containers WHERE code = ?").get<{ status: string }>(code))?.status);

// Масло на посту и антифриз на полке: две канистры по 5 л, одна открытая с 3 л.
const oilId = Number((await db.prepare(
  "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
  .run("Kroon-Oil Жидкости 5W-30", "5W-30", "API SP", 350_000)).lastInsertRowid);
await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at)
  VALUES (?, 'BARREL-FLUID-1', 20000, 20000, 'open', 250000, CURRENT_TIMESTAMP)`).run(oilId);
const antifreezeId = Number((await db.prepare(
  "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, category) VALUES (?, ?, ?, ?, ?)")
  .run("CWORKS Antifreeze Super Long Life", "Super Long Life", "", 0, "antifreeze")).lastInsertRowid);
// Ценник на канистру назначен: 1 000 ₸ за литр, чтобы сумма считалась без наценок.
await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, sale_price_per_liter_tiyn, opened_at)
  VALUES (?, 'AF-OPEN', 'canister', 5000, 3000, 'open', 90000, 100000, CURRENT_TIMESTAMP)`).run(antifreezeId);
await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, sale_price_per_liter_tiyn)
  VALUES (?, 'AF-SEALED', 'canister', 5000, 5000, 'sealed', 90000, 100000)`).run(antifreezeId);

const intakeBody = (extra: Record<string, unknown>) => ({
  name: "Ерлан Жидкостев", phone: "+7 701 555 99 11", vin: "Z94CB41AAGR998167", plate: "911 FLD 02",
  make: "Hyundai", model: "Accent", year: 2019, color: "серый", initialMileageKm: 64_000, estimatedDailyKm: 60,
  withoutDocument: true, serviceScope: "engine", paymentMethod: "cash",
  items: [{ system: "engine", productId: oilId, expectedVolumeMl: 4_000 }],
  ...extra,
});

let jobId = 0;


test("справочник: у замены антифриза, тормозной и ГУР указана категория жидкости", () => {
  const byId = new Map(EXTRA_SERVICES.map((service) => [service.id, service]));
  assert.equal(byId.get("coolant")?.fluidCategory, "antifreeze");
  assert.equal(byId.get("brake-fluid")?.fluidCategory, "brake_fluid");
  assert.equal(byId.get("power-steering")?.fluidCategory, "psf");
  assert.equal(byId.get("engine-flush")?.fluidCategory, undefined, "у промывки жидкости со склада нет");
});

test("bootstrap отдаёт жидкости под услуги: свободный объём по всей таре и цена литра как на складе", async () => {
  const result = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const fluids = result.body.fluids as JsonBody[];
  const antifreeze = fluids.find((fluid) => Number(fluid.id) === antifreezeId);
  assert.ok(antifreeze, "антифриз в списке жидкостей");
  assert.equal(antifreeze!.category, "antifreeze");
  assert.equal(Number(antifreeze!.availableMl), 8_000, "3 л в открытой + 5 л в запечатанной");
  assert.equal(Number(antifreeze!.pricePerLiterTiyn), 100_000, "ценник канистры — 1 000 ₸/л");
  assert.equal(antifreeze!.containerKind, "canister");
  assert.equal((result.body.products as JsonBody[]).some((product) => Number(product.id) === antifreezeId), false, "в подбор масла антифриз не лезет");
});

test("bootstrap: масло без открытой бочки идёт с запечатанной автобочкой, счётчиками тары и канистрами", async () => {
  // Масло, у которого открытых бочек нет: две запечатанные бочки и три канистры.
  // Стойка должна видеть «запечатанная бочка + ещё 1 + канистр 3», а не «нет
  // открытой бочки» — механик откроет запечатанную при заливке.
  const sealedOnlyId = Number((await db.prepare(
    "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
    .run("Divinol Запечатанное 5W-40", "5W-40", "API SN", 400_000)).lastInsertRowid);
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn)
    VALUES (?, 'SEALED-ONLY-A', 'drum', 200000, 200000, 'sealed', 300000)`).run(sealedOnlyId);
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn)
    VALUES (?, 'SEALED-ONLY-B', 'drum', 200000, 200000, 'sealed', 300000)`).run(sealedOnlyId);
  for (const code of ["SEALED-CAN-1", "SEALED-CAN-2", "SEALED-CAN-3"]) {
    await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn)
      VALUES (?, ?, 'canister', 4000, 4000, 'sealed', 320000)`).run(sealedOnlyId, code);
  }
  // Пустая запечатанная (ошибка прихода) и пустая открытая в счётчики не идут.
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn)
    VALUES (?, 'SEALED-ONLY-EMPTY', 'drum', 200000, 0, 'sealed', 300000)`).run(sealedOnlyId);

  const result = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const products = result.body.products as JsonBody[];
  const sealedOnly = products.find((product) => Number(product.id) === sealedOnlyId);
  assert.ok(sealedOnly, "масло в подборе");
  assert.equal(sealedOnly!.containerCode, "SEALED-ONLY-A", "автобочка — первая запечатанная по приходу");
  assert.equal(sealedOnly!.containerStatus, "sealed");
  assert.equal(Number(sealedOnly!.remainingMl), 200_000);
  assert.equal(sealedOnly!.openDrums, 0);
  assert.equal(sealedOnly!.sealedDrums, 2, "пустая запечатанная не считается");
  assert.equal(sealedOnly!.canisters, 3);

  const stocked = products.find((product) => Number(product.id) === oilId);
  assert.equal(stocked!.containerStatus, "open", "масло с открытой бочкой на посту");
  assert.equal(stocked!.openDrums, 1);
  assert.equal(stocked!.sealedDrums, 0);
  assert.equal(stocked!.canisters, 0);

  await db.prepare("DELETE FROM containers WHERE product_id = ?").run(sealedOnlyId);
  await db.prepare("DELETE FROM products WHERE id = ?").run(sealedOnlyId);
});

test("приёмка: антифриз списывается литрами при оплате — открытая канистра дочищается, остальное из следующей", async () => {
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({
      amountKzt: 30_000,
      extraServices: ["coolant", "engine-flush"],
      extraFluids: { coolant: { productId: antifreezeId, volumeMl: 4_000 } },
    }),
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  jobId = Number(result.body.jobId);


  assert.equal(await remaining("AF-OPEN"), 0, "открытая канистра дочищена");
  assert.equal(await containerStatus("AF-OPEN"), "empty");
  assert.equal(await remaining("AF-SEALED"), 4_000, "1 л добран из запечатанной");
  assert.equal(await containerStatus("AF-SEALED"), "open", "запечатанная вскрыта");

  const movements = await db.prepare(`SELECT c.code, m.delta_ml AS deltaMl, m.type, m.note, m.sale_price_per_liter_tiyn AS price
      FROM stock_movements m JOIN containers c ON c.id = m.container_id WHERE m.job_id = ? ORDER BY m.id`)
    .all<{ code: string; deltaMl: number; type: string; note: string; price: number }>(jobId);
  assert.deepEqual(movements.map((row) => [row.code, Number(row.deltaMl), row.type]), [["AF-OPEN", -3_000, "service"], ["AF-SEALED", -1_000, "service"]]);
  assert.ok(movements.every((row) => row.note.startsWith("extra:coolant:")), "движения помечены услугой — по ним литры вернутся");
  assert.ok(movements.every((row) => Number(row.price) === 100_000), "цена литра зафиксирована на момент списания");

  const services = (await listJobServices(db, [jobId])).get(jobId) ?? [];
  const coolant = services.find((service) => service.id === "coolant");
  assert.ok(coolant);
  assert.equal(coolant!.fluidProductId, antifreezeId);
  assert.equal(coolant!.fluidName, "CWORKS Antifreeze Super Long Life");
  assert.equal(coolant!.fluidVolumeMl, 4_000);
  assert.equal(coolant!.fluidPriceTiyn, 400_000, "4 л × 1 000 ₸");
  const flush = services.find((service) => service.id === "engine-flush");
  assert.equal(flush?.fluidVolumeMl, 0, "промывка — без жидкости");

  // В очереди менеджера видно, что залито.
  const boot = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  const queued = (boot.body.queue as JsonBody[]).find((job) => Number(job.id) === jobId);
  const queuedCoolant = (queued!.extraServices as JsonBody[]).find((service) => service.id === "coolant");
  assert.equal(queuedCoolant?.fluidName, "CWORKS Antifreeze Super Long Life");
  assert.equal(Number(queuedCoolant?.fluidVolumeMl), 4_000);
  const fluids = boot.body.fluids as JsonBody[];
  assert.equal(Number(fluids.find((fluid) => Number(fluid.id) === antifreezeId)?.availableMl), 4_000, "свободно осталось 4 л");
});

test("снятие услуги до работ возвращает литры в ту же тару; повторно не льёт", async () => {
  const removed = await call(servicesRoute.DELETE, request("/api/manager/job-services", { method: "DELETE", body: { jobId, serviceId: "coolant" } }));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(Number(removed.body.fluidReturnedMl), 4_000);
  assert.equal(await remaining("AF-OPEN"), 3_000, "3 л вернулись в первую канистру");
  assert.equal(await containerStatus("AF-OPEN"), "open", "пустая снова открыта");
  assert.equal(await remaining("AF-SEALED"), 5_000, "1 л вернулся во вторую");
  const returns = await db.prepare("SELECT COUNT(*) AS total FROM stock_movements WHERE job_id = ? AND type = 'adjustment' AND delta_ml > 0").get<{ total: number }>(jobId);
  assert.equal(Number(returns?.total), 2, "две строки возврата — по одной на тару");
  assert.equal(((await listJobServices(db, [jobId])).get(jobId) ?? []).some((service) => service.id === "coolant"), false);
});

test("добавить услугу из очереди с жидкостью — списание; отмена заказа до работ — литры назад", async () => {
  const added = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId, serviceIds: ["coolant"], amountKzt: 4_000, paymentMethod: "cash", fluids: { coolant: { productId: antifreezeId, volumeMl: 2_500 } } },
  }));
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(await remaining("AF-OPEN"), 500, "2,5 л из открытой (в ней было 3)");
  const coolant = ((await listJobServices(db, [jobId])).get(jobId) ?? []).find((service) => service.id === "coolant");
  assert.equal(coolant?.fluidPriceTiyn, 250_000);

  const cancelled = await call(cancelRoute.POST, request("/api/manager/job-cancel", { body: { jobId, reason: "Клиент уехал, к работе не приступали", refund: false } }));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(await remaining("AF-OPEN"), 3_000, "антифриз вернулся в канистру — к работе не приступали");
  assert.equal(await remaining("AF-SEALED"), 5_000);
});

test("тот же объём из той же тары дважды: снять → добавить → снять → отменить — каждый раз литры назад; сводка владельца чистая", async () => {
  const summaryRoute = await import("../../src/app/api/owner/summary/route.ts");
  const ownerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`;
  const summary = async () => {
    const response = await summaryRoute.GET(new Request("https://nnn.local/api/owner/summary", { headers: { cookie: ownerCookie } }));
    assert.equal(response.status, 200);
    return await response.json() as { metrics: Record<string, number>; oilMargin: { soldMl: number; retailTiyn: number; costTiyn: number } };
  };
  const before = await summary();

  // Дедупликация возврата по (тара, объём) теряла второй возврат: движения
  // одинаковые, а корректировка от первого снятия уже есть.
  const result = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({
      name: "Асель Повторова", phone: "+7 702 111 22 33", vin: "JTDKN3DU0A0123456", plate: "777 XYZ 05", make: "Toyota", model: "Prius",
      amountKzt: 30_000, extraServices: ["coolant"], extraFluids: { coolant: { productId: antifreezeId, volumeMl: 3_000 } },
    }),
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const repeatJobId = Number(result.body.jobId);
  assert.equal(await remaining("AF-OPEN"), 0, "ровно остаток открытой канистры");

  // Единственная услуга приёмки висит на основном платеже заказа — снятие её
  // не должно сторнировать оплату за масло.
  const mainPayment = await db.prepare("SELECT payment_id AS paymentId FROM service_jobs WHERE id = ?").get<{ paymentId: number }>(repeatJobId);
  const addBody = { jobId: repeatJobId, serviceIds: ["coolant"], amountKzt: 0, paymentMethod: "cash", fluids: { coolant: { productId: antifreezeId, volumeMl: 3_000 } } };
  const removeBody = { jobId: repeatJobId, serviceId: "coolant" };

  const removed1 = await call(servicesRoute.DELETE, request("/api/manager/job-services", { method: "DELETE", body: removeBody }));
  assert.equal(removed1.status, 200, JSON.stringify(removed1.body));
  assert.equal(Number(removed1.body.fluidReturnedMl), 3_000);
  assert.equal(Number(removed1.body.cancelledPaymentKzt), 0, "основной платёж заказа не отменяется");
  assert.equal((await db.prepare("SELECT status FROM manager_payments WHERE id = ?").get<{ status: string }>(Number(mainPayment?.paymentId)))?.status, "confirmed");
  assert.equal(await remaining("AF-OPEN"), 3_000);
  const returnRow = await db.prepare("SELECT sale_price_per_liter_tiyn AS price FROM stock_movements WHERE job_id = ? AND type = 'adjustment' AND delta_ml > 0").get<{ price: number }>(repeatJobId);
  assert.equal(Number(returnRow?.price), 100_000, "возврат несёт цену литра списания — отчёт вычтет его по той же цене");

  assert.equal((await call(servicesRoute.POST, request("/api/manager/job-services", { body: addBody }))).status, 200);
  assert.equal(await remaining("AF-OPEN"), 0, "второе списание того же объёма из той же тары");

  const removed2 = await call(servicesRoute.DELETE, request("/api/manager/job-services", { method: "DELETE", body: removeBody }));
  assert.equal(Number(removed2.body.fluidReturnedMl), 3_000, "второе снятие возвращает литры, хотя такая же корректировка уже была");
  assert.equal(await remaining("AF-OPEN"), 3_000);

  assert.equal((await call(servicesRoute.POST, request("/api/manager/job-services", { body: addBody }))).status, 200);
  assert.equal(await remaining("AF-OPEN"), 0);

  const cancelled = await call(cancelRoute.POST, request("/api/manager/job-cancel", { body: { jobId: repeatJobId, reason: "Клиент уехал, к работе не приступали", refund: false } }));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(await remaining("AF-OPEN"), 3_000, "отмена после повторного добавления — литры назад");
  assert.equal(await remaining("AF-SEALED"), 5_000);
  const balance = await db.prepare("SELECT COALESCE(SUM(delta_ml), 0) AS ml FROM stock_movements WHERE job_id = ? AND note LIKE 'extra:coolant:%'").get<{ ml: number }>(repeatJobId);
  assert.equal(Number(balance?.ml), 0, "по журналу заказ складу ничего не должен");

  // Сводка владельца: списали и вернули — в «масле» ни литра, ни тенге.
  const after = await summary();
  assert.equal(Number(after.metrics.usedMl) - Number(before.metrics.usedMl), 0, "литры услуги, вернувшиеся в тару, не считаются списанными");
  assert.equal(Number(after.oilMargin.soldMl) - Number(before.oilMargin.soldMl), 0);
  assert.equal(Number(after.oilMargin.retailTiyn) - Number(before.oilMargin.retailTiyn), 0);
});

test("объём вне границ — русская ошибка, а не «проверьте сумму»; бочка того же товара идёт первой", async () => {
  const tooBig = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId, serviceIds: ["brake-fluid"], amountKzt: 0, paymentMethod: "cash", fluids: { "brake-fluid": { productId: antifreezeId, volumeMl: 500_000 } } },
  }));
  // Граница теперь только от мусора: больше нуля и не больше 200 л (см. FLUID_VOLUME_*).
  assert.equal(tooBig.status, 400);
  assert.match(String(tooBig.body.error), /больше нуля и не больше 200 л/);
  const tooSmall = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({ amountKzt: 30_000, extraServices: ["coolant"], extraFluids: { coolant: { productId: antifreezeId, volumeMl: 0 } } }),
  }));
  assert.notEqual(tooSmall.status, 201);
  assert.match(String(tooSmall.body.error), /больше нуля и не больше 200 л/);
  assert.doesNotMatch(String(tooSmall.body.error), /Too small/);

  // Бочка антифриза на посту и канистры на полке: льём из бочки, канистры не вскрываем.
  await db.prepare(`INSERT INTO containers (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, sale_price_per_liter_tiyn, opened_at)
    VALUES (?, 'AF-DRUM', 'drum', 50000, 50000, 'open', 80000, 90000, CURRENT_TIMESTAMP)`).run(antifreezeId);
  const boot = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  const option = (boot.body.fluids as JsonBody[]).find((fluid) => Number(fluid.id) === antifreezeId);
  assert.equal(option?.containerKind, "drum", "назначаемая тара — бочка");
  assert.equal(Number(option?.pricePerLiterTiyn), 90_000, "цена — с ценника бочки");
  const drumJob = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({
      name: "Бауыржан Бочкин", phone: "+7 705 000 11 22", vin: "JTDKN3DU0A0651539", plate: "555 DRM 05", make: "Toyota", model: "Camry",
      amountKzt: 30_000, extraServices: ["coolant"], extraFluids: { coolant: { productId: antifreezeId, volumeMl: 4_000 } },
    }),
  }));
  assert.equal(drumJob.status, 201, JSON.stringify(drumJob.body));
  assert.equal(await remaining("AF-DRUM"), 46_000, "4 л из бочки");
  assert.equal(await remaining("AF-OPEN"), 3_000, "канистры нетронуты");
  assert.equal(await remaining("AF-SEALED"), 5_000);
  const coolant = ((await listJobServices(db, [Number(drumJob.body.jobId)])).get(Number(drumJob.body.jobId)) ?? []).find((service) => service.id === "coolant");
  assert.equal(coolant?.fluidPriceTiyn, 360_000, "4 л × 900 ₸ с ценника бочки");
  await db.prepare("UPDATE containers SET status = 'empty', remaining_ml = 0 WHERE code = 'AF-DRUM'").run();
});

// Раньше не та категория и нехватка были JobServiceError, и приёмка отвечала
// 409 целиком — вместе с маслом. Владелец снял ограничения: что и сколько лить,
// решает сервис; расхождения — предупреждения в ответе и в журнале.
test("жидкость не той категории — заказ создаётся, в предупреждениях и в журнале тары видно расхождение", async () => {
  const wrong = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({
      name: "Нурлан Другойкатегории", phone: "+7 707 300 40 50", vin: "KMHCT41BAEU303910", plate: "301 CAT 02",
      amountKzt: 40_000, extraServices: ["coolant"], extraFluids: { coolant: { productId: oilId, volumeMl: 4_000 } },
    }),
  }));
  assert.equal(wrong.status, 201, JSON.stringify(wrong.body));
  const wrongJobId = Number(wrong.body.jobId);
  assert.ok((wrong.body.verificationWarnings as string[]).some((warning) => /Замена антифриза/.test(warning) && /масло/i.test(warning) && /выбору сервиса/.test(warning)),
    JSON.stringify(wrong.body.verificationWarnings));
  const coolant = ((await listJobServices(db, [wrongJobId])).get(wrongJobId) ?? []).find((service) => service.id === "coolant");
  assert.equal(coolant?.fluidProductId, oilId, "в строке услуги — тот товар, что выбрал сервис");
  assert.equal(coolant?.fluidVolumeMl, 4_000);
  const movement = await db.prepare(`SELECT note FROM stock_movements WHERE job_id = ? AND note LIKE 'extra:coolant:%'`).get<{ note: string }>(wrongJobId);
  assert.match(String(movement?.note), /категория товара «Масло»/, "расхождение категории записано в журнал тары");
  // Не мешаем соседним тестам: заказ отменяется, литры масла — назад в бочку.
  const cancelled = await call(cancelRoute.POST, request("/api/manager/job-cancel", { body: { jobId: wrongJobId, reason: "Тест: проверили категорию", refund: false } }));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
});

test("жидкости меньше литража — заказ с маслом создаётся, списано свободное, недостача в журнале; клиентская цена — за весь объём", async () => {
  assert.equal(await remaining("AF-OPEN"), 3_000);
  assert.equal(await remaining("AF-SEALED"), 5_000);
  const tooMuch = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({
      name: "Сауле Недостачева", phone: "+7 708 612 77 04", vin: "WVWZZZ6RZGY716281", plate: "846 LTR 17",
      amountKzt: 40_000, extraServices: ["coolant"], extraFluids: { coolant: { productId: antifreezeId, volumeMl: 9_000 } },
    }),
  }));
  assert.equal(tooMuch.status, 201, `9 л при 8 свободных — не отказ: ${JSON.stringify(tooMuch.body)}`);
  const shortJobId = Number(tooMuch.body.jobId);
  assert.equal((tooMuch.body.assignedItems as JsonBody[]).length, 1, "масло в заказе — приёмка не откатилась из-за антифриза");
  assert.ok((tooMuch.body.verificationWarnings as string[]).some((warning) => /Замена антифриза/.test(warning) && /недостача 1 л/.test(warning)),
    JSON.stringify(tooMuch.body.verificationWarnings));
  assert.equal(await remaining("AF-OPEN"), 0, "свободное списано целиком, в минус тара не ушла");
  assert.equal(await remaining("AF-SEALED"), 0);
  const movements = await db.prepare(`SELECT delta_ml AS deltaMl, note FROM stock_movements WHERE job_id = ? AND note LIKE 'extra:coolant:%' ORDER BY id`)
    .all<{ deltaMl: number; note: string }>(shortJobId);
  assert.deepEqual(movements.map((row) => Number(row.deltaMl)), [-3_000, -5_000]);
  assert.match(movements[movements.length - 1].note, /недостача 1000 мл: нужно 9000 мл, свободно было 8000 мл/, "недостача — на последней строке списания");
  const coolant = ((await listJobServices(db, [shortJobId])).get(shortJobId) ?? []).find((service) => service.id === "coolant");
  assert.equal(coolant?.fluidVolumeMl, 9_000, "механику — сколько лить, а не сколько было по книге");
  assert.equal(coolant?.fluidPriceTiyn, 900_000, "стойка взяла за 9 л × 1 000 ₸ — строка услуги держит ту же сумму");
  const journal = await db.prepare("SELECT details FROM audit_events WHERE action = 'service_job_created' AND entity_id = ?").get<{ details: string }>(String(shortJobId));
  assert.match(String(journal?.details), /extraServiceWarnings/, "предупреждения услуг — и в журнале заказа");
  assert.match(String(journal?.details), /недостача/);

  // Снятие услуги возвращает ровно списанное — 8 л, а не 9.
  const removed = await call(servicesRoute.DELETE, request("/api/manager/job-services", { method: "DELETE", body: { jobId: shortJobId, serviceId: "coolant" } }));
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(Number(removed.body.fluidReturnedMl), 8_000);
  assert.equal(await remaining("AF-OPEN"), 3_000);
  assert.equal(await remaining("AF-SEALED"), 5_000);

  // Добавление из очереди — то же: не 409, а предупреждение в ответе.
  const added = await call(servicesRoute.POST, request("/api/manager/job-services", {
    body: { jobId: shortJobId, serviceIds: ["coolant"], amountKzt: 0, paymentMethod: "cash", fluids: { coolant: { productId: antifreezeId, volumeMl: 10_000 } } },
  }));
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.ok((added.body.warnings as string[]).some((warning) => /недостача 2 л/.test(warning)), JSON.stringify(added.body.warnings));
  const cancelled = await call(cancelRoute.POST, request("/api/manager/job-cancel", { body: { jobId: shortJobId, reason: "Тест: проверили недостачу", refund: false } }));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(await remaining("AF-OPEN"), 3_000, "отмена до работ вернула списанное");
  assert.equal(await remaining("AF-SEALED"), 5_000);
});

test("тары жидкости нет вовсе — понятный отказ, заказ не создан; к промывке жидкость не привязать", async () => {
  const beforeJobs = Number((await db.prepare("SELECT COUNT(*) AS total FROM service_jobs").get<{ total: number }>())?.total);
  const noStockId = Number((await db.prepare(
    "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn, category) VALUES (?, ?, ?, ?, ?)")
    .run("Антифриз без тары G12", "G12", "", 0, "antifreeze")).lastInsertRowid);
  const none = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({ amountKzt: 30_000, extraServices: ["coolant"], extraFluids: { coolant: { productId: noStockId, volumeMl: 4_000 } } }),
  }));
  assert.notEqual(none.status, 201, "списывать не из чего");
  assert.match(String(none.body.error), /на складе нет/);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS total FROM service_jobs").get<{ total: number }>())?.total), beforeJobs, "заказ не создан — транзакция откатилась целиком");

  const flush = await call(intakeRoute.POST, request("/api/manager/intake", {
    body: intakeBody({ amountKzt: 30_000, extraServices: ["engine-flush"], extraFluids: { "engine-flush": { productId: antifreezeId, volumeMl: 1_000 } } }),
  }));
  assert.notEqual(flush.status, 201);
  assert.match(String(flush.body.error), /не привязывается/);
});

test("bootstrap: автобочка — открытая с самым большим свободным остатком, бочка под резервом работ пропускается", async () => {
  // Те же правила, что у назначения тары на приёмке. Каталог теперь считается
  // в памяти (раньше — вложенными подзапросами, 20 с на боевой базе), и выбор
  // обязан остаться прежним.
  const productId = Number((await db.prepare(
    "INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?)")
    .run("Kroon Выбор Бочки 5W-30", "5W-30", "API SP", 400_000)).lastInsertRowid);
  const insert = (code: string, remainingMl: number, status: string) => db.prepare(`INSERT INTO containers
      (product_id, code, kind, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, opened_at)
      VALUES (?, ?, 'drum', 200000, ?, ?, 250000, ?)`)
    .run(productId, code, remainingMl, status, status === "open" ? new Date().toISOString() : null);
  const small = Number((await insert("PICK-OPEN-SMALL", 30_000, "open")).lastInsertRowid);
  const big = Number((await insert("PICK-OPEN-BIG", 150_000, "open")).lastInsertRowid);
  await insert("PICK-SEALED", 200_000, "sealed");

  const first = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  const pickedFirst = (first.body.products as JsonBody[]).find((product) => Number(product.id) === productId)!;
  assert.equal(pickedFirst.containerCode, "PICK-OPEN-BIG", "открытая с самым большим остатком — первой");
  assert.equal(Number(pickedFirst.remainingMl), 150_000);
  assert.equal(pickedFirst.openDrums, 2);
  assert.equal(pickedFirst.sealedDrums, 1);

  // Большую бочку целиком заняли открытые работы — свободного в ней нет.
  // Реальная работа с платежом — как её создаёт приёмка (FK на бою и в тестовой базе).
  const managerId = Number((await db.prepare("INSERT INTO managers (name, active) VALUES ('Резерв Тест', 1)").run()).lastInsertRowid);
  const customerId = Number((await db.prepare("INSERT INTO customers (name, phone) VALUES ('Резерв Клиент', '+77019990011')").run()).lastInsertRowid);
  const vehicleId = Number((await db.prepare(`INSERT INTO vehicles (customer_id, vin, identifier_key, plate, make, model, mileage_km, estimated_daily_km, qr_public_id, client_access_id)
    VALUES (?, 'PICK0000000000001', 'PICK0000000000001', '909 PIK 02', 'Toyota', 'Camry', 1000, 40, 'car_pick_test_0001', 'client_pick_test_0000000001')`).run(customerId)).lastInsertRowid);
  const paymentId = Number((await db.prepare(`INSERT INTO manager_payments (customer_id, manager_id, amount_tiyn, method, payment_method, status)
    VALUES (?, ?, 1000000, 'cash', 'cash', 'confirmed')`).run(customerId, managerId)).lastInsertRowid);
  const jobId = Number((await db.prepare(`INSERT INTO service_jobs (code, customer_id, vehicle_id, manager_id, payment_id, service_scope, status, initial_mileage_km)
    VALUES ('NNN-PICK-1', ?, ?, ?, ?, 'engine', 'ready', 1000)`).run(customerId, vehicleId, managerId, paymentId)).lastInsertRowid);
  await db.prepare(`INSERT INTO service_job_items (job_id, system, product_id, container_id, expected_volume_ml)
    VALUES (?, 'engine', ?, ?, 150000)`).run(jobId, productId, big);
  const second = await call(bootstrapRoute.GET, request("/api/manager/bootstrap"));
  const pickedSecond = (second.body.products as JsonBody[]).find((product) => Number(product.id) === productId)!;
  assert.equal(Number(pickedSecond.containerId), small, "занятая резервом бочка пропускается — берётся следующая открытая");
  assert.equal(Number(pickedSecond.remainingMl), 30_000);
});

test("drawFluid с недостачей: при оплате услуги чужой резерв не трогается, при закрытии работы — добирается", async () => {
  // Та же тара, что в тесте выше: PICK-OPEN-BIG (150 л) целиком под резервом
  // работы NNN-PICK-1, свободно 30 л в PICK-OPEN-SMALL и 200 л в PICK-SEALED.
  const { drawFluid } = await import("../../src/lib/fluid-draw.server.ts");
  const big = await db.prepare("SELECT id, product_id AS productId FROM containers WHERE code = 'PICK-OPEN-BIG'").get<{ id: number; productId: number }>();
  assert.ok(big, "тара из предыдущего теста на месте");
  const rollback = new Error("rollback");
  const drawAndRollback = async (shortfallFromReserved: boolean | undefined) => {
    let draws: Array<{ containerId: number; volumeMl: number }> = [];
    await db.transaction(async (tx) => {
      draws = await drawFluid(tx, {
        productId: Number(big!.productId), preferredContainerId: Number(big!.id), volumeMl: 240_000, itemId: 0,
        allowShortfall: true, ...(shortfallFromReserved === undefined ? {} : { shortfallFromReserved }),
      });
      throw rollback;
    }).catch((error) => { if (error !== rollback) throw error; });
    return draws;
  };
  const atPayment = await drawAndRollback(false);
  assert.equal(atPayment.reduce((sum, draw) => sum + draw.volumeMl, 0), 230_000, "списано только свободное, 10 л — недостача");
  assert.equal(atPayment.some((draw) => draw.containerId === Number(big!.id)), false, "бочка под чужой работой не тронута");
  const atCompletion = await drawAndRollback(undefined);
  assert.equal(atCompletion.reduce((sum, draw) => sum + draw.volumeMl, 0), 240_000, "масло уже в машине — добрано из физического остатка");
  assert.equal(atCompletion.find((draw) => draw.containerId === Number(big!.id))?.volumeMl, 10_000);
});
