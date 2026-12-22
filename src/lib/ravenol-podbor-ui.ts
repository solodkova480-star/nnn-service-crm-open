import {
  podborImage,
  podborPath,
  podborPathDepth,
  podborSegments,
  type PodborBrand,
  type PodborModel,
  type PodborModelGroup,
  type PodborSearchHit,
  type PodborType,
} from "./ravenol-podbor.ts";
import { scrubBrand } from "./brand-scrub.ts";

/**
 * Чистые функции экрана «Подбор как у RAVENOL» (ravenol-vehicle-picker.tsx):
 * мгновенный фильтр марок/моделей/модификаций, буквы алфавита, ключ и срок
 * клиентского кэша, разбор путей podbor.ravenol.ru.
 *
 * Файл без JSX и без браузерных глобалов — его гоняют node-тесты; storage
 * передаётся параметром, чтобы кэш проверялся без window.
 */

export type PodborAction = "brands" | "groups" | "types" | "type" | "search";
export type PodborParams = Record<string, string>;

/**
 * Версия в префиксе: поменялась форма ответа сервера — меняем версию, и
 * старые записи в sessionStorage просто перестают читаться, без миграций.
 * v2 — картинки на нейтральном пути прокси и ответы без имени каталога.
 */
export const PODBOR_CACHE_PREFIX = "podbor:v2:";

/**
 * Час: модельный ряд у RAVENOL меняется раз в месяцы, а за смену менеджер
 * открывает подбор десятки раз — повторное открытие должно быть мгновенным.
 */
export const PODBOR_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * В sessionStorage кладём только справочные списки. Карточка модификации
 * тяжёлая (узлы, продукты, фильтры) и берётся один раз на машину, поиск —
 * одноразовый; их держит память открытого окна.
 */
const CACHEABLE_ACTIONS: ReadonlySet<PodborAction> = new Set(["brands", "groups", "types"]);

export function isCacheableAction(action: PodborAction): boolean {
  return CACHEABLE_ACTIONS.has(action);
}

/**
 * Меньше марок у RAVENOL не бывает (их сотни); короткий список — это обрывок
 * страницы. Тот же порог стоит у серверного кэша в ravenol-podbor.server.ts.
 */
export const PODBOR_MIN_BRANDS = 20;

/**
 * Годится ли ответ для sessionStorage. Пустой список почти всегда разовый сбой
 * RAVENOL (капча, техработы, обрыв), а не правда о каталоге: запомни его на
 * час — и в этой вкладке час висело бы «Список марок пуст». Правила те же, что
 * у сервера: марок не меньше PODBOR_MIN_BRANDS, у марки и модели хоть одна строка.
 * Той же проверкой отсекаем и уже лежащие в кэше пустышки.
 */
export function isPodborPayloadCacheable(action: PodborAction, payload: unknown): boolean {
  if (!isCacheableAction(action) || !payload || typeof payload !== "object") return false;
  const record = payload as Record<string, unknown>;
  const size = (field: string) => {
    const list = record[field];
    return Array.isArray(list) ? list.length : 0;
  };
  if (action === "brands") return size("brands") >= PODBOR_MIN_BRANDS;
  if (action === "groups") return size("groups") > 0;
  return size("types") > 0;
}

/**
 * «action=groups&brand=535-toyota». Ключи сортируются, пустые значения
 * выбрасываются: один и тот же запрос даёт одну строку — и один ключ кэша,
 * в каком бы порядке экран ни собрал параметры.
 */
export function podborQueryString(action: PodborAction, params: PodborParams = {}): string {
  const search = new URLSearchParams();
  search.set("action", action);
  for (const name of Object.keys(params).sort()) {
    const value = String(params[name] ?? "").trim();
    if (value && name !== "action") search.set(name, value);
  }
  return search.toString();
}

export function podborCacheKey(action: PodborAction, params: PodborParams = {}): string {
  return `${PODBOR_CACHE_PREFIX}${podborQueryString(action, params)}`;
}

/** Ровно то, что нужно кэшу от sessionStorage: подменяется в тестах. */
export type PodborStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type CacheEnvelope = { t: number; v: unknown };

/**
 * Запись из кэша или null. Любая беда хранилища (приватный режим, чужой
 * формат, переполнение) — это просто промах: экран сходит в сеть.
 */
export function readPodborCache<T>(storage: PodborStorage | null | undefined, key: string, now: number = Date.now()): T | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const envelope = JSON.parse(raw) as Partial<CacheEnvelope> | null;
    const savedAt = Number(envelope?.t);
    // Запись «из будущего» (часы телефона перевели) тоже считаем протухшей.
    if (!envelope || !Number.isFinite(savedAt) || savedAt > now || now - savedAt >= PODBOR_CACHE_TTL_MS || envelope.v === undefined) {
      storage.removeItem(key);
      return null;
    }
    return envelope.v as T;
  } catch {
    return null;
  }
}

/** Выбросить запись: «Повторить» на пустом экране должен сходить в сеть, а не прочитать ту же пустоту. */
export function dropPodborCache(storage: PodborStorage | null | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    /* хранилище недоступно — и читать из него нечего */
  }
}

/** Записать в кэш; не получилось (переполнено, запрещено) — молча без кэша. */
export function writePodborCache(storage: PodborStorage | null | undefined, key: string, value: unknown, now: number = Date.now()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify({ t: now, v: value } satisfies CacheEnvelope));
    return true;
  } catch {
    return false;
  }
}

// ——— Мгновенный фильтр ————————————————————————————————————————————————

const EN_KEYS = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const RU_KEYS = "йцукенгшщзхъфывапролджэячсмитьбюё";
const LAYOUT_SWAP = new Map<string, string>();
for (let index = 0; index < EN_KEYS.length; index += 1) {
  LAYOUT_SWAP.set(EN_KEYS[index], RU_KEYS[index]);
  LAYOUT_SWAP.set(RU_KEYS[index], EN_KEYS[index]);
}

/**
 * «ч3б п45» → «x3, g45». Менеджер часто печатает латиницу, забыв переключить
 * раскладку; RAVENOL поэтому хранит у каждой модели и «перевёрнутый» вариант
 * (data-search="bmw x3, g45 … ч3б п45"). Мы делаем то же на лету.
 */
export function switchKeyboardLayout(text: string): string {
  return [...String(text ?? "").toLowerCase()].map((char) => LAYOUT_SWAP.get(char) ?? char).join("");
}

/** «Camry 2.5 16V» → «camry2516v»: регистр, ё, пробелы, точки и дефисы не мешают. */
export function compactSearchText(text: string): string {
  return String(text ?? "").toLowerCase().replace(/ё/g, "е").replace(/[^a-z0-9а-я]+/g, "");
}

function tokensOf(query: string): string[] {
  return String(query ?? "").split(/[\s,;/]+/).map(compactSearchText).filter(Boolean);
}

/**
 * Совпадает ли строка с запросом. Каждое слово запроса должно найтись в
 * строке («camry 2.5» находит «Camry 2.5 16V 2WD»), а если нет — тот же
 * запрос в другой раскладке. Пустой запрос совпадает со всем.
 */
export function textMatches(haystack: string, query: string): boolean {
  const target = compactSearchText(haystack);
  const variants = [query, switchKeyboardLayout(query)];
  let hasTokens = false;
  for (const variant of variants) {
    const tokens = tokensOf(variant);
    if (!tokens.length) continue;
    hasTokens = true;
    if (tokens.every((token) => target.includes(token))) return true;
  }
  return !hasTokens;
}

/** 0 — начинается с запроса, 1 — просто содержит: «Mazda» выше «Lamborghini» на «ma». */
function startsRank(haystack: string, query: string): number {
  const target = compactSearchText(haystack);
  const first = tokensOf(query)[0] ?? "";
  const swapped = tokensOf(switchKeyboardLayout(query))[0] ?? "";
  return (first && target.startsWith(first)) || (swapped && target.startsWith(swapped)) ? 0 : 1;
}

/** Марки под строку поиска; с запросом начинающиеся с него идут первыми. */
export function filterBrands(brands: readonly PodborBrand[], query: string): PodborBrand[] {
  if (!tokensOf(query).length) return [...brands];
  return brands
    .filter((brand) => textMatches(brand.name, query))
    .map((brand, index) => ({ brand, index, rank: startsRank(brand.name, query) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ brand }) => brand);
}

/** Буква алфавитного указателя: «A», «Л», цифры — одной группой «0–9». */
export function brandLetter(name: string): string {
  const first = String(name ?? "").trim().charAt(0).toUpperCase().replace("Ё", "Е");
  if (!first) return "#";
  if (/[0-9]/.test(first)) return "0–9";
  if (/[A-ZА-Я]/.test(first)) return first;
  return "#";
}

/** Латиница, потом кириллица, потом цифры и прочее — как привыкли на стойке. */
function letterOrder(letter: string): [number, string] {
  if (/^[A-Z]$/.test(letter)) return [0, letter];
  if (/^[А-Я]$/.test(letter)) return [1, letter];
  if (letter === "0–9") return [2, letter];
  return [3, letter];
}

function compareLetters(left: string, right: string): number {
  const [leftGroup, leftValue] = letterOrder(left);
  const [rightGroup, rightValue] = letterOrder(right);
  return leftGroup - rightGroup || leftValue.localeCompare(rightValue, "ru");
}

export type BrandLetterGroup = { letter: string; brands: PodborBrand[] };

/** Все марки по алфавиту, разложенные по первой букве. */
export function groupBrandsByLetter(brands: readonly PodborBrand[]): BrandLetterGroup[] {
  const byLetter = new Map<string, PodborBrand[]>();
  for (const brand of brands) {
    const letter = brandLetter(brand.name);
    const bucket = byLetter.get(letter);
    if (bucket) bucket.push(brand);
    else byLetter.set(letter, [brand]);
  }
  return [...byLetter.entries()]
    .sort(([left], [right]) => compareLetters(left, right))
    .map(([letter, list]) => ({
      letter,
      brands: [...list].sort((left, right) => left.name.localeCompare(right.name, "ru", { sensitivity: "base" })),
    }));
}

/** Буквы, на которые есть хоть одна марка, — кнопки указателя. */
export function brandLetters(brands: readonly PodborBrand[]): string[] {
  return groupBrandsByLetter(brands).map((group) => group.letter);
}

/**
 * Популярные марки плитками наверху. Сервер помечает их флагом popular; если
 * флагов нет вовсе (сервер их ещё не расставил), блок просто не показывается.
 */
export function popularBrands(brands: readonly PodborBrand[]): PodborBrand[] {
  return brands.filter((brand) => brand.popular);
}

/**
 * Что показать на шаге «Модели» под строку поиска. Без запроса — группы как
 * есть, а модели «без группы» (id "") раскладываются отдельными плитками, как
 * у RAVENOL. С запросом — подходящие группы и все подходящие поколения из
 * остальных групп: «x5» сразу даёт плитки X5 E53, E70, F15…
 */
export function visibleModelTiles(groups: readonly PodborModelGroup[], query: string): { groups: PodborModelGroup[]; models: PodborModel[] } {
  const hasQuery = tokensOf(query).length > 0;
  const shownGroups: PodborModelGroup[] = [];
  const models: PodborModel[] = [];
  const seen = new Set<string>();
  const addModel = (model: PodborModel) => {
    if (seen.has(model.path)) return;
    seen.add(model.path);
    models.push(model);
  };
  for (const group of groups) {
    const standalone = !group.id;
    if (!hasQuery) {
      if (standalone || group.models.length === 0) group.models.forEach(addModel);
      else shownGroups.push(group);
      continue;
    }
    if (!standalone && textMatches(`${group.name} ${group.years}`, query)) {
      shownGroups.push(group);
      continue;
    }
    for (const model of group.models) {
      if (textMatches(`${group.id ? group.name : ""} ${model.name} ${model.years}`, query)) addModel(model);
    }
  }
  return { groups: shownGroups, models };
}

/** Поколения внутри раскрытой группы под строку поиска. */
export function filterModels(models: readonly PodborModel[], query: string): PodborModel[] {
  return models.filter((model) => textMatches(`${model.name} ${model.years}`, query));
}

/** Модификации: ищем по названию, кодам мотора и кузова, годам. */
export function filterTypes(types: readonly PodborType[], query: string): PodborType[] {
  return types.filter((type) => textMatches([type.name, type.years, ...type.engineCodes, ...type.bodyCodes].join(" "), query));
}

// ——— Подписи ————————————————————————————————————————————————————————

/** «1 серия» + «2004 - » → «1 серия (2004 - )», как подписи на podbor.ravenol.ru. */
export function titleWithYears(name: string, years: string | null | undefined): string {
  const cleanName = String(name ?? "").trim();
  const cleanYears = String(years ?? "").replace(/\s+/g, " ").trim();
  if (!cleanYears) return cleanName;
  // «2004 -» (ещё выпускается) пишем как у RAVENOL — «(2004 - )», с пробелом перед скобкой.
  return `${cleanName} (${cleanYears.endsWith("-") ? `${cleanYears} ` : cleanYears})`;
}

/** 1 поколение, 3 поколения, 5 поколений, 21 поколение, 12 поколений. */
export function pluralRu(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const word = mod10 === 1 && mod100 !== 11 ? one : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
  return `${count} ${word}`;
}

/** Вторая строка результата поиска: «Toyota · Camry XV50 · 2011 - 2018». */
export function hitSubtitle(hit: PodborSearchHit): string {
  const parts = hit.kind === "brand" ? [] : hit.kind === "model" ? [hit.brand] : [hit.brand, hit.model];
  if (hit.years) parts.push(hit.years.trim());
  return parts.map((part) => String(part ?? "").trim()).filter(Boolean).join(" · ");
}

/** Главная строка результата поиска: у типа — тип, у модели — модель, у марки — марка. */
export function hitTitle(hit: PodborSearchHit): string {
  const title = hit.kind === "type" ? hit.type : hit.kind === "model" ? hit.model : hit.brand;
  return String(title || hit.model || hit.brand || "").trim();
}

/**
 * Похожа ли строка на VIN: 17 знаков без I, O, Q. Экран по нему только
 * подсказывает «ищем по VIN» — расшифровку делает сервер.
 */
export function looksLikeVin(text: string): boolean {
  const compact = String(text ?? "").toUpperCase().replace(/[\s-]+/g, "");
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(compact) && /[0-9]/.test(compact) && /[A-Z]/.test(compact);
}

/** Сервер принимает q не длиннее 80 знаков (route.ts); длиннее — 400 с английским текстом zod. */
export const PODBOR_SEARCH_MAX = 80;

/**
 * Строка поиска в том виде, в каком уходит на сервер: пробелы схлопнуты,
 * не длиннее PODBOR_SEARCH_MAX. VIN, вставленный с пробелами или дефисами
 * («JTNBE40K80 3123456»), склеивается: сервер узнаёт VIN только слитным, а
 * подсказка looksLikeVin пробелы прощает — иначе обещали бы расшифровку,
 * которую сервер даже не пробовал. Номер кузова («ASV50-3012345») не трогаем:
 * он не похож на VIN, а дефис в нём сервер как раз ждёт.
 */
export function normalizePodborQuery(text: string | null | undefined): string {
  const query = String(text ?? "").replace(/\s+/g, " ").trim();
  if (looksLikeVin(query)) return query.toUpperCase().replace(/[\s-]+/g, "");
  return query.slice(0, PODBOR_SEARCH_MAX).trim();
}

// ——— Пути podbor.ravenol.ru ————————————————————————————————————————

export type PodborPathParts = {
  /** «535-toyota». */
  brandSlug: string | null;
  /** «2326-camry-xv50». */
  modelSlug: string | null;
  /** «6734-camry-2-5-16v-can-asv50». */
  typeSlug: string | null;
  /** «/1-cars/535-toyota/» — путь марки. */
  brandPath: string | null;
  /** «/1-cars/535-toyota/2326-camry-xv50/» — путь модели (параметр model для action=types). */
  modelPath: string | null;
};

/**
 * «/1-cars/535-toyota/2326-camry-xv50/6734-…/» → сегменты. Первый сегмент —
 * вид техники («1-cars»), дальше марка, модель, тип; каждый начинается с id.
 * Полная ссылка на podbor.ravenol.ru и закодированный путь (%20) тоже
 * понимаются.
 *
 * Путь проверяет и канонизирует контракт (podborPath), а не свой шаблон: слаги
 * у RAVENOL набраны руками и бывают с пробелами («855-Ford Changan»,
 * «202118-X3, G48»). Свой, более узкий шаблон молча отвергал такие пути — и
 * попадание поиска не открывалось, хотя сервер его же и отдал.
 */
export function parsePodborPath(path: string | null | undefined): PodborPathParts {
  const empty: PodborPathParts = { brandSlug: null, modelSlug: null, typeSlug: null, brandPath: null, modelPath: null };
  const depth = podborPathDepth(path);
  const canonical = depth ? podborPath(path, depth) : null;
  if (!canonical) return empty;
  // Режем по границам сегментов контракта, а не split("/"): «/» бывает внутри
  // слага поколения («1293-gs-s190/grs195» у Lexus, «200328-X70 Pro  / X70 Plus,
  // P5X» у Jetour). Простой split резал такой слаг пополам — модель из поиска
  // открывалась по обрубку пути, а тип принимался за модель.
  const [brandSlug, modelSlug, typeSlug] = podborSegments(canonical);
  if (!brandSlug) return empty;
  return {
    brandSlug,
    modelSlug: modelSlug ?? null,
    typeSlug: typeSlug ?? null,
    brandPath: `/1-cars/${brandSlug}/`,
    modelPath: modelSlug ? `/1-cars/${brandSlug}/${modelSlug}/` : null,
  };
}

/** id из сегмента пути: «535-toyota» → 535. */
export function slugId(slug: string | null | undefined): number | null {
  const match = String(slug ?? "").match(/^(\d+)-/);
  const id = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Марка по сегменту пути — когда в неё пришли из поиска, а не из списка марок.
 * Логотип у RAVENOL лежит по id марки (brands/535.jpg — как его берёт сервер
 * в списке марок), так что он известен; logoHint — логотип из самой выдачи.
 */
export function brandFromSlug(slug: string, name: string, known: readonly PodborBrand[] = [], logoHint: string | null = null): PodborBrand | null {
  const found = known.find((brand) => brand.slug === slug);
  if (found) return found;
  const id = slugId(slug);
  if (!id) return null;
  return {
    id,
    slug,
    name: String(name ?? "").trim() || slug.replace(/^\d+-/, ""),
    logoUrl: logoHint || podborImage(`brands/${id}.jpg`),
    popular: false,
  };
}

/**
 * Модель из попадания поиска (модель или тип): путь и картинка точные, годы
 * у попадания-типа относятся к типу, поэтому для модели их не берём.
 */
export function modelFromHit(hit: PodborSearchHit): PodborModel | null {
  const parts = parsePodborPath(hit.path);
  if (!parts.modelPath || !parts.modelSlug) return null;
  const id = slugId(parts.modelSlug);
  if (!id) return null;
  return {
    id,
    slug: parts.modelSlug,
    name: String(hit.model || "").trim() || parts.modelSlug.replace(/^\d+-/, ""),
    years: hit.kind === "model" ? String(hit.years ?? "").trim() : "",
    imageUrl: hit.imageUrl ?? podborImage(`models/${id}.png`),
    path: parts.modelPath,
  };
}

/**
 * Текст ошибки для человека по статусу ответа сервера. Текст сервера
 * проходит через scrubBrand: имя внешнего каталога и его адреса на экран не идут.
 */
export function podborErrorText(status: number, serverMessage?: string | null): string {
  const message = scrubBrand(serverMessage).trim();
  if (status === 401) return "Вход истёк — войдите в кабинет заново.";
  if (message) return message;
  if (status === 400) return "Запрос не понят — проверьте, что введено в строку поиска.";
  if (status === 404) return "Каталог пока не подключён на сервере.";
  if (status >= 500) return "Каталог NNN Service сейчас не ответил. Попробуйте ещё раз через минуту.";
  return `Каталог ответил ошибкой ${status}.`;
}
