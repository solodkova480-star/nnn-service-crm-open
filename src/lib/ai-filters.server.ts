import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { getDb } from "@/lib/db";
import { parseJsonObject, aiVehicleConfigured } from "@/lib/ai-vehicle.server";
import { aiUnavailableMessage, requestOpenRouter, type OpenRouterFailure } from "@/lib/ai-openrouter.server";
import { sctSearchByNumber } from "@/lib/sct-filter.server";
import type { OilFilterRecommendation, ServiceFilterCategory, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";

/**
 * Последний резерв подбора фильтров: OEM-номера через ИИ с веб-поиском, с
 * обязательной сверкой по каталогу SCT.
 *
 * Зачем. Китайские сборки мировых марок (Kia Seltos 1.5 MPi для рынка КНР,
 * Hyundai ix35 China, VW Lavida…) в TecDoc-каталогах отсутствуют: по дереву
 * «марка → модель → мотор» они не находятся вовсе, а «похожий» мотор давал
 * чужие фильтры. При этом заводские номера этих деталей опубликованы — в
 * каталогах производителя, на дилерских сайтах, в руководствах. ИИ с поиском
 * их находит; вопрос только в доверии.
 *
 * Чему верим. Ни одному номеру от ИИ на слово. Каждый OEM-номер прогоняется
 * через поиск SCT по номеру: каталог должен знать его как OEM именно этой
 * марки (или её альянса — Hyundai/Kia, Toyota/Lexus) и назвать категорию
 * фильтра. Тогда в подбор уходит артикул SCT со ссылкой на источник номера, с
 * уровнем «сверить перед установкой»: SCT подтвердил, что номер настоящий и
 * что это за фильтр, но не то, что он стоит именно на этой машине. Номер,
 * которого SCT не знает, отбрасывается молча — так выдумка не доедет до полки.
 *
 * Ответ ИИ запоминается по машине (марка, модель, год, объём, мощность):
 * одна конфигурация спрашивается один раз. Запоминается только ответ — сбой
 * (кончился баланс, отозван ключ, таймаут, сеть) не запоминается никогда.
 */

export type AiFilterQuery = {
  vin?: string;
  make: string;
  model: string;
  year?: string;
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  engineCodes?: string[];
  /** Сборка: «Китай (Dongfeng Yueda Kia)» — рынок для поиска номеров. */
  assembly?: string;
  /** Китайское имя модели (傲跑), семейство мотора (Smartstream G1.5 MPi), брат в TecDoc — чтобы ИИ искал ту машину. */
  modelCn?: string;
  engineFamily?: string;
  globalSibling?: string;
};

type AiFilterAnswer = {
  found?: boolean;
  engineCode?: string;
  filters?: Partial<Record<"oil" | "air" | "cabin" | "transmission", Array<{ oem?: string; note?: string; sourceUrl?: string }>>>;
  sourceUrl?: string;
};

export type AiOemCandidate = { category: "oil" | "air" | "cabin" | "transmission"; oem: string; sourceUrl: string; note: string };

/**
 * Итог запроса к ИИ за номерами. «Не нашёл» и «не спросили» — разные вещи:
 * первое честный ответ, второе — повод сказать менеджеру и владельцу, что ИИ
 * выключен, а не что машина редкая.
 */
export type AiOemLookup = {
  candidates: AiOemCandidate[];
  /** found — номера есть; not_found — ИИ ответил, пригодных номеров нет; unavailable — ИИ не ответил; skipped — ИИ не настроен или мало данных о машине. */
  outcome: "found" | "not_found" | "unavailable" | "skipped";
  /** Для unavailable: причина и текст для экрана («ИИ недоступен: закончился баланс…»). */
  failure?: OpenRouterFailure;
  message?: string;
};

const CACHE_TTL_DAYS = 60;
/**
 * «Не нашёл» помним неделю, а не 60 дней. Раньше в память на 60 дней ложился
 * пустой список и при сбое (402 — кончился баланс), и после пополнения машины,
 * опрошенные во время сбоя, два месяца оставались без ИИ. Сбой теперь не
 * пишется вовсе, а короткий срок пустых записей заодно вычищает те старые
 * пустые, что успели лечь при сбое, — отличить их от честного «не нашёл»
 * нельзя. Номера в сети появляются — неделя без повторного вопроса достаточна.
 */
const MISS_TTL_DAYS = 7;
const OEM_PATTERN = /^[A-Z0-9][A-Z0-9 \-\/.]{3,24}$/;
const AGGREGATOR_DOMAINS = ["drive2", "drom.ru", "auto.ru", "forum", "club", "pikabu", "youtube", "aliexpress", "ozon", "wildberries", "avito", "olx", "kolesa", "dzen", "blog", "zhihu", "tieba", "baidu.com/s"];

/** Марки одного концерна делят OEM-номера: у Kia фильтр числится как HYUNDAI. */
const OEM_BRAND_GROUPS: string[][] = [
  ["KIA", "HYUNDAI", "GENESIS"], ["TOYOTA", "LEXUS", "DAIHATSU", "SCION"], ["NISSAN", "INFINITI", "DATSUN"], ["HONDA", "ACURA"],
  ["VW", "VOLKSWAGEN", "AUDI", "SKODA", "SEAT", "CUPRA", "PORSCHE"], ["CHEVROLET", "BUICK", "CADILLAC", "GMC", "OPEL", "VAUXHALL", "GM", "DAEWOO", "HOLDEN", "RAVON"],
  ["FORD", "LINCOLN"], ["MAZDA"], ["MITSUBISHI"], ["SUBARU"], ["SUZUKI"], ["RENAULT", "DACIA", "LADA", "NISSAN"], ["PEUGEOT", "CITROEN", "CITROËN", "DS", "OPEL"],
  ["MERCEDES-BENZ", "MERCEDES", "SMART"], ["BMW", "MINI"], ["CHERY", "EXEED", "OMODA", "JETOUR", "JAECOO"], ["GEELY", "LYNK & CO", "LYNK", "ZEEKR", "VOLVO"],
  ["HAVAL", "GREAT WALL", "GWM", "TANK", "WEY", "ORA"], ["CHANGAN", "DEEPAL", "UNI"], ["BYD", "DENZA"], ["JAC"], ["DONGFENG", "VOYAH"], ["FAW", "BESTUNE", "HONGQI"], ["MG", "ROEWE", "SAIC", "MAXUS"],
];

const normalizeBrand = (value: string) => value.trim().toUpperCase().replace(/[^A-Z&]/g, "");

export function oemBrandMatchesMake(matchedBrand: string, make: string): boolean {
  const brand = normalizeBrand(matchedBrand);
  const wanted = normalizeBrand(make);
  if (!brand || !wanted) return false;
  if (brand === wanted || brand.includes(wanted) || wanted.includes(brand)) return true;
  return OEM_BRAND_GROUPS.some((group) => {
    const names = group.map(normalizeBrand);
    return names.some((name) => name === wanted || wanted.includes(name)) && names.some((name) => name === brand || brand.includes(name));
  });
}

const globalForAiFilters = globalThis as unknown as { aiFilterSchemaReady?: Promise<void> };

async function ensureSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForAiFilters.aiFilterSchemaReady) return globalForAiFilters.aiFilterSchemaReady;
  const run = async () => {
    const id = db.dialect === "postgres" ? "BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
    const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
    await db.prepare(`CREATE TABLE IF NOT EXISTS ai_filter_facts (
      id ${id},
      cache_key TEXT NOT NULL UNIQUE,
      facts TEXT NOT NULL,
      created_at ${stamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`).run();
    if (db.dialect === "postgres") {
      await db.prepare("ALTER TABLE ai_filter_facts ENABLE ROW LEVEL SECURITY").run().catch(() => undefined);
      await db.prepare("ALTER TABLE ai_filter_facts FORCE ROW LEVEL SECURITY").run().catch(() => undefined);
    }
  };
  if (db.dialect === "postgres") {
    const pending = run().catch((error) => { if (globalForAiFilters.aiFilterSchemaReady === pending) globalForAiFilters.aiFilterSchemaReady = undefined; throw error; });
    globalForAiFilters.aiFilterSchemaReady = pending;
    return pending;
  }
  await run();
}

function cacheKey(query: AiFilterQuery): string {
  // v2 — в запрос добавлен фильтр коробки; старые ответы без него не годятся.
  return ["filters-v2", query.make, query.model, query.year ?? "", query.engineDisplacementCc ?? "", query.enginePowerKw ?? "", (query.engineCodes ?? []).join("+"), query.vin?.slice(0, 3) ?? ""]
    .map((part) => String(part).trim().toUpperCase()).join("|");
}

function buildPrompt(query: AiFilterQuery): string {
  const known = [
    `марка: ${query.make}`, `модель: ${query.model}`,
    query.year ? `год выпуска: ${query.year}` : "",
    query.engineDisplacementCc ? `рабочий объём двигателя: ${query.engineDisplacementCc} см³` : "",
    query.enginePowerKw ? `мощность: ${query.enginePowerKw} кВт` : "",
    query.engineCodes?.length ? `код двигателя: ${query.engineCodes.join(", ")}` : "",
    query.vin ? `VIN: ${query.vin}` : "",
    query.assembly ? `сборка/рынок: ${query.assembly}` : "",
    query.modelCn ? `китайское имя модели: ${query.modelCn}` : "",
    query.engineFamily ? `семейство мотора: ${query.engineFamily}` : "",
    query.globalSibling && query.globalSibling !== "—" ? `та же машина на других рынках: ${query.globalSibling} (у неё могут быть другие моторы — номера мотора брать только для нашего кода)` : "",
  ].filter(Boolean);
  return [
    "Найди ЗАВОДСКИЕ (OEM) номера фильтров для этого автомобиля из свидетельства о регистрации (Казахстан).",
    "",
    known.join("\n"),
    "",
    "Нужны: масляный фильтр (спин-он или картридж — укажи в note), воздушный фильтр двигателя, салонный фильтр,",
    "фильтр автоматической коробки/вариатора (если он сменный; в note назови тип коробки: 6AT, IVT/CVT, DCT — у робота DCT и",
    "многих АКПП сменного фильтра нет, тогда transmission — пустой список).",
    "Ищи активно: официальный каталог запчастей (Hyundai/Kia Mobis, parts.kia.com, hyundaipartsdeal, kia.parts и т.п.),",
    "сайты производителя и дилеров, руководство по эксплуатации, каталоги запчастей с указанием модификации (объём,",
    "мощность, код мотора), китайские источники по китайскому имени модели (autohome/pcauto 配件, 京东/天猫 карточки с",
    "полем 原厂号/OEM, kia.cn / 东风悦达起亚), индийские каталоги, если тот же мотор ставится там (Kia India, boodmo).",
    "Для каждого номера — ссылка на страницу, где он указан. Форумы и блоги ссылкой не считаются.",
    "Один и тот же мотор в разных моделях (например Smartstream G4FL в Seltos/KX3, Creta/ix25, K3, Sonet) имеет один",
    "масляный фильтр — такой перенос по коду мотора допустим, укажи это в note. Кузовные фильтры (воздушный, салонный)",
    "переносить между разными кузовами нельзя. Не нашёл ничего для этой модификации — пустой список.",
    "",
    "Ответь ТОЛЬКО объектом JSON без пояснений:",
    "{",
    '  "found": true|false,',
    '  "engineCode": "код двигателя, если источник его называет",',
    '  "filters": {',
    '    "oil": [{ "oem": "26350-2M000", "note": "картридж", "sourceUrl": "https://..." }],',
    '    "air": [{ "oem": "...", "note": "", "sourceUrl": "https://..." }],',
    '    "cabin": [{ "oem": "...", "note": "", "sourceUrl": "https://..." }],',
    '    "transmission": [{ "oem": "48148-2H000", "note": "вариатор IVT", "sourceUrl": "https://..." }]',
    "  }",
    "}",
  ].join("\n");
}

function isAggregator(url: string): boolean {
  const host = url.toLowerCase();
  return AGGREGATOR_DOMAINS.some((domain) => host.includes(domain));
}

/** Заявка ИИ: номера, прошедшие формальные проверки (формат, ссылка не на форум). */
export function candidatesFromAnswer(answer: AiFilterAnswer | null): AiOemCandidate[] {
  if (!answer?.filters) return [];
  const result: AiOemCandidate[] = [];
  for (const category of ["oil", "air", "cabin", "transmission"] as const) {
    for (const entry of answer.filters[category] ?? []) {
      const oem = String(entry?.oem ?? "").trim().toUpperCase().replace(/\s+/g, " ");
      const sourceUrl = String(entry?.sourceUrl ?? answer.sourceUrl ?? "").trim();
      if (!OEM_PATTERN.test(oem)) continue;
      if (!/^https?:\/\//.test(sourceUrl) || isAggregator(sourceUrl)) continue;
      if (result.some((item) => item.category === category && item.oem === oem)) continue;
      result.push({ category, oem, sourceUrl, note: String(entry?.note ?? "").trim().slice(0, 120) });
    }
  }
  return result.slice(0, 12);
}

/** Только номера — для подбора, которому причина промаха не нужна. */
export async function findOemFiltersByAi(query: AiFilterQuery, db: CrmDatabase = getDb()): Promise<AiOemCandidate[]> {
  return (await lookupOemFiltersByAi(query, db)).candidates;
}

/** Номера вместе с итогом: найдено, ИИ ответил «нет», ИИ недоступен (и почему). */
export async function lookupOemFiltersByAi(query: AiFilterQuery, db: CrmDatabase = getDb()): Promise<AiOemLookup> {
  if (!aiVehicleConfigured()) return { candidates: [], outcome: "skipped" };
  if (!query.make || !query.model) return { candidates: [], outcome: "skipped" };
  const key = cacheKey(query);
  try {
    await ensureSchema(db);
    const cached = await db.prepare("SELECT facts, created_at AS createdAt FROM ai_filter_facts WHERE cache_key = ?")
      .get<{ facts: string; createdAt: string | Date }>(key);
    if (cached) {
      const storedAt = cached.createdAt instanceof Date ? cached.createdAt : new Date(String(cached.createdAt).replace(" ", "T"));
      let stored: AiOemCandidate[] | null = null;
      try {
        const parsed = JSON.parse(cached.facts) as unknown;
        stored = Array.isArray(parsed) ? parsed as AiOemCandidate[] : null;
      } catch { /* испорчено — спросим заново */ }
      const age = Date.now() - storedAt.getTime();
      if (stored && Number.isFinite(age) && age < (stored.length ? CACHE_TTL_DAYS : MISS_TTL_DAYS) * 86_400_000) {
        return { candidates: stored, outcome: stored.length ? "found" : "not_found" };
      }
    }
  } catch (error) {
    console.error("[ии-фильтры] память недоступна", error);
  }
  const vehicleLabel = `${query.make} ${query.model} ${query.year ?? ""} ${query.engineCodes?.join("/") ?? ""}`;
  const reply = await requestOpenRouter(buildPrompt(query), { logTag: "ии-фильтры", timeoutMs: 40_000 })
    .catch(() => ({ ok: false as const, failure: "network" as const, status: null }));
  if (!reply.ok) {
    // Сбой — не ответ: в память не пишем, следующий подбор спросит снова.
    // Тревогу владельцу при 401/402/429 поднял requestOpenRouter.
    console.log(`[ии-фильтры] ${vehicleLabel}: ИИ не ответил (${reply.failure}${reply.status ? ` ${reply.status}` : ""}) — в память не пишем`);
    return { candidates: [], outcome: "unavailable", failure: reply.failure, message: aiUnavailableMessage(reply.failure) };
  }
  const raw = reply.content;
  const parsed = parseJsonObject<AiFilterAnswer>(raw);
  const candidates = candidatesFromAnswer(parsed);
  // Сырой ответ в журнал: без него не понять, промолчал ИИ, не разобрался JSON
  // или все номера отсеяла проверка формата и источника.
  console.log(`[ии-фильтры] ${vehicleLabel}: raw=${raw.length} симв., json=${parsed ? "ok" : "нет"}, found=${parsed?.found ?? "-"}, кандидатов=${candidates.length}${!candidates.length ? ` · ответ: ${raw.slice(0, 600).replace(/\s+/g, " ")}` : ""}`);
  // ИИ ответил — запоминаем и «пусто»: без пригодных номеров (JSON не
  // разобрался или всё отсеяла проверка) повтор через минуту ответит так же, а
  // стоит пятнадцать-сорок секунд и денег. Пустое живёт неделю (MISS_TTL_DAYS).
  try {
    await db.prepare("INSERT INTO ai_filter_facts (cache_key, facts) VALUES (?, ?)").run(key, JSON.stringify(candidates))
      .catch(() => db.prepare("UPDATE ai_filter_facts SET facts = ?, created_at = CURRENT_TIMESTAMP WHERE cache_key = ?").run(JSON.stringify(candidates), key));
  } catch (error) {
    console.error("[ии-фильтры] ответ не записан в память", error);
  }
  return { candidates, outcome: candidates.length ? "found" : "not_found" };
}

/**
 * Сверка заявок ИИ с каталогом SCT: номер должен быть известен каталогу как
 * OEM этой марки (или её альянса), категория — по каталогу, не по ИИ.
 */
export async function verifyOemCandidatesWithSct(candidates: AiOemCandidate[], make: string): Promise<{ filters: ServiceFilterRecommendations; verified: number; rejected: number; crossesByOem: Record<string, string[]> }> {
  const filters: ServiceFilterRecommendations = { oil: [], air: [], fuel: [], cabin: [], transmission: [] };
  const crossesByOem: Record<string, string[]> = {};
  let verified = 0;
  let rejected = 0;
  for (const candidate of candidates) {
    const matches = await sctSearchByNumber(candidate.oem).catch(() => []);
    const confirmed = matches.filter((match) => match.category && match.matchType === "oem_ref" && match.oem && oemBrandMatchesMake(match.matchedBrand, make));
    if (!confirmed.length) { rejected += 1; continue; }
    verified += 1;
    crossesByOem[candidate.oem.toUpperCase().replace(/[^A-Z0-9]/g, "")] = [...new Set(confirmed.map((match) => match.article))];
    let host = "";
    try { host = new URL(candidate.sourceUrl).hostname.replace(/^www\./, ""); } catch { host = ""; }
    for (const match of confirmed) {
      const category = match.category as ServiceFilterCategory;
      if (filters[category].some((item) => item.partNumber === match.article)) continue;
      const recommendation: OilFilterRecommendation = {
        partNumber: match.article,
        url: match.url,
        source: `SCT Germany Catalogue · OEM ${candidate.oem}${host ? ` (номер: ${host})` : ""}`,
        confidence: "catalog",
      };
      filters[category].push(recommendation);
    }
  }
  return { filters, verified, rejected, crossesByOem };
}
