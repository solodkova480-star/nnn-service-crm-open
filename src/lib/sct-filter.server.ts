import "server-only";

import type { OilFilterRecommendation, ServiceFilterCategory, ServiceFilterRecommendations } from "./vehicle-lookup.ts";
import { catalogModelCandidateKinds, type CatalogModelCandidate } from "./model-aliases.ts";
import type { FilterLookupQuery } from "./filter-fallbacks.server.ts";
import { catalogMakeAliases, resolveBrand } from "./brand-registry.ts";

/**
 * SCT Germany / Mannol — официальный каталог sct-catalogue.de (TecDoc-based).
 * Дерево выбора: марка → модель с кузовом («X4 (F26)») → модификация
 * (двигатель, кВт, период выпуска) → артикулы фильтров. Тот же API кормит
 * каскадные выпадающие списки в интерфейсе подбора.
 */

export const SCT_BASE_URL = "https://sct-catalogue.de";
const SCT_SOURCE = "SCT Germany Catalogue";
const REQUEST_TIMEOUT_MS = 9_000;
const STATIC_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const FITMENT_TTL_MS = 24 * 60 * 60 * 1_000;

export type SctBrand = { id: number; name?: string; title?: string };
export type SctModel = {
  id: number;
  name?: string;
  name_de?: string;
  /** 1 — легковая, 2 — коммерческая (V-Class W447, T6, ГАЗель NN), null — старые записи без типа. */
  id_model_kind?: number | null;
  /** Номер модели TecDoc: растёт со временем, у новых поколений он больше. */
  tc_modnr?: number | null;
};
export type SctVehicleDetail = {
  id: number;
  name?: string;
  code_engine?: string;
  kw?: number;
  ps?: number;
  /** Объём, см³ — SCT отдаёт поле не во всех ответах. */
  ccm?: number | string;
  cc?: number | string;
  date_start?: string;
  date_end?: string;
};
export type SctProductLink = {
  /** Идентификатор модификации, к которой каталог привязал артикул. */
  id_cat_model_type?: number | string;
  product?: {
    id?: number | string;
    code_name?: string;
    name?: string;
    /** Списки категорий по языкам. Каталог отдаёт их то массивом, то объектом — см. flattenLabels. */
    cats?: unknown;
    subgroup?: { name?: string };
    /** Товарная группа каталога: filter, lamp, wiper… — фильтры только из группы filter. */
    group?: { code?: string; name?: string };
    /** Коды TecDoc (GenArtNr) — надёжнее подписей, см. tecdocCategory. */
    category?: unknown;
    /** Картинки артикула: путь от корня сайта каталога, главная — с меньшим num. */
    pictures?: Array<{ num?: number; image?: string }>;
  };
};

type CacheEntry = { expiresAt: number; value: Promise<unknown> };
const cache = new Map<string, CacheEntry>();

const EMPTY_FILTERS = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });

async function cachedJson<T>(key: string, path: string, ttlMs: number): Promise<T> {
  const cacheKey = `sct:${key}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;
  const value = fetch(`${SCT_BASE_URL}${path}`, {
    headers: {
      Accept: "application/json",
      Referer: `${SCT_BASE_URL}/`,
      "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`SCT HTTP ${response.status}`);
    return response.json() as Promise<T>;
  });
  cache.set(cacheKey, { expiresAt: Date.now() + ttlMs, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(cacheKey);
    throw error;
  }
}

export async function sctBrands(): Promise<SctBrand[]> {
  const payload = await cachedJson<{ brands?: SctBrand[] }>("brands", "/brands?category%5Bid%5D=1", STATIC_TTL_MS);
  const passenger = (payload.brands ?? []).filter((brand) => brand.id && (brand.title || brand.name));
  // Полный список брендов — следом: у Jetour (id 5964) и Ora (6001) модели и
  // модификации в каталоге есть, но в отфильтрованный по «легковым» список они
  // не попадают, и подбор по ним молчал. Полный список не заменяет короткий, а
  // дополняет его — порядок совпадений сохраняется.
  const full = await cachedJson<{ brands?: SctBrand[] }>("brands:all", "/brands", STATIC_TTL_MS).catch(() => ({ brands: [] as SctBrand[] }));
  const known = new Set(passenger.map((brand) => brand.id));
  const extra = (full.brands ?? []).filter((brand) => brand.id && (brand.title || brand.name) && !known.has(brand.id));
  return [...passenger, ...extra];
}

export async function sctModels(makeId: number): Promise<SctModel[]> {
  const payload = await cachedJson<{ models?: SctModel[] }>(`models:${makeId}`, `/models?makeId=${makeId}&category%5Bid%5D=1`, STATIC_TTL_MS);
  return (payload.models ?? []).filter((model) => model.id && (model.name || model.name_de));
}

/**
 * Коммерческие модели марки — те, что легковой список (category[id]=1) не
 * отдаёт: Mercedes V-Class и Vito Dualiner W447, VW Transporter/Caravelle T6,
 * ГАЗель NN, фургонные Land Rover, УАЗ Профи. Модификации и фильтры у них в
 * каталоге есть, но подбор их не видел — список моделей был только легковой.
 * Берём из полного списка лишь записи с типом 2 (коммерческие): записи без
 * типа — старые дубли без артикулов, их отрезать правильно.
 */
export async function sctCommercialModels(makeId: number): Promise<SctModel[]> {
  const payload = await cachedJson<{ models?: SctModel[] }>(`models:all:${makeId}`, `/models?makeId=${makeId}`, STATIC_TTL_MS);
  return (payload.models ?? []).filter((model) => model.id && model.name && Number(model.id_model_kind) === 2);
}

export async function sctVehicleDetails(makeId: number, modelId: number): Promise<SctVehicleDetail[]> {
  const payload = await cachedJson<{ vehicle_details?: SctVehicleDetail[] }>(
    `details:${makeId}:${modelId}`,
    `/vehicle_details?makeId=${makeId}&modelId=${modelId}&category%5Bid%5D=1`,
    STATIC_TTL_MS,
  );
  return payload.vehicle_details ?? [];
}

export async function sctProducts(detailId: number): Promise<SctProductLink[]> {
  const payload = await cachedJson<{ productLinks?: SctProductLink[] }>(`products:${detailId}`, `/products?id=${detailId}`, FITMENT_TTL_MS);
  const links = payload.productLinks ?? [];
  rememberProductPhotos(links);
  return links;
}

/**
 * Фото артикулов — попутно. Картинки каталог отдаёт только здесь, в ответе по
 * модификации: поиск по номеру их не несёт, а имя файла не всегда равно
 * артикулу (SB 521 — это 014.jpg). Поэтому «артикул → картинка» кладётся в
 * общий кэш прямо из подбора, и экран потом показывает фото сразу.
 *
 * В фоне: подбор фильтров не ждёт записи в кэш и не падает из-за неё. Модуль
 * фото подключается лениво, потому что сам зависит от этого файла (поиск по
 * номеру). Один и тот же ответ каталога лежит в памяти сутки, и разбирать его
 * на каждом подборе незачем — отсюда WeakSet.
 */
const photosRemembered = new WeakSet<object>();
function rememberProductPhotos(links: SctProductLink[]) {
  if (!links.length || photosRemembered.has(links)) return;
  photosRemembered.add(links);
  void import("./part-photo.server.ts")
    .then((photos) => photos.rememberSctProductPhotos(links))
    .catch(() => undefined);
}

/**
 * Диакритика снимается ДО чистки: каталог пишет «SANTA FÉ» и «SCÉNIC», и
 * вычистка всего, что не A–Z, превращала «FÉ» в «F» — Santa Fe I–III не
 * находились совсем.
 */
const stripDiacritics = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "");
const normalize = (value: string | null | undefined) => stripDiacritics(String(value ?? "")).toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim().replace(/\s+/g, " ");
const compact = (value: string | null | undefined) => normalize(value).replace(/\s+/g, "");

/**
 * Все бренды каталога, подходящие под марку. У GM их два — CHEVROLET и
 * DAEWOO/CHEVROLET (GM), — и узбекские машины (Cobalt, Nexia, Gentra)
 * опубликованы во втором. Поиск, останавливавшийся на первом совпадении,
 * до них не доходил вовсе.
 */
export function findSctBrands(brands: SctBrand[], make: string | undefined): SctBrand[] {
  const aliases = catalogMakeAliases(make);
  if (!aliases.length) return [];
  const exact = brands.filter((brand) => aliases.includes(normalize(brand.title || brand.name)));
  const partial = brands.filter((brand) => {
    const title = normalize(brand.title || brand.name);
    if (!title || exact.includes(brand)) return false;
    return aliases.some((alias) => title.split(" ").includes(alias) || title.includes(alias));
  });
  return [...exact, ...partial];
}

export function findSctBrand(brands: SctBrand[], make: string | undefined): SctBrand | null {
  const aliases = catalogMakeAliases(make);
  if (!aliases.length) return null;
  for (const brand of brands) {
    const title = normalize(brand.title || brand.name);
    if (aliases.includes(title)) return brand;
  }
  // Составные строки каталога вроде «ALFA ROME/ FIAT / LANCI» и алиас частью строки.
  for (const brand of brands) {
    const title = normalize(brand.title || brand.name);
    if (title && aliases.some((alias) => title.split(" ").includes(alias) || title.includes(alias))) return brand;
  }
  return null;
}

/** «X4 (F26)» → { base: "X4", codes: ["F26"] }. */
export function parseSctModelName(name: string) {
  const codes = [...name.matchAll(/\(([^)]+)\)/g)].flatMap((match) => match[1].split(/[,/]+/).map((code) => normalize(code)).filter(Boolean));
  const base = name.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  return { base, codes };
}

/**
 * Хвосты имени модели каталога. Каталог держит каждое поколение и кузов
 * отдельной моделью («COROLLA Saloon (_E18_)», «SANTA FÉ II (CM)», «PASSAT
 * ALLTRACK B7»), и хвост решает, та ли это машина:
 *  - номер поколения и основной кузов (седан, SUV) — та же модель;
 *  - другой кузов (хэтчбек, универсал, фургон) — та же, но с понижением;
 *  - хвост-модель (Plus, Pro, Cross, Alltrack, Verso) — ДРУГАЯ машина: CS35 и
 *    CS35 Plus, Pajero и Pajero Sport, Corolla и Corolla Cross.
 */
const GENERATION_TOKEN = /^(?:[IVX]{1,4}|MK|MK[IVX0-9]{1,4}|[BCT]\d)$/;
const IGNORED_TOKENS = new Set(["CLASS", "KLASSE"]);
const PRIMARY_BODY = new Set(["SALOON", "SEDAN", "LIMOUSINE", "BERLINA", "STUFENHECK", "SUV", "MPV", "CLOSED", "OFF", "ROAD", "VEHICLE", "GELANDEWAGEN", "GESCHLOSSEN"]);
const FOREIGN_BODY = new Set([
  "VAN", "HATCHBACK", "SCHRAGHECK", "COUPE", "ESTATE", "KOMBI", "COMBI", "BUS", "PLATFORM", "CHASSIS", "PRITSCHE", "FAHRGESTELL",
  "KASTEN", "CONVERTIBLE", "CABRIO", "CABRIOLET", "TURNIER", "WAGON", "VARIANT", "AVANT", "BOX", "BODY", "TOURER", "TOURING",
  "PICKUP", "PICK", "UP", "STATION", "ROADSTER", "SPORTBACK", "LIFTBACK", "GRANDTOUR", "COMPACT", "CARGO", "SHOOTING", "BRAKE",
  "TARGA", "FASTBACK", "SPORTSWAGON", "SPORTS", "CAMPER", "AERODECK", "OPEN", "SW", "HARDTOP", "CAB", "T", "MODEL", "DUALINER", "MIXTO",
]);
const DISTINCT_MODEL_TOKENS = new Set([
  "PLUS", "PRO", "MAX", "CROSS", "SPORT", "GT", "L", "XL", "LWB", "CLASSIC", "ALLTRACK", "ALLROAD", "ALL", "TERRAIN", "VERSO", "NEXT",
  "NN", "CITY", "CC", "CONNECT", "COURIER", "CUSTOM", "SCENIC", "TRON", "FAMILY", "PRAKTIK", "EV", "E", "HYBRID", "PHEV", "ELECTRIC",
  "PRADO", "JUNIOR", "PININ", "MINI", "IO", "GRANDIS", "LONG", "ACTIVE", "SPACE", "AMG", "COUNTRY",
]);

const modelTokens = (value: string | null | undefined) => normalize(value).split(" ").filter((token) => token && !IGNORED_TOKENS.has(token));

/** «Mazda 3» и «Mazda3» у марки Mazda — это модель «3»: в каталоге марки в имени модели нет. */
function stripMakePrefix(model: string | undefined, make: string | undefined): string[] {
  const tokens = modelTokens(model);
  const makeTokens = modelTokens(make);
  if (!makeTokens.length) return tokens;
  if (tokens.length > makeTokens.length && makeTokens.every((token, index) => tokens[index] === token)) return tokens.slice(makeTokens.length);
  const makeCompact = makeTokens.join("");
  if (tokens[0]?.startsWith(makeCompact) && /^\d/.test(tokens[0].slice(makeCompact.length))) return [tokens[0].slice(makeCompact.length), ...tokens.slice(1)];
  return tokens;
}

/** Сколько первых слов кандидата склеиваются ровно в target (0 — не склеиваются). «RAV 4 III» + «RAV4» → 2. */
function prefixSpan(tokens: string[], target: string): number {
  let joined = "";
  for (let index = 0; index < tokens.length; index += 1) {
    joined += tokens[index];
    if (joined === target) return index + 1;
    if (!target.startsWith(joined)) return 0;
  }
  return 0;
}

function containsRun(longer: string[], shorter: string[]): boolean {
  for (let start = 0; start + shorter.length <= longer.length; start += 1) {
    if (shorter.every((token, offset) => longer[start + offset] === token)) return true;
  }
  return false;
}

const SEDAN_TOKENS = new Set(["SALOON", "SEDAN", "LIMOUSINE", "BERLINA", "STUFENHECK"]);

/**
 * Хвост каталожного имени сверх запроса: 0 — та же модель, отрицательное —
 * дальше от запроса. Седан при неуказанном кузове — основной (+1): в
 * Казахстане «Polo», «Rio», «Civic» — это седан, а голое имя каталога у
 * европейских моделей — хэтчбек («POLO V (6R1)»), и при равенстве прочего
 * побеждал он (у Polo седана подмешивался хэтчбечный салонный SAB 123).
 */
function remainderPenalty(tail: string[], requested: string[]): number {
  let penalty = 0;
  let sedan = false;
  for (const token of tail) {
    if (requested.includes(token) || GENERATION_TOKEN.test(token)) continue;
    if (PRIMARY_BODY.has(token)) {
      sedan = sedan || SEDAN_TOKENS.has(token);
      continue;
    }
    if (DISTINCT_MODEL_TOKENS.has(token)) return -40;
    penalty = Math.min(penalty, FOREIGN_BODY.has(token) ? -10 : -20);
  }
  const bodyRequested = requested.some((token) => PRIMARY_BODY.has(token) || FOREIGN_BODY.has(token));
  return penalty < 0 ? penalty : sedan && !bodyRequested ? 1 : 0;
}

/** Слова запроса сверх каталожного имени: «Tiggo 7 Pro» при «TIGGO 7» в каталоге. */
function extraPenalty(extra: string[]): number {
  let penalty = 0;
  for (const token of extra) {
    if (GENERATION_TOKEN.test(token) || PRIMARY_BODY.has(token) || FOREIGN_BODY.has(token)) continue;
    if (DISTINCT_MODEL_TOKENS.has(token)) return -20;
    penalty = Math.min(penalty, -10);
  }
  return penalty;
}

function scoreTokenVariant(candidate: string[], requested: string[]): number {
  if (!candidate.length) return 0;
  const candidateCompact = candidate.join("");
  const requestedCompact = requested.join("");
  if (candidateCompact === requestedCompact) return 100;
  const candidateSpan = prefixSpan(candidate, requestedCompact);
  if (candidateSpan) return 100 + remainderPenalty(candidate.slice(candidateSpan), requested);
  const requestedSpan = prefixSpan(requested, candidateCompact);
  if (requestedSpan) return 90 + extraPenalty(requested.slice(requestedSpan));
  // Вхождение короткого имени в длинное — только целыми словами и только для
  // имени, которое само по себе что-то значит. Раньше хватало вхождения
  // подстрокой: «VCLASS» содержит «CLA» (V 250 получал фильтры CLA 220 d),
  // «CX5» — «5» (Mazda 5), «IX3» — «IX», «EJS4» — «JS4», «K3600» — «K3».
  const [shorter, longer] = candidate.length <= requested.length ? [candidate, requested] : [requested, candidate];
  const shorterCompact = shorter.join("");
  if (shorterCompact.length >= 4 && /[A-Z]/.test(shorterCompact) && containsRun(longer, shorter)) return 70;
  return 0;
}

/** Имя кандидата целиком и без номера поколения и основного кузова: «SANTA FE II» → и «SANTA FE». */
function scoreModelTokens(candidate: string[], requested: string[]): number {
  const stripped = candidate.filter((token, index) => index === 0 || !(GENERATION_TOKEN.test(token) || PRIMARY_BODY.has(token)));
  return Math.max(scoreTokenVariant(candidate, requested), stripped.length !== candidate.length ? scoreTokenVariant(stripped, requested) : 0);
}

/** Немецкое имя берём, если оно настоящее: у старых записей там служебная метка OLD_DATA. */
const usableModelNames = (model: SctModel) => [model.name, model.name_de]
  .filter((name): name is string => Boolean(name && name.trim()) && !/^OLD_DATA/i.test(String(name)))
  .filter((name, index, all) => all.indexOf(name) === index);

function modelCodes(model: SctModel): string[] {
  return [...new Set(usableModelNames(model).flatMap((name) => parseSctModelName(name).codes.map((code) => code.replace(/\s+/g, ""))))];
}

export type SctModelScoreOptions = { primaryNameOnly?: boolean };

export function scoreSctModel(model: SctModel, query: FilterLookupQuery, options: SctModelScoreOptions = {}): number {
  const requested = stripMakePrefix(query.model, query.make);
  if (!requested.length) return 0;
  const codes = modelCodes(model);
  let score = 0;
  // И основное, и немецкое имя: Chevrolet Tracker в каталоге — «TRAX» с
  // немецким именем «TRACKER», Almera G15 — «BLUEBIRD SYLPHY II (G11)» с
  // немецким «ALMERA II (G15, G11)». Раньше читалось только первое.
  const names = usableModelNames(model).filter((name) => !options.primaryNameOnly || name === model.name);
  for (const name of names) {
    const { base } = parseSctModelName(name);
    // «SOLARIS / ACCENT IV», «HIGHLANDER / KLUGER», «L200 / TRITON»: каждое
    // имя через косую черту — самостоятельное имя той же машины.
    const alternatives = [base, ...base.split("/").map((part) => part.trim()).filter(Boolean)];
    for (const alternative of alternatives) score = Math.max(score, scoreModelTokens(modelTokens(alternative), requested));
  }
  // Цифровой код модели: Лада «2107» — это «TOSCANA (2107)», «21074» — её
  // вариант, «219010» — «GRANTA (2190_)». Коды каталог держит в скобках.
  const requestedCompact = requested.join("");
  if (/^\d{4,6}$/.test(requestedCompact)) {
    if (codes.includes(requestedCompact)) score = Math.max(score, 90);
    else if (codes.some((code) => /^\d{4,5}$/.test(code) && requestedCompact.startsWith(code))) score = Math.max(score, 85);
  }
  if (score <= 0) return 0;
  const requestedCodes = (query.bodyCodes ?? []).map(compact).filter(Boolean);
  if (requestedCodes.length && codes.length) {
    if (requestedCodes.some((code) => codes.some((candidateCode) => candidateCode === code || candidateCode.includes(code) || code.includes(candidateCode)))) score += 60;
    else score -= 40;
  }
  return score;
}

function detailYearRange(detail: SctVehicleDetail) {
  const from = Number(detail.date_start?.slice(0, 4));
  const to = Number(detail.date_end?.slice(0, 4));
  return {
    from: Number.isInteger(from) && from > 1900 ? from : null,
    to: Number.isInteger(to) && to > 1900 ? to : null,
  };
}

/**
 * Слова имени модификации: «2.8 D-4D (GDJ150_)» → «2.8», «D-4D», «GDJ150_».
 * Дефисы остаются внутри слова — это и есть маркеры: «D-4D», «DI-D», «MZ-CD».
 * Прежний разбор резал их на куски («D 4D», «DI D»), и дизель не узнавался.
 */
const detailWords = (value: string | null | undefined) => stripDiacritics(String(value ?? "")).toUpperCase().split(/[\s(),/+;]+/).filter(Boolean);
const squash = (word: string) => word.replace(/[-.'_]/g, "");

const DIESEL_WORDS = new Set([
  "D", "TD", "TDI", "TDCI", "TDDI", "TDS", "TID", "CDI", "CRDI", "CRD", "DCI", "HDI", "BLUEHDI", "EHDI", "JTD", "JTDM", "MJ", "MJT",
  "MJET", "MULTIJET", "D4D", "DID", "DI", "CD", "MZCD", "MZRCD", "CDTI", "DTI", "VCDI", "SDI", "BLUETEC", "DURATORQ", "ECOBLUE",
  "DIESEL", "TURBODIESEL", "SKYACTIVD", "TD4", "SD4", "SD6", "TDV6", "TDV8", "SDV6", "SDV8", "DTEC", "IDTEC", "ICTDI", "CTDI", "XDI",
]);
const GASOLINE_WORDS = new Set([
  "I", "TI", "TSI", "TFSI", "FSI", "GDI", "TGDI", "MPI", "MPFI", "SPI", "VVT", "VVTI", "DUALVVTI", "CVVT", "DVVT", "VTEC", "IVTEC",
  "VTI", "ECOBOOST", "TCE", "THP", "PURETECH", "PETROL", "GASOLINE", "BENZIN", "MZR", "SKYACTIVG", "DISI", "TWINSPARK", "LPG", "CNG", "TGI",
]);
/** Газовые версии бензиновых моторов. */
const GAS_WORDS = new Set(["LPG", "CNG", "TGI", "NGT", "BIFUEL", "GPL"]);
const ELECTRIC_WORDS = new Set(["EV", "BEV", "ELECTRIC", "ELEKTRO", "ETENSE"]);
/**
 * Подключаемый гибрид — отдельная машина со своим баком, АКБ и часто своим
 * мотором (Haval Dargo 2.0 и DAGOU PHEV). Обычный гибрид — тот же ДВС, что и
 * в бензиновой версии, и CRM присылает его как «бензин»: у FilterLookupQuery
 * нет топлива «гибрид». Поэтому категории разные: подключаемый отсекается,
 * обычный только штрафуется (см. evaluateSctDetail).
 */
const PLUGIN_WORDS = new Set(["PHEV", "PLUGIN", "EHYBRID", "DMI", "DMP"]);
const HYBRID_WORDS = new Set(["HYBRID", "HEV", "EPOWER", "EROCK"]);
/**
 * Модели, которые бывают только гибридом или электро: в имени нет слова
 * «Hybrid», и запрос «Prius 1.8 бензин» иначе не отличить от обычной машины.
 */
const ELECTRIFIED_MODEL_WORDS = new Set(["PRIUS", "AQUA", "INSIGHT", "IONIQ"]);
/**
 * С какого года «330 e», «E 300 e», «C 350 de» — подключаемые гибриды. До того
 * буква E у Mercedes и BMW значила впрыск (Einspritzung) или eta: «230 E
 * (124.023)», «190 E 2.0», «325 e», «525 e» — обычный бензин, и правило без
 * года отсекало их у бензиновой машины как гибрид.
 */
const PLUGIN_E_SINCE = 2014;
/** Слово «E»/«DE» после индекса: «E 300 e», «C 350 de». */
const numberThenE = (words: string[]) => words.some((word, index) => /^\d{2,3}$/.test(word) && (words[index + 1] === "E" || words[index + 1] === "DE"));
const DIESEL_ENGINE = /^(?:B37|B47|B57|N47|N57|M57|OM\d|D[34][A-Z]{2}|K9K|R9M|F9Q|M9R|DW\d|DV\d|[12]GD|[12]KD|1VD|1CD|1ND|1HD|1HZ|1PZ|4D56|4M4\d|4N1\d|YD2\d|ZD30|RF\d|R2AA|SHY|Y6\d{2}|4JJ|4JK|4HK|ISF|D20DT|D27DT)/;
const GASOLINE_ENGINE = /^(?:N13|N20|N26|N52|N55|B38|B46|B48|B58|S55|S58|M\d{3}|G4[A-Z]{2}|G6[A-Z]{2}|H4M|H5[FH]|K4M|F4R|1AZ|2AZ|2AR|1AR|2GR|1GR|7GR|2TR|1TR|1UR|3UR|1NZ|2NZ|1ZR|2ZR|3ZR|M20A|A25A|1ZZ|3ZZ|4ZZ|QR2\d|VQ\d\d|MR20|HR1\d|QG1\d|SR20|4B1\d|4G\d\d|6B31|R18|K20|K24|L13|L15|FB2\d|EJ2\d|FA20|JL4\d\d|SQR|LF5|LFZ|PEY|PEV|PYV|P5Y|Z6)/;

export type SctPowertrain = "gasoline" | "diesel" | "hybrid" | "plugin" | "electric";

/**
 * Силовая установка модификации по её имени и коду мотора.
 *
 * Дизель узнаётся по маркерам до разбивки на слова: D-4D, DI-D, MZ-CD,
 * SKYACTIV-D, а также голые «D», «TD», «CD» («2.4 D», «320 d», «1.6 CD»). Без
 * этого Prado 2.7 бензин получал фильтры и код мотора 1GD-FTV от 2.8 D-4D, а
 * Hilux, XV и Mazda 3 — дизельные топливные фильтры.
 *
 * Гибрид, подключаемый гибрид и электро — отдельно: у «PHEV» и «EV» литров в
 * имени нет, и по объёму они не отсекались никогда (Haval Dargo 2.0 получал
 * DAGOU PHEV).
 */
export function detailPowertrain(detail: SctVehicleDetail): SctPowertrain | null {
  const words = detailWords(detail.name);
  const squashed = words.map(squash);
  const engine = compact(detail.code_engine);
  if (squashed.some((word) => ELECTRIC_WORDS.has(word))) return "electric";
  if (squashed.some((word) => PLUGIN_WORDS.has(word))) return "plugin";
  // «330e», «E 300 e», «C 350 de», «1.4 TSI iV» — подключаемые гибриды, но
  // только у строк нового времени или со словом PLUG/HYBRID/EQ в имени (см.
  // PLUGIN_E_SINCE). Строка без даты — как раньше, по одному имени.
  const since = detailYearRange(detail).from;
  const eMeansPlugin = !since || since >= PLUGIN_E_SINCE || squashed.some((word) => /^(?:PLUG|HYBRID|EQ)/.test(word));
  if (eMeansPlugin && (squashed.some((word) => /^\d{3}E$/.test(word)) || numberThenE(words) || (words.includes("TSI") && words.includes("IV")))) return "plugin";
  // «300h», «450h» (Lexus) — обычный гибрид: буква h других значений не имеет.
  if (squashed.some((word) => HYBRID_WORDS.has(word) || /^\d{3}H$/.test(word))) return "hybrid";
  if (squashed.some((word) => DIESEL_WORDS.has(word) || /^\d{2,3}D$/.test(word))) return "diesel";
  if (squashed.some((word) => GASOLINE_WORDS.has(word) || /^\d{2,3}I$/.test(word))) return "gasoline";
  if (DIESEL_ENGINE.test(engine)) return "diesel";
  if (GASOLINE_ENGINE.test(engine)) return "gasoline";
  return null;
}

/** Топливо модификации для справочника масла: гибрид с ДВС — бензиновый. */
function detailFuel(detail: SctVehicleDetail): "gasoline" | "diesel" | null {
  const powertrain = detailPowertrain(detail);
  if (powertrain === "diesel" || powertrain === "gasoline") return powertrain;
  return powertrain === "hybrid" || powertrain === "plugin" ? "gasoline" : null;
}

/**
 * Запрос сам говорит, что машина гибрид или электро: «Camry Hybrid», «Song
 * Plus DM-i», «RX 450h», «ES 300h», «330e», «Prius». Топлива «гибрид» у
 * запроса нет — CRM присылает гибрид как «бензин», и без разбора имени RX 450h
 * терял все свои строки как «бензиновая машина против гибрида».
 */
function queryIsElectrified(query: FilterLookupQuery): boolean {
  const words = detailWords(`${query.model ?? ""} ${query.trim ?? ""}`);
  const squashed = words.map(squash);
  if (squashed.some((word) => ELECTRIC_WORDS.has(word) || HYBRID_WORDS.has(word) || PLUGIN_WORDS.has(word) || ELECTRIFIED_MODEL_WORDS.has(word))) return true;
  if (squashed.some((word) => /^\d{3}H$/.test(word))) return true;
  // «330e», «E 300 e» — только у машин нового времени: «190 E» и «E 230»
  // 1990 года — бензин с впрыском, а не гибрид.
  const year = Number(query.year);
  return year >= PLUGIN_E_SINCE && (squashed.some((word) => /^\d{3}E$/.test(word)) || numberThenE(words));
}

/** Газовая версия (LPG, CNG): отдельная модификация, у машины на бензине её не берём. */
const isGasDetail = (detail: SctVehicleDetail) => detailWords(detail.name).some((word) => GAS_WORDS.has(squash(word)));
const queryMentionsGas = (query: FilterLookupQuery) => detailWords(`${query.model ?? ""} ${query.trim ?? ""}`).some((word) => GAS_WORDS.has(squash(word)));

type Displacement = { cc: number; coarse: boolean };

/**
 * Объём из модификации: поле каталога, литры в имени («1.6 VVT-i», «1.25
 * CVVT») или круглые кубики («1600», «1700 i» у Лады). coarse — литры с
 * одним знаком: «2.4» значит 2350–2449 см³, и сравнивать их надо в литрах, а
 * не процентами — при допуске 5 % «2.4» и 2497 см³ сходились, и Sonata 2.5
 * получала мотор 2.4.
 *
 * Китайские «280 T», «290T», «T» — маркетинговые имена, объёма в них нет, и
 * число в них объёмом не считается.
 */
function detailDisplacement(detail: SctVehicleDetail): Displacement | null {
  const direct = Number(detail.ccm ?? detail.cc);
  if (Number.isFinite(direct) && direct >= 500 && direct <= 10_000) return { cc: Math.round(direct), coarse: false };
  const name = String(detail.name ?? "").replace(/\([^)]*\)/g, " ");
  const litres = name.match(/(?:^|[^\d.])(\d[.,]\d{1,2})(?!\d)/);
  if (litres) {
    const value = Number(litres[1].replace(",", "."));
    if (Number.isFinite(value) && value >= 0.5 && value <= 10) return { cc: Math.round(value * 1000), coarse: litres[1].length === 3 };
  }
  const cubic = name.match(/(?:^|\s)(\d{4})(?=\s|$)/);
  if (cubic) {
    const value = Number(cubic[1]);
    if (value >= 600 && value <= 6500 && value % 50 === 0) return { cc: value, coarse: value % 100 === 0 };
  }
  return null;
}

/**
 * Литраж из имени модификации: «1.6 VVT-i», «2.0 CRDi 4WD», «1.3 TCe 150».
 * Поля ccm и cc каталог заполняет далеко не всегда, а имя — почти всегда.
 */
export function detailDisplacementCc(detail: SctVehicleDetail): number | null {
  return detailDisplacement(detail)?.cc ?? null;
}

/** Совпал ли объём: грубые литры — по литрам, точные кубики — в пределах 3 %. */
function displacementMatches(offered: Displacement, requestedCc: number): boolean {
  if (offered.coarse) return Math.round(offered.cc / 100) === Math.round(requestedCc / 100);
  return Math.abs(offered.cc - requestedCc) / requestedCc <= 0.03;
}

/**
 * Маркетинговый литраж, округлённый не по правилам: 1248 см³ — «1.3 CDTI /
 * DDiS / Multijet», 1149 — «1.2 16V», 2143 — «220 CDI / 2.2». Вверх так
 * округляют часто, и до 60 см³ это тот же мотор. Вниз — редко (2268 см³ —
 * «2.2 DI-D»), а 1968 см³ рядом с «1.9 TDI» (1896) — уже другой мотор, поэтому
 * вниз до 75 см³ засчитываем только с подтверждением мощностью или кодом.
 * Без этого строка «1.3 CDTI» для мотора 1248 см³ получала лишь «near» и
 * никогда не давала «точно».
 */
function marketingLitres(offered: Displacement, requestedCc: number, confirmed: boolean): boolean {
  if (!offered.coarse) return false;
  const above = offered.cc - requestedCc;
  return (above > 0 && above <= 60) || (above < 0 && -above <= 75 && confirmed);
}

/**
 * Индекс модели в запросе: «E 200» → 200, «520i» → 520, «RX 350» → 350. Это
 * не объём (C 200 бывает и 1.5, и 2.0), а модификация внутри класса — и
 * каталог пишет его в имени: «E 200 (213.042)», «520 i», «350 (GGL15_)».
 * Без сверки E 200 получал фильтры AMG E 43/E 63, 520i — 528i, RX 350 — 270.
 */
const MODEL_INDEX_RULES: Array<{ makes: RegExp; pattern: RegExp }> = [
  { makes: /^(?:MERCEDES|MERCEDES BENZ|MB)$/, pattern: /^[A-Z]{1,4}[- ]?(\d{2,3})\b/i },
  // Фургоны: «Sprinter 311 CDI» — в каталоге строки «311 CDI», «413 CDI», «516 CDI».
  { makes: /^(?:MERCEDES|MERCEDES BENZ|MB)$/, pattern: /^(?:SPRINTER|VITO|VIANO)\s+(\d{3})\b/i },
  { makes: /^BMW$/, pattern: /^([1-8]\d{2})\s?[A-Z]{0,2}\b/i },
  { makes: /^(?:LEXUS|INFINITI)$/, pattern: /^[A-Z]{2,3}[- ]?(\d{2,3})\b/i },
];

function requestedModelIndex(query: FilterLookupQuery): string | null {
  const make = normalize(query.make);
  const model = String(query.model ?? "").trim();
  for (const rule of MODEL_INDEX_RULES) {
    if (!rule.makes.test(make)) continue;
    const match = model.match(rule.pattern);
    if (match) return String(Number(match[1]));
  }
  return null;
}

function detailModelIndex(detail: SctVehicleDetail): string | null {
  const words = normalize(String(detail.name ?? "").replace(/\([^)]*\)/g, " ")).split(" ");
  for (const word of words) {
    const match = word.match(/^(\d{2,3})[A-Z]{0,2}$/);
    if (match) return String(Number(match[1]));
  }
  return null;
}

export type SctYearFit = "closed" | "recent" | "aging" | "implicit" | "stale" | "overlap" | "outdated" | "tolerance" | "none";
export type SctDetailEvaluation = {
  detail: SctVehicleDetail;
  score: number;
  engineMatched: boolean;
  hardRejected: boolean;
  /**
   * Как совпал год: closed — в явном диапазоне (или диапазоне строки-дубля);
   * recent/aging/stale — открытый диапазон до 6, до 10 и больше 10 лет от
   * начала; implicit — до начала следующего поколения той же модели;
   * overlap — первые два года после него, outdated — позже: старое
   * поколение, которое могло выпускаться параллельно (СНГ, Узбекистан), но
   * уверенным год уже не считается.
   */
  yearFit?: SctYearFit;
  /**
   * exact — тот же объём, credited — литров в имени нет, но сошлись мощность
   * или код мотора, unknown — литров нет, а мощность не с чем сравнить.
   */
  ccFit?: "exact" | "near" | "credited" | "unknown" | "none";
  kwFit?: "exact" | "close" | "near" | "far" | "none";
  powertrain?: SctPowertrain | null;
  /** Обычный гибрид у машины, которую запрос называет обычной: штраф и никакого «точно». */
  hybridUnconfirmed?: boolean;
};

export type SctDetailContext = {
  /**
   * Неявный конец выпуска: у строки нет даты окончания, а в каталоге есть
   * следующее поколение той же модели — оно и есть конец.
   */
  implicitEnd?: number | null;
  /**
   * Конец выпуска, известный по строке-дублю: та же модель, тот же мотор, тот
   * же старт, но у дубля дата конца заполнена (см. duplicateEndOf).
   */
  knownEnd?: number | null;
  /** Насколько имя модели хуже лучшего совпадения (0 или меньше). */
  modelScoreDelta?: number;
};

/**
 * Запас к неявному концу выпуска. Следующее поколение в каталоге — это старт
 * в Европе; в СНГ прошлое поколение часто выпускается ещё год-два (Duster HS
 * в России — до 2021 при старте HM в 2019), и эти годы строка почти своя
 * (балл «aging»). Но уверенным год не считается и тут: Pajero Sport I «2003–»
 * иначе давал «точно» машине 2009–2010 годов, когда в Казахстане продавался
 * уже Sport II.
 */
const IMPLICIT_END_GRACE_YEARS = 2;
/** Строка прошлого поколения после старта преемника: год не уверенный. */
const afterSuccessor = (evaluation: SctDetailEvaluation) => evaluation.yearFit === "overlap" || evaluation.yearFit === "outdated";

export function evaluateSctDetail(detail: SctVehicleDetail, query: FilterLookupQuery, context: SctDetailContext = {}): SctDetailEvaluation {
  let score = 0;
  let hardRejected = false;
  let yearFit: SctYearFit = "none";
  const requestedYear = Number(query.year);
  const range = detailYearRange(detail);
  // Дубль той же строки с заполненной датой конца — это и есть её конец:
  // у RB «1.6 G4FC 90 кВт 2010–» есть дубль «… 91 кВт 2010–2017», и открытая
  // строка — незаполненное поле, а не «выпускается до сих пор».
  const end = range.to ?? context.knownEnd ?? null;
  if (Number.isInteger(requestedYear) && requestedYear > 0 && (range.from || end)) {
    const from = range.from ?? Number.NEGATIVE_INFINITY;
    const to = end ?? Number.POSITIVE_INFINITY;
    if (requestedYear < from - 1 || requestedYear > to + 1) hardRejected = true;
    else if (requestedYear >= from && requestedYear <= to) {
      if (end) {
        yearFit = "closed";
        score += 60;
      } else if (context.implicitEnd) {
        // Пустая дата конца, но следующее поколение той же модели в каталоге
        // есть. Раньше такая строка брала полный балл 12 лет подряд, и Sonata
        // 2018 получала пустую NF «2.4 2008–». Но отсекать её после старта
        // преемника нельзя: в СНГ старое поколение выпускается параллельно
        // (Matiz M150 в Узбекистане до 2015 при M200 с 2005, Duster HS в
        // России до 2021), и Matiz 2013 оставался вовсе без фильтров. Поэтому
        // после преемника строка остаётся — два года с баллом «aging», дальше
        // «очень старой», — но без уверенного года: «точно» по ней не бывает.
        if (requestedYear <= context.implicitEnd) {
          yearFit = "implicit";
          score += 55;
        } else if (requestedYear <= context.implicitEnd + IMPLICIT_END_GRACE_YEARS) {
          yearFit = "overlap";
          score += 40;
        } else {
          yearFit = "outdated";
          score += 20;
        }
      } else {
        // Пустая дата конца — и «выпускается сейчас», и просто незаполненное
        // поле. Чем дальше от начала выпуска, тем вероятнее второе.
        const age = range.from ? requestedYear - range.from : 0;
        yearFit = age <= 6 ? "recent" : age <= 10 ? "aging" : "stale";
        score += age <= 6 ? 60 : age <= 10 ? 40 : 20;
      }
    } else yearFit = "tolerance";
  }
  const requestedCodes = (query.engineCodes ?? []).map(compact).filter(Boolean);
  const offeredEngine = compact(detail.code_engine);
  const engineMatched = Boolean(offeredEngine) && requestedCodes.some((code) => offeredEngine.includes(code) || code.includes(offeredEngine));
  if (requestedCodes.length && offeredEngine && !engineMatched) score -= 30;
  if (engineMatched) score += 120;

  const powertrain = detailPowertrain(detail);
  const requestedCc = Number(query.engineDisplacementCc);
  const iceRequested = Boolean(query.fuelType) || requestedCc >= 500;
  const electrifiedRequested = queryIsElectrified(query);
  // Совпавший код мотора сильнее догадки по имени: «2AR-FXE» у Camry 2013 —
  // это и есть гибрид, даже если менеджер записал машину как «бензин».
  let hybridUnconfirmed = false;
  if (!engineMatched) {
    // Электро и подключаемый гибрид не подходят машине с обычным ДВС, и
    // наоборот: у Dargo 2.0 бензин в каталоге только DAGOU PHEV — другая машина.
    if ((powertrain === "electric" || powertrain === "plugin") && iceRequested && !electrifiedRequested) hardRejected = true;
    // Обычный гибрид — тот же ДВС, а топлива «гибрид» у запроса нет: CRM шлёт
    // RX 450h, ES 300h, Corolla 1.8 Hybrid как «бензин». Жёсткий отсев терял
    // их целиком, поэтому только штраф — и без «точно» (см. strongMatch).
    else if (powertrain === "hybrid" && iceRequested && !electrifiedRequested) {
      hybridUnconfirmed = true;
      score -= 40;
    }
    if (electrifiedRequested && (powertrain === "gasoline" || powertrain === "diesel")) hardRejected = true;
  }
  const fuel = powertrain === "diesel" || powertrain === "gasoline" ? powertrain : null;
  if (query.fuelType && fuel) {
    // Совпавшее топливо — лишь подсказка при равенстве: маркер топлива есть
    // далеко не у всех строк, и крупный бонус поднимал строку просто за то,
    // что в её имени нашлось «VVT-i» или код G4xx (Captiva 2.4 LPG обходила
    // основной LE5, XRAY с HR16DE — ВАЗ-21129).
    if (fuel === query.fuelType) score += 5;
    else hardRejected = true;
  }
  // Газовая версия (LPG, CNG) — отдельная модификация, основной её не считаем.
  if (isGasDetail(detail)) score -= 10;

  const requestedKw = Number(query.enginePowerKw);
  let kwFit: SctDetailEvaluation["kwFit"] = "none";
  if (requestedKw > 0 && Number(detail.kw) > 0) {
    const difference = Math.abs(Number(detail.kw) - requestedKw);
    if (difference <= 2) { kwFit = "exact"; score += 70; }
    else if (difference <= 5) { kwFit = "close"; score += 60; }
    // У гибрида каталог пишет системную мощность (RX 450h — 220 кВт), а
    // техпаспорт — мощность ДВС (183 кВт): расхождение ничего не доказывает,
    // и штраф −40 отрезал гибрид целиком. Мощность считаем несравнимой.
    else if (powertrain === "hybrid" || powertrain === "plugin") kwFit = "none";
    else if (difference <= 12) { kwFit = "near"; score += 25; }
    else { kwFit = "far"; score -= 40; }
  }

  // Объём — самый частый различитель модификаций одного поколения.
  let ccFit: SctDetailEvaluation["ccFit"] = "none";
  const offered = detailDisplacement(detail);
  if (requestedCc >= 500 && offered) {
    const deviation = Math.abs(offered.cc - requestedCc) / requestedCc;
    const confirmed = engineMatched || kwFit === "exact" || kwFit === "close";
    if (displacementMatches(offered, requestedCc) || marketingLitres(offered, requestedCc, confirmed)) { ccFit = "exact"; score += 70; }
    // Полуторалитровый мотор не может оказаться двухлитровым: это другая
    // машина. Допуск «near» был 12 %, и 1.6 проходил за 1.8 (гибридная
    // Corolla 1798 см³ получала мотор 1ZR-FAE) — теперь 7 %: соседний литраж
    // вроде 1.5 и 1.6 ещё рядом, 1.6 и 1.8 — уже нет.
    else if (deviation <= 0.07) { ccFit = "near"; score += 20; }
    else hardRejected = true;
  } else if (requestedCc >= 500 && (engineMatched || kwFit === "exact" || kwFit === "close")) {
    // Литров в имени нет («280 T», «E 200», «V 250 CDI»), но мощность или код
    // мотора сошлись — отсутствие литров не штраф. Иначе правильная строка
    // CS55 Plus «T 133 кВт» проигрывала 70 баллов чужой «1.5 138 кВт».
    ccFit = "credited";
    score += 60;
  } else if (requestedCc >= 500 && kwFit === "none") {
    // Литров нет и мощность не с чем сравнить («xDrive 30 i» при запросе без
    // кВт): строка не подтверждена, но и не опровергнута. Без этого одна
    // старая пустая строка «3.0si» с литрами обходила все заполненные строки
    // BMW X5 на 70 баллов, и подбор отвечал «SCT не публикует фильтры».
    ccFit = "unknown";
    score += 45;
  }

  // Индекс модели («E 200», «520i», «RX 350») — это и есть модификация внутри
  // класса: строка с другим индексом — другая машина (AMG E 43 для E 200).
  const requestedIndex = requestedModelIndex(query);
  const offeredIndex = requestedIndex ? detailModelIndex(detail) : null;
  if (requestedIndex && offeredIndex) {
    if (requestedIndex === offeredIndex) score += 40;
    else hardRejected = true;
  }

  score += Math.min(0, context.modelScoreDelta ?? 0);
  return { detail, score, engineMatched, hardRejected, yearFit, ccFit, kwFit, powertrain, hybridUnconfirmed };
}

/**
 * Ярлыки категории из ответа каталога — в плоский список строк.
 *
 * Каталог написан на PHP, и список категорий приходит то массивом, то объектом
 * с числовыми ключами: как только у массива появляются пропуски в индексах
 * (0,1,2,3,4,5,6,12,13 — двойки нет), json_encode отдаёт его объектом. Обычный
 * flatMap объект не разворачивает, тот попадал в список целиком, и вызов
 * toUpperCase на нём ронял ВЕСЬ источник SCT с TypeError. Наружу это выходило
 * как «Источник временно недоступен» — неотличимо от таймаута, поэтому месяцами
 * читалось как «каталог медленный». Хватает одной лампочки в списке товаров
 * (у ламп категорий много и с пропусками), чтобы у машины пропали все фильтры.
 */
function flattenLabels(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(flattenLabels);
  if (value && typeof value === "object") return Object.values(value).flatMap(flattenLabels);
  return [];
}

/**
 * Категория по коду TecDoc (GenArtNr) — надёжнее подписей. Подгруппа каталога
 * бывает неверной: масляный SM 5085 L лежит в подгруппе «Air filter», и у Polo
 * и Jetta он показывался воздушным; SC 7072 ADB (фильтр мочевины AdBlue) — в
 * «Fuel filter», и его видели топливным даже у бензиновых UAZ Patriot и
 * Octavia 1.4 TSI; SH 4765 (гидрофильтр рулевого управления) — «Hydraulic
 * Filter» уходил в фильтры коробки.
 */
const TECDOC_CATEGORY: Record<string, ServiceFilterCategory> = {
  "00007": "oil", "00008": "air", "00009": "fuel", "00424": "cabin", "04393": "cabin", "00416": "transmission", "03843": "transmission",
};
/** Коды TecDoc, которые не фильтры для подбора: гидрофильтр ГУР, фильтр мочевины AdBlue. */
const TECDOC_SKIP = new Set(["00417", "03855", "05123"]);
const CATEGORY_PRIORITY: ServiceFilterCategory[] = ["cabin", "transmission", "oil", "air", "fuel"];

function tecdocCategory(value: unknown): ServiceFilterCategory | "skip" | null {
  const entries = Array.isArray(value) ? value : value && typeof value === "object" ? Object.values(value) : [];
  const codes = entries.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as { GenArtNr?: unknown; generic_article?: { GenArtNr?: unknown } };
    return [record.GenArtNr, record.generic_article?.GenArtNr].map((code) => String(code ?? "").trim()).filter(Boolean);
  });
  if (!codes.length) return null;
  const categories = new Set(codes.map((code) => TECDOC_CATEGORY[code]).filter(Boolean));
  const known = CATEGORY_PRIORITY.find((category) => categories.has(category));
  if (known) return known;
  return codes.some((code) => TECDOC_SKIP.has(code)) ? "skip" : null;
}

function categoryFromText(text: string): ServiceFilterCategory | "skip" | null {
  if (/GLÜHLAMPE|GLUEHLAMPE|\bBULB\b|\bLAMP\b|ЛАМП|WISCHER|WIPER|ZÜNDKERZE|SPARK PLUG/.test(text)) return "skip";
  if (/HARNSTOFF|\bUREA\b|ADBLUE|КАРБАМИД|МОЧЕВИН|LENKUNG|STEERING|РУЛЕВ/.test(text)) return "skip";
  // Каталог немецкий, и по-немецки категории подписаны у части товаров. Пока
  // читались только английские слова, такие позиции молча уходили в никуда.
  // Порядок проверок важен: «Innenraumluftfilter» — салонный, а не воздушный,
  // поэтому салон проверяется первым.
  if (/CABIN|POLLEN|INTERIOR|INNENRAUM/.test(text)) return "cabin";
  if (/TRANSMISSION|GEARBOX|HYDRAULIC FILTER|GETRIEBE|HYDRAULIKFILTER/.test(text)) return "transmission";
  if (/FUEL|KRAFTSTOFF|DIESELFILTER|BENZINFILTER/.test(text)) return "fuel";
  if (/\bAIR\b|LUFTFILTER/.test(text)) return "air";
  if (/OIL|ÖLFILTER|OELFILTER/.test(text)) return "oil";
  return null;
}

export function productCategory(link: SctProductLink): ServiceFilterCategory | null {
  // К модификации в SCT привязаны не только фильтры: лампы, щётки, свечи.
  // Лампа «Glühlampe, Innenraumleuchte» по слову Innenraum уходила в салонные
  // фильтры — у Daewoo Nexia менеджер видел лампочку 202075 как аналог SA 1301.
  const groupCode = String(link.product?.group?.code ?? "").toLowerCase();
  if (groupCode && groupCode !== "filter") return null;
  const byCode = tecdocCategory(link.product?.category);
  if (byCode) return byCode === "skip" ? null : byCode;
  // Без кода — сначала собственные категории товара, и лишь потом подгруппа и
  // название: подгруппа у части товаров неверная (см. tecdocCategory).
  const upper = (values: unknown[]) => values.flatMap(flattenLabels).map((value) => value.toUpperCase()).join(" · ");
  const own = categoryFromText(upper([link.product?.cats]));
  if (own) return own === "skip" ? null : own;
  const rest = categoryFromText(upper([link.product?.subgroup?.name ?? "", link.product?.name ?? ""]));
  return rest === "skip" ? null : rest;
}

/**
 * Когда модификация не определена однозначно, каталог отдаёт артикулы
 * нескольких вариантов сразу. Раньше они сваливались в одну кучу с общей
 * подписью «подбор по модели», и механик видел, скажем, семнадцать масляных
 * фильтров без единой подсказки, какой из них его. Теперь у каждого артикула
 * написано, из какой он модификации — выбрать можно по мотору на капоте.
 */
function mapProducts(
  links: SctProductLink[],
  exact: boolean,
  modificationOf: Map<number, string> = new Map(),
): ServiceFilterRecommendations {
  const filters = EMPTY_FILTERS();
  for (const link of links) {
    // Артикул тоже приводим к строке: каталог отдаёт его числом, когда в коде
    // одни цифры, и тогда trim падал бы так же, как падал toUpperCase.
    const partNumber = String(link.product?.code_name ?? "").trim();
    const category = productCategory(link);
    if (!partNumber || !category) continue;
    const modification = modificationOf.get(Number(link.id_cat_model_type ?? 0));
    filters[category].push({
      partNumber,
      // Прямая карточка артикула: механик открывает именно этот фильтр, а не
      // главную каталога, где его ещё надо искать.
      url: link.product?.id ? `${SCT_BASE_URL}/product/${link.product.id}` : `${SCT_BASE_URL}/`,
      source: exact
        ? `${SCT_SOURCE} · точная применимость`
        : modification
          ? `${SCT_SOURCE} · модификация «${modification}»`
          : `${SCT_SOURCE} · подбор по модели`,
      confidence: exact ? "exact" : "catalog",
    });
  }
  for (const category of Object.keys(filters) as ServiceFilterCategory[]) {
    filters[category] = [...new Map(filters[category].map((item: OilFilterRecommendation) => [item.partNumber, item])).values()];
  }
  return filters;
}

const hasAnyFilter = (links: SctProductLink[]) => links.some((link) => String(link.product?.code_name ?? "").trim() && productCategory(link));

export type SctFilterLookupResult = {
  filters: ServiceFilterRecommendations;
  source: { id: "sct"; label: typeof SCT_SOURCE; url: string; ok: boolean; note: string };
  /**
   * Модификация, которую опознал каталог. Фильтровые каталоги находят машину
   * точнее справочников масла: они знают код мотора там, где справочник масла
   * не знает саму модель (корейский и китайский внутренний рынок). Этот код —
   * ключ к справочнику «двигатель → масло», поэтому его нужно отдавать наружу,
   * а не оставлять внутри подбора фильтров.
   */
  identity?: { engineCode?: string; engineVolumeCc?: number; powerKw?: number; fuelType?: "gasoline" | "diesel"; exact: boolean } | null;
};

function emptyResult(note: string): SctFilterLookupResult {
  return { filters: EMPTY_FILTERS(), source: { id: "sct", label: SCT_SOURCE, url: SCT_BASE_URL, ok: false, note }, identity: null };
}

/**
 * Списки каталога — с одной пересдачей.
 *
 * Марки и модели тянулись голым await: единичный обрыв связи на этих двух
 * шагах ронял весь источник, хотя перебор модификаций и товаров ниже уже
 * защищён. Каталог изредка проседает на несколько секунд, и тогда машина
 * оставалась без фильтров на ровном месте. Повтор один: если каталог лежит,
 * второй заход только съест бюджет остальных источников.
 */
async function retryOnce<T>(load: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await load();
  } catch {
    return await load().catch(() => fallback);
  }
}

/**
 * Поиск в каталоге SCT по номеру: OEM-номер с снятого фильтра («26300-35505»),
 * артикул другого бренда («W 811/80», «C-28110») или свой («SM 121»). Это тот
 * же поиск, что во вкладке «Search by Part Number» на sct-catalogue.de: каталог
 * говорит, по чему нашёл (OEM, кросс, свой код) и чей это OEM.
 *
 * Нужен для машин, которых в дереве «марка → модель → мотор» нет: китайская
 * сборка, редкие модификации. Механик снимает фильтр, менеджер вбивает номер —
 * и получает артикул SCT, который лежит на складе.
 */
export type SctNumberMatch = {
  article: string;
  name: string;
  category: ServiceFilterCategory | null;
  /** По чему нашлось: свой код, OEM/кросс или аналог. */
  matchType: "product_code" | "oem_ref" | "analog" | "other";
  matchedRef: string;
  matchedBrand: string;
  /** Совпавший номер — заводской (OEM), а не кросс стороннего бренда. */
  oem: boolean;
  /** Чем каталог заменил этот артикул (устаревшие коды). */
  replacedBy: string[];
  url: string;
};

type SctSearchProduct = {
  id?: number; code?: string; code_name?: string; name?: string; cats?: unknown; subgroup?: { name?: string }; category?: unknown;
  matchType?: string; matchedRef?: string; matchedBrand?: string; matchedIsOem?: boolean;
  replaced_by?: Array<{ replacement_code_name?: string }>;
};

export function normalizeSearchNumber(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 40);
}

export async function sctSearchByNumber(number: string): Promise<SctNumberMatch[]> {
  const query = normalizeSearchNumber(number);
  if (query.length < 3) return [];
  const payload = await cachedJson<{ products?: SctSearchProduct[] }>(
    `search:${query.toUpperCase()}`,
    `/productsSearch?query=${encodeURIComponent(query)}&limit=20`,
    FITMENT_TTL_MS,
  );
  return (payload.products ?? [])
    .filter((product) => product.code_name)
    .map((product): SctNumberMatch => {
      const matchType: SctNumberMatch["matchType"] = product.matchType === "product_code" || product.matchType === "oem_ref" || product.matchType === "analog"
        ? product.matchType : "other";
      return {
        article: String(product.code_name),
        name: String(product.name ?? ""),
        category: productCategory({ product: { code_name: product.code_name, name: product.name, cats: product.cats, subgroup: product.subgroup, category: product.category } }),
        matchType,
        matchedRef: String(product.matchedRef ?? ""),
        matchedBrand: String(product.matchedBrand ?? ""),
        oem: Boolean(product.matchedIsOem),
        replacedBy: (product.replaced_by ?? []).map((entry) => String(entry.replacement_code_name ?? "")).filter(Boolean),
        url: `${SCT_BASE_URL}/product/${product.id ?? ""}`,
      };
    })
    // Только фильтры: каталог SCT — это ещё колодки и свечи.
    .filter((match) => match.category !== null);
}

/** score — с учётом скидки синониму, rawScore — насколько само имя похоже на запрос. */
type RankedModel = { model: SctModel; score: number; rawScore: number };

/**
 * Модели марки, похожие на запрос, лучшие — первыми. Синоним другого рынка
 * получает скидку 15 баллов: своё имя с номером поколения («TEANA II») должно
 * побеждать синоним, совпавший целиком («ALTIMA»), — раньше скидка была 3, и
 * в Teana подмешивалась Altima.
 */
export function rankSctModels(models: SctModel[], query: FilterLookupQuery, names: CatalogModelCandidate[], options: SctModelScoreOptions = {}): RankedModel[] {
  const best = new Map<number, RankedModel>();
  for (const { name, kind } of names) {
    for (const model of models) {
      const score = scoreSctModel(model, { ...query, model: name }, options);
      if (score < 70) continue;
      const adjusted = score - (kind === "alias" ? 15 : kind === "class" ? 2 : 0);
      const current = best.get(model.id);
      if (!current || current.score < adjusted) best.set(model.id, { model, score: adjusted, rawScore: score });
    }
  }
  return [...best.values()].sort((left, right) => right.score - left.score || Number(right.model.tc_modnr ?? 0) - Number(left.model.tc_modnr ?? 0));
}

/** Семейство модели для поиска следующего поколения: «SONATA V (NF)» и «SONATA VI (YF)» — одно семейство «SONATA». */
function modelFamily(model: SctModel): string {
  const tokens = modelTokens(parseSctModelName(model.name || model.name_de || "").base);
  return tokens.filter((token, index) => index === 0 || !(GENERATION_TOKEN.test(token) || PRIMARY_BODY.has(token))).join(" ");
}

type LoadedModel = RankedModel & { details: SctVehicleDetail[]; family: string; codes: string[]; start: number | null };
/** modelScore — насколько само имя модели похоже на запрос (без скидки синониму). */
type Candidate = SctDetailEvaluation & { modelId: number; modelScore: number };

/**
 * Начало следующего поколения той же модели — неявный конец строки без даты
 * окончания. Следующее — то же семейство имени, начатое позже этой строки, с
 * другими кодами кузова (дубли одного поколения делят коды и концом не
 * считаются; кузов-соседа вроде «3 Convertible» к «3» семейство не относит).
 */
function implicitEndOf(detail: SctVehicleDetail, owner: LoadedModel, loaded: LoadedModel[]): number | null {
  if (detail.date_end) return null;
  const from = detailYearRange(detail).from;
  if (!from || !owner.codes.length) return null;
  let end: number | null = null;
  for (const other of loaded) {
    if (other === owner || other.family !== owner.family || !other.start || other.start < from + 1 || !other.codes.length) continue;
    if (other.codes.some((code) => owner.codes.includes(code))) continue;
    end = end === null ? other.start : Math.min(end, other.start);
  }
  return end;
}

/**
 * Код мотора и его семейство. Каталог пишет один мотор в разных исполнениях
 * разными кодами: «M 276.825» и «M 276.821» — это M276, «N20 B20 D» и «N20 B20
 * B» — N20B20, «F4R 403» и «F4R 410» — F4R. Сравнение строк целиком делало их
 * «разными моторами»: GLE 400 терял «точно», а BMW 320i F30 — код мотора для
 * подбора масла. Псевдокод без цифр («Theta II», «Gamma») — имя серии, а не
 * код, и за код не считается: Sorento XM с «G4KE» рядом с «Theta II» терял
 * «точно» на ровном месте.
 */
type EngineCode = { key: string; family: string; familyLabel: string };
function engineCodeOf(raw: string | undefined): EngineCode | null {
  const value = String(raw ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  const key = compact(value);
  if (!key || (!/\d/.test(key) && key.length >= 5)) return null;
  const mercedes = value.match(/^(O?M) ?(\d{3})[. ]\d{2,3}$/);
  if (mercedes) return { key, family: `${mercedes[1]}${mercedes[2]}`, familyLabel: `${mercedes[1]} ${mercedes[2]}` };
  const bmw = value.match(/^([A-Z]\d{2}) ?([A-Z]\d{2}) ?[A-Z]{1,2}\d?$/);
  if (bmw) return { key, family: `${bmw[1]}${bmw[2]}`, familyLabel: `${bmw[1]} ${bmw[2]}` };
  // Renault и родня: «K4M 616», «H4M 438», «K9K 872» — база и номер исполнения.
  const indexed = value.match(/^([A-Z0-9]{3,4}) (\d{3})$/);
  if (indexed && /[A-Z]/.test(indexed[1]) && /\d/.test(indexed[1])) return { key, family: indexed[1], familyLabel: indexed[1] };
  return { key, family: key, familyLabel: value };
}

/** Код мотора так, как его ищет справочник масла: как в каталоге, пробелы — дефисом. */
const displayEngineCode = (value: string | undefined) => String(value ?? "").trim().toUpperCase().replace(/\s+/g, "-");

/** Мощность двух строк расходится больше допуска (если известна у обеих). */
function kwApart(left: SctVehicleDetail, right: SctVehicleDetail, tolerance: number): boolean {
  const leftKw = Number(left.kw);
  const rightKw = Number(right.kw);
  return leftKw > 0 && rightKw > 0 && Math.abs(leftKw - rightKw) > tolerance;
}

/**
 * Две модификации — разные моторы: разные семейства кодов, а в одном
 * семействе или без кода — разная мощность или объём. Тот же код — тот же
 * мотор; его исполнения на разной мощности сверяются по артикулам (см.
 * variantConflict в подборе).
 */
function differentEngine(left: SctDetailEvaluation, right: SctDetailEvaluation): boolean {
  const leftCode = engineCodeOf(left.detail.code_engine);
  const rightCode = engineCodeOf(right.detail.code_engine);
  if (leftCode && rightCode) {
    if (leftCode.key === rightCode.key) return false;
    if (leftCode.family !== rightCode.family) return true;
  }
  if (kwApart(left.detail, right.detail, 5)) return true;
  const leftCc = detailDisplacement(left.detail);
  const rightCc = detailDisplacement(right.detail);
  if (leftCc && rightCc && !displacementMatches(leftCc, rightCc.cc)) return true;
  return false;
}

/**
 * Тот же мотор для добора фильтров: код (или его семейство при близкой
 * мощности), а без кода — объём и мощность из имени. requestedCc — объём из
 * запроса вместо объёма строки, когда у неё нет ни кода, ни литров: у CS35
 * Plus «280 T» масляного нет, а SM 148 лежит у «1.4 TGDI [JL473ZQ9] 110 кВт»
 * — тот же мотор 1.4 T, но сверить его было не по чему. Такая сверка слабее,
 * поэтому и допуск по мощности шире (±8 кВт), и позиция помечается «сверить».
 */
function sameEngine(left: SctVehicleDetail, right: SctVehicleDetail, requestedCc?: number): boolean {
  const leftCode = engineCodeOf(left.code_engine);
  const rightCode = engineCodeOf(right.code_engine);
  const tolerance = requestedCc ? 8 : 5;
  if (leftCode && rightCode) {
    if (leftCode.key === rightCode.key) return true;
    return leftCode.family === rightCode.family && !kwApart(left, right, tolerance);
  }
  // Поля ccm/cc каталог не отдаёт ни у одной модификации, поэтому добор «по
  // объёму» через них не срабатывал никогда (Tiggo 7 Pro без воздушного, хотя
  // SB 2197 лежит у соседней строки 1.5 без кода мотора). Объём — из имени.
  const leftCc = detailDisplacement(left) ?? (requestedCc ? { cc: requestedCc, coarse: false } : null);
  const rightCc = detailDisplacement(right);
  if (!leftCc || !rightCc || !displacementMatches(rightCc, leftCc.cc)) return false;
  if (kwApart(left, right, tolerance)) return false;
  const leftFuel = detailPowertrain(left);
  const rightFuel = detailPowertrain(right);
  return !leftFuel || !rightFuel || leftFuel === rightFuel;
}

/**
 * Дубль строки в той же модели: тот же мотор (код, а без кода — литры), та же
 * мощность (±2 кВт) и тот же старт выпуска (±1 год). Каталог сводит данные из
 * двух источников, и у одного дата конца заполнена, а у другого — нет.
 */
function duplicateRow(left: SctVehicleDetail, right: SctVehicleDetail): boolean {
  const leftCode = engineCodeOf(left.code_engine);
  const rightCode = engineCodeOf(right.code_engine);
  if (leftCode && rightCode && leftCode.key !== rightCode.key) return false;
  if (!leftCode || !rightCode) {
    const leftCc = detailDisplacement(left);
    const rightCc = detailDisplacement(right);
    if (!leftCc || !rightCc || !displacementMatches(leftCc, rightCc.cc)) return false;
  }
  if (!(Number(left.kw) > 0 && Number(right.kw) > 0) || kwApart(left, right, 2)) return false;
  const leftPowertrain = detailPowertrain(left);
  const rightPowertrain = detailPowertrain(right);
  return !leftPowertrain || !rightPowertrain || leftPowertrain === rightPowertrain;
}

/**
 * Конец выпуска открытой строки по её дублю с датой конца. У Accent RB седана
 * «1.6 G4FC 90 кВт 2010–» есть дубль «1.6 G4FC 91 кВт 2010–2017»: открытая
 * строка — незаполненное поле, а не «выпускается до сих пор». Без этого запас
 * к неявному концу (два года после старта Accent HC в 2018) снова отдавал
 * Accent 2019 старому RB с его воздушным SB 2270.
 */
function duplicateEndOf(detail: SctVehicleDetail, owner: LoadedModel): number | null {
  if (detail.date_end) return null;
  const from = detailYearRange(detail).from;
  if (!from) return null;
  let end: number | null = null;
  for (const other of owner.details) {
    if (other === detail || !other.date_end) continue;
    const range = detailYearRange(other);
    if (!range.from || !range.to || Math.abs(range.from - from) > 1 || range.to < from) continue;
    if (duplicateRow(detail, other)) end = end === null ? range.to : Math.max(end, range.to);
  }
  return end;
}

/** Год сошёлся уверенно: явный диапазон, до следующего поколения или открытый не старше 10 лет. */
const yearConfident = (evaluation: SctDetailEvaluation) => ["closed", "recent", "aging", "implicit"].includes(evaluation.yearFit ?? "none");

/**
 * «Точно» — только когда модификация опознана без догадок: совпал код мотора,
 * или сошлись все признаки сразу — год в диапазоне выпуска (явном, свежем или
 * до следующего поколения), объём и мощность (±2 кВт). Ложное «точно» опасно
 * вдвойне: код мотора уходит в подбор масла, и повторный запрос с кодом от
 * MANN не делается (Prado 2.7 бензин получал «точно» дизельный 1GD-FTV).
 * Гибрид у машины, записанной как обычная, «точно» не даёт: запрос не говорит,
 * гибрид ли это на самом деле.
 */
function strongMatch(evaluation: SctDetailEvaluation, query: FilterLookupQuery): boolean {
  if (evaluation.engineMatched) return true;
  if (evaluation.hybridUnconfirmed) return false;
  const hasYear = Number.isInteger(Number(query.year)) && Number(query.year) > 0;
  const hasCc = Number(query.engineDisplacementCc) >= 500;
  const hasKw = Number(query.enginePowerKw) > 0;
  if (!hasYear || (!hasCc && !hasKw)) return false;
  if (!yearConfident(evaluation)) return false;
  if (hasCc && evaluation.ccFit !== "exact" && evaluation.ccFit !== "credited") return false;
  if (hasKw && evaluation.kwFit !== "exact") return false;
  return true;
}

/**
 * Каталог держит каждое поколение и кузов отдельной моделью: у Corolla это
 * сорок одна строка, у Sprinter — 36, у BMW 3 — 31. Год выпуска знают только
 * модификации, поэтому смотрим их у всех подходящих по имени моделей (волнами,
 * чтобы не заваливать каталог), а не останавливаемся на первой «хорошей»
 * строке: раньше перебор обрывался на 130 баллах, и правильное поколение
 * (Solaris седан, Sonata LF, Accent HC) до разбора не доходило вовсе.
 */
const WAVE_SIZE = 6;
const MAX_POOL_MODELS = 48;
/** Модели в пределах 20 баллов от лучшего имени: своё имя, поколения, кузова и синонимы (−15). */
const MODEL_POOL_WINDOW = 20;
/** Модификации с артикулами ищутся среди строк не дальше 45 баллов от лучшей. */
const FILLED_WINDOW = 45;
const MAX_PRODUCT_LOADS = 12;
/**
 * Товары грузятся порциями, лучшие строки — первыми: чаще всего заполненная
 * строка среди первых четырёх, и остальные нужны, только если выдача не точная.
 */
const PRODUCT_BATCH = 4;
/**
 * Старое поколение после преемника (20 баллов за год) против строки с годом
 * в диапазоне (60): при прочих равных разница как раз 40.
 */
const PARALLEL_WINDOW = 40;
/**
 * Бюджет времени от входа в функцию. Адаптер SCT в подборе обрывается на 12 с
 * (FILTER_ADAPTER_TIMEOUT_MS), и тогда теряется весь ответ — «Источник
 * временно недоступен». Раньше дедлайн (8 с) считался после марок и моделей и
 * проверялся только между волнами, а товары и добор шли без него, по 9 с на
 * запрос. Теперь: после 7 с новые волны, порции товаров и добор не начинаются,
 * а к 10,5 с всё, что не пришло, считается неответом.
 */
const SEARCH_BUDGET_MS = 7_000;
const HARD_BUDGET_MS = 10_500;
/** Одновременных запросов к sct-catalogue.de на один подбор — не больше. */
const MAX_PARALLEL_REQUESTS = 6;

/** Очередь запросов: не больше limit одновременно; освободившееся место передаётся следующему. */
function requestLimiter(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function limited<T>(task: () => Promise<T>): Promise<T> {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

/** Двум строкам в какой-то категории нужны совсем разные артикулы (ни одного общего). */
function partsDisagree(left: SctProductLink[], right: SctProductLink[]): boolean {
  const leftParts = mapProducts(left, false);
  const rightParts = mapProducts(right, false);
  return (Object.keys(leftParts) as ServiceFilterCategory[]).some((category) => {
    const own = new Set(leftParts[category].map((item) => item.partNumber));
    const other = rightParts[category].map((item) => item.partNumber);
    return own.size > 0 && other.length > 0 && !other.some((part) => own.has(part));
  });
}

/** Ответ к сроку или запасное значение; таймер снимается, чтобы не держать процесс. */
function beforeDeadline<T>(promise: Promise<T>, deadline: number, fallback: T): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.resolve(fallback);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), left);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function lookupSctFilterResult(rawQuery: FilterLookupQuery): Promise<SctFilterLookupResult> {
  if (!rawQuery.make || !rawQuery.model) return emptyResult("Недостаточно данных: нужны марка и модель");
  const startedAt = Date.now();
  const softDeadline = startedAt + SEARCH_BUDGET_MS;
  const hardDeadline = startedAt + HARD_BUDGET_MS;
  const limited = requestLimiter(MAX_PARALLEL_REQUESTS);
  // Запрос к каталогу — через общую очередь подбора и не дольше жёсткого
  // срока: что не пришло к нему, считается неответом, а не «пусто».
  const timely = <T>(load: () => Promise<T>, fallback: T): Promise<T> => {
    if (Date.now() >= hardDeadline) return Promise.resolve(fallback);
    const task = limited(() => (Date.now() >= hardDeadline ? Promise.resolve(fallback) : load())).catch(() => fallback);
    return beforeDeadline(task, hardDeadline, fallback);
  };
  // Марка — к канону: «УАЗ», «Мерседес», «Лада» кириллицей. Иначе синонимы
  // моделей (УАЗ 3909 → 452), индекс модели («Мерседес E 200» против AMG E 43)
  // и приставка марки в имени модели по кириллической марке не срабатывали.
  const query: FilterLookupQuery = { ...rawQuery, make: resolveBrand(rawQuery.make)?.make ?? rawQuery.make };
  const brands = await retryOnce(() => sctBrands(), [] as SctBrand[]);
  if (!brands.length) return emptyResult("Каталог SCT не ответил списком марок");
  const catalogBrands = findSctBrands(brands, query.make);
  if (!catalogBrands.length) return emptyResult("Марка не найдена в каталоге SCT");

  // Имя модели в каталоге бывает экспортным: Grand Starex опубликован как
  // H-1, Solaris — как Accent. Своё имя и синонимы ищутся все вместе: раньше
  // побеждало первое имя, давшее хоть одну модель, и у Caldina 1999 года
  // подбор упирался в «Carina E» 1992–1997 (первый синоним), а до «Avensis»
  // (второй) не доходил — модификации по году не сходились, и SCT молчал.
  const names = catalogModelCandidateKinds(query.make ?? "", query.model ?? "");
  let brand = catalogBrands[0];
  let ranked: RankedModel[] = [];
  // Марку выбирает совпадение по ОСНОВНОМУ имени модели; немецкое имя — запас.
  // У GM две марки, и в CHEVROLET седан Aveo T250 назван по-немецки «AVEO /
  // GENTRA», а настоящая Gentra лежит в DAEWOO/CHEVROLET (GM) под своим именем:
  // останавливаться на первой марке с любым совпадением нельзя.
  let fallback: { brand: SctBrand; ranked: RankedModel[] } | null = null;
  for (const candidateBrand of catalogBrands) {
    // Следующая марка-кандидат — только пока есть время: списки моделей идут
    // без очереди, и перебор марок не должен съесть бюджет модификаций.
    if (candidateBrand !== catalogBrands[0] && Date.now() > softDeadline) break;
    const [passenger, commercial] = await Promise.all([
      retryOnce(() => sctModels(candidateBrand.id), [] as SctModel[]),
      sctCommercialModels(candidateBrand.id).catch(() => [] as SctModel[]),
    ]);
    const known = new Set(passenger.map((model) => model.id));
    const models = [...passenger, ...commercial.filter((model) => !known.has(model.id))];
    const found = rankSctModels(models, query, names);
    if (!found.length) continue;
    if (rankSctModels(models, query, names, { primaryNameOnly: true }).length) {
      ranked = found;
      brand = candidateBrand;
      break;
    }
    fallback = fallback ?? { brand: candidateBrand, ranked: found };
  }
  if (!ranked.length && fallback) ({ brand, ranked } = fallback);
  if (!ranked.length) return emptyResult("Модель не найдена в каталоге SCT");

  const pool = ranked.filter((candidate) => Math.min(ranked[0].score, 100) - candidate.score <= MODEL_POOL_WINDOW).slice(0, MAX_POOL_MODELS);
  const loaded: LoadedModel[] = [];
  // Перебор можно закончить раньше — каждая волна это ещё шесть запросов к
  // каталогу, а у Corolla и Sprinter моделей под пятьдесят:
  //  - код мотора из запроса уже совпал со строкой, чей год в явном диапазоне;
  //  - строка опознана по всем признакам (год в диапазоне, объём, мощность
  //    ±2 кВт), а оставшиеся модели по имени хуже её модели на 10 баллов и
  //    больше (другой кузов, синоним): их строки не обойдут её и не станут
  //    соперником — соперник ближе 10 баллов.
  const settled = (nextModelScore: number) => loaded.some((owner) => owner.details.some((detail) => {
    const evaluation = evaluateSctDetail(detail, query, {
      implicitEnd: implicitEndOf(detail, owner, loaded),
      knownEnd: duplicateEndOf(detail, owner),
      modelScoreDelta: owner.score - ranked[0].score,
    });
    if (evaluation.hardRejected) return false;
    if (evaluation.engineMatched && evaluation.yearFit === "closed") return true;
    return owner.score - nextModelScore >= 10 && evaluation.kwFit === "exact" && (evaluation.yearFit === "closed" || evaluation.yearFit === "recent")
      && strongMatch(evaluation, query);
  }));
  // Поколения, до которых перебор не дошёл по времени: «не найдено» тогда —
  // не ответ каталога, а нехватка времени, и менеджеру надо так и сказать.
  let unexplored = false;
  for (let offset = 0; offset < pool.length; offset += WAVE_SIZE) {
    if (offset > 0 && settled(pool[offset].score)) break;
    if (offset > 0 && Date.now() > softDeadline) {
      unexplored = true;
      break;
    }
    const slice = pool.slice(offset, offset + WAVE_SIZE);
    const groups = await Promise.all(slice.map((candidate) => timely(() => sctVehicleDetails(brand.id, candidate.model.id), null as SctVehicleDetail[] | null)));
    groups.forEach((details, index) => {
      if (!details) return;
      const starts = details.map((detail) => detailYearRange(detail).from).filter((year): year is number => Boolean(year));
      loaded.push({
        ...slice[index],
        details,
        family: modelFamily(slice[index].model),
        codes: parseSctModelName(slice[index].model.name || slice[index].model.name_de || "").codes.map((code) => code.replace(/\s+/g, "")),
        start: starts.length ? Math.min(...starts) : null,
      });
    });
  }

  // Нижний порог: строка с отрицательным баллом — чужая машина, и в выдачу
  // она не попадает никогда (JAC JS4 получал электрический e-JS4 с −40).
  // Порог 50 — только когда запросу есть чем различать строки (объём, кВт или
  // код мотора). Без них строка модели, которая выпускается одним поколением
  // десятилетиями (Niva, Matiz, Cobalt, Patriot), набирает лишь 20–45 за год
  // и топливо, и порог 50 отрезал её всегда: «марка, модель, год» из VIN
  // узбекских и российских машин давали «модификация не найдена».
  const hasYear = Number.isInteger(Number(query.year)) && Number(query.year) > 0;
  const discriminated = Number(query.engineDisplacementCc) >= 500 || Number(query.enginePowerKw) > 0 || Boolean(query.engineCodes?.some((code) => compact(code)));
  const minScore = !hasYear ? 0 : discriminated ? 50 : 1;
  const scored: Candidate[] = loaded
    .flatMap((owner) => owner.details.map((detail) => ({
      ...evaluateSctDetail(detail, query, {
        implicitEnd: implicitEndOf(detail, owner, loaded),
        knownEnd: duplicateEndOf(detail, owner),
        modelScoreDelta: owner.score - ranked[0].score,
      }),
      modelId: owner.model.id,
      modelScore: owner.rawScore,
    })))
    .filter((evaluation) => !evaluation.hardRejected);
  // Прошлое поколение после старта преемника («overlap», «outdated»)
  // остаётся кандидатом, только если преемник этот мотор тоже знает или строки
  // на этот год у преемника нет вовсе. Matiz 2013: M200 закончился в 2010 —
  // остаётся узбекский M150. Matiz 2010: у M200 тот же F8CV — оба варианта.
  // Pajero Sport 2009–2012 на 100 кВт: у Sport II только 4D56-HP на 131 кВт,
  // и старый Sport I «4D56-T 98 кВт 2003–» по мощности обходил его — хотя это
  // уже другая машина, и в выдачу шли фильтры Sport I.
  const ownerById = new Map(loaded.map((owner) => [owner.model.id, owner]));
  const superseded = (evaluation: Candidate) => {
    const owner = ownerById.get(evaluation.modelId);
    if (!afterSuccessor(evaluation) || !owner) return false;
    const from = detailYearRange(evaluation.detail).from ?? 0;
    const successors = scored.filter((other) => {
      const successor = ownerById.get(other.modelId);
      return Boolean(successor && successor !== owner && successor.family === owner.family && successor.start && successor.start >= from + 1
        && successor.codes.length && !successor.codes.some((code) => owner.codes.includes(code)) && !afterSuccessor(other));
    });
    return successors.length > 0 && !successors.some((other) => sameEngine(evaluation.detail, other.detail));
  };
  const admitted = scored.filter((evaluation) => evaluation.score >= minScore && !superseded(evaluation));
  // Газовая версия (LPG, CNG) у машины на бензине — не кандидат, не соперник
  // и не голос в сверке кода мотора: у Spark M300 строка «1.2 LPG [LMU]»
  // рядом с «1.2 [B12D1]» снимала и «точно», и код B12D1. Если, кроме газовых,
  // строк нет — берём их: фильтры у газовой версии те же.
  const plain = queryMentionsGas(query) ? admitted : admitted.filter((evaluation) => !isGasDetail(evaluation.detail));
  const evaluations = (plain.length ? plain : admitted)
    .sort((left, right) => right.score - left.score
      || Number(right.yearFit === "closed") - Number(left.yearFit === "closed")
      || Number(Boolean(compact(right.detail.code_engine))) - Number(Boolean(compact(left.detail.code_engine))));
  if (!evaluations.length) {
    return emptyResult(unexplored
      ? "Каталог SCT отвечал медленно, просмотрены не все поколения: повторите подбор"
      : "Подходящая модификация не найдена: уточните год, двигатель или топливо");
  }

  // Около 10 % модификаций в каталоге — без единого артикула, и пустая строка
  // с тем же баллом вытесняла заполненную: Solaris RB, Sonata LF, Santa Fe
  // выходили «SCT не публикует фильтры», хотя фильтры в соседней строке того
  // же мотора были. Поэтому выбирают только из заполненных строк. Товары
  // грузятся порциями, от лучших строк к худшим, пока не найдётся заполненная;
  // остальные — только если они нужны выдаче (см. ниже).
  const topScore = evaluations[0].score;
  const probed = evaluations.filter((evaluation) => topScore - evaluation.score <= FILLED_WINDOW).slice(0, MAX_PRODUCT_LOADS);
  const links = new Map<number, SctProductLink[] | null>();
  const ensureProducts = async (batch: Candidate[]) => {
    const missing = batch.filter((evaluation) => !links.has(evaluation.detail.id));
    const answers = await Promise.all(missing.map((evaluation) => timely(() => sctProducts(evaluation.detail.id), null as SctProductLink[] | null)));
    missing.forEach((evaluation, index) => links.set(evaluation.detail.id, answers[index]));
  };
  const isFilled = (evaluation: Candidate) => hasAnyFilter(links.get(evaluation.detail.id) ?? []);
  /** Товары строки не пришли к сроку или не запрашивались: неизвестно, пустая ли она. */
  const unanswered = (evaluation: Candidate) => (links.get(evaluation.detail.id) ?? null) === null;
  let best: Candidate | undefined;
  for (let cursor = 0; cursor < probed.length && !best; cursor += PRODUCT_BATCH) {
    if (cursor > 0 && Date.now() > softDeadline) break;
    await ensureProducts(probed.slice(cursor, cursor + PRODUCT_BATCH));
    best = probed.slice(0, cursor + PRODUCT_BATCH).find(isFilled);
  }

  // Соперник — строка почти с тем же баллом (меньше 10: мощность «±2» против
  // «±5» кВт — уже различитель) и другим мотором, которая сама подходит так же
  // уверенно. Есть ли у неё артикулы — неважно: выбор между ними — догадка, а
  // не опознание. Раньше пустая строка мешала «точно», только если была выше
  // на 5 баллов, и Elantra 2012 без кВт получала «точно» G4FG 94 кВт рядом с
  // пустой равноценной «1.6 103 кВт».
  const rivalOf = (anchor: Candidate) => (other: Candidate) => other !== anchor && anchor.score - other.score < 10
    && differentEngine(anchor, other) && strongMatch(other, query);

  if (!best) {
    const top = evaluations[0];
    // Строка опознана уверенно, но пустая: код мотора ещё пригодится подбору
    // масла, а «точно» не ставим — пусть подбор повторит запрос с кодом MANN.
    const confident = strongMatch(top, query) && !evaluations.some(rivalOf(top));
    const code = engineCodeOf(top.detail.code_engine) ? displayEngineCode(top.detail.code_engine) : "";
    return {
      ...emptyResult(probed.some(unanswered)
        ? "Каталог SCT не отдал артикулы части модификаций: повторите подбор"
        : "Для этой модификации SCT не публикует фильтры"),
      identity: confident
        ? { engineCode: code || undefined, fuelType: detailFuel(top.detail) ?? undefined, engineVolumeCc: detailDisplacementCc(top.detail) ?? undefined, powerKw: Number(top.detail.kw) || undefined, exact: false }
        : null,
    };
  }
  const chosen = best;

  const modelCodesById = new Map(loaded.map((owner) => [owner.model.id, owner.codes]));
  // То же поколение и кузов: та же модель каталога или модель-дубль с теми же
  // кодами кузова. X-Trail T31 и T30 делят мотор QR25DE, но воздушный у них
  // разный — точная выдача не должна склеивать поколения.
  const bestCodes = modelCodesById.get(chosen.modelId) ?? [];
  const sameGeneration = (modelId: number) => modelId === chosen.modelId
    || Boolean(bestCodes.length && (modelCodesById.get(modelId) ?? []).some((code) => bestCodes.includes(code)));
  const rival = evaluations.some(rivalOf(chosen));
  // Строка того же поколения, которую нечем проверить (литров в имени нет, а
  // мощность в запросе не задана: у CS55 Plus «290T» и «T» рядом с «1.5»), —
  // тоже соперник: без кВт неизвестно, какой из моторов стоит в машине.
  const rivalUnknown = evaluations.some((other) => other !== chosen && other.ccFit === "unknown" && sameGeneration(other.modelId)
    && yearConfident(other) && chosen.score - other.score <= 30 && differentEngine(chosen, other));
  // Прошлое поколение с тем же мотором, которое по году уже «после преемника»
  // (Matiz M150 рядом с M200), в СНГ могло выпускаться параллельно: для Matiz
  // 2010 это и есть узбекская машина. Если у него есть артикулы, выбор между
  // поколениями — догадка: «точно» снимаем и показываем оба варианта.
  const parallelCandidates = afterSuccessor(chosen) ? [] : evaluations
    .filter((other) => afterSuccessor(other) && !sameGeneration(other.modelId)
      && chosen.score - other.score <= PARALLEL_WINDOW && sameEngine(chosen.detail, other.detail))
    .slice(0, PRODUCT_BATCH);
  if (parallelCandidates.length && Date.now() <= softDeadline) await ensureProducts(parallelCandidates);
  const parallel = parallelCandidates.filter(isFilled);
  const parallelUnknown = parallelCandidates.some(unanswered);
  // Тот же код на другой мощности — исполнение того же мотора. Обычно артикулы
  // у них одни (2AZ-FE на 112 и 123 кВт), и «точно» остаётся. Но бывает, что
  // исполнению нужен другой фильтр: у Duster «F4R 403» на 98 кВт воздушный
  // SB 678, на 105 кВт — SB 2328. Без мощности в запросе это уже догадка.
  const variants = probed.filter((other) => other !== chosen && chosen.score - other.score < 10
    && !differentEngine(chosen, other) && kwApart(chosen.detail, other.detail, 5) && strongMatch(other, query));
  if (variants.length && Date.now() <= softDeadline) await ensureProducts(variants);
  const variantConflict = variants.some((other) => isFilled(other) && partsDisagree(links.get(chosen.detail.id) ?? [], links.get(other.detail.id) ?? []));
  // Модель из запасного совпадения (70 баллов: «Tiggo 7 Pro» → «TIGGO 7»)
  // точной не бывает — это другая машина, а не та же под другим именем.
  const exact = strongMatch(chosen, query) && chosen.modelScore >= 80 && !rival && !rivalUnknown && !parallel.length && !parallelUnknown && !variantConflict;
  const wanted = probed.filter((other) => (exact
    ? chosen.score - other.score <= 10 && sameGeneration(other.modelId) && !differentEngine(chosen, other)
    : chosen.score - other.score <= 30));
  if (Date.now() <= softDeadline) await ensureProducts(wanted);
  const selected = wanted.filter(isFilled).slice(0, exact ? 3 : 5);
  for (const other of parallel) if (!selected.includes(other)) selected.push(other);

  // Какой артикул из какой модификации — нужно, когда вариантов несколько.
  const modificationOf = new Map(selected.map((evaluation) => [
    Number(evaluation.detail.id),
    String(evaluation.detail.name ?? "").trim(),
  ]));
  const filters = mapProducts(selected.flatMap((evaluation) => links.get(evaluation.detail.id) ?? []), exact, modificationOf);

  // У точной модификации таблица бывает неполной (Malibu 3.0 LFW: воздушный и
  // салонный есть, масляного нет). Масляный, воздушный, топливный и фильтр
  // коробки привязаны к мотору — добираются из модификаций того же мотора (тот
  // же код, а без кода — тот же объём и мощность) как «кандидат»; салонный
  // привязан к кузову — только из того же поколения: Sportage NQ5 получал
  // салонный SA 1338 от прошлого QL. Добор — только пока есть время.
  const missingEngineBound = (["oil", "air", "fuel", "transmission"] as const).filter((category) => !filters[category].length);
  const missingBodyBound = !filters.cabin.length;
  let siblingNote = "";
  if (exact && (missingEngineBound.length || missingBodyBound) && Date.now() <= softDeadline) {
    const selectedIds = new Set(selected.map((evaluation) => evaluation.detail.id));
    // Масляный — чистый «мотор»: его ищем во всех загруженных строках модели,
    // а не только в подошедших по году (у Santa Fe DM масляного нет ни в одной
    // строке G4KE, а у того же мотора в Santa Fe CM он есть). Воздушный,
    // топливный и фильтр коробки зависят ещё от кузова, бака и коробки — их
    // берём только у того же поколения: иначе Corolla E18 получала фильтр
    // коробки от E15, а Pajero IV — топливный от Pajero III.
    const bestFrom = detailYearRange(chosen.detail).from ?? 0;
    const yearValid = new Set(evaluations.map((evaluation) => evaluation.detail.id));
    const rows = loaded
      .flatMap((owner) => owner.details.map((detail) => ({ detail, modelId: owner.model.id })))
      .filter(({ detail }) => !selectedIds.has(detail.id))
      .sort((left, right) => Number(sameGeneration(right.modelId)) - Number(sameGeneration(left.modelId))
        || Number(yearValid.has(right.detail.id)) - Number(yearValid.has(left.detail.id))
        || Math.abs((detailYearRange(left.detail).from ?? 0) - bestFrom) - Math.abs((detailYearRange(right.detail).from ?? 0) - bestFrom));
    const engineRows = rows.filter(({ detail }) => sameEngine(chosen.detail, detail));
    // У лучшей строки нет ни кода, ни литров («280 T»): масляный — у строки с
    // объёмом из запроса и близкой мощностью (CS35 Plus → «1.4 TGDI»).
    const requestedCc = Number(query.engineDisplacementCc);
    const blind = !engineCodeOf(chosen.detail.code_engine) && !detailDisplacement(chosen.detail) && requestedCc >= 500;
    const oilRows = blind ? rows.filter(({ detail }) => sameEngine(chosen.detail, detail, requestedCc)) : engineRows;
    const generationEngineRows = engineRows.filter(({ modelId }) => sameGeneration(modelId)).slice(0, 4).map(({ detail }) => detail);
    const oilSiblings = missingEngineBound.includes("oil") ? oilRows.slice(0, 6).map(({ detail }) => detail) : [];
    const engineSiblings = missingEngineBound.length ? [...new Set([...generationEngineRows, ...oilSiblings])] : [];
    const allowedFrom = (category: ServiceFilterCategory, detail: SctVehicleDetail) => (category === "oil" && oilSiblings.includes(detail)) || generationEngineRows.includes(detail);
    const bodySiblings = missingBodyBound
      ? evaluations.filter((evaluation) => !selectedIds.has(evaluation.detail.id) && sameGeneration(evaluation.modelId)).slice(0, 4).map((evaluation) => evaluation.detail)
      : [];
    const siblingGroups = await Promise.all([...new Set([...engineSiblings, ...bodySiblings])]
      .map((detail) => timely(() => sctProducts(detail.id), [] as SctProductLink[]).then((siblingLinks) => ({ detail, links: siblingLinks }))));
    for (const { detail, links: siblingLinks } of siblingGroups) {
      const mapped = mapProducts(siblingLinks, false);
      for (const category of missingEngineBound) {
        if (engineSiblings.includes(detail) && allowedFrom(category, detail) && !filters[category].length && mapped[category].length) {
          filters[category] = mapped[category].map((item) => ({ ...item, source: `${SCT_SOURCE} · тот же мотор ${detail.code_engine ?? ""} в модификации «${detail.name ?? ""}»`.replace(/\s+/g, " ") }));
          siblingNote = "часть позиций — по той же модификации двигателя другого года/кузова, сверить";
        }
      }
      if (missingBodyBound && bodySiblings.includes(detail) && !filters.cabin.length && mapped.cabin.length) {
        filters.cabin = mapped.cabin.map((item) => ({ ...item, source: `${SCT_SOURCE} · тот же кузов, модификация «${detail.name ?? ""}»` }));
        siblingNote = siblingNote || "салонный — по другой модификации того же кузова, сверить";
      }
    }
  }

  // Код мотора — от строк, из которых реально взяты артикулы, и только если
  // они в нём сходятся. Раньше он брался у первой строки, даже пустой: Sorento
  // MQ4 уходил в подбор масла с G4KE вместо G4KM. Если строки расходятся лишь
  // в исполнении одного мотора («N20 B20 D» и «N20 B20 B», «M 276.825» и
  // «M 276.821»), отдаём семейство — справочник масла ищет и по нему, — но
  // уже без «точно»: исполнение не опознано.
  const selectedCodes = selected
    .map((evaluation) => ({ raw: evaluation.detail.code_engine, code: engineCodeOf(evaluation.detail.code_engine) }))
    .filter((entry): entry is { raw: string; code: EngineCode } => Boolean(entry.code));
  const keys = new Set(selectedCodes.map((entry) => entry.code.key));
  const families = new Set(selectedCodes.map((entry) => entry.code.family));
  let identityCode = "";
  let identityExact = exact;
  if (keys.size === 1) identityCode = displayEngineCode(selectedCodes[0].raw);
  else if (families.size === 1 && selectedCodes.length) {
    identityCode = displayEngineCode(selectedCodes[0].code.familyLabel);
    identityExact = false;
  }
  const identityDetail = chosen.detail;
  return {
    filters,
    identity: {
      engineCode: identityCode || undefined,
      // Топливо опознанной модификации: «2.0 CRDi» — дизель, «2.0 MPI» —
      // бензин. Без этого дизельная запись справочника может подменить
      // бензиновую спецификацию, когда топливо машины неизвестно.
      fuelType: detailFuel(identityDetail) ?? undefined,
      engineVolumeCc: detailDisplacementCc(identityDetail) ?? undefined,
      powerKw: Number(identityDetail.kw) || undefined,
      exact: identityExact,
    },
    source: {
      id: "sct",
      label: SCT_SOURCE,
      url: SCT_BASE_URL,
      ok: true,
      note: exact
        ? `Найдены артикулы SCT для точной модификации${siblingNote ? `; ${siblingNote}` : ""}`
        : "Модификация неоднозначна: показаны артикулы подходящих вариантов, сверить по двигателю",
    },
  };
}
