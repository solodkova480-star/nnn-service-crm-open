import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/**
 * Время подбора: Pajero Junior H57A0029434 (задача 18.09.2026).
 *
 * 18.09 подбор этой машины собрал 48–50 секунд при потолке маршрута 45 и
 * получил 504: ИИ спрашивался до трёх раз подряд по 15–20 секунд (один раз —
 * вне всякого бюджета), японские каталоги держали веер по 10–12 секунд на
 * запрос, а одна зависшая запись в базу роняла соседние запросы экрана
 * «База данных не ответила вовремя». Здесь проверяются правки по каждому
 * виновнику — без сети и без настоящей базы.
 */

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
// База для серверных модулей — та, что тест положил в globalThis.__lookupTestDb.
const dbStub = `data:text/javascript,${encodeURIComponent("export function getDb(){ if (!globalThis.__lookupTestDb) throw new Error('база в тесте не задана'); return globalThis.__lookupTestDb; } export async function audit(){}")}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      return { url: pathToFileURL(path.resolve(`src/${specifier.slice(2)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { withDeadline, timeLeft, DeadlineExceededError } = await import("../src/lib/deadline.ts");
const { aiOilBudgetMs, aiOilCacheKey, aiOilCacheTtlSeconds, AI_OIL_MAX_MS, AI_OIL_FOUND_TTL_SECONDS, AI_OIL_MISS_TTL_SECONDS } = await import("../src/lib/ai-oil-policy.ts");
const { runOilProviderChain, resetOilProviderCircuits } = await import("../src/lib/oil-provider-chain.ts");
type OilProvider = import("../src/lib/oil-provider-chain.ts").OilProvider;
type OilSpecification = import("../src/lib/oil-provider-chain.ts").OilSpecification;
const { displacementsClose } = await import("../src/lib/engine-displacement.ts");
const { lookupCacheKey, LOOKUP_LOGIC_VERSION } = await import("../src/lib/vehicle-lookup-cache.ts");
const { serialized, DatabaseUnavailableError } = await import("../src/lib/database.ts");
const { enrichOilWithFallbacks } = await import("../src/lib/oil-fallback-enrichment.ts");
const { isFrameNumber, lookupFilterFallbacks } = await import("../src/lib/filter-fallbacks.server.ts");
const { isMissingTableError, readFilterFitmentCache, readFilterFitmentCacheResult, saveFilterFitmentCache } = await import("../src/lib/filter-fitment-cache.server.ts");
const { identifyVehicleByAi, ensureAiVehicleSchema } = await import("../src/lib/ai-vehicle.server.ts");
type CrmDatabase = import("../src/lib/database.ts").CrmDatabase;

const shared = globalThis as typeof globalThis & {
  __lookupTestDb?: unknown;
  nnnQueryQueue?: Promise<unknown>;
  filterCacheTableUnavailable?: boolean;
  aiVehicleSchemaReady?: Promise<void>;
};
const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
  delete shared.__lookupTestDb;
  delete shared.filterCacheTableUnavailable;
  delete shared.aiVehicleSchemaReady;
});

// ───────────── общий срок ─────────────

test("withDeadline отдаёт ответ, если он успел, и понятный отказ, если нет", async () => {
  assert.equal(await withDeadline(Promise.resolve("готово"), 1_000, "Каталог"), "готово");
  await assert.rejects(
    withDeadline(new Promise(() => undefined), 250, "Масла"),
    (error: unknown) => error instanceof DeadlineExceededError && /Масла: общий лимит времени исчерпан/.test((error as Error).message),
  );
  assert.equal(timeLeft(undefined), Number.POSITIVE_INFINITY);
  assert.equal(timeLeft(10_000, 4_000), 6_000);
});

// ───────────── ИИ о масле: сколько ждать и что помнить ─────────────

test("ИИ о масле: запрет вызывающего и остаток срока решают, спрашивать ли вообще", () => {
  const now = 1_000_000;
  // Второй заход за маслом ИИ не спрашивает — 18.09 он добавил 20 секунд вне бюджета.
  assert.equal(aiOilBudgetMs({ ai: false }, now), null);
  assert.equal(aiOilBudgetMs({ ai: false, deadlineAt: now + 30_000 }, now), null);
  // Без общего срока — свои двадцать секунд, как раньше.
  assert.equal(aiOilBudgetMs({}, now), AI_OIL_MAX_MS);
  // Срок далеко — всё равно не дольше двадцати.
  assert.equal(aiOilBudgetMs({ deadlineAt: now + 40_000 }, now), AI_OIL_MAX_MS);
  // Осталось 12 с — ИИ получает 10 (две секунды на сборку ответа и склад).
  assert.equal(aiOilBudgetMs({ deadlineAt: now + 12_000 }, now), 10_000);
  // Осталось 7 с — ответа с поиском не дождаться, запрос только стоил бы денег.
  assert.equal(aiOilBudgetMs({ deadlineAt: now + 7_000 }, now), null);
  assert.equal(aiOilBudgetMs({ deadlineAt: now - 1 }, now), null);
});

test("ИИ о масле: ключ памяти — модификация, а не конкретный VIN; «не найдено» живёт недолго", () => {
  const query = { vin: "H57A0029434", make: "Mitsubishi", model: "Pajero JR", modelYear: "1996", engineDisplacementCc: "1090", engineCodes: ["4A31", "4a31"] };
  const same = { ...query, vin: "H57A0011111", make: " MITSUBISHI ", model: "PAJERO  JR", engineCodes: ["4A31"] };
  assert.equal(aiOilCacheKey(query), aiOilCacheKey(same));
  assert.notEqual(aiOilCacheKey(query), aiOilCacheKey({ ...query, engineDisplacementCc: "659" }));
  assert.equal(aiOilCacheTtlSeconds([]), AI_OIL_MISS_TTL_SECONDS);
  assert.equal(aiOilCacheTtlSeconds([{ component: "Моторное масло", viscosity: "10W-30", approvals: [], capacity: "", note: "", source: "ИИ" }]), AI_OIL_FOUND_TTL_SECONDS);
  assert.ok(AI_OIL_MISS_TTL_SECONDS < AI_OIL_FOUND_TTL_SECONDS);
});

// ───────────── цепочка масла: каталог параллельно с Olyslager ─────────────

const engine = (source: string, viscosity = "10W-30"): OilSpecification => ({ component: "Моторное масло", system: "engine", viscosity, approvals: [], capacity: "3.5 л", note: "", source });
const gearbox = (source: string): OilSpecification => ({ component: "АКПП", system: "transmission", viscosity: "ATF SP-III", approvals: [], capacity: "", note: "", source });
const provider = (id: OilProvider["id"], lookup: OilProvider["lookup"]): OilProvider => ({ id, label: id, configured: true, lookup });

test("каталог масел стартует сразу, а не после Olyslager: две медленные ступени — одно ожидание", async () => {
  resetOilProviderCircuits();
  const started: string[] = [];
  const slow = (id: OilProvider["id"], ms: number, answer: OilSpecification[]) => provider(id, async () => { started.push(id); await sleep(ms); return answer; });
  const startedAt = Date.now();
  const result = await runOilProviderChain({ vin: "H57A0029434", make: "Mitsubishi", model: "Pajero JR" }, [
    slow("olyslager", 400, []),
    slow("ravenol", 400, [engine("Каталог NNN Service")]),
  ], { complementMissingSystems: true, prefetch: ["ravenol"] });
  const elapsed = Date.now() - startedAt;
  assert.deepEqual(started.sort(), ["olyslager", "ravenol"]);
  assert.ok(elapsed < 700, `ступени шли друг за другом: ${elapsed} мс`);
  assert.equal(result.activeProvider, "ravenol");
  assert.equal(result.specifications[0]?.viscosity, "10W-30");
});

test("порядок доверия прежний: заранее спрошенный каталог не перебивает первый источник", async () => {
  resetOilProviderCircuits();
  const result = await runOilProviderChain({ vin: "X" }, [
    provider("olyslager", async () => { await sleep(80); return [engine("Olyslager", "5W-30")]; }),
    // Каталог ответил раньше, но моторное масло уже закрыто первым — берётся только коробка.
    provider("ravenol", async () => [engine("Каталог NNN Service", "10W-40"), gearbox("Каталог NNN Service")]),
  ], { complementMissingSystems: true, prefetch: ["ravenol"] });
  const engineRow = result.specifications.find((item) => item.system === "engine");
  assert.equal(engineRow?.viscosity, "5W-30");
  assert.equal(engineRow?.source, "Olyslager");
  assert.ok(result.specifications.some((item) => item.system === "transmission"));
  assert.deepEqual(result.providersUsed, ["olyslager", "ravenol"]);
});

test("отказ заранее спрошенного каталога, который так и не понадобился, не всплывает", async () => {
  resetOilProviderCircuits();
  const result = await runOilProviderChain({ vin: "X" }, [
    provider("olyslager", async () => [engine("Olyslager"), gearbox("Olyslager")]),
    provider("ravenol", async () => { throw new Error("каталог упал"); }),
  ], { complementMissingSystems: true, prefetch: ["ravenol"] });
  assert.equal(result.activeProvider, "olyslager");
  // До каталога очередь не дошла — в попытках его нет, и процесс не упал от необработанного отказа.
  assert.equal(result.attempts.some((attempt) => attempt.provider === "ravenol"), false);
  await sleep(10);
});

// ───────────── второй заход за маслом ─────────────

const emptyOil = () => ({ specifications: [gearbox("Справочник")], activeProvider: null, providersUsed: [], configured: true, attempts: [] });
const noFilters = () => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });

test("объём каталога 1100 против 1090 по документу — не повод для второго захода за маслом", async () => {
  let calls = 0;
  const result = await enrichOilWithFallbacks({
    oil: emptyOil(), filters: noFilters(), filterSources: [],
    make: "MITSUBISHI", model: "PAJERO JR", year: "1996",
    engineCodes: ["4A31"], bodyCodes: ["H57A"], engineDisplacementCc: "1090", enginePowerKw: "36",
    // Ровно то, что SCT отдаёт по Pajero Junior I: 1100 см³, 59 кВт.
    catalogIdentity: { engineCode: "4A31", engineVolumeCc: 1100, powerKw: 59, exact: true, source: "SCT Germany Catalogue" },
    lookupOil: async () => { calls += 1; return emptyOil(); },
  });
  assert.equal(calls, 0, "раньше «1100 ≠ 1090» запускало повтор цепочки вместе с ИИ");
  assert.equal(result.oil.specifications.length, 1);

  // Другой объём — это уже новое знание о машине: повтор нужен.
  await enrichOilWithFallbacks({
    oil: emptyOil(), filters: noFilters(), filterSources: [],
    make: "MITSUBISHI", model: "PAJERO JR", engineCodes: ["4A31"], bodyCodes: [], engineDisplacementCc: "1090",
    catalogIdentity: { engineCode: "4A31", engineVolumeCc: 1500, exact: true, source: "SCT" },
    lookupOil: async () => { calls += 1; return emptyOil(); },
  });
  assert.equal(calls, 1);
});

test("объёмы сравниваются с точностью до округления", () => {
  assert.equal(displacementsClose(1100, "1090"), true);
  assert.equal(displacementsClose("1094", 1090), true);
  assert.equal(displacementsClose(1500, 1090), false);
  assert.equal(displacementsClose(659, 1094), false);
  // Незнание с любой стороны — «не различаются»: сравнивать не с чем.
  assert.equal(displacementsClose(undefined, 1090), true);
  assert.equal(displacementsClose(1100, ""), true);
});

// ───────────── веер фильтров: RockAuto для номера кузова ─────────────

function fanOutMocks(calls: string[]) {
  const empty = () => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
  const none = (id: string, label: string) => ({ filters: empty(), source: { id, label, url: "https://example.test", ok: false, note: "мок" } });
  return {
    sct: async () => { calls.push("sct"); return { ...none("sct", "SCT Germany Catalogue"), identity: null }; },
    asakashi: async () => { calls.push("asakashi"); return empty(); },
    azumi: async () => { calls.push("azumi"); return empty(); },
    jda: async () => { calls.push("jda"); return empty(); },
    sakura: async () => { calls.push("sakura"); return empty(); },
    mann: async () => { calls.push("mann"); return { filters: empty(), notices: [], serviceNotes: empty(), selection: null }; },
    wix: async () => { calls.push("wix"); return { filters: empty(), application: null, source: none("wix-europe", "WIX Europe Official Catalogue").source }; },
    rockauto: async () => { calls.push("rockauto"); return none("rockauto", "RockAuto USA Catalog") as never; },
    lynx: async () => { calls.push("lynx"); return none("lynx", "LYNXauto Web Catalogue") as never; },
    wixUsa: async () => { calls.push("wix-usa"); return none("wix-usa", "WIX USA Catalogue") as never; },
  };
}

test("модель японского рынка в каталог США не ходит — RockAuto был хвостом веера", async () => {
  globalThis.fetch = (async () => { throw new Error("сеть в тесте не нужна"); }) as typeof fetch;
  assert.equal(isFrameNumber("H57A0029434"), true);
  assert.equal(isFrameNumber("NZE121-3012345"), true);
  assert.equal(isFrameNumber("JMBSNCS3A7U012345"), false);
  assert.equal(isFrameNumber(""), false);

  const calls: string[] = [];
  const result = await lookupFilterFallbacks({ vin: "H57A0029434", make: "MITSUBISHI", model: "PAJERO JR", year: "1996", engineDisplacementCc: "1090", engineCodes: ["4A31"], bodyCodes: ["H57A"] }, fanOutMocks(calls) as never);
  assert.equal(calls.includes("rockauto"), false);
  const rockauto = result.sources.find((source) => source.id === "rockauto");
  assert.match(rockauto?.note ?? "", /модель японского рынка/);

  // Ручной подбор той же модели без номера — тоже без каталога США.
  const manualCalls: string[] = [];
  await lookupFilterFallbacks({ make: "MITSUBISHI", model: "PAJERO JR", year: "1996", engineDisplacementCc: "1090" }, fanOutMocks(manualCalls) as never);
  assert.equal(manualCalls.includes("rockauto"), false);

  // Настоящий 17-значный VIN — RockAuto спрашивается, как раньше.
  const vinCalls: string[] = [];
  await lookupFilterFallbacks({ vin: "1HGCM82633A007736", make: "HONDA", model: "ACCORD", year: "2003" }, fanOutMocks(vinCalls) as never);
  assert.ok(vinCalls.includes("rockauto"));
});

test("номер кузова модели, которая есть в США (CR-V RD1), RockAuto не теряет — он ищет по модели и году", async () => {
  globalThis.fetch = (async () => { throw new Error("сеть в тесте не нужна"); }) as typeof fetch;
  const calls: string[] = [];
  let asked: { vin?: string; model?: string } | null = null;
  const mocks = fanOutMocks(calls);
  const result = await lookupFilterFallbacks({ vin: "RD1-1234567", make: "HONDA", model: "CR-V", year: "1999", engineDisplacementCc: "1972" }, {
    ...mocks,
    rockauto: async (query: { vin?: string; model?: string }) => {
      asked = query;
      calls.push("rockauto");
      return { filters: { oil: [{ partNumber: "RA-OIL", url: "https://www.rockauto.com/x", source: "RockAuto catalogue · WIX", confidence: "catalog" as const }], air: [], fuel: [], cabin: [], transmission: [] }, source: { id: "rockauto" as const, label: "RockAuto USA Catalog" as const, url: "https://www.rockauto.com", ok: true, note: "найдено" } };
    },
  } as never);
  assert.ok(calls.includes("rockauto"), "номер кузова — не повод пропускать каталог США");
  assert.equal((asked as { model?: string } | null)?.model, "CR-V");
  assert.ok(result.filters.oil.some((item) => item.partNumber === "RA-OIL"), JSON.stringify(result.filters.oil));
});

// ───────────── память подбора: разовый сбой — не «таблицы нет» ─────────────

test("таймаут базы не переводит память подбора в журнал навсегда", async () => {
  assert.equal(isMissingTableError({ code: "42P01", message: "relation \"vehicle_filter_cache\" does not exist" }), true);
  assert.equal(isMissingTableError(new Error("no such table: vehicle_filter_cache")), true);
  assert.equal(isMissingTableError(new DatabaseUnavailableError()), false);
  assert.equal(isMissingTableError(new Error("Connection terminated unexpectedly")), false);

  const auditQueries: string[] = [];
  shared.__lookupTestDb = {
    prepare(sql: string) {
      return {
        async get() {
          if (/audit_events/.test(sql)) { auditQueries.push(sql); return undefined; }
          throw new DatabaseUnavailableError();
        },
      };
    },
  };
  assert.equal(await readFilterFitmentCache("vin:H57A0029434"), null);
  await saveFilterFitmentCache("vin:H57A0029434", { ...noFilters(), oil: [{ partNumber: "T7325", url: "https://jdafilter.com", source: "JDA", confidence: "exact" }] });
  assert.equal(shared.filterCacheTableUnavailable, undefined, "разовый таймаут не должен включать журнал на всё время жизни инстанса");
  assert.equal(auditQueries.length, 0, "лишних запросов в audit_events нет");

  // А вот «таблицы нет» — навсегда до миграции, и память переезжает в журнал.
  shared.__lookupTestDb = {
    prepare(sql: string) {
      return {
        async get() {
          if (/audit_events/.test(sql)) { auditQueries.push(sql); return undefined; }
          throw Object.assign(new Error("relation \"vehicle_filter_cache\" does not exist"), { code: "42P01" });
        },
      };
    },
  };
  assert.equal(await readFilterFitmentCache("vin:H57A0029434"), null);
  assert.equal(shared.filterCacheTableUnavailable, true);
  assert.equal(auditQueries.length, 1);
});

// ───────────── очередь запросов к базе ─────────────

const flush = async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); };

test("очередь: запрос, дождавшийся зависшего соседа, получает свой срок, а не остаток чужого", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  delete shared.nnnQueryQueue;
  // Голова очереди висит 19 секунд (мёртвый сокет, долгая запись).
  const head = serialized(() => new Promise<string>((resolve) => setTimeout(() => resolve("голова"), 19_000)));
  await flush();
  t.mock.timers.tick(1_000);
  let budget = 0;
  // Второй встал через секунду и сам выполняется три секунды — по свежему соединению.
  const second = serialized((budgetMs) => {
    budget = budgetMs;
    return new Promise<string>((resolve) => setTimeout(() => resolve("второй"), 3_000));
  });
  t.mock.timers.tick(18_000);
  await flush();
  assert.equal(budget, 5_000, "дождавшийся на девятнадцатой секунде получает пять секунд на выполнение");
  // Раньше срок считался от постановки в очередь: отказ на 21-й секунде,
  // хотя ответ пришёл бы на 22-й.
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(await head, "голова");
  assert.equal(await second, "второй");
});

test("очередь: ждавший дольше срока получает отказ, и его запрос не уходит в базу вовсе", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 });
  delete shared.nnnQueryQueue;
  const head = serialized(() => new Promise<string>((resolve) => setTimeout(() => resolve("голова"), 25_000)));
  await flush();
  let sent = false;
  const waiter = serialized(async () => { sent = true; return "запись"; });
  const outcome = waiter.then(() => "ok", (error: unknown) => error);
  t.mock.timers.tick(20_000);
  await flush();
  assert.ok((await outcome) instanceof DatabaseUnavailableError);
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(await head, "голова");
  assert.equal(sent, false, "запись после отказа была бы хуже ошибки");
});

// ───────────── ИИ по VIN: срок и память «не опознал» ─────────────

function memoryDb(store = new Map<string, string>()) {
  return {
    dialect: "sqlite",
    prepare(sql: string) {
      return {
        async get(key?: string) {
          return sql.startsWith("SELECT") && key && store.has(key) ? { facts: store.get(key), createdAt: new Date() } : undefined;
        },
        async run(...args: unknown[]) {
          if (sql.startsWith("INSERT")) store.set(String(args[0]), String(args[2]));
          if (sql.startsWith("UPDATE")) store.set(String(args[1]), String(args[0]));
          return { changes: 1 };
        },
        async all() { return []; },
      };
    },
  } as unknown as CrmDatabase;
}

const pajero = { vin: "H57A0029434", make: "MITSUBISHI", model: "PAJERO JR", year: 1996, engineDisplacementCc: "1090", enginePowerKw: "36" };

test("ИИ по VIN не спрашивается, когда срок подбора уже почти вышел", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  let asked = 0;
  globalThis.fetch = (async () => { asked += 1; throw new Error("сеть не должна дёргаться"); }) as typeof fetch;
  const store = new Map<string, string>();
  assert.equal(await identifyVehicleByAi(pajero, memoryDb(store), { deadlineAt: Date.now() + 500 }), null);
  assert.equal(asked, 0);
  assert.equal(store.size, 0);
});

test("«не опознал» запоминается коротко: повтор подбора не ждёт те же пятнадцать секунд", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  let asked = 0;
  globalThis.fetch = (async () => {
    asked += 1;
    return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
  }) as typeof fetch;
  const store = new Map<string, string>();
  assert.equal(await identifyVehicleByAi(pajero, memoryDb(store)), null);
  assert.equal(asked, 1);
  assert.equal(store.size, 1);
  assert.match([...store.values()][0] ?? "", /notFound/);
  // Второй раз — из памяти, без вопроса.
  assert.equal(await identifyVehicleByAi(pajero, memoryDb(store)), null);
  assert.equal(asked, 1);
});

test("сбой источника (сеть, таймаут) не запоминается — в следующий раз спросим снова", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  globalThis.fetch = (async () => { throw new Error("timeout"); }) as typeof fetch;
  const store = new Map<string, string>();
  assert.equal(await identifyVehicleByAi(pajero, memoryDb(store)), null);
  assert.equal(store.size, 0);
});

test("таблица памяти ИИ на Postgres готова — никаких DDL с блокировкой таблицы в подборе", async () => {
  const executed: string[] = [];
  const postgres = (ready: unknown) => ({
    dialect: "postgres",
    prepare(sql: string) {
      return {
        async get() { executed.push(sql); return /pg_class/.test(sql) ? ready : undefined; },
        async run() { executed.push(sql); return { changes: 0 }; },
      };
    },
  }) as unknown as CrmDatabase;

  await ensureAiVehicleSchema(postgres({ rls: true, forced: true, indexed: true }));
  assert.equal(executed.some((sql) => /CREATE|ALTER/.test(sql)), false, JSON.stringify(executed));

  // Таблицы нет (миграцию не применили) — заводится, как раньше.
  delete shared.aiVehicleSchemaReady;
  executed.length = 0;
  await ensureAiVehicleSchema(postgres(undefined));
  assert.ok(executed.some((sql) => /CREATE TABLE IF NOT EXISTS ai_vehicle_facts/.test(sql)));
  assert.ok(executed.some((sql) => /FORCE ROW LEVEL SECURITY/.test(sql)));
});

test("проверка схемы памяти ИИ не удалась (база медленная) — никаких DDL и ничего не запомнено", async () => {
  const executed: string[] = [];
  delete shared.aiVehicleSchemaReady;
  const slow = {
    dialect: "postgres",
    prepare(sql: string) {
      return {
        async get() { executed.push(sql); throw new DatabaseUnavailableError(); },
        async run() { executed.push(sql); return { changes: 0 }; },
      };
    },
  } as unknown as CrmDatabase;
  await assert.rejects(ensureAiVehicleSchema(slow));
  assert.equal(executed.some((sql) => /CREATE|ALTER/.test(sql)), false, JSON.stringify(executed));
  assert.equal(shared.aiVehicleSchemaReady, undefined, "следующий подбор проверит схему заново");

  // База ожила — проверка проходит, DDL по-прежнему не нужны.
  executed.length = 0;
  const healthy = {
    dialect: "postgres",
    prepare(sql: string) {
      return {
        async get() { executed.push(sql); return /pg_class/.test(sql) ? { rls: true, forced: true, indexed: true } : undefined; },
        async run() { executed.push(sql); return { changes: 0 }; },
      };
    },
  } as unknown as CrmDatabase;
  await ensureAiVehicleSchema(healthy);
  assert.equal(executed.some((sql) => /CREATE|ALTER/.test(sql)), false);
});

test("память подбора: сбой чтения отличается от «записи нет» — запись вслепую не затирает сохранённое", async () => {
  shared.__lookupTestDb = {
    prepare() {
      return { async get() { throw new DatabaseUnavailableError(); } };
    },
  };
  assert.deepEqual(await readFilterFitmentCacheResult("vin:H57A0029434"), { ok: false });
  // Старый вход для экрана — как раньше: null.
  assert.equal(await readFilterFitmentCache("vin:H57A0029434"), null);

  shared.__lookupTestDb = {
    prepare() {
      return { async get() { return undefined; } };
    },
  };
  assert.deepEqual(await readFilterFitmentCacheResult("vin:H57A0029434"), { ok: true, value: null });

  shared.__lookupTestDb = {
    prepare() {
      return {
        async get() {
          return { filtersJson: JSON.stringify({ oil: [], air: [], fuel: [], cabin: [{ partNumber: "CU 1629", url: "https://example.test", source: "SCT", confidence: "exact" }], transmission: [] }), expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
        },
      };
    },
  };
  const found = await readFilterFitmentCacheResult("vin:H57A0029434");
  assert.equal(found.ok, true);
  assert.equal(found.ok && found.value?.filters.cabin[0]?.partNumber, "CU 1629");
});

// ───────────── кэш подбора ─────────────

test("версия логики подбора входит в ключ кэша: старый ответ по H57A не живёт неделю", () => {
  assert.ok(LOOKUP_LOGIC_VERSION >= 2);
  const key = lookupCacheKey("H57A0029434", { make: "MITSUBISHI", model: "PAJERO JR", year: "1996", engineDisplacementCc: "1090" });
  assert.match(key, /^lookup:H57A0029434:[0-9a-f]{16}$/);
  // Регистр и пустые подсказки ключ не меняют — как и прежде.
  assert.equal(key, lookupCacheKey("h57a0029434", { make: "mitsubishi", model: "pajero jr", year: "1996", engineDisplacementCc: "1090", trim: "" }));
});
