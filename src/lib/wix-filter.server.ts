import "server-only";
import { simplifyVehicleModelName } from "./model-name.ts";

import type {
  OilFilterRecommendation,
  ServiceFilterCategory,
  ServiceFilterRecommendations,
} from "./vehicle-lookup.ts";

export const WIX_FILTER_SOURCE = "WIX Europe Official Catalogue";
export const WIX_EUROPE_BASE_URL = "https://wixeurope.com";

const WIX_REQUEST_TIMEOUT_MS = 9_000;
const STATIC_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const FITMENT_TTL_MS = 24 * 60 * 60 * 1_000;

export type WixFilterLookupQuery = {
  make?: string;
  model?: string;
  year?: string;
  trim?: string;
  engineCodes?: string[];
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  fuelType?: "gasoline" | "diesel";
};

export type WixApplication = {
  make: string;
  model: string;
  submodel: string;
  engineCode: string;
  displacementCc: number | null;
  powerKw: number | null;
  powerHp: number | null;
  productionFrom: string;
  productionTo: string;
  url: string;
};

export type WixApplicationEvaluation = {
  score: number;
  hardRejected: boolean;
  yearMatch: boolean;
  yearBoundaryMatch: boolean;
  displacementMatch: boolean;
  engineMatch: boolean;
  powerMatch: boolean;
  fuelMatch: boolean;
  trimMatch: boolean;
  inferredFuel: "gasoline" | "diesel" | "alternative" | null;
};

export type WixApplicationSelection = {
  applications: WixApplication[];
  confidence: "exact" | "catalog";
};

export type WixFilterLookupResult = {
  filters: ServiceFilterRecommendations;
  application: WixApplication | null;
  source: {
    id: "wix-europe";
    label: typeof WIX_FILTER_SOURCE;
    url: string;
    ok: boolean;
    note: string;
  };
};

export type WixRankedValue = { value: string; score: number };

type CacheEntry = { expiresAt: number; value: Promise<unknown> };
const cache = new Map<string, CacheEntry>();

function emptyFilters(): ServiceFilterRecommendations {
  return { oil: [], air: [], fuel: [], cabin: [], transmission: [] };
}

function decodeHtml(value: string) {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)));
}

function catalogueText(value: string) {
  return decodeHtml(value).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

const CYRILLIC_FROM = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯӘҒҚҢӨҰҮҺІ";
const CYRILLIC_TO = [
  "A", "B", "V", "G", "D", "E", "E", "ZH", "Z", "I", "I", "K", "L", "M", "N", "O", "P", "R", "S", "T", "U", "F", "KH", "TS", "CH", "SH", "SHCH", "", "Y", "", "E", "YU", "YA",
  "A", "G", "K", "N", "O", "U", "U", "H", "I",
];

function transliterate(value: string) {
  let result = "";
  for (const char of value.toUpperCase()) {
    const index = CYRILLIC_FROM.indexOf(char);
    result += index >= 0 ? CYRILLIC_TO[index] : char;
  }
  return result;
}

export function normalizeWixText(value: string | undefined) {
  return transliterate(value ?? "")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function compactIdentity(value: string | undefined) {
  return normalizeWixText(value).replace(/[^A-Z0-9]/g, "");
}

/** WIX often publishes several valid engine codes in one comma-separated field. */
export function wixIdentityCodes(value: string | undefined) {
  return [...new Set((value ?? "")
    .split(/[,;|/]+/)
    .map((code) => compactIdentity(code.replace(/\([^)]*\)/g, " ")))
    .filter((code) => code.length >= 2))];
}

const MAKE_ALIASES: Record<string, string[]> = {
  VW: ["VW VOLKSWAGEN"],
  VOLKSWAGEN: ["VW VOLKSWAGEN"],
  VOLKSWAKEN: ["VW VOLKSWAGEN"],
  VOLKSVAGEN: ["VW VOLKSWAGEN"],
  FOLKSVAGEN: ["VW VOLKSWAGEN"],
  MERCEDES: ["MERCEDES BENZ"],
  MERSEDES: ["MERCEDES BENZ"],
  "MERCEDES BENZ": ["MERCEDES BENZ"],
  SHEVROLE: ["CHEVROLET"],
  CHEVROLET: ["CHEVROLET"],
  KHENDAI: ["HYUNDAI"],
  KHYUNDAI: ["HYUNDAI"],
  HYUNDAI: ["HYUNDAI"],
  BMV: ["BMW"],
  BMW: ["BMW"],
  TOIOTA: ["TOYOTA"],
  TOYOTA: ["TOYOTA"],
  KHONDA: ["HONDA"],
  HONDA: ["HONDA"],
  MITSUBISI: ["MITSUBISHI"],
  MITSHUBISHI: ["MITSUBISHI"],
  MITSHUBISI: ["MITSUBISHI"],
  MITSUBISHI: ["MITSUBISHI"],
  SHKODA: ["SKODA"],
  SKODA: ["SKODA"],
  RENO: ["RENAULT"],
  RENAULT: ["RENAULT"],
  PEZHO: ["PEUGEOT"],
  PEUGEOT: ["PEUGEOT"],
  SITROEN: ["CITROEN"],
  CITROEN: ["CITROEN"],
  GREATWALL: ["GWM GREAT WALL"],
  "GREAT WALL": ["GWM GREAT WALL"],
  "GREIT VOLL": ["GWM GREAT WALL"],
  GWM: ["GWM GREAT WALL"],
  VAZ: ["LADA SHIGULI"],
  LADA: ["LADA SHIGULI"],
  GAZ: ["VOLGA GAZ"],
  VOLGA: ["VOLGA GAZ"],
  MOSKVICH: ["MOSKVITCH"],
  MOSKVITCH: ["MOSKVITCH"],
  KIA: ["KIA MOTORS"],
  SSANGYONG: ["SSANGYONG", "KG MOBILITY"],
  "SSANG YONG": ["SSANGYONG", "KG MOBILITY"],
  "KG MOBILITY": ["KG MOBILITY", "SSANGYONG"],
  CHERI: ["CHERY"],
  CHERY: ["CHERY"],
  DZHILI: ["GEELY"],
  JILI: ["GEELY"],
  GEELY: ["GEELY"],
  KHAVAL: ["HAVAL"],
  HAVAL: ["HAVAL"],
  DZHAK: ["JAC"],
  JAC: ["JAC"],
  BID: ["BYD"],
  BYD: ["BYD"],
  EKSID: ["EXEED CHERY"],
  EXEED: ["EXEED CHERY"],
  ZIKR: ["ZEEKR"],
  ZEEKR: ["ZEEKR"],
  LIXIANG: ["LIXIANG"],
  "LI XIANG": ["LIXIANG"],
  LEKSUS: ["LEXUS"],
  LEXSUS: ["LEXUS"],
  AKURA: ["ACURA"],
  INFINITY: ["INFINITI"],
  PORCHE: ["PORSCHE"],
  PORSHE: ["PORSCHE"],
  CADILAC: ["CADILLAC"],
  KADILLAK: ["CADILLAC"],
  LANDROVER: ["LAND ROVER"],
  "RANGE ROVER": ["LAND ROVER"],
  ALFAROMEO: ["ALFA ROMEO"],
  JETUR: ["JETOUR"],
  DZHETUR: ["JETOUR"],
  CHANGAN: ["CHANGAN"],
  "CHANGAN AUTO": ["CHANGAN"],
  OMODA: ["OMODA", "OMODA CHERY"],
  GENESIS: ["GENESIS"],
  DZHENESIS: ["GENESIS"],
};

function makeTargets(value: string) {
  const normalized = normalizeWixText(value);
  return new Set([normalized, ...(MAKE_ALIASES[normalized] ?? [])].map(normalizeWixText));
}

function tokenOverlap(left: string, right: string) {
  const significant = (token: string) => token.length > 1 || /^\d+$/.test(token);
  const leftTokens = new Set(left.split(" ").filter(significant));
  const rightTokens = new Set(right.split(" ").filter(significant));
  if (!leftTokens.size || !rightTokens.size) return 0;
  return [...leftTokens].filter((token) => rightTokens.has(token)).length / Math.max(leftTokens.size, rightTokens.size);
}

function parsePayloadArray(payload: unknown): unknown[] {
  if (typeof payload === "string") {
    try {
      return parsePayloadArray(JSON.parse(payload));
    } catch {
      return [];
    }
  }
  return Array.isArray(payload) ? payload : [];
}

export function parseWixMakes(payload: unknown) {
  return parsePayloadArray(payload)
    .map((item) => typeof item === "object" && item !== null && "make" in item ? String(item.make ?? "").trim() : "")
    .filter(Boolean);
}

export function parseWixModels(payload: unknown) {
  return parsePayloadArray(payload)
    .map((item) => typeof item === "object" && item !== null && "model" in item ? String(item.model ?? "").trim() : "")
    .filter(Boolean);
}

export function rankWixMakes(makes: string[], requestedMake: string): WixRankedValue[] {
  const requested = normalizeWixText(requestedMake);
  const targets = makeTargets(requestedMake);
  return makes
    .map((value) => {
      const candidate = normalizeWixText(value);
      let score = 0;
      if (targets.has(candidate)) score = 300;
      else if (candidate === requested) score = 280;
      else if ([...targets].some((target) => candidate.startsWith(`${target} `) || candidate.endsWith(` ${target}`))) score = 210;
      else if ([...targets].some((target) => candidate.includes(target) || target.includes(candidate))) score = 165;
      else score = Math.round(Math.max(...[...targets].map((target) => tokenOverlap(candidate, target)), 0) * 100);
      return { value, score };
    })
    .filter((item) => item.score >= 80)
    .sort((left, right) => right.score - left.score || left.value.localeCompare(right.value));
}

function twoDigitYear(value: string) {
  const year = Number(value);
  if (!Number.isInteger(year)) return null;
  if (value.length === 4) return year;
  return year <= 35 ? 2_000 + year : 1_900 + year;
}

export function wixModelYearRange(model: string) {
  const range = model.match(/\|\s*(\d{2,4})\s*-\s*(\d{2,4})?\s*$/);
  if (!range) return null;
  const from = twoDigitYear(range[1]);
  const to = range[2] ? twoDigitYear(range[2]) : null;
  return from ? { from, to } : null;
}

function modelCore(value: string) {
  return normalizeWixText(value.split("|")[0])
    .replace(/\bKLASSE\b/g, "CLASS")
    .replace(/\bSOLYARIS\b/g, "SOLARIS")
    .replace(/\bAUTLENDER\b/g, "OUTLANDER")
    .replace(/\bDZHETTA\b/g, "JETTA")
    .replace(/\bKRUZ\b/g, "CRUZE")
    .replace(/\bFOKUS\b/g, "FOCUS");
}

function requestedClassFamily(value: string) {
  return value.match(/^([A-Z]{1,3})\s*\d{2,3}\b/)?.[1] ?? "";
}

function catalogueClassFamily(value: string) {
  return value.match(/^([A-Z]{1,3})\s+CLASS\b/)?.[1] ?? "";
}

export function rankWixModels(models: string[], query: Pick<WixFilterLookupQuery, "model" | "year">): WixRankedValue[] {
  const requested = modelCore(query.model ?? "");
  const requestedYear = Number(query.year);
  if (!requested) return [];
  return models
    .map((value) => {
      const candidate = modelCore(value);
      let identityScore = candidate === requested ? 240
        : candidate.startsWith(`${requested} `) || requested.startsWith(`${candidate} `) ? 185
          : candidate.includes(requested) || requested.includes(candidate) ? 150
            : Math.round(tokenOverlap(candidate, requested) * 110);
      const queryFamily = requestedClassFamily(requested);
      if (queryFamily && queryFamily === catalogueClassFamily(candidate)) identityScore = Math.max(identityScore, 135);
      // A matching year must never turn an unrelated model into a candidate.
      if (identityScore < 85) return { value, score: -1 };
      let score = identityScore;
      const range = wixModelYearRange(value);
      if (Number.isInteger(requestedYear) && range) {
        if (requestedYear < range.from || (range.to !== null && requestedYear > range.to)) return { value, score: -1 };
        score += 100 - Math.min(65, Math.max(0, requestedYear - range.from) * 4);
        if (range.to !== null) score += 10;
      }
      return { value, score };
    })
    .filter((item) => item.score >= 85)
    .sort((left, right) => right.score - left.score || left.value.localeCompare(right.value));
}

function numberParam(params: URLSearchParams, name: string) {
  const value = Number(params.get(name));
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function parseWixApplications(html: string): WixApplication[] {
  const applications: WixApplication[] = [];
  for (const match of html.matchAll(/<div\b[^>]*\bonclick=(['"])([\s\S]*?)\1[^>]*>/gi)) {
    const onclick = decodeHtml(match[2]);
    const location = onclick.match(/document\.location\s*=\s*(['"])([\s\S]*?)\1/i)?.[2];
    if (!location || !/action=showSubmodelFilters/i.test(location)) continue;
    let url: URL;
    try {
      url = new URL(location, WIX_EUROPE_BASE_URL);
    } catch {
      continue;
    }
    const params = url.searchParams;
    applications.push({
      make: params.get("vehicleMake")?.trim() ?? "",
      model: params.get("vehicleModel")?.trim() ?? "",
      submodel: params.get("vehicleSubmodel")?.trim() ?? "",
      engineCode: params.get("engType")?.trim() ?? "",
      displacementCc: numberParam(params, "cc"),
      powerKw: numberParam(params, "kw"),
      powerHp: numberParam(params, "hp"),
      productionFrom: params.get("prodFrom")?.trim() ?? "",
      productionTo: params.get("prodTo")?.trim() ?? "",
      url: url.toString(),
    });
  }
  return [...new Map(applications.map((item) => [item.url, item])).values()];
}

function productionYear(value: string) {
  const match = value.match(/(?:^|\/)(19\d{2}|20\d{2})$/);
  return match ? Number(match[1]) : null;
}

function inferApplicationFuel(application: WixApplication): WixApplicationEvaluation["inferredFuel"] {
  const raw = `${application.submodel} ${application.engineCode}`.toUpperCase();
  if (/\b(?:CNG|LPG|BIFUEL|FLEXFUEL|ETHANOL|HYBRID)\b/.test(raw)) return "alternative";
  // BMW-стиль «20 dX / 28 iX»: буква топлива стоит отдельным токеном после
  // двузначного индекса модели, поэтому проверяется и такой вариант.
  if (/\b(?:DIESEL|TDI|TDCI|HDI|CDI|CRDI|DCI|JTD|D-4D|D4D|SDI)\b/.test(raw) || /\b\d+(?:\.\d+)?D\b/.test(raw) || /\b\d{2,3}\s?D[SX]?\b/.test(raw)) return "diesel";
  if (/\b(?:PETROL|GASOLINE|BENZIN|MPI|GDI|FSI|TSI|TFSI|VTEC|VVT-I)\b/.test(raw) || /\b\d+(?:\.\d+)?I\b/.test(raw) || /\b\d{2,3}\s?I[SX]?\b/.test(raw)) return "gasoline";
  return null;
}

export function evaluateWixApplication(application: WixApplication, query: WixFilterLookupQuery): WixApplicationEvaluation {
  let score = 0;
  let hardRejected = false;
  const requestedYear = Number(query.year);
  const fromYear = productionYear(application.productionFrom);
  const toYear = productionYear(application.productionTo);
  const yearMatch = Number.isInteger(requestedYear) && Boolean(fromYear)
    ? requestedYear >= (fromYear ?? requestedYear) && requestedYear <= (toYear ?? Number.POSITIVE_INFINITY)
    : false;
  const distanceBefore = Number.isInteger(requestedYear) && fromYear && requestedYear < fromYear ? fromYear - requestedYear : 0;
  const distanceAfter = Number.isInteger(requestedYear) && toYear && requestedYear > toYear ? requestedYear - toYear : 0;
  // Registration/model-year and supplier production dates can differ by one
  // calendar year. Keep that boundary candidate only when stronger powertrain
  // evidence also matches; wider year gaps remain a hard rejection.
  const yearBoundaryMatch = distanceBefore === 1 || distanceAfter === 1;
  if (Number.isInteger(requestedYear) && fromYear && !yearMatch && !yearBoundaryMatch) hardRejected = true;
  if (yearMatch) score += 35;
  else if (yearBoundaryMatch) score += 5;

  const requestedCc = Number(query.engineDisplacementCc);
  let displacementMatch = false;
  if (requestedCc > 0 && application.displacementCc) {
    const delta = Math.abs(requestedCc - application.displacementCc) / requestedCc;
    // Три процента покрывают округление литража (1591 против 1600, 2359 против
    // 2400), но не соседний мотор: 1,5 и 1,6 л расходятся на шесть процентов, и
    // прежний допуск 8 % подбирал китайскому Kia Seltos 1.5 (1497 см³) фильтры
    // от европейского 1.6 MPi (1591 см³) — ни один не подошёл.
    if (delta > 0.03) hardRejected = true;
    else {
      displacementMatch = true;
      score += delta <= 0.015 ? 55 : 30;
    }
  }

  const candidateEngines = wixIdentityCodes(application.engineCode);
  const requestedEngines = [...new Set((query.engineCodes ?? []).flatMap(wixIdentityCodes))];
  const engineMatch = candidateEngines.some((candidate) => requestedEngines.includes(candidate));
  if (requestedEngines.length && candidateEngines.length && !engineMatch) hardRejected = true;
  if (engineMatch) score += 110;

  let powerMatch = false;
  if (Number(query.enginePowerKw) > 0 && application.powerKw) {
    const powerDelta = Math.abs(Number(query.enginePowerKw) - application.powerKw) / Number(query.enginePowerKw);
    if (powerDelta > 0.12) hardRejected = true;
    else {
      powerMatch = true;
      score += powerDelta <= 0.04 ? 25 : 10;
    }
  }

  const inferredFuel = inferApplicationFuel(application);
  const fuelMatch = Boolean(query.fuelType && inferredFuel === query.fuelType);
  if (query.fuelType && inferredFuel && inferredFuel !== query.fuelType) hardRejected = true;
  if (fuelMatch) score += 25;

  const requestedTrim = normalizeWixText(query.trim);
  const candidateTrim = normalizeWixText(application.submodel);
  const trimMatch = Boolean(requestedTrim && (candidateTrim === requestedTrim || candidateTrim.includes(requestedTrim) || requestedTrim.includes(candidateTrim)));
  if (trimMatch) score += 30;

  return { score, hardRejected, yearMatch, yearBoundaryMatch, displacementMatch, engineMatch, powerMatch, fuelMatch, trimMatch, inferredFuel };
}

function applicationSignature(application: WixApplication) {
  return [
    wixIdentityCodes(application.engineCode).sort().join("+"),
    application.displacementCc ?? "",
    application.powerKw ?? "",
    inferApplicationFuel(application) ?? "",
  ].join(":");
}

export function selectWixApplications(applications: WixApplication[], query: WixFilterLookupQuery): WixApplicationSelection {
  const ranked = applications
    .map((application) => ({ application, evaluation: evaluateWixApplication(application, query) }))
    .filter((candidate) => !candidate.evaluation.hardRejected)
    .sort((left, right) => right.evaluation.score - left.evaluation.score);
  const top = ranked[0];
  if (!top || top.evaluation.score < 55) return { applications: [], confidence: "catalog" };

  const hasStrongInput = (query.engineCodes ?? []).some(Boolean)
    || Number(query.engineDisplacementCc) > 0
    || Boolean(normalizeWixText(query.trim));
  if (!hasStrongInput) return { applications: [], confidence: "catalog" };
  if (top.evaluation.yearBoundaryMatch && !top.evaluation.engineMatch
    && !(top.evaluation.displacementMatch && top.evaluation.powerMatch
      && (top.evaluation.trimMatch || top.evaluation.fuelMatch))) {
    return { applications: [], confidence: "catalog" };
  }

  const runnerUp = ranked[1];
  if (runnerUp && top.evaluation.score - runnerUp.evaluation.score < 15
    && (applicationSignature(top.application) !== applicationSignature(runnerUp.application)
      || normalizeWixText(top.application.model) !== normalizeWixText(runnerUp.application.model))
    && !top.evaluation.engineMatch && !top.evaluation.trimMatch) {
    return { applications: [], confidence: "catalog" };
  }

  const signature = applicationSignature(top.application);
  const selected = ranked
    .filter((candidate) => applicationSignature(candidate.application) === signature
      && normalizeWixText(candidate.application.model) === normalizeWixText(top.application.model)
      && top.evaluation.score - candidate.evaluation.score <= 5)
    .map((candidate) => candidate.application);
  const confidence = top.evaluation.engineMatch
    || (top.evaluation.yearMatch && top.evaluation.displacementMatch && (top.evaluation.fuelMatch || !query.fuelType))
    ? "exact"
    : "catalog";
  return { applications: selected, confidence };
}

/**
 * Мягкий отбор для случая, когда строгий выбор модификации неоднозначен
 * (например, BMW X4 20i и 28i — один блок N20, разные мощности). Вместо
 * пустого ответа возвращаются все правдоподобные модификации одной модели,
 * а артикулы помечаются уровнем "catalog" — «сверить перед установкой».
 */
export function selectWixApplicationsLenient(applications: WixApplication[], query: WixFilterLookupQuery): WixApplicationSelection {
  const ranked = applications
    .map((application) => ({ application, evaluation: evaluateWixApplication(application, query) }))
    .filter((candidate) => !candidate.evaluation.hardRejected)
    .filter((candidate) => !query.fuelType || !candidate.evaluation.inferredFuel
      || candidate.evaluation.inferredFuel === query.fuelType)
    .sort((left, right) => right.evaluation.score - left.evaluation.score);
  const top = ranked[0];
  if (!top || top.evaluation.score < 55) return { applications: [], confidence: "catalog" };
  const sameModel = ranked.filter((candidate) => (
    normalizeWixText(candidate.application.model) === normalizeWixText(top.application.model)
    && top.evaluation.score - candidate.evaluation.score <= 25
  ));
  return { applications: sameModel.slice(0, 4).map((candidate) => candidate.application), confidence: "catalog" };
}

function sectionCategory(heading: string): ServiceFilterCategory | "other" | null {
  const normalized = normalizeWixText(heading);
  if (normalized.includes("AIR FILTER")) return "air";
  if (normalized.includes("OIL FILTER")) return "oil";
  if (normalized.includes("FUEL FILTER")) return "fuel";
  if (normalized.includes("CABIN FILTER")) return "cabin";
  if (normalized.includes("OTHER FILTER")) return "other";
  return null;
}

function recommendation(partNumber: string, url: string, confidence: "exact" | "catalog"): OilFilterRecommendation {
  return { partNumber, url, source: WIX_FILTER_SOURCE, confidence };
}

function parseSectionParts(section: string, defaultCategory: ServiceFilterCategory | "other", confidence: "exact" | "catalog") {
  const found: Array<{ category: ServiceFilterCategory; item: OilFilterRecommendation }> = [];
  const items = section.match(/<div\b[^>]*class=(['"])[^'"<>]*list-table-item[^'"<>]*\1[^>]*>[\s\S]*?(?=<div\b[^>]*class=(?:['"])[^'"<>]*list-table-item|$)/gi) ?? [section];
  for (const itemHtml of items) {
    const partLinks = [...itemHtml.matchAll(/<a\b[^>]*href=(['"])([\s\S]*?)\1[^>]*>/gi)];
    for (const link of partLinks) {
      const href = decodeHtml(link[2]);
      let url: URL;
      try {
        url = new URL(href, WIX_EUROPE_BASE_URL);
      } catch {
        continue;
      }
      const partNumber = url.searchParams.get("partNumber")?.trim();
      if (!partNumber) continue;
      let category: ServiceFilterCategory | null = defaultCategory === "other" ? null : defaultCategory;
      if (defaultCategory === "other") {
        const text = normalizeWixText(catalogueText(itemHtml));
        if (/\b(?:TRANSMISSION|GEARBOX|AUTOMATIC GEAR)\b/.test(text)) category = "transmission";
      }
      if (category) found.push({ category, item: recommendation(partNumber, url.toString(), confidence) });
    }
  }
  return found;
}

export function parseWixFilterPage(html: string, confidence: "exact" | "catalog" = "exact"): ServiceFilterRecommendations {
  const filters = emptyFilters();
  const titlePattern = /<div\b[^>]*class=(['"])[^'"<>]*list-table-title[^'"<>]*\1[^>]*>([\s\S]*?)<\/div>/gi;
  const titles = [...html.matchAll(titlePattern)];
  for (let index = 0; index < titles.length; index += 1) {
    const title = titles[index];
    const category = sectionCategory(catalogueText(title[2]));
    if (!category || title.index === undefined) continue;
    const from = title.index + title[0].length;
    const to = titles[index + 1]?.index ?? html.length;
    for (const part of parseSectionParts(html.slice(from, to), category, confidence)) filters[part.category].push(part.item);
  }
  for (const category of Object.keys(filters) as ServiceFilterCategory[]) {
    filters[category] = [...new Map(filters[category].map((item) => [item.partNumber, item])).values()];
  }
  return filters;
}

async function cachedFetch<T>(key: string, url: string, parse: (response: Response) => Promise<T>, ttlMs: number): Promise<T> {
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value as Promise<T>;
  const value = fetch(url, {
    headers: {
      Accept: "text/html,application/xhtml+xml,application/json",
      Referer: `${WIX_EUROPE_BASE_URL}/en/catalogue-frame-nobtn`,
      "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(WIX_REQUEST_TIMEOUT_MS),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`WIX Europe HTTP ${response.status}`);
    return parse(response);
  });
  cache.set(key, { expiresAt: Date.now() + ttlMs, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(key);
    throw error;
  }
}

function cachedJson<T>(key: string, url: string, ttlMs = STATIC_TTL_MS) {
  return cachedFetch<T>(`json:${key}`, url, (response) => response.json() as Promise<T>, ttlMs);
}

function cachedText(key: string, url: string, ttlMs = FITMENT_TTL_MS) {
  return cachedFetch<string>(`text:${key}`, url, (response) => response.text(), ttlMs);
}

function modelsEndpoint(make: string) {
  const pathMake = make.replaceAll("/", "@@@");
  return `${WIX_EUROPE_BASE_URL}/ajax/api/products/cars/makes/${encodeURIComponent(pathMake)}/model`;
}

function applicationsEndpoint(make: string, model: string) {
  const params = new URLSearchParams({
    action: "showSubmodelList",
    vehicleType: "cars",
    vehicleMake: make,
    vehicleModel: model,
  });
  return `${WIX_EUROPE_BASE_URL}/en/catalogue-frame-nobtn?${params.toString()}`;
}

function mergeFilterGroups(groups: ServiceFilterRecommendations[]) {
  const filters = emptyFilters();
  for (const group of groups) {
    for (const category of Object.keys(filters) as ServiceFilterCategory[]) filters[category].push(...group[category]);
  }
  for (const category of Object.keys(filters) as ServiceFilterCategory[]) {
    filters[category] = [...new Map(filters[category].map((item) => [item.partNumber, item])).values()];
  }
  return filters;
}

function emptyResult(url: string, note: string): WixFilterLookupResult {
  return {
    filters: emptyFilters(),
    application: null,
    source: { id: "wix-europe", label: WIX_FILTER_SOURCE, url, ok: false, note },
  };
}

export async function lookupWixFilterResult(query: WixFilterLookupQuery): Promise<WixFilterLookupResult> {
  const catalogueUrl = `${WIX_EUROPE_BASE_URL}/en/catalogue-frame-nobtn`;
  if (!query.make || !query.model || !/^\d{4}$/.test(query.year ?? "")) {
    return emptyResult(catalogueUrl, "Недостаточно данных: нужны марка, модель и год");
  }

  const makesPayload = await cachedJson<unknown>("makes", `${WIX_EUROPE_BASE_URL}/ajax/api/products/cars/makes`);
  // У одной марки в WIX бывает несколько каталогов по рынкам: «CHEVROLET»
  // (США: Malibu 2.0T/3.8/5.0) и «CHEVROLET EUROPE / DAEWOO (GM)» (Malibu
  // V300 2.4/3.0). Перебираются все подходящие, пока модификация не найдётся.
  const makeCandidates = rankWixMakes(parseWixMakes(makesPayload), query.make).filter((candidate) => candidate.score >= 100).slice(0, 3);
  if (!makeCandidates.length) return emptyResult(catalogueUrl, "Марка не найдена в официальном каталоге WIX Europe");

  let selection: WixApplicationSelection = { applications: [], confidence: "catalog" };
  let ambiguousUnion = false;
  let applicationUrl = catalogueUrl;
  let modelUrl = catalogueUrl;
  let modelFound = false;
  for (const make of makeCandidates) {
    modelUrl = modelsEndpoint(make.value);
    const modelsPayload = await cachedJson<unknown>(`models:${make.value}`, modelUrl).catch(() => null);
    if (!modelsPayload) continue;
    const parsedModels = parseWixModels(modelsPayload);
    // Каталожное имя с кузовом/поколением («Combo D Tour», «Insignia B Grand
    // Sport») WIX не знает — повтор с упрощённым именем («Combo», «Insignia»).
    let effectiveQuery = query;
    let rankedModels = rankWixModels(parsedModels, query);
    if (!rankedModels.length) {
      const simplified = simplifyVehicleModelName(query.model ?? "");
      if (simplified) {
        effectiveQuery = { ...query, model: simplified };
        rankedModels = rankWixModels(parsedModels, effectiveQuery);
      }
    }
    const model = rankedModels[0];
    if (!model) continue;
    modelFound = true;

    // WIX can keep a generic market row and a chassis/generation row for the
    // same model. Inspect a bounded shortlist, then let engine/cc/power/fuel
    // evidence choose the application instead of trusting a label alone.
    const modelCandidates = rankedModels
      .filter((candidate) => model.score - candidate.score <= 80)
      .slice(0, 4);
    const applicationPages = await Promise.allSettled(modelCandidates.map(async (candidate) => {
      const url = applicationsEndpoint(make.value, candidate.value);
      const html = await cachedText(`applications:${make.value}:${candidate.value}`, url);
      return parseWixApplications(html);
    }));
    applicationUrl = applicationsEndpoint(make.value, model.value);
    const parsedApplications = applicationPages.flatMap((page) => page.status === "fulfilled" ? page.value : []);
    const strict = selectWixApplications(parsedApplications, effectiveQuery);
    if (strict.applications.length) { selection = strict; ambiguousUnion = false; break; }
    // Строгий выбор не дал одну модификацию. Полный отказ хуже, чем список
    // кандидатов уровня "catalog": менеджер видит артикулы всех подходящих
    // модификаций и сверяет по двигателю. Но сначала — другие каталоги марки:
    // точная модификация из европейского каталога лучше объединения из США.
    if (!selection.applications.length) {
      const lenient = selectWixApplicationsLenient(parsedApplications, effectiveQuery);
      if (lenient.applications.length) { selection = lenient; ambiguousUnion = true; }
    }
  }
  if (!modelFound) return emptyResult(modelUrl, "Модель и подходящее поколение не найдены в официальном каталоге WIX Europe");
  if (!selection.applications.length) {
    return emptyResult(applicationUrl, "Точная модификация неоднозначна; случайные артикулы не подставлены");
  }

  const pages = await Promise.allSettled(selection.applications.map((application) => (
    cachedText(`filters:${application.url}`, application.url)
      .then((html) => parseWixFilterPage(html, selection.confidence))
  )));
  const filters = mergeFilterGroups(pages.flatMap((page) => page.status === "fulfilled" ? [page.value] : []));
  const found = Object.values(filters).some((items) => items.length);
  const exactUrl = selection.applications[0].url;
  return {
    filters,
    application: selection.applications[0],
    source: {
      id: "wix-europe",
      label: WIX_FILTER_SOURCE,
      url: exactUrl,
      ok: found,
      note: found
        ? ambiguousUnion
          ? "Модификация неоднозначна: показаны артикулы всех подходящих вариантов, сверить по двигателю"
          : "Получены артикулы официального каталога по поколению, году и силовой установке"
        : "Для подтверждённой модификации WIX Europe не опубликовал подходящие фильтры",
    },
  };
}

/** Drop-in API for the existing fallback merger. */
export async function lookupWixFilters(query: WixFilterLookupQuery): Promise<ServiceFilterRecommendations> {
  return (await lookupWixFilterResult(query)).filters;
}
