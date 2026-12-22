import "server-only";

import { cacheGet, cached } from "./cache.server.ts";
import { BRAND_PATTERN, scrubBrand } from "./brand-scrub.ts";
import {
  catalogImageSrc,
  formatLitres,
  parseLitres,
  publicCardProduct,
  publicRavenolCard,
  type RavenolCardCapacity,
  type RavenolCardInterval,
  type RavenolCardPack,
  type RavenolCardProduct,
  type RavenolCardUnit,
  type RavenolUnitKind,
  type RavenolVehicleCard,
} from "./ravenol-card.ts";
import { ravenolFluidType, ravenolSaeGrade } from "./ravenol-card.server.ts";
import {
  PODBOR_IMAGE_HOST,
  PODBOR_IMAGE_SRC_RE,
  PODBOR_ORIGIN,
  podborBrandSlug,
  podborImage,
  podborPath,
  podborPathDepth,
  podborSegments,
  type PodborBrand,
  type PodborBrandsResponse,
  type PodborFilterAnalog,
  type PodborGroupsResponse,
  type PodborModel,
  type PodborModelGroup,
  type PodborPathDepth,
  type PodborSearchHit,
  type PodborSearchResponse,
  type PodborType,
  type PodborTypeDetails,
  type PodborTypeResponse,
  type PodborTypesResponse,
  type PodborVinInfo,
} from "./ravenol-podbor.ts";

/**
 * Подборщик podbor.ravenol.ru на нашей стороне.
 *
 * Зачем. Владелец хочет на стойке тот же подбор, что у RAVENOL: марки с
 * логотипами, модельные ряды с картинками, поколения, модификации, карточка
 * узлов с объёмами и аналогами фильтров. JSON-API у сайта нет — он серверный
 * (Webasyst), поэтому здесь разбираются его HTML-страницы.
 *
 * Как устроено. Парсеры — чистые функции от HTML, проверяются на урезанных
 * живых страницах в tests/fixtures без интернета. Загрузчик ходит только по
 * проверенным путям /1-cars/… (не открытый прокси), не больше четырёх
 * запросов к сайту одновременно, с понятным User-Agent, и всё кладёт в общий
 * кэш: список марок почти не меняется, страницы машин — редко, поэтому сайт
 * видит один запрос на машину раз в неделю-две, а не на каждое нажатие.
 *
 * Поиск по VIN. У сайта VIN/Frame идёт тем же /search/?q=, но без входа он
 * отдаёт только машины, которые кто-то уже запрашивал; на остальное отвечает
 * «зарегистрируйтесь» (data-error_code="free_limit_ip"). Это их ограничение —
 * мы его не обходим: показываем, что нашлось, и честно говорим, почему пусто.
 */

const USER_AGENT = "NNN-SERVICE/0.1 (+oil selection; Kazakhstan)";
const FETCH_TIMEOUT_MS = 10_000;
const IMAGE_TIMEOUT_MS = 8_000;
const MAX_PARALLEL = 4;
/** Страница модификации весит 1–1,7 МБ (описания всех продуктов); больше — это уже не она. */
const MAX_HTML_BYTES = 6 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;

const DAY = 24 * 60 * 60;
const TTL = {
  brands: 30 * DAY,
  groups: 14 * DAY,
  types: 14 * DAY,
  type: 7 * DAY,
  search: DAY,
  /** Пустая выдача и отказ сайта по лимиту — ненадолго: завтра может найтись. */
  searchEmpty: 60 * 60,
  /** Неполная (страница выдачи не пришла) или неразобранная выдача — пять минут, не сутки. */
  searchPartial: 5 * 60,
} as const;
/**
 * v2: ряды со «/» в слаге, analogOf у фильтров, продукты в поиске. Ответы,
 * разобранные старым парсером (без этих поколений — на две недели), не читаются.
 */
const KEY = "ravenol-podbor:v2:";
const BRANDS_KEY = `${KEY}brands`;
/** Сколько страниц выдачи поиска забирать сразу: у RAVENOL их по 12 строк. */
const SEARCH_PAGES = 3;

// ───────────────────────────── HTML-мелочи ─────────────────────────────

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", laquo: "«", raquo: "»",
  mdash: "—", ndash: "–", deg: "°", reg: "®", trade: "™", hellip: "…", copy: "©",
};

export function decodeHtml(text: string): string {
  return String(text ?? "").replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function clean(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Текст фрагмента HTML одной строкой. */
function textOf(html: string | undefined | null): string {
  return clean(decodeHtml(String(html ?? "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, " ")));
}

/**
 * Скрипты, стили, SVG-иконки и HTML-комментарии выкидываются до разбора:
 * в них бывает разметка-двойник (закомментированная картинка продукта), а
 * SVG занимают треть страницы и только мешают регуляркам.
 */
function stripNoise(html: string): string {
  return String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "")
    .replace(/<([a-zA-Z][\w-]*)(\s[^<>]*?)?\s*(\/?)>/g, collapseTag);
}

/**
 * Тег в одну строку с одиночными пробелами: `<div⏎    class="x"⏎>` →
 * `<div class="x">`. В декабре 2026 podbor.ravenol.ru стал отдавать каждый
 * атрибут с новой строки, а все разборщики ищут `<div class="…">` подряд — и
 * каталог машин молча опустел: марок 0, хотя страница пришла целиком.
 * Однострочная разметка от этого не меняется. Значения в кавычках не трогаем:
 * в путях сайта бывают двойные пробелы («200328-X70 Pro  / X70 Plus, P5X»),
 * и схлопнутый путь вёл бы на несуществующую страницу.
 */
function collapseTag(_: string, name: string, attrs: string | undefined, slash: string): string {
  const spaced = (attrs ?? "").replace(/("[^"]*"|'[^']*')|\s+/g, (match, quoted: string | undefined) => quoted ?? " ");
  return `<${name}${spaced}${slash}>`;
}

function attr(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return match ? decodeHtml(match[1] ?? match[2] ?? "") : "";
}

function firstImageSrc(html: string): string {
  const tag = html.match(/<img\b[^>]*>/i)?.[0];
  return tag ? attr(tag, "src") : "";
}

function uniqueText(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = clean(value).toUpperCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Числовой id из сегмента «2326-camry-xv50» → 2326. */
function segmentId(segment: string): number {
  const id = Number.parseInt(segment, 10);
  return Number.isSafeInteger(id) ? id : 0;
}

/**
 * Последний сегмент пути подборщика. Через podborSegments, а не split("/"):
 * у RAVENOL «/» бывает внутри слага («1293-gs-s190/grs195»).
 */
function lastSegment(path: string): string {
  const parts = podborSegments(path);
  return parts[parts.length - 1] ?? "";
}

/** Последний кусок обычного URL — ссылки магазина, у них «/» внутри слага нет. */
function urlTail(url: string): string {
  const parts = url.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/** «1 серия (2004 - )» → { name: «1 серия», years: «2004 - » }; годы — последние скобки с цифрой. */
function splitYears(title: string): { name: string; years: string } {
  const text = clean(title);
  const match = text.match(/^(.*?)\s*\(([^()]*\d[^()]*)\)\s*$/);
  if (!match) return { name: text, years: "" };
  return { name: clean(match[1]), years: clean(match[2]) };
}

// ───────────────────────────── Марки ─────────────────────────────

/**
 * Марки, которые реально ездят в Казахстане, — идут первыми. Сравнение по
 * названию на сайте и по хвосту слага: у RAVENOL Lada называется «ВАЗ»
 * (слаг 306-lada), Li Auto — «LIXIANG», Tank — «GWM Tank».
 */
const POPULAR_KZ = new Set([
  "toyota", "lexus", "hyundai", "kia", "chevrolet", "volkswagen", "nissan", "mitsubishi", "mercedesbenz",
  "bmw", "audi", "honda", "mazda", "subaru", "ravon", "daewoo", "uzdaewoo", "skoda", "renault", "lada", "ваз",
  "chery", "haval", "geely", "changan", "jetour", "exeed", "omoda", "byd", "liauto", "lixiang", "zeekr",
  "tank", "gwmtank", "jac", "kaiyi",
]);

function brandKey(value: string): string {
  return clean(value).toLowerCase().replace(/[^a-z0-9а-яё]+/g, "");
}

export function isPopularBrand(name: string, slug = ""): boolean {
  const tail = slug.replace(/^[0-9]+-/, "");
  return POPULAR_KZ.has(brandKey(name)) || (tail !== "" && POPULAR_KZ.has(brandKey(tail)));
}

function makeBrand(id: number, slug: string, name: string, logo: string, labels: string[] = []): PodborBrand {
  const brand: PodborBrand = {
    id,
    slug,
    name,
    logoUrl: podborImage(logo),
    popular: isPopularBrand(name, slug),
  };
  if (labels.includes("vin")) brand.vinSearch = true;
  if (labels.includes("frame")) brand.frameSearch = true;
  return brand;
}

/**
 * Страница /1-cars/: вкладки «Популярные» (их выбор, под Россию) и «Все
 * бренды». Берём «Все бренды» в порядке сайта; популярность ставим свою.
 */
export function parseBrands(rawHtml: string): PodborBrand[] {
  const html = stripNoise(rawHtml);
  const allTab = html.search(/class="brands_tab brands_tab-all\b/);
  const scope = allTab >= 0 ? html.slice(allTab) : html;
  const brands = new Map<string, PodborBrand>();
  for (const match of scope.matchAll(/<div class="rav_brand_item[^"]*"([^>]*)>([\s\S]*?)<\/a>/g)) {
    const body = match[2];
    const href = body.match(/<a\b[^>]*href="([^"]*)"/)?.[1] ?? "";
    const path = podborPath(decodeHtml(href), 1);
    if (!path) continue;
    const slug = lastSegment(path);
    if (brands.has(slug)) continue;
    const id = Number.parseInt(attr(`<x ${match[1]}>`, "data-brand_id"), 10) || segmentId(slug);
    const name = textOf(body.match(/<span class="rav_item_title[^"]*">([\s\S]*?)<\/span>/)?.[1]);
    if (!name) continue;
    const labels = [...body.matchAll(/brand_label-([a-z_]+)/g)].map((label) => label[1]);
    brands.set(slug, makeBrand(id, slug, name, firstImageSrc(body), labels));
  }
  return [...brands.values()];
}

// ───────────────────────────── Модельные ряды ─────────────────────────────

/** Шапка страницы марки: `rav_brand_id` в скрипте и ссылка в h1. */
function parseBrandHead(rawHtml: string, html: string): PodborBrand | null {
  const idFromScript = Number.parseInt(rawHtml.match(/rav_brand_id\s*=\s*parseInt\("([0-9]+)"\)/)?.[1] ?? "", 10);
  const link = html.match(/<h1[^>]*>[\s\S]*?<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/);
  const path = link ? podborPath(decodeHtml(link[1]), 1) : null;
  if (!path) return null;
  const slug = lastSegment(path);
  const id = Number.isSafeInteger(idFromScript) && idFromScript > 0 ? idFromScript : segmentId(slug);
  // На странице марки логотипа нет; в списке марок у всех он brands/{id}.jpg.
  return makeBrand(id, slug, textOf(link?.[2]), `brands/${id}.jpg`);
}

/**
 * Страница марки: плитки модельных рядов («1 серия (2004 - )») с картинками и
 * все поколения с картинками и годами — сайт прячет их и показывает по клику
 * на ряд, но в HTML они уже есть. Поколения без ряда (у Kaiyi, GWM Tank рядов
 * нет вовсе) собираются в группу id "" с названием марки.
 */
export function parseGroups(rawHtml: string): PodborGroupsResponse {
  const html = stripNoise(rawHtml);
  const brand = parseBrandHead(rawHtml, html);

  const groups: PodborModelGroup[] = [];
  const byId = new Map<string, PodborModelGroup>();
  for (const match of html.matchAll(/<div class="rav_model_group_item">([\s\S]*?)<\/a>/g)) {
    const body = match[1];
    const tag = body.match(/<a\b[^>]*>/)?.[0] ?? "";
    const id = attr(tag, "data-groupid");
    if (!id || byId.has(id)) continue;
    const title = textOf(body.match(/<span class="rav_item_title[^"]*">([\s\S]*?)<\/span>/)?.[1]);
    const { name, years } = splitYears(title);
    const group: PodborModelGroup = {
      id,
      name: name || attr(tag, "data-grouptitle"),
      years,
      imageUrl: podborImage(firstImageSrc(body)),
      models: [],
    };
    groups.push(group);
    byId.set(id, group);
  }

  const loose: PodborModel[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/<div class="rav_model_item searchobject"([^>]*)>([\s\S]*?)<\/a>/g)) {
    const head = `<x ${match[1]}>`;
    const body = match[2];
    const href = body.match(/<a\b[^>]*href="([^"]*)"/)?.[1] ?? "";
    const path = podborPath(decodeHtml(href), 2);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const slug = lastSegment(path);
    const title = splitYears(textOf(body.match(/<span class="rav_item_title[^"]*">([\s\S]*?)<\/span>/)?.[1]));
    const model: PodborModel = {
      id: segmentId(slug),
      slug,
      name: clean(attr(head, "data-model_title")) || title.name,
      years: title.years,
      imageUrl: podborImage(firstImageSrc(body)),
      path,
    };
    const group = byId.get(attr(head, "data-model_group"));
    if (group) group.models.push(model);
    else loose.push(model);
  }

  // У некоторых рядов (Toyota Allion) своей картинки нет — берём первую из
  // поколений: владелец просил, чтобы у каждой машины была картинка.
  for (const group of groups) group.imageUrl ??= group.models.find((model) => model.imageUrl)?.imageUrl ?? null;
  const result = groups.filter((group) => group.models.length > 0);
  if (loose.length) {
    result.push({ id: "", name: brand?.name ?? "", years: "", imageUrl: loose.find((model) => model.imageUrl)?.imageUrl ?? null, models: loose });
  }
  return { brand, groups: result };
}

// ───────────────────────────── Модификации ─────────────────────────────

/** Токены, которые в скобках имени встречаются, но кодами не являются. */
const NOT_A_CODE = /^(?:[24]WD|AWD|FWD|RWD|4X4|4X2|[0-9]{1,2}V|V[0-9]{1,2}|LHD|RHD|DPF|GPF|OPF|EU[0-9]?|USA|CAN|JPN|RUS|[0-9]+(?:\.[0-9]+)?)$/;
/**
 * Буквенные сокращения в скобках, которые кодом мотора не являются. Нужны
 * только для кодов из одних букв («BSY» у Mitsubishi Grandis с мотором VW):
 * такие берём лишь там, где по месту стоит мотор, и отсекаем эти слова.
 */
const LETTER_WORDS = /^(?:AWD|FWD|RWD|LHD|RHD|DPF|GPF|OPF|USA|CAN|JPN|RUS|EUR|KOR|CHN|GCC|LPG|CNG|LNG|HEV|PHEV|MHEV|BEV|EREV|REEV|TSI|TDI|TFSI|FSI|GTI|GTD|GTS|CVT|DSG|DCT|AMT|ECO|SWB|LWB|MPI|GDI|CRDI|VVT|DOHC|SOHC)$/;
/**
 * Код кузова: буквы, две-три цифры и не больше одной буквы в конце — «ASV50»,
 * «ASV50L», «DAAAVV50», «E90», «F30». Моторные коды так не выглядят: «2AR-FE»
 * с дефисом, «G4FC» с цифрой вторым знаком, «QR25DE» с двумя буквами в конце.
 */
const BODY_CODE = /^[A-Z]{1,8}[0-9]{2,3}[A-Z]?$/;
/**
 * Код модели по китайскому реестру: «CC7150BA24C» (Haval), «HFC7150A» (JAC) —
 * две-три буквы, четыре цифры подряд и буква. Это не мотор и не кузов;
 * моторные коды («GW4B15A», «VAZ-21179», «D4204T») так не выглядят.
 */
const CHINA_MODEL_CODE = /^[A-Z]{2,3}[0-9]{4}[A-Z][A-Z0-9]*$/;
/** «VAZ-21179», «ZMZ-40524»: буквенный префикс завода и номер — у второго номера префикс опускают. */
const PLANT_CODE = /^([A-Z]{2,4})-[0-9]{3,6}\b/;

type CodeToken = { code: string; lettersOnly: boolean };

/**
 * Кандидаты в коды из одних скобок. «VAZ-11182/11189/P3M»: голый номер после
 * «VAZ-…» — это «VAZ-11189», а не объём; «VAZ-21179 EVO» — один код с
 * пробелом. Коды из одних букв помечаются: их берут только по месту мотора.
 */
function codeTokens(group: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let plant = "";
  for (const raw of group.split(/[/,;]/)) {
    const source = clean(raw);
    let code = source.toUpperCase();
    if (plant && /^[0-9]{4,6}$/.test(code)) code = `${plant}-${code}`;
    plant = code.match(PLANT_CODE)?.[1] ?? "";
    if (/^[A-Z]{2,4}-[0-9]{3,6} [A-Z]{2,5}$/.test(code)) {
      tokens.push({ code, lettersOnly: false });
    } else if (/^[A-Z0-9][A-Z0-9.+-]{0,15}$/.test(code) && /[0-9]/.test(code) && !NOT_A_CODE.test(code) && !CHINA_MODEL_CODE.test(code)) {
      tokens.push({ code, lettersOnly: false });
    } else if (/^[A-Z]{3,4}$/.test(source) && !LETTER_WORDS.test(source)) {
      // Только заглавными в самом имени: «(Hybrid)», «(Long)» — слова, не коды.
      tokens.push({ code: source, lettersOnly: true });
    }
  }
  return tokens;
}

/**
 * Коды мотора и кузова из имени модификации RAVENOL:
 * «Camry 2.5 16V 2WD (2AR-FE/5AR-FE) (ASV50/ASV50L/ASV50R)» → моторы из
 * предпоследних скобок, кузова — из последних. Место считается по скобкам,
 * где вообще есть код, включая буквенный: у «Chariot Grandis 2.0 DI-D (BSY)
 * (NA8W)» последние скобки — кузов NA8W, хоть он и не похож на ASV50.
 * Одни скобки «(ACV51)», «(G4FC)» — каждый код раскладывается по виду.
 */
export function parseTypeCodes(name: string): { engineCodes: string[]; bodyCodes: string[] } {
  const groups = [...clean(name).matchAll(/\(([^()]*)\)/g)].map((match) => codeTokens(match[1])).filter((tokens) => tokens.length);
  const engineCodes: string[] = [];
  const bodyCodes: string[] = [];
  const withDigits = (tokens: CodeToken[]) => tokens.filter((token) => !token.lettersOnly).map((token) => token.code);
  if (groups.length >= 2) {
    const last = groups[groups.length - 1];
    const earlier = groups.slice(0, -1).flat();
    // Последние скобки — кузова, если там есть код кузова (у гибридов рядом с
    // «AXVH70» стоят «6AAAXVH70», которые под шаблон не подходят) или если
    // перед ними стоит мотор — код, на кузов не похожий («BSY», «4G69»).
    const lastIsBody = last.some((token) => BODY_CODE.test(token.code))
      || earlier.some((token) => token.lettersOnly || !BODY_CODE.test(token.code));
    if (lastIsBody) {
      engineCodes.push(...earlier.map((token) => token.code));
      bodyCodes.push(...withDigits(last));
    } else {
      for (const code of withDigits(groups.flat())) (BODY_CODE.test(code) ? bodyCodes : engineCodes).push(code);
    }
  } else if (groups.length === 1) {
    // Одни скобки из одних букв («(BSY)») — не угадываем: это может быть что угодно.
    for (const code of withDigits(groups[0])) (BODY_CODE.test(code) ? bodyCodes : engineCodes).push(code);
  }
  return { engineCodes: uniqueText(engineCodes), bodyCodes: uniqueText(bodyCodes) };
}

/** «2011 - 2015», «2014 - 2018» → «2011 - 2018»; открытый конец у любой → «2011 - ». */
function spanYears(ranges: string[]): string {
  let from = Infinity;
  let to = -Infinity;
  let open = false;
  for (const range of ranges) {
    const years = [...range.matchAll(/(19|20)[0-9]{2}/g)].map((match) => Number(match[0]));
    if (!years.length) continue;
    from = Math.min(from, years[0]);
    if (years.length > 1) to = Math.max(to, years[years.length - 1]);
    else open = true;
  }
  if (!Number.isFinite(from)) return "";
  return open || !Number.isFinite(to) ? `${from} - ` : `${from} - ${to}`;
}

/** Ссылки заголовка «Масло для Toyota - Camry, XV50 / XV55 - Camry 2.5…» по глубине пути. */
function headLinks(html: string): Map<number, { path: string; text: string }> {
  const links = new Map<number, { path: string; text: string }>();
  const head = html.match(/<div class="rav_selection_head_title_top_title_col[\s\S]*?<\/h[12]>/)?.[0] ?? "";
  for (const match of head.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const href = decodeHtml(match[1]);
    const depth = podborPathDepth(href);
    if (depth && !links.has(depth)) links.set(depth, { path: podborPath(href, depth) as string, text: textOf(match[2]) });
  }
  return links;
}

function headImage(html: string): string | null {
  const block = html.match(/<div class="rav_selection_head_img[^"]*">([\s\S]*?)<\/div>/)?.[1] ?? "";
  return podborImage(firstImageSrc(block));
}

/** Страница поколения: таблица «Тип | Производство». */
export function parseTypes(rawHtml: string): PodborTypesResponse {
  const html = stripNoise(rawHtml);
  const table = html.match(/<div class="rav_types_content">([\s\S]*?)<\/table>/)?.[1] ?? "";
  const types: PodborType[] = [];
  const seen = new Set<string>();
  for (const row of table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]);
    if (cells.length < 2) continue;
    const link = cells[0].match(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/);
    const path = link ? podborPath(decodeHtml(link[1]), 3) : null;
    if (!link || !path || seen.has(path)) continue;
    seen.add(path);
    const slug = lastSegment(path);
    const name = textOf(link[2]);
    types.push({ id: segmentId(slug), slug, name, years: textOf(cells[1]), ...parseTypeCodes(name), path });
  }

  const links = headLinks(html);
  const modelLink = links.get(2);
  const model: PodborModel | null = modelLink
    ? {
        id: segmentId(lastSegment(modelLink.path)),
        slug: lastSegment(modelLink.path),
        name: modelLink.text,
        // На странице поколения годов в шапке нет — охват по его модификациям.
        years: spanYears(types.map((type) => type.years)),
        imageUrl: headImage(html),
        path: modelLink.path,
      }
    : null;
  return { model, types };
}

// ───────────────────────────── Карточка модификации ─────────────────────────────

/**
 * Узел по русскому названию RAVENOL. Раздатка и «коробка в блоке с главной
 * передачей» проверяются раньше моста: иначе «главная передача» увела бы
 * АКПП в мосты.
 */
export function podborUnitKind(title: string): RavenolUnitKind {
  const text = clean(title).toLowerCase();
  if (/электро/.test(text)) return "other";
  if (/двигател|мотор/.test(text)) return "engine";
  if (/раздаточн/.test(text)) return "transfer";
  if (/коробк|кпп|вариатор|трансмисси/.test(text)) return "transmission";
  if (/дифференциал|мост|главн[а-я]* передач|редуктор/.test(text)) return "axle";
  if (/рулев/.test(text)) return "steering";
  if (/тормоз|сцеплен/.test(text)) return "brake";
  if (/охлажд|антифриз/.test(text)) return "coolant";
  return "other";
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/**
 * «Объем жидкости (основной): 4.4 л» → «Основной» 4,4 л. Подписываем как на
 * сайте. Для мотора «основной» у RAVENOL — сервисная заправка С фильтром:
 * у Camry 2AR-FE здесь 4,4 л, а oilguide того же RAVENOL даёт Service fill
 * 4,4 / Dry 5,3 / Filter 0,4 — совпадает с «основным» и «фильтром».
 */
function parseCapacityLine(label: string, value: string): RavenolCardCapacity {
  const qualifier = label.match(/\(([^()]+)\)/)?.[1] ?? "";
  const litres = parseLitres(value);
  const range = value.replace(/\s+/g, "").match(/^([0-9]+(?:[.,][0-9]+)?)-([0-9]+(?:[.,][0-9]+)?)/);
  const text = range
    ? `${range[1].replace(".", ",")}–${range[2].replace(".", ",")} л`
    : litres !== null && /л|l/i.test(value)
      ? formatLitres(litres)
      : clean(value);
  return { label: capitalize(clean(qualifier)) || "Объём", litres, text };
}

function labelledValues(body: string): string[] {
  const anchors = [...body.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)].map((match) => textOf(match[1])).filter(Boolean);
  return anchors.length ? anchors : textOf(body).split(/\s*,\s*/).filter(Boolean);
}

/** Строки «Метка: значения» из фрагмента продукта. */
function labelledParagraphs(html: string): Array<{ label: string; values: string[] }> {
  return [...html.matchAll(/<p[^>]*>\s*<b>([^<]+?):?\s*<\/b>([\s\S]*?)<\/p>/g)].map((match) => ({
    label: clean(decodeHtml(match[1])).replace(/:$/, ""),
    values: labelledValues(match[2]),
  }));
}

const APPROVAL_LABELS = /^(Одобрено производителем|Соответствие требованиям|Допуски|Спецификации)$/i;

function parseProduct(block: string): RavenolCardProduct | null {
  const name = textOf(block.match(/<h4>\s*<a\b[^>]*>([\s\S]*?)<\/a>\s*<\/h4>/)?.[1])
    || attr(block.match(/<img\b[^>]*alt="[^"]+"[^>]*>/)?.[0] ?? "", "alt");
  if (!name) return null;
  const code = block.match(/id="collapse_(?:articles|params)_([0-9A-Za-z-]+)"/)?.[1] ?? "";
  // Короткое описание — до вкладок; во вкладке «Полное описание» бывают те же
  // «<b>…:</b>» из маркетингового текста, их в допуски тянуть нельзя.
  const tabsAt = block.indexOf('class="node_product_tabs"');
  const summary = tabsAt >= 0 ? block.slice(0, tabsAt) : block;
  let viscosity = "";
  const specs: string[] = [];
  const approvals: string[] = [];
  for (const { label, values } of labelledParagraphs(summary)) {
    // «SAE:» на сайте с декабря 2026 подписано «Вязкость:».
    if (/^(SAE|Вязкость)$/i.test(label)) {
      viscosity ||= ravenolSaeGrade(`SAE ${values[0] ?? ""}`) || clean(values[0]);
    } else if (/^Аналоги OEM$/i.test(label)) {
      continue;
    } else if (APPROVAL_LABELS.test(label)) {
      approvals.push(...values);
    } else if (/^[A-Za-z][A-Za-z0-9 ./-]{0,20}$/.test(label)) {
      // API, ILSAC, ACEA, JASO… — класс вместе с меткой, как пишут в допусках.
      specs.push(...values.map((value) => `${label} ${value}`));
    }
  }
  viscosity ||= ravenolSaeGrade(name);
  const packs: RavenolCardPack[] = [];
  for (const pack of block.split(/<div class="\s*available_packing_item">/).slice(1)) {
    const volume = textOf(pack.match(/<b>\s*Объ[её]м:\s*<\/b>([\s\S]*?)<\/p>/)?.[1]);
    // Артикул бывает ссылкой в магазин, бывает просто текстом; под ним в <span>
    // полный заводской номер «1111103-001-01-999» — он не нужен. Нет артикула —
    // сайт пишет «-»; в карточке это пустая строка.
    const vendor = pack.match(/<div class="item_content_part vendor_code">([\s\S]*?)<\/div>/)?.[1] ?? "";
    const afterLabel = vendor.replace(/^[\s\S]*?Артикул:\s*<\/b>/, "").replace(/<span\b[\s\S]*?<\/span>/g, "");
    const article = (textOf(afterLabel).split(" ")[0] ?? "").replace(/^[-–—]$/, "");
    if (volume || article) packs.push({ volume, article });
  }
  const product: RavenolCardProduct = { code, name, viscosity, standards: uniqueText([...specs, ...approvals]) };
  const purpose = textOf(block.match(/<div class="node_product_item_preview_text">\s*<h5>([\s\S]*?)<\/h5>/)?.[1]);
  if (purpose) product.purpose = purpose;
  if (packs.length) product.packs = packs;
  return product;
}

/**
 * Заголовок узла: «Двигатель\n  2AR-FE / 5AR-FE <br> OEM: 19000-0V090, …».
 * Название и код шаблон сайта печатает разными строками — по ним и делим.
 */
function parseUnitTitle(inner: string): { title: string; code: string; oem: string[] } {
  const [head, ...rest] = inner.split(/<br\s*\/?>/i);
  const lines = decodeHtml(head.replace(/<[^>]*>/g, " ")).split(/\r?\n/).map(clean).filter(Boolean);
  const oemText = textOf(rest.join(" ")).replace(/^OEM:\s*/i, "");
  return {
    title: lines[0] ?? "",
    code: lines.slice(1).join(" "),
    oem: uniqueText(oemText.split(/\s*,\s*/).map(clean).filter(Boolean)),
  };
}

function parseUnit(segment: string): RavenolCardUnit | null {
  const heading = segment.match(/<h4 class="aggregate_node_title">([\s\S]*?)<\/h4>/)?.[1];
  if (!heading) return null;
  const { title, code, oem } = parseUnitTitle(heading);
  if (!title) return null;
  const kind = podborUnitKind(title);

  const description = segment.match(/<div class="col-md-6 aggregate_node_description_text">([\s\S]*?)<\/div>/)?.[1] ?? "";
  const capacities: RavenolCardCapacity[] = [];
  const intervals: RavenolCardInterval[] = [];
  for (const line of description.split(/<br\s*\/?>/i).map(textOf).filter(Boolean)) {
    const match = line.match(/^(.+?):\s*(.+)$/);
    if (!match) continue;
    if (/объ[её]м/i.test(match[1])) capacities.push(parseCapacityLine(match[1], match[2]));
    else intervals.push({ use: clean(match[1]), text: clean(match[2]) });
  }

  // Классы списка и карточки сайт дополняет («node_products_list unit_products_list»,
  // «node_product_item » с пробелом) — ищем по имени класса, не по точной строке.
  const listAt = segment.search(/<div class="node_products_list\b[^"]*">/);
  // Сырые продукты (название линейки, артикулы фасовок) — только для разбора:
  // наружу идут вязкость, тип жидкости и спецификации без марки.
  const rawProducts = (listAt >= 0 ? segment.slice(listAt) : "")
    .split(/<div class="node_product_item\s*">/)
    .slice(1)
    .map((block) => parseProduct(block))
    .filter((product): product is RavenolCardProduct => product !== null);
  const products = rawProducts.map((product) => publicCardProduct(product, kind));

  const main = capacities.find((capacity) => !/фильтр/i.test(capacity.label) && capacity.litres !== null);
  const unit: RavenolCardUnit = {
    kind,
    title,
    code,
    capacities,
    serviceFillLitres: main?.litres ?? null,
    intervals,
    viscosities: uniqueText(rawProducts.map((product) => product.viscosity)),
    fluidTypes: kind === "engine" ? [] : uniqueText(rawProducts.map((product) => ravenolFluidType(product.name))),
    products,
    standards: uniqueText(products.flatMap((product) => product.standards)),
  };
  if (oem.length) unit.oem = oem;
  return unit;
}

// ───────────────────────────── Фильтры ─────────────────────────────

const FILTER_CATEGORY: Record<string, PodborFilterAnalog["category"]> = {
  oil: "oil", air: "air", salon: "cabin", cabin: "cabin", fuel: "fuel", transmission: "transmission", akpp: "transmission",
};

function filterCategory(id: string, title: string): PodborFilterAnalog["category"] {
  const byId = FILTER_CATEGORY[id.toLowerCase()];
  if (byId) return byId;
  const text = title.toLowerCase();
  if (/масл/.test(text)) return "oil";
  if (/салон/.test(text)) return "cabin";
  if (/возд/.test(text)) return "air";
  if (/топлив/.test(text)) return "fuel";
  if (/акпп|кпп|короб|трансмис/.test(text)) return "transmission";
  return "other";
}

/** Слова в ссылке магазина, которые описывают фильтр, а не его марку. */
const FILTER_SLUG_WORDS = new Set([
  "filter", "filtr", "maslyanyy", "vozdushnyy", "salonnyy", "toplivnyy", "oil", "air", "salon", "cabin", "fuel", "transmission", "akpp",
]);

/**
 * Марка фильтра подборщика из ссылки магазина: «…/filtr-maslyanyy-alco-md-643/»,
 * «…/filter-alco-air-md-8994/» и номер → «ALCO». Не вышло — ALCO: подбор
 * фильтров у RAVENOL идёт по каталогу ALCO, так и написано в подвале сайта.
 */
function primaryFilterBrand(href: string, partNumber: string): string {
  const slug = urlTail(href.replace(/[?#].*$/, "")).toLowerCase();
  const part = partNumber.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const at = part ? slug.lastIndexOf(part) : -1;
  const words = at > 0 ? slug.slice(0, at).split("-").filter((word) => word && !FILTER_SLUG_WORDS.has(word)) : [];
  const word = words[words.length - 1] ?? "";
  return /^[a-z]{2,12}$/.test(word) ? word.toUpperCase() : "ALCO";
}

/**
 * Раздел «Фильтры для двигателя …»: у каждой категории (масляный, воздушный,
 * салонный, АКПП…) — фильтр подборщика и таблица «Аналоги» по брендам,
 * включая оригинальные номера (Toyota 04152-YZZA1). Категорию таблице даёт
 * data-filters_cat_id её блока описания.
 */
export function parseFilters(rawHtml: string): PodborFilterAnalog[] {
  const html = stripNoise(rawHtml);
  const start = html.indexOf('<section class="filters_section"');
  if (start < 0) return [];
  const end = html.indexOf("</section>", start);
  const section = html.slice(start, end > start ? end : undefined);
  const result: PodborFilterAnalog[] = [];
  const seen = new Set<string>();
  const normalize = (value: string) => value.toUpperCase().replace(/\s+/g, "");
  const primaries = new Set<string>();
  const push = (analog: PodborFilterAnalog) => {
    if (!analog.brand || !analog.partNumber) return;
    const part = `${analog.category}|${normalize(analog.brand)}|${normalize(analog.partNumber)}`;
    // Сам фильтр подборщика в чужой таблице аналогов — не аналог, а он же.
    if (!analog.primary && primaries.has(part)) return;
    // Аналоги разных вариантов одной категории (MS-6368 и угольный MS-6368C)
    // не сливаются: номер фильтра подборщика входит в ключ.
    const key = `${normalize(analog.analogOf ?? "")}|${part}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (analog.primary) primaries.add(part);
    result.push(analog);
  };

  for (const group of section.split('<div class="filters_engine_group">').slice(1)) {
    const groupTitle = textOf(group.match(/<div class="filters_engine_group-title">([\s\S]*?)<\/div>/)?.[1]);
    const titles = new Map<string, string>();
    /** sku_id фильтра подборщика → его номер: по нему таблица аналогов узнаёт, чья она. */
    const partBySku = new Map<string, string>();
    const descriptionsAt = group.indexOf("filters_engine_group-categories-description_container");
    const categoriesPart = descriptionsAt >= 0 ? group.slice(0, descriptionsAt) : group;
    const descriptionsPart = descriptionsAt >= 0 ? group.slice(descriptionsAt) : "";

    const categoryBlocks = categoriesPart.split(/<div class="filters_engine_group-category" data-filters_cat_id="/).slice(1);
    for (const block of categoryBlocks) {
      const id = block.slice(0, block.indexOf("\""));
      const title = textOf(block.match(/<h5>([\s\S]*?)<\/h5>/)?.[1]);
      titles.set(id, title);
      const category = filterCategory(id, title);
      for (const product of block.split("filters_engine_group-category-product_wrapp").slice(1)) {
        const link = product.match(/<div class="filter_title">\s*<h6>\s*<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/);
        if (!link) continue;
        const href = decodeHtml(link[1]);
        const partNumber = textOf(link[2]);
        // sku_id есть и в ссылке магазина, и у кнопки «Подробнее» (data-sku_id).
        const sku = href.match(/[?&]sku_id=([0-9]+)/)?.[1] ?? product.match(/data-sku_id="([0-9]+)"/)?.[1] ?? "";
        if (sku && partNumber) partBySku.set(sku, partNumber);
        push({ category, brand: primaryFilterBrand(href, partNumber), partNumber, group: groupTitle, primary: true });
      }
    }

    for (const block of descriptionsPart.split('class="filters_engine_group-product_description"').slice(1)) {
      const head = block.slice(0, block.indexOf(">") + 1);
      const id = head.match(/data-filters_cat_id="([^"]*)"/)?.[1] ?? block.match(/data-filters_cat_id="([^"]*)"/)?.[1] ?? "";
      const category = filterCategory(id, titles.get(id) ?? "");
      const sku = head.match(/data-filter_product_sku_id="([0-9]+)"/)?.[1] ?? block.match(/data-filter_product_sku_id="([0-9]+)"/)?.[1] ?? "";
      const analogOf = partBySku.get(sku);
      const crossesAt = block.indexOf("product_description-tab-crosses");
      if (crossesAt < 0) continue;
      const tableEnd = block.indexOf("</table>", crossesAt);
      const table = block.slice(crossesAt, tableEnd > crossesAt ? tableEnd : undefined);
      for (const row of table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
        const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]);
        if (cells.length < 2) continue;
        const brand = textOf(cells[0]);
        for (const partNumber of labelledValues(cells[1])) {
          const analog: PodborFilterAnalog = { category, brand, partNumber, group: groupTitle };
          if (analogOf) analog.analogOf = analogOf;
          push(analog);
        }
      }
    }
  }
  return result;
}

// ───────────────────────────── Страница модификации ─────────────────────────────

/** «год выпуска с 2011 по 2018» / «с 2020 по н.в.» → «2011 - 2018» / «2020 - по н.в.». */
function yearsFromText(text: string): string {
  // «год выпуска с 2011 по 2015»; с декабря 2026 — просто «(ACV51)с 2011 по 2015».
  const match = text.match(/(?:год выпуска\s*|(?<![А-Яа-яЁё]))с\s*((?:19|20)[0-9]{2})\s*по\s*((?:19|20)[0-9]{2}|н\.?\s*в\.?)/i);
  if (!match) return "";
  return /^(19|20)/.test(match[2]) ? `${match[1]} - ${match[2]}` : `${match[1]} - по н.в.`;
}

/**
 * Страница модификации → карточка узлов и фильтры. `path` — путь, по которому
 * страницу брали (он же sourceUrl); ссылки из шапки его уточняют.
 */
export function parseTypeDetails(rawHtml: string, path: string): PodborTypeDetails | null {
  const html = stripNoise(rawHtml);
  const links = headLinks(html);
  const typePath = links.get(3)?.path ?? podborPath(path, 3);
  if (!typePath) return null;
  const info = textOf(html.match(/<div class="rav_selection_head_info_container">([\s\S]*?)<\/div>/)?.[1]);
  const pageTitle = textOf(html.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
  const type = links.get(3)?.text ?? "";

  const nodeStarts = [...html.matchAll(/<div class="aggregate_node\b[^"]*"\s+id="anchor_aggregate_[0-9]+"/g)].map((match) => match.index ?? 0);
  const units = nodeStarts
    .map((start, index) => parseUnit(html.slice(start, nodeStarts[index + 1] ?? html.length)))
    .filter((unit): unit is RavenolCardUnit => unit !== null);
  if (!units.length && !type) return null;

  const engineFromUnits = units
    .filter((unit) => unit.kind === "engine")
    .flatMap((unit) => unit.code.split(/\s*\/\s*/).map((part) => clean(part).split(" ")[0] ?? ""))
    .filter((code) => /[0-9]/.test(code) && /[A-Za-z]/.test(code));
  const engineCodes = uniqueText([...engineFromUnits, ...parseTypeCodes(type).engineCodes]);
  const imageUrl = headImage(html);
  const years = yearsFromText(info) || yearsFromText(pageTitle);
  const model = links.get(2)?.text ?? "";
  const card: RavenolVehicleCard = {
    typeId: String(segmentId(lastSegment(typePath)) || lastSegment(typePath)),
    title: type,
    model,
    years,
    imageDataUrl: imageUrl,
    units,
    sourceUrl: "",
  };
  // Ссылки на страницу сайта (podborSourceUrl) наружу не отдаём: sourceUrl пустой.
  return publicTypeDetails({
    path: typePath,
    brand: links.get(1)?.text ?? "",
    model,
    type,
    years,
    imageUrl,
    engineCodes,
    card,
    filters: parseFilters(rawHtml),
    sourceUrl: "",
  });
}

// ───────────────────────────── Ответ наружу ─────────────────────────────
//
// Всё, что уходит на экран, — от имени сервиса: без марки каталога, без
// ссылок на его сайт, картинки через наш прокси по новому адресу. Эти же
// функции чистят ответы из общего кэша, разобранные до переименования, —
// поэтому они терпимы к старому виду и повторный вызов ничего не меняет.

function publicBrand(brand: PodborBrand): PodborBrand {
  return { ...brand, logoUrl: catalogImageSrc(brand.logoUrl) };
}

function publicModel(model: PodborModel): PodborModel {
  return { ...model, imageUrl: catalogImageSrc(model.imageUrl) };
}

function publicGroups(value: PodborGroupsResponse): PodborGroupsResponse {
  return {
    brand: value.brand ? publicBrand(value.brand) : null,
    groups: value.groups.map((group) => ({ ...group, imageUrl: catalogImageSrc(group.imageUrl), models: group.models.map(publicModel) })),
  };
}

function publicTypes(value: PodborTypesResponse): PodborTypesResponse {
  return { ...value, model: value.model ? publicModel(value.model) : null };
}

/** Карточка модификации для экрана; null — как есть. */
export function publicTypeDetails(details: PodborTypeDetails | null): PodborTypeDetails | null {
  if (!details) return null;
  return {
    ...details,
    imageUrl: catalogImageSrc(details.imageUrl),
    card: publicRavenolCard(details.card),
    // Аналог «марки каталога масел» в таблице фильтров — не фильтр для нас.
    filters: details.filters
      .filter((analog) => !BRAND_PATTERN.test(analog.brand))
      .map((analog) => (analog.group ? { ...analog, group: scrubBrand(analog.group) } : analog)),
    sourceUrl: "",
  };
}

function publicHit(hit: PodborSearchHit): PodborSearchHit {
  const result: PodborSearchHit = { ...hit, imageUrl: catalogImageSrc(hit.imageUrl) };
  if (hit.brandLogoUrl !== undefined) result.brandLogoUrl = catalogImageSrc(hit.brandLogoUrl);
  if (hit.engine !== undefined) result.engine = scrubBrand(hit.engine);
  return result;
}

/**
 * Пояснение выдачи из старого кэша — в нынешний текст. Сырой текст сайта
 * сюда не попадает никогда: отказ поиска отдаётся своим текстом.
 */
function publicNotice(notice: string | null | undefined, products: RavenolCardProduct[] | undefined): string | null {
  if (!notice) return notice ?? null;
  if (!BRAND_PATTERN.test(notice)) return notice;
  if (/без входа/i.test(notice)) return PODBOR_VIN_LIMIT_NOTICE;
  if (/не загрузилась/i.test(notice)) return PODBOR_PARTIAL_NOTICE;
  if (/не удалось разобрать/i.test(notice)) return PODBOR_UNPARSED_NOTICE;
  if (/масла, а не машины/i.test(notice) && products?.length) return podborProductsNotice(products);
  if (/не нашёл машину/i.test(notice)) return PODBOR_VIN_NOT_FOUND_NOTICE;
  return PODBOR_REFUSED_NOTICE;
}

/** Выдача поиска для экрана. */
export function publicSearchResponse(response: PodborSearchResponse): PodborSearchResponse {
  const result: PodborSearchResponse = { ...response, hits: response.hits.map(publicHit) };
  if (response.products) result.products = response.products.map((product) => publicCardProduct(product));
  if (response.notice !== undefined) result.notice = publicNotice(response.notice, response.products);
  return result;
}

// ───────────────────────────── Поиск ─────────────────────────────

export type PodborSearchPage = {
  hits: PodborSearchHit[];
  /** Сколько страниц выдачи у сайта (по 12 строк). */
  pages: number;
  /** Код отказа сайта: «free_limit_ip» — VIN без входа только уже запрашивавшиеся. */
  errorCode: string | null;
  /** Текст сайта над выдачей (причина отказа или «ничего не найдено»). */
  message: string;
  /** Продукты RAVENOL — выдача на запрос по вязкости, артикулу или допуску. */
  products: RavenolCardProduct[];
  /**
   * Машины на странице есть (ссылки на модификации, блоки выбора по VIN), а
   * разобрать их не вышло — сайт поменял вёрстку. Тогда нельзя писать «не
   * нашёл»: это была бы неправда.
   */
  unparsed: boolean;
};

function descrValue(items: string[], label: string): string {
  const prefix = `${label}:`;
  return clean(items.find((item) => item.startsWith(prefix))?.slice(prefix.length));
}

function hitKind(depth: PodborPathDepth): PodborSearchHit["kind"] {
  return depth === 3 ? "type" : depth === 2 ? "model" : "brand";
}

/**
 * Первая ссылка блока на страницу машины с её глубиной. Именно первая: за ней
 * идёт ссылка на марку (логотип), и непонятый путь модификации не должен
 * тихо превратиться в попадание «марка».
 */
function carLink(block: string): { path: string; depth: PodborPathDepth } | null {
  const href = block.match(/href="((?:https?:\/\/podbor\.ravenol\.ru)?\/1-cars\/[^"]*)"/i)?.[1];
  const depth = href ? podborPathDepth(decodeHtml(href)) : 0;
  return href && depth ? { path: podborPath(decodeHtml(href), depth) as string, depth } : null;
}

/**
 * Выбор из кандидатов по VIN/Frame. Живьём не снят: с нашего IP сайт без
 * входа упирается в free_limit_ip. Вёрстка взята из их rav_podbor_custom.js:
 * блоки .ravsearch_multi_item с data-vin_data_id, ссылкой на машину и
 * таблицей .ravsearch_multi_item-attributes (строки tr.engine,
 * tr.release_years…). Разбор нарочно терпимый: класс строки → значение из
 * последней ячейки; чего нет — берём из текста ссылки.
 */
function parseVinCandidates(html: string, seen: Set<string>): PodborSearchHit[] {
  const hits: PodborSearchHit[] = [];
  const blocks = html.split(/<div\b[^>]*\bclass="ravsearch_multi_item(?=[\s"])[^"]*"/).slice(1);
  for (const block of blocks) {
    const link = carLink(block);
    if (!link || seen.has(link.path)) continue;
    seen.add(link.path);
    const rows = new Map<string, string>();
    for (const row of block.matchAll(/<tr\b[^>]*\bclass="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row[2].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/g)].map((cell) => textOf(cell[1])).filter(Boolean);
      const value = cells[cells.length - 1];
      for (const name of row[1].split(/\s+/)) if (name && value && !rows.has(name)) rows.set(name, value);
    }
    // Первая ссылка на машину с текстом: у картинки своя ссылка, без текста.
    const linkText = [...block.matchAll(/<a\b[^>]*href="[^"]*\/1-cars\/[^"]*"[^>]*>([\s\S]*?)<\/a>/g)]
      .map((match) => textOf(match[1]))
      .find(Boolean)
      ?.replace(/^Подбор масла для\s*/i, "") ?? "";
    // «Toyota - Camry, XV50 / XV55 - Camry 2.5 16V…» — как в заголовке обычной выдачи.
    const [brandPart = "", modelPart = "", ...typeParts] = linkText.split(/\s+-\s+/);
    const hit: PodborSearchHit = {
      brand: rows.get("brand") ?? rows.get("manufacturer") ?? brandPart,
      model: link.depth >= 2 ? rows.get("model") ?? modelPart : "",
      type: link.depth >= 3 ? rows.get("type") ?? rows.get("modification") ?? (typeParts.join(" - ") || linkText) : "",
      years: rows.get("release_years") ?? rows.get("years") ?? "",
      imageUrl: podborImage(firstImageSrc(block)),
      path: link.path,
      kind: hitKind(link.depth),
    };
    const engine = rows.get("engine");
    if (engine) hit.engine = engine;
    hits.push(hit);
  }
  return hits;
}

/**
 * Выдача /search/?q=: карточки с картинкой модели, логотипом марки и полями
 * «Производитель/Модель/Двигатель/Тип/Годы»; на запрос по маслу — продукты
 * (тот же блок .node_product_item, что в карточке модификации).
 */
export function parseSearch(rawHtml: string): PodborSearchPage {
  const html = stripNoise(rawHtml);
  const errorCode = html.match(/data-error_code="([^"]+)"/)?.[1] ?? null;
  const resultText = html.match(/<div class="search_query_result_text[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/)?.[1] ?? "";
  const heading = textOf(resultText.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1]);
  const note = textOf(resultText.match(/<p[^>]*>([\s\S]*?)<\/p>/)?.[1]);
  const message = errorCode ? heading : note;

  const hits: PodborSearchHit[] = [];
  const seen = new Set<string>();
  for (const block of html.split('<div class="ravsearch_item col-12"').slice(1)) {
    const link = carLink(block);
    if (!link || seen.has(link.path)) continue;
    const { path, depth } = link;
    seen.add(path);
    const items = [...block.matchAll(/<span class="ravsearch_item_title_descr_item">([\s\S]*?)<\/span>/g)].map((match) => textOf(match[1]));
    const imageBlock = block.match(/<div class="ravsearch_item_image[^"]*">([\s\S]*?)<\/div>/)?.[1] ?? "";
    const logoBlock = block.match(/<div class="ravsearch_item_brand_image">([\s\S]*?)<\/div>/)?.[1] ?? "";
    const hit: PodborSearchHit = {
      brand: descrValue(items, "Производитель"),
      model: depth >= 2 ? descrValue(items, "Модель") : "",
      type: depth >= 3 ? descrValue(items, "Тип") : "",
      years: descrValue(items, "Годы выпуска"),
      imageUrl: podborImage(firstImageSrc(imageBlock)),
      path,
      kind: hitKind(depth),
    };
    const engine = descrValue(items, "Двигатель");
    if (engine) hit.engine = engine;
    const logo = podborImage(firstImageSrc(logoBlock));
    if (logo) hit.brandLogoUrl = logo;
    hits.push(hit);
  }
  hits.push(...parseVinCandidates(html, seen));

  // Классы списка и карточки сайт дополняет («node_products_list unit_products_list»,
  // «node_product_item » с пробелом) — ищем по имени класса, не по точной строке.
  const listAt = html.search(/<div class="node_products_list\b[^"]*">/);
  // Масла из выдачи — без названия линейки и артикулов: вязкость, назначение, спецификации.
  const products = listAt < 0
    ? []
    : html.slice(listAt)
      .split(/<div class="node_product_item\s*">/)
      .slice(1)
      .map((block) => parseProduct(block))
      .filter((product): product is RavenolCardProduct => product !== null)
      .map((product) => publicCardProduct(product));

  // Страница модификации (если сайт вдруг перенаправил на неё с поиска) и
  // любые ссылки на модификации — признак, что машины на странице есть.
  const unparsed = !hits.length && (/\bravsearch_multi_item\b/.test(html)
    || [...html.matchAll(/href="([^"]*\/1-cars\/[^"]*)"/g)].some((match) => podborPathDepth(decodeHtml(match[1])) === 3));

  const pagination = html.match(/<div class="pagination[^"]*">([\s\S]*?)<\/div>/)?.[1] ?? "";
  const pageNumbers = [...pagination.matchAll(/[?&](?:amp;)?page=([0-9]+)/g)].map((match) => Number(match[1]));
  return { hits, pages: Math.max(1, ...pageNumbers), errorCode, message, products, unparsed };
}

/** 17 знаков без I/O/Q — VIN; «ASV50-3012345» — японский номер кузова (Frame). */
export function isVinOrFrame(query: string): "vin" | "frame" | null {
  const text = clean(query).toUpperCase();
  if (/^[A-HJ-NPR-Z0-9]{17}$/.test(text) && /[0-9]/.test(text) && /[A-Z]/.test(text)) return "vin";
  if (/^[A-Z0-9]{2,8}-[0-9]{4,8}$/.test(text) && /[A-Z]/.test(text)) return "frame";
  return null;
}

/** Одна машина в выдаче по VIN — это и есть расшифровка; разные марки/модели — не угадываем. */
function vinSummary(hits: PodborSearchHit[]): PodborVinInfo | null {
  const types = hits.filter((hit) => hit.brand && hit.model);
  if (!types.length) return null;
  const first = types[0];
  if (types.some((hit) => hit.brand !== first.brand || hit.model !== first.model)) return null;
  return { brand: first.brand, model: first.model, years: first.years };
}

export const PODBOR_VIN_LIMIT_NOTICE =
  "По VIN/Frame каталог NNN Service находит не все машины. Выберите марку и модель вручную или найдите по модели и мотору.";
export const PODBOR_PARTIAL_NOTICE =
  "Часть выдачи каталога NNN Service не загрузилась — показано не всё. Повторите поиск через минуту или уточните запрос.";
export const PODBOR_UNPARSED_NOTICE =
  "В каталоге NNN Service что-то нашлось, но выдачу не удалось разобрать. Выберите машину по марке и модели.";
export const PODBOR_VIN_NOT_FOUND_NOTICE = "Каталог NNN Service не нашёл машину по этому VIN/Frame.";
/** Сайт отказал в поиске не по лимиту VIN. Его собственный текст на экран не идёт. */
export const PODBOR_REFUSED_NOTICE = "Каталог NNN Service сейчас не выполнил поиск — выберите марку и модель вручную.";

/**
 * Запрос по маслу: машин нет, есть продукты — говорим об этом, а не «ничего не
 * найдено». Названия масел не перечисляем: это линейки чужой марки.
 */
export function podborProductsNotice(products: RavenolCardProduct[]): string {
  return `По этому запросу в каталоге NNN Service нашлись масла, а не машины: ${products.length} шт. Чтобы подобрать масло к машине, ищите по марке, модели или мотору.`;
}

// ───────────────────────────── Загрузка ─────────────────────────────

export class PodborFetchError extends Error {
  /** HTTP-статус для ответа нашего API: 400 — плохой запрос, 502/504 — сайт RAVENOL. */
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = "PodborFetchError";
    this.status = status;
  }
}

type Limiter = { active: number; queue: Array<() => void> };
const globalForPodbor = globalThis as unknown as {
  nnnPodborPages?: Limiter;
  nnnPodborImages?: Limiter;
  nnnPodborImageInflight?: Map<string, Promise<PodborImage | null>>;
  nnnPodborImageMemory?: { images: Map<string, { image: PodborImage; expiresAt: number }>; bytes: number; misses: Map<string, number> };
};
/** Отдельные очереди страниц и картинок: сетка из 60 картинок не должна задерживать карточку машины. */
const pageLimiter = (globalForPodbor.nnnPodborPages ??= { active: 0, queue: [] });
const imageLimiter = (globalForPodbor.nnnPodborImages ??= { active: 0, queue: [] });
const imageInflight = (globalForPodbor.nnnPodborImageInflight ??= new Map());

/**
 * Не больше MAX_PARALLEL запросов одновременно. Освободившийся слот передаётся
 * ждущему напрямую, без «отпустить и занять снова»: иначе между этими шагами
 * новый вызов успевал проскочить пятым.
 */
async function limited<T>(limiter: Limiter, task: () => Promise<T>): Promise<T> {
  if (limiter.active >= MAX_PARALLEL) await new Promise<void>((resolve) => limiter.queue.push(resolve));
  else limiter.active += 1;
  try {
    return await task();
  } finally {
    const next = limiter.queue.shift();
    if (next) next();
    else limiter.active -= 1;
  }
}

/**
 * Запрос к RAVENOL с одним сроком на ВСЁ: заголовки и чтение тела. Раньше
 * таймер снимался, как только пришли заголовки, а тело страницы (1–1,6 МБ)
 * читалось уже без срока: сайт отдал начало и замолчал — и слот очереди
 * висел до таймаута undici (минуты), а за ним вставал весь подборщик.
 * Теперь по сроку запрос обрывается (signal), тело отменяется, и вызов
 * падает с 504, даже если поток сам на отмену не реагирует.
 */
async function fetchWithin<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  read: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = () => new PodborFetchError(`Каталог NNN Service не ответил за ${Math.max(1, Math.round(timeoutMs / 1000))} с`, 504);
  let response: Response | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      // Отменённое тело освобождает соединение; поток под читателем
      // отменить нельзя — его закрывает сам signal или reader.cancel в read.
      response?.body?.cancel().catch(() => undefined);
      reject(timeoutError());
    }, timeoutMs);
  });
  const work = (async () => {
    try {
      response = await fetch(url, { ...init, signal: controller.signal, cache: "no-store" });
    } catch (error) {
      if (controller.signal.aborted) throw timeoutError();
      // Сырой текст сетевой ошибки не пробрасываем: в нём бывает адрес чужого сайта.
      console.warn("[ravenol-podbor] сеть:", error instanceof Error ? error.message : String(error));
      throw new PodborFetchError("Каталог NNN Service временно недоступен");
    }
    try {
      return await read(response, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw timeoutError();
      throw error;
    }
  })();
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Таймауты загрузки: страница — 10 с, картинка — 8 с, считая чтение тела.
 * Изменяемые — тесты ставят миллисекунды, чтобы не ждать по-настоящему.
 */
export const PODBOR_TIMEOUTS = { page: FETCH_TIMEOUT_MS, image: IMAGE_TIMEOUT_MS };

/**
 * HTML страницы подборщика. `path` уже проверен (podborPath/«/search/»), так
 * что запрос уходит только на podbor.ravenol.ru. 404 → null: такой машины у
 * сайта нет, это не сбой.
 */
async function fetchPodborHtml(path: string, query?: Record<string, string>): Promise<string | null> {
  const search = query ? `?${new URLSearchParams(query).toString().replace(/\+/g, "%20")}` : "";
  const url = `${PODBOR_ORIGIN}${encodeURI(path)}${search}`;
  return limited(pageLimiter, () => fetchWithin(url, {
    headers: { Accept: "text/html,application/xhtml+xml", "Accept-Language": "ru-RU,ru;q=0.9", "User-Agent": USER_AGENT },
    redirect: "follow",
  }, PODBOR_TIMEOUTS.page, async (response, signal) => {
    // Редирект мог увести с сайта — такую страницу не разбираем.
    if (response.url && !response.url.startsWith(`${PODBOR_ORIGIN}/`)) {
      await response.body?.cancel().catch(() => undefined);
      throw new PodborFetchError("Каталог NNN Service временно недоступен");
    }
    if (response.status === 404 || !response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404) return null;
      throw new PodborFetchError(`Каталог NNN Service ответил ошибкой ${response.status}`);
    }
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > MAX_HTML_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new PodborFetchError("Ответ каталога NNN Service слишком большой");
    }
    const body = await readLimited(response, MAX_HTML_BYTES, signal);
    if (!body) throw new PodborFetchError("Ответ каталога NNN Service слишком большой");
    return new TextDecoder("utf-8").decode(body);
  }));
}

// ───────────────────────────── Публичные функции ─────────────────────────────

export async function getPodborBrands(): Promise<PodborBrand[]> {
  const brands = await cached(BRANDS_KEY, TTL.brands, async () => {
    const html = await fetchPodborHtml("/1-cars/");
    if (!html) throw new PodborFetchError("Каталог NNN Service не отдал список марок");
    return parseBrands(html);
  // Меньше двадцати марок — сайт отдал не ту страницу; такое на месяц не запоминаем.
  }, { store: (brands) => brands.length >= 20 });
  // Кэш мог сохранить ссылки на логотипы по старому адресу прокси.
  return brands.map(publicBrand);
}

export async function getPodborGroups(brandSlug: string): Promise<PodborGroupsResponse> {
  const slug = podborBrandSlug(brandSlug);
  if (!slug) throw new PodborFetchError("Неверная марка", 400);
  const result = await cached(`${KEY}groups:${slug}`, TTL.groups, async () => {
    const html = await fetchPodborHtml(`/1-cars/${slug}/`);
    return html ? parseGroups(html) : { brand: null, groups: [] };
  }, { store: (value) => value.groups.length > 0 });
  // Логотип, популярность и метки VIN берём из списка марок, если он уже в
  // кэше: на странице марки их нет. Лишнего запроса ради этого не делаем.
  const brands = await cacheGet<PodborBrand[]>(BRANDS_KEY).catch(() => null);
  const known = brands?.find((brand) => brand.slug === slug);
  return publicGroups(known ? { ...result, brand: known } : result);
}

export async function getPodborTypes(modelPath: string): Promise<PodborTypesResponse> {
  const path = podborPath(modelPath, 2);
  if (!path) throw new PodborFetchError("Неверный путь модели", 400);
  const result = await cached(`${KEY}types:${path}`, TTL.types, async () => {
    const html = await fetchPodborHtml(path);
    return html ? parseTypes(html) : { model: null, types: [] };
  }, { store: (value) => value.types.length > 0 });
  // Годы модели — с плитки на странице марки, если она уже в кэше: там они
  // «как на сайте» («2011 - 2018»), а не посчитанные по модификациям.
  if (result.model) {
    const brandSlug = podborSegments(path)[0] ?? "";
    const groups = await cacheGet<PodborGroupsResponse>(`${KEY}groups:${brandSlug}`).catch(() => null);
    const tile = groups?.groups.flatMap((group) => group.models).find((model) => model.path === path);
    if (tile) return publicTypes({ ...result, model: { ...result.model, years: tile.years || result.model.years, imageUrl: result.model.imageUrl ?? tile.imageUrl } });
  }
  return publicTypes(result);
}

export async function getPodborType(typePath: string): Promise<PodborTypeDetails | null> {
  const path = podborPath(typePath, 3);
  if (!path) throw new PodborFetchError("Неверный путь модификации", 400);
  // Наружу — через publicTypeDetails: карточки из кэша, разобранные до
  // переименования, хранят названия масел и ссылку на страницу сайта.
  return publicTypeDetails(await cached(`${KEY}type:${path}`, TTL.type, async () => {
    const html = await fetchPodborHtml(path);
    return html ? parseTypeDetails(html, path) : null;
  }, { store: (details) => details !== null && details.card.units.length > 0 }));
}

/** Попадания в марку по самому запросу: «toyota», «toyota camry» → плитка Toyota. */
function brandHits(query: string, brands: PodborBrand[] | null): PodborSearchHit[] {
  if (!brands?.length) return [];
  const words = clean(query).toLowerCase().split(" ");
  const whole = brandKey(query);
  const first = brandKey(words[0] ?? "");
  return brands
    .filter((brand) => {
      const key = brandKey(brand.name);
      return key.length >= 2 && (key === whole || key === first);
    })
    .slice(0, 3)
    .map((brand) => ({ brand: brand.name, model: "", type: "", years: "", imageUrl: brand.logoUrl, path: `/1-cars/${brand.slug}/`, kind: "brand" as const, brandLogoUrl: brand.logoUrl }));
}

export async function searchPodbor(rawQuery: string): Promise<PodborSearchResponse> {
  const query = clean(rawQuery).slice(0, 80);
  if (query.length < 2) throw new PodborFetchError("Запрос слишком короткий", 400);
  const vinKind = isVinOrFrame(query);
  const siteQuery = vinKind ? query.toUpperCase() : query;
  const response = await cached(`${KEY}search:${siteQuery.toLowerCase()}`, TTL.search, async (): Promise<PodborSearchResponse> => {
    const first = await fetchPodborHtml("/search/", { q: siteQuery });
    if (!first) return { hits: [], vin: null, more: false, notice: null };
    const page = parseSearch(first);
    if (page.errorCode) {
      return {
        hits: [],
        vin: null,
        more: false,
        // Текст сайта (page.message) на экран не идёт: там их имя и призыв зарегистрироваться.
        notice: page.errorCode === "free_limit_ip" ? PODBOR_VIN_LIMIT_NOTICE : PODBOR_REFUSED_NOTICE,
      };
    }
    const hits = [...page.hits];
    let partial = false;
    if (page.pages > 1) {
      const rest = await Promise.all(
        Array.from({ length: Math.min(page.pages, SEARCH_PAGES) - 1 }, (_, index) =>
          fetchPodborHtml("/search/", { q: siteQuery, page: String(index + 2) }).catch(() => null),
        ),
      );
      const seen = new Set(hits.map((hit) => hit.path));
      for (const html of rest) {
        // Страница не пришла (таймаут, 503) — выдача неполная, и выдавать её
        // за полную на сутки нельзя: пропавшие модификации было бы не найти.
        if (!html) partial = true;
        for (const hit of html ? parseSearch(html).hits : []) {
          if (seen.has(hit.path)) continue;
          seen.add(hit.path);
          hits.push(hit);
        }
      }
    }
    const vin = vinKind ? vinSummary(hits) : null;
    const result: PodborSearchResponse = { hits, vin, more: partial || page.pages > SEARCH_PAGES, notice: null };
    if (page.products.length) result.products = page.products;
    if (partial) result.notice = PODBOR_PARTIAL_NOTICE;
    else if (!hits.length && page.unparsed) result.notice = PODBOR_UNPARSED_NOTICE;
    else if (!hits.length && page.products.length) result.notice = podborProductsNotice(page.products);
    else if (vinKind && !hits.length) result.notice = PODBOR_VIN_NOT_FOUND_NOTICE;
    return result;
  }, {
    ttl: (value) => value.notice === PODBOR_PARTIAL_NOTICE || value.notice === PODBOR_UNPARSED_NOTICE
      ? TTL.searchPartial
      : value.hits.length || value.products?.length ? TTL.search : TTL.searchEmpty,
  });

  // Выдача из кэша могла быть разобрана до переименования — чистится на выходе.
  if (vinKind) return publicSearchResponse(response);
  const brands = await cacheGet<PodborBrand[]>(BRANDS_KEY).catch(() => null);
  const extra = brandHits(query, brands).filter((hit) => !response.hits.some((existing) => existing.path === hit.path));
  return publicSearchResponse(extra.length ? { ...response, hits: [...extra, ...response.hits] } : response);
}

/** Ответ маршрута подборщика вместе с действием — по нему решается, можно ли его кэшировать. */
export type PodborAnswer =
  | { action: "brands"; body: PodborBrandsResponse }
  | { action: "groups"; body: PodborGroupsResponse }
  | { action: "types"; body: PodborTypesResponse }
  | { action: "type"; body: PodborTypeResponse }
  | { action: "search"; body: PodborSearchResponse };

/**
 * Пустой ли ответ: 0 марок, рядов или модификаций, нет карточки (или в ней ни
 * одного узла), в выдаче ни машин, ни масел.
 *
 * Зачем. Пустоту браузеру держать нельзя: её почти всегда даёт не машина, а
 * минутная беда — RAVENOL отдал заглушку, 404 на переезде страницы, лимит по
 * VIN без входа. Сервер такие ответы и так не запоминает (или держит минуты),
 * а браузер с «private, max-age» хранил пустой список до часа: менеджер жал
 * «обновить», а видел ту же пустоту из своего кэша. Такие ответы идут с
 * no-store; непустые кэшируются, как раньше.
 */
export function podborAnswerIsEmpty(answer: PodborAnswer): boolean {
  switch (answer.action) {
    case "brands":
      return answer.body.brands.length === 0;
    case "groups":
      return answer.body.groups.length === 0;
    case "types":
      return answer.body.types.length === 0;
    case "type":
      // Карточка без узлов — та же пустота: ни масла, ни объёмов; сервер её тоже не запоминает.
      return answer.body.details === null || answer.body.details.card.units.length === 0;
    case "search":
      // Выдача по артикулу масла — не пустая: машин нет, но продукты есть.
      // Одни попадания-марки — тоже пустота: их сервер добавляет из своего
      // списка марок почти к любому запросу, даже когда RAVENOL отдал капчу.
      return answer.body.hits.every((hit) => hit.kind === "brand") && !answer.body.products?.length;
  }
}

// ───────────────────────────── Картинки ─────────────────────────────

export type PodborImage = { body: Uint8Array; contentType: string };

/** SVG не пропускаем никогда: это документ со скриптами, а не картинка. */
const IMAGE_TYPES = /^image\/(png|jpeg|webp|gif)$/;

/**
 * Тело ответа не больше `limit` байт; больше — null. По сигналу (срок вышел)
 * читатель отменяется: поток мог замолчать на полуслове, и держать под ним
 * соединение и слот очереди нельзя.
 */
async function readLimited(response: Response, limit: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const stop = () => { reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      // Отмена завершает чтение как «done» — обрезок за целую страницу не выдаём.
      if (signal?.aborted) throw new PodborFetchError("Каталог NNN Service не дослал ответ", 504);
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Кэш картинок на сервере — в памяти процесса, а не в общем кэше: Redis у нас
 * на 128 МБ с вытеснением старого, и сотни картинок по 100–450 КБ выдавили бы
 * оттуда ответы каталогов по VIN. Здесь — до 48 МБ (150–400 картинок), неделю;
 * самые давно нужные уходят первыми. Переживает все запросы, но не перезапуск
 * — после него картинка один раз снова идёт к RAVENOL. Браузер держит свою
 * копию месяц (Cache-Control в маршруте), так что сюда приходят в основном
 * новые телефоны и браузеры.
 *
 * «Картинки нет» запоминается на час отдельно (только номер): иначе перебор
 * несуществующих номеров каждый раз уходил бы к RAVENOL.
 */
const IMAGE_MEMORY_BYTES = 48 * 1024 * 1024;
const IMAGE_MEMORY_TTL_MS = 7 * DAY * 1000;
const IMAGE_MISS_TTL_MS = 60 * 60 * 1000;
const IMAGE_MISS_LIMIT = 5_000;
/**
 * Сколько картинок может ждать своей очереди к RAVENOL. Сетка Toyota — 65
 * рядов; двум-трём экранам сразу хватает с запасом. Дальше — 503, а не
 * бесконечная очередь, которая растёт от чьего-то перебора.
 */
export const PODBOR_IMAGE_QUEUE_LIMIT = 200;

type ImageMemory = { images: Map<string, { image: PodborImage; expiresAt: number }>; bytes: number; misses: Map<string, number> };
const imageMemory: ImageMemory = (globalForPodbor.nnnPodborImageMemory ??= { images: new Map(), bytes: 0, misses: new Map() });

function forgetImage(src: string) {
  const entry = imageMemory.images.get(src);
  if (!entry) return;
  imageMemory.images.delete(src);
  imageMemory.bytes -= entry.image.body.byteLength;
}

function rememberImage(src: string, image: PodborImage) {
  const size = image.body.byteLength;
  if (size > IMAGE_MEMORY_BYTES / 16) return;
  forgetImage(src);
  // Карта хранит порядок вставки: первыми выходят самые давно нужные.
  while (imageMemory.bytes + size > IMAGE_MEMORY_BYTES && imageMemory.images.size) {
    forgetImage(imageMemory.images.keys().next().value as string);
  }
  imageMemory.images.set(src, { image, expiresAt: Date.now() + IMAGE_MEMORY_TTL_MS });
  imageMemory.bytes += size;
  imageMemory.misses.delete(src);
}

function rememberMissingImage(src: string) {
  if (imageMemory.misses.size >= IMAGE_MISS_LIMIT) imageMemory.misses.delete(imageMemory.misses.keys().next().value as string);
  imageMemory.misses.set(src, Date.now() + IMAGE_MISS_TTL_MS);
}

/** Картинка из памяти; null — «её нет» (запомнено); undefined — не знаем, надо идти к RAVENOL. */
function knownImage(src: string): PodborImage | null | undefined {
  const now = Date.now();
  const entry = imageMemory.images.get(src);
  if (entry) {
    if (entry.expiresAt > now) {
      imageMemory.images.delete(src);
      imageMemory.images.set(src, entry);
      return entry.image;
    }
    forgetImage(src);
  }
  const missUntil = imageMemory.misses.get(src);
  if (missUntil !== undefined) {
    if (missUntil > now) return null;
    imageMemory.misses.delete(src);
  }
  return undefined;
}

/** Для тестов: забыть картинки в памяти. */
export function clearPodborImageMemory() {
  imageMemory.images.clear();
  imageMemory.misses.clear();
  imageMemory.bytes = 0;
}

/**
 * Картинка модели или логотип марки с ws.ravenol.su. src — строго
 * «models|brands/<число>.<png|jpg|webp>». Несуществующую картинку их сервер
 * отдаёт как 200 text/html — это тоже null (404 у нас).
 */
export async function fetchPodborImage(src: string): Promise<PodborImage | null> {
  if (!PODBOR_IMAGE_SRC_RE.test(src)) throw new PodborFetchError("Неверный адрес картинки", 400);
  const known = knownImage(src);
  if (known !== undefined) return known;
  const running = imageInflight.get(src);
  if (running) return running;
  if (imageLimiter.queue.length >= PODBOR_IMAGE_QUEUE_LIMIT) {
    throw new PodborFetchError("Картинки каталога NNN Service сейчас в очереди — повторите чуть позже", 503);
  }
  const pending = limited(imageLimiter, () => fetchWithin(`${PODBOR_IMAGE_HOST}${src}`, {
    headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5", "User-Agent": USER_AGENT },
    redirect: "error",
  }, PODBOR_TIMEOUTS.image, async (response, signal): Promise<PodborImage | null> => {
    const contentType = clean(response.headers.get("content-type")?.split(";")[0]).toLowerCase();
    if (response.status === 404 || response.status === 410 || !response.ok || !IMAGE_TYPES.test(contentType)
      || Number(response.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 || response.status === 410 || response.ok) return null;
      throw new PodborFetchError(`Картинка каталога NNN Service: ответ ${response.status}`);
    }
    const body = await readLimited(response, MAX_IMAGE_BYTES, signal);
    return body ? { body, contentType } : null;
  }))
    .then((image) => {
      // Запоминаются и картинка, и её отсутствие; сбой сети — нет: он временный.
      if (image) rememberImage(src, image);
      else rememberMissingImage(src);
      return image;
    })
    .finally(() => imageInflight.delete(src));
  imageInflight.set(src, pending);
  return pending;
}

