import "server-only";

import { cacheDelete, cacheGet, cacheSet } from "./cache.server.ts";
import { sctSearchByNumber, type SctNumberMatch } from "./sct-filter.server.ts";

/**
 * Фото фильтра — сразу, в нашем интерфейсе.
 *
 * Механик и менеджер видят в подборе артикул «SM 106» или «W 712/75», и чтобы
 * понять, та ли это банка, приходилось открывать сайт каталога. Картинки есть
 * только у SCT (sct-catalogue.de), и отдельного запроса «фото по артикулу» у
 * каталога нет: поиск по номеру картинок не отдаёт. Поэтому путь к картинке
 * добывается так, по возрастанию цены:
 *
 * 1. общий кэш — туда его кладёт сам подбор фильтров, когда каталог отдаёт
 *    артикулы модификации вместе с картинками (см. sctProducts);
 * 2. угадывание — у большинства артикулов файл назван кодом: SM106.jpg;
 * 3. карточка артикула в каталоге — у части файл назван иначе (SB521 → 014.jpg),
 *    и настоящее имя знает только карточка; она тяжёлая, поэтому последней;
 * 4. чужой номер (MANN W 712/75, Toyota 90915-YZZE1) — через поиск SCT по
 *    номеру находим аналог SCT и повторяем шаги 1–3 для него.
 *
 * Отдаются только картинки с sct-catalogue.de и только из папки картинок
 * каталога: что бы ни лежало в кэше и что бы ни ответил каталог, произвольный
 * адрес наружу не уходит — маршрут фото не должен стать открытым прокси.
 */

const SCT_ORIGIN = "https://sct-catalogue.de";
const FILTER_PICTURE_DIR = "/imgbank/Image/public/images/Bilder_Filtr/";
/**
 * Путь картинки каталога: папка /imgbank/Image/public/images/<раздел>/ и имя
 * файла из букв, цифр, «_», «-», «.». Никаких «..», «//», «@», «:», запросов и
 * якорей — набор символов их просто не допускает.
 */
const PICTURE_PATH = /^\/imgbank\/Image\/public\/images\/[A-Za-z0-9_-]{1,40}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.(?:jpe?g|png|gif|webp)$/i;

/** Какой код вообще принимаем: артикулы и OEM-номера — латиница, цифры, пробел, «.», «/», «-». */
export const PART_PHOTO_CODE_PATTERN = /^[A-Za-z0-9 ./-]{2,32}$/;

/** Нашли — помним два месяца: картинки в каталоге меняются редко. */
export const PART_PHOTO_TTL_SECONDS = 60 * 24 * 60 * 60;
/** Не нашли — сутки: артикул могли добавить в каталог, но спрашивать каждый показ незачем. */
export const PART_PHOTO_MISS_TTL_SECONDS = 24 * 60 * 60;
/** Каталог не ответил — пять минут: сбой сети не должен прятать фото на сутки. */
const PART_PHOTO_UNAVAILABLE_TTL_SECONDS = 5 * 60;
/** Больше двух мегабайт фото фильтра не бывает; всё крупнее — не то, что мы ждём. */
export const PART_PHOTO_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Сайт каталога изредка по семь-десять секунд устанавливает соединение
 * (проверено из Алматы), поэтому на картинку — десять секунд, а не пять:
 * иначе фото пропадало бы на ровном месте.
 */
const IMAGE_TIMEOUT_MS = 10_000;
const PRODUCT_CARD_TIMEOUT_MS = 8_000;
/** Карточка артикула — JSON со всеми машинами, где он стоит; у ходовых это сотни килобайт. */
const PRODUCT_CARD_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Весь поиск фото вместе со скачиванием укладывается в двадцать четыре
 * секунды: маршрут живёт тридцать, и лучше честно ответить «нет фото», чем
 * оборваться по времени функции.
 */
const RESOLVE_BUDGET_MS = 24_000;
/** Столько аналогов SCT пробуем для чужого номера: дальше — уже угадывание. */
const MAX_ANALOG_CANDIDATES = 3;

const SCT_HEADERS = {
  Accept: "application/json",
  Referer: `${SCT_ORIGIN}/`,
  "User-Agent": "NNN-SERVICE/0.1 part photo lookup",
};

/** «SM 106», «sm-106», «W 712/75» → «SM106», «W71275»: регистр и разделители ничего не значат. */
export function normalizePartPhotoCode(code: string | null | undefined): string {
  return String(code ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
}

export function isValidPartPhotoCode(code: string | null | undefined): boolean {
  const value = String(code ?? "").trim();
  return PART_PHOTO_CODE_PATTERN.test(value) && normalizePartPhotoCode(value).length >= 2;
}

/**
 * Ключ фото: сам код, а для чужого номера, где выбор аналога решила марка, —
 * код@марка. W 712 у MANN масляный, у Champion воздушный: без марки в ключе
 * фото, найденное для одного, показывалось бы и для другого.
 */
function photoId(code: string, brand?: string | null): string {
  const brandKey = normalizePartPhotoCode(brand);
  return brandKey ? `${normalizePartPhotoCode(code)}@${brandKey}` : normalizePartPhotoCode(code);
}

export function partPhotoCacheKey(code: string, brand?: string | null): string {
  return `part-photo:v1:${photoId(code, brand)}`;
}

export function partPhotoMissCacheKey(code: string, brand?: string | null): string {
  return `part-photo-miss:v1:${photoId(code, brand)}`;
}

/**
 * Похоже на артикул SCT: S + одна-три буквы + цифры + необязательный хвост —
 * SM106, SB521, SA1208, SAK208, SH4051P, ST399, SP753PR. Это только подсказка,
 * с чего начинать: чужой номер той же формы просто не угадается и уйдёт в
 * поиск по номеру.
 */
export function looksLikeSctArticle(code: string): boolean {
  return /^S[A-Z]{1,3}\d{2,5}[A-Z]{0,3}$/.test(normalizePartPhotoCode(code));
}

function isSctBrand(brand: string | null | undefined): boolean {
  const key = normalizePartPhotoCode(brand);
  return key.includes("SCT") || key.includes("MANNOL");
}

/** Путь картинки каталога — или null, если это что угодно другое. */
export function sctPicturePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (!PICTURE_PATH.test(path) || path.includes("..")) return null;
  return path;
}

/** Полный адрес картинки только из проверенного пути: другого способа получить адрес нет. */
export function sctPictureUrl(path: unknown): string | null {
  const checked = sctPicturePath(path);
  return checked ? `${SCT_ORIGIN}${checked}` : null;
}

/**
 * Адрес можно открыть с сервера: ровно https://sct-catalogue.de/ и путь из
 * папки картинок. Сравнение строкой, а не разбором URL: «sct-catalogue.de.evil»,
 * «sct-catalogue.de@evil», чужой порт и http не проходят уже по префиксу, а
 * путь проверяется тем же строгим шаблоном, что и при записи.
 */
export function isAllowedPartPhotoUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.startsWith(`${SCT_ORIGIN}/`)) return false;
  const path = value.slice(SCT_ORIGIN.length);
  return sctPicturePath(path) === path;
}

type SctPicture = { num?: unknown; image?: unknown };

/**
 * Главная картинка артикула. Каталог отдаёт несколько — сам товар, вид сбоку,
 * этикетку, чертёж — и на своём сайте показывает первую по номеру; делаем так
 * же. Номера бывают одинаковыми, тогда решает порядок в ответе.
 */
export function primarySctPicture(pictures: unknown): string | null {
  if (!Array.isArray(pictures)) return null;
  const ordered = pictures
    .map((picture: SctPicture, index) => ({ picture, index, num: Number(picture?.num) }))
    .filter((entry) => entry.picture && typeof entry.picture === "object")
    .sort((left, right) => (Number.isFinite(left.num) ? left.num : 999) - (Number.isFinite(right.num) ? right.num : 999) || left.index - right.index);
  for (const entry of ordered) {
    const path = sctPicturePath(entry.picture.image);
    if (path) return path;
  }
  return null;
}

type PhotoBytes = { bytes: Uint8Array<ArrayBuffer>; contentType: string };

export type PartPhotoResult =
  | ({ status: "found" } & PhotoBytes)
  /** Фото у каталога нет. */
  | { status: "missing" }
  /** Каталог не ответил или не пустил (лимит частоты, защита) — фото, может быть, и есть. */
  | { status: "unavailable" };

/** cacheKeys — под какими ключами путь лежит: по ним же он сбрасывается, если файл пропал. */
type Resolution = { path: string | null; transient: boolean; photo?: PhotoBytes; cacheKeys?: string[] };
type FoundPicture = { path: string; photo?: PhotoBytes; cacheKey: string };
type ResolveState = { deadline: number; transient: boolean; tried: Set<string> };

const newState = (): ResolveState => ({ deadline: Date.now() + RESOLVE_BUDGET_MS, transient: false, tried: new Set() });
const remaining = (state: ResolveState) => state.deadline - Date.now();

/**
 * Что уже записано этим процессом: подбор по одной машине повторяется часто,
 * и переписывать в Redis одно и то же при каждом открытии незачем. Раз в шесть
 * часов запись всё же обновляется — на случай, если Redis вытеснил ключ.
 */
const REWRITE_AFTER_MS = 6 * 60 * 60 * 1_000;
const globalForPhotos = globalThis as unknown as {
  nnnPartPhotoWritten?: Map<string, { path: string; at: number }>;
  nnnPartPhotoInflight?: Map<string, Promise<Resolution>>;
};
const written = (globalForPhotos.nnnPartPhotoWritten ??= new Map());
const inflight = (globalForPhotos.nnnPartPhotoInflight ??= new Map());

async function rememberPath(cacheKey: string, path: string): Promise<void> {
  if (!sctPicturePath(path)) return;
  const previous = written.get(cacheKey);
  if (previous && previous.path === path && Date.now() - previous.at < REWRITE_AFTER_MS) return;
  await cacheSet(cacheKey, path, PART_PHOTO_TTL_SECONDS);
  if (written.size >= 5_000) written.clear();
  written.set(cacheKey, { path, at: Date.now() });
}

export type SctPictureCarrier = { product?: { code?: unknown; code_name?: unknown; pictures?: unknown } };

/**
 * Запомнить картинки из ответа каталога по модификации. Вызывается из подбора
 * фильтров в фоне; ошибок наружу не бросает — кэш фото не должен ломать подбор.
 */
export async function rememberSctProductPhotos(links: readonly SctPictureCarrier[]): Promise<number> {
  const found = new Map<string, string>();
  for (const link of links.slice(0, 120)) {
    const code = normalizePartPhotoCode(String(link?.product?.code_name ?? link?.product?.code ?? ""));
    if (code.length < 2 || code.length > 32 || found.has(code)) continue;
    const path = primarySctPicture(link?.product?.pictures);
    if (path) found.set(code, path);
  }
  const results = await Promise.allSettled([...found].map(([code, path]) => rememberPath(partPhotoCacheKey(code), path)));
  return results.filter((result) => result.status === "fulfilled").length;
}

async function cachedPath(cacheKey: string): Promise<string | null> {
  const value = await cacheGet<unknown>(cacheKey).catch(() => null);
  // Что бы ни лежало в кэше, наружу идёт только проверенный путь каталога.
  return sctPicturePath(value);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/**
 * Ответ говорит о самом файле, а не о связи с каталогом: «такого нет».
 *
 * Сайт каталога на несуществующую картинку отдаёт 200 со своей HTML-страницей,
 * на несуществующую карточку — 404 (проверено на живом сайте); 410 — то же
 * «нет». Всё остальное, что не 2xx, — про доступ, а не про файл: 429 (лимит
 * частоты — список фильтров открывает несколько фото разом), 403 (защита от
 * ботов), 408, 5xx и переадресация (при redirect: "manual" она приходит как
 * есть, а в браузерном виде — статусом 0). Считать такое «нет файла» нельзя:
 * запомненный путь стёрся бы, а путь вроде 014.jpg у SB 521 знает только
 * подбор — угадать его нельзя, и фото пропало бы до следующего подбора.
 */
function isGoneStatus(status: number): boolean {
  return status === 404 || status === 410;
}

/** Растровая картинка по первым байтам. SVG не пропускаем: это документ, а не картинка. */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

function isRasterContentType(value: string | null): boolean {
  const type = String(value ?? "").split(";")[0].trim().toLowerCase();
  return type === "image/jpeg" || type === "image/jpg" || type === "image/png" || type === "image/gif" || type === "image/webp";
}

/** Тело ответа не больше limit байт; больше — null, чтение обрывается. */
async function readLimited(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!response.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Скачать картинку каталога. Сайт на несуществующий файл отвечает не 404, а
 * 200 со своей HTML-страницей, поэтому «нет файла» решают тип ответа и сами
 * байты; код решает только, сбой это или ответ (см. isGoneStatus). Проверка
 * и скачивание — один запрос: связь с каталогом бывает медленной,
 * и отдельная проверка перед скачиванием удваивала бы ожидание.
 */
async function downloadPicture(path: string, state: ResolveState): Promise<PartPhotoResult> {
  const url = sctPictureUrl(path);
  if (!url || !isAllowedPartPhotoUrl(url)) return { status: "missing" };
  const timeout = Math.min(IMAGE_TIMEOUT_MS, remaining(state));
  if (timeout < 1_000) return { status: "unavailable" };
  try {
    const response = await fetch(url, {
      headers: { Accept: "image/*" },
      // Переадресацию не выполняем: она могла бы увести запрос с домена каталога.
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok && !isGoneStatus(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      return { status: "unavailable" };
    }
    const declared = Number(response.headers.get("content-length"));
    if (!response.ok || !isRasterContentType(response.headers.get("content-type")) || (Number.isFinite(declared) && declared > PART_PHOTO_MAX_BYTES)) {
      await response.body?.cancel().catch(() => undefined);
      return { status: "missing" };
    }
    const bytes = await readLimited(response, PART_PHOTO_MAX_BYTES);
    // Тип берём по самим байтам, а не по заголовку: наружу уходит только картинка.
    const contentType = bytes ? sniffImageType(bytes) : null;
    if (!bytes || !contentType) return { status: "missing" };
    return { status: "found", bytes, contentType };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Главная картинка из карточки артикула. Карточка несёт все машины, на
 * которые артикул ставится, и у ходовых фильтров грузится минуту: такая по
 * таймауту не дочитается никогда. Поэтому таймаут здесь — не сбой, а ответ
 * «карточка слишком тяжёлая»: повторять её через пять минут бессмысленно.
 */
async function productCardPicture(article: string, state: ResolveState): Promise<string | null> {
  const timeout = Math.min(PRODUCT_CARD_TIMEOUT_MS, remaining(state));
  if (timeout < 1_000) {
    state.transient = true;
    return null;
  }
  try {
    const response = await fetch(`${SCT_ORIGIN}/product/${encodeURIComponent(article)}/data`, {
      headers: SCT_HEADERS,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      // 404 — карточки нет, это ответ. Лимит частоты или защита от ботов —
      // не ответ: «не нашли» на сутки из-за них не пишется.
      if (!isGoneStatus(response.status)) state.transient = true;
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = await readLimited(response, PRODUCT_CARD_MAX_BYTES);
    if (!body) return null;
    const payload = JSON.parse(new TextDecoder().decode(body)) as { product?: { code?: unknown; code_name?: unknown; pictures?: unknown } };
    // Карточка должна быть именно этого артикула, а не ближайшего похожего.
    const code = normalizePartPhotoCode(String(payload.product?.code ?? payload.product?.code_name ?? ""));
    if (code !== article) return null;
    return primarySctPicture(payload.product?.pictures);
  } catch (error) {
    if (!isTimeout(error)) state.transient = true;
    return null;
  }
}

/** Фото артикула SCT: кэш → файл по имени кода → карточка. */
async function sctArticlePicture(article: string, state: ResolveState): Promise<FoundPicture | null> {
  if (state.tried.has(article)) return null;
  state.tried.add(article);
  const cacheKey = partPhotoCacheKey(article);
  const known = await cachedPath(cacheKey);
  if (known) return { path: known, cacheKey };
  const guessed = `${FILTER_PICTURE_DIR}${article}.jpg`;
  const guess = await downloadPicture(guessed, state);
  if (guess.status === "found") {
    await rememberPath(cacheKey, guessed).catch(() => undefined);
    return { path: guessed, photo: { bytes: guess.bytes, contentType: guess.contentType }, cacheKey };
  }
  if (guess.status === "unavailable") {
    // Каталог не ответил или не пустил даже к картинке — тяжёлую карточку тем
    // более не дождёмся. Остаток времени лучше отдать следующему аналогу.
    state.transient = true;
    return null;
  }
  const fromCard = await productCardPicture(article, state);
  if (fromCard) {
    await rememberPath(cacheKey, fromCard).catch(() => undefined);
    return { path: fromCard, cacheKey };
  }
  return null;
}

function brandMatches(offered: string, wanted: string): boolean {
  const left = normalizePartPhotoCode(offered);
  if (left.length < 3 || wanted.length < 3) return false;
  return left.includes(wanted) || wanted.includes(left);
}

/**
 * Какие артикулы SCT показывать вместо чужого номера.
 *
 * Поиск каталога — по началу номера: на «W712» он отдаёт и W 712/22, и
 * W 712/81. Берутся только точные совпадения. Один номер у разных брендов —
 * разные детали: W 712 у MANN масляный, у Champion воздушный. Марка из запроса
 * такие случаи разводит; без неё совпадения разных типов фильтров — это
 * неопределённость, и фото чужой детали хуже, чем никакого.
 *
 * brandScoped — выбор сузила именно марка: такое фото годится только для
 * «номер + марка» и под голым номером не запоминается.
 */
export function pickSctAnalogs(code: string, brand: string | null | undefined, matches: readonly SctNumberMatch[]): { articles: string[]; brandScoped: boolean } {
  const none = { articles: [] as string[], brandScoped: false };
  const wanted = normalizePartPhotoCode(code);
  if (wanted.length < 2) return none;
  const exact = matches.filter((match) => (match.matchType === "product_code"
    ? normalizePartPhotoCode(match.article) === wanted
    : normalizePartPhotoCode(match.matchedRef) === wanted));
  if (!exact.length) return none;
  const own = exact.filter((match) => match.matchType === "product_code");
  const brandKey = normalizePartPhotoCode(brand);
  const byBrand = brandKey.length >= 3 ? exact.filter((match) => brandMatches(match.matchedBrand, brandKey)) : [];
  let pool = own.length ? own : byBrand.length ? byBrand : exact;
  if (!own.length && !byBrand.length && new Set(pool.map((match) => match.category)).size > 1) {
    const oem = pool.filter((match) => match.oem);
    if (!oem.length || new Set(oem.map((match) => match.category)).size > 1) return none;
    pool = oem;
  }
  const articles = [
    ...pool.map((match) => match.article),
    // Снятый с производства артикул: фото может быть уже только у замены.
    ...pool.flatMap((match) => match.replacedBy),
  ].map(normalizePartPhotoCode).filter((article) => article.length >= 2);
  return {
    articles: [...new Set(articles)].slice(0, MAX_ANALOG_CANDIDATES),
    brandScoped: !own.length && byBrand.length > 0 && byBrand.length < exact.length,
  };
}

/** Марка, которая участвует в ключе: у своих артикулов SCT она ничего не меняет. */
function brandScope(brand: string | null | undefined): string {
  return isSctBrand(brand) ? "" : normalizePartPhotoCode(brand);
}

async function withDeadline<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Поиск SCT не уложился в срок")), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveUncached(code: string, brand: string | null | undefined, state: ResolveState): Promise<Resolution> {
  const normalized = normalizePartPhotoCode(code);
  const scope = brandScope(brand);
  let found: FoundPicture | null = null;
  let brandScoped = false;
  if (isSctBrand(brand) || looksLikeSctArticle(normalized)) found = await sctArticlePicture(normalized, state);
  if (!found) {
    if (remaining(state) < 3_000) state.transient = true;
    else {
      try {
        const matches = await withDeadline(sctSearchByNumber(code), remaining(state));
        const pick = pickSctAnalogs(code, brand, matches);
        for (const article of pick.articles) {
          found = await sctArticlePicture(article, state);
          if (found) break;
        }
        brandScoped = pick.brandScoped;
      } catch {
        state.transient = true;
      }
    }
  }
  if (found) {
    // Чужой номер тоже запоминается: в следующий раз «W 712/75» покажется
    // сразу. Под «номер@марка» — всегда, когда марка указана (иначе такой
    // запрос каждый раз шёл бы в поиск); под голым номером — только если
    // выбор аналога от марки не зависел.
    const keys = new Set([found.cacheKey]);
    if (scope) keys.add(partPhotoCacheKey(normalized, scope));
    if (!brandScoped) keys.add(partPhotoCacheKey(normalized));
    await Promise.all([...keys].map((key) => rememberPath(key, found.path).catch(() => undefined)));
    return { path: found.path, transient: false, photo: found.photo, cacheKeys: [...keys] };
  }
  const missTtl = state.transient ? PART_PHOTO_UNAVAILABLE_TTL_SECONDS : PART_PHOTO_MISS_TTL_SECONDS;
  await cacheSet(partPhotoMissCacheKey(normalized, scope), state.transient ? "unavailable" : "missing", missTtl).catch(() => undefined);
  return { path: null, transient: state.transient };
}

async function resolvePartPhoto(code: string, brand: string | null | undefined, state: ResolveState): Promise<Resolution> {
  if (!isValidPartPhotoCode(code)) return { path: null, transient: false };
  const normalized = normalizePartPhotoCode(code);
  const scope = brandScope(brand);
  const cacheKey = partPhotoCacheKey(normalized, scope);
  const known = await cachedPath(cacheKey);
  if (known) return { path: known, transient: false, cacheKeys: [cacheKey] };
  const miss = await cacheGet<unknown>(partPhotoMissCacheKey(normalized, scope)).catch(() => null);
  if (miss !== null) return { path: null, transient: miss === "unavailable" };
  // Список фильтров открывает несколько картинок разом, и одна и та же может
  // попроситься дважды: второй запрос ждёт первый, а не идёт в каталог заново.
  const flightKey = `${normalized}|${scope}`;
  const running = inflight.get(flightKey);
  if (running) return running;
  const pending = resolveUncached(code.trim(), brand, state).finally(() => inflight.delete(flightKey));
  inflight.set(flightKey, pending);
  return pending;
}

/**
 * Адрес фото детали на sct-catalogue.de или null. Возвращается только адрес,
 * прошедший isAllowedPartPhotoUrl: другой домен отсюда выйти не может.
 */
export async function resolvePartPhotoUrl(code: string, brand?: string | null): Promise<string | null> {
  const { path } = await resolvePartPhoto(code, brand, newState());
  const url = sctPictureUrl(path);
  return url && isAllowedPartPhotoUrl(url) ? url : null;
}

/** Байты фото детали для маршрута /api/parts/photo. */
export async function fetchPartPhoto(code: string, brand?: string | null): Promise<PartPhotoResult> {
  const state = newState();
  const resolved = await resolvePartPhoto(code, brand, state);
  if (!resolved.path) return { status: resolved.transient ? "unavailable" : "missing" };
  // Угаданную картинку уже скачали, когда проверяли, — второй раз не ходим.
  if (resolved.photo) return { status: "found", ...resolved.photo };
  const photo = await downloadPicture(resolved.path, state);
  if (photo.status === "missing") {
    // Файл убрали с сайта каталога — запомненный путь больше не верен. Вместо
    // него «не нашли» на сутки: иначе каждый показ заново скачивал бы пустоту.
    const stale = resolved.cacheKeys ?? [];
    for (const key of stale) written.delete(key);
    await cacheDelete(...stale).catch(() => undefined);
    await cacheSet(partPhotoMissCacheKey(code, brandScope(brand)), "missing", PART_PHOTO_MISS_TTL_SECONDS).catch(() => undefined);
  }
  return photo;
}

/** Для тестов: забыть, что процесс уже записывал и что ищет прямо сейчас. */
export function resetPartPhotoState() {
  written.clear();
  inflight.clear();
}
