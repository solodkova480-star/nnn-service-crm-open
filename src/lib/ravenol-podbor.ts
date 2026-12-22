/**
 * Подборщик RAVENOL (podbor.ravenol.ru) в нашем интерфейсе — «1 в 1» по
 * структуре: марки с логотипами → модельные ряды с картинками → поколения →
 * модификации (Тип | Производство) → карточка узлов с объёмами, интервалами,
 * рекомендованными продуктами и аналогами фильтров. Плюс строка поиска
 * «VIN / Frame, марка, модель, тип, агрегат».
 *
 * Это общий КОНТРАКТ сервера (/api/catalog/vehicles) и экрана стойки, поэтому
 * файл без server-only: типы, podborImage и проверки пути нужны обеим
 * сторонам. Имена и поля не переименовывать — по ним одновременно пишется UI;
 * новое добавлять только необязательными полями.
 */

import type { RavenolCardProduct, RavenolVehicleCard } from "./ravenol-card";

export type PodborBrand = {
  /** Числовой id марки у RAVENOL (535 у Toyota) — он же номер логотипа brands/{id}. */
  id: number;
  /** Сегмент пути «535-toyota» — параметр brand для action=groups. */
  slug: string;
  /** Как на сайте: «Toyota», «ВАЗ», «GWM Tank», «LIXIANG». */
  name: string;
  /** Наш прокси-URL логотипа или null. */
  logoUrl: string | null;
  /** Марки, которые реально ездят в Казахстане, — показываем первыми. */
  popular: boolean;
  /** На плитке сайта метка «VIN»: RAVENOL умеет искать эту марку по VIN. */
  vinSearch?: boolean;
  /** Метка «FRAME»: японский номер кузова (ASV50-3012345) тоже ищется. */
  frameSearch?: boolean;
};

export type PodborModel = {
  id: number;
  /** Сегмент пути «2326-camry-xv50». */
  slug: string;
  /** Как на сайте: «Camry, XV50 / XV55». */
  name: string;
  /** «2011 - 2018» или «2025 - по н.в.» — как на сайте. */
  years: string;
  imageUrl: string | null;
  /** «/1-cars/535-toyota/2326-camry-xv50/» — параметр model для action=types. */
  path: string;
};

export type PodborModelGroup = {
  /** id группы у RAVENOL («1 серия», «Camry»); "0" — их «Другие модели»; "" — модели без группы. */
  id: string;
  /** «1 серия»; для моделей без группы — название марки. */
  name: string;
  /** «2004 - » — как в подписи «1 серия (2004 - )». */
  years: string;
  imageUrl: string | null;
  models: PodborModel[];
};

export type PodborType = {
  id: number;
  /** Сегмент пути «6734-camry-2-5-16v-can-asv50». */
  slug: string;
  /** «Camry 2.5 16V 2WD (2AR-FE/5AR-FE) (ASV50/ASV50L/ASV50R)» — как на сайте. */
  name: string;
  /** «2011 - 2018». */
  years: string;
  /** Коды моторов из скобок имени: ["2AR-FE", "5AR-FE"]. */
  engineCodes: string[];
  /** Коды кузова из скобок имени: ["ASV50", "ASV50L", "ASV50R"]. */
  bodyCodes: string[];
  /** Полный путь модификации — параметр path для action=type. */
  path: string;
};

export type PodborSearchHit = {
  /** «Toyota». */
  brand: string;
  /** «Camry, XV50 / XV55»; пусто для попадания в марку. */
  model: string;
  /** «Camry 2.5 16V 2WD (2AR-FE/5AR-FE) (ASV50…)»; пусто для марки/модели. */
  type: string;
  years: string;
  imageUrl: string | null;
  /** Путь на сайте: марка → action=groups (slug из пути), модель → action=types, тип → action=type. */
  path: string;
  kind: "type" | "model" | "brand";
  /** «Двигатель: 2MZ-FE» из выдачи RAVENOL. */
  engine?: string;
  /** Логотип марки рядом с попаданием. */
  brandLogoUrl?: string | null;
};

export type PodborFilterAnalog = {
  category: "oil" | "air" | "cabin" | "fuel" | "transmission" | "other";
  /** «FILTRON»; для оригинала — марка машины: «Toyota». */
  brand: string;
  /** «OE685/1». */
  partNumber: string;
  /** Для какого мотора подобран: «Фильтры для двигателя 2500 (XV50), 2AR-FE, 133 KW». */
  group?: string;
  /** Сам фильтр подборщика (ALCO), к которому RAVENOL перечисляет аналоги. */
  primary?: boolean;
  /**
   * Номер фильтра подборщика, к которому относится этот аналог: «MS-6368C».
   * У одной категории бывает несколько вариантов (салонный обычный, угольный,
   * антибактериальный) — у каждого своя таблица аналогов, и путать их нельзя.
   */
  analogOf?: string;
};

export type PodborTypeDetails = {
  path: string;
  brand: string;
  model: string;
  type: string;
  years: string;
  imageUrl: string | null;
  engineCodes: string[];
  /** Карточка узлов; card.imageDataUrl здесь — наш прокси-URL картинки модели. */
  card: RavenolVehicleCard;
  filters: PodborFilterAnalog[];
  /** Всегда "": ссылки на чужой сайт наружу не отдаются (поле оставлено ради старых клиентов). */
  sourceUrl: string;
};

/** Ответ action=search: VIN-расшифровка, если строка похожа на VIN и сайт её понял. */
export type PodborVinInfo = { brand: string; model: string; years: string };

export type PodborBrandsResponse = { brands: PodborBrand[] };
export type PodborGroupsResponse = { brand: PodborBrand | null; groups: PodborModelGroup[] };
export type PodborTypesResponse = { model: PodborModel | null; types: PodborType[] };
export type PodborTypeResponse = { details: PodborTypeDetails | null };
export type PodborSearchResponse = {
  hits: PodborSearchHit[];
  vin?: PodborVinInfo | null;
  /** У RAVENOL есть ещё страницы выдачи сверх показанных — стоит уточнить запрос. */
  more?: boolean;
  /** Пояснение для человека: почему по VIN пусто (лимит сайта без входа и т. п.). */
  notice?: string | null;
  /**
   * Продукты RAVENOL, если запрос был по маслу: вязкость «5W-30», артикул
   * «1111103-004», допуск «MB 229.51». Сайт на такой запрос отдаёт масла, а не
   * машины, — без этого поля выдача выглядела бы как «ничего не найдено».
   */
  products?: RavenolCardProduct[];
};

export const PODBOR_API = "/api/catalog/vehicles";
// GET ${PODBOR_API}?action=brands → { brands: PodborBrand[] }
// GET ?action=groups&brand=<slug «535-toyota»> → { brand: PodborBrand|null; groups: PodborModelGroup[] }  (модели без группы — группа с id "" и name марки)
// GET ?action=types&model=<path «/1-cars/535-toyota/2326-camry-xv50/»> → { model: PodborModel|null; types: PodborType[] }
// GET ?action=type&path=<path модификации> → { details: PodborTypeDetails|null }
// GET ?action=search&q=<строка> → { hits: PodborSearchHit[]; vin?: { brand; model; years }|null; more?; notice?; products? }
// Картинки: imageUrl/logoUrl — наш прокси "/api/catalog/image?src=models%2F2326.png" (или brands%2F535.png).
// Ошибка: { error: string } со статусом 502/400/401.

export const PODBOR_IMAGE_API = "/api/catalog/image";

/** Подбор масла по модификации (search / recommend / card) — POST, тело JSON. */
export const CATALOG_OIL_API = "/api/catalog/oil";

/**
 * Прежние адреса тех же маршрутов. Их понимает разбор картинок (старые
 * черновики стойки и sessionStorage хранят ссылки с этим префиксом), а сами
 * маршруты остаются двойниками новых для вкладок, открытых до выкладки.
 * Новые ссылки с этим префиксом не собираются.
 */
export const LEGACY_PODBOR_API = "/api/ravenol/podbor";
export const LEGACY_PODBOR_IMAGE_API = "/api/ravenol/podbor/image";

/** Сайт подборщика: ссылки на страницы и origin, который сервер вырезает из входящих путей. */
export const PODBOR_ORIGIN = "https://podbor.ravenol.ru";

/** Хост картинок RAVENOL — только с него прокси что-либо отдаёт. */
export const PODBOR_IMAGE_HOST = "https://ws.ravenol.su/uploads/";

/**
 * Разрешённый src картинки: «models/2326.png», «brands/535.jpg». Узкий шаблон —
 * чтобы прокси не стал открытым: ни чужих доменов, ни «..», ни query.
 */
export const PODBOR_IMAGE_SRC_RE = /^(models|brands)\/[0-9]{1,9}\.(png|jpg|jpeg|webp)$/;

/**
 * «https://ws.ravenol.su/uploads/models/2326.png» | «//ws.ravenol.su/uploads/models/2326.png» |
 * «models/2326.png» → «/api/catalog/image?src=models%2F2326.png». Ссылка со
 * старым префиксом прокси переписывается на новый.
 * Всё остальное (чужой домен, data:, «..») → null: экран покажет заглушку.
 */
export function podborImage(src: string | null | undefined): string | null {
  const relative = podborImageSrc(src);
  return relative ? `${PODBOR_IMAGE_API}?src=${encodeURIComponent(relative)}` : null;
}

/** Нормализует ссылку на картинку RAVENOL до «models/2326.png» или null. */
export function podborImageSrc(src: string | null | undefined): string | null {
  let value = String(src ?? "").trim();
  if (!value) return null;
  // Ссылка на сам прокси (уже прошедшая podborImage) — достаём src обратно.
  // Старый префикс тоже: он живёт в черновиках и кэшах, собранных до переезда.
  for (const proxy of [PODBOR_IMAGE_API, LEGACY_PODBOR_IMAGE_API]) {
    if (value.startsWith(`${proxy}?`)) {
      value = new URLSearchParams(value.slice(proxy.length + 1)).get("src") ?? "";
      break;
    }
  }
  value = value.replace(/^https?:/i, "");
  if (value.startsWith("//")) {
    // Протокол-относительная ссылка годится только на хост картинок RAVENOL.
    // С декабря 2026 страницы ссылаются на «//ws.ravenol.ru/images/…» — те же
    // файлы под тем же именем, что и на старом хосте, который прокси и качает.
    const host = ["//ws.ravenol.su/uploads/", "//ws.ravenol.ru/images/"]
      .find((prefix) => value.toLowerCase().startsWith(prefix));
    if (!host) return null;
    value = value.slice(host.length);
  }
  // Кэш-бастеры «?v=123» у картинок встречаются — сам файл тот же.
  value = value.replace(/[?#].*$/, "");
  return PODBOR_IMAGE_SRC_RE.test(value) ? value : null;
}

/**
 * Один сегмент пути RAVENOL: «535-toyota», «202118-X3, G48», «202143-C-HR+»,
 * «68425-camry-2-5-2wd-A25A-FKS)-AXVA70», «522-th_nk», «793-». Слаги у них
 * руками набранные — с заглавными, пробелами, запятыми и скобками, поэтому
 * набор символов шире «a-z0-9-», но без «%», «?», «#», «\» и кавычек-угловых
 * скобок: сегмент не может увести запрос за пределы подборщика.
 *
 * «/» внутри слага у них тоже бывает: «200328-X70 Pro  / X70 Plus, P5X»
 * (Jetour), «1293-gs-s190/grs195» (Lexus), «305-BenBen-/-E-Star» (Changan) —
 * и сайт такие страницы отдаёт. Новый сегмент всегда начинается с «<id>-»,
 * поэтому «/» считается частью слага, если за ним НЕ идёт «цифры-». Так путь
 * режется на сегменты однозначно, а «..» и «//» отсекаются отдельно.
 * У марок «/» в слаге не встречается — для них набор строже.
 */
const SLUG_CHAR = "[A-Za-z0-9 _.,()+&!'-]";
const SEGMENT_START = "[0-9]{1,9}-";
const SEGMENT = `${SEGMENT_START}(?:${SLUG_CHAR}|/(?!${SEGMENT_START})){0,160}`;
const BRAND_SEGMENT = `${SEGMENT_START}${SLUG_CHAR}{0,160}`;
const BRAND_SLUG_RE = new RegExp(`^${BRAND_SEGMENT}$`);
const PATH_RE = [1, 2, 3].map((depth) => new RegExp(`^/1-cars/${BRAND_SEGMENT}(?:/${SEGMENT}){${depth - 1}}/$`));
/** Граница сегментов: «/», за которым начинается «<id>-». */
const SEGMENT_SPLIT_RE = new RegExp(`/(?=${SEGMENT_START})`);

export type PodborPathDepth = 1 | 2 | 3;

/**
 * Сегменты канонического пути после «/1-cars/»:
 * «/1-cars/744-jetour/200328-X70 Pro  / X70 Plus, P5X/202716-x70-plus-15t/» →
 * ["744-jetour", "200328-X70 Pro  / X70 Plus, P5X", "202716-x70-plus-15t"].
 * Резать путь простым split("/") нельзя — «/» бывает внутри слага.
 */
export function podborSegments(path: string | null | undefined): string[] {
  const inner = String(path ?? "").replace(/^\/?1-cars\//, "").replace(/\/+$/, "");
  return inner ? inner.split(SEGMENT_SPLIT_RE) : [];
}

/** Слаг марки «535-toyota» → он же; иначе null. */
export function podborBrandSlug(value: string | null | undefined): string | null {
  const slug = String(value ?? "").trim().replace(/^\/+|\/+$/g, "").replace(/^1-cars\//, "");
  if (!slug || slug.includes("..") || !BRAND_SLUG_RE.test(slug)) return null;
  return slug;
}

/**
 * Путь подборщика нужной глубины (1 — марка, 2 — поколение, 3 — модификация)
 * в каноническом виде «/1-cars/…/» или null. Принимает и полный URL
 * podbor.ravenol.ru, и путь без хвостового «/», и закодированный (%20).
 * Всё прочее — чужой домен, «..», лишние сегменты — отвергается.
 */
export function podborPath(value: string | null | undefined, depth: PodborPathDepth): string | null {
  let path = String(value ?? "").trim();
  if (!path || path.length > 600) return null;
  const origin = /^https?:\/\/(?:www\.)?podbor\.ravenol\.ru(?=\/)/i;
  if (/^[a-z]+:|^\/\//i.test(path)) {
    if (!origin.test(path)) return null;
    path = path.replace(origin, "");
  }
  path = path.replace(/[?#].*$/, "");
  if (path.includes("%")) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  }
  if (!path.startsWith("/")) path = `/${path}`;
  if (!path.endsWith("/")) path = `${path}/`;
  if (path.includes("..") || path.includes("//")) return null;
  return PATH_RE[depth - 1].test(path) ? path : null;
}

/** Глубина пути подборщика: 1 — марка, 2 — поколение, 3 — модификация; 0 — не наш путь. */
export function podborPathDepth(value: string | null | undefined): 0 | PodborPathDepth {
  for (const depth of [3, 2, 1] as const) if (podborPath(value, depth)) return depth;
  return 0;
}

/** Ссылка на страницу подборщика RAVENOL по нашему пути. */
export function podborSourceUrl(path: string): string {
  return `${PODBOR_ORIGIN}${encodeURI(path)}`;
}
