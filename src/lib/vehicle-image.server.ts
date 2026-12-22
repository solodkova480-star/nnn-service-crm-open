import "server-only";
import { getDb } from "@/lib/db";

export type VehicleImage = {
  imageUrl: string;
  sourcePageUrl: string;
  sourceTitle: string;
  author: string;
  licenseName: string;
  licenseUrl: string;
  matchConfidence: "exact_year" | "model" | "fallback";
};

type CommonsMetadata = { value?: string };
type CommonsPage = {
  title?: string;
  imageinfo?: Array<{
    thumburl?: string;
    descriptionurl?: string;
    extmetadata?: Record<string, CommonsMetadata>;
  }>;
};

const CACHE_DAYS = 30;
/**
 * «Искали и не нашли» тоже запоминается, но ненадолго: у редкой машины фото в
 * Commons может появиться на днях. Без этой записи каждый вход клиента с такой
 * машиной заново шёл в Wikimedia — до трёх запросов по восемь секунд подряд, и
 * всё это в бюджете функции, который клиент ждёт на экране.
 */
const MISS_CACHE_DAYS = 2;

function clean(value = "") {
  return value.replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

/** Ключ кэша фото — он же нужен для пакетной выборки списка гаража. */
export function vehicleImageKey(make: string, model: string, year?: number | null, color?: string | null): string {
  const colorWord = colorSearchWord(color);
  const base = key(make, model, year);
  return colorWord ? `${base}|${colorWord}` : base;
}

/** Пакетное чтение уже сохранённых фото: в списке машин в сеть не ходим. */
/**
 * Отметка «искали и не нашли». Раньше писалась пустой ссылкой, но на бою у
 * vehicle_media CHECK требует http(s) — INSERT молча падал, отметка не
 * сохранялась, и каждый показ кабинета клиента снова ходил в Commons.
 */
const MISS_URL = "https://commons.wikimedia.org/#nnn-not-found";
const hasImage = (row: { imageUrl?: string } | undefined | null): boolean => Boolean(row?.imageUrl) && row?.imageUrl !== MISS_URL;

export async function cachedVehicleImages(keys: string[], db = getDb()): Promise<Map<string, VehicleImage>> {
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await db.prepare(`SELECT vehicle_key AS vehicleKey, image_url AS imageUrl, source_page_url AS sourcePageUrl,
      source_title AS sourceTitle, author, license_name AS licenseName, license_url AS licenseUrl, match_confidence AS matchConfidence
    FROM vehicle_media WHERE vehicle_key IN (${unique.map(() => "?").join(",")})`)
    .all<VehicleImage & { vehicleKey: string }>(...unique);
  // Отметка «искали, не нашли» (MISS_URL, раньше — пустая ссылка) — не
  // картинка: в списке гаража её отдавать нельзя, иначе на месте машины будет
  // битое изображение.
  return new Map(rows.filter((row) => hasImage(row)).map((row) => [row.vehicleKey, row]));
}

function key(make: string, model: string, year?: number | null) {
  return `${make}|${model}|${year ?? ""}`.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalize(value: string) {
  return value.toLowerCase().replace(/[^a-zа-яё0-9]+/gi, " ").trim();
}

function scoreTitle(title: string, make: string, model: string, year?: number | null) {
  const normalizedTitle = normalize(title);
  let score = 0;
  if (normalizedTitle.includes(normalize(make))) score += 20;
  for (const token of normalize(model).split(" ").filter((token) => token.length > 1)) {
    if (normalizedTitle.includes(token)) score += 12;
  }
  if (year && normalizedTitle.includes(String(year))) score += 35;
  if (/logo|badge|emblem|interior|engine|diagram|drawing|toy|police|post/i.test(title)) score -= 35;
  return score;
}

// Цвет из техпаспорта → английское слово для поиска фото того же цвета.
const COLOR_WORDS: Array<[RegExp, string]> = [
  [/ч[её]рн|black/i, "black"], [/бел|white/i, "white"], [/серебр|silver/i, "silver"], [/сер|grey|gray/i, "grey"],
  [/красн|red/i, "red"], [/син|blue/i, "blue"], [/голуб/i, "light blue"], [/зел[её]н|green/i, "green"],
  [/коричн|brown/i, "brown"], [/беж|beige/i, "beige"], [/ж[её]лт|yellow/i, "yellow"], [/оранж|orange/i, "orange"],
  [/золот|gold/i, "gold"], [/бордо|burgundy|вишн/i, "burgundy"], [/фиолет|purple/i, "purple"],
];
export function colorSearchWord(color?: string | null): string {
  const value = (color ?? "").trim();
  if (!value) return "";
  return COLOR_WORDS.find(([pattern]) => pattern.test(value))?.[1] ?? "";
}

async function searchCommons(make: string, model: string, year?: number | null, color?: string | null) {
  const exactQuery = [year, make, model].filter(Boolean).join(" ");
  const colorWord = colorSearchWord(color);
  // Сначала — фото нужного цвета (по названию файла), потом год, потом модель.
  const queries = [
    ...(colorWord ? [`${exactQuery} ${colorWord}`] : []),
    ...(year ? [exactQuery] : []),
    `${make} ${model}`,
  ];

  for (const [index, query] of queries.entries()) {
    const withYear = Boolean(year) && query.includes(String(year));
    const colorPass = Boolean(colorWord) && index === 0;
    const params = new URLSearchParams({
      action: "query",
      generator: "search",
      gsrsearch: `${query} filetype:bitmap`,
      gsrnamespace: "6",
      gsrlimit: "10",
      prop: "imageinfo",
      iiprop: "url|extmetadata",
      iiurlwidth: "1400",
      iiextmetadatafilter: "LicenseShortName|LicenseUrl|Artist|Credit",
      format: "json",
      origin: "*",
    });
    const response = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, {
      headers: { "User-Agent": "NNN-SERVICE/0.1 vehicle-photo-search" },
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (!response.ok) continue;
    const payload = await response.json() as { query?: { pages?: Record<string, CommonsPage> } };
    const candidates = Object.values(payload.query?.pages ?? {})
      .map((page) => ({ page, score: scoreTitle(page.title ?? "", make, model, withYear ? year : null) + (colorPass && new RegExp(colorWord, "i").test(page.title ?? "") ? 15 : 0) }))
      .filter(({ page }) => Boolean(page.imageinfo?.[0]?.thumburl && page.imageinfo?.[0]?.descriptionurl))
      // На «цветном» проходе берём только фото, где цвет действительно в названии.
      .filter(({ page }) => !colorPass || new RegExp(colorWord, "i").test(page.title ?? ""))
      .sort((a, b) => b.score - a.score);
    const best = candidates[0]?.page;
    const info = best?.imageinfo?.[0];
    if (!best || !info?.thumburl || !info.descriptionurl) continue;
    const metadata = info.extmetadata ?? {};
    return {
      imageUrl: info.thumburl,
      sourcePageUrl: info.descriptionurl,
      sourceTitle: best.title?.replace(/^File:/, "") ?? `${make} ${model}`,
      author: clean(metadata.Artist?.value || metadata.Credit?.value),
      licenseName: clean(metadata.LicenseShortName?.value),
      licenseUrl: metadata.LicenseUrl?.value ?? "",
      matchConfidence: withYear ? "exact_year" as const : "model" as const,
    };
  }
  return null;
}

export async function findVehicleImage(make: string, model: string, year?: number | null, color?: string | null): Promise<VehicleImage | null> {
  const db = getDb();
  const colorWord = colorSearchWord(color);
  const vehicleKey = colorWord ? `${key(make, model, year)}|${colorWord}` : key(make, model, year);
  const cached = await db.prepare(`SELECT image_url AS imageUrl, source_page_url AS sourcePageUrl,
      source_title AS sourceTitle, author, license_name AS licenseName, license_url AS licenseUrl,
      match_confidence AS matchConfidence, checked_at AS checkedAt
    FROM vehicle_media WHERE vehicle_key = ?`).get(vehicleKey) as (VehicleImage & { checkedAt: string }) | undefined;
  if (cached) {
    const ageMs = Date.now() - new Date(cached.checkedAt).getTime();
    // Отметка «не нашли» живёт своим, коротким сроком.
    if (ageMs < (hasImage(cached) ? CACHE_DAYS : MISS_CACHE_DAYS) * 86_400_000) return hasImage(cached) ? cached : null;
  }

  try {
    const found = await searchCommons(make, model, year, color);
    if (!found) {
      if (!hasImage(cached)) await rememberMiss(db, vehicleKey, make, model, year);
      return hasImage(cached) && cached ? cached : null;
    }
    await db.prepare(`INSERT INTO vehicle_media
      (vehicle_key, make, model, year, image_url, source_page_url, source_title, author, license_name, license_url, match_confidence, checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(vehicle_key) DO UPDATE SET image_url = excluded.image_url, source_page_url = excluded.source_page_url,
        source_title = excluded.source_title, author = excluded.author, license_name = excluded.license_name,
        license_url = excluded.license_url, match_confidence = excluded.match_confidence, checked_at = CURRENT_TIMESTAMP`)
      .run(vehicleKey, make, model, year ?? null, found.imageUrl, found.sourcePageUrl, found.sourceTitle,
        found.author, found.licenseName, found.licenseUrl, found.matchConfidence);
    return found;
  } catch {
    return hasImage(cached) && cached ? cached : null;
  }
}

/**
 * Запоминает, что фото этой машины в Commons нет. Ссылка пустая — по ней и
 * отличают «не искали» от «искали и не нашли»: сбой поиска сюда не попадает,
 * его ловит catch выше, иначе одна сетевая ошибка выключила бы фото на сутки.
 */
async function rememberMiss(db: ReturnType<typeof getDb>, vehicleKey: string, make: string, model: string, year?: number | null) {
  await db.prepare(`INSERT INTO vehicle_media
    (vehicle_key, make, model, year, image_url, source_page_url, source_title, author, license_name, license_url, match_confidence, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, '', '', '', '', 'fallback', CURRENT_TIMESTAMP)
    ON CONFLICT(vehicle_key) DO UPDATE SET image_url = excluded.image_url, source_page_url = excluded.source_page_url, source_title = '',
      author = '', license_name = '', license_url = '', match_confidence = 'fallback', checked_at = CURRENT_TIMESTAMP`)
    .run(vehicleKey, make, model, year ?? null, MISS_URL, MISS_URL)
    .catch(() => undefined);
}
