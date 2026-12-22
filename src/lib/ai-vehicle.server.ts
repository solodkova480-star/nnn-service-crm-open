import "server-only";

import { engineCodeFitsDisplacement, displacementForEngineCode } from "@/lib/engine-displacement";
import { displacementEvidence } from "@/lib/ravenol-candidate-match";
import { scrubBrand } from "@/lib/brand-scrub";

/**
 * Определение машины по VIN и данным техпаспорта через ИИ с веб-поиском.
 *
 * Зачем. Каталоги фильтров и масел знают модель, но не умеют читать VIN: для
 * Kia Sportage 2005 с объёмом 1998 см³ они честно отвечают «подходят 13
 * модификаций из 53» и ждут, что менеджер выберет сам. А менеджер этого не
 * знает — он принимает машину, а не изучает её. Для Crown Majesta дело кончилось
 * тем, что подставился код от чужого мотора.
 *
 * При этом ChatGPT по тому же техпаспорту отвечает с первого раза: марка,
 * модель, год, объём и код двигателя. Значит данных в открытых источниках
 * достаточно — нужно просто спросить.
 *
 * Чему верим. Ответ ИИ не принимается на слово. Код двигателя сверяется с
 * рабочим объёмом из документа: серия жёстко определяет объём, и мотор на
 * 2,5 литра при 4292 см³ отбрасывается, кто бы его ни назвал. Марка и модель
 * принимаются только если не противоречат тому, что уже известно из
 * техпаспорта — документ первичен, ИИ лишь дополняет.
 *
 * Ответ кладётся в базу: один VIN спрашивается один раз. Второй приём той же
 * машины идёт из кэша мгновенно и не стоит ни копейки.
 */

import type { CrmDatabase } from "@/lib/database";
import { getDb } from "@/lib/db";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Общий вызов OpenRouter.
 *
 * Зачем вынесено. Раньше тут было два почти одинаковых куска (определение
 * машины и выбор модификации), и когда понадобился третий потребитель — разбор
 * текста документа, — его пришлось бы копировать в третий раз вместе с ключом,
 * заголовками, таймаутом и разбором ответа. Теперь это одна точка: разбор
 * техпаспорта (tech-passport-ai.server.ts) зовёт её со своей, более дешёвой и
 * быстрой моделью и своим таймаутом.
 *
 * В журнал не уходит ни промпт, ни ответ: в них лежат VIN и ФИО владельца.
 * Пишем только факт неудачи и её причину.
 */
export async function askOpenRouter(
  prompt: string,
  options: { model?: string; timeoutMs?: number; logTag?: string; maxTokens?: number } = {},
): Promise<string | null> {
  const key = process.env.OPENROUTER_API_KEY?.trim();
  if (!key) return null;
  const tag = options.logTag ?? "ии-машина";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://nnn-service-crm.vercel.app",
        "X-Title": "NNN Service CRM",
      },
      body: JSON.stringify({
        model: options.model ?? MODEL,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        // Длинный ответ (накладная на 60 строк) не должен обрываться на
        // дефолтном лимите провайдера — обрезанный JSON не разбирается вовсе.
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error(`[${tag}] источник ответил ${response.status}`);
      return null;
    }
    const payload = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    return payload.choices?.[0]?.message?.content ?? null;
  } catch (error) {
    console.error(`[${tag}] запрос не удался`, error instanceof Error ? error.message : error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Достаёт объект JSON из ответа модели: часть моделей оборачивает его в
 * ```json, часть добавляет пояснение до или после. Берём первый «{» и
 * последний «}» — всё, что вокруг, к делу не относится.
 */
export function parseJsonObject<T>(raw: string): T | null {
  const text = raw.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)) as T; } catch { return null; }
}

/**
 * Модель с веб-поиском: без него ответ идёт по памяти, а память проверить
 * нечем. Переопределяется переменной окружения.
 */
const MODEL = process.env.OPENROUTER_VEHICLE_MODEL || "perplexity/sonar-pro";

/** Сколько живёт запомненный ответ: машина не меняет мотор, но справочники уточняются. */
const CACHE_TTL_DAYS = 180;
/**
 * Сколько помнить, что источник машину не опознал. Раньше «не опознал» не
 * запоминался вовсе, и каждый повтор подбора той же машины снова платил за
 * пятнадцать секунд ожидания. Три дня — не навсегда: справочники в сети
 * пополняются.
 */
const MISS_TTL_DAYS = 3;
/**
 * Запись в память после срока вызывающего не делается: подбор уже ушёл
 * дальше и мог ответить, а запоздалая вставка на замороженном инстансе
 * повисала первой в очереди запросов к базе — и следующий экран получал
 * «база не ответила вовремя».
 */
const WRITE_GRACE_MS = 1_000;

export type AiVehicleFacts = {
  make?: string;
  model?: string;
  year?: number;
  engineCode?: string;
  engineName?: string;
  displacementCc?: number;
  powerKw?: number;
  aspiration?: "turbocharged" | "naturally_aspirated";
  fuelType?: "gasoline" | "diesel" | "hybrid" | "electric";
  bodyCode?: string;
  market?: string;
  confidence?: "high" | "medium" | "low";
  source?: string;
  sourceUrl?: string;
};

export type AiVehicleInput = {
  vin?: string;
  make?: string;
  model?: string;
  year?: string | number;
  engineDisplacementCc?: string | number;
  enginePowerKw?: string | number;
};

const globalForVehicleAi = globalThis as unknown as { aiVehicleSchemaReady?: Promise<void> };

/** Запомненные ответы: таблица заводится на лету, как остальные поздние. */
export async function ensureAiVehicleSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForVehicleAi.aiVehicleSchemaReady) return globalForVehicleAi.aiVehicleSchemaReady;
  const run = async (): Promise<void> => {
    if (db.dialect === "postgres") {
      // Таблица заводится миграцией 202609300071_ai_vehicle_facts.sql, а на
      // бою она давно есть. ALTER TABLE … ROW LEVEL SECURITY берёт
      // исключительную блокировку таблицы, и раньше он шёл на каждом холодном
      // инстансе прямо внутри подбора по VIN. Сперва дешёвый взгляд в
      // каталог: всё на месте — никаких DDL.
      //
      // Взгляд не удался (база медленная, соединение залипло) — уходим без
      // DDL: блокирующий ALTER TABLE в тот самый момент, когда база и так не
      // отвечает, держал бы очередь запросов (18.09 — «база не ответила
      // вовремя»). Ошибка сбрасывает запомненный промис ниже, и следующий
      // подбор посмотрит снова.
      const check = await db.prepare(`SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
          to_regclass('idx_ai_vehicle_facts_key') IS NOT NULL AS indexed
        FROM pg_class c WHERE c.oid = to_regclass('ai_vehicle_facts')`)
        .get<{ rls?: boolean; forced?: boolean; indexed?: boolean }>()
        .then((row) => ({ failed: false as const, row }), (error: unknown) => ({ failed: true as const, error }));
      if (check.failed) throw check.error;
      const ready = check.row;
      if (ready?.rls && ready.forced && ready.indexed) return;
    }
    const id = db.dialect === "postgres" ? "BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY" : "INTEGER PRIMARY KEY";
    const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
    await db.prepare(`CREATE TABLE IF NOT EXISTS ai_vehicle_facts (
      id ${id},
      cache_key TEXT NOT NULL,
      vin TEXT NOT NULL DEFAULT '',
      facts TEXT NOT NULL,
      created_at ${stamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`).run().catch(() => undefined);
    await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_vehicle_facts_key ON ai_vehicle_facts(cache_key)")
      .run().catch(() => undefined);
    if (db.dialect === "postgres") {
      // Единственная из создаваемых на лету таблиц, которой защиту не включили:
      // схема public в Supabase смотрит наружу через PostgREST, и таблица без
      // RLS читается и дописывается любым, у кого есть публичный ключ проекта.
      // Там лежат VIN клиентских машин, а подставленная строка кэша уходит в
      // подбор масла как готовый ответ, минуя проверку свежих ответов ИИ.
      //
      // Неудачу пишем в журнал, а не проглатываем: политик у таблицы нет,
      // поэтому включённая защита оставляет доступ только роли, которая
      // обходит RLS (в Supabase и в нашем контейнере — та, под которой ходит
      // приложение). Если роль сменят на обычную, кэш замолчит целиком, и без
      // этой строчки понять причину было бы не по чему.
      const guard = (error: unknown) => console.error("[ии-машина] защита таблицы кэша не включена", error);
      await db.prepare("ALTER TABLE ai_vehicle_facts ENABLE ROW LEVEL SECURITY").run().catch(guard);
      await db.prepare("ALTER TABLE ai_vehicle_facts FORCE ROW LEVEL SECURITY").run().catch(guard);
    }
  };
  if (db.dialect === "postgres") {
    const pending = run().catch((error) => {
      globalForVehicleAi.aiVehicleSchemaReady = undefined;
      throw error;
    });
    globalForVehicleAi.aiVehicleSchemaReady = pending;
    return pending;
  }
  await run();
}

export function aiVehicleConfigured(): boolean {
  return Boolean(process.env.OPENROUTER_API_KEY?.trim());
}

function cacheKey(input: AiVehicleInput): string {
  const vin = String(input.vin ?? "").trim().toUpperCase();
  if (vin.length >= 11) return `vin:${vin}`;
  return [
    "car",
    String(input.make ?? "").trim().toUpperCase(),
    String(input.model ?? "").trim().toUpperCase(),
    String(input.year ?? "").trim?.() ?? input.year,
    String(input.engineDisplacementCc ?? ""),
    String(input.enginePowerKw ?? ""),
  ].join("|");
}

function buildPrompt(input: AiVehicleInput): string {
  const known: string[] = [];
  if (input.vin) known.push(`VIN: ${input.vin}`);
  if (input.make) known.push(`марка по документу: ${input.make}`);
  if (input.model) known.push(`модель по документу: ${input.model}`);
  if (input.year) known.push(`год выпуска: ${input.year}`);
  if (input.engineDisplacementCc) known.push(`рабочий объём двигателя: ${input.engineDisplacementCc} см³`);
  if (input.enginePowerKw) known.push(`мощность: ${input.enginePowerKw} кВт`);

  return [
    "Определи автомобиль по данным из свидетельства о регистрации (Казахстан).",
    "",
    known.join("\n"),
    "",
    "Нужен код двигателя этой конкретной машины — заводское обозначение серии,",
    "например 3UZ-FE, G4GC, N20B20, 1KD-FTV. Он должен соответствовать указанному",
    "рабочему объёму: серия двигателя жёстко определяет объём.",
    "",
    "Если VIN известен — разбери его: первые три знака дают завод и страну,",
    "позиции 4-8 обычно кодируют кузов и двигатель, десятая позиция — модельный год.",
    "Проверь, что расшифровка не противоречит объёму и мощности из документа.",
    "",
    "Ответь ТОЛЬКО объектом JSON, без пояснений и разметки:",
    "{",
    '  "make": "марка латиницей",',
    '  "model": "модель латиницей",',
    '  "year": число,',
    '  "engineCode": "код двигателя",',
    '  "engineName": "человеческое описание, например 4.3 V8 бензин",',
    '  "displacementCc": число,',
    '  "powerKw": число,',
    '  "aspiration": "turbocharged" или "naturally_aspirated",',
    '  "fuelType": "gasoline" | "diesel" | "hybrid" | "electric",',
    '  "bodyCode": "код кузова, если известен",',
    '  "market": "рынок: JDM, Europe, USA, CIS",',
    '  "confidence": "high" | "medium" | "low",',
    '  "source": "название источника",',
    '  "sourceUrl": "ссылка"',
    "}",
    "",
    "Если для этой машины несколько двигателей подходят под объём и ты не можешь",
    'выбрать один — поставь confidence "low" и не выдумывай код: пустая строка лучше',
    "неверного кода, по нему механик зальёт не тот объём масла.",
  ].join("\n");
}

function parseAnswer(raw: string): AiVehicleFacts | null {
  return parseJsonObject<AiVehicleFacts>(raw);
}

/**
 * Отсев выдумок. Документ первичен: всё, что противоречит ему, отбрасывается,
 * а остальное принимается как дополнение.
 */
export function trustworthyFacts(facts: AiVehicleFacts | null, input: AiVehicleInput): AiVehicleFacts | null {
  if (!facts) return null;
  const documentCc = Number(String(input.engineDisplacementCc ?? "").replace(",", "."));
  const clean: AiVehicleFacts = { ...facts };

  // Код двигателя, противоречащий объёму из документа, — главная ошибка,
  // ради которой всё и затевалось.
  if (clean.engineCode && Number.isFinite(documentCc) && documentCc > 300
    && !engineCodeFitsDisplacement(clean.engineCode, documentCc)) {
    clean.engineCode = undefined;
    clean.confidence = "low";
  }
  // Ответ, где объём расходится с документом больше чем на пятую часть, —
  // это другая машина, а не уточнение нашей.
  if (Number.isFinite(documentCc) && documentCc > 300 && Number.isFinite(Number(clean.displacementCc))
    && Math.abs(Number(clean.displacementCc) - documentCc) > documentCc * 0.2) {
    return null;
  }
  // Марку из документа менять нельзя: в свидетельстве она написана буквами,
  // а не угадана.
  if (input.make && clean.make && clean.make.toUpperCase().replace(/[^A-Z]/g, "")
    !== String(input.make).toUpperCase().replace(/[^A-Z]/g, "")) {
    clean.make = String(input.make);
  }
  if (!clean.engineCode && !clean.engineName && !clean.bodyCode) return null;
  return clean;
}

/**
 * Что за машина. Сначала смотрим в память, потом спрашиваем.
 *
 * Ошибка источника не должна ронять приёмку: если ИИ недоступен, молчит или
 * отвечает чепухой, подбор продолжается на прежних источниках.
 */
export async function identifyVehicleByAi(
  input: AiVehicleInput,
  db: CrmDatabase = getDb(),
  // Срок вызывающего: ИИ ждём не дольше него, а после него в базу не пишем.
  options: { deadlineAt?: number } = {},
): Promise<AiVehicleFacts | null> {
  if (!aiVehicleConfigured()) return null;
  const key = cacheKey(input);
  if (key === "car||||" || key === "vin:") return null;

  try {
    await ensureAiVehicleSchema(db);
    const cached = await db.prepare("SELECT facts, created_at AS createdAt FROM ai_vehicle_facts WHERE cache_key = ?")
      .get<{ facts: string; createdAt: string | Date }>(key);
    if (cached) {
      // На Postgres created_at — TIMESTAMPTZ, и драйвер отдаёт Date. Разбор
      // «как строки» давал Invalid Date, возраст выходил NaN, проверка свежести
      // не проходила никогда — каждый подбор по VIN заново шёл в OpenRouter,
      // хотя ответ лежал в таблице.
      const storedAt = cached.createdAt instanceof Date
        ? cached.createdAt
        : new Date(String(cached.createdAt).replace(" ", "T"));
      const age = Date.now() - storedAt.getTime();
      let stored: (AiVehicleFacts & { notFound?: boolean }) | null = null;
      try { stored = JSON.parse(cached.facts) as AiVehicleFacts & { notFound?: boolean }; } catch { /* запись испорчена — спросим заново */ }
      // «Не опознал» помним коротко, найденное — долго.
      if (stored && Number.isFinite(age) && age < (stored.notFound ? MISS_TTL_DAYS : CACHE_TTL_DAYS) * 86_400_000) {
        return stored.notFound ? null : stored;
      }
    }
  } catch (error) {
    console.error("[ии-машина] память недоступна", error);
  }

  const left = options.deadlineAt === undefined ? REQUEST_TIMEOUT_MS : options.deadlineAt - Date.now();
  if (left < 1_500) return null;
  const content = await askOpenRouter(buildPrompt(input), { timeoutMs: Math.min(REQUEST_TIMEOUT_MS, left) });
  // Сбой сети или таймаут — не ответ: такое не запоминаем, спросим в следующий раз.
  if (content === null) return null;
  const answer = trustworthyFacts(parseAnswer(content), input);
  if (options.deadlineAt !== undefined && Date.now() > options.deadlineAt + WRITE_GRACE_MS) return answer;
  // Источник ответил, но машину не опознал или ответ не прошёл сверку с
  // документом — запоминаем и это, коротко: повтор подбора не должен снова
  // ждать те же пятнадцать секунд.
  const record = JSON.stringify(answer ?? { notFound: true });

  try {
    await db.prepare(`INSERT INTO ai_vehicle_facts (cache_key, vin, facts) VALUES (?, ?, ?)`)
      .run(key, String(input.vin ?? "").toUpperCase(), record)
      .catch(async () => {
        await db.prepare("UPDATE ai_vehicle_facts SET facts = ?, created_at = CURRENT_TIMESTAMP WHERE cache_key = ?")
          .run(record, key);
      });
  } catch (error) {
    // Раньше сбой записи проглатывался молча. Подбор от этого не ломается —
    // ответ уже есть, — но кэш перестаёт наполняться, и каждая машина снова
    // идёт в OpenRouter по двадцать секунд. Со стороны это просто «медленно»,
    // и без записи в журнал причину не найти.
    console.error("[ии-машина] ответ не записан в память", error);
  }

  return answer;
}

/** Подпись для экрана: откуда взялся код двигателя. */
export function aiFactsSummary(facts: AiVehicleFacts): string {
  const parts: string[] = [];
  if (facts.engineCode) {
    const cc = displacementForEngineCode(facts.engineCode);
    parts.push(`Двигатель ${facts.engineCode}${cc ? ` (${cc} см³)` : ""}`);
  }
  if (facts.engineName) parts.push(facts.engineName);
  if (facts.bodyCode) parts.push(`кузов ${facts.bodyCode}`);
  if (facts.market) parts.push(`рынок ${facts.market}`);
  return parts.join(" · ");
}

/**
 * Выбор одной модификации из списка каталога.
 *
 * Каталог сузил список по году и объёму, но осталось несколько строк — и
 * менеджер видит «выберите двигатель / поколение» вместо ответа. Для Kia
 * Sportage 2005 сборки «Автотор» это 2.0 CVVT второго поколения против
 * 2.0 16V первого — по названию не отличить, а мотор у них разный.
 *
 * Источник с веб-поиском знает эту машину по VIN и может указать на строку.
 * Ответ проверяется: выбранная строка обязана быть из списка, уверенность —
 * не ниже средней. Иначе список остаётся менеджеру — лучше ручной выбор,
 * чем уверенная ошибка.
 */
export type ModificationCandidate = { id: string; label: string };

export async function pickModificationByAi(
  input: AiVehicleInput & { facts?: AiVehicleFacts | null; engineCodes?: string[] },
  candidates: ModificationCandidate[],
  db: CrmDatabase = getDb(),
): Promise<{ typeId: string; reason: string } | null> {
  if (!aiVehicleConfigured() || candidates.length < 2 || candidates.length > 40) return null;
  const vin = String(input.vin ?? "").trim().toUpperCase();
  // Версия в ключе: первый вариант выбора запоминал за VIN и ошибочные ответы
  // (Sportage при 94 кВт получил 8-клапанную строку). Сменив префикс, старая
  // память просто не читается — чистить таблицу не нужно.
  const key = vin.length >= 11
    ? `pick2:${vin}`
    : `pick2:${cacheKey(input)}`;

  // Память: тот же VIN — тот же ответ, без повторного запроса.
  try {
    await ensureAiVehicleSchema(db);
    const cached = await db.prepare("SELECT facts FROM ai_vehicle_facts WHERE cache_key = ?").get<{ facts: string }>(key);
    if (cached) {
      const saved = JSON.parse(cached.facts) as { typeId?: string; reason?: string };
      if (saved.typeId && candidates.some((candidate) => candidate.id === saved.typeId)) {
        // Память могла записать объяснение с именем каталога — на экран его не несём.
        return { typeId: saved.typeId, reason: scrubBrand(saved.reason ?? "по памяти") };
      }
    }
  } catch { /* памяти нет — спросим */ }

  const facts = input.facts ?? null;
  const powerKw = Number(input.enginePowerKw);
  const hasPower = Number.isFinite(powerKw) && powerKw >= 20 && powerKw <= 1200;
  const catalogCodes = (input.engineCodes ?? []).map((code) => code.trim()).filter(Boolean);
  const known: string[] = [];
  if (vin) known.push(`VIN: ${vin}`);
  if (input.make) known.push(`марка: ${input.make}`);
  if (input.model) known.push(`модель: ${input.model}`);
  if (input.year) known.push(`год выпуска: ${input.year}`);
  if (input.engineDisplacementCc) known.push(`объём по документу: ${input.engineDisplacementCc} см³`);
  if (hasPower) known.push(`мощность по документу: ${powerKw} кВт (≈${Math.round(powerKw / 0.7355)} л.с.)`);
  if (facts?.engineCode) known.push(`код двигателя (по VIN): ${facts.engineCode}`);
  else if (catalogCodes.length) known.push(`код двигателя (по каталогу фильтров): ${catalogCodes.join(", ")}`);
  if (facts?.engineName) known.push(`двигатель: ${facts.engineName}`);
  if (facts?.bodyCode) known.push(`кузов: ${facts.bodyCode}`);
  if (facts?.market) known.push(`рынок: ${facts.market}`);

  const prompt = [
    "Ниже — строки каталога модификаций этой модели. Нужно выбрать ту,",
    "которая описывает именно этот автомобиль.",
    "",
    known.join("\n"),
    "",
    "Правила выбора:",
    "1. Мощность из документа — решающий признак между версиями одного объёма",
    "   (8V и 16V, SOHC и DOHC, с CVVT и без, атмосферный и турбо). Сначала",
    "   вспомни, сколько кВт даёт каждая строка, потом выбирай ту, что сходится",
    "   с документом. Пример: Kia Sportage 2.0 8V (FE SOHC) — 70 кВт,",
    "   Sportage 2.0 16V (FE DOHC) — 94 кВт: при 94 кВт верна строка 16V.",
    "2. Машины сборки России и СНГ (VIN на X, Y, Z) выпускались в старом",
    "   поколении на несколько лет дольше, чем в Европе, поэтому год может",
    "   выходить за интервал строки каталога. Двигатель важнее года.",
    "3. Топливо, наддув и привод (2WD/4WD) обязаны совпадать с документом.",
    "4. В reason объясняй только признаками машины (мощность, мотор, годы,",
    "   кузов). Не называй каталоги, сайты, производителей масел и марки масел.",
    "",
    "Строки:",
    ...candidates.map((candidate) => `${candidate.id} | ${candidate.label}`),
    "",
    "Ответь ТОЛЬКО объектом JSON без пояснений:",
    '{ "typeId": "id строки или null", "powerKw": число — мощность выбранной строки по твоим данным, "reason": "почему именно она, одной фразой по-русски", "confidence": "high" | "medium" | "low" }',
    "Если уверенно выбрать нельзя — typeId null. По неверной строке механик",
    "зальёт не то масло и не тот объём.",
  ].join("\n");

  const answer = await askAiRaw(prompt);
  const parsed = answer ? parseGeneric<{ typeId?: string | null; powerKw?: number | string | null; reason?: string; confidence?: string }>(answer) : null;
  if (!parsed?.typeId || parsed.confidence === "low") return null;
  const chosen = candidates.find((candidate) => candidate.id === parsed.typeId);
  if (!chosen) return null;
  // Объём из документа — не предмет для догадок: строка «Monza 1.0» при 1485 см³
  // отклоняется, какое бы объяснение источник ни придумал.
  if (displacementEvidence(chosen.label, input.engineDisplacementCc) === "mismatch") {
    console.warn(`[ии-машина] выбор отклонён: строка «${chosen.label}» не сходится с объёмом ${input.engineDisplacementCc} см³ по документу`);
    return null;
  }
  // Самопроверка: источник сам называет мощность выбранной строки. Если она
  // расходится с документом, значит выбрана соседняя версия того же объёма —
  // ровно та ошибка, что была у Sportage. Такой ответ не запоминается.
  const claimedKw = Number(parsed.powerKw);
  if (hasPower && Number.isFinite(claimedKw) && claimedKw > 0 && Math.abs(claimedKw - powerKw) > Math.max(8, powerKw * 0.15)) {
    console.warn(`[ии-машина] выбор отклонён: строка «${chosen.label}» даёт ${claimedKw} кВт, документ — ${powerKw} кВт`);
    return null;
  }

  // Объяснение показывается менеджеру: имя внешнего каталога из него вычищается
  // и до записи в память, и до ответа — даже если модель нарушила правило 4.
  const result = { typeId: chosen.id, reason: scrubBrand(String(parsed.reason ?? "")).slice(0, 200) };
  try {
    await db.prepare("INSERT INTO ai_vehicle_facts (cache_key, vin, facts) VALUES (?, ?, ?)")
      .run(key, vin, JSON.stringify(result))
      .catch(async () => {
        await db.prepare("UPDATE ai_vehicle_facts SET facts = ?, created_at = CURRENT_TIMESTAMP WHERE cache_key = ?")
          .run(JSON.stringify(result), key);
      });
  } catch (error) {
    // Тоже в журнал: молчаливый отказ записи означает, что выбор модификации
    // будет каждый раз запрашиваться заново.
    console.error("[ии-машина] выбор модификации не записан в память", error);
  }
  return result;
}

async function askAiRaw(prompt: string): Promise<string | null> {
  return askOpenRouter(prompt);
}

function parseGeneric<T>(raw: string): T | null {
  return parseJsonObject<T>(raw);
}
