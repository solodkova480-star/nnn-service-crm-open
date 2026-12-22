import "server-only";
import { parseAsakashiHtml, type AsakashiApplication, type FilterPart } from "./asakashi-parser.ts";
import type { OilFilterRecommendation, ServiceFilterCategory, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
import { selectVehicleApplications } from "./vehicle-identity.ts";
import { lookupMannFilters } from "./mann-filter.server.ts";
import { lookupWixFilterResult } from "./wix-filter.server.ts";
import { lookupSctFilterResult } from "./sct-filter.server.ts";
import { lookupRockautoFilterResult } from "./rockauto-filter.server.ts";
import { lookupLynxFilterResult } from "./lynx-filter.server.ts";
import { lookupWixUsaFilterResult } from "./wix-usa-filter.server.ts";
import { lookupCuratedFilters } from "./local-filter-catalog.server.ts";
import { transmissionFiltersFor } from "./transmission-filter-catalog.server.ts";
import { verifiedTransmissionFiltersFor } from "./transmission-filter-verified.server.ts";
import { catalogMakeAliases } from "./brand-registry.ts";
import { isJapanOnlyModel } from "./jdm-body-engine.ts";

export type FilterLookupQuery = {
  vin?: string;
  make?: string;
  model?: string;
  year?: string;
  trim?: string;
  engineCodes?: string[];
  bodyCodes?: string[];
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  fuelType?: "gasoline" | "diesel";
  modificationId?: string;
  modificationLabel?: string;
};

export type FilterSourceStatus = {
  id: string;
  label: string;
  url: string;
  mode: "automatic" | "manual" | "commercial";
  ok: boolean;
  note: string;
};

export type SakuraApplication = {
  slug?: string;
  year_1?: string;
  model?: { description?: string };
  engine_series?: { description?: string };
  engine_cc?: { name?: string };
  fuel?: { name?: string };
};

export type SakuraProduct = {
  sakura_number?: string;
  slug?: string | null;
  product_type?: string;
};

const SAKURA = "https://www.sakurafilter.com";
const ASAKASHI = "https://www.jsfilter.jp";
const AZUMI = "https://www.azfilter.jp";
const JDA = "https://jdafilter.com";
const EMPTY_FILTERS = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
const cache = new Map<string, { expiresAt: number; value: Promise<unknown> }>();
/**
 * Срок одного запроса к JS Asakashi и AZUMI. У адаптера три запроса подряд
 * (марки, модели, применимость) при общем потолке двенадцать секунд, и по
 * десять секунд на запрос означали, что зависший каталог держал весь веер до
 * потолка — 18.09 так «не ответили» Asakashi и AZUMI у Pajero Junior. Живой
 * ответ приходит за доли секунды; не пришёл за шесть — уже не придёт.
 */
const JP_CATALOG_FETCH_TIMEOUT_MS = 6_000;

type AsakashiModel = { app_model_id?: string | number; app_model_name?: string };

function catalogueText(value: string) {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&raquo;/gi, "»")
    .replace(/&#0?39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export function parseAsakashiBrands(html: string) {
  const select = html.match(/<select[^>]+(?:id|name)=["'](?:selBrand)["'][^>]*>([\s\S]*?)<\/select>/i)?.[1] ?? "";
  return [...select.matchAll(/<option[^>]+value=["']?([^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/option>/gi)]
    .map((match) => ({ id: match[1], name: catalogueText(match[2]) }))
    .filter((item) => item.id && item.name);
}

async function cachedAsakashiText(key: string, path: string, body?: URLSearchParams, ttlMs = 7 * 24 * 60 * 60 * 1000) {
  const cacheKey = `asakashi:text:${key}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<string>;
  const value = fetch(`${ASAKASHI}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${ASAKASHI}/catalogue`,
      "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup",
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : {}),
    },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(JP_CATALOG_FETCH_TIMEOUT_MS),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`JS Asakashi HTTP ${response.status}`);
    return response.text();
  });
  cache.set(cacheKey, { expiresAt: Date.now() + ttlMs, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(cacheKey);
    throw error;
  }
}

async function cachedAsakashiJson<T>(key: string, path: string, body: URLSearchParams, ttlMs = 7 * 24 * 60 * 60 * 1000): Promise<T> {
  const cacheKey = `asakashi:json:${key}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;
  const value = fetch(`${ASAKASHI}${path}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${ASAKASHI}/catalogue`,
      "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup",
    },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(JP_CATALOG_FETCH_TIMEOUT_MS),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`JS Asakashi HTTP ${response.status}`);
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

async function cachedAzumiText(key: string, path: string, ttlMs = 7 * 24 * 60 * 60 * 1000) {
  const cacheKey = `azumi:text:${key}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<string>;
  const value = fetch(`${AZUMI}${path}`, {
    headers: { Accept: "text/html,application/json", "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup" },
    cache: "no-store",
    signal: AbortSignal.timeout(JP_CATALOG_FETCH_TIMEOUT_MS),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`AZUMI HTTP ${response.status}`);
    return response.text();
  });
  cache.set(cacheKey, { expiresAt: Date.now() + ttlMs, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(cacheKey);
    throw error;
  }
}

async function cachedJdaText(key: string, path: string, ttlMs = 7 * 24 * 60 * 60 * 1000) {
  const cacheKey = `jda:text:${key}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<string>;
  const value = fetch(`${JDA}${path}`, {
    headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup" },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`JDA HTTP ${response.status}`);
    return response.text();
  });
  cache.set(cacheKey, { expiresAt: Date.now() + ttlMs, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(cacheKey);
    throw error;
  }
}

async function cachedJdaJson<T>(key: string, path: string, body: URLSearchParams, ttlMs = 7 * 24 * 60 * 60 * 1000): Promise<T> {
  const cacheKey = `jda:json:${key}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;
  const value = fetch(`${JDA}${path}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${JDA}/catalog.php`,
      "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup",
    },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`JDA HTTP ${response.status}`);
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

async function cachedJson<T>(path: string, ttlMs = 7 * 24 * 60 * 60 * 1000): Promise<T> {
  const key = `json:${path}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;
  const value = fetch(`${SAKURA}${path}`, {
    headers: {
      Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${SAKURA}/index.php/products`,
      "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`Sakura HTTP ${response.status}`);
    return response.json() as Promise<T>;
  });
  cache.set(key, { expiresAt: Date.now() + ttlMs, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(key);
    throw error;
  }
}

type ApplicationYearRange = { from: number; to: number; inferredEnd: boolean };

async function applicationYearRange(slug: string) {
  const key = `html:${slug}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<ApplicationYearRange | null>;
  const value = fetch(`${SAKURA}/applications/${slug}`, {
    headers: { "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup" },
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  }).then(async (response) => {
    if (!response.ok) return null;
    const html = await response.text();
    const range = html.match(/<title>[^<]*?\b(19\d{2}|20\d{2})\s*-\s*(19\d{2}|20\d{2})\s*\|\s*Sakura Filter/i);
    if (range) return { from: Number(range[1]), to: Number(range[2]), inferredEnd: false };
    const singleYear = html.match(/<title>[^<]*?\b(19\d{2}|20\d{2})\s*\|\s*Sakura Filter/i);
    // Sakura often stores only the generation start year (for example BMW F15
    // 2013) rather than a closed range. Bound the inference to eight years and
    // downgrade the result to catalogue confidence instead of pretending it is
    // an exact year match.
    return singleYear ? { from: Number(singleYear[1]), to: Number(singleYear[1]) + 8, inferredEnd: true } : null;
  });
  cache.set(key, { expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000, value });
  return value;
}

function normalize(value: string | undefined) {
  return (value ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function modificationBodyCodes(modelSegment: string) {
  const generation = modelSegment.split(",").slice(1).join(" ").replace(/\(\s*\d{4}[\s\S]*$/g, " ");
  return [...new Set((generation.toUpperCase().match(/\b[A-Z0-9]{2,8}\b/g) ?? [])
    .filter((token) => /\d/.test(token) || /^[A-Z]{2,3}$/.test(token)))];
}

/**
 * Turns a confirmed catalogue modification into the same structured hints used
 * by every filter adapter. Explicit VIN/document fields always win; the label
 * only fills gaps and adds compatible platform aliases.
 */
export function enrichFilterLookupQuery(query: FilterLookupQuery): FilterLookupQuery {
  const label = query.modificationLabel?.trim();
  if (!label) return query;
  const parts = label.split(/\s+-\s+/).map((part) => part.trim()).filter(Boolean);
  const offset = /^CARS$/i.test(parts[0] ?? "") ? 1 : 0;
  const makerSegment = parts[offset] ?? "";
  const modelSegment = parts[offset + 1] ?? "";
  const typeSegment = parts.slice(offset + 2).join(" - ");
  const derivedMake = makerSegment.replace(/\s*\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const derivedModel = modelSegment.split(",")[0]?.replace(/\s*\(\s*\d{4}[\s\S]*$/g, "").trim() ?? "";
  const typeWithoutYears = typeSegment.replace(/\s*\(\s*\d{4}\s*[-–]\s*\d{4}\s*\)\s*$/i, "").trim();
  const modelForTrim = query.model || derivedModel;
  const modelIndex = modelForTrim ? typeWithoutYears.toUpperCase().lastIndexOf(modelForTrim.toUpperCase()) : -1;
  const derivedTrim = (modelIndex >= 0
    ? typeWithoutYears.slice(modelIndex + modelForTrim.length)
    : typeWithoutYears).replace(/^\s*[-/,]\s*/, "").trim();
  const displacement = typeWithoutYears.match(/(?:^|[^0-9])(\d{1,2}[.,]\d{1,2})(?!\d)/)?.[1];
  const derivedDisplacementCc = displacement ? String(Math.round(Number(displacement.replace(",", ".")) * 1000)) : "";
  const existingBodyCodes = (query.bodyCodes ?? []).filter(Boolean);
  const labelBodyCodes = modificationBodyCodes(modelSegment).filter((candidate) => (
    !existingBodyCodes.length
    || existingBodyCodes.some((known) => {
      const left = normalize(candidate).replace(/\s+/g, "");
      const right = normalize(known).replace(/\s+/g, "");
      return left.includes(right) || right.includes(left);
    })
  ));

  return {
    ...query,
    make: query.make || derivedMake || undefined,
    model: query.model || derivedModel || undefined,
    trim: query.trim || derivedTrim || undefined,
    engineDisplacementCc: query.engineDisplacementCc || derivedDisplacementCc || undefined,
    bodyCodes: [...new Set([...existingBodyCodes, ...labelBodyCodes])],
  };
}

function makeAliases(make: string | undefined) {
  const normalized = normalize(make);
  // Точечные написания конкретных каталогов поверх общего реестра марок.
  const catalogSpecific: Record<string, string[]> = {
    "MERCEDES BENZ": ["MERCEDES BENZ"],
    "GREAT WALL": ["GREAT WALL MOTOR", "GREAT WALL"],
    HAVAL: ["HAVAL", "GREAT WALL MOTOR"],
  };
  const registryAliases = catalogMakeAliases(make);
  const combined = [...new Set([
    ...(catalogSpecific[normalized] ?? []),
    ...registryAliases,
    ...(normalized ? [normalized] : []),
  ])];
  return combined.length ? combined : [normalized];
}

function modelScore(description: string, query: FilterLookupQuery) {
  const candidate = normalize(description);
  const model = normalize(query.model);
  const trim = normalize(query.trim);
  const exact = normalize([query.model, query.trim].filter(Boolean).join(" "));
  const compactCandidate = candidate.replace(/\s+/g, "");
  const compactModel = model.replace(/\s+/g, "");
  const compactExact = exact.replace(/\s+/g, "");
  if (compactExact && compactCandidate === compactExact) return 150;
  if (exact && candidate === exact) return 140;
  if (exact && candidate.includes(exact)) return 125;
  if (model && trim && candidate.includes(model) && candidate.includes(trim)) return 115;
  // The catalogue frequently has no separate model row for a platform/trim
  // code (for example Hyundai Elantra HD). Keep the exact base model ahead of
  // similarly named generations and let the application/engine score resolve it.
  if (compactModel && compactCandidate === compactModel) return 110;
  if (model && candidate === model) return 100;
  if (model && new RegExp(`^${model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} F\\d{2}(?: |$)`).test(candidate)) return 105;
  if (model && (candidate.startsWith(`${model} `) || compactCandidate.startsWith(compactModel))) return 80;
  return 0;
}

function asakashiModelScore(description: string, query: FilterLookupQuery) {
  let score = modelScore(description, query);
  const candidate = normalize(description);
  const compactCandidate = candidate.replace(/\s+/g, "");
  const trim = normalize(query.trim).replace(/\s+/g, "");
  const trimSuffix = trim.match(/\d{2,3}[A-Z]{1,3}$/)?.[0];
  if (trimSuffix && compactCandidate.endsWith(trimSuffix)) score += 60;
  const requestedDrive = trim.match(/(?:XDRIVE|SDRIVE|4MATIC|QUATTRO|AWD|FWD|RWD)/)?.[0];
  const candidateDrive = compactCandidate.match(/(?:XDRIVE|SDRIVE|4MATIC|QUATTRO|AWD|FWD|RWD)/)?.[0];
  if (requestedDrive && candidateDrive) score += requestedDrive === candidateDrive ? 20 : -10;
  const diesel = /(?:DIESEL|TDI|CDI|CRDI|\d{2,3}D)$/.test(compactCandidate);
  const gasoline = /(?:GASOLINE|PETROL|TSI|TFSI|GDI|MPI|\d{2,3}I)$/.test(compactCandidate);
  if (query.fuelType === "diesel") score += diesel ? 15 : gasoline ? -35 : 0;
  if (query.fuelType === "gasoline") score += gasoline ? 15 : diesel ? -35 : 0;
  return score;
}

export function rankAsakashiModels(models: AsakashiModel[], query: FilterLookupQuery) {
  const ranked = models
    .map((model) => ({
      id: String(model.app_model_id ?? ""),
      description: model.app_model_name?.trim() ?? "",
      score: asakashiModelScore(model.app_model_name ?? "", query),
    }))
    .filter((model) => model.id && model.description && model.score >= 80)
    .sort((left, right) => right.score - left.score);
  const topScore = ranked[0]?.score ?? 0;
  // The catalogue accepts a comma-separated model list in one request. Keep
  // several same-score trims when the registration document has no trim, then
  // let year/displacement and application rows resolve the exact generation.
  return ranked.filter((model) => topScore - model.score <= 20).slice(0, 12);
}

function mapCatalogueApplications(applications: AsakashiApplication[], exact: boolean, sourceLabel: string): ServiceFilterRecommendations {
  const filters = EMPTY_FILTERS();
  for (const application of applications) {
    for (const category of Object.keys(filters) as ServiceFilterCategory[]) {
      for (const part of application.filters[category]) {
        filters[category].push({
          partNumber: part.partNumber,
          url: part.url,
          source: exact ? `${sourceLabel} · точная применимость` : `${sourceLabel} · подбор по автомобилю`,
          confidence: exact ? "exact" : "catalog",
        });
      }
    }
  }
  for (const category of Object.keys(filters) as ServiceFilterCategory[]) {
    filters[category] = [...new Map(filters[category].map((item) => [item.partNumber, item])).values()];
  }
  return filters;
}

export async function lookupAsakashiByVehicle(query: FilterLookupQuery): Promise<ServiceFilterRecommendations> {
  if (!query.make || !query.model) return EMPTY_FILTERS();
  const catalogue = await cachedAsakashiText("catalogue", "/catalogue");
  const aliases = makeAliases(query.make);
  const brand = parseAsakashiBrands(catalogue).find((item) => aliases.includes(normalize(item.name)));
  if (!brand) return EMPTY_FILTERS();

  const modelsBody = new URLSearchParams({ classId: "", brandId: brand.id });
  const models = await cachedAsakashiJson<AsakashiModel[]>(`models:${brand.id}`, "/application/get_application_models/", modelsBody);
  const candidates = rankAsakashiModels(models, query);
  if (!candidates.length) return EMPTY_FILTERS();

  const displacement = Number(query.engineDisplacementCc);
  const roundedDisplacement = displacement > 0 ? String(Math.round(displacement / 100) * 100) : "";
  const modelIds = candidates.map((candidate) => candidate.id).join(",");
  const body = new URLSearchParams({
    modelId: modelIds,
    classId: "",
    year: query.year ?? "",
    eng_vol: roundedDisplacement,
    body_val: (query.bodyCodes ?? []).join(","),
  });
  const key = `applications:${modelIds}:${query.year ?? ""}:${roundedDisplacement}:${body.get("body_val") ?? ""}`;
  const applicationHtml = await cachedAsakashiText(key, "/application/get_applications/", body, 24 * 60 * 60 * 1000);
  const applications = parseAsakashiHtml(applicationHtml);
  if (!applications.length) return EMPTY_FILTERS();

  const selection = selectVehicleApplications(applications, {
    make: query.make,
    model: query.model,
    trim: query.trim,
    year: query.year,
    engineDisplacementCc: query.engineDisplacementCc,
    engineCodes: query.engineCodes,
    bodyCodes: query.bodyCodes,
    fuelType: query.fuelType,
  });
  return mapCatalogueApplications(selection.applications, selection.confidence === "exact", "JS Asakashi");
}

function azumiFilterCategory(value: string): ServiceFilterCategory | null {
  const type = normalize(value);
  if (type.includes("CABIN")) return "cabin";
  if (type.includes("TRANSMISSION")) return "transmission";
  if (type.includes("FUEL")) return "fuel";
  if (type.includes("AIR")) return "air";
  if (type.includes("OIL")) return "oil";
  return null;
}

export function parseAzumiApplications(html: string): AsakashiApplication[] {
  return html.split(/<div\s+class=["']spollers__item["']>/i).slice(1).flatMap((chunk) => {
    const button = chunk.match(/<button[^>]*class=["'][^"']*spollers__title[^"']*["'][^>]*>([\s\S]*?)<\/button>/i)?.[1];
    if (!button) return [];
    const yearRange = catalogueText(button.match(/<span[^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? "");
    const title = catalogueText(button.replace(/<span[\s\S]*?<\/span>/i, ""));
    const [make = "", ...modelParts] = title.split("»").map((value) => value.trim());
    const details = new Map<string, string>();
    for (const row of chunk.matchAll(/<div[^>]*class=["']search-res-application__row["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi)) {
      const name = catalogueText(row[1].match(/search-res-application__name["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "").replace(/:$/, "").trim();
      const value = catalogueText(row[1].match(/search-res-application__value["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
      if (name) details.set(normalize(name), value);
    }
    const volumeText = details.get("ENG CC") ?? "";
    const liters = Number(volumeText.match(/([0-9]+(?:\.[0-9]+)?)\s*L/i)?.[1]);
    const filters: AsakashiApplication["filters"] = { oil: [], air: [], fuel: [], cabin: [], transmission: [] };
    for (const column of chunk.matchAll(/search-res-application__filter-type["'][^>]*>([\s\S]*?)<\/div>\s*<ul[^>]*class=["']search-res-application__list["'][^>]*>([\s\S]*?)<\/ul>/gi)) {
      const category = azumiFilterCategory(catalogueText(column[1]));
      if (!category) continue;
      for (const link of column[2].matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*class=["'][^"']*filter-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const partNumber = catalogueText(link[2]);
        if (partNumber) filters[category].push({ partNumber, url: link[1].startsWith("http") ? link[1] : `${AZUMI}${link[1]}` });
      }
    }
    if (!Object.values(filters).some((items) => items.length)) return [];
    return [{
      make,
      model: modelParts.join(" » "),
      yearRange,
      engineVolumeCc: liters > 0 ? Math.round(liters * 1000) : null,
      engineCode: (details.get("ENG CODE") ?? "").replace(/[\[\]]/g, "").split(",")[0]?.trim() ?? "",
      bodyCode: (details.get("MOD") ?? "").replace(/[\[\]]/g, "").split(",")[0]?.trim() ?? "",
      filters,
    }];
  });
}

async function lookupAzumi(query: FilterLookupQuery): Promise<ServiceFilterRecommendations> {
  if (!query.make || !query.model || !/^\d{4}$/.test(query.year ?? "")) return EMPTY_FILTERS();
  const catalogue = await cachedAzumiText("catalogue", "/catalogue");
  const aliases = makeAliases(query.make);
  const brand = parseAsakashiBrands(catalogue).find((item) => aliases.includes(normalize(item.name)));
  if (!brand) return EMPTY_FILTERS();
  const modelsText = await cachedAzumiText(`models:${brand.id}`, `/api/models?brand_id=${encodeURIComponent(brand.id)}`);
  const models = (JSON.parse(modelsText) as Array<{ model_id?: string | number; model?: string }>).map((item) => ({
    app_model_id: item.model_id,
    app_model_name: item.model,
  }));
  const candidates = rankAsakashiModels(models, query);
  if (!candidates.length) return EMPTY_FILTERS();
  const params = new URLSearchParams({ brand_id: brand.id });
  for (const candidate of candidates) params.append("model_id[]", candidate.id);
  params.append("year[]", query.year ?? "");
  const displacement = Number(query.engineDisplacementCc);
  if (displacement > 0) params.append("engine[]", String(Math.round(displacement / 100) * 100));
  for (const code of query.engineCodes ?? []) params.append("eng_no[]", code);
  for (const code of query.bodyCodes ?? []) params.append("body[]", code);
  const html = await cachedAzumiText(`applications:${params.toString()}`, `/catalogue/catalogue/application?${params.toString()}`, 24 * 60 * 60 * 1000);
  const applications = parseAzumiApplications(html);
  const selection = selectVehicleApplications(applications, {
    make: query.make, model: query.model, trim: query.trim, year: query.year,
    engineDisplacementCc: query.engineDisplacementCc, engineCodes: query.engineCodes,
    bodyCodes: query.bodyCodes, fuelType: query.fuelType,
  });
  return mapCatalogueApplications(selection.applications, selection.confidence === "exact", "AZUMI");
}

export function parseJdaMakes(html: string) {
  const select = html.match(/<select[^>]+(?:id|name)=["']search_make_id["'][^>]*>([\s\S]*?)<\/select>/i)?.[1] ?? "";
  return [...select.matchAll(/<option[^>]+value=["']?([^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/option>/gi)]
    .map((match) => ({ id: match[1], name: catalogueText(match[2]) }))
    .filter((item) => item.id && item.name && normalize(item.name) !== "SELECT");
}

function jdaPart(cellHtml: string): FilterPart[] {
  return [...cellHtml.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].flatMap((match) => {
    const partNumber = catalogueText(match[2]);
    const normalized = normalize(partNumber);
    if (!partNumber || ["IN TANK", "N A", "NOT AVAILABLE"].includes(normalized) || /^-+$/.test(partNumber)) return [];
    return [{
      partNumber,
      url: match[1].replace(/&amp;/gi, "&").startsWith("http") ? match[1].replace(/&amp;/gi, "&") : `${JDA}${match[1].replace(/&amp;/gi, "&")}`,
    }];
  });
}

function canonicalJdaBodyCode(value: string) {
  const tokens = normalize(value).split(" ").filter(Boolean);
  return tokens.at(-1) ?? "";
}

export function parseJdaApplications(html: string): AsakashiApplication[] {
  const applications: AsakashiApplication[] = [];
  for (const row of html.matchAll(/<tr(?:\s+[^>]*)?>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td(?:\s+[^>]*)?>([\s\S]*?)<\/td>/gi)].map((match) => match[1]);
    if (cells.length < 11) continue;
    const engineVolumeText = catalogueText(cells[3]);
    const engineVolumeCc = Number(engineVolumeText.replace(/[^0-9]/g, ""));
    const filters: AsakashiApplication["filters"] = {
      oil: jdaPart(cells[6]),
      air: jdaPart(cells[7]),
      fuel: jdaPart(cells[8]),
      cabin: jdaPart(cells[9]),
      transmission: jdaPart(cells[10]),
    };
    if (!Object.values(filters).some((items) => items.length)) continue;
    applications.push({
      yearRange: catalogueText(cells[0]),
      make: catalogueText(cells[1]),
      model: catalogueText(cells[2]),
      engineVolumeCc: Number.isFinite(engineVolumeCc) && engineVolumeCc > 0 ? engineVolumeCc : null,
      engineCode: catalogueText(cells[4]),
      bodyCode: canonicalJdaBodyCode(catalogueText(cells[5])),
      filters,
    });
  }
  return applications;
}

function normalizedIdentityCode(value: string) {
  return normalize(value).replace(/\s+/g, "");
}

function matchesKnownJdaIdentity(application: AsakashiApplication, query: FilterLookupQuery) {
  const engineCodes = (query.engineCodes ?? []).map(normalizedIdentityCode).filter(Boolean);
  const bodyCodes = (query.bodyCodes ?? []).map(normalizedIdentityCode).filter(Boolean);
  const applicationEngine = normalizedIdentityCode(application.engineCode);
  const applicationBody = normalizedIdentityCode(application.bodyCode);
  // A registration-document engine/body code is stronger evidence than the
  // catalogue model name. Do not downgrade it to a model-only guess when JDA
  // omits the corresponding identity column or returns a different code.
  if (engineCodes.length && (!applicationEngine || !engineCodes.includes(applicationEngine))) return false;
  if (bodyCodes.length && (!applicationBody || !bodyCodes.includes(applicationBody))) return false;
  return true;
}

export function selectJdaVehicleFilters(html: string, query: FilterLookupQuery): ServiceFilterRecommendations {
  const applications = parseJdaApplications(html).filter((application) => matchesKnownJdaIdentity(application, query));
  const selection = selectVehicleApplications(applications, {
    make: query.make,
    model: query.model,
    trim: query.trim,
    year: query.year,
    engineDisplacementCc: query.engineDisplacementCc,
    engineCodes: query.engineCodes,
    bodyCodes: query.bodyCodes,
    fuelType: query.fuelType,
  });
  return mapCatalogueApplications(selection.applications, selection.confidence === "exact", "JDA Filter Catalogue");
}

function rankJdaModels(models: AsakashiModel[], query: FilterLookupQuery) {
  const ranked = models
    .map((model) => ({
      id: String(model.app_model_id ?? ""),
      description: model.app_model_name?.trim() ?? "",
      score: modelScore(model.app_model_name ?? "", query),
    }))
    .filter((model) => model.id && model.description && model.score >= 80)
    .sort((left, right) => right.score - left.score);
  const topScore = ranked[0]?.score ?? 0;
  // JDA separates historical generations with suffixes such as INSPIRE2000.
  // Keep the prefixed sibling and let year/engine/body reject the wrong row.
  return ranked.filter((model) => topScore - model.score <= 30).slice(0, 6);
}

async function lookupJda(query: FilterLookupQuery): Promise<ServiceFilterRecommendations> {
  if (!query.make || !query.model || !/^\d{4}$/.test(query.year ?? "")) return EMPTY_FILTERS();
  const catalogue = await cachedJdaText("catalogue", "/catalog.php");
  const aliases = makeAliases(query.make);
  const make = parseJdaMakes(catalogue).find((item) => aliases.includes(normalize(item.name)));
  if (!make) return EMPTY_FILTERS();

  const modelMap = await cachedJdaJson<Record<string, string | number | null>>(
    `models:${make.id}`,
    "/getFilterModelFront.php",
    new URLSearchParams({ makeID: make.id }),
  );
  const candidates = rankJdaModels(Object.entries(modelMap).map(([name, id]) => ({ app_model_id: id ?? "", app_model_name: name })), query);
  if (!candidates.length) return EMPTY_FILTERS();
  const pages = await Promise.all(candidates.map((candidate) => {
    const params = new URLSearchParams({ Search: "Search", search_make_id: make.id, search_model_id: candidate.id });
    return cachedJdaText(`applications:${make.id}:${candidate.id}`, `/catalog.php?${params.toString()}`, 24 * 60 * 60 * 1000);
  }));
  return selectJdaVehicleFilters(pages.join("\n"), query);
}

function trimIdentityTokens(value: string | undefined) {
  const normalized = normalize(value);
  const shortCodes = normalized.split(" ").filter((token) => /^[A-Z0-9]{2,4}$/.test(token));
  const suffix = normalized.match(/\d{2,3}[A-Z]+$/)?.[0];
  return [...new Set([...shortCodes, suffix].filter((token): token is string => Boolean(token)))];
}

function catalogueVinCodeMatches(application: SakuraApplication, query: FilterLookupQuery) {
  const compactVin = (query.vin ?? "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
  if (compactVin.length !== 17) return false;
  const catalogueVinCode = normalize(application.engine_series?.description).match(/\bVIN\s+([A-Z0-9])\b/)?.[1];
  return Boolean(catalogueVinCode && catalogueVinCode === compactVin[7]);
}

export type SakuraApplicationEvaluation = {
  score: number;
  powertrainEvidence: boolean;
  hardRejected: boolean;
  fuelMismatch: boolean;
};

function catalogueFuelType(value: string | undefined): FilterLookupQuery["fuelType"] | null {
  const fuel = normalize(value);
  const diesel = /\b(?:DIESEL|DERV|GASOIL)\b/.test(fuel);
  const gasoline = /\b(?:GASOLINE|PETROL|BENZIN|UNLEADED)\b/.test(fuel);
  return diesel === gasoline ? null : diesel ? "diesel" : "gasoline";
}

export function evaluateSakuraApplication(application: SakuraApplication, query: FilterLookupQuery): SakuraApplicationEvaluation {
  let score = modelScore(application.model?.description ?? "", query);
  let powertrainEvidence = false;
  const engine = normalize(application.engine_series?.description);
  const engineCodes = (query.engineCodes ?? []).map(normalize).filter(Boolean);
  if (engineCodes.some((code) => engine.includes(code))) { score += 60; powertrainEvidence = true; }
  const engineWords = new Set(engine.split(" "));
  if (trimIdentityTokens(query.trim).some((token) => engineWords.has(token))) score += 35;
  const compactVin = (query.vin ?? "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
  const vinPosition8 = compactVin.length === 17 ? compactVin[7] : "";
  const catalogueVinCode = engine.match(/\bVIN\s+([A-Z0-9])\b/)?.[1];
  if (catalogueVinCode && vinPosition8) {
    const matches = catalogueVinCode === vinPosition8;
    score += matches ? 50 : -80;
    if (matches) powertrainEvidence = true;
  }
  const expectedCc = Number(query.engineDisplacementCc);
  const actualCc = Number(application.engine_cc?.name);
  if (expectedCc > 0 && actualCc > 0) {
    const delta = Math.abs(expectedCc - actualCc) / expectedCc;
    if (delta <= 0.05) { score += 30; powertrainEvidence = true; }
    else score -= 80;
  }
  const catalogueFuel = catalogueFuelType(application.fuel?.name);
  const fuelMismatch = Boolean(query.fuelType && catalogueFuel && query.fuelType !== catalogueFuel);
  if (query.fuelType && catalogueFuel === query.fuelType) score += 10;
  return { score, powertrainEvidence, hardRejected: fuelMismatch, fuelMismatch };
}

function engineIdentityTokens(value: string | undefined) {
  return normalize(value)
    .split(" ")
    .filter((token) => token.length >= 4 && /[A-Z]/.test(token) && /\d/.test(token));
}

function samePowertrain(left: SakuraApplication, right: SakuraApplication, query: FilterLookupQuery) {
  const leftEngine = normalize(left.engine_series?.description);
  const rightEngine = normalize(right.engine_series?.description);
  if (leftEngine && leftEngine === rightEngine) return true;

  const queryCodes = (query.engineCodes ?? []).map(normalize).filter(Boolean);
  if (queryCodes.some((code) => leftEngine.includes(code) && rightEngine.includes(code))) return true;

  const leftTokens = new Set(engineIdentityTokens(left.engine_series?.description));
  if (engineIdentityTokens(right.engine_series?.description).some((token) => leftTokens.has(token))) return true;

  const leftWords = new Set(leftEngine.split(" "));
  const rightWords = new Set(rightEngine.split(" "));
  return trimIdentityTokens(query.trim).some((token) => leftWords.has(token) && rightWords.has(token));
}

function productCategory(type: string | undefined): ServiceFilterCategory | null {
  const value = normalize(type);
  if (value.includes("CABIN")) return "cabin";
  if (value.includes("TRANSMISSION")) return "transmission";
  if (value.includes("FUEL")) return "fuel";
  if (value.includes("AIR")) return "air";
  if (value.includes("OIL")) return "oil";
  return null;
}

function productNumberCategory(partNumber: string): ServiceFilterCategory | null {
  if (/^(?:TC|TE)-/i.test(partNumber)) return "transmission";
  if (/^(?:CAC|CAV|CAB|CA)-/i.test(partNumber)) return "cabin";
  if (/^(?:FC|FS|EF)-/i.test(partNumber)) return "fuel";
  if (/^A-/i.test(partNumber)) return "air";
  if (/^(?:EO|C)-/i.test(partNumber)) return "oil";
  return null;
}

export function mapSakuraProducts(products: SakuraProduct[], catalogOnly = false): ServiceFilterRecommendations {
  const filters = EMPTY_FILTERS();
  for (const product of products) {
    const partNumber = product.sakura_number?.trim();
    const numberCategory = productNumberCategory(partNumber ?? "");
    const category = numberCategory === "transmission" ? numberCategory : productCategory(product.product_type) ?? numberCategory;
    if (!category || !partNumber || ["L F", "N S", "N A", "NOT AVAILABLE"].includes(normalize(partNumber))) continue;
    filters[category].push({
      partNumber,
      source: catalogOnly ? "Sakura Filter · применимость модели/поколения" : "Sakura Filter · точная применимость",
      confidence: catalogOnly ? "catalog" : "exact",
      url: product.slug ? `${SAKURA}/products/${product.slug}` : `${SAKURA}/index.php/products`,
    });
  }
  return filters;
}

async function lookupSakura(query: FilterLookupQuery): Promise<ServiceFilterRecommendations> {
  const requestedYear = Number(query.year);
  if (!query.make || !query.model || !Number.isInteger(requestedYear)) return EMPTY_FILTERS();
  const manufacturers = await cachedJson<Record<string, string | null>>("/api/manufacturers?segment-id=AUT001");
  const aliases = makeAliases(query.make);
  const manufacturer = Object.entries(manufacturers).find(([, label]) => label && aliases.includes(normalize(label)));
  if (!manufacturer) return EMPTY_FILTERS();

  const ranges = await cachedJson<Record<string, string | null>>(`/api/ranges?manufacturer-id=${encodeURIComponent(manufacturer[0])}&segment-id=AUT001`);
  const range = Object.entries(ranges).find(([, label]) => normalize(label ?? "").includes("PASSENGER")) ?? Object.entries(ranges)[0];
  if (!range) return EMPTY_FILTERS();
  const models = await cachedJson<Record<string, string | null>>(`/api/models?range-id=${encodeURIComponent(range[0])}&manufacturer-id=${encodeURIComponent(manufacturer[0])}`);
  const candidates = Object.entries(models)
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([id, description]) => ({ id, description, score: modelScore(description, query) }))
    .filter((item) => item.score >= 65)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  const applicationGroups = await Promise.all(candidates.map(async (model) => {
    const params = new URLSearchParams({
      "manufacturer-id": manufacturer[0],
      "range-id": range[0],
      "search_type": "application",
      "segment-id": "AUT001",
    });
    params.append("model-ids[]", model.id);
    const payload = await cachedJson<{ data?: SakuraApplication[] }>(`/api/search-application?${params.toString()}`, 24 * 60 * 60 * 1000);
    return payload.data ?? [];
  }));
  const applications = applicationGroups.flat();

  const ranked = applications
    .filter((item) => item.slug)
    .map((item) => {
      const evaluation = evaluateSakuraApplication(item, query);
      const startYear = Number(item.year_1);
      const delta = Number.isInteger(startYear) ? requestedYear - startYear : Number.NaN;
      const yearPriority = !Number.isFinite(delta) ? 0
        : delta < -1 ? -80
          : delta <= 12 ? Math.max(8, 30 - delta)
            : delta <= 20 ? 0 : -20;
      return { item, ...evaluation, effectiveScore: evaluation.score + yearPriority };
    })
    .filter((candidate) => !candidate.hardRejected)
    // Sakura can return dozens of engines for a generic model. Generation/year
    // must influence the shortlist before the network-heavy application-page
    // checks; otherwise a valid F15 row can be cut off by older generic X5 rows.
    .sort((a, b) => b.effectiveScore - a.effectiveScore)
    .slice(0, 16);
  const result = EMPTY_FILTERS();
  const checked = await Promise.all(ranked.map(async (candidate) => ({
    ...candidate,
    years: candidate.score >= 95 && candidate.item.slug ? await applicationYearRange(candidate.item.slug) : null,
  })));
  const eligible = checked.filter((candidate) => candidate.item.slug && candidate.years && requestedYear >= candidate.years.from && requestedYear <= candidate.years.to);
  const top = eligible[0];
  const runnerUp = eligible[1];
  if (!top || top.score < 95) return EMPTY_FILTERS();
  const topEngine = normalize(top.item.engine_series?.description);
  const ambiguousEngine = runnerUp && top.effectiveScore - runnerUp.effectiveScore < 15
    && normalize(runnerUp.item.engine_series?.description) !== topEngine
    && !catalogueVinCodeMatches(top.item, query);
  if (ambiguousEngine) return EMPTY_FILTERS();
  const selected = eligible.filter((candidate) => (
    top.effectiveScore - candidate.effectiveScore <= 5
    || (top.effectiveScore - candidate.effectiveScore <= 50 && samePowertrain(top.item, candidate.item, query))
  ));
  const productGroups = await Promise.all(selected
    .map(async (candidate) => {
      const payload = await cachedJson<{ data?: SakuraProduct[] }>(`/applications/${candidate.item.slug}/products`, 24 * 60 * 60 * 1000);
      return mapSakuraProducts(payload.data ?? [], Boolean(candidate.years?.inferredEnd || !candidate.powertrainEvidence));
    }));
  for (const found of productGroups) {
    for (const category of Object.keys(result) as ServiceFilterCategory[]) result[category].push(...found[category]);
  }
  for (const category of Object.keys(result) as ServiceFilterCategory[]) {
    result[category] = [...new Map(result[category].map((item) => [item.partNumber, item])).values()];
  }
  return result;
}

type FilterLookupDependencies = {
  sct: typeof lookupSctFilterResult;
  asakashi: typeof lookupAsakashiByVehicle;
  azumi: typeof lookupAzumi;
  jda: typeof lookupJda;
  sakura: typeof lookupSakura;
  mann: typeof lookupMannFilters;
  wix: typeof lookupWixFilterResult;
  rockauto: typeof lookupRockautoFilterResult;
  lynx: typeof lookupLynxFilterResult;
  wixUsa: typeof lookupWixUsaFilterResult;
};

const defaultFilterLookupDependencies: FilterLookupDependencies = {
  sct: lookupSctFilterResult,
  asakashi: lookupAsakashiByVehicle,
  azumi: lookupAzumi,
  jda: lookupJda,
  sakura: lookupSakura,
  mann: lookupMannFilters,
  wix: lookupWixFilterResult,
  rockauto: lookupRockautoFilterResult,
  lynx: lookupLynxFilterResult,
  wixUsa: lookupWixUsaFilterResult,
};

/**
 * Номер кузова (FRAME), а не VIN: короче 17 знаков. Так записаны праворульные
 * японские машины — H57A0029434, NZE121-3012345.
 */
export function isFrameNumber(vin: string | undefined): boolean {
  const value = String(vin ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return value.length >= 6 && value.length < 17;
}

const FILTER_ADAPTER_TIMEOUT_MS = 12_000;
// RockAuto ходит строго серийно с паузами (анти-бот), ему нужен запас.
const ROCKAUTO_ADAPTER_TIMEOUT_MS = 20_000;
// Номер кузова японской машины: RockAuto спрашивается по модели и году, но не
// дольше остальных каталогов веера (двенадцать секунд вместо двадцати) —
// хвостом веера он не станет, а общий срок подбора у такой машины и так
// впритык: японские каталоги по ней отвечают медленнее.
const ROCKAUTO_FRAME_TIMEOUT_MS = FILTER_ADAPTER_TIMEOUT_MS;

async function withFilterAdapterDeadline<T>(operation: () => Promise<T> | T, timeoutMs = FILTER_ADAPTER_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("filter-source-timeout")), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Платформенные близнецы: машины, собранные на одной платформе с теми же
 * моторами — фильтры физически общие. Используются, когда по самой модели
 * ни один источник ничего не дал; позиции помечаются «кандидат».
 */
// twinYear — год, под которым искать близнеца, если он выпускался позже
// (JAC T8 2015 → T6 есть в каталогах только с 2017).
const FILTER_TWIN_VEHICLES: Array<{ make: RegExp; model: RegExp; twinMake: string; twinModel: string; note: string; twinYear?: number }> = [
  { make: /^FORD$/i, model: /^PROBE\b/i, twinMake: "Mazda", twinModel: "626", note: "Ford Probe построен на платформе Mazda 626/MX-6 — фильтры общие" },
  { make: /^EXEED$/i, model: /^(TXL|TX|VX)\b/i, twinMake: "Chery", twinModel: "Tiggo 8", note: "Exeed — премиум-линейка Chery, двигатели общие" },
  { make: /^EXEED$/i, model: /^(LX|RX)\b/i, twinMake: "Chery", twinModel: "Tiggo 7", note: "Exeed — премиум-линейка Chery, двигатели общие" },
  { make: /^GEELY$/i, model: /^TUGELLA\b/i, twinMake: "Volvo", twinModel: "XC40", note: "Geely Tugella на платформе CMA с двигателем Volvo 2.0" },
  // Китайские внутренние имена → экспортные, под которыми машину знают
  // фильтровые каталоги (TecDoc, LYNX, MANN, WIX).
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?(?:BIG\s+DOG(?:\s+HUNTING)?|DAGOU)\b/i, twinMake: "Haval", twinModel: "Dargo", note: "Haval Big Dog (Dagou) на экспорт — Haval Dargo, машина та же" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?(?:BIG\s+DOG(?:\s+HUNTING)?|DAGOU|RAPTOR)\b/i, twinMake: "Haval", twinModel: "Jolion", note: "Мотор 1.5T семейства GW4B15 общий с Jolion" },
  // Ранние Haval продавались как Great Wall Hover — каталоги знают их так.
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?H5\b/i, twinMake: "Great Wall", twinModel: "Hover H5", note: "Haval H5 = Great Wall Hover H5, моторы 2.0 и 2.0 D общие" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?H3\b/i, twinMake: "Great Wall", twinModel: "Hover H3", note: "Haval H3 = Great Wall Hover H3" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?H8\b/i, twinMake: "Great Wall", twinModel: "H8", note: "Haval H8 в каталогах заведён как Great Wall H8" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?CHITU\b/i, twinMake: "Haval", twinModel: "Jolion", note: "Haval Chitu — платформа и мотор 1.5T Jolion" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?(?:BEAST|RAPTOR)\b/i, twinMake: "Haval", twinModel: "H6", note: "Haval Beast/Raptor — платформа и моторы 1.5T/2.0T H6 3-го поколения" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?XIAOLONG\b/i, twinMake: "Haval", twinModel: "Jolion", note: "Haval Xiaolong — платформа L.E.M.O.N. с мотором 1.5T" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?KUGOU\b/i, twinMake: "Haval", twinModel: "Jolion", note: "Haval Kugou (Cool Dog) — платформа L.E.M.O.N., мотор 1.5T Jolion" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?SHENSHOU\b/i, twinMake: "Haval", twinModel: "H6", note: "Haval Shenshou — платформа и моторы 1.5T/2.0T H6 3-го поколения" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?H6\s+NATIONAL\s+TIDE\b/i, twinMake: "Haval", twinModel: "H6", note: "H6 National Tide — версия H6" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?M6\s+PLUS\b/i, twinMake: "Haval", twinModel: "H6", note: "M6 Plus — платформа H6 1-го поколения, мотор 1.5T" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?H2S\b/i, twinMake: "Haval", twinModel: "H2", note: "H2S — версия H2 с тем же мотором 1.5T" },
  { make: /^HAVAL$/i, model: /^(?:HAVAL\s+)?H1\b/i, twinMake: "Great Wall", twinModel: "Voleex C20R", note: "Haval H1 — платформа Great Wall M4/Voleex, мотор 1.5" },
  { make: /^GEELY$/i, model: /^BOYUE\b/i, twinMake: "Geely", twinModel: "Atlas", note: "Geely Boyue на экспорт — Atlas" },
  { make: /^GEELY$/i, model: /^BINYUE\b/i, twinMake: "Geely", twinModel: "Coolray", note: "Geely Binyue на экспорт — Coolray" },
  { make: /^GEELY$/i, model: /^XINGYUE\s+L\b/i, twinMake: "Geely", twinModel: "Monjaro", note: "Geely Xingyue L на экспорт — Monjaro" },
  { make: /^GEELY$/i, model: /^XINGYUE\b/i, twinMake: "Geely", twinModel: "Tugella", note: "Geely Xingyue на экспорт — Tugella" },
  { make: /^GEELY$/i, model: /^HAOYUE\b/i, twinMake: "Geely", twinModel: "Okavango", note: "Geely Haoyue на экспорт — Okavango" },
  // Старые Chery в СНГ продавались под экспортными именами — каталоги знают их так.
  { make: /^CHERY$/i, model: /^A1\b/i, twinMake: "Chery", twinModel: "Kimo", note: "Chery A1 на экспорт — Kimo (S12)" },
  { make: /^CHERY$/i, model: /^A3\b/i, twinMake: "Chery", twinModel: "M11", note: "Chery A3 на экспорт — M11" },
  { make: /^CHERY$/i, model: /^A5\b|^CHANCE\b/i, twinMake: "Chery", twinModel: "Fora", note: "Chery A5 на экспорт — Fora (A21)" },
  { make: /^CHERY$/i, model: /^A13\b|^BONUS\b/i, twinMake: "Chery", twinModel: "Very", note: "Chery A13 / Bonus / Very — одна платформа (J15)" },
  { make: /^CHERY$/i, model: /^A13\b|^BONUS\b/i, twinMake: "Chery", twinModel: "Bonus", note: "Chery A13 на экспорт — Bonus" },
  { make: /^CHERY$/i, model: /^A15\b/i, twinMake: "Chery", twinModel: "Amulet", note: "Chery A15 на экспорт — Amulet" },
  { make: /^CHERY$/i, model: /^B11\b|^BOSS\b/i, twinMake: "Chery", twinModel: "Eastar", note: "Chery B11 / Boss на экспорт — Eastar" },
  { make: /^CHERY$/i, model: /^B14\b/i, twinMake: "Chery", twinModel: "CrossEastar", note: "Chery B14 на экспорт — CrossEastar" },
  { make: /^CHERY$/i, model: /^S18\b/i, twinMake: "Chery", twinModel: "IndiS", note: "Chery S18 на экспорт — IndiS" },
  { make: /^CHERY$/i, model: /^A113\b|^CELER\b/i, twinMake: "Chery", twinModel: "Very", note: "Chery A113/Celer — платформа J15, мотор 1.5" },
  // Региональные псевдонимы Chery (Бразилия/Украина/Китай) — те же машины.
  { make: /^CHERY$/i, model: /^RUIHU\b/i, twinMake: "Chery", twinModel: "Tiggo T11", note: "Ruihu (瑞虎) — китайское имя Tiggo T11" },
  { make: /^CHERY$/i, model: /^(?:FENGYUN\s*2|STORM\s?2|FULWIN\s*2)\b/i, twinMake: "Chery", twinModel: "Very", note: "Fengyun 2 / Storm 2 — Fulwin 2, на экспорт Very/Bonus" },
  { make: /^CHERY$/i, model: /^CIELO\b/i, twinMake: "Chery", twinModel: "Fora", note: "Chery Cielo (Бразилия) — A5/Fora" },
  { make: /^CHERY$/i, model: /^SKIN\b/i, twinMake: "Chery", twinModel: "M11", note: "Chery Skin (Бразилия) — A3/M11" },
  { make: /^CHERY$/i, model: /^J1\b|^S11\b/i, twinMake: "Chery", twinModel: "QQ", note: "Chery J1/S11 — QQ на экспорт" },
  { make: /^CHERY$/i, model: /^FACE\b/i, twinMake: "Chery", twinModel: "Kimo", note: "Chery Face (Бразилия) — A1/Kimo" },
  { make: /^CHERY$/i, model: /^QQ6\b/i, twinMake: "Chery", twinModel: "Jaggi", note: "QQ6 на экспорт — Jaggi (S21)" },
  { make: /^CHERY$/i, model: /^(?:X1|INDIS)\b/i, twinMake: "Chery", twinModel: "Beat", note: "X1 / IndiS на экспорт — Beat (S18)" },
  { make: /^CHERY$/i, model: /^EASTAR\s+CROSS\b|^CROSS(?:\(OVER\))?\b/i, twinMake: "Chery", twinModel: "CrossEastar", note: "Eastar Cross / Cross(over) — CrossEastar (B14)" },
  { make: /^CHERY$/i, model: /^ARRIZO\s*5\b/i, twinMake: "Chery", twinModel: "Arrizo 7", note: "Arrizo 5 — мотор 1.5 SQR477F семейства Arrizo 7" },
  { make: /^CHERY$/i, model: /^ARRIZO\s*(?:5|6|M7|GX)\b/i, twinMake: "Chery", twinModel: "Tiggo 4 Pro", note: "Arrizo 5/6/M7 — мотор 1.5T SQRE4T15C, как у Tiggo 4 Pro" },
  { make: /^CHERY$/i, model: /^FX\b/i, twinMake: "Chery", twinModel: "Tiggo 7 Pro", note: "Chery FX — мотор 1.6T SQRF4J16, как у Tiggo 7 Pro" },
  { make: /^CHERY$/i, model: /^(?:OVE|ALVE)\b/i, twinMake: "Chery", twinModel: "M11", note: "Chery Ove / Alve (Украина) — A3/M11 1.6" },
  { make: /^CHERY$/i, model: /^(?:FRESH|RIICH\b(?!\s*G)|EGO|V2\b)/i, twinMake: "Chery", twinModel: "Kimo", note: "Chery Fresh / Riich M1 / Ego / Riich V2 — платформа A1/Kimo, мотор 1.3 SQR473F" },
  { make: /^CHERY$/i, model: /^TENGO\b/i, twinMake: "Chery", twinModel: "M11", note: "Chery Tengo (Украина) — A3/M11" },
  { make: /^CHERY$/i, model: /^(?:T11|J11)\b/i, twinMake: "Chery", twinModel: "Tiggo T11", note: "T11 / J11 — заводской индекс Tiggo" },
  { make: /^CHERY$/i, model: /^KARRY\b/i, twinMake: "Chery", twinModel: "Amulet", note: "Chery Karry — кузов A11, как Amulet" },
  // Changan: совместные предприятия (Changan Ford / Changan Mazda / Changan
  // Suzuki / Changan PSA) в RAVENOL заведены под маркой Changan — машины те же.
  { make: /^CHANGAN$/i, model: /^(?:FOCUS|FIESTA|MONDEO|KUGA|ESCAPE|ECOSPORT|ESCORT|S-?MAX|TAURUS|EDGE|EXPLORER|EVEREST|TERRITORY|EQUATOR)\b/i, twinMake: "Ford", twinModel: "$0", note: "Changan Ford — тот же Ford китайской сборки" },
  { make: /^CHANGAN$/i, model: /^CX-?\d\b/i, twinMake: "Mazda", twinModel: "$0", note: "Changan Mazda — та же Mazda китайской сборки" },
  { make: /^CHANGAN$/i, model: /^(?:SWIFT|SX4|ALIVIO|VITARA|S-?CROSS)\b/i, twinMake: "Suzuki", twinModel: "$0", note: "Changan Suzuki — тот же Suzuki китайской сборки" },
  { make: /^CHANGAN$/i, model: /^DS\s?\d\b/i, twinMake: "Citroen", twinModel: "$0", note: "Changan PSA — тот же DS/Citroën китайской сборки" },
  // Changan: внутренние имена.
  { make: /^CHANGAN$/i, model: /^ALSVIN\s+V\d\b|^YUEXIANG\b/i, twinMake: "Changan", twinModel: "Alsvin", note: "Alsvin V3/V5/V7 / Yuexiang (悦翔) — семейство Alsvin", twinYear: 2019 },
  { make: /^CHANGAN$/i, model: /^TIANYU\b/i, twinMake: "Suzuki", twinModel: "SX4", note: "Changan Suzuki Tianyu SX-4 — тот же Suzuki SX4 китайской сборки" },
  { make: /^CHANGAN$/i, model: /^(?:HONOR|OUNUO)\b/i, twinMake: "Changan", twinModel: "Benni", note: "Honor / Ounuo — моторы JL474Q/JL475Q семейства Benni" },
  { make: /^CHANGAN$/i, model: /^EADO\b/i, twinMake: "Changan", twinModel: "Eado Plus", note: "Eado / Eado XT / DT / ET — семейство Eado (двигатели JL478QEE / JL473ZQ 1.4T / 1.6)" },
  { make: /^CHANGAN$/i, model: /^(?:REATON|RAETON)\b|^RUICHENG\b/i, twinMake: "Changan", twinModel: "Raeton CC", note: "Raeton / Ruicheng — семейство Raeton", twinYear: 2019 },
  { make: /^CHANGAN$/i, model: /^(?:HONOR|OUNUO)\b/i, twinMake: "Changan", twinModel: "CX20", note: "Honor / Ounuo — платформа Benni/CX20 (1.5 JL475Q)" },
  { make: /^CHANGAN$/i, model: /^CX20\b/i, twinMake: "Changan", twinModel: "Benni", note: "CX20 — хэтчбек на платформе Benni (1.3/1.4 JL474Q/JL475Q)" },
  { make: /^CHANGAN$/i, model: /^(?:HUNTER|KAICHENG|F70)\b/i, twinMake: "Changan", twinModel: "Hunter", note: "Kaicheng F70 / Hunter — один пикап" },
  { make: /^CHANGAN$/i, model: /^CS85\b/i, twinMake: "Changan", twinModel: "CS75 Plus", note: "CS85 1.5T — мотор JL476ZQCF, как у CS75 Plus" },
  { make: /^CHANGAN$/i, model: /^CS85\b/i, twinMake: "Changan", twinModel: "CS95", note: "CS85 2.0T — мотор JL486ZQ3, как у CS95" },
  { make: /^CHANGAN$/i, model: /^CS95\s+PLUS\b/i, twinMake: "Changan", twinModel: "CS95", note: "CS95 Plus — обновлённый CS95, кузов тот же" },
  { make: /^CHANGAN$/i, model: /^(?:BENNI\s+LOVE|BENNI\s+F1|CV6|BENBEN|BENNI\s+MINI|BENNI\s+E-?STAR)\b/i, twinMake: "Changan", twinModel: "Benni", note: "Семейство Benni (JL473Q/JL474Q 1.3–1.4)" },
  { make: /^HAVAL$/i, model: /^H8\b/i, twinMake: "Haval", twinModel: "H9", note: "Haval H8 и H9 — один мотор 2.0T GW4C20; салонный сверить по кузову" },
  // JDM-имена японцев → экспортные.
  { make: /^HONDA$/i, model: /^TORNEO\b/i, twinMake: "Honda", twinModel: "Accord", note: "Torneo — Accord CF/CL для внутреннего рынка Японии" },
  { make: /^HONDA$/i, model: /^(?:LAGREAT|ELYSION)\b/i, twinMake: "Honda", twinModel: "Odyssey", note: "Lagreat / Elysion — Odyssey (США/Япония)" },
  { make: /^HONDA$/i, model: /^(?:INSPIRE|SABER)\b/i, twinMake: "Honda", twinModel: "Accord", note: "Inspire / Saber — Accord/Acura TL" },
  { make: /^HONDA$/i, model: /^(?:AVANCIER|BREEZE|UR-?V)\b/i, twinMake: "Honda", twinModel: "CR-V", note: "Avancier / Breeze / UR-V (Китай) — платформа CR-V, моторы 1.5T/2.0T L15B/K20C" },
  { make: /^HONDA$/i, model: /^(?:CROSSTOUR|ACCORD\s+CROSSTOUR)\b/i, twinMake: "Honda", twinModel: "Accord", note: "Crosstour — Accord VIII (J35)" },
  { make: /^HONDA$/i, model: /^(?:VAMOS|ACTY|LIFE|ZEST|N-?BOX|N-?ONE|N-?WGN)\b/i, twinMake: "Honda", twinModel: "N-Box", note: "Кей-кары Honda — семейство P07A/S07A" },
  { make: /^NISSAN$/i, model: /^LAUREL\b/i, twinMake: "Nissan", twinModel: "Skyline", note: "Laurel C35 — платформа и моторы RB Skyline R34" },
  { make: /^NISSAN$/i, model: /^(?:LIVINA|GRAND\s+LIVINA|LIVINA\s+GENISS)\b/i, twinMake: "Nissan", twinModel: "Note", note: "Livina — платформа B (Note/Tiida), моторы HR16DE/HR15DE" },
  { make: /^NISSAN$/i, model: /^(?:NEW\s+MARCH|MARCH)\b/i, twinMake: "Nissan", twinModel: "Micra", note: "March — Micra для Японии/Азии" },
  { make: /^NISSAN$/i, model: /^(?:NOVO\s+SENTRA|SENTRA)\b/i, twinMake: "Nissan", twinModel: "Sylphy", note: "Sentra B17 — Sylphy/Pulsar, мотор MRA8DE" },
  { make: /^NISSAN$/i, model: /^(?:NP300\s+FRONTIER|FRONTIER|NP300)\b/i, twinMake: "Nissan", twinModel: "Navara", note: "NP300 Frontier — Navara D23" },
  { make: /^NISSAN$/i, model: /^ARMADA\b/i, twinMake: "Nissan", twinModel: "Patrol", note: "Armada — Patrol Y62 (VK56VD)" },
  { make: /^NISSAN$/i, model: /^(?:CEFIRO|TEANA)\b/i, twinMake: "Nissan", twinModel: "Maxima", note: "Cefiro / Teana — Maxima A33/A35" },
  { make: /^MITSUBISHI$/i, model: /^(?:RVR|ASX)\b/i, twinMake: "Mitsubishi", twinModel: "Outlander", note: "RVR/ASX — платформа GS, моторы 4B10/4B11/4J1x как у Outlander/Lancer" },
  { make: /^MITSUBISHI$/i, model: /^(?:MONTERO\s+SPORT|CHALLENGER)\b/i, twinMake: "Mitsubishi", twinModel: "Pajero Sport", note: "Montero Sport / Challenger — Pajero Sport" },
  { make: /^MITSUBISHI$/i, model: /^(?:MONTERO|SHOGUN)\b/i, twinMake: "Mitsubishi", twinModel: "Pajero", note: "Montero / Shogun — Pajero" },
  { make: /^MITSUBISHI$/i, model: /^(?:DELICA|SPACE\s+GEAR|L400)\b/i, twinMake: "Mitsubishi", twinModel: "Pajero", note: "Delica / Space Gear / L400 — моторы 4M40/6G72 семейства Pajero" },
  { make: /^MITSUBISHI$/i, model: /^(?:ENDEAVOR|RAIDER)\b/i, twinMake: "Mitsubishi", twinModel: "Galant", note: "Endeavor — платформа PS с 6G75 (Galant/Eclipse)" },
  { make: /^MAZDA$/i, model: /^(?:AXELA)\b/i, twinMake: "Mazda", twinModel: "3", note: "Axela — Mazda 3 для Японии" },
  { make: /^MAZDA$/i, model: /^(?:ATENZA)\b/i, twinMake: "Mazda", twinModel: "6", note: "Atenza — Mazda 6 для Японии" },
  { make: /^MAZDA$/i, model: /^(?:DEMIO)\b/i, twinMake: "Mazda", twinModel: "2", note: "Demio — Mazda 2 для Японии" },
  { make: /^MAZDA$/i, model: /^(?:BT-?50|B-?SERIE|B\b)/i, twinMake: "Ford", twinModel: "Ranger", note: "Mazda BT-50 / B-серия — платформа Ford Ranger" },
  { make: /^MAZDA$/i, model: /^MILLENIA\b/i, twinMake: "Mazda", twinModel: "Xedos 9", note: "Millenia — Xedos 9 (KL-ZE/KJ-ZEM)" },
  { make: /^TOYOTA$/i, model: /^(?:CARIBE|SPRINTER\s+CARIB)\b/i, twinMake: "Toyota", twinModel: "Corolla", note: "Sprinter Carib — универсал Corolla E11" },
  { make: /^TOYOTA$/i, model: /^CAMI\b/i, twinMake: "Daihatsu", twinModel: "Terios", note: "Toyota Cami — Daihatsu Terios J1" },
  { make: /^TOYOTA$/i, model: /^AVANZA\b/i, twinMake: "Daihatsu", twinModel: "Xenia", note: "Avanza — Daihatsu Xenia (Индонезия)" },
  // Suzuki: рыночные имена без «SX4».
  { make: /^SUZUKI$/i, model: /^S-?CROSS\b/i, twinMake: "Suzuki", twinModel: "SX4 S-Cross", note: "S-Cross — каталожное имя SX4 S-Cross (JY)" },
  { make: /^SUZUKI$/i, model: /^(?:MARUTI\s+)?(?:CIAZ|ALIVIO)\b/i, twinMake: "Suzuki", twinModel: "Ciaz", note: "Alivio (Китай) — Suzuki Ciaz" },
  { make: /^SUZUKI$/i, model: /^(?:ESCUDO|SIDEKICK)\b/i, twinMake: "Suzuki", twinModel: "Grand Vitara", note: "Escudo / Sidekick — рыночные имена Vitara/Grand Vitara" },
  { make: /^SUZUKI$/i, model: /^ALTO\s+VII\b|^ALTO\b(?=.*GF)/i, twinMake: "Nissan", twinModel: "Pixo", note: "Suzuki Alto GF (2009–2014) и Nissan Pixo — одна машина (1.0 K10B)", twinYear: 2011 },
  { make: /^SUZUKI$/i, model: /^(?:KARIMUN|WAGON\s?R\+?|SOLIO)\b/i, twinMake: "Suzuki", twinModel: "Wagon R+", note: "Karimun Wagon R / Solio — Wagon R+" },
  { make: /^SUZUKI$/i, model: /^(?:BALENO|CULTUS\s+CRESCENT|ESTEEM)\b/i, twinMake: "Suzuki", twinModel: "Baleno", note: "Cultus Crescent / Esteem — экспортные имена Baleno EG" },
  // Volkswagen: китайские и бразильские имена европейских моделей.
  { make: /^VOLKSWAGEN$/i, model: /^SAGITAR\b/i, twinMake: "Volkswagen", twinModel: "Jetta", note: "Sagitar (Китай) — Jetta" },
  { make: /^VOLKSWAGEN$/i, model: /^MAGOTAN\b/i, twinMake: "Volkswagen", twinModel: "Passat", note: "Magotan (Китай) — Passat B6/B7/B8" },
  { make: /^VOLKSWAGEN$/i, model: /^LAVIDA\b|^BORA\b|^LAMANDO\b/i, twinMake: "Volkswagen", twinModel: "Jetta", note: "Lavida / Bora / Lamando (Китай) — платформа Jetta/Golf" },
  { make: /^VOLKSWAGEN$/i, model: /^(?:RABBIT|GTI)\b/i, twinMake: "Volkswagen", twinModel: "Golf", note: "Rabbit / GTI (США) — Golf" },
  { make: /^VOLKSWAGEN$/i, model: /^VIRTUS\b/i, twinMake: "Volkswagen", twinModel: "Polo", note: "Virtus — седан Polo (MQB A0)" },
  { make: /^VOLKSWAGEN$/i, model: /^(?:KOMBI|MULTIVAN|CALIFORNIA)\b/i, twinMake: "Volkswagen", twinModel: "Transporter", note: "Kombi / Multivan / California — Transporter T5/T6" },
  { make: /^VOLKSWAGEN$/i, model: /^(?:SPACECROSS|SPACEFOX|CROSSFOX|SURAN|SPORTVAN)\b/i, twinMake: "Volkswagen", twinModel: "Fox", note: "Spacefox / Crossfox / Suran (Бразилия) — платформа Fox" },
  { make: /^VOLKSWAGEN$/i, model: /^C-?TREK\b/i, twinMake: "Volkswagen", twinModel: "Golf", note: "C-Trek (Китай) — универсал на платформе Golf/Bora" },
  { make: /^VOLKSWAGEN$/i, model: /^TAYRON\b/i, twinMake: "Volkswagen", twinModel: "Tiguan", note: "Tayron — Tiguan Allspace китайской сборки" },
  { make: /^VOLKSWAGEN$/i, model: /^TERAMONT\b/i, twinMake: "Volkswagen", twinModel: "Atlas", note: "Teramont — Atlas" },
  // Chevrolet Бразилия/Латинская Америка — это Opel под другим значком.
  { make: /^CHEVROLET$/i, model: /^ASTRA\b/i, twinMake: "Opel", twinModel: "Astra", note: "Chevrolet Astra (Бразилия) — Opel Astra G/H" },
  { make: /^CHEVROLET$/i, model: /^(?:CORSA|CELTA|CLASSIC|PRISMA|AGILE|MONTANA|CHEVY)\b/i, twinMake: "Opel", twinModel: "Corsa", note: "Chevrolet Corsa / Celta / Classic / Agile (Бразилия, Мексика) — платформа Opel Corsa B/C" },
  { make: /^CHEVROLET$/i, model: /^VECTRA\b/i, twinMake: "Opel", twinModel: "Vectra", note: "Chevrolet Vectra (Бразилия) — Opel Vectra B/C" },
  { make: /^CHEVROLET$/i, model: /^(?:ZAFIRA|MERIVA|OMEGA|KADETT|MONZA|TIGRA)\b/i, twinMake: "Opel", twinModel: "$0", note: "Chevrolet (Бразилия) — та же модель Opel" },
  { make: /^CHEVROLET$/i, model: /^CAPTIVA\s+SPORT\b/i, twinMake: "Opel", twinModel: "Antara", note: "Captiva Sport (Америка) — Opel Antara" },
  { make: /^CHEVROLET$/i, model: /^CHAIRMAN\b/i, twinMake: "SsangYong", twinModel: "Chairman", note: "Chevrolet Chairman — SsangYong Chairman" },
  { make: /^CHEVROLET$/i, model: /^EPICA\b/i, twinMake: "Daewoo", twinModel: "Tosca", note: "Epica — Daewoo Tosca" },
  { make: /^CHEVROLET$/i, model: /^CAMARO\b/i, twinMake: "Chevrolet", twinModel: "Malibu", note: "Camaro 2.0T LTG — мотор Malibu 2.0T; 3.6 LFX — семейство Malibu 3.0 LFW (масляный общий)" },
  { make: /^CHEVROLET$/i, model: /^(?:EQUINOX|TRAVERSE|BLAZER)\b/i, twinMake: "Chevrolet", twinModel: "Captiva", note: "Equinox / Traverse / Blazer — моторы семейства Ecotec/LFX, как у Captiva" },
  // Chevrolet (GM Korea/Европа): одни моторы в разных кузовах.
  { make: /^CHEVROLET$/i, model: /^MALIBU\b/i, twinMake: "Chevrolet", twinModel: "Captiva", note: "Malibu 2.4 LE9 / 3.0 LFW — те же моторы, что у Captiva (масляный и воздушный общие)" },
  { make: /^CHEVROLET$/i, model: /^MALIBU\b/i, twinMake: "Chevrolet", twinModel: "Cruze", note: "Malibu 1.5T LFV / 2.0T LTG — моторы семейства Cruze/Equinox" },
  { make: /^CHEVROLET$/i, model: /^ORLANDO\b/i, twinMake: "Chevrolet", twinModel: "Cruze", note: "Orlando — платформа и моторы Cruze (1.8 F18D4, 2.0 VCDi)" },
  { make: /^CHEVROLET$/i, model: /^(?:EQUINOX|TRAX|TRACKER)\b/i, twinMake: "Chevrolet", twinModel: "Cruze", note: "Equinox/Trax — моторы семейства Ecotec, как у Cruze" },
  { make: /^CHEVROLET$/i, model: /^(?:COBALT|NEXIA|R4)\b/i, twinMake: "Chevrolet", twinModel: "Aveo", note: "Cobalt / Ravon R4 / Nexia — мотор 1.5 B15D2 семейства Aveo" },
  { make: /^RAVON$/i, model: /^(?:R4|NEXIA|R3)\b/i, twinMake: "Chevrolet", twinModel: "Cobalt", note: "Ravon R4/Nexia R3 — те же Chevrolet Cobalt/Aveo узбекской сборки" },
  { make: /^RAVON$/i, model: /^(?:R2|MATIZ)\b/i, twinMake: "Chevrolet", twinModel: "Spark", note: "Ravon R2 — Chevrolet Spark узбекской сборки" },
  { make: /^RAVON$/i, model: /^GENTRA\b/i, twinMake: "Chevrolet", twinModel: "Lacetti", note: "Ravon Gentra — Chevrolet Lacetti узбекской сборки" },
  // JAC: старые J/M-серии и внутренние имена → современные экспортные, LYNX
  // знает J7 / JS6 / S3 / S7 / T6 / T8 Pro.
  { make: /^JAC$/i, model: /^(?:S5|REFINE\s+S5|T6\b(?!\s*PICK)|EAGLE\s+S5|SEI\s?5)/i, twinMake: "JAC", twinModel: "S7", note: "JAC S5 и S7 — один мотор 1.5T HFC4GC1.6D / 2.0T HFC4GA3-4D" },
  { make: /^JAC$/i, model: /^(?:S5|REFINE\s+S5|J5|J6|M5|M3|REFINE\s+M5|REFINE\b|RUIYING|REIN|SRV)/i, twinMake: "JAC", twinModel: "J7", note: "JAC J7 — мотор 1.5T семейства HFC4GC, как у S5/S7" },
  { make: /^JAC$/i, model: /^(?:S2|J2|J3|J4|HEYUE|TONG\s?YUE|TOJOY|BINGYUE|BINJOY|A13|A30|SEI\s?[23]\b|IEV7S)/i, twinMake: "JAC", twinModel: "S3", note: "JAC S3 — мотор 1.5/1.6 HFC4GB2.3C/2.4C, как у J-серии и S2", twinYear: 2016 },
  { make: /^JAC$/i, model: /^(?:T8\b|SHUAILING\s+T[68]|T6\s+PICK|FRISON|HUNTER)/i, twinMake: "JAC", twinModel: "T6", note: "JAC T6 / T8 (Shuailing) — пикапы с общими моторами 2.0T HFC4GA3-4C и 1.9 TCI", twinYear: 2018 },
  { make: /^JAC$/i, model: /^(?:RUIYING|REIN|SRV)\b/i, twinMake: "Hyundai", twinModel: "Santa Fe", note: "JAC Rein — лицензионный Hyundai Santa Fe I с моторами Mitsubishi 4G63/4G64", twinYear: 2004 },
  { make: /^JAC$/i, model: /^(?:M1\b|REFINE\b(?!\s*(?:S|M|A)\d)|RUIFENG)/i, twinMake: "Hyundai", twinModel: "H-1", note: "JAC Refine (M1) — лицензионный Hyundai H-1/Starex с мотором 2.4 4G64", twinYear: 2005 },
  { make: /^JAC$/i, model: /^(?:J5|J6|M5|REFINE\s+M5)\b/i, twinMake: "JAC", twinModel: "S7", note: "JAC S7 — семейство моторов HFC4GA3 2.0/2.0T, как у J5/J6/M5", twinYear: 2021 },
  { make: /^JAC$/i, model: /^T8\b/i, twinMake: "JAC", twinModel: "T8 Pro", note: "JAC T8 Pro — обновлённый T8" },
  // Omoda / Lixiang.
  { make: /^OMODA$/i, model: /^S5\b/i, twinMake: "Chery", twinModel: "Tiggo 4 Pro", note: "Omoda S5 — платформа Chery Arrizo 5 Plus, мотор 1.5T SQRE4T15C / 1.5 SQRE4G15C, как у Tiggo 4 Pro" },
  { make: /^OMODA$/i, model: /^S5\b/i, twinMake: "Chery", twinModel: "Arrizo 8", note: "Omoda S5 — семейство Arrizo" },
  { make: /^OMODA$/i, model: /^9\b/i, twinMake: "Exeed", twinModel: "RX", note: "Omoda 9 — платформа Exeed RX, 1.5T PHEV" },
  { make: /^OMODA$/i, model: /^9\b/i, twinMake: "Chery", twinModel: "Tiggo 8 Pro Max", note: "Omoda 9 — моторы семейства Tiggo 8 Pro Max" },
  { make: /^LIXIANG$/i, model: /^L8\b/i, twinMake: "Lixiang", twinModel: "L9", note: "Li L8 и L9 — один генератор 1.5T" },
  { make: /^LIXIANG$/i, model: /^L6\b/i, twinMake: "Lixiang", twinModel: "L7", note: "Li L6 и L7 — один генератор 1.5T" },
  { make: /^LIXIANG$/i, model: /^ONE\b/i, twinMake: "Lixiang", twinModel: "L9", note: "Li One — генератор 1.2T Dongan, кузовные фильтры как у L-серии" },
  // BYD: старые ДВС-модели на моторах 473QB/476ZQA/487ZQA.
  { make: /^BYD$/i, model: /^(?:G3R?|L3|F5|SU\s?RUI|SURUI|F3R?\b)/i, twinMake: "BYD", twinModel: "F3", note: "BYD F3 — тот же мотор 473QB / 476ZQA 1.5" },
  { make: /^BYD$/i, model: /^(?:S7|M6|SONG\b(?!\s*(?:PRO|MAX|PLUS|L\b)))/i, twinMake: "BYD", twinModel: "S6", note: "BYD S6 — моторы 2.0 483QB / 2.4 488QA / 1.5T 476ZQA, как у S7, M6, Song" },
  // Geely: старые внутренние имена → экспортные.
  { make: /^GEELY$/i, model: /^(?:FREE\s+CRUISER|ZIYOUJIAN)\b/i, twinMake: "Geely", twinModel: "CK", note: "Ziyoujian / Free Cruiser — экспортное имя CK" },
  { make: /^GEELY$/i, model: /^(?:KING\s?KONG|JINGANG|JY\b|JINGYING)/i, twinMake: "Geely", twinModel: "MK", note: "King Kong / Jingying — экспортное имя MK" },
  { make: /^GEELY$/i, model: /^(?:HQ\b|HAOQING|MR\b|MEIRI|ULIOU|BL\b|BEAUTY\s+LEOPARD|ZHONGGUOLONG|CHINA\s+DRAGON)/i, twinMake: "Geely", twinModel: "CK", note: "Haoqing / Meiri / Beauty Leopard — двигатель MR479Q (Toyota 8A), как у CK" },
  { make: /^GEELY$/i, model: /^(?:FC\b|YUANJIN|VISION\b|YJ\b|GC6\b|GC7\b|SC\b|SL\b)/i, twinMake: "Geely", twinModel: "SC7", note: "Vision / Yuanjing / GC6 / GC7 / SL — платформа FC, экспортное имя SC7" },
  { make: /^GEELY$/i, model: /^(?:GX7|SX7|EX7)\b/i, twinMake: "Geely", twinModel: "Emgrand X7", note: "GX7 / SX7 — экспортное имя Emgrand X7" },
  { make: /^GEELY$/i, model: /^GC9\b/i, twinMake: "Geely", twinModel: "Emgrand GT", note: "GC9 / Borui — экспортное имя Emgrand GT" },
  { make: /^GEELY$/i, model: /^(?:PANDA|GC2|LC\b)/i, twinMake: "Geely", twinModel: "GX2", note: "Panda / GC2 / LC — платформа GX2" },
  { make: /^GEELY$/i, model: /^GL\b/i, twinMake: "Geely", twinModel: "GS", note: "Emgrand GL — одна платформа с Emgrand GS (1.8 / 1.4T)" },
  { make: /^GEELY$/i, model: /^EC8\b/i, twinMake: "Geely", twinModel: "Emgrand EC8", note: "EC8 — Emgrand EC8" },
  // Chery Jaguar Land Rover — совместное предприятие: в каталоге RAVENOL
  // Evoque и Discovery Sport заведены под маркой Chery, машины те же.
  { make: /^CHERY$/i, model: /^RANGE\s+ROVER\s+EVOQUE\b/i, twinMake: "Land Rover", twinModel: "Range Rover Evoque", note: "Chery Jaguar Land Rover — Range Rover Evoque китайской сборки" },
  { make: /^CHERY$/i, model: /^DISCOVERY\s+SPORT\b/i, twinMake: "Land Rover", twinModel: "Discovery Sport", note: "Chery Jaguar Land Rover — Discovery Sport китайской сборки" },
  { make: /^CHERY$/i, model: /^TIGGO\s+8\s+PRO\b/i, twinMake: "Chery", twinModel: "Tiggo 8", note: "Tiggo 8 Pro — рестайлинг Tiggo 8, моторы общие" },
  { make: /^CHERY$/i, model: /^TIGGO\s+7\s+PRO\b/i, twinMake: "Chery", twinModel: "Tiggo 7", note: "Tiggo 7 Pro — рестайлинг Tiggo 7, моторы общие" },
  { make: /^CHERY$/i, model: /^TIGGO\s+4\s+PRO\b/i, twinMake: "Chery", twinModel: "Tiggo 4", note: "Tiggo 4 Pro — рестайлинг Tiggo 4, моторы общие" },
  { make: /^CHANGAN$/i, model: /^CS35\s+PLUS\b/i, twinMake: "Changan", twinModel: "CS35", note: "CS35 Plus — рестайлинг CS35" },
  { make: /^CHANGAN$/i, model: /^3\s+AXELA\b/i, twinMake: "Mazda", twinModel: "3", note: "Changan 3 Axela — Mazda 3 сборки Changan-Mazda, машина та же" },
  { make: /^CHANGAN$/i, model: /^ALTO\b/i, twinMake: "Suzuki", twinModel: "Alto", note: "Changan Alto — лицензионный Suzuki Alto" },
  { make: /^CHANGAN$/i, model: /^BENBEN\b|^BENNI\s+LOVE\b|^BENNI\s+MINI\b/i, twinMake: "Changan", twinModel: "Benni", note: "BenBen / Benni Love / Benni Mini — семейство Benni" },
  { make: /^CHANGAN$/i, model: /^CS75\s+PLUS\b/i, twinMake: "Changan", twinModel: "CS75", note: "CS75 Plus — рестайлинг CS75, моторы 1.5T/2.0T общие" },
  { make: /^JAC$/i, model: /^JS4\b/i, twinMake: "JAC", twinModel: "S4", note: "JAC JS4 на экспорт — S4" },
  { make: /^JAC$/i, model: /^JS6\b/i, twinMake: "JAC", twinModel: "S7", note: "JAC JS6/S7 — одна платформа" },
  { make: /^OMODA$/i, model: /^C5\b/i, twinMake: "Chery", twinModel: "Tiggo 7", note: "Omoda C5 — платформа Chery T1X, мотор 1.5T/1.6T Tiggo 7" },
  { make: /^JETOUR$/i, model: /^DASHING\b/i, twinMake: "Chery", twinModel: "Tiggo 7", note: "Jetour Dashing — платформа Chery T1E, мотор 1.5T/1.6T" },
];

/**
 * Модификация, опознанная каталогом фильтров.
 *
 * Фильтровые каталоги (SCT и MANN — оба на данных TecDoc) находят машину там,
 * где справочники масла бессильны: у корейского и китайского внутреннего рынка
 * модели просто нет в европейских базах. Зато каталог знает код мотора, а масло
 * определяется мотором, а не кузовом. Раньше этот код оставался внутри подбора
 * фильтров и уходил разве что в текст заметки — из-за чего подбор масла для
 * таких машин заканчивался ничем, хотя нужный ключ был на руках.
 */
export type FilterCatalogIdentity = {
  engineCode?: string;
  engineVolumeCc?: number;
  powerKw?: number;
  fuelType?: "gasoline" | "diesel";
  /** Каталог уверен в модификации (совпал мотор или год с объёмом). */
  exact: boolean;
  source: string;
};

export type FilterFallbacksResult = {
  filters: ServiceFilterRecommendations;
  sources: FilterSourceStatus[];
  serviceNotes: Record<ServiceFilterCategory, string[]>;
  /** Код мотора и объём от каталога фильтров — ключ к справочнику масла. */
  identity?: FilterCatalogIdentity | null;
};

/** Код мотора: латиница с цифрами, 3-14 знаков. Отсекает объём, мощность и мусор. */
function catalogEngineCode(value: string | null | undefined): string | undefined {
  const code = String(value ?? "").trim().toUpperCase().replace(/\s+/g, "");
  if (code.length < 3 || code.length > 14) return undefined;
  // Сегментный лимит отсекал живые заводские коды: «306DT(TDV6)», «B-4204-T23»,
  // «G4KH-2.0». Ограничения по длине выше достаточно, а мусор отсеет справочник.
  if (!/^[A-Z0-9][A-Z0-9.\-()]{1,12}[A-Z0-9)]$/.test(code)) return undefined;
  if (/^\d+$/.test(code)) return undefined;
  return code;
}

export async function lookupFilterFallbacks(query: FilterLookupQuery, overrides: Partial<FilterLookupDependencies> = {}, depth = 0): Promise<FilterFallbacksResult> {
  const resolvedQuery = enrichFilterLookupQuery(query);
  const dependencies = { ...defaultFilterLookupDependencies, ...overrides };
  // Start every adapter in an isolated microtask. This preserves the complete
  // fan-out even if a test double or a future adapter throws synchronously.
  const [sctResult, asakashiResult, azumiResult, jdaResult, sakuraResult, mannResult, wixResult, rockautoResult, lynxResult, wixUsaResult] = await Promise.allSettled([
    withFilterAdapterDeadline(() => dependencies.sct(resolvedQuery)),
    withFilterAdapterDeadline(() => dependencies.asakashi(resolvedQuery)),
    withFilterAdapterDeadline(() => dependencies.azumi(resolvedQuery)),
    withFilterAdapterDeadline(() => dependencies.jda(resolvedQuery)),
    withFilterAdapterDeadline(() => dependencies.sakura(resolvedQuery)),
    withFilterAdapterDeadline(() => dependencies.mann(resolvedQuery)),
    withFilterAdapterDeadline(() => dependencies.wix(resolvedQuery)),
    // RockAuto ищет по марке, модели и году, а не по VIN, поэтому номер кузова
    // сам по себе не повод его пропускать: японская праворульная CR-V RD1 или
    // Camry ACV30 в каталоге США есть под тем же именем. Пропускается только
    // модель японского рынка (Pajero Junior, Toppo, eK…): её там нет, а
    // RockAuto ходит серийно с паузами и был хвостом веера — шесть секунд у
    // Pajero Junior ради «модели нет в каталоге». Для номера кузова остальных
    // моделей срок короче, чем у соседей по вееру, — хвостом он не станет.
    isJapanOnlyModel(resolvedQuery.make, resolvedQuery.model)
      ? Promise.resolve({ filters: EMPTY_FILTERS(), source: { id: "rockauto" as const, label: "RockAuto USA Catalog" as const, url: "https://www.rockauto.com/en/catalog/", ok: false, note: `«${resolvedQuery.model}» — модель японского рынка: в каталоге США её нет, источник пропущен` } })
      : withFilterAdapterDeadline(() => dependencies.rockauto(resolvedQuery), isFrameNumber(resolvedQuery.vin) ? ROCKAUTO_FRAME_TIMEOUT_MS : ROCKAUTO_ADAPTER_TIMEOUT_MS),
    withFilterAdapterDeadline(() => dependencies.lynx(resolvedQuery)),
    withFilterAdapterDeadline(() => dependencies.wixUsa(resolvedQuery)),
  ]);
  const sct = sctResult.status === "fulfilled"
    ? sctResult.value
    : { filters: EMPTY_FILTERS(), source: { id: "sct" as const, label: "SCT Germany Catalogue", url: "https://sct-catalogue.de", ok: false, note: "Источник временно недоступен" }, identity: null };
  const asakashi = asakashiResult.status === "fulfilled" ? asakashiResult.value : EMPTY_FILTERS();
  const azumi = azumiResult.status === "fulfilled" ? azumiResult.value : EMPTY_FILTERS();
  const jda = jdaResult.status === "fulfilled" ? jdaResult.value : EMPTY_FILTERS();
  const sakura = sakuraResult.status === "fulfilled" ? sakuraResult.value : EMPTY_FILTERS();
  const mann = mannResult.status === "fulfilled"
    ? mannResult.value
    : { filters: EMPTY_FILTERS(), notices: [], serviceNotes: { oil: [], air: [], fuel: [], cabin: [], transmission: [] }, selection: null };
  // Код мотора берём у того каталога, который уверен в модификации. MANN и SCT
  // работают на данных TecDoc, но у MANN есть явная отметка "exact", а у SCT
  // признак точности считается по совпадению мотора и года с объёмом.
  const mannIdentity = mann.selection?.type
    ? {
      engineCode: catalogEngineCode(mann.selection.type.engineCode),
      engineVolumeCc: Number(mann.selection.type.ccm) || undefined,
      powerKw: Number(mann.selection.type.kw) || undefined,
      exact: mann.selection.confidence === "exact",
      source: "MANN-FILTER",
    }
    : null;
  const sctIdentity = sct.identity?.engineCode
    ? {
      engineCode: catalogEngineCode(sct.identity.engineCode),
      engineVolumeCc: sct.identity.engineVolumeCc,
      powerKw: sct.identity.powerKw,
      fuelType: sct.identity.fuelType,
      exact: Boolean(sct.identity.exact),
      source: "SCT Germany Catalogue",
    }
    : null;
  // SCT и MANN опрашиваются одновременно, поэтому код мотора, который нашёл
  // MANN, до SCT в первом заходе не доезжает. У модели с несколькими
  // поколениями (Renault Duster HS и HM) SCT из-за этого отвечает «модификация
  // неоднозначна» и отдаёт артикулы вперемешку. Второй заход с известным кодом
  // выбирает поколение однозначно.
  // Второй заход годится не только по «exact» от MANN: код, у которого сошлись
  // объём и мощность с запросом, тоже надёжен — а именно так каталог отвечает
  // по машинам, где модификаций много и абсолютной уверенности нет.
  const mannCodeTrusted = Boolean(mannIdentity?.engineCode) && (mannIdentity!.exact
    || (Number(resolvedQuery.engineDisplacementCc) > 0 && Number(mannIdentity!.engineVolumeCc) > 0
      && Math.abs(Number(mannIdentity!.engineVolumeCc) - Number(resolvedQuery.engineDisplacementCc)) / Number(resolvedQuery.engineDisplacementCc) <= 0.05
      && Number(resolvedQuery.enginePowerKw) > 0 && Number(mannIdentity!.powerKw) > 0
      && Math.abs(Number(mannIdentity!.powerKw) - Number(resolvedQuery.enginePowerKw)) <= 6));
  const sctNeedsEngineCode = !sct.identity?.exact && mannCodeTrusted && !(resolvedQuery.engineCodes ?? []).length;
  const sctRetry = sctNeedsEngineCode
    ? await withFilterAdapterDeadline(() => dependencies.sct({
      ...resolvedQuery,
      engineCodes: [mannIdentity!.engineCode as string],
    })).catch(() => null)
    : null;
  const sctResolved = sctRetry && sctRetry.identity?.exact ? sctRetry : sct;
  const identityCandidates: FilterCatalogIdentity[] = [mannIdentity, sctIdentity]
    .filter((candidate) => Boolean(candidate && candidate.engineCode))
    .map((candidate) => candidate as FilterCatalogIdentity);
  const catalogIdentity = identityCandidates.find((candidate) => candidate.exact) ?? identityCandidates[0] ?? null;
  const wix = wixResult.status === "fulfilled"
    ? wixResult.value
    : { filters: EMPTY_FILTERS(), application: null, source: { id: "wix-europe", label: "WIX Europe Official Catalogue", url: "https://wixeurope.com/en/catalogue-frame-nobtn", ok: false, note: "Источник временно недоступен" } };
  const rockauto = rockautoResult.status === "fulfilled"
    ? rockautoResult.value
    : { filters: EMPTY_FILTERS(), source: { id: "rockauto" as const, label: "RockAuto USA Catalog", url: "https://www.rockauto.com/en/catalog/", ok: false, note: "Источник временно недоступен" } };
  const lynx = lynxResult.status === "fulfilled"
    ? lynxResult.value
    : { filters: EMPTY_FILTERS(), source: { id: "lynx" as const, label: "LYNXauto Web Catalogue", url: "https://ecatalogue.lynxauto.jp", ok: false, note: "Источник временно недоступен" } };
  const wixUsa = wixUsaResult.status === "fulfilled"
    ? wixUsaResult.value
    : { filters: EMPTY_FILTERS(), source: { id: "wix-usa" as const, label: "WIX USA Catalogue", url: "https://m.wixfilters.com/Search/ByVehicles", ok: false, note: "Источник временно недоступен" } };
  // Ручная база кросс-номеров закрывает машины вне всех автоматических
  // каталогов (свежие китайцы) — добивающим источником.
  const curated = lookupCuratedFilters(resolvedQuery);
  // Заранее собранная таблица фильтров коробки. Она отвечает мгновенно и
  // работает, когда живые каталоги молчат: у веера есть срок, источники падают
  // и упираются в капчу, а машина на подъёмнике ждать не может. Идёт последней
  // — только туда, где никто другой не ответил.
  // Проверенный справочник по семействам коробок: закрывает то, чего живые
  // каталоги не знают — американские и корейские автоматы, вариаторы Jatco,
  // поддоны ZF, китайские роботы. Его номера подтверждены по агрегату, а не
  // подобраны по имени модели, поэтому там, где он ответил, прогонная таблица
  // не подмешивается: у китайского Seltos 1.5 MPi таблица по имени модели и
  // объёму ±10 % давала SG 1728 (6AT глобального 1.6), а в машине вариатор
  // IVT — фильтр SG 1738; механик получил «точно подходит» и деталь не встала.
  const verifiedTransmission = verifiedTransmissionFiltersFor(resolvedQuery);
  const verified = verifiedTransmission.length
    ? { ...EMPTY_FILTERS(), transmission: verifiedTransmission }
    : EMPTY_FILTERS();
  const storedTransmission = verifiedTransmission.length ? [] : transmissionFiltersFor(resolvedQuery);
  const stored = storedTransmission.length
    ? { ...EMPTY_FILTERS(), transmission: storedTransmission }
    : EMPTY_FILTERS();
  // SCT первым: его артикулы возглавляют список, дальше Asakashi и остальные;
  // RockAuto добивает бреши американо-японских рынков, LYNXauto — JDM и
  // китайцев, ручная база — последним.
  const filters = mergeMissingFilters(
    mergeMissingFilters(
      mergeMissingFilters(
        mergeMissingFilters(
          mergeMissingFilters(mergeMissingFilters(mergeMissingFilters(mergeMissingFilters(mergeMissingFilters(sctResolved.filters, asakashi), azumi), jda), sakura), mann.filters),
          wix.filters,
        ),
        mergeMissingFilters(rockauto.filters, wixUsa.filters),
      ),
      lynx.filters,
    ),
    mergeMissingFilters(mergeMissingFilters(curated, verified), stored),
  );
  const asakashiItems = Object.values(asakashi).flat();
  const azumiItems = Object.values(azumi).flat();
  const jdaItems = Object.values(jda).flat();
  const sakuraItems = Object.values(sakura).flat();
  const mannItems = Object.values(mann.filters).flat();
  const asakashiFound = asakashiItems.length > 0;
  const azumiFound = azumiItems.length > 0;
  const jdaFound = jdaItems.length > 0;
  const sakuraFound = sakuraItems.length > 0;
  const mannFound = mannItems.length > 0;
  const sakuraAllExact = sakuraFound && sakuraItems.every((item) => item.confidence === "exact");
  const sources: FilterSourceStatus[] = [
    {
      ...sctResolved.source,
      mode: "automatic",
      note: sctResult.status === "rejected"
        ? "Источник временно недоступен"
        : sctRetry && sctResolved === sctRetry
          ? `${sctResolved.source.note} (модификация уточнена по коду мотора ${mannIdentity?.engineCode})`
          : sctResolved.source.note,
    },
    { id: "asakashi-vehicle", label: "JS Asakashi · по автомобилю", url: `${ASAKASHI}/catalogue`, mode: "automatic", ok: asakashiFound, note: asakashiResult.status === "rejected" ? "Источник временно недоступен" : asakashiFound ? "Получены все доступные категории фильтров по модели, году и двигателю" : "Применимость для этой модификации не найдена" },
    { id: "azumi", label: "AZUMI Filter", url: `${AZUMI}/catalogue`, mode: "automatic", ok: azumiFound, note: azumiResult.status === "rejected" ? "Источник временно недоступен" : azumiFound ? "Найдены альтернативные артикулы по автомобилю" : "Применимость для этой модификации не найдена" },
    { id: "jda", label: "JDA Filter Catalogue", url: `${JDA}/catalog.php`, mode: "automatic", ok: jdaFound, note: jdaResult.status === "rejected" ? "Источник временно недоступен" : jdaFound ? "Найдены артикулы по модели, году, двигателю и кузову" : "Подтверждённая применимость не найдена" },
    { id: "sakura", label: "Sakura Filter", url: `${SAKURA}/index.php/products`, mode: "automatic", ok: sakuraFound, note: sakuraResult.status === "rejected" ? "Источник временно недоступен" : sakuraAllExact ? "Найдена точная применимость по модели, году и двигателю" : sakuraFound ? "Найдена применимость поколения; требуется сверка артикула" : "Точная применимость не найдена" },
    {
      id: "mann",
      label: "MANN-FILTER Online Catalog",
      url: "https://www.mann-filter.com/en/catalog.html",
      mode: "automatic",
      ok: mannFound,
      note: mannResult.status === "rejected"
        ? "Источник временно недоступен"
        : mannFound
          ? `${mann.selection?.confidence === "exact" ? "Найдены официальные артикулы для точной модификации" : "Найдена однозначная применимость модели/поколения; требуется сверка"}${mann.notices.length ? `. ${mann.notices.join(". ")}` : ""}`
          : mann.notices.length
            ? mann.notices.join(". ")
            : "Однозначная модификация не определена",
    },
    {
      ...wix.source,
      mode: "automatic",
      note: wixResult.status === "rejected" ? "Источник временно недоступен" : wix.source.note,
    },
    {
      ...rockauto.source,
      mode: "automatic",
      note: rockautoResult.status === "rejected" ? "Источник временно недоступен" : rockauto.source.note,
    },
    {
      ...wixUsa.source,
      mode: "automatic",
      note: wixUsaResult.status === "rejected" ? "Источник временно недоступен" : wixUsa.source.note,
    },
    {
      ...lynx.source,
      mode: "automatic",
      note: lynxResult.status === "rejected" ? "Источник временно недоступен" : lynx.source.note,
    },
    { id: "hengst", label: "Hengst", url: "https://catalog.hengst.com/en/online-catalog/", mode: "manual", ok: true, note: "Резервная ручная сверка; автоматический публичный API не предоставлен" },
    { id: "mahle", label: "MAHLE", url: "https://www.mahle-aftermarket.com/eu/en/catalog/", mode: "manual", ok: true, note: "Резервная ручная сверка; автоматический публичный API не предоставлен" },
    { id: "vic", label: "VIC", url: "https://www2.eiken-kk.co.jp/filtersearch/en/?t=q", mode: "manual", ok: true, note: "Резерв для японских и азиатских автомобилей" },
    { id: "purflux", label: "Purflux", url: "https://www.purflux.com/en/catalogue/online-catalogue.html", mode: "manual", ok: true, note: "Резервная ручная сверка европейского каталога" },
    { id: "tecdoc", label: "TecDoc", url: "https://www.tecalliance.net/solutions/tecdoc", mode: "commercial", ok: false, note: "Широкий коммерческий резерв; для автоматизации нужна лицензия/API" },
  ];

  // Не хватает масляного, воздушного или салонного — пробуем платформенного
  // близнеца / экспортное имя (Ford Probe → Mazda 626, Haval Big Dog → Dargo):
  // фильтры у них физически общие; позиции от близнеца помечаются «кандидат»
  // и только ДОБИВАЮТ пустые категории, найденное по самой модели остаётся.
  const coreMissing = (current: ServiceFilterRecommendations) => !current.oil.length || !current.air.length || !current.cabin.length;
  if (depth === 0 && coreMissing(filters)) {
    const makeName = resolvedQuery.make ?? "";
    const modelName = resolvedQuery.model ?? "";
    // Близнецов может быть несколько (Big Dog 1.5T: мотор Jolion, 2.0T: мотор
    // Dargo) — перебираются по порядку, пока не закроются все три категории.
    const twins = FILTER_TWIN_VEHICLES.filter((entry) => entry.make.test(makeName.trim()) && entry.model.test(modelName.trim()));
    let merged = filters;
    const usedTwins: typeof twins = [];
    for (const twin of twins) {
      if (!coreMissing(merged)) break;
      const twinResult = await lookupFilterFallbacks(
        // «$0» — та же модель под другой маркой (Changan Focus → Ford Focus).
        { ...query, make: twin.twinMake, model: twin.twinModel === "$0" ? modelName : twin.twinModel, year: twin.twinYear ? String(twin.twinYear) : query.year },
        overrides,
        depth + 1,
      ).catch(() => null);
      if (!twinResult || !Object.values(twinResult.filters).some((items) => items.length > 0)) continue;
      const twinFilters = Object.fromEntries(Object.entries(twinResult.filters).map(([category, items]) => [
        category,
        items.map((item) => ({ ...item, confidence: "catalog" as const, source: `${item.source} · ${twin.note}` })),
      ])) as ServiceFilterRecommendations;
      merged = mergeMissingFilters(merged, twinFilters);
      usedTwins.push(twin);
    }
    if (usedTwins.length) {
      return {
        filters: merged,
        sources: [
          ...sources,
          ...usedTwins.map((twin) => ({ id: "twin", label: `Платформа-близнец: ${twin.twinMake} ${twin.twinModel}`, url: "", mode: "automatic" as const, ok: true, note: twin.note })),
        ],
        serviceNotes: mann.serviceNotes,
        // Код мотора — от своей машины, а не от близнеца: подбор фильтров у
        // близнеца общий, а масло у него может быть своё.
        identity: catalogIdentity,
      };
    }
  }
  // Топливо часто написано в самом названии машины: «GLE 400 d» — дизель,
  // «730i» — бензин. Без этого в бензиновую машину попадали дизельные
  // артикулы соседней модификации.
  const askedName = [resolvedQuery.model, resolvedQuery.trim].filter(Boolean).join(" ");
  // У немцев дизель всегда помечен буквой «d» в индексе: 320d, GLE 400 d,
  // xDrive30d. Числовой индекс без неё — бензин: «GLE 400», «730i», «C 200».
  // Без этого правила бензиновый GLE 400 получал масляный фильтр от GLE 400 d.
  const germanMake = /^(?:MERCEDES|BMW|AUDI|VOLKSWAGEN|PORSCHE|OPEL)/i.test(resolvedQuery.make ?? "");
  const knownFuel = resolvedQuery.fuelType
    ?? (GERMAN_DIESEL_INDEX.test(askedName) || DIESEL_MARK.test(askedName) ? "diesel" as const
      : GERMAN_PETROL_INDEX.test(askedName) || PETROL_MARK.test(askedName) ? "gasoline" as const
      : germanMake && /\b\d{2,3}\b/.test(askedName) ? "gasoline" as const
      : undefined);
  return {
    filters: dropForeignFuelFilters(filters, knownFuel),
    sources,
    serviceNotes: mann.serviceNotes,
    identity: catalogIdentity,
  };
}

/**
 * Порядок источников в выдаче. SCT первый — так работает приёмка: сначала
 * смотрят по нему, аналоги подбирают уже от найденного артикула.
 *
 * Раньше порядок определяла только отметка «точная применимость», и артикул
 * SCT проваливался в середину списка под пять позиций RockAuto — источник,
 * по которому в сервисе никто не работает.
 */
const FILTER_SOURCE_ORDER = [
  "SCT", "MANN", "ASAKASHI", "AZUMI", "JDA", "SAKURA",
  "WIX EUROPE", "WIX USA", "LYNX", "ROCKAUTO",
];

function filterSourceRank(item: OilFilterRecommendation) {
  // Имя каталога стоит в начале подписи, а после разделителя идёт уже бренд
  // детали: «RockAuto catalogue · MANN». Пока ранг искали подстрокой по всей
  // строке, такая позиция получала ранг MANN и вставала выше артикулов из
  // каталогов, которыми сервис действительно пользуется.
  const label = (item.source.split(" · ")[0] ?? item.source).toUpperCase();
  const index = FILTER_SOURCE_ORDER.findIndex((name) => label.includes(name));
  return index < 0 ? FILTER_SOURCE_ORDER.length : index;
}

/**
 * Артикулы с чужим топливом в выдачу не идут.
 *
 * Каталоги подписывают позиции модификацией: «модификация „1.6 TDI"»,
 * «engType=D4HA», «1.5 CRDi». Когда модификация определилась неоднозначно,
 * в общий список попадали и бензиновые, и дизельные артикулы вперемешку: у
 * бензинового Kia Rio 2019 предлагались масляные фильтры-картриджи от дизеля
 * 1.5 CRDi — они физически не встают на мотор с навинчиваемым фильтром, и
 * механик узнаёт об этом, уже сняв старый.
 *
 * Отсекаем только по явному маркеру в подписи: там, где топливо не написано,
 * артикул остаётся — молчание каталога не повод выбрасывать позицию.
 */
const DIESEL_MARK = /\b(?:TDI|CRDI?|HDI|BLUEHDI|DCI|D-?4D|CDTI|TDCI|JTD|MJT|DI-?D|D4[A-Z]{2}|TURBODIESEL|DIESEL|ДИЗЕЛ\w*)\b/i;
const PETROL_MARK = /\b(?:MPI|GDI|T-?GDI|TSI|TFSI|VTEC|VVT-?I|VVT|THP|PURETECH|SKYACTIV-?G|MIVEC|BENZIN|GASOLINE|PETROL|БЕНЗИН\w*)\b/i;

/** Немецкие индексы модификаций: «GLE 400 d» — дизель, «730i» — бензин. */
const GERMAN_DIESEL_INDEX = /\b\d{2,3}\s?d\b/i;
const GERMAN_PETROL_INDEX = /\b\d{2,3}\s?i\b/i;

/** Артикул-заглушка американского каталога: «NR» означает «нет данных», а не номер детали. */
const PLACEHOLDER_PART = /^(?:NR|N\/A|NA|-{1,3})$/i;

function dropForeignFuelFilters(
  filters: ServiceFilterRecommendations,
  fuelType: "gasoline" | "diesel" | undefined,
): ServiceFilterRecommendations {
  const result = EMPTY_FILTERS();
  for (const category of Object.keys(result) as ServiceFilterCategory[]) {
    result[category] = filters[category].filter((item) => {
      if (PLACEHOLDER_PART.test(item.partNumber.trim())) return false;
      if (!fuelType) return true;
      const signature = `${item.source} ${item.url}`;
      // Немецкий индекс модификации: «GLE 400 d», «730d», «xDrive30d». Общие
      // маркеры вроде TDI его не ловят, и дизельные артикулы уходили в
      // бензиновую машину.
      const germanDiesel = GERMAN_DIESEL_INDEX.test(signature);
      const germanPetrol = GERMAN_PETROL_INDEX.test(signature);
      return fuelType === "gasoline"
        ? !DIESEL_MARK.test(signature) && !germanDiesel
        : !PETROL_MARK.test(signature) && !germanPetrol;
    });
  }
  return result;
}

export function mergeMissingFilters(primary: ServiceFilterRecommendations, fallback: ServiceFilterRecommendations) {
  const result = EMPTY_FILTERS();
  for (const category of Object.keys(result) as ServiceFilterCategory[]) {
    const combined = [...primary[category], ...fallback[category]];
    // Сначала по источнику, и только потом по точности применимости: механику
    // важнее, каким каталогом подобран артикул, чем отметка каталога о себе
    // самом. Точность при равном источнике по-прежнему поднимает позицию, а
    // catalog-варианты остаются ниже как альтернативы. Дедуп по артикулу
    // сохраняет ПЕРВЫЙ (приоритетный) источник.
    const ordered = [...combined].sort((a, b) =>
      filterSourceRank(a) - filterSourceRank(b)
      || Number(b.confidence === "exact") - Number(a.confidence === "exact"));
    const seen = new Map<string, OilFilterRecommendation>();
    for (const item of ordered) {
      const kept = seen.get(item.partNumber);
      if (!kept) {
        seen.set(item.partNumber, item);
        continue;
      }
      // Тот же артикул нашёлся у другого каталога, и там он признан точным.
      // Ссылку и имя каталога оставляем приоритетные, а отметку точности
      // поднимаем: иначе она терялась на дедупе, и артикул, подтверждённый по
      // самой модификации, показывался менеджеру как подобранный по модели.
      if (kept.confidence !== "exact" && item.confidence === "exact") {
        const head = kept.source.split(" · ")[0] ?? kept.source;
        const confirmedBy = item.source.split(" · ")[0] ?? item.source;
        seen.set(item.partNumber, {
          ...kept,
          confidence: "exact",
          source: `${head} · подтверждён ${confirmedBy}`,
        });
      }
    }
    result[category] = [...seen.values()];
  }
  return result;
}
