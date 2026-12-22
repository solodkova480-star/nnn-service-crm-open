/**
 * Подпись источника и ссылка на него — в том виде, в каком их видят люди.
 *
 * Требование к маслу собирается с чужих сайтов, и в старых данных это видно:
 * в заказах (service_job_items.selection_source) лежит «RAVENOL Oil Finder
 * (oilguide.ravenol.de), карточка …», в кэше подбора — ссылки на oilguide и
 * podbor. Сервис с этим каталогом не работает, поэтому на экранах источник
 * называется «Каталог NNN Service», а ссылки на его сайты не рисуются вовсе.
 *
 * Модуль общий для браузера и сервера. Чистка на выходе — страховка для того,
 * что уже записано: новые данные сервер отдаёт нейтральными сам.
 */

// Относительный путь с расширением: модуль читают и тесты, без алиасов «@/».
import { BRAND_PATTERN, scrubBrand } from "./brand-scrub.ts";

/** Как на экране называется каталог, из которого взято требование к маслу. */
export const CATALOG_SOURCE = "Каталог NNN Service";

/** Подпись начинается с имени каталога или его адреса — хвост за ним тоже оттуда. */
const STARTS_WITH_BRAND = /^[\s«"„(]*(?:RAVENOL|Равенол|Oil\s*Finder|(?:https?:\/\/)?(?:[a-z0-9-]+\.)*ravenol\.)/i;
const FOREIGN_HOST = /(?:^|\.)ravenol\.[a-z]{2,4}$/i;
/** Старый адрес нашего прокси к их каталогу: в черновиках и кэше он ещё встречается. */
const FOREIGN_PROXY_PATH = /^\/?api\/ravenol(?:[/?#]|$)/i;

function mentionsBrand(text: string): boolean {
  // Флаги g/y у общей регулярки дали бы lastIndex между вызовами — снимаем их.
  return new RegExp(BRAND_PATTERN.source, BRAND_PATTERN.flags.replace(/[gy]/g, "")).test(text);
}

/**
 * Источник требования для экрана.
 *
 * «RAVENOL Oil Finder (oilguide.ravenol.de), карточка BYD → Han…» — целиком
 * «Каталог NNN Service»: дальше идут цитаты с их страницы. Если имя встречается
 * внутри составной подписи («Архив Honda + RAVENOL legacy Oil Finder»), меняется
 * только оно. Подпись без упоминаний возвращается как есть.
 */
export function displaySource(source: string | null | undefined): string {
  const text = String(source ?? "").trim();
  if (!text || !mentionsBrand(text)) return text;
  if (STARTS_WITH_BRAND.test(text)) return CATALOG_SOURCE;
  const scrubbed = scrubBrand(text).trim();
  if (!scrubbed) return CATALOG_SOURCE;
  return scrubbed.charAt(0).toUpperCase() + scrubbed.slice(1);
}

/**
 * Ссылка на источник для экрана или null, если рисовать её нельзя.
 *
 * Сайты этого каталога (oilguide, podbor, ws и любые *.ravenol.*) наружу не
 * отдаются — подпись остаётся без ссылки. Заодно отсекается всё, что не
 * http(s): такая строка в href ничего полезного не открывает.
 */
export function displaySourceUrl(url: string | null | undefined): string | null {
  const text = String(url ?? "").trim();
  if (!text || FOREIGN_PROXY_PATH.test(text) || mentionsBrand(text)) return null;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (FOREIGN_HOST.test(parsed.hostname)) return null;
  return text;
}

/** Пояснение к требованию (note, reason, notice): имя каталога и его адреса — нейтрально. */
export function displayNote(note: string | null | undefined): string {
  return scrubBrand(note ?? "");
}

type ReferenceProductLike = {
  code?: string;
  name?: string;
  viscosity?: string;
  standards?: readonly string[];
  sourceUrl?: string;
};

type SourcedSpecification = {
  source?: string | null;
  sourceUrl?: string | null;
  note?: string | null;
  approvals?: readonly string[] | string | null;
  referenceProducts?: readonly ReferenceProductLike[];
};

/**
 * Товар-пример из каталога («RAVENOL DFE SAE 0W-20», артикул, ссылка на их
 * магазин) — без бренда: вязкость и допуски («0W-20 · API SP»), пустой код,
 * без ссылки. Примеры других источников не трогаются.
 */
function displayReferenceProduct<P extends ReferenceProductLike>(product: P): P {
  const foreign = [product.code, product.name, product.sourceUrl]
    .some((value) => typeof value === "string" && mentionsBrand(value));
  if (!foreign) return product;
  const standards = (product.standards ?? []).map((standard) => displayNote(standard)).filter(Boolean);
  const neutral: ReferenceProductLike = { ...product };
  delete neutral.sourceUrl;
  if (typeof product.code === "string") neutral.code = "";
  if (typeof product.name === "string") neutral.name = [product.viscosity, ...standards].filter(Boolean).join(" · ");
  if (product.standards) neutral.standards = standards;
  return neutral as P;
}

/**
 * Требование к жидкости для экрана: подпись, ссылка, пояснение, допуски и
 * товары-примеры без имени каталога. Остальные поля не трогаются. Пустая
 * ссылка — пустая строка, чтобы форма ответа API не менялась.
 */
export function displaySpecification<T extends SourcedSpecification>(spec: T): T {
  const approvals = spec.approvals;
  return {
    ...spec,
    ...(typeof spec.source === "string" ? { source: displaySource(spec.source) } : {}),
    ...(typeof spec.sourceUrl === "string" ? { sourceUrl: displaySourceUrl(spec.sourceUrl) ?? "" } : {}),
    ...(typeof spec.note === "string" ? { note: displayNote(spec.note) } : {}),
    ...(Array.isArray(approvals) ? { approvals: approvals.map((approval: string) => displayNote(approval)).filter(Boolean) }
      : typeof approvals === "string" ? { approvals: displayNote(approvals) } : {}),
    ...(Array.isArray(spec.referenceProducts) ? { referenceProducts: spec.referenceProducts.map(displayReferenceProduct) } : {}),
  };
}
