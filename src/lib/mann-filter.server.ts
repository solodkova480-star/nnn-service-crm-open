import "server-only";
import type { ServiceFilterCategory, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
import { simplifyVehicleModelName } from "./model-name.ts";

const MANN_ORIGIN = "https://www.mann-filter.com";
const MANN_GRAPHQL = `${MANN_ORIGIN}/api/graphql/catalog-prod`;
const MANN_CATALOG = `${MANN_ORIGIN}/en/catalog.html`;
const MANN_PRODUCT_BASE = `${MANN_ORIGIN}/en/catalog/search-results/product.html`;
const EMPTY_FILTERS = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
const EMPTY_SERVICE_NOTES = (): Record<ServiceFilterCategory, string[]> => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
const cache = new Map<string, { expiresAt: number; value: Promise<unknown> }>();

export type MannFilterQuery = {
  make?: string;
  model?: string;
  year?: string;
  engineCodes?: string[];
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  fuelType?: "gasoline" | "diesel";
};

export type MannBrandSuggestion = {
  suggestion_id?: string;
  suggestion_label?: string;
  suggestion_type?: string;
  suggestion_segment_id?: string;
  suggestion_category_id?: string;
};

export type MannModelSuggestion = {
  suggestion_id?: string;
  suggestion_label?: string;
  model_series_date?: string;
};

export type MannModelType = {
  bhp?: string | number | null;
  ccm?: string | number | null;
  engineCode?: string | null;
  fuelType?: string | null;
  kw?: string | number | null;
  modelCode?: string | null;
  modelSeriesId?: string | null;
  modelSeriesName?: string | null;
  modelTypeId?: string | null;
  serialNumberRange?: string | null;
  vehicleManufacturedFrom?: string | null;
  vehicleManufacturedTo?: string | null;
  vehicleName?: string | null;
};

export type MannProductItem = {
  productIdentifier?: string | null;
  product_type?: string | null;
  product?: {
    sku?: string | null;
    urlKey?: string | null;
    attributes?: Array<{ key?: string | null; value?: string | null }> | null;
  } | null;
};

type MannRankedType = {
  type: MannModelType;
  score: number;
  engineMatched: boolean;
  exactCc: boolean;
  yearMatched: boolean;
  fuelMatched: boolean;
  powerMatched: boolean;
};

export type MannTypeSelection = {
  type: MannModelType;
  confidence: "exact" | "catalog";
  score: number;
};

export type MannFilterLookupResult = {
  filters: ServiceFilterRecommendations;
  notices: string[];
  serviceNotes: Record<ServiceFilterCategory, string[]>;
  selection: MannTypeSelection | null;
};

const BRAND_QUERY = `query($vehicleMake:String!){
  brandSuggestion:brand_id_suggestion(search:$vehicleMake){
    autoSuggestions:suggestions{
      suggestion_id:vehicle_brand_id
      suggestion_label:vehicle_brand_name
      suggestion_type:suggestion_zone
      suggestion_segment_id:vehicle_application_segment_id
      suggestion_category_id:vehicle_application_category_id
    }
  }
}`;

const MODEL_QUERY = `query($vehicleMakeId:String!$vehicleModel:String!$vehicleCategoryId:String){
  modelCollection:modelCollectionByBrandId(
    vehicle_brand_id:$vehicleMakeId
    model_name:$vehicleModel
    vehicle_category_id:$vehicleCategoryId
  ){
    autoSuggestions:models{
      suggestion_id:model_series_id
      suggestion_label:model_series_name
      model_series_date
    }
  }
}`;

const TYPE_QUERY = `query($vehicleModelId:String!){
  modelTypeCollection(model_series_id:$vehicleModelId){
    allModelTypes{
      bhp
      ccm
      engineCode:engine_code
      fuelType:fuel_type
      kw
      modelCode:model_code
      modelSeriesId:model_series_id
      modelSeriesName:model_series_name
      modelTypeId:model_type_id
      serialNumberRange:serial_number_range
      vehicleManufacturedFrom:vehicle_manufactured_from
      vehicleManufacturedTo:vehicle_manufactured_to
      vehicleName:vehicle_name
    }
  }
}`;

const PRODUCT_QUERY = `query($vehicleTypeId:String!$filterBy:TYPE_OF_FILTER$currentPage:Int!$pageSize:Int!){
  catalogSearch:productLinkageCollection(
    vehicle_model_type_id:$vehicleTypeId
    filterBy:$filterBy
    currentPage:$currentPage
    pageSize:$pageSize
  ){
    availableFilters:available_filters{label totalProducts:total_products code}
    items{
      productIdentifier:product_name
      product_type
      product{
        sku
        urlKey:url_key
        attributes:attributes_value{key value}
      }
    }
    pageInfo:page_info{pageSize:page_size currentPage:current_page totalPages:total_pages}
    totalCount:total_count
  }
}`;

function normalize(value: string | null | undefined) {
  return (value ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "").trim();
}

function canonicalMake(value: string | null | undefined) {
  const make = normalize(value);
  const aliases: Record<string, string> = {
    VW: "VOLKSWAGEN",
    MERCEDES: "MERCEDESBENZ",
    GREATWALL: "GREATWALLMOTOR",
    GREATWALLMOTORS: "GREATWALLMOTOR",
  };
  return aliases[make] ?? make;
}

function withoutCorporateSuffix(value: string) {
  return value.replace(/(?:MOTORS?|AUTOMOBILES?|AUTOMOTIVE|CORPORATION|CORP|GROUP)$/i, "");
}

function makeMatchScore(label: string | null | undefined, requestedMake: string | undefined) {
  const requested = withoutCorporateSuffix(canonicalMake(requestedMake));
  if (!requested) return 0;
  const raw = label ?? "";
  const compact = canonicalMake(raw);
  const segments = raw.split(/[()[\]{}\/|]+/).map((part) => canonicalMake(part)).filter(Boolean);
  const variants = [compact, ...segments];
  let score = 0;
  for (const [index, variant] of variants.entries()) {
    if (variant === requested) score = Math.max(score, index === 0 ? 100 : 85);
    if (withoutCorporateSuffix(variant) === requested) score = Math.max(score, index === 0 ? 95 : 80);
  }
  // Prefer the catalogue's plain Latin manufacturer name over regional or
  // translated duplicates that normalize to the same characters.
  if (/[^\u0000-\u007f]/.test(raw)) score -= 5;
  return Math.max(0, score);
}

function modelMatches(label: string | null | undefined, requestedModel: string | undefined) {
  const candidate = normalize(label);
  const model = normalize(requestedModel);
  return Boolean(candidate && model && (candidate === model || candidate.startsWith(model) || model.startsWith(candidate)));
}

function engineCodes(value: string | null | undefined) {
  return [...new Set((value ?? "").split(/[,;/|]+/).map(normalize).filter(Boolean))];
}

function dateYear(value: string | null | undefined) {
  const year = Number((value ?? "").match(/^(\d{4})/)?.[1]);
  return Number.isInteger(year) && year >= 1900 ? year : null;
}

function mannFuel(value: string | null | undefined, vehicleName: string | null | undefined): "gasoline" | "diesel" | "other" | null {
  const code = (value ?? "").trim();
  if (code === "04") return "gasoline";
  if (code === "08") return "diesel";
  if (["07", "10"].includes(code)) return "other";
  if (/DIESEL/i.test(vehicleName ?? "")) return "diesel";
  if (/CNG|BIFUEL|ELECTRIC|EV\b/i.test(vehicleName ?? "")) return "other";
  return null;
}

async function mannGraphql<T>(key: string, query: string, variables: Record<string, unknown>, ttlMs: number): Promise<T> {
  const cacheKey = `mann:${key}:${JSON.stringify(variables)}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>;

  const url = new URL(MANN_GRAPHQL);
  url.searchParams.set("query", query);
  url.searchParams.set("variables", JSON.stringify(variables));
  const value = fetch(url, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Referer: MANN_CATALOG,
      Store: "pcat_mf_gb_store_en",
      "User-Agent": "NNN-SERVICE/0.1 exact vehicle filter lookup",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`MANN-FILTER HTTP ${response.status}`);
    const payload = await response.json() as { data?: T; errors?: Array<{ message?: string }> };
    if (payload.errors?.length || !payload.data) throw new Error(payload.errors?.[0]?.message || "MANN-FILTER GraphQL response has no data");
    return payload.data;
  });
  cache.set(cacheKey, { expiresAt: Date.now() + ttlMs, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(cacheKey);
    throw error;
  }
}

/** Все подходящие каталоги марки по убыванию совпадения (дубли по id убраны). */
export function rankMannBrands(suggestions: MannBrandSuggestion[], make: string | undefined): MannBrandSuggestion[] {
  const requested = withoutCorporateSuffix(canonicalMake(make));
  const ranked = suggestions
    .filter((item) => item.suggestion_id)
    .map((item) => {
      let score = makeMatchScore(item.suggestion_label, make);
      // Региональный каталог той же марки («CHEVROLET EUROPE / DAEWOO (GM)»
      // для Chevrolet) — второй кандидат: там живут Malibu V300, Captiva, Cruze.
      if (score < 80 && requested && canonicalMake(item.suggestion_label).startsWith(requested)) score = 75;
      return { item, score: score + (item.suggestion_segment_id === "01" || /CARS?/i.test(item.suggestion_type ?? "") ? 20 : 0) };
    })
    .filter((candidate) => candidate.score >= 80)
    .sort((left, right) => right.score - left.score);
  return [...new Map(ranked.map((candidate) => [candidate.item.suggestion_id, candidate.item])).values()].slice(0, 4);
}

export function selectMannBrand(suggestions: MannBrandSuggestion[], make: string | undefined) {
  const ranked = suggestions
    .filter((item) => item.suggestion_id)
    .map((item) => ({
      item,
      score: makeMatchScore(item.suggestion_label, make)
        + (item.suggestion_segment_id === "01" || /CARS?/i.test(item.suggestion_type ?? "") ? 20 : 0),
    }))
    .filter((candidate) => candidate.score >= 80)
    .sort((left, right) => right.score - left.score);
  const topScore = ranked[0]?.score ?? 0;
  const top = [...new Map(ranked.filter((candidate) => candidate.score === topScore)
    .map((candidate) => [candidate.item.suggestion_id, candidate.item])).values()];
  return top.length === 1 ? top[0] : null;
}

export function rankMannModelTypes(types: MannModelType[], query: MannFilterQuery): MannRankedType[] {
  const requestedYear = Number(query.year);
  const requestedCc = Number(query.engineDisplacementCc);
  const requestedPowerKw = Number(query.enginePowerKw);
  const requestedEngineCodes = [...new Set((query.engineCodes ?? []).map(normalize).filter(Boolean))];

  return types.flatMap((type): MannRankedType[] => {
    if (!type.modelTypeId || !modelMatches(type.modelSeriesName, query.model)) return [];
    let score = 100;
    let yearMatched = false;
    const from = dateYear(type.vehicleManufacturedFrom);
    const to = dateYear(type.vehicleManufacturedTo);
    if (Number.isInteger(requestedYear) && requestedYear > 0 && from && to) {
      if (requestedYear < from || requestedYear > to) return [];
      yearMatched = true;
      score += 80;
    }

    const offeredEngineCodes = engineCodes(type.engineCode);
    const engineMatched = requestedEngineCodes.some((code) => offeredEngineCodes.includes(code));
    if (requestedEngineCodes.length && offeredEngineCodes.length && !engineMatched) return [];
    if (engineMatched) score += 180;

    let exactCc = false;
    const offeredCc = Number(type.ccm);
    if (requestedCc > 0 && offeredCc > 0) {
      const difference = Math.abs(requestedCc - offeredCc);
      const ratio = difference / requestedCc;
      // Округление литража — до трёх процентов; соседний мотор (1,5 против 1,6)
      // расходится сильнее и не может считаться этой машиной.
      if (ratio > 0.03) return [];
      exactCc = difference <= Math.max(10, requestedCc * 0.005);
      score += exactCc ? 100 : ratio <= 0.03 ? 25 : 0;
    }

    const offeredFuel = mannFuel(type.fuelType, type.vehicleName);
    const fuelMatched = Boolean(query.fuelType && offeredFuel === query.fuelType);
    if (query.fuelType && offeredFuel && offeredFuel !== query.fuelType) return [];
    if (fuelMatched) score += 45;

    let powerMatched = false;
    const offeredPowerKw = Number(type.kw);
    if (requestedPowerKw > 0 && offeredPowerKw > 0) {
      const difference = Math.abs(requestedPowerKw - offeredPowerKw);
      if (difference > Math.max(8, requestedPowerKw * 0.12)) return [];
      powerMatched = difference <= Math.max(3, requestedPowerKw * 0.05);
      score += powerMatched ? 90 : 10;
    }

    return [{ type, score, engineMatched, exactCc, yearMatched, fuelMatched, powerMatched }];
  }).sort((left, right) => right.score - left.score || String(left.type.modelTypeId).localeCompare(String(right.type.modelTypeId)));
}

export function selectMannModelType(types: MannModelType[], query: MannFilterQuery): MannTypeSelection | null {
  let candidates = rankMannModelTypes(types, query);
  if (!candidates.length) return null;

  if (candidates.some((candidate) => candidate.engineMatched)) candidates = candidates.filter((candidate) => candidate.engineMatched);
  if (candidates.some((candidate) => candidate.exactCc)) candidates = candidates.filter((candidate) => candidate.exactCc);
  if (Number(query.enginePowerKw) > 0 && candidates.some((candidate) => candidate.powerMatched)) candidates = candidates.filter((candidate) => candidate.powerMatched);
  if (query.fuelType && candidates.some((candidate) => candidate.fuelMatched)) candidates = candidates.filter((candidate) => candidate.fuelMatched);
  if (candidates.length !== 1) return null;

  const selected = candidates[0];
  const exactByIdentity = selected.engineMatched;
  const exactByConfiguration = Boolean(query.model && query.year && Number(query.engineDisplacementCc) > 0)
    && selected.yearMatched && selected.exactCc;
  return {
    type: selected.type,
    confidence: exactByIdentity || exactByConfiguration ? "exact" : "catalog",
    score: selected.score,
  };
}

function mannProductCategory(value: string | null | undefined): ServiceFilterCategory | null {
  const type = (value ?? "").toUpperCase();
  if (type.includes("CABIN")) return "cabin";
  if (type.includes("TRANSMISSION") || type.includes("GEARBOX") || (type.includes("HYDRAULIC") && type.includes("FILTER"))) return "transmission";
  if (type.includes("FUEL")) return "fuel";
  if (type.includes("OIL")) return "oil";
  if (type.includes("AIR")) return "air";
  return null;
}

export function mapMannProducts(items: MannProductItem[], confidence: "exact" | "catalog") {
  const filters = EMPTY_FILTERS();
  const serviceNotes = EMPTY_SERVICE_NOTES();
  const notices: string[] = [];
  for (const item of items) {
    const category = mannProductCategory(item.product_type);
    if (!category) continue;
    if (!item.product) {
      if (/LIFE[ -]?TIME/i.test(item.productIdentifier ?? "")) {
        // Текст был написан про топливный фильтр и клался в любую категорию.
        // Пока карточка коробки была скрыта, этого никто не видел; теперь
        // менеджер прочитал бы про топливный фильтр в карточке коробки.
        const CATEGORY_NAME: Record<typeof category, string> = {
          oil: "масляного фильтра", air: "воздушного фильтра", cabin: "салонного фильтра",
          fuel: "топливного фильтра", transmission: "фильтра коробки",
        };
        const note = `Официальный каталог MANN-FILTER указывает Life-Time Filter: сменного ${CATEGORY_NAME[category]} с отдельным артикулом нет`;
        notices.push(note);
        serviceNotes[category].push(note);
      }
      continue;
    }
    const designation = item.product.attributes?.find((attribute) => attribute.key === "sales_designation")?.value?.trim();
    const partNumber = designation || item.product.sku?.trim();
    const urlKey = item.product.urlKey?.trim();
    if (!partNumber || !urlKey || !/^[a-z0-9_\/-]+$/i.test(urlKey)) continue;
    filters[category].push({
      partNumber,
      url: `${MANN_PRODUCT_BASE}/${urlKey}.html`,
      source: confidence === "exact"
        ? "MANN-FILTER Online Catalog · точная применимость"
        : "MANN-FILTER Online Catalog · применимость модели/поколения",
      confidence,
    });
  }
  for (const category of Object.keys(filters) as ServiceFilterCategory[]) {
    filters[category] = [...new Map(filters[category].map((item) => [item.partNumber, item])).values()];
  }
  for (const category of Object.keys(serviceNotes) as ServiceFilterCategory[]) {
    serviceNotes[category] = [...new Set(serviceNotes[category])];
  }
  return { filters, notices: [...new Set(notices)], serviceNotes };
}

async function mannProductPage(vehicleTypeId: string, currentPage: number) {
  return mannGraphql<{
    catalogSearch?: {
      items?: MannProductItem[];
      pageInfo?: { totalPages?: number };
    };
  }>(`products:${vehicleTypeId}:${currentPage}`, PRODUCT_QUERY, {
    vehicleTypeId,
    filterBy: "ALL_FILTER",
    currentPage,
    pageSize: 50,
  }, 24 * 60 * 60 * 1000);
}

export async function lookupMannFilters(originalQuery: MannFilterQuery): Promise<MannFilterLookupResult> {
  const query = originalQuery;
  const empty = (): MannFilterLookupResult => ({ filters: EMPTY_FILTERS(), notices: [], serviceNotes: EMPTY_SERVICE_NOTES(), selection: null });
  if (!query.make || !query.model || !/^\d{4}$/.test(query.year ?? "")) return empty();

  const brandPayload = await mannGraphql<{
    brandSuggestion?: { autoSuggestions?: MannBrandSuggestion[] };
  }>(`brand:${canonicalMake(query.make)}`, BRAND_QUERY, { vehicleMake: query.make }, 7 * 24 * 60 * 60 * 1000);
  // У марки бывает несколько каталогов (CHEVROLET США / CHEVROLET Европа-
  // Daewoo): однозначного лидера нет — перебираются все подходящие, пока
  // модификация не найдётся.
  const brands = rankMannBrands(brandPayload.brandSuggestion?.autoSuggestions ?? [], query.make);
  if (!brands.length) return empty();
  let fallback: MannFilterLookupResult | null = null;
  for (const brand of brands) {
    const result = await lookupMannWithBrand(brand).catch(() => null);
    if (!result) continue;
    if (result.selection?.confidence === "exact") return result;
    if (!fallback && Object.values(result.filters).some((items) => items.length)) fallback = result;
  }
  return fallback ?? empty();

  async function lookupMannWithBrand(brand: MannBrandSuggestion): Promise<MannFilterLookupResult> {
  // Каталожное имя с кузовом/поколением («Combo D Tour», «Insignia B Grand
  // Sport») MANN не знает — повтор с упрощённым именем («Combo», «Insignia»).
  let query = originalQuery;
  const modelVariants = [originalQuery.model, simplifyVehicleModelName(originalQuery.model ?? "")].filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);
  let models: MannModelSuggestion[] = [];
  for (const variant of modelVariants) {
    const modelPayload = await mannGraphql<{
      modelCollection?: { autoSuggestions?: MannModelSuggestion[] };
    }>(`models:${brand.suggestion_id}:${normalize(variant)}`, MODEL_QUERY, {
      vehicleMakeId: brand.suggestion_id,
      vehicleModel: variant,
      vehicleCategoryId: brand.suggestion_category_id ?? "",
    }, 7 * 24 * 60 * 60 * 1000);
    models = (modelPayload.modelCollection?.autoSuggestions ?? [])
      .filter((model) => model.suggestion_id && modelMatches(model.suggestion_label, variant))
      .slice(0, 12);
    if (models.length) { query = { ...originalQuery, model: variant }; break; }
  }
  if (!models.length) return empty();

  const typeGroups = await Promise.all(models.map(async (model) => {
    const payload = await mannGraphql<{
      modelTypeCollection?: { allModelTypes?: MannModelType[] };
    }>(`types:${model.suggestion_id}`, TYPE_QUERY, { vehicleModelId: model.suggestion_id }, 7 * 24 * 60 * 60 * 1000);
    return (payload.modelTypeCollection?.allModelTypes ?? []).map((type) => ({
      ...type,
      modelSeriesId: type.modelSeriesId || model.suggestion_id,
      modelSeriesName: type.modelSeriesName || model.suggestion_label,
    }));
  }));
  const allTypes = typeGroups.flat();
  const selection = selectMannModelType(allTypes, query);
  const loadProducts = async (vehicleTypeId: string) => {
    const first = await mannProductPage(vehicleTypeId, 1);
    const totalPages = Math.min(10, Math.max(1, Number(first.catalogSearch?.pageInfo?.totalPages) || 1));
    const remaining = totalPages > 1
      ? await Promise.all(Array.from({ length: totalPages - 1 }, (_, index) => mannProductPage(vehicleTypeId, index + 2)))
      : [];
    return [first, ...remaining].flatMap((page) => page.catalogSearch?.items ?? []);
  };

  if (selection?.type.modelTypeId) {
    const items = await loadProducts(selection.type.modelTypeId);
    const mapped = mapMannProducts(items, selection.confidence);
    return { ...mapped, selection };
  }

  // Однозначной модификации нет (например, два мотора одной кубатуры).
  // Вместо пустого ответа собираются артикулы всех правдоподобных
  // кандидатов одной модели с уровнем "catalog" — менеджер сверяет вручную.
  const ranked = rankMannModelTypes(allTypes, query);
  const topScore = ranked[0]?.score ?? 0;
  const shortlist = ranked
    .filter((candidate) => candidate.type.modelTypeId && topScore - candidate.score <= 60)
    .slice(0, 4);
  if (!shortlist.length) return empty();
  const productGroups = await Promise.allSettled(shortlist.map((candidate) => loadProducts(String(candidate.type.modelTypeId))));
  const merged = EMPTY_FILTERS();
  const serviceNotes = EMPTY_SERVICE_NOTES();
  const notices = new Set<string>();
  for (const group of productGroups) {
    if (group.status !== "fulfilled") continue;
    const mapped = mapMannProducts(group.value, "catalog");
    for (const category of Object.keys(merged) as Array<keyof typeof merged>) {
      merged[category].push(...mapped.filters[category]);
      serviceNotes[category].push(...mapped.serviceNotes[category]);
    }
    for (const notice of mapped.notices) notices.add(notice);
  }
  for (const category of Object.keys(merged) as Array<keyof typeof merged>) {
    merged[category] = [...new Map(merged[category].map((item) => [item.partNumber, item])).values()];
    serviceNotes[category] = [...new Set(serviceNotes[category])];
  }
  if (!Object.values(merged).some((items) => items.length)) return empty();
  notices.add(`Подходят ${shortlist.length} модификации этой модели: артикулы объединены, сверить по двигателю`);
  return {
    filters: merged,
    notices: [...notices],
    serviceNotes,
    selection: { type: shortlist[0].type, confidence: "catalog", score: shortlist[0].score },
  };
  }
}
