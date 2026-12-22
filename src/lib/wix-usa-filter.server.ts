import "server-only";

import type { OilFilterRecommendation, ServiceFilterCategory, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
import type { FilterLookupQuery } from "./filter-fallbacks.server.ts";
import { resolveBrand } from "./brand-registry.ts";
import { simplifyVehicleModelName } from "./model-name.ts";

/**
 * WIX Filters USA — мобильный каталог m.wixfilters.com с открытыми JSON-
 * эндпоинтами (год → марка → модель → мотор → фильтры). Покрывает рынок США
 * и Канады: Camaro, Silverado, Acura, Cadillac, Dodge, а также американские
 * версии японцев и корейцев. Резерв RockAuto: тот блокирует IP на уровне
 * TCP, а этот каталог отвечает без капчи.
 *
 *   GET /search/YearMakes2?vehicleYear=2013&section=1               → [{ID, Description}]
 *   GET /search/MakeModels2?vehicleYear=..&section=1&make=14         → [{ID, Description}]
 *   GET /search/MakeEngines2?...&make=14&model=208                   → [{ID, Description}] (ID 0 = All Engines)
 *   GET /search/SearchPartsByVehicle3?...&model=208&engine=88474     → [{PartNumber, FilterType, Engine, Comments}]
 */

const BASE_URL = "https://m.wixfilters.com";
const SOURCE_LABEL = "WIX USA Catalogue";
const SECTION_PASSENGER = 1;
const REQUEST_TIMEOUT_MS = 9_000;
const CACHE_TTL_MS = 6 * 60 * 60_000;

const EMPTY_FILTERS = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });

type WixUsaOption = { ID: number; Description: string };
type WixUsaPart = {
  MakeModel?: string;
  Engine?: string;
  PartNumber?: string;
  PartID?: number;
  FilterType?: string;
  FilterLoc?: string;
  Comments?: string;
};

export type WixUsaLookupResult = {
  filters: ServiceFilterRecommendations;
  source: { id: "wix-usa"; label: typeof SOURCE_LABEL; url: string; ok: boolean; note: string };
};

const cache = new Map<string, { expiresAt: number; value: Promise<unknown> }>();

async function getJson<T>(path: string, params: Record<string, string | number>): Promise<T> {
  const url = `${BASE_URL}${path}?${new URLSearchParams(Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)]))).toString()}`;
  const hit = cache.get(url);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;
  const value = fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      "X-Requested-With": "XMLHttpRequest",
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: `${BASE_URL}/Search/ByVehicles`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  }).then(async (response) => {
    if (!response.ok) throw new Error(`WIX USA HTTP ${response.status}`);
    return await response.json() as T;
  });
  cache.set(url, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(url);
    throw error;
  }
}

const compact = (value: string | undefined) => (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

function chooseByName(options: WixUsaOption[], requested: string): WixUsaOption | null {
  const variants = [requested, simplifyVehicleModelName(requested)].map(compact).filter(Boolean);
  for (const variant of variants) {
    const exact = options.find((option) => compact(option.Description) === variant);
    if (exact) return exact;
  }
  for (const variant of variants) {
    const near = options
      .filter((option) => {
        const candidate = compact(option.Description);
        return candidate.length >= 2 && (candidate.startsWith(variant) || variant.startsWith(candidate) || candidate.includes(variant));
      })
      .sort((left, right) => Math.abs(compact(left.Description).length - variant.length) - Math.abs(compact(right.Description).length - variant.length));
    if (near.length) return near[0];
  }
  return null;
}

type ParsedEngine = { option: WixUsaOption; cc: number | null; code: string; fuel: "gasoline" | "diesel" | "electric" | null; turbo: boolean };

/** «L4 2.0L 1998cc 122 CID  (Turbo Charged LTG Gas FI DI DOHC Valves 16 Vin X )». */
function parseEngine(option: WixUsaOption): ParsedEngine {
  const text = option.Description ?? "";
  const cc = Number(text.match(/(\d{3,5})\s*cc/i)?.[1]) || (Number(text.match(/(\d{1,2}\.\d)\s*L\b/i)?.[1]) * 1000 || null);
  const code = text.match(/\((?:Turbo\s*Charged|Naturally\s*Aspirated|Super\s*Charged)?\s*([A-Z][A-Z0-9]{1,6})\s+(?:Gas|Diesel|Electric|Flex|Hybrid|CNG|LPG)/i)?.[1]?.toUpperCase() ?? "";
  const fuel = /Diesel/i.test(text) ? "diesel" as const : /Electric(?!\/)/i.test(text) && !/Gas/i.test(text) ? "electric" as const : /Gas|Flex|Hybrid/i.test(text) ? "gasoline" as const : null;
  return { option, cc: cc && cc >= 500 ? Math.round(cc) : null, code, fuel, turbo: /Turbo|Super\s*Charged/i.test(text) };
}

function chooseEngines(engines: ParsedEngine[], query: FilterLookupQuery): { selected: ParsedEngine[]; exact: boolean } {
  let candidates = engines.filter((engine) => engine.option.ID !== 0);
  if (query.fuelType) candidates = candidates.filter((engine) => !engine.fuel || engine.fuel === query.fuelType || (query.fuelType === "gasoline" && engine.fuel !== "diesel"));
  const requestedCodes = (query.engineCodes ?? []).map(compact).filter(Boolean);
  if (requestedCodes.length) {
    const byCode = candidates.filter((engine) => engine.code && requestedCodes.some((code) => code === compact(engine.code) || code.includes(compact(engine.code)) || compact(engine.code).includes(code)));
    if (byCode.length === 1) return { selected: byCode, exact: true };
    if (byCode.length > 1) candidates = byCode;
  }
  const expectedCc = Number(query.engineDisplacementCc);
  if (expectedCc >= 500) {
    const byCc = candidates.filter((engine) => engine.cc !== null && Math.abs(engine.cc - expectedCc) / expectedCc <= 0.03);
    if (byCc.length === 1) return { selected: byCc, exact: true };
    if (byCc.length > 1) return { selected: byCc.slice(0, 3), exact: false };
    return { selected: [], exact: false };
  }
  if (candidates.length === 1) return { selected: candidates, exact: true };
  return { selected: candidates.slice(0, 3), exact: false };
}

function partCategory(type: string | undefined): ServiceFilterCategory | null {
  const value = (type ?? "").trim().toUpperCase();
  if (/CABIN|^C\s*AIR/.test(value)) return "cabin";
  if (/^AIR/.test(value)) return "air";
  if (/^OIL/.test(value)) return "oil";
  if (/FUEL/.test(value)) return "fuel";
  if (/TRANS/.test(value)) return "transmission";
  return null;
}

function emptyResult(note: string): WixUsaLookupResult {
  return { filters: EMPTY_FILTERS(), source: { id: "wix-usa", label: SOURCE_LABEL, url: `${BASE_URL}/Search/ByVehicles`, ok: false, note } };
}

export async function lookupWixUsaFilterResult(query: FilterLookupQuery): Promise<WixUsaLookupResult> {
  const make = (resolveBrand(query.make ?? "")?.make ?? query.make ?? "").trim();
  const year = Number(query.year);
  if (!make || !query.model) return emptyResult("Недостаточно данных: нужны марка и модель");
  if (!Number.isInteger(year) || year < 1960) return emptyResult("Каталог США ищет по году выпуска — укажите год");
  try {
    const makes = await getJson<WixUsaOption[]>("/search/YearMakes2", { vehicleYear: year, section: SECTION_PASSENGER });
    const makeOption = chooseByName(makes, make) ?? (make.toUpperCase() === "MERCEDES-BENZ" ? chooseByName(makes, "MERCEDES") : null);
    if (!makeOption) return emptyResult(`Марка ${make} ${year} года не представлена в каталоге США`);
    const models = await getJson<WixUsaOption[]>("/search/MakeModels2", { vehicleYear: year, section: SECTION_PASSENGER, make: makeOption.ID });
    const modelOption = chooseByName(models, query.model);
    if (!modelOption) return emptyResult(`Модель ${query.model} ${year} года не найдена в каталоге США`);
    const engines = (await getJson<WixUsaOption[]>("/search/MakeEngines2", { vehicleYear: year, section: SECTION_PASSENGER, make: makeOption.ID, model: modelOption.ID })).map(parseEngine);
    const { selected, exact } = chooseEngines(engines, query);
    if (!selected.length) return emptyResult("Подходящий мотор не найден в каталоге США: уточните объём или код двигателя");

    const filters = EMPTY_FILTERS();
    const pages = await Promise.allSettled(selected.map((engine) => getJson<WixUsaPart[]>("/search/SearchPartsByVehicle3", {
      vehicleYear: year, section: SECTION_PASSENGER, make: makeOption.ID, model: modelOption.ID, engine: engine.option.ID,
    }).then((parts) => ({ engine, parts }))));
    const resultUrl = (engine: ParsedEngine) => `${BASE_URL}/Search/SearchPartsByVehicleResult?vehicleYear=${year}&section=${SECTION_PASSENGER}&make=${makeOption.ID}&model=${modelOption.ID}&engine=${engine.option.ID}`;
    const designNotes = new Set<string>();
    for (const page of pages) {
      if (page.status !== "fulfilled") continue;
      for (const part of page.value.parts) {
        const category = partCategory(part.FilterType);
        const partNumber = (part.PartNumber ?? "").trim();
        if (!category) continue;
        if (!partNumber || /^(?:NS|NA|N\/A|NONE)$/i.test(partNumber)) {
          if (/Not Serviceable/i.test(part.Comments ?? "")) designNotes.add(`${category}: по каталогу США не обслуживается отдельно`);
          continue;
        }
        filters[category].push({
          partNumber,
          url: resultUrl(page.value.engine),
          source: `${SOURCE_LABEL} · ${page.value.engine.option.Description.replace(/\s+/g, " ").trim()}${exact ? "" : " · вариант, сверить по двигателю"}`,
          confidence: exact ? "exact" : "catalog",
        } satisfies OilFilterRecommendation);
      }
    }
    for (const category of Object.keys(filters) as ServiceFilterCategory[]) {
      filters[category] = [...new Map(filters[category].map((item) => [item.partNumber, item])).values()];
    }
    const found = Object.values(filters).some((items) => items.length > 0);
    return {
      filters,
      source: {
        id: "wix-usa", label: SOURCE_LABEL, url: resultUrl(selected[0]), ok: found,
        note: found
          ? exact
            ? `Мотор ${selected[0].option.Description.replace(/\s+/g, " ").trim()} подтверждён по каталогу США`
            : `Моторов-кандидатов: ${selected.length} — артикулы объединены, сверить по двигателю`
          : "Для этой модификации каталог США фильтров не публикует",
      },
    };
  } catch (cause) {
    return emptyResult(cause instanceof Error && /HTTP/.test(cause.message) ? "Источник временно недоступен" : "Источник временно недоступен");
  }
}
