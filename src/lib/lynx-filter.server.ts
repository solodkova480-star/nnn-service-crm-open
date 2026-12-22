import "server-only";

import type { OilFilterRecommendation, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
import type { FilterLookupQuery } from "./filter-fallbacks.server.ts";
import { resolveBrand } from "./brand-registry.ts";
import { simplifyVehicleModelName } from "./model-name.ts";

/**
 * LYNXauto — японский бренд фильтров с веб-каталогом на OpenCart, который
 * покрывает JDM и свежих китайцев (Jetour, BYD F-серия и т.д.). Каскад
 * работает обычными HTTP-запросами без браузера:
 *   POST index.php?route=module/mainmenucategory/car            (vendor)
 *   POST index.php?route=module/mainmenucategory/modifications  (vendor, car)
 *   GET  index.php?route=product/category/podbor&path=11&…      (товары Filters)
 * Ответ последнего — таблица «артикул | тип фильтра».
 */

const BASE_URL = "https://ecatalogue.lynxauto.jp";
const SOURCE_LABEL = "LYNXauto Web Catalogue";
const FILTERS_CATEGORY_PATH = "11";
const REQUEST_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 24 * 60 * 60_000;

const EMPTY_FILTERS = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });

export type LynxLookupResult = {
  filters: ServiceFilterRecommendations;
  source: { id: "lynx"; label: typeof SOURCE_LABEL; url: string; ok: boolean; note: string };
};

const cache = new Map<string, { expiresAt: number; value: unknown }>();

function cached<T>(key: string): T | undefined {
  const hit = cache.get(key);
  if (!hit || hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return hit.value as T;
}

function remember<T>(key: string, value: T): T {
  if (cache.size > 400) cache.delete(cache.keys().next().value as string);
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  return value;
}

async function lynxRequest(path: string, body?: Record<string, string>): Promise<string> {
  const key = JSON.stringify({ path, body });
  const hit = cached<string>(key);
  if (hit !== undefined) return hit;
  const response = await fetch(`${BASE_URL}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) NNN-SERVICE filter lookup",
      Accept: body ? "application/json" : "text/html",
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: body ? new URLSearchParams(body).toString() : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`LYNXauto HTTP ${response.status}`);
  return remember(key, await response.text());
}

type LynxCar = { value: string; base: string; yearFrom: number | null; yearTo: number | null };
type LynxModification = {
  carModel: string;
  carYear: string;
  powerEngine: string;
  displacementCc: number | null;
  powerKw: number | null;
  engineCodes: string[];
};

/** «F3 Saloon 05-12» / «X90 PLUS 21-» → имя + полные годы. */
// В каталоге LYNX попадаются кириллические двойники латиницы («OMODA С5»
// с русской «С») — для сопоставления имя приводится к латинице; в запросы к
// сайту уходит исходное значение.
const CYRILLIC_LOOKALIKES: Record<string, string> = { А: "A", В: "B", С: "C", Е: "E", Н: "H", К: "K", М: "M", О: "O", Р: "P", Т: "T", Х: "X", У: "Y", а: "a", в: "b", с: "c", е: "e", н: "h", к: "k", м: "m", о: "o", р: "p", т: "t", х: "x", у: "y" };
const latinize = (text: string) => text.replace(/[АВСЕНКМОРТХУавсенкмортху]/g, (char) => CYRILLIC_LOOKALIKES[char] ?? char);

function parseCarLabel(value: string): LynxCar {
  const years = value.match(/(\d{2})-(\d{2})?\s*$/);
  const toFullYear = (two: string) => Number(two) + (Number(two) >= 80 ? 1900 : 2000);
  return {
    value,
    base: latinize(value.replace(/\d{2}-(?:\d{2})?\s*$/, "").trim()),
    yearFrom: years ? toFullYear(years[1]) : null,
    yearTo: years?.[2] ? toFullYear(years[2]) : null,
  };
}

async function lynxCars(vendor: string): Promise<LynxCar[]> {
  const text = await lynxRequest("/index.php?route=module/mainmenucategory/car", { vendor });
  const payload = JSON.parse(text) as { list?: Array<{ value?: string }> };
  return (payload.list ?? [])
    .map((item) => item.value ?? "")
    .filter((value) => value && !/^model range$/i.test(value))
    .map(parseCarLabel);
}

async function lynxModifications(vendor: string, car: string): Promise<LynxModification[]> {
  const text = await lynxRequest("/index.php?route=module/mainmenucategory/modifications", { vendor, car });
  const payload = JSON.parse(text) as {
    list?: Array<{ car_model?: string; car_year?: string; power_engine?: string }>;
  };
  return (payload.list ?? [])
    .filter((item) => item.car_model)
    .map((item) => {
      const carModel = item.car_model ?? "";
      const litres = carModel.match(/(\d{1,2}(?:\.\d)?)/);
      const kw = (item.power_engine ?? "").match(/^(\d{2,3})/);
      return {
        carModel,
        carYear: item.car_year ?? "",
        powerEngine: item.power_engine ?? "",
        displacementCc: litres ? Math.round(Number(litres[1]) * (Number(litres[1]) < 20 ? 1000 : 1)) : null,
        powerKw: kw ? Number(kw[1]) : null,
        engineCodes: [...carModel.matchAll(/\(([^)]+)\)/g)]
          .flatMap((match) => match[1].split(/[,\s]+/))
          .map((code) => code.trim().toUpperCase())
          .filter((code) => code.length >= 3),
      };
    });
}

const compact = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "");

function chooseCar(cars: LynxCar[], query: FilterLookupQuery, vendor: string): LynxCar | null {
  // Каталожные имена дублируют марку («Haval H6», «Haval Big Dog») — в LYNX
  // модель зовётся без неё; пробуются оба варианта плюс упрощённое имя.
  const rawModel = query.model ?? "";
  const withoutVendor = rawModel.replace(new RegExp(`^${vendor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+`, "i"), "");
  const names = [rawModel, withoutVendor, simplifyVehicleModelName(rawModel), simplifyVehicleModelName(withoutVendor)]
    .map((name) => name.trim())
    .filter(Boolean)
    .filter((name, index, all) => all.indexOf(name) === index);
  const year = Number(query.year);
  // LYNX пишет альтернативные имена через «|»: «M11 | A3 Hatchback», «A1 | KIMO»,
  // «AMULET | COWIN (A15)» — каждая альтернатива матчится отдельно, кузовные
  // суффиксы и скобки у альтернатив срезаются.
  const alternatives = (car: LynxCar) => car.base.split("|")
    .map((part) => part.replace(/\([^)]*\)/g, " ").trim())
    .filter(Boolean)
    .flatMap((part) => [part, simplifyVehicleModelName(part)].filter(Boolean));
  for (const name of names) {
    const target = compact(name);
    const matchQuality = (car: LynxCar) => {
      let best = Infinity;
      for (const alternative of alternatives(car)) {
        const base = compact(alternative);
        if (!base) continue;
        if (base === target) return 0;
        if (base.startsWith(target) || target.startsWith(base)) best = Math.min(best, Math.abs(base.length - target.length));
      }
      return best;
    };
    const matches = cars
      .map((car) => ({ car, quality: matchQuality(car) }))
      .filter(({ quality }) => Number.isFinite(quality))
      .filter(({ car }) => !year || !car.yearFrom
        || (year >= car.yearFrom - 1 && (!car.yearTo || year <= car.yearTo + 1)));
    if (matches.length) {
      // Точное совпадение имени первым; иначе ближайшее по длине к запросу —
      // «AVENSIS» не должен уезжать в «AVENSIS VERSO».
      return matches.sort((left, right) => left.quality - right.quality)[0].car;
    }
  }
  return null;
}

function chooseModification(modifications: LynxModification[], query: FilterLookupQuery): LynxModification | null {
  if (!modifications.length) return null;
  if (modifications.length === 1) return modifications[0];
  const requestedCodes = (query.engineCodes ?? []).map(compact).filter(Boolean);
  if (requestedCodes.length) {
    const byCode = modifications.filter((item) => item.engineCodes.some((code) => requestedCodes.includes(compact(code))));
    if (byCode.length === 1) return byCode[0];
    if (byCode.length) modifications = byCode;
  }
  const expectedCc = Number(query.engineDisplacementCc);
  if (expectedCc >= 500) {
    const scored = modifications
      .filter((item) => item.displacementCc !== null)
      .map((item) => ({ item, diff: Math.abs((item.displacementCc ?? 0) - expectedCc) }))
      .sort((left, right) => left.diff - right.diff);
    // Литраж в каталоге с одним знаком: «1.6» покрывает 1591…1600, погрешность
    // округления до 50 см³. Соседний мотор (1,5 → 1,6) отстоит на 100 и больше —
    // прежний допуск 200 см³ подбирал ему чужие фильтры.
    if (scored.length && scored[0].diff <= 60 && (scored.length === 1 || scored[1].diff - scored[0].diff >= 100 || scored[1].item.displacementCc === scored[0].item.displacementCc)) {
      // Одинаковый объём, разная мощность — уточняем по кВт, если он задан.
      const sameCc = scored.filter((entry) => entry.item.displacementCc === scored[0].item.displacementCc).map((entry) => entry.item);
      const expectedKw = Number(query.enginePowerKw);
      if (sameCc.length > 1 && expectedKw > 0) {
        const byKw = sameCc.sort((left, right) => Math.abs((left.powerKw ?? 0) - expectedKw) - Math.abs((right.powerKw ?? 0) - expectedKw));
        return byKw[0];
      }
      return scored[0].item;
    }
  }
  return null;
}

const FILTER_TYPE_MAP: Array<[RegExp, keyof ServiceFilterRecommendations]> = [
  [/^oil filter/i, "oil"],
  [/^air filter/i, "air"],
  [/^cabin filter/i, "cabin"],
  [/^fuel filter/i, "fuel"],
  // «A/T FILTER», «AT filter», «CVT filter», «gearbox filter» — одно и то же.
  // Шаблон знал только голое AT, и позиция, записанная через дробь, уходила
  // мимо категории: у машины с подобранным фильтром коробки карточка
  // оставалась пустой.
  [/(transmission|gearbox|\bA\/?T\b|CVT|DSG|DCT).*filter|filter.*(transmission|gearbox|\bA\/?T\b|CVT|DSG|DCT)/i, "transmission"],
];

function parsePartsTable(html: string, url: string, confidence: "exact" | "catalog"): ServiceFilterRecommendations {
  const filters = EMPTY_FILTERS();
  for (const row of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? []) {
    if (!row.includes("list_showtable-code")) continue;
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)]
      .map((match) => match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (cells.length < 2) continue;
    const [partNumber, description] = cells;
    const category = FILTER_TYPE_MAP.find(([pattern]) => pattern.test(description))?.[1];
    if (!category || !/^[A-Z]{1,4}-?\d/.test(partNumber)) continue;
    filters[category].push({
      partNumber,
      url,
      source: `${SOURCE_LABEL} · ${description}`,
      confidence,
    } satisfies OilFilterRecommendation);
  }
  return filters;
}

function emptyResult(note: string): LynxLookupResult {
  return { filters: EMPTY_FILTERS(), source: { id: "lynx", label: SOURCE_LABEL, url: `${BASE_URL}/index.php?route=product/category/podbor`, ok: false, note } };
}

export async function lookupLynxFilterResult(query: FilterLookupQuery): Promise<LynxLookupResult> {
  const vendor = (resolveBrand(query.make ?? "")?.make ?? query.make ?? "").trim().toUpperCase();
  if (!vendor || !query.model) return emptyResult("Недостаточно данных: нужны марка и модель");
  try {
    const cars = await lynxCars(vendor);
    if (!cars.length) return emptyResult("Марка не представлена в каталоге LYNXauto");
    const car = chooseCar(cars, query, vendor);
    if (!car) return emptyResult("Модель этого года не найдена в каталоге LYNXauto");
    const modifications = await lynxModifications(vendor, car.value);
    const modification = chooseModification(modifications, query);
    // Объём из техпаспорта не совпал ни с одной модификацией — этого мотора в
    // каталоге нет (китайский Seltos 1.5 против европейских 1.6/2.0). Резервный
    // подбор «по всем моторам модели» тут подставил бы чужие фильтры.
    const expectedCc = Number(query.engineDisplacementCc);
    const knownCc = modifications.map((item) => item.displacementCc).filter((value): value is number => value !== null);
    if (!modification && expectedCc >= 500 && knownCc.length && !knownCc.some((value) => Math.abs(value - expectedCc) <= 60)) {
      const offered = [...new Set(knownCc.map((value) => (value / 1000).toFixed(1)))].sort().join(", ");
      return emptyResult(`Двигатель ${expectedCc} см³ в каталоге LYNXauto для этой модели не заведён — есть только ${offered} л`);
    }

    const partsUrl = (candidate: LynxModification) => `${BASE_URL}/index.php?` + new URLSearchParams({
      route: "product/category/podbor",
      vendor,
      car: car.value,
      year: candidate.carYear,
      modification: candidate.carModel,
      power_engine: candidate.powerEngine,
      path: FILTERS_CATEGORY_PATH,
    }).toString();

    if (!modification) {
      // Мотор не подтверждён (объём не задан или у машины несколько моторов
      // одного объёма). Таблицы всех модификаций сравниваются по категориям:
      // где артикулы у всех совпали — это и есть ответ (салонный почти всегда,
      // масляный/воздушный у одного семейства моторов); где расходятся —
      // отдаются все варианты кандидатами со сверкой по двигателю.
      const fallback = modifications[0];
      if (!fallback) return emptyResult("Модификации не найдены в каталоге LYNXauto");
      const tables: ServiceFilterRecommendations[] = [];
      for (const candidate of modifications.slice(0, 6)) {
        const candidateUrl = partsUrl(candidate);
        const html = await lynxRequest(`/index.php?${new URL(candidateUrl).searchParams.toString()}`).catch(() => "");
        const parsed = parsePartsTable(html, candidateUrl, "catalog");
        if (Object.values(parsed).some((items) => items.length > 0)) tables.push(parsed);
      }
      const filters = EMPTY_FILTERS();
      const disputed: string[] = [];
      for (const category of Object.keys(filters) as Array<keyof ServiceFilterRecommendations>) {
        const perTable = tables.map((table) => table[category]).filter((items) => items.length > 0);
        if (!perTable.length) continue;
        const signature = (items: OilFilterRecommendation[]) => items.map((item) => item.partNumber).sort().join("|");
        const unanimous = perTable.every((items) => signature(items) === signature(perTable[0]));
        const seen = new Set<string>();
        for (const item of perTable.flat()) {
          if (seen.has(item.partNumber)) continue;
          seen.add(item.partNumber);
          filters[category].push(unanimous ? item : { ...item, source: `${item.source} · вариант по одной из модификаций, сверить по двигателю` });
        }
        if (!unanimous) disputed.push(category);
      }
      const found = Object.values(filters).some((items) => items.length > 0);
      const label = (category: string) => ({ oil: "масляный", air: "воздушный", cabin: "салонный", fuel: "топливный", transmission: "АКПП" } as Record<string, string>)[category] ?? category;
      return {
        filters,
        source: {
          id: "lynx", label: SOURCE_LABEL, url: partsUrl(fallback), ok: found,
          note: found
            ? `Найдено модификаций: ${modifications.length}${disputed.length ? ` — ${disputed.map(label).join(", ")}: показаны варианты всех моторов, сверить по двигателю` : " — артикулы у всех моторов совпадают"}`
            : `Найдено модификаций: ${modifications.length} — таблицы фильтров пустые`,
        },
      };
    }

    // У LYNX одна и та же машина бывает заведена несколькими строками с тем же
    // мотором («1.5 T (JLSUV) (GW4G15K)» и «1.5T (GW4G15K)»), и таблица
    // фильтров заполнена не у всех — перебираются двойники по коду/объёму.
    const sameEngine = (candidate: LynxModification) =>
      candidate === modification
      || (modification.engineCodes.length > 0 && candidate.engineCodes.some((code) => modification.engineCodes.includes(code)))
      || (modification.displacementCc !== null && candidate.displacementCc === modification.displacementCc
        && (modification.powerKw === null || candidate.powerKw === modification.powerKw));
    const attempts = [modification, ...modifications.filter((candidate) => candidate !== modification && sameEngine(candidate))].slice(0, 4);
    let chosen = modification;
    let filters = EMPTY_FILTERS();
    let url = partsUrl(modification);
    for (const candidate of attempts) {
      const candidateUrl = partsUrl(candidate);
      const html = await lynxRequest(`/index.php?${new URL(candidateUrl).searchParams.toString()}`).catch(() => "");
      const parsed = parsePartsTable(html, candidateUrl, "exact");
      if (Object.values(parsed).some((items) => items.length > 0)) {
        chosen = candidate;
        filters = parsed;
        url = candidateUrl;
        break;
      }
    }
    const found = Object.values(filters).some((items) => items.length > 0);
    return {
      filters,
      source: {
        id: "lynx", label: SOURCE_LABEL, url, ok: found,
        note: found
          ? `Модификация ${chosen.carModel} · ${chosen.powerEngine} кВт (л.с.) подтверждена`
          : "Фильтры для этой модификации в каталоге не заведены",
      },
    };
  } catch {
    return emptyResult("Источник временно недоступен");
  }
}
