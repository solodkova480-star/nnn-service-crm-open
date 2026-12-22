import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Приёмка: пустые поля у известной машины и фильтры заказа «только фильтры».
 *
 * 1. Стойка шлёт пустой пробег нулём, пустой цвет — «не указан», пустые
 *    «км в день» — null. У машины, которая уже была у нас, это значит «не
 *    назвали»: приёмка не отказывает «пробег ниже последнего» и не затирает
 *    сохранённые пробег, цвет и км в день. Новой машине всё пишется как раньше.
 * 2. Поле shownFilters — артикулы, которые менеджер видел на экране. У заказа
 *    «только фильтры» позиций масла нет, и без поля показанное не доезжало до
 *    механика. С позициями масла дубли по артикулу отсекаются.
 *
 * Запуск: node --test --experimental-strip-types tests/intake-known-vehicle.test.ts
 */

const projectRoot = path.resolve(import.meta.dirname, "..");
const databaseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nnn-intake-known-")), "intake-known.db");
process.env.DATABASE_PATH = databaseFile;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-intake-known-vehicle-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-access-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-access-pin-0123456789";
process.env.NEXT_PUBLIC_APP_ORIGIN = "https://nnn.test";
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
delete process.env.SUPABASE_DB_URL;
delete process.env.VERCEL;
delete process.env.REDIS_URL;

type FakeLookup = Record<string, unknown>;
const lookups = new Map<string, FakeLookup>();
// Подбор по VIN подменяется: ответ берётся из таблицы теста по ключу машины.
(globalThis as unknown as { __nnnIntakeLookups: Map<string, FakeLookup> }).__nnnIntakeLookups = lookups;

const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const wappiStub = pathToFileURL(path.join(projectRoot, "tests/fixtures/wappi-stub.ts")).href;
const vehicleLookupStub = `data:text/javascript,${encodeURIComponent(
  "export async function lookupVehicle(vin) { const key = String(vin).toUpperCase().replace(/[^A-Z0-9]/g, ''); return globalThis.__nnnIntakeLookups?.get(key) ?? null; }",
)}`;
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

const { getDb } = await import("../src/lib/db.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../src/lib/staff-auth.ts");
const { ensureCustomerMergeSchema } = await import("../src/lib/customer-merge.server.ts");
const { parseJobFilterPayload } = await import("../src/lib/job-filters.server.ts");
const intakeRoute = await import("../src/app/api/manager/intake/route.ts");

const db = getDb();
await ensureCustomerMergeSchema(db);
const managerCookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
type JsonBody = Record<string, ReturnType<typeof JSON.parse>>;

async function intake(body: Record<string, unknown>) {
  const response = await intakeRoute.POST(new Request("https://nnn.local/api/manager/intake", {
    method: "POST",
    headers: { cookie: managerCookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json().catch(() => ({})) as JsonBody };
}

const engineOil = Number((await db.prepare("INSERT INTO products (name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, 200000)")
  .run("Тест Мотор 5W-30", "5W-30", "API SP")).lastInsertRowid);
await db.prepare(`INSERT INTO containers (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, opened_at)
  VALUES (?, 'KNW-1', 200000, 200000, 'open', 100000, 'drum', CURRENT_TIMESTAMP)`).run(engineOil);

let clientSequence = 0;
/**
 * Клиент и его машина: ключ — госномер (без техпаспорта), сумма с запасом —
 * денежные проверки здесь не проверяются и мешать не должны.
 */
function newClient() {
  clientSequence += 1;
  const plate = `${String(400 + clientSequence)} KNW 02`;
  const digits = String(10 + clientSequence).padStart(2, "0");
  return {
    name: `Клиент Постоянный ${clientSequence}`, phone: `+7 705 800 ${digits} ${digits}`,
    vin: plate, plate, make: "Toyota", model: "Camry", year: 2016,
  };
}

function visit(client: ReturnType<typeof newClient>, extra: Record<string, unknown> = {}) {
  return {
    ...client,
    color: "белый", initialMileageKm: 150_000, estimatedDailyKm: 55,
    withoutDocument: true, confirmNewVehicle: true,
    serviceScope: "engine", paymentMethod: "cash", amountKzt: 5_000_000,
    items: [{ system: "engine", productId: engineOil, expectedVolumeMl: 4_400 }],
    ...extra,
  };
}

type VehicleRow = { id: number; color: string; mileageKm: number; dailyKm: number; estimatedAt: string };
async function vehicleOf(client: ReturnType<typeof newClient>): Promise<VehicleRow> {
  const row = await db.prepare(`SELECT id, color, mileage_km AS mileageKm, estimated_daily_km AS dailyKm, mileage_estimated_at AS estimatedAt
    FROM vehicles WHERE plate = ?`).get<VehicleRow>(client.plate);
  assert.ok(row, "машина заведена");
  return { ...row, mileageKm: Number(row.mileageKm), dailyKm: Number(row.dailyKm) };
}

/** Закрыть открытую работу: одна машина — одно открытое задание, второй визит иначе упрётся в него. */
async function closeJobs(vehicleId: number) {
  await db.prepare("UPDATE service_jobs SET status = 'cancelled' WHERE vehicle_id = ? AND status IN ('ready', 'in_progress')").run(vehicleId);
}

async function readingsOf(vehicleId: number): Promise<number[]> {
  const rows = await db.prepare("SELECT mileage_km AS km FROM mileage_readings WHERE vehicle_id = ? ORDER BY id").all<{ km: number }>(vehicleId);
  return rows.map((row) => Number(row.km));
}

async function jobOf(jobId: number) {
  const row = await db.prepare("SELECT initial_mileage_km AS km, service_filters AS filters FROM service_jobs WHERE id = ?")
    .get<{ km: number; filters: string }>(jobId);
  assert.ok(row, "работа создана");
  return { km: Number(row.km), ...parseJobFilterPayload(row.filters) };
}

test("известная машина, пробег 0 / «не указан» / км в день null — не отказ и не затирание: остаются сохранённые", async () => {
  const client = newClient();
  const first = await intake(visit(client));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const saved = await vehicleOf(client);
  assert.deepEqual([saved.color, saved.mileageKm, saved.dailyKm], ["белый", 150_000, 55]);
  await closeJobs(saved.id);
  // Отметка «пробег на дату» — в прошлом: если приёмка её сдвинет, оценка текущего пробега откатится.
  await db.prepare("UPDATE vehicles SET mileage_estimated_at = '2026-01-01 00:00:00' WHERE id = ?").run(saved.id);

  // Ровно так стойка шлёт пустые поля (mileageForServer / colorForServer / dailyKmForServer).
  const empty = await intake(visit(client, { initialMileageKm: 0, color: "не указан", estimatedDailyKm: null, confirmNewVehicle: false }));
  assert.equal(empty.status, 201, JSON.stringify(empty.body));
  const after = await vehicleOf(client);
  assert.equal(after.mileageKm, 150_000, "пробег из карточки не обнулён");
  assert.equal(after.color, "белый", "цвет из карточки не стал «не указан»");
  assert.equal(after.dailyKm, 55, "км в день из карточки не стали 40 от пустого поля");
  assert.equal(after.estimatedAt, "2026-01-01 00:00:00", "отметка пробега не сдвинута без самого пробега");
  assert.deepEqual(await readingsOf(saved.id), [150_000], "ноль с пустого поля не лёг в историю пробега");
  assert.equal((await jobOf(Number(empty.body.jobId))).km, 150_000, "в работе — последний сохранённый пробег, а не 0");
  assert.ok((empty.body.verificationWarnings as string[]).some((warning) => /Пробег не указан — оставлен последний сохранённый: 150\s?000 км/.test(warning)),
    JSON.stringify(empty.body.verificationWarnings));
  await closeJobs(saved.id);

  // Полей нет вовсе (или null / пустая строка) — то же самое.
  const absent = await intake(visit(client, { initialMileageKm: null, color: "", estimatedDailyKm: undefined, confirmNewVehicle: false }));
  assert.equal(absent.status, 201, JSON.stringify(absent.body));
  const again = await vehicleOf(client);
  assert.deepEqual([again.color, again.mileageKm, again.dailyKm], ["белый", 150_000, 55]);
  await closeJobs(saved.id);

  // Клиент сказал, что теперь ездит 40 в день, — названные 40 пишутся, а не считаются «не указано».
  const named40 = await intake(visit(client, { initialMileageKm: 0, estimatedDailyKm: 40, confirmNewVehicle: false }));
  assert.equal(named40.status, 201, JSON.stringify(named40.body));
  assert.equal((await vehicleOf(client)).dailyKm, 40, "названные 40 км в день записаны поверх 55");
  await closeJobs(saved.id);
});

test("известная машина: названные пробег, цвет и км в день пишутся; пробег ниже сохранённого — по-прежнему отказ", async () => {
  const client = newClient();
  assert.equal((await intake(visit(client))).status, 201);
  const saved = await vehicleOf(client);
  await closeJobs(saved.id);

  const lower = await intake(visit(client, { initialMileageKm: 15_000, confirmNewVehicle: false }));
  assert.equal(lower.status, 409, JSON.stringify(lower.body));
  assert.match(String(lower.body.error), /Пробег ниже последнего сохранённого/);

  const stated = await intake(visit(client, { initialMileageKm: 161_000, color: "чёрный", estimatedDailyKm: 70, confirmNewVehicle: false }));
  assert.equal(stated.status, 201, JSON.stringify(stated.body));
  const after = await vehicleOf(client);
  assert.deepEqual([after.color, after.mileageKm, after.dailyKm], ["чёрный", 161_000, 70]);
  assert.deepEqual(await readingsOf(saved.id), [150_000, 161_000]);
  assert.equal((await jobOf(Number(stated.body.jobId))).km, 161_000);
  assert.ok(!(stated.body.verificationWarnings as string[]).some((warning) => /Пробег не указан/.test(warning)));
  await closeJobs(saved.id);

  // У старой карточки «км в день» бывает ноль — пустое поле ставит 40, как новой машине.
  await db.prepare("UPDATE vehicles SET estimated_daily_km = 0 WHERE id = ?").run(saved.id);
  const legacy = await intake(visit(client, { initialMileageKm: 0, estimatedDailyKm: null, confirmNewVehicle: false }));
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
  assert.equal((await vehicleOf(client)).dailyKm, 40);
  await closeJobs(saved.id);
});

test("новая машина с пустыми полями — как раньше: 0 км, «не указан», 40 км в день", async () => {
  const client = newClient();
  const created = await intake(visit(client, { initialMileageKm: 0, color: "не указан", estimatedDailyKm: null }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const vehicle = await vehicleOf(client);
  assert.deepEqual([vehicle.color, vehicle.mileageKm, vehicle.dailyKm], ["не указан", 0, 40]);
  assert.deepEqual(await readingsOf(vehicle.id), [0]);
  assert.equal((await jobOf(Number(created.body.jobId))).km, 0);
  assert.ok(!(created.body.verificationWarnings as string[]).some((warning) => /Пробег не указан/.test(warning)));

  // Цвет пустой строкой — тоже «не указан», а не отказ.
  const blank = newClient();
  const blankColor = await intake(visit(blank, { color: "" }));
  assert.equal(blankColor.status, 201, JSON.stringify(blankColor.body));
  assert.equal((await vehicleOf(blank)).color, "не указан");
});

test("«только фильтры»: артикулы из shownFilters доезжают до задания механику", async () => {
  const client = newClient();
  const result = await intake(visit(client, {
    serviceScope: "filters", items: [],
    shownFilters: {
      oil: [
        { partNumber: "ST 6103", url: "https://sct-germany.de/st6103", source: "SCT", confidence: "exact" },
        { partNumber: "W 68/3", url: "javascript:alert(1)", source: "MANN", confidence: "catalog" },
        { partNumber: "W68/3", source: "MANN (дубль в другой записи)" },
        { partNumber: "x" },
        "мусор",
      ],
      cabin: [{ partNumber: "SA 1195", source: "SCT", confidence: "exact" }],
      brakes: [{ partNumber: "не наша категория" }],
    },
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const job = await jobOf(Number(result.body.jobId));
  assert.deepEqual(job.filters.oil?.map((filter) => filter.partNumber), ["ST 6103", "W 68/3"], "дубль в другой записи и мусор отброшены");
  assert.equal(job.filters.oil?.[1].url, "", "не http(s)-ссылка механику не уходит");
  assert.equal(job.filters.oil?.[0].url, "https://sct-germany.de/st6103");
  assert.deepEqual(job.filters.cabin?.map((filter) => filter.partNumber), ["SA 1195"]);
  assert.deepEqual(job.filters.air, []);
  assert.equal("brakes" in job.filters, false);
  // Сервер по VIN их не подтвердил — механик видит пометку «сверьте перед установкой».
  assert.ok(job.notes.oil?.some((note) => /показан на приёмке/.test(note)), JSON.stringify(job.notes));
  assert.ok(job.notes.cabin?.some((note) => /показан на приёмке/.test(note)), JSON.stringify(job.notes));

  // Поле кривое (строка, массив) — заказ не ломается, фильтров просто нет.
  const odd = await intake(visit(newClient(), { serviceScope: "filters", items: [], shownFilters: "oil" }));
  assert.equal(odd.status, 201, JSON.stringify(odd.body));
  assert.deepEqual((await jobOf(Number(odd.body.jobId))).filters.oil, []);
});

test("с позицией масла фильтры берутся из неё, shownFilters только добирает — без дублей", async () => {
  const client = newClient();
  const result = await intake(visit(client, {
    items: [{
      system: "engine", productId: engineOil, expectedVolumeMl: 4_400,
      selectionEvidence: { serviceFilters: { oil: [{ partNumber: "ST 6103", source: "SCT", confidence: "exact" }], air: [{ partNumber: "SA 8166", source: "SCT" }] } },
    }],
    shownFilters: {
      oil: [{ partNumber: "ST6103", source: "SCT" }, { partNumber: "W 68/3", source: "MANN" }],
      air: [{ partNumber: "SA 8166", source: "SCT" }],
    },
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const job = await jobOf(Number(result.body.jobId));
  assert.deepEqual(job.filters.oil?.map((filter) => filter.partNumber), ["ST 6103", "W 68/3"]);
  assert.deepEqual(job.filters.air?.map((filter) => filter.partNumber), ["SA 8166"]);
  const item = await db.prepare("SELECT selection_evidence AS evidence FROM service_job_items WHERE job_id = ?").get<{ evidence: string }>(Number(result.body.jobId));
  const evidence = JSON.parse(String(item?.evidence ?? "{}")) as { serviceFilters?: Record<string, Array<{ partNumber: string }>> };
  assert.deepEqual(evidence.serviceFilters?.oil?.map((filter) => filter.partNumber), ["ST 6103", "W 68/3"], "в позиции — тот же список, без дублей");
});

test("сервер по VIN нашёл фильтр — он главнее показанного; показанное добирает молчавшие категории", async () => {
  const client = newClient();
  const empty = { oil: [], air: [], fuel: [], cabin: [], transmission: [] };
  lookups.set(client.plate.toUpperCase().replace(/[^A-Z0-9]/g, ""), {
    vehicle: { make: "Toyota", model: "Camry", fuelType: "Gasoline", engineDisplacementCc: 2494 },
    applications: [{ make: "Toyota", model: "Camry" }],
    oilSpecifications: [],
    oilFilters: [],
    serviceFilters: { ...empty, oil: [{ partNumber: "90915-YZZE1", source: "Toyota", confidence: "exact" }] },
    serviceFilterNotes: {},
  });
  const result = await intake(visit(client, {
    serviceScope: "filters", items: [],
    shownFilters: { oil: [{ partNumber: "W 68/3", source: "MANN" }], cabin: [{ partNumber: "SA 1195", source: "SCT" }] },
  }));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const job = await jobOf(Number(result.body.jobId));
  assert.deepEqual(job.filters.oil?.map((filter) => filter.partNumber), ["90915-YZZE1"]);
  assert.deepEqual(job.filters.cabin?.map((filter) => filter.partNumber), ["SA 1195"]);
  assert.ok(!job.notes.oil?.some((note) => /показан на приёмке/.test(note)), "подтверждённая категория без пометки");
});
