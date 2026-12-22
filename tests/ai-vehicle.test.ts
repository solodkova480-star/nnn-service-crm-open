import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

/**
 * Определение машины по VIN через внешний источник.
 *
 * Каталоги знают модель, но не читают VIN: для Kia Sportage 2005 с объёмом
 * 1998 см³ они отвечают «подходят 13 модификаций из 53» и ждут выбора от
 * менеджера. Менеджер принимает машину, а не изучает её, — поэтому код
 * двигателя спрашивается у источника с веб-поиском.
 *
 * Но верить ему на слово нельзя: неверный код означает неверный объём заливки.
 * Здесь проверяется именно отсев — что ответ, противоречащий документу, до
 * подбора не доходит.
 */

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve("tests/fixtures/db-stub.ts")).href;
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

const { trustworthyFacts, aiFactsSummary, pickModificationByAi } = await import("../src/lib/ai-vehicle.server.ts");
type CrmDatabase = import("../src/lib/database.ts").CrmDatabase;

/** База из одной таблицы памяти: ключ → JSON. Ровно то, что нужно выбору модификации. */
function memoryDb(store = new Map<string, string>()) {
  return {
    dialect: "sqlite",
    prepare(sql: string) {
      return {
        async get(key?: string) {
          return sql.startsWith("SELECT") && key && store.has(key) ? { facts: store.get(key) } : undefined;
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

const realFetch = globalThis.fetch;
const prompts: string[] = [];
/** Источник отвечает заранее известным объектом; сам вопрос сохраняется для проверки. */
function sourceAnswers(body: unknown) {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ content?: string }> };
    prompts.push(request.messages?.[0]?.content ?? "");
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(body) } }] }), { status: 200 });
  }) as typeof fetch;
}
test.after(() => { globalThis.fetch = realFetch; });

// Строки каталога с бою: Sportage первого поколения, оба мотора по 2,0 л.
const eightValve = { id: "c9a89d9fe1c6662e", label: "Cars - Kia (EU) - Sportage, AL / KM (1994-2010) - Sportage 2.0 4WD (1998-2003)" };
const sixteenValve = { id: "017cf5e267f3cbc2", label: "Cars - Kia (EU) - Sportage, AL / KM (1994-2010) - Sportage 2.0 16V 4WD (1998-2003)" };
const sportageDoc = { vin: "X4XJA56355C007197", make: "KIA", model: "SPORTAGE", year: 2005, engineDisplacementCc: "1998", enginePowerKw: "94" };

test("выбор модификации: 8-клапанная строка при 94 кВт по документу отклоняется", async () => {
  // Ровно ошибка с боя: источник выбрал «2.0 4WD» (8V, 70 кВт) при 94 кВт в техпаспорте.
  process.env.OPENROUTER_API_KEY = "test-key";
  const store = new Map<string, string>();
  sourceAnswers({ typeId: eightValve.id, powerKw: 70, reason: "мазовский FE", confidence: "high" });
  const pick = await pickModificationByAi(sportageDoc, [eightValve, sixteenValve], memoryDb(store));
  assert.equal(pick, null, "строка на 70 кВт не может быть машиной на 94 кВт");
  assert.equal(store.size, 0, "отклонённый ответ не запоминается за VIN");
  assert.match(prompts.at(-1) ?? "", /мощность по документу: 94 кВт/, "источник обязан видеть мощность — по ней и выбирает");
  assert.match(prompts.at(-1) ?? "", /X4XJA56355C007197/, "и VIN — без него не отличить сборку СНГ");
});

test("выбор модификации: 16V при 94 кВт принимается и запоминается за VIN", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  const store = new Map<string, string>();
  sourceAnswers({ typeId: sixteenValve.id, powerKw: 94, reason: "DOHC 16V — 94 кВт", confidence: "high" });
  const pick = await pickModificationByAi(sportageDoc, [eightValve, sixteenValve], memoryDb(store));
  assert.equal(pick?.typeId, sixteenValve.id);
  assert.equal(store.size, 1, "выбор запомнен");

  // Второй раз тот же VIN — из памяти, источник не спрашивается.
  globalThis.fetch = (async () => { throw new Error("сеть не должна дёргаться"); }) as typeof fetch;
  const again = await pickModificationByAi(sportageDoc, [eightValve, sixteenValve], memoryDb(store));
  assert.equal(again?.typeId, sixteenValve.id);
});

test("выбор модификации: ответ не из списка и неуверенный ответ отбрасываются", async () => {
  process.env.OPENROUTER_API_KEY = "test-key";
  sourceAnswers({ typeId: "deadbeefdeadbeef", powerKw: 94, confidence: "high" });
  assert.equal(await pickModificationByAi(sportageDoc, [eightValve, sixteenValve], memoryDb()), null);
  sourceAnswers({ typeId: sixteenValve.id, powerKw: 94, confidence: "low" });
  assert.equal(await pickModificationByAi(sportageDoc, [eightValve, sixteenValve], memoryDb()), null);
});

test("выбор модификации: без мощности в документе самопроверка не мешает", async () => {
  // Документ без мощности — сравнивать не с чем, выбор источника принимается.
  process.env.OPENROUTER_API_KEY = "test-key";
  sourceAnswers({ typeId: sixteenValve.id, powerKw: 94, confidence: "medium" });
  const pick = await pickModificationByAi({ ...sportageDoc, enginePowerKw: undefined }, [eightValve, sixteenValve], memoryDb());
  assert.equal(pick?.typeId, sixteenValve.id);
});

test("выбор модификации: без ключа источник не спрашивается", async () => {
  process.env.OPENROUTER_API_KEY = "";
  globalThis.fetch = (async () => { throw new Error("сеть не должна дёргаться"); }) as typeof fetch;
  assert.equal(await pickModificationByAi(sportageDoc, [eightValve, sixteenValve], memoryDb()), null);
});

const crownMajesta = { vin: "JZS171-0012345", make: "TOYOTA", model: "CROWN MAJESTA", year: 2004, engineDisplacementCc: "4292" };

test("код двигателя, противоречащий объёму из документа, отбрасывается", () => {
  // Ровно та ошибка, что была на бою: рядная «шестёрка» 2,5 л на машине с 4,3.
  const facts = trustworthyFacts({ engineCode: "1JZ-GE", engineName: "2.5 R6", confidence: "high" }, crownMajesta);
  assert.equal(facts?.engineCode, undefined, "чужой код не должен доехать до подбора");
  assert.equal(facts?.confidence, "low", "а доверие к остальному ответу падает");
});

test("верный код проходит и попадает в подпись", () => {
  const facts = trustworthyFacts({ engineCode: "3UZ-FE", engineName: "4.3 V8 бензин", confidence: "high" }, crownMajesta);
  assert.equal(facts?.engineCode, "3UZ-FE");
  assert.match(aiFactsSummary(facts!), /3UZ-FE.*4292 см³/, "механик должен видеть, откуда цифра");
});

test("ответ про другую машину отбрасывается целиком", () => {
  // Объём разошёлся вдвое — значит источник описал не нашу машину.
  assert.equal(trustworthyFacts({ engineCode: "2AZ-FE", displacementCc: 2362, confidence: "high" }, crownMajesta), null);
  // А округление каталога расхождением не считается.
  const near = trustworthyFacts({ engineCode: "3UZ-FE", displacementCc: 4300, confidence: "high" }, crownMajesta);
  assert.equal(near?.engineCode, "3UZ-FE");
});

test("марка из свидетельства не переписывается догадкой источника", () => {
  const facts = trustworthyFacts({ make: "LEXUS", engineCode: "3UZ-FE", confidence: "high" }, crownMajesta);
  assert.equal(facts?.make, "TOYOTA", "в документе написано буквами, это сильнее догадки");
});

test("пустой ответ не выдаётся за находку", () => {
  assert.equal(trustworthyFacts(null, crownMajesta), null);
  assert.equal(trustworthyFacts({ confidence: "low" }, crownMajesta), null, "ответ без единого факта бесполезен");
});

test("когда объём в документе не указан, проверять нечем — код принимается", () => {
  const facts = trustworthyFacts({ engineCode: "1JZ-GE", confidence: "medium" }, { make: "TOYOTA", model: "CHASER" });
  assert.equal(facts?.engineCode, "1JZ-GE");
});

test("Kia Sportage 2005: код проходит проверку объёмом", () => {
  // Случай со скриншота: 1998 см³, каталог предлагал 13 модификаций из 53.
  const sportage = { vin: "X4XJA56355C007197", make: "KIA", model: "SPORTAGE", year: 2005, engineDisplacementCc: "1998" };
  const facts = trustworthyFacts({ engineCode: "G4GC", engineName: "2.0 бензин", confidence: "high" }, sportage);
  assert.equal(facts?.engineCode, "G4GC", "двухлитровый бензиновый Hyundai/Kia — объём сходится");
});
