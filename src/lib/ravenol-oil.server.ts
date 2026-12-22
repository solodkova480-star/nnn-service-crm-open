import "server-only";

import { publicOilSpecifications, type OilLookupQuery, type OilSpecification } from "@/lib/oil-provider-chain";
import { canAutoSelectRavenol, scoreRavenolCandidate, type RavenolMatchQuery } from "@/lib/ravenol-candidate-match";
import { simplifyVehicleModelName } from "./model-name.ts";

import { createHash } from "node:crypto";
import { cacheGet, cacheSet, cached as sharedCached } from "@/lib/cache.server";
import { CATALOG_SOURCE, publicRavenolCard, type RavenolVehicleCard } from "./ravenol-card.ts";
import {
  buildRavenolCard,
  ravenolSaeGrade,
  ravenolStandardsProducts,
  type RavenolRawProduct,
  type RavenolRecommendationPayload,
} from "./ravenol-card.server.ts";
const API_BASE = "https://oilguide.ravenol.de/oilguideapi/en";
const REQUEST_TIMEOUT_MS = 8_000;
const SEARCH_TTL_MS = 24 * 60 * 60_000;
const PRODUCT_TTL_MS = 7 * 24 * 60 * 60_000;
// Сырой ответ рекомендации (с картинкой — около 80 КБ) живёт недолго и в
// малом числе: он нужен, чтобы подбор масла и карточка машины, которые
// запрашиваются одновременно, не качали его у RAVENOL дважды.
const RAW_RECOMMENDATION_TTL_MS = 10 * 60_000;
const RAW_RECOMMENDATION_LIMIT = 20;
// Карточка машины меняется у RAVENOL редко; неполная (страницы продуктов не
// ответили) живёт несколько часов, чтобы спецификации догрузились.
const CARD_TTL_SECONDS = 14 * 24 * 3600;
const CARD_PARTIAL_TTL_SECONDS = 6 * 3600;
const CARD_STANDARDS_PER_UNIT = 4;
const CARD_STANDARDS_BUDGET_MS = 3_000;

export type RavenolCandidate = {
  id: string;
  label: string;
  make: string;
  model: string;
  type: string;
  yearFrom: number | null;
  yearTo: number | null;
  score: number;
};

type RavenolProduct = RavenolRawProduct;

type Timed<T> = { value: T; expiresAt: number };
const searchCache = new Map<string, Timed<RavenolCandidate[]>>();
const optionsCache = new Map<string, Timed<Array<{ value: string; label: string }>>>();
type ReferenceProduct = NonNullable<OilSpecification["referenceProducts"]>[number];
const productCache = new Map<string, Timed<ReferenceProduct | null>>();
// Одна страница продукта качается один раз, даже если подбор масла и
// карточка машины попросили её одновременно.
const productInflight = new Map<string, Promise<ReferenceProduct | null>>();
// Коды продуктов, чья страница не ответила по сети (а не «нет такой
// страницы»): карточка с их пустыми спецификациями кэшируется ненадолго.
const productFailures = new Map<string, number>();
const recommendationCache = new Map<string, Timed<OilSpecification[]>>();
const rawRecommendationCache = new Map<string, Timed<RavenolRecommendationPayload>>();
const rawRecommendationInflight = new Map<string, Promise<RavenolRecommendationPayload>>();
// Второй ярус — общий кэш (Redis на своём сервере, иначе память процесса):
// переживает перезапуск и общий для всех копий приложения. Веер запросов к
// RAVENOL (марки → модели → модификации) занимает пять-восемь секунд, а
// список модификаций модели не меняется месяцами.
const SHARED_TTL_SECONDS = 7 * 24 * 3600;

function cached<T>(cache: Map<string, Timed<T>>, key: string) {
  const hit = cache.get(key);
  if (!hit || hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function remember<T>(cache: Map<string, Timed<T>>, key: string, value: T, ttl: number, limit = 500) {
  if (cache.size >= limit) cache.delete(cache.keys().next().value as string);
  cache.set(key, { value, expiresAt: Date.now() + ttl });
  return value;
}

async function ravenolJson(path: string): Promise<unknown> {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { Accept: "application/json", "User-Agent": "NNN-SERVICE/0.1 (+oil selection; Kazakhstan)" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Каталог масел: HTTP ${response.status}`);
  return response.json();
}

async function ravenolOptions(path: string) {
  const hit = cached(optionsCache, path);
  if (hit) return hit;
  const payload = await ravenolJson(path) as { error?: boolean; response?: Array<{ value?: string; label?: string }> };
  const options = (payload.error ? [] : payload.response ?? []).flatMap((item) => item.value && item.label ? [{ value: item.value, label: item.label }] : []);
  return remember(optionsCache, path, options, SEARCH_TTL_MS);
}

async function mapLimit<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>) {
  const result = new Array<R>(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      result[index] = await mapper(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return result;
}

function words(value: string) {
  return value.toUpperCase().replace(/[^A-ZА-ЯЁ0-9]+/g, " ").trim().split(/\s+/).filter((item) => item.length > 1);
}

function parseCandidate(id: string, result: string): RavenolCandidate {
  const parts = result.split(" - ").map((item) => item.trim());
  // «(2017-2021)» — закрытый интервал; «(2017-)» / «(2017- )» — модель ещё в
  // производстве, верхней границей считается текущий год: иначе свежие машины
  // навсегда остаются «без подтверждённых лет» и авто-выбор для них невозможен.
  const years = result.match(/\((\d{4})\s*-\s*(\d{4})?\s*\)\s*$/);
  return {
    id,
    label: result,
    make: parts[1] ?? "",
    model: parts[2] ?? "",
    type: parts.slice(3).join(" - "),
    yearFrom: years ? Number(years[1]) : null,
    yearTo: years ? (years[2] ? Number(years[2]) : new Date().getFullYear()) : null,
    score: 0,
  };
}

export type RavenolSearchQuery = RavenolMatchQuery & { vin?: string };

export async function searchRavenolCandidates(query: RavenolSearchQuery): Promise<RavenolCandidate[]> {
  const search = [query.make, query.model].filter(Boolean).join(" ").trim();
  if (search.length < 3) return [];
  const key = JSON.stringify({ search: search.toUpperCase(), year: query.year ?? "", bodyCodes: query.bodyCodes ?? [], engineCodes: query.engineCodes ?? [], engineDisplacementCc: query.engineDisplacementCc ?? "", enginePowerKw: query.enginePowerKw ?? "", trim: query.trim ?? "", series: query.series ?? "", driveType: query.driveType ?? "", vin: query.vin ?? "", fuelType: query.fuelType ?? "", market: query.market ?? "" });
  let items = cached(searchCache, key);
  const sharedKey = `ravenol:search:${createHash("sha1").update(key).digest("hex").slice(0, 24)}`;
  if (!items) {
    const shared = await cacheGet<RavenolCandidate[]>(sharedKey);
    if (shared?.length) items = remember(searchCache, key, shared, SEARCH_TTL_MS);
  }
  if (!items) {
    const payload = await ravenolJson(`/getTypeListFromInstantSearch/${encodeURIComponent(search)}`) as {
      error?: boolean;
      response?: { items?: Array<{ attributes?: { id?: string; result?: string } }> };
    };
    const instant = (payload.error ? [] : payload.response?.items ?? []).flatMap((item) => {
      const id = item.attributes?.id;
      const result = item.attributes?.result;
      return id && result ? [parseCandidate(id, result)] : [];
    });
    const makeWords = words(query.make ?? "");
    const modelWords = words(query.model ?? "");
    const requestedYear = Number(query.year);
    const allMakers = await ravenolOptions("/getMakers/1");
    const makers = allMakers.filter((maker) => makeWords.every((word) => maker.label.toUpperCase().includes(word))).slice(0, 10);
    const hierarchy = (await mapLimit(makers, 3, async (maker) => {
      const allModels = await ravenolOptions(`/getModels/${maker.value}`);
      const models = allModels.filter((model) => {
        if (!modelWords.every((word) => model.label.toUpperCase().includes(word))) return false;
        const years = model.label.match(/\((\d{4})-(?:\s*|\s*(\d{4}))\)/);
        return !requestedYear || !years || requestedYear >= Number(years[1]) && (!years[2] || requestedYear <= Number(years[2]));
      }).slice(0, 12);
      return (await mapLimit(models, 3, async (model) => {
        const types = await ravenolOptions(`/getTypes/${model.value}`);
        return types.map((type) => parseCandidate(type.value, `Cars - ${maker.label} - ${model.label} - ${type.label}`));
      })).flat();
    })).flat();
    items = [...instant, ...hierarchy].filter((item, index, all) => all.findIndex((other) => other.id === item.id) === index);
    remember(searchCache, key, items, SEARCH_TTL_MS);
    if (items.length) void cacheSet(sharedKey, items, SHARED_TTL_SECONDS).catch(() => undefined);
  }
  if (!items.length) {
    // RAVENOL пишет «100 NX», каталоги — «100NX»: пробел в цифро-буквенном
    // стыке пробуется первым, затем имя без кузовных суффиксов («FOCUS IV
    // Saloon» → «FOCUS»).
    const spaced = (query.model ?? "").replace(/(\d)([A-Za-z]{2,})/g, "$1 $2").replace(/([A-Za-z]{2,})(\d)/g, "$1 $2");
    if (spaced !== (query.model ?? "")) {
      const respaced = await searchRavenolCandidates({ ...query, model: spaced });
      if (respaced.length) return respaced;
    }
    const simplified = simplifyVehicleModelName(query.model ?? "");
    if (simplified) return searchRavenolCandidates({ ...query, model: simplified });
    return [];
  }
  return items
    .map((item) => ({ ...item, score: scoreRavenolCandidate(item, query) }))
    .sort((a, b) => b.score - a.score || (a.yearFrom ?? 0) - (b.yearFrom ?? 0));
}

function decodeHtml(value: string) {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/&#039;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, " ").trim();
}

function slugify(value: string) {
  return value.toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/®|™/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function productCategory(name: string) {
  if (/passenger car motor oil/i.test(name)) return "motorenoel/pkw-motorenoel";
  if (/automatic transmissions/i.test(name)) return "getriebeoel/getriebeoel-fur-automatikgetriebe";
  if (/manual transmissions/i.test(name)) return "getriebeoel/getriebeoele-fur-schaltgetriebe-und-antriebsachsen";
  return "";
}

function productViscosity(name: string) {
  if (/\bCVT(?:F)?\b/i.test(name)) return "CVT";
  if (/\bDCT\b|dual[ -]clutch/i.test(name)) return "DCT";
  // Класс SAE — общим разбором карточки: старое выражение резало «75W-140»
  // до «75W» и не видело односезонные «SAE 90».
  return ravenolSaeGrade(name) || (/\bATF\b/i.test(name) ? "ATF" : "");
}

function sectionLinks(html: string, segment: string) {
  const expression = new RegExp(`<a[^>]+href="[^"]*/properties/${segment}/[^"]+"[^>]*>([\\s\\S]*?)<\\/a>`, "gi");
  return [...html.matchAll(expression)].map((match) => decodeHtml(match[1])).filter(Boolean);
}

async function getReferenceProduct(product: RavenolProduct): Promise<ReferenceProduct | null> {
  const code = String(product.code ?? "");
  if (!code) return null;
  const hit = cached(productCache, code);
  if (hit !== undefined) return hit;
  const running = productInflight.get(code);
  if (running) return running;
  const pending = loadReferenceProduct(product, code).finally(() => productInflight.delete(code));
  productInflight.set(code, pending);
  return pending;
}

async function loadReferenceProduct(product: RavenolProduct, code: string): Promise<ReferenceProduct | null> {
  const title = product.fromDB && product.fromDB.title ? product.fromDB.title : product.label ?? "";
  const category = product.fromDB && product.fromDB.name_enu ? productCategory(product.fromDB.name_enu) : "";
  if (!title || !category) return remember(productCache, code, null, PRODUCT_TTL_MS);
  const sourceUrl = `https://ravenol.de/en/product/${category}/${slugify(title)}`;
  const failed = () => {
    productFailures.set(code, Date.now() + 60 * 60_000);
    return remember(productCache, code, null, 60 * 60_000);
  };
  try {
    const response = await fetch(sourceUrl, {
      headers: { Accept: "text/html", "User-Agent": "NNN-SERVICE/0.1 (+oil selection; Kazakhstan)" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });
    // 404 — у продукта другая страница, это надолго; 5xx — сайт прилёг.
    if (response.status >= 500) return failed();
    if (!response.ok) return remember(productCache, code, null, PRODUCT_TTL_MS);
    const html = await response.text();
    const standards = [
      ...sectionLinks(html, "spezifikationen"),
      ...sectionLinks(html, "freigaben"),
      ...sectionLinks(html, "empfehlungen"),
    ].filter((item, index, all) => all.indexOf(item) === index);
    const reference = { code, name: product.label ?? title, viscosity: productViscosity(product.label ?? title), standards, sourceUrl };
    productFailures.delete(code);
    return remember(productCache, code, reference, PRODUCT_TTL_MS);
  } catch {
    return failed();
  }
}

/** Страница продукта недавно не ответила по сети — её спецификации ещё могут появиться. */
function productRecentlyFailed(code: string) {
  const until = productFailures.get(code);
  if (!until) return false;
  if (until <= Date.now()) {
    productFailures.delete(code);
    return false;
  }
  return true;
}

function capacityLabel(capacities: Array<{ label?: string }> = []) {
  const labels = capacities.map((item) => item.label ?? "").filter(Boolean);
  const chosen = labels.find((item) => /service fill/i.test(item))
    ?? labels.find((item) => !/dry fill/i.test(item))
    ?? labels[0]
    ?? "";
  return chosen
    .replace(/^Capacity\s*/i, "")
    .replace(/\bliter\b/gi, "л")
    .replace(/\(Service fill\)/i, "(сервисная заправка)")
    .replace(/\(Dry fill[^)]*\)/i, "(сухая заправка)");
}

function isSupportedComponent(label: string) {
  return /^engine$/i.test(label) || /^(transmission|transaxle),/i.test(label);
}

function componentSystem(label: string): "engine" | "transmission" {
  return /^engine$/i.test(label) ? "engine" : "transmission";
}

/**
 * Сырой ответ getTypeID2Recommendation. Подбор масла и карточка машины
 * запрашиваются одновременно — одновременные обращения ждут один запрос к
 * RAVENOL, а ответ ещё несколько минут лежит в памяти.
 */
async function fetchRavenolRecommendation(typeId: string): Promise<RavenolRecommendationPayload> {
  const hit = cached(rawRecommendationCache, typeId);
  if (hit) return hit;
  const running = rawRecommendationInflight.get(typeId);
  if (running) return running;
  const pending = (async () => {
    const payload = await ravenolJson(`/getTypeID2Recommendation/${typeId}`) as RavenolRecommendationPayload;
    // Ошибку RAVENOL не запоминаем: следующий запрос спросит заново.
    if (!payload.error) remember(rawRecommendationCache, typeId, payload, RAW_RECOMMENDATION_TTL_MS, RAW_RECOMMENDATION_LIMIT);
    return payload;
  })().finally(() => rawRecommendationInflight.delete(typeId));
  rawRecommendationInflight.set(typeId, pending);
  return pending;
}

/**
 * Подбор масла по модификации — в том виде, в каком он уходит наружу:
 * источник «Каталог NNN Service», без ссылки на чужой сайт и без названий
 * масел каталога (остаются вязкость и спецификации). Внутри, в памяти и в
 * общем кэше, лежат полные строки: по артикулам продуктов карточка машины
 * находит уже снятые спецификации (knownProductStandards).
 */
export async function getRavenolSpecifications(typeId: string): Promise<OilSpecification[]> {
  return publicOilSpecifications(await loadRavenolSpecifications(typeId));
}

async function loadRavenolSpecifications(typeId: string): Promise<OilSpecification[]> {
  if (!/^[a-f0-9]{16}$/i.test(typeId)) throw new Error("Некорректный идентификатор модификации каталога");
  const hit = cached(recommendationCache, typeId);
  if (hit) return hit;
  const shared = await cacheGet<OilSpecification[]>(`ravenol:spec:${typeId}`);
  if (shared?.length) return remember(recommendationCache, typeId, shared, SEARCH_TTL_MS);
  const payload = await fetchRavenolRecommendation(typeId);
  if (payload.error) return [];
  const vehicle = payload.response?.vehicle;
  const components = payload.response?.brandrangee?.flatMap((range) => range.components ?? []) ?? [];
  const specifications = await Promise.all(components.filter((component) => isSupportedComponent(component.label ?? "")).map(async (component) => {
    const use = component.use?.[0];
    const references = (await Promise.all((use?.products ?? []).map(getReferenceProduct))).filter((item): item is NonNullable<typeof item> => Boolean(item));
    const system = componentSystem(component.label ?? "");
    const interval = use?.intervals?.map((item) => item.intervals).filter(Boolean).join("; ") ?? "";
    return {
      component: system === "engine" ? "Двигатель" : component.label ?? "Коробка передач",
      system,
      variantCode: system === "transmission" ? (component.code || component.label || "Коробка") : undefined,
      transmissionType: system === "transmission" ? (/automatic|semi-automatic|\bCVT\b|\bDCT\b|dual[ -]clutch/i.test(component.label ?? "") ? "automatic" as const : "manual" as const) : undefined,
      viscosity: references.map((item) => item.viscosity).filter(Boolean).filter((item, index, all) => all.indexOf(item) === index).join(" / "),
      approvals: [],
      capacity: capacityLabel(component.capacities),
      note: [vehicle?.type, vehicle?.model, vehicle?.yearrange, use?.label].filter(Boolean).join(" · "),
      // Подпись — по коду provider; ссылку на чужой сайт наружу не отдаём.
      source: CATALOG_SOURCE,
      sourceUrl: "",
      provider: "ravenol",
      serviceInterval: interval,
      referenceProducts: references,
    } satisfies OilSpecification;
  }));
  if (specifications.length) void cacheSet(`ravenol:spec:${typeId}`, specifications, SHARED_TTL_SECONDS).catch(() => undefined);
  return remember(recommendationCache, typeId, specifications, SEARCH_TTL_MS);
}

/**
 * Спецификации продуктов, которые подбор масла уже снял со страниц RAVENOL:
 * код → спецификации (пустой список — страница открылась, но допусков на ней
 * нет). Подбор лежит в общем кэше неделю, а страницы продуктов — только в
 * памяти процесса. Без этого карточка модификации, подобранной до перезапуска
 * или на другой копии приложения, качала бы те же страницы заново — до трёх
 * секунд сверху к ответу RAVENOL.
 */
async function knownProductStandards(typeId: string): Promise<Map<string, string[]>> {
  const specifications = cached(recommendationCache, typeId)
    ?? await cacheGet<OilSpecification[]>(`ravenol:spec:${typeId}`).catch(() => null)
    ?? [];
  const known = new Map<string, string[]>();
  for (const specification of specifications) {
    for (const product of specification.referenceProducts ?? []) {
      const code = String(product?.code ?? "");
      if (code && Array.isArray(product.standards) && !known.has(code)) known.set(code, product.standards);
    }
  }
  return known;
}

/** Дождаться обещания не дольше `ms`; true — успело. */
async function settledWithin(pending: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Полная карточка машины RAVENOL: все узлы (двигатель, коробки, мосты,
 * раздатка, ГУР, тормоза, охлаждение, кондиционер), объёмы, интервалы,
 * продукты и картинка. Только информация — на выбор масла и литраж она не
 * влияет.
 *
 * Сырой ответ делится с подбором масла (один запрос к RAVENOL), спецификации
 * берутся со страниц продуктов двигателя и коробки — первые четыре на узел.
 * Что подбор масла уже снял со страниц (он в кэше), повторно не качается;
 * остальное — те же страницы и тот же кэш, что у подбора. Страницы, не
 * успевшие за три секунды, в карточку не попадают: такая карточка кэшируется
 * на несколько часов, полная — на две недели.
 */
export async function getRavenolVehicleCard(typeId: string): Promise<RavenolVehicleCard | null> {
  if (!/^[a-f0-9]{16}$/i.test(typeId)) return null;
  let partial = false;
  // Наружу — через publicRavenolCard: карточки, положенные в кэш до
  // переименования, хранят названия масел и ссылку на чужой сайт.
  return publicRavenolCard(await sharedCached<RavenolVehicleCard | null>(`ravenol:card:v1:${typeId.toLowerCase()}`, CARD_TTL_SECONDS, async () => {
    // Кэш подбора читается, пока идёт запрос к RAVENOL: лишнего ожидания нет.
    const [payload, known] = await Promise.all([
      fetchRavenolRecommendation(typeId),
      knownProductStandards(typeId),
    ]);
    if (payload.error) return null;
    const standards = new Map<string, string[]>();
    const wanted = ravenolStandardsProducts(payload, CARD_STANDARDS_PER_UNIT);
    const lookups = mapLimit(wanted, 4, async (product) => {
      const code = String(product.code ?? "");
      const ready = known.get(code);
      if (ready) {
        standards.set(code, ready);
        return;
      }
      const reference = await getReferenceProduct(product).catch(() => null);
      if (reference) standards.set(code, reference.standards);
      else if (productRecentlyFailed(code)) partial = true;
    });
    if (!(await settledWithin(lookups, CARD_STANDARDS_BUDGET_MS))) partial = true;
    // Снимок: страницы, догрузившиеся позже, достанутся следующей карточке из кэша продуктов.
    return buildRavenolCard(payload, typeId, new Map(standards));
  }, {
    store: (card) => Boolean(card?.units.length),
    ttl: () => (partial ? CARD_PARTIAL_TTL_SECONDS : CARD_TTL_SECONDS),
  }));
}

export async function lookupRavenolOil(query: OilLookupQuery) {
  // Один и тот же объект аргументов для поиска, авто-выбора и консенсуса:
  // у OilLookupQuery год лежит в modelYear, а матчер читает year — передача
  // сырого query ломала авто-выбор на всём серверном пути.
  const searchArgs = {
    make: query.make,
    model: query.model,
    year: query.modelYear,
    bodyCodes: query.bodyCodes,
    engineCodes: query.engineCodes,
    engineDisplacementCc: query.engineDisplacementCc,
    enginePowerKw: query.enginePowerKw,
    trim: query.trim,
    series: query.series,
    driveType: query.driveType,
    fuelType: query.fuelType,
    market: query.market,
  };
  const candidates = await searchRavenolCandidates(searchArgs);
  if (!candidates.length) return [];
  if (canAutoSelectRavenol(candidates, searchArgs)) return getRavenolSpecifications(candidates[0].id);
  const consensus = await resolveRavenolConsensus(candidates, Number(query.modelYear));
  return consensus?.specifications ?? [];
}

export type RavenolConsensusResult = {
  specifications: OilSpecification[];
  matched: Array<{ id: string; label: string; type: string }>;
  /** «4,2 л или 5,1 л» когда объём заправки различается внутри группы; "" иначе. */
  capacityNote: string;
};

/**
 * Авто-выбор неоднозначен (например, BMW X4 20i и 28i: один блок, разные
 * мощности). Если у близких кандидатов рекомендация двигателя фактически
 * одинаковая, её можно показать безопасно; различающиеся рекомендации
 * по-прежнему требуют ручного выбора модификации.
 */
export async function resolveRavenolConsensus(
  candidates: Awaited<ReturnType<typeof searchRavenolCandidates>>,
  requestedYear: number,
): Promise<RavenolConsensusResult | null> {
  // Без года выпуска общую рекомендацию применять нельзя: кандидаты с
  // совпавшим объёмом могут оказаться классикой другого поколения.
  if (!requestedYear) return null;
  const top = candidates[0];
  if (!top || top.score < 100) return null;
  const tied = candidates
    .filter((candidate) => top.score - candidate.score <= 30)
    .filter((candidate) => !requestedYear || (candidate.yearFrom && candidate.yearTo
      && requestedYear >= candidate.yearFrom && requestedYear <= candidate.yearTo))
    .slice(0, 4);
  if (!tied.length) return null;
  const groups = await Promise.allSettled(tied.map((candidate) => getRavenolSpecifications(candidate.id)));
  // Сетевая ошибка = неизвестная рекомендация — консенсус небезопасен.
  if (groups.some((group) => group.status === "rejected")) return null;
  // Пустой ответ = у RAVENOL нет данных по кандидату (например, чистый
  // электромобиль рядом с бензиновыми Song Plus) — он выбывает из голосования.
  const loaded = groups.flatMap((group, index) => group.status === "fulfilled" && group.value.length
    ? [{ candidate: tied[index], specifications: group.value }]
    : []);
  if (!loaded.length) return null;
  const fulfilled = loaded.map((item) => item.specifications);
  const voters = loaded.map((item) => item.candidate);
  // Консенсус: среди равных кандидатов ищется крупнейшая группа с одинаковой
  // вязкостью двигателя. Если минимум два кандидата сходятся (или кандидат
  // один), их общая рекомендация показывается; одиночные расхождения
  // (другой мотор вроде X4 35i при запросе 2.0) отбрасываются.
  const engineViscositySignature = (specifications: OilSpecification[]) => JSON.stringify(
    specifications
      .filter((specification) => specification.system === "engine")
      .map((specification) => specification.viscosity)
      .sort(),
  );
  const viscosityGroups = new Map<string, number[]>();
  fulfilled.forEach((specifications, index) => {
    const signature = engineViscositySignature(specifications);
    if (!signature || signature === "[]") return;
    viscosityGroups.set(signature, [...(viscosityGroups.get(signature) ?? []), index]);
  });
  const consensus = [...viscosityGroups.values()].sort((left, right) => right.length - left.length)[0] ?? [];
  if (!consensus.length || (fulfilled.length > 1 && consensus.length < 2)) return null;
  const consensusSpecs = consensus.map((index) => fulfilled[index]);
  const consensusCandidates = consensus.map((index) => voters[index]);
  const engineCapacities = [...new Set(consensusSpecs
    .flatMap((specifications) => specifications.filter((item) => item.system === "engine").map((item) => item.capacity))
    .filter(Boolean))];
  const capacityVaries = engineCapacities.length > 1;
  // Голосование шло по вязкости двигателя; жидкости коробки берутся из
  // первого голосующего только когда они совпадают у всех — иначе КПП
  // одной случайной модификации попала бы в рекомендацию.
  const transmissionSignature = (specifications: OilSpecification[]) => JSON.stringify(
    specifications
      .filter((item) => item.system === "transmission")
      .map((item) => [item.variantCode ?? "", item.viscosity])
      .sort(),
  );
  const transmissionAgreed = consensusSpecs
    .every((specifications) => transmissionSignature(specifications) === transmissionSignature(consensusSpecs[0]));
  const specifications = consensusSpecs[0]
    .filter((specification) => specification.system !== "transmission" || transmissionAgreed)
    .map((specification) => specification.system === "engine"
    ? {
      ...specification,
      capacity: capacityVaries ? engineCapacities.join(" или ") : specification.capacity,
      note: [
        specification.note,
        `Совпадающая рекомендация для модификаций: ${consensusCandidates.map((candidate) => candidate.type || candidate.label).join(", ")}${capacityVaries ? " — объём зависит от двигателя, уточнить перед заливкой" : ""}`,
      ].filter(Boolean).join(" · "),
    }
    : specification);
  return {
    specifications,
    matched: consensusCandidates.map(({ id, label, type }) => ({ id, label, type })),
    capacityNote: capacityVaries ? engineCapacities.join(" или ") : "",
  };
}

/** «240SX, S13 (1988-1994)» / «Song Plus (136 kW), (2020- )» → части. */
function parseRavenolCatalogLabel(label: string) {
  const years = label.match(/\((\d{4})\s*-\s*(\d{4})?\s*\)\s*$/);
  const withoutYears = label.replace(/\(\d{4}\s*-\s*(?:\d{4})?\s*\)\s*$/, "").replace(/,\s*$/, "").trim();
  const kw = withoutYears.match(/\((\d{2,3})\s*kW\)/i);
  const name = withoutYears.replace(/\(\d{2,3}\s*kW\)/i, "").replace(/,\s*$/, "").trim();
  const [base, ...codes] = name.split(",").map((item) => item.trim()).filter(Boolean);
  return {
    name,
    base: base ?? name,
    codes,
    yearFrom: years ? years[1] : "",
    yearTo: years?.[2] ?? "",
    powerKw: kw ? Number(kw[1]) : null,
  };
}

/**
 * Резервный каталог «марка → модель → модификация» для машин, которых нет в
 * TecDoc-дереве SCT (USDM/JDM вроде Nissan 240SX, китайцы вроде BYD).
 * RAVENOL делит марку по рынкам (Nissan (EU), Nissan (USA / CAN), …) —
 * модели всех подходящих рынков объединяются, дубликаты по названию убираются.
 */
export async function listRavenolCatalogModels(make: string) {
  const makeWords = words(make);
  if (!makeWords.length) return [];
  const makers = (await ravenolOptions("/getMakers/1"))
    .filter((maker) => makeWords.every((word) => maker.label.toUpperCase().includes(word)))
    .slice(0, 8);
  const models = (await mapLimit(makers, 3, (maker) => ravenolOptions(`/getModels/${maker.value}`))).flat();
  return models
    .map((model) => ({ ...parseRavenolCatalogLabel(model.label), id: `rav:${model.value}`, label: model.label }))
    .filter((model, index, all) => model.base && all.findIndex((other) => other.label === model.label) === index)
    .sort((left, right) => left.label.localeCompare(right.label, "en", { numeric: true }));
}

/** Модификации RAVENOL-модели для резервного каталога модалки. */
export async function listRavenolCatalogTypes(modelValue: string) {
  if (!/^[a-f0-9]{16}$/i.test(modelValue)) return [];
  const types = await ravenolOptions(`/getTypes/${modelValue}`);
  return types.map((type) => {
    const parsed = parseRavenolCatalogLabel(type.label);
    return {
      id: `rav:${type.value}`,
      name: parsed.name,
      engineCode: "",
      powerKw: parsed.powerKw,
      powerPs: parsed.powerKw ? Math.round(parsed.powerKw * 1.35962) : null,
      yearFrom: parsed.yearFrom,
      yearTo: parsed.yearTo,
      label: [
        parsed.name,
        parsed.powerKw ? `${parsed.powerKw} кВт (${Math.round(parsed.powerKw * 1.35962)} л.с.)` : "",
        parsed.yearFrom || parsed.yearTo ? `${parsed.yearFrom || "…"}–${parsed.yearTo || "н.в."}` : "",
      ].filter(Boolean).join(" · "),
    };
  }).sort((left, right) => left.name.localeCompare(right.name, "en", { numeric: true }));
}
