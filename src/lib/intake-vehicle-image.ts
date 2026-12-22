import { resolveBrand } from "./brand-registry.ts";
import { podborModel, podborYearsRange, yearFitsPodborYears } from "./intake-podbor-pick.ts";
import { podborImage, type PodborSearchHit } from "./ravenol-podbor.ts";

/**
 * Картинка машины на стойке — в тёмной карточке и в чипах машин клиента,
 * «как на podbor.ravenol.ru». Источник — карточка RAVENOL (там картинка
 * модели уже есть), а без карточки — фоновый поиск подборщика по «марка
 * модель»: первое попадание-модель с картинкой.
 *
 * Здесь только чистые функции (выбор картинки, ключ и срок кэша); запросы и
 * очередь — в src/components/intake/use-vehicle-image.ts. Storage передаётся
 * параметром, чтобы кэш проверялся node-тестом без window.
 */

/**
 * Версия в префиксе: поменялась форма записи — старые просто перестают читаться.
 * v2 — картинки переехали на нейтральный путь прокси; записи v1 с прежним
 * адресом убирает pruneVehicleImageCache.
 */
export const VEHICLE_IMAGE_CACHE_PREFIX = "intake-car-image:v2:";
/** Прежние версии кэша — только чтобы убрать их из localStorage. */
const LEGACY_VEHICLE_IMAGE_PREFIXES = ["intake-car-image:v1:"];

/**
 * Неделя: картинки моделей у RAVENOL не меняются, а поиск по ним не бесплатный.
 * Кэш лежит в localStorage — в sessionStorage неделя была бы фиктивной:
 * утренняя вкладка стойки начинала с пустого кэша.
 */
export const VEHICLE_IMAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Сколько пар марка+модель держать в localStorage: запись ~1–2 КБ, место не бесконечное. */
export const VEHICLE_IMAGE_CACHE_MAX = 300;

/** Сколько поисков картинок идёт одновременно: у клиента бывает десяток машин. */
export const VEHICLE_IMAGE_MAX_PARALLEL = 3;

/** Сколько попаданий помнить на пару марка+модель: хватает на все поколения. */
const MAX_CANDIDATES = 12;

export type VehicleImageCandidate = {
  /** src для <img>: наш прокси картинок RAVENOL. */
  imageUrl: string;
  /** «Camry, XV50 / XV55» — по нему выбирается поколение. */
  model: string;
  /** «2011 - 2018» — по нему выбирается поколение под год машины. */
  years: string;
};

export type VehicleImageStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
/** Хранилище, которое можно перебрать (localStorage): нужно только уборке. */
export type ListableVehicleImageStorage = VehicleImageStorage & Pick<Storage, "key" | "length">;

const compact = (value: unknown) => String(value ?? "").toLowerCase().replace(/ё/g, "е").replace(/[^a-z0-9а-я]+/g, "");
const brandKey = (value: string) => compact(resolveBrand(value)?.make ?? value);

/**
 * Ключ «марка|модель» в нашем написании: «ТОЙОТА camry» и «Toyota Camry» —
 * одна машина и один запрос. null — марки или модели нет, искать нечего.
 */
export function vehicleImageKey(make: string | null | undefined, model: string | null | undefined): string | null {
  const brand = brandKey(String(make ?? "").trim());
  const name = compact(model);
  return brand.length >= 2 && name.length >= 1 ? `${brand}|${name}` : null;
}

/** Строка поиска подборщика: «Toyota Camry» (не длиннее лимита сервера — 80 знаков). */
export function vehicleImageQuery(make: string, model: string): string {
  const brand = resolveBrand(make)?.make ?? String(make ?? "").trim();
  return `${brand} ${String(model ?? "").trim()}`.replace(/\s+/g, " ").trim().slice(0, 80).trim();
}

/**
 * Годится ли адрес в <img> стойки: data:-картинка из ответа oilguide или наш
 * прокси картинок подборщика. Всё прочее (чужой домен, javascript:) → null:
 * лучше силуэт, чем запрос браузера куда попало.
 */
export function displayableCarImage(src: string | null | undefined): string | null {
  const value = String(src ?? "").trim();
  if (!value) return null;
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(value)) return value;
  // Адрес на прежнем пути прокси (черновик стойки, старый кэш) podborImage переводит на текущий.
  return podborImage(value);
}

function sameBrand(hitBrand: string, make: string): boolean {
  // У попаданий-моделей марка есть всегда; пустая — доверяем самому поиску.
  if (!hitBrand.trim()) return true;
  const left = brandKey(hitBrand);
  const right = brandKey(make);
  return Boolean(left && right) && left === right;
}

/**
 * Попадания поиска → картинки машин этой марки. Попадание-марка (логотип) не
 * годится: сервер ставит его первым на запрос «toyota camry». Чужая марка —
 * тоже: лучше силуэт, чем Lada на карточке Toyota.
 */
/**
 * Годы одного поколения из нескольких попаданий: «2017 - 2024» и «2020 - по
 * настоящее время» → «2017 - по н.в.». Поиск отдаёт модификации, у каждой свой
 * выпуск, а картинка у поколения одна — без склейки Camry 2025 года не попадала
 * бы в XV70, потому что первой строкой пришла модификация «2017 - 2024».
 */
function mergeYears(left: string, right: string): string {
  const a = podborYearsRange(left);
  const b = podborYearsRange(right);
  if (!a || !b) return a ? left : right;
  const from = Math.min(a.from, b.from);
  const to = a.to === null || b.to === null ? null : Math.max(a.to, b.to);
  return to === null ? `${from} - по н.в.` : `${from} - ${to}`;
}

export function imageCandidatesFromHits(hits: ReadonlyArray<Partial<PodborSearchHit> | null | undefined>, make: string): VehicleImageCandidate[] {
  const candidates: VehicleImageCandidate[] = [];
  const byImage = new Map<string, VehicleImageCandidate>();
  for (const hit of hits) {
    if (!hit || hit.kind === "brand") continue;
    const imageUrl = displayableCarImage(hit.imageUrl);
    if (!imageUrl) continue;
    if (!sameBrand(String(hit.brand ?? ""), make)) continue;
    const years = String(hit.years ?? "").trim();
    const known = byImage.get(imageUrl);
    if (known) {
      known.years = mergeYears(known.years, years);
      continue;
    }
    if (candidates.length >= MAX_CANDIDATES) continue;
    const candidate = { imageUrl, model: String(hit.model ?? "").trim(), years };
    byImage.set(imageUrl, candidate);
    candidates.push(candidate);
  }
  return candidates;
}

/**
 * Картинка под эту машину: сначала модель, названная так же («Camry», а не
 * «Camry Solara»), потом — поколение, в выпуск которого попадает год. При
 * равенстве — более новое поколение: год не вписан, а на стойку чаще едут
 * свежие машины, и XV70 для «Camry» честнее, чем Camry 1996 года, которую
 * RAVENOL ставит в выдаче первой.
 */
export function chooseVehicleImage(candidates: readonly VehicleImageCandidate[], model: string, year?: string | number | null): string | null {
  const wanted = compact(model);
  let best: VehicleImageCandidate | null = null;
  let bestScore = -1;
  let bestFrom = -1;
  for (const candidate of candidates) {
    const base = compact(podborModel(candidate.model));
    const full = compact(candidate.model);
    const modelScore = wanted && (base === wanted || full === wanted) ? 4 : wanted && (full.startsWith(wanted) || (base && wanted.startsWith(base))) ? 2 : 0;
    const score = modelScore + (yearFitsPodborYears(year, candidate.years) ? 1 : 0);
    const from = podborYearsRange(candidate.years)?.from ?? 0;
    if (score > bestScore || (score === bestScore && from > bestFrom)) {
      best = candidate;
      bestScore = score;
      bestFrom = from;
    }
  }
  return best?.imageUrl ?? null;
}

function isCandidate(value: unknown): value is VehicleImageCandidate {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.imageUrl === "string" && displayableCarImage(record.imageUrl) === record.imageUrl
    && typeof record.model === "string" && typeof record.years === "string";
}

/**
 * Кэш на пару марка+модель. Беда хранилища (приватный режим, переполнение,
 * чужой формат) — просто промах: стойка сходит в сеть или покажет силуэт.
 */
export function readVehicleImageCache(storage: VehicleImageStorage | null | undefined, key: string, now: number = Date.now()): VehicleImageCandidate[] | null {
  if (!storage) return null;
  const storageKey = `${VEHICLE_IMAGE_CACHE_PREFIX}${key}`;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const envelope = JSON.parse(raw) as { t?: unknown; v?: unknown } | null;
    const savedAt = Number(envelope?.t);
    // Запись «из будущего» (часы перевели) тоже считаем протухшей.
    if (!envelope || !Number.isFinite(savedAt) || savedAt > now || now - savedAt >= VEHICLE_IMAGE_TTL_MS || !Array.isArray(envelope.v)) {
      storage.removeItem(storageKey);
      return null;
    }
    return envelope.v.filter(isCandidate);
  } catch {
    return null;
  }
}

/**
 * Писать ли ответ поиска в кэш на неделю. Только когда картинки нашлись и
 * выдача полная (без заметки сервера). Проверка «попаданий больше нуля»
 * не годилась: попадание-марку сервер ставит первым почти на любой запрос, и
 * пустой список кандидатов (капча RAVENOL, неразобранная страница) ложился в
 * кэш — у всех машин этой модели неделю оставался силуэт.
 */
export function vehicleImagesCacheable(candidates: readonly VehicleImageCandidate[], notice?: unknown): boolean {
  return candidates.length > 0 && !(typeof notice === "string" && notice.trim());
}

/**
 * Уборка кэша картинок: протухшие и битые записи и записи прежних версий
 * кэша — вон, а сверх `max` — самые старые. В localStorage записи живут между вкладками и днями, и без
 * уборки копились бы: читается и удаляется только то, что снова понадобилось.
 * Возвращает, сколько записей удалено. Чужие ключи не трогаются.
 */
export function pruneVehicleImageCache(storage: ListableVehicleImageStorage | null | undefined, now: number = Date.now(), max: number = VEHICLE_IMAGE_CACHE_MAX): number {
  if (!storage) return 0;
  try {
    const alive: Array<{ key: string; savedAt: number }> = [];
    const drop: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key && LEGACY_VEHICLE_IMAGE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        drop.push(key);
        continue;
      }
      if (!key || !key.startsWith(VEHICLE_IMAGE_CACHE_PREFIX)) continue;
      let savedAt = Number.NaN;
      try {
        savedAt = Number((JSON.parse(storage.getItem(key) ?? "null") as { t?: unknown } | null)?.t);
      } catch {
        // Битая запись — удаляется ниже вместе с протухшими.
      }
      if (!Number.isFinite(savedAt) || savedAt > now || now - savedAt >= VEHICLE_IMAGE_TTL_MS) drop.push(key);
      else alive.push({ key, savedAt });
    }
    alive.sort((left, right) => right.savedAt - left.savedAt);
    for (const extra of alive.slice(Math.max(0, max))) drop.push(extra.key);
    // Удаляем после обхода: удаление по ходу сдвигает индексы key(i).
    for (const key of drop) storage.removeItem(key);
    return drop.length;
  } catch {
    return 0;
  }
}

export function writeVehicleImageCache(storage: VehicleImageStorage | null | undefined, key: string, candidates: readonly VehicleImageCandidate[], now: number = Date.now()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(`${VEHICLE_IMAGE_CACHE_PREFIX}${key}`, JSON.stringify({ t: now, v: candidates }));
    return true;
  } catch {
    return false;
  }
}
