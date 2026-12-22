import "server-only";
import { parseAsakashiHtml, type AsakashiApplication } from "@/lib/asakashi-parser";
import { orderFilters } from "@/lib/filter-order";
import { lookupOilWithFailover } from "@/lib/oil-providers.server";
import { enrichTransmissionSpecifications, transmissionFilterNotes } from "@/lib/transmission-enrichment";
import { verifiedTransmissionNotes } from "@/lib/transmission-filter-verified.server";
import { enrichOilWithFallbacks } from "@/lib/oil-fallback-enrichment";
import { filterApplicationsByWmi, selectVehicleApplications, type WmiIdentity } from "@/lib/vehicle-identity";
import { decodeKoreanVin } from "@/lib/korean-vin";
import { chinaAssembly, describeChinaAssembly } from "@/lib/china-assembly";
import { kazakhstanAssembly, describeKazakhstanAssembly } from "@/lib/kazakhstan-assembly";
import { chinaEngineChoice } from "@/lib/china-catalog";
import { chinaMarketRows } from "@/lib/china-market-models";
import { findOemFiltersByAi, verifyOemCandidatesWithSct } from "@/lib/ai-filters.server";
import { lookupOilByAiSearch } from "@/lib/ai-oil.server";
import { buildAiOpinion } from "@/lib/ai-opinion";
import type { OilSpecification } from "@/lib/oil-provider-chain";
import { expandEngineCodes } from "@/lib/engine-code-siblings";
import { inferVehicleProfile } from "@/lib/vehicle-profile";
import { identifyVehicleByAi, aiFactsSummary, type AiVehicleFacts } from "@/lib/ai-vehicle.server";
import { lookupFilterFallbacks, mergeMissingFilters } from "@/lib/filter-fallbacks.server";
import { filterFitmentCacheKey, readFilterFitmentCacheResult, saveFilterFitmentCache } from "@/lib/filter-fitment-cache.server";
import { detectEngineAspiration, aspirationReason } from "@/lib/engine-aspiration";
import { buildVehicleCard, type DecodedVehicle } from "@/lib/vehicle-card";
import { engineByJdmFrame } from "@/lib/jdm-body-engine";
import { withDeadline } from "@/lib/deadline";


export type OilFilterRecommendation = {
  partNumber: string;
  url: string;
  source: string;
  confidence: "exact" | "catalog";
  /** Номер из нашей базы, а не из внешнего каталога: кто и когда занёс, для каких машин, на чём основано. */
  evidence?: { by: string; at: string; fits: string; basis: string; note?: string };
};
export type ServiceFilterCategory = "oil" | "air" | "fuel" | "cabin" | "transmission";
export type ServiceFilterRecommendations = Record<ServiceFilterCategory, OilFilterRecommendation[]>;

function uniqueFilters(filters: OilFilterRecommendation[]) {
  return [...new Map(filters.map((filter) => [filter.partNumber, filter])).values()];
}

const cache = new Map<string, { expiresAt: number; value: Promise<AsakashiApplication[]> }>();
const isIsoVin = (value: string) => /^[A-HJ-NPR-Z0-9]{17}$/.test(value);

/**
 * Сколько ждём Asakashi по VIN. Он идёт до веера каталогов, и раньше держал его
 * до двенадцати секунд: 18.09 японские каталоги не отвечали, и веер Pajero
 * Junior стартовал только на двадцатой секунде. Живой ответ приходит за одну-две.
 */
const ASAKASHI_VIN_TIMEOUT_MS = 6_000;
/** Память подбора читается параллельно с каталогами; ждать её дольше — незачем. */
const FILTER_CACHE_READ_MS = 2_500;
/** Запись памяти подбора дожидаемся перед ответом, но не дольше этого. */
const FILTER_CACHE_WRITE_WAIT_MS = 3_000;

async function lookupAsakashi(vin: string) {
  const cached = cache.get(vin);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const value = (async () => {
    const response = await fetch("https://www.jsfilter.jp/application/get_applications_by_vin/", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        Referer: "https://www.jsfilter.jp/catalogue",
        "User-Agent": "NNN-SERVICE/0.1 vehicle-fitment lookup",
      },
      body: new URLSearchParams({ vin_number: vin }),
      signal: AbortSignal.timeout(ASAKASHI_VIN_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Asakashi вернул HTTP ${response.status}`);
    return parseAsakashiHtml(await response.text());
  })();

  cache.set(vin, { expiresAt: Date.now() + 24 * 60 * 60 * 1000, value });
  try {
    return await value;
  } catch (error) {
    cache.delete(vin);
    throw error;
  }
}

async function lookupNhtsa(vin: string, modelYear?: string): Promise<DecodedVehicle | null> {
  if (!isIsoVin(vin)) return null;
  const year = /^\d{4}$/.test(modelYear ?? "") ? `&modelyear=${encodeURIComponent(modelYear ?? "")}` : "";
  const response = await fetch(
    `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(vin)}?format=json${year}`,
    { signal: AbortSignal.timeout(12_000), cache: "no-store" },
  );
  if (!response.ok) return null;
  const payload = await response.json() as { Results?: Array<Record<string, string>> };
  const item = payload.Results?.[0];
  if (!item) return null;
  const errorCodes = (item.ErrorCode ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const warningCodes = new Set(["0", "1", "14"]);
  if (errorCodes.some((code) => !warningCodes.has(code))) return null;
  if (!item.Make || !item.Model || !item.ModelYear) return null;
  const displacementCc = Number(item.DisplacementCC || "") || Number(item.DisplacementL || "") * 1000;
  const powerHp = Number(item.EngineHP || "");
  const powerKw = Number(item.EngineKW || "") || (powerHp > 0 ? powerHp * 0.745699872 : 0);
  return {
    make: item.Make ?? "",
    model: item.Model ?? "",
    modelYear: item.ModelYear ?? "",
    engine: item.EngineModel || item.EngineConfiguration || "",
    displacementLiters: item.DisplacementL ?? "",
    fuelType: item.FuelTypePrimary ?? "",
    bodyClass: item.BodyClass ?? "",
    transmission: item.TransmissionStyle ?? "",
    driveType: item.DriveType ?? "",
    trim: item.Trim ?? "",
    series: item.Series ?? "",
    engineDisplacementCc: displacementCc > 0 ? String(Math.round(displacementCc)) : "",
    enginePowerKw: powerKw > 0 ? String(Math.round(powerKw)) : "",
    enginePowerHp: powerHp > 0 ? String(Math.round(powerHp)) : "",
    engineCylinders: item.EngineCylinders ?? "",
    turbo: item.Turbo ?? "",
    errorText: item.ErrorText ?? "",
    decodeConfidence: errorCodes.some((code) => code !== "0") ? "warning" : "clean",
  };
}

function normalizedFuelType(value: string | undefined): "gasoline" | "diesel" | undefined {
  if (/gasoline|petrol|бензин/i.test(value ?? "")) return "gasoline";
  if (/diesel|дизел/i.test(value ?? "")) return "diesel";
  return undefined;
}

async function lookupWmi(vin: string): Promise<WmiIdentity | null> {
  if (!isIsoVin(vin)) return null;
  const response = await fetch(
    `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeWMI/${encodeURIComponent(vin.slice(0, 3))}?format=json`,
    { signal: AbortSignal.timeout(12_000), cache: "no-store" },
  );
  if (!response.ok) return null;
  const payload = await response.json() as { Results?: Array<Record<string, string>> };
  const item = payload.Results?.[0];
  if (!item) return null;
  // Марку декодер отдаёт в CommonName («Hyundai»), а поля Make в ответе нет
  // вовсе — старое чтение всегда возвращало пустой список, и WMI не работал
  // ни как фильтр применимости, ни как источник марки.
  const makes = [item.CommonName, item.Name]
    .flatMap((value) => String(value ?? "").split(","))
    .map((value) => value.trim())
    .filter((value, index, all) => value && all.indexOf(value) === index);
  return {
    makes,
    manufacturer: item.ManufacturerName ?? "",
  };
}

/**
 * Сколько всего времени у подбора. Предел маршрута — 45 секунд; десять с
 * лишним оставлены на приём запроса, чтение склада и ответ.
 */
const LOOKUP_BUDGET_MS = 34_000;

/**
 * Неприкосновенный остаток для каталогов расходников.
 *
 * Веер фильтров и масел идёт последним, и раньше он получал ровно то, что от
 * бюджета оставили опознание машины и запрос к источнику по VIN. Оставить они
 * могли и полсекунды: каждый источник VIN держит свои двенадцать секунд, ИИ —
 * ещё одиннадцать. В таком ответе машина опознана, применения каталога есть, а
 * фильтров нет ни одного — и маршрут честно отвечает 200. Менеджер видит
 * прочитанный техпаспорт и пустые карточки фильтров.
 *
 * Поэтому порядок обратный: сначала откладывается время на расходники, и лишь
 * остаток тратится на уточнение кода двигателя.
 */
const FILTER_RESERVE_MS = 14_000;

/** Модель есть в справочнике КНР и у неё нет брата вне Китая (Lavida, Mistra…). */
function chinaMarketOnlyModel(make: string | undefined, model: string | undefined, year: string | undefined): boolean {
  const rows = chinaMarketRows(make, model, Number(year) || undefined);
  return rows.length > 0 && rows.every((row) => row.globalSibling.trim() === "—");
}

export async function lookupVehicle(vin: string, hints: { make?: string; model?: string; year?: string; engineDisplacementCc?: string; enginePowerKw?: string; engineCode?: string; bodyCode?: string; trim?: string; series?: string; driveType?: string; fuelType?: "gasoline" | "diesel" } = {}) {
  const deadlineAt = Date.now() + LOOKUP_BUDGET_MS;
  const [asakashi, nhtsa, wmi] = await Promise.allSettled([
    lookupAsakashi(vin),
    lookupNhtsa(vin, hints.year),
    lookupWmi(vin),
  ]);
  const rawApplications = asakashi.status === "fulfilled" ? asakashi.value : [];
  const identity = wmi.status === "fulfilled" ? wmi.value : null;
  const vehicle = nhtsa.status === "fulfilled" ? nhtsa.value : null;
  const documentFirst = vehicle?.decodeConfidence === "warning";
  const decodedOrHint = (decoded: string | undefined, hint: string | undefined) => documentFirst ? hint || decoded : decoded || hint;
  const makeFilteredApplications = filterApplicationsByWmi(rawApplications, identity);
  // Когда VIN не декодируется целиком (корейский и китайский внутренний рынок),
  // WMI остаётся единственным, что о машине известно наверняка: первые три
  // знака — это завод. Без этого подбор по одному VIN упирался в «автомобиль
  // не найден», хотя марка читается из самого номера.
  // Корейский VIN внутреннего рынка открытый декодер не читает: у него не
  // сходится контрольный разряд, и марка приходит пустой. Разбираем сами то,
  // что стандартизировано: завод по первым трём знакам, модельная линия по
  // четвёртой, модельный год по десятой.
  const korean = decodeKoreanVin(vin, { year: hints.year, make: hints.make });
  // Любой VIN на «L» — завод в КНР: марка по WMI, если завод её определяет,
  // и пометка для менеджера — каталоги знают не все китайские моторы.
  const china = chinaAssembly(vin, { make: hints.make });
  // VIN на «MX» (и XWW, Z76) — сборка в Казахстане из комплектов донора:
  // марку даёт завод, если он однобрендовый (MXH — Hyundai, MXR — Kia),
  // иначе техпаспорт; подбор идёт как у донорской версии.
  const kazakhstan = kazakhstanAssembly(vin, { make: hints.make });
  const resolvedYear = decodedOrHint(vehicle?.modelYear, hints.year) || (korean?.modelYear ? String(korean.modelYear) : undefined);
  const resolvedDisplacementCc = hints.engineDisplacementCc || vehicle?.engineDisplacementCc;
  const resolvedPowerKw = hints.enginePowerKw || vehicle?.enginePowerKw;
  const resolvedTrim = decodedOrHint(vehicle?.trim, hints.trim);
  const resolvedSeries = decodedOrHint(vehicle?.series, hints.series);
  const resolvedDriveType = decodedOrHint(vehicle?.driveType, hints.driveType);
  const decodedFuelType = documentFirst
    ? hints.fuelType || normalizedFuelType(vehicle?.fuelType)
    : normalizedFuelType(vehicle?.fuelType) || hints.fuelType;
  const documentMake = decodedOrHint(vehicle?.make, hints.make) || makeFilteredApplications[0]?.make
    || identity?.makes[0] || korean?.make || china?.make || kazakhstan?.make;
  // Японский номер кузова (H57A0029434, NZE121-3012345): у многих кузовов мотор
  // единственный, и таблица кузовов называет его сразу — без каталога
  // модификаций и без вопроса к ИИ. 18.09 Pajero Junior ждал ответ ИИ по VIN,
  // которого у машины 90-х нет, и подбор упёрся в потолок времени. Марка и
  // объём из документа обязаны сойтись с таблицей; выбор менеджера важнее.
  const frameEngine = hints.engineCode ? null : engineByJdmFrame({
    frame: vin, make: documentMake, engineDisplacementCc: resolvedDisplacementCc, year: resolvedYear,
  });
  const frameFits = Boolean(frameEngine && (!decodedFuelType || decodedFuelType === frameEngine.fuel));
  const initialMake = documentMake || (frameFits ? frameEngine?.make : undefined);
  const initialModel = decodedOrHint(vehicle?.model, hints.model) || makeFilteredApplications[0]?.model || korean?.model
    || (frameFits ? frameEngine?.model : undefined);
  let profile = inferVehicleProfile({ vin, make: initialMake, model: initialModel, year: resolvedYear, engineDisplacementCc: resolvedDisplacementCc, enginePowerKw: resolvedPowerKw, fuelType: decodedFuelType });
  // Свои правила профиля (Honda UA1, китайская сборка) точнее общей таблицы —
  // мотор по кузову берётся, только когда они промолчали.
  const frameEngineUsed = frameFits && frameEngine && !(profile.engineCodes ?? []).length ? frameEngine : null;
  // Код мотора по кузову верный, но запись справочника масел для этого кузова
  // не заводская (4A30 у Pajero Mini H51A/H56A): масло по ней подписывается
  // «по сторонним каталогам, подтвердить» и каталог масел не перебивает.
  const unconfirmedEngineCodes = frameEngineUsed?.oilUnconfirmed ? [frameEngineUsed.engineCode] : [];
  if (frameEngineUsed) {
    profile = {
      // Код кузова Mitsubishi, Honda, Nissan совпадает с кодом модели в
      // японских каталогах («E-H57A»), у Toyota — нет (NZE121 против NZE121G):
      // строгий фильтр кузова отбросил бы верную модификацию.
      bodyCodes: [...new Set([...profile.bodyCodes, ...(frameEngineUsed.bodyIsModelCode ? [frameEngineUsed.body] : [])])],
      engineCodes: [frameEngineUsed.engineCode],
      enginePowerKw: profile.enginePowerKw,
      fuelType: frameEngineUsed.fuel,
      market: "asia",
      confidence: "high",
      reason: `${frameEngineUsed.label} — ${frameEngineUsed.models} (таблица кузовов JDM)`,
    };
  }
  // Китайская сборка: варианты мотора из справочника КНР — для выбора на
  // приёмке, когда документ моторы не различает. Считается для VIN на «L» и
  // для моделей, которых вне Китая нет. Мотор, названный менеджером из этого
  // списка, — единственный: автоподбор ему больше не подмешивает соседей.
  const chinaChoice = (china || (!vin && chinaMarketOnlyModel(initialMake, initialModel, resolvedYear)))
    ? chinaEngineChoice({
      make: initialMake, model: initialModel, year: Number(resolvedYear) || undefined,
      engineDisplacementCc: Number(resolvedDisplacementCc) || undefined, enginePowerKw: Number(resolvedPowerKw) || undefined,
      fuelType: decodedFuelType, chosenCode: hints.engineCode, autoCodes: profile.engineCodes,
    })
    : null;
  if (hints.engineCode && chinaChoice?.options.some((option) => option.selected)) {
    const pick = chinaChoice.options.find((option) => option.selected)!;
    profile = {
      ...profile,
      engineCodes: [pick.code],
      enginePowerKw: profile.enginePowerKw || (pick.kw ? String(pick.kw) : undefined),
      fuelType: pick.fuel === "diesel" ? "diesel" : "gasoline",
      confidence: "high",
      reason: `Китайская сборка: ${pick.model}${pick.modelCn ? ` (${pick.modelCn})` : ""} ${pick.modelYears}, мотор ${pick.code} выбран менеджером`,
    };
  }
  const applicationSelection = selectVehicleApplications(rawApplications, {
    identity,
    make: initialMake,
    model: initialModel,
    trim: resolvedTrim,
    year: resolvedYear,
    engineDisplacementCc: resolvedDisplacementCc,
    engineCodes: [hints.engineCode, ...(profile.engineCodes ?? [])].filter(Boolean) as string[],
    bodyCodes: [hints.bodyCode, ...profile.bodyCodes].filter(Boolean) as string[],
    fuelType: decodedFuelType || profile.fuelType,
  });
  const applications = applicationSelection.applications;
  const resolvedMake = decodedOrHint(vehicle?.make, hints.make) || applications[0]?.make || initialMake;
  const resolvedModel = decodedOrHint(vehicle?.model, hints.model) || applications[0]?.model || initialModel;
  const applicationExact = applicationSelection.confidence === "exact";
  // Каталог опознал модификацию по модели, году и объёму («catalog»), и во
  // всей группе один код мотора — значит, мотор известен, пусть VIN его и не
  // назвал. Раньше такой код оставался внутри подбора фильтров: Pajero Junior
  // 1996 по номеру шасси находился с мотором 4A31, а масло и «признаки машины»
  // шли без кода — менеджер читал «мотор не найден» и ждал ответ ИИ по VIN,
  // которого у машины 90-х просто нет.
  const catalogEngineCode = (() => {
    if (applicationSelection.confidence !== "catalog") return null;
    const codes = applications.map((item) => String(item.engineCode ?? "").trim()).filter(Boolean);
    const heads = [...new Set(codes.map((code) => code.replace(/\([^)]*\)/g, " ").trim().split(/\s+/)[0]?.toUpperCase() ?? ""))].filter(Boolean);
    return heads.length === 1 && codes.length ? codes[0] : null;
  })();

  // Каталоги знают модель, но не умеют читать VIN: для Kia Sportage 2005 с
  // объёмом 1998 см³ они честно отвечают «подходят 13 модификаций из 53» и
  // ждут, что менеджер выберет сам. А менеджер принимает машину, а не изучает
  // её. Поэтому когда свои источники не назвали код двигателя, спрашиваем у
  // источника с веб-поиском — он читает VIN так же, как это делает человек.
  //
  // Спрашиваем только в этом случае: там, где каталог справился, лишний запрос
  // наружу только замедлил бы приёмку. Ответ проверяется по объёму из
  // документа и запоминается в базе — один VIN спрашивается один раз.
  const ownEngineCodes = [hints.engineCode, ...(profile.engineCodes ?? []), ...(applicationExact ? applications.map((item) => item.engineCode) : []), catalogEngineCode]
    .filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);
  // Ждём ответ об уточнении не дольше, чем позволяет резерв каталогов. Код
  // двигателя делает подбор точнее, но фильтры нужны в любом случае: без них
  // приёмка пустая, а без кода — всего лишь менее уверенная.
  //
  // Спрашиваем только когда своих кодов нет вовсе — ни от правил профиля и
  // таблицы кузовов, ни от каталога по VIN. Раньше запрос уходил до того, как
  // каталог называл мотор: платный ответ никто не ждал, а его запись в базу
  // приходилась уже на время после ответа маршрута. Срок передаётся внутрь:
  // ИИ ждём не дольше него, а после него ответ в базу не пишется.
  const aiWaitMs = deadlineAt - FILTER_RESERVE_MS - Date.now();
  const aiFacts: AiVehicleFacts | null = ownEngineCodes.length || aiWaitMs < 1_000 || !(vin || initialMake)
    ? null
    : await withDeadline(
      identifyVehicleByAi(
        { vin, make: initialMake, model: initialModel, year: resolvedYear, engineDisplacementCc: resolvedDisplacementCc, enginePowerKw: resolvedPowerKw },
        undefined,
        { deadlineAt: Date.now() + aiWaitMs },
      ).catch(() => null),
      aiWaitMs + 500,
      "Уточнение по VIN",
    ).catch(() => null);
  // Китайский код Toyota (M20C) дополняется глобальным (M20A): каталоги знают
  // только его, а строгая сверка кодов иначе отбрасывала верную модификацию.
  const trustedEngineCodes = expandEngineCodes([...ownEngineCodes, aiFacts?.engineCode]);
  const trustedBodyCodes = [hints.bodyCode, aiFacts?.bodyCode, ...profile.bodyCodes, ...(applicationExact ? applications.map((item) => item.bodyCode) : [])]
    .filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);
  const filterFromApplications = (category: ServiceFilterCategory) => applications.flatMap((application) => application.filters[category].map((filter) => ({
    ...filter, source: "JS Asakashi", confidence: "catalog" as const,
  })));
  const serviceFilters: ServiceFilterRecommendations = {
    oil: filterFromApplications("oil"),
    air: filterFromApplications("air"),
    fuel: filterFromApplications("fuel"),
    cabin: filterFromApplications("cabin"),
    transmission: filterFromApplications("transmission"),
  };
  const isHondaUa1G20a = profile.bodyCodes.includes("UA1") && profile.engineCodes?.includes("G20A");
  if (!serviceFilters.oil.length && isHondaUa1G20a) {
    serviceFilters.oil.push(
      {
        partNumber: "T62",
        url: "https://jdafilter.com/catalog.php?Search=Search&page=5&search_make_id=12",
        source: "JDA Filter Catalogue",
        confidence: "exact",
      },
      {
        partNumber: "C23307",
        url: "https://azfilter.jp/catalogue/catalogue/application?brand_id=32&model_id%5B%5D=768",
        source: "AZUMI Filter Catalogue",
        confidence: "exact",
      },
    );
  }
  if (!serviceFilters.air.length && isHondaUa1G20a) {
    serviceFilters.air.push(
      {
        partNumber: "WA63",
        url: "https://jdafilter.com/catalog.php?Search=Search&page=5&search_make_id=12",
        source: "JDA Filter Catalogue",
        confidence: "exact",
      },
      {
        partNumber: "A28846 / MFA-969",
        url: "https://masuma.parts/find-car-parts/honda-inspire-ua1-6721/",
        source: "AZUMI / Masuma application catalogues",
        confidence: "exact",
      },
    );
  }
  if (!serviceFilters.fuel.length && isHondaUa1G20a) {
    serviceFilters.fuel.push(
      {
        partNumber: "FSP28200",
        url: "https://www.azfilter.jp/catalogue/catalogue/553018",
        source: "AZUMI Filter Catalogue",
        confidence: "exact",
      },
      {
        partNumber: "MFF-3830",
        url: "https://masuma.ru/podbor-po-avto/honda-inspire-ua1-6719/toplivnyi-filtr-8/",
        source: "Masuma application catalogue",
        confidence: "exact",
      },
    );
  }
  for (const category of Object.keys(serviceFilters) as ServiceFilterCategory[]) serviceFilters[category] = uniqueFilters(serviceFilters[category]);
  const filterCacheKey = filterFitmentCacheKey({
    identifier: vin,
    make: resolvedMake, model: resolvedModel, year: resolvedYear, trim: resolvedTrim,
    engineDisplacementCc: resolvedDisplacementCc, enginePowerKw: resolvedPowerKw, engineCodes: trustedEngineCodes,
    bodyCodes: trustedBodyCodes, fuelType: decodedFuelType || profile.fuelType,
  });
  // Память подбора — справка на случай, когда каталоги промолчат. Ждать базу
  // дольше пары секунд ради неё нельзя: подбор держал бы запрос к базе до
  // двадцати секунд, если соединение залипло.
  //
  // Само чтение не обрывается: запись по итогам подбора ждёт его до конца.
  // Экран ждёт не дольше пары секунд, а запись после таймаута чтения не знала
  // бы, что в памяти лежит, и затёрла бы сохранённый прошлым подбором
  // салонный пустым списком, если в этот раз каталоги его не дали.
  const filterCacheRead = readFilterFitmentCacheResult(filterCacheKey).catch(() => ({ ok: false as const }));
  const cachedFilterPromise = withDeadline(filterCacheRead, FILTER_CACHE_READ_MS, "Память подбора")
    .then((result) => (result.ok ? result.value : null))
    .catch(() => null);
  const remainingMs = Math.max(500, deadlineAt - Date.now());
  const filterPromise = withDeadline(lookupFilterFallbacks({
    vin,
    make: resolvedMake,
    model: resolvedModel,
    year: resolvedYear,
    trim: resolvedTrim,
    engineCodes: trustedEngineCodes,
    bodyCodes: trustedBodyCodes,
    engineDisplacementCc: resolvedDisplacementCc,
    enginePowerKw: resolvedPowerKw,
    fuelType: decodedFuelType || profile.fuelType,
  }), remainingMs, "Фильтры");
  const oilPromise = withDeadline(lookupOilWithFailover({
    vin,
    make: resolvedMake,
    model: resolvedModel,
    bodyCodes: trustedBodyCodes,
    engineCodes: trustedEngineCodes,
    ...(unconfirmedEngineCodes.length ? { unconfirmedEngineCodes } : {}),
    modelYear: resolvedYear,
    engineDisplacementCc: resolvedDisplacementCc,
    enginePowerKw: resolvedPowerKw,
    trim: resolvedTrim,
    series: resolvedSeries,
    driveType: resolvedDriveType,
    fuelType: decodedFuelType || profile.fuelType,
    market: profile.market,
    // ИИ — последняя ступень цепочки — получает только остаток общего срока.
  }, { deadlineAt }), remainingMs, "Масла");
  // Порядок внутри категории задаётся здесь, один раз и для всех: и для экрана
  // менеджера, и для задания механику, и для памяти подбора. Правило — в
  // filter-order.ts: точные вперёд, внутри равных первым SCT.
  const withRememberedFilters = (live: ServiceFilterRecommendations, remembered: Awaited<typeof cachedFilterPromise>) => Object.fromEntries((Object.keys(live) as ServiceFilterCategory[]).map((category) => [
    category,
    orderFilters(live[category].length ? live[category] : remembered?.filters[category] ?? []),
  ])) as ServiceFilterRecommendations;
  // Найденные фильтры записываются в память, как только веер ответил, — не
  // дожидаясь масла. Раньше запись шла после всей цепочки масла с ИИ, и когда
  // подбор падал по времени, готовые на шестой секунде фильтры терялись: «второй
  // раз быстрее» не срабатывало.
  const filterSavePromise = filterPromise.then(async (fallbacks) => {
    const live = mergeMissingFilters(serviceFilters, fallbacks.filters);
    if (!Object.values(live).some((items) => items.length)) return;
    // Память не прочиталась (база не ответила) — неизвестно, что в ней лежит.
    // Перезапись вслепую заменила бы сохранённые категории пустыми: лучше не
    // записать в этот раз, чем потерять найденное прошлым подбором.
    const remembered = await filterCacheRead;
    if (!remembered.ok) return;
    await saveFilterFitmentCache(filterCacheKey, withRememberedFilters(live, remembered.value));
  }).catch(() => undefined);
  // Китайская сборка: каталоги TecDoc такой модификации чаще всего не знают.
  // Параллельно с ними ИИ с поиском ищет заводские номера фильтров — ответ
  // понадобится только если каталоги промолчат, и проверится по SCT.
  const aiOemPromise = china && resolvedMake && resolvedModel
    ? findOemFiltersByAi({
      vin, make: resolvedMake, model: resolvedModel, year: resolvedYear,
      engineDisplacementCc: resolvedDisplacementCc, enginePowerKw: resolvedPowerKw, engineCodes: trustedEngineCodes,
      assembly: `Китай${china.plant ? ` (${china.plant})` : ""}`,
      modelCn: chinaChoice?.options.find((option) => option.selected)?.modelCn || chinaChoice?.options[0]?.modelCn,
      engineFamily: chinaChoice?.options.find((option) => option.selected)?.family,
      globalSibling: chinaChoice?.options.find((option) => option.selected)?.globalSibling,
    }).catch(() => [])
    : null;
  // Второе мнение по маслу для той же машины — сравнить с тем, что дали
  // справочники; в подбор оно само не идёт.
  const aiOilPromise = china && resolvedMake && resolvedModel
    ? lookupOilByAiSearch({
      vin, make: resolvedMake, model: resolvedModel, modelYear: resolvedYear, engineCodes: trustedEngineCodes,
      engineDisplacementCc: resolvedDisplacementCc, enginePowerKw: resolvedPowerKw, fuelType: decodedFuelType || profile.fuelType, market: "asia",
      assembly: `Китай${china.plant ? ` (${china.plant})` : ""}`,
      modelCn: chinaChoice?.options.find((option) => option.selected)?.modelCn || chinaChoice?.options[0]?.modelCn,
      engineFamily: chinaChoice?.options.find((option) => option.selected)?.family,
    }, { timeoutMs: deadlineAt - Date.now() - 1_000 }).catch(() => [] as OilSpecification[])
    : null;
  const [filterFallbackResult, oil] = await Promise.allSettled([filterPromise, oilPromise]);
  const filterFallbacks = filterFallbackResult.status === "fulfilled"
    ? filterFallbackResult.value
    : {
      filters: { oil: [], air: [], fuel: [], cabin: [], transmission: [] } as ServiceFilterRecommendations,
      sources: [],
      serviceNotes: { oil: [], air: [], fuel: [], cabin: [], transmission: [] } as Record<ServiceFilterCategory, string[]>,
      identity: null,
    };
  const liveServiceFilters = mergeMissingFilters(serviceFilters, filterFallbacks.filters);
  const cachedFitment = await cachedFilterPromise;
  const mergedServiceFilters = withRememberedFilters(liveServiceFilters, cachedFitment);
  const filterSources = [...filterFallbacks.sources];
  // Каталоги промолчали по основным фильтрам — берём заявки ИИ, но только те
  // номера, которые SCT знает как OEM этой марки. Артикулы SCT уходят с уровнем
  // «сверить» и ссылкой на источник номера.
  const aiOemNotes: Partial<Record<ServiceFilterCategory, string>> = {};
  // Сырьё для второго мнения: сравнение с маслом CRM строится в конце, когда
  // спецификации масла уже посчитаны.
  let aiRaw: { candidates: Awaited<NonNullable<typeof aiOemPromise>>; crossesByOem: Record<string, string[]>; aiOil: OilSpecification[]; timedOut: boolean } | null = null;
  if (aiOemPromise) {
    const aiWait = Math.max(500, deadlineAt - Date.now());
    let aiTimedOut = false;
    const candidates = await withDeadline(aiOemPromise, aiWait, "OEM по ИИ").catch(() => { aiTimedOut = true; return [] as Awaited<typeof aiOemPromise>; });
    const aiOil = aiOilPromise ? await withDeadline(aiOilPromise, Math.max(300, deadlineAt - Date.now()), "Масло по ИИ").catch(() => [] as OilSpecification[]) : [];
    const verification = candidates.length
      ? await verifyOemCandidatesWithSct(candidates, resolvedMake || vehicle?.make || "").catch(() => null)
      : null;
    aiRaw = { candidates, crossesByOem: verification?.crossesByOem ?? {}, aiOil, timedOut: aiTimedOut };
    if (candidates.length) {
      if (verification) {
        for (const category of ["oil", "air", "cabin", "transmission"] as const) {
          if (mergedServiceFilters[category].length || !verification.filters[category].length) continue;
          mergedServiceFilters[category] = orderFilters(verification.filters[category]);
          const sourceHosts = [...new Set(candidates.filter((item) => item.category === category).map((item) => { try { return new URL(item.sourceUrl).hostname.replace(/^www\./, ""); } catch { return ""; } }).filter(Boolean))];
          aiOemNotes[category] = `Заводской номер найден поиском по каталогам производителя${sourceHosts.length ? ` (${sourceHosts.join(", ")})` : ""} и подтверждён каталогом SCT как OEM ${resolvedMake || ""}. Применимость к этой машине сверьте по снятой детали.`;
        }
        filterSources.push({
          id: "ai-oem", label: "OEM по руководствам (ИИ) · сверка SCT", url: "https://sct-catalogue.de/name",
          mode: "automatic", ok: verification.verified > 0,
          note: verification.verified
            ? `Подтверждено SCT: ${verification.verified} номер(ов)${verification.rejected ? `, отброшено ${verification.rejected}` : ""}`
            : `Ни один из ${verification.rejected} номеров SCT не подтвердил`,
        });
      }
    }
  }
  if (cachedFitment && Object.values(cachedFitment.filters).some((items) => items.length)) {
    filterSources.push({
      id: "nnn-cache", label: "NNN SERVICE · сохранённый подбор", url: "/manager",
      mode: "automatic", ok: true,
      note: cachedFitment.stale ? "Резервный сохранённый результат; внешние каталоги нужно перепроверить" : "Свежий результат сохранён в базе CRM",
    });
  }
  const rawOilResult = oil.status === "fulfilled"
    ? oil.value
    : { specifications: [], activeProvider: null, providersUsed: [], configured: false, attempts: [] };
  // Второй заход за моторным маслом — тот же, что и при подборе по марке и
  // модели: приёмка по техпаспорту не должна подбирать хуже ручного ввода.
  //
  // Он идёт под общим сроком и без ИИ: ИИ за подбор спрашивается не больше
  // одного раза, на первом заходе. 18.09 второй заход Pajero Junior спросил ИИ
  // ещё на двадцать секунд вне всякого бюджета — и подбор получил 504. Не
  // уложился в срок — отдаём то, что нашёл первый заход.
  const enrichLeftMs = deadlineAt - Date.now();
  const { oil: oilResult } = enrichLeftMs < 1_000 ? { oil: rawOilResult } : await withDeadline(enrichOilWithFallbacks({
    oil: rawOilResult,
    filters: mergedServiceFilters,
    filterSources,
    make: resolvedMake || vehicle?.make || "",
    model: resolvedModel || vehicle?.model || "",
    year: resolvedYear,
    engineCodes: trustedEngineCodes,
    bodyCodes: trustedBodyCodes,
    unconfirmedEngineCodes,
    engineDisplacementCc: resolvedDisplacementCc,
    enginePowerKw: resolvedPowerKw,
    trim: resolvedTrim,
    fuelType: decodedFuelType || profile.fuelType,
    // Код мотора, который каталог фильтров уже назвал: для машин корейского и
    // китайского рынка это единственный ключ к справочнику «двигатель → масло».
    catalogIdentity: filterFallbacks.identity ?? null,
    lookupOil: (query) => lookupOilWithFailover(query, { ai: false }),
  }), enrichLeftMs, "Второй заход за маслом").catch(() => ({ oil: rawOilResult }));

  // Карточка собирается из трёх источников, и ни один не обязателен:
  // декодер, разбор самого номера и модификация от каталога фильтров.
  // Правила — в vehicle-card.ts, там же их проверяет тест.
  const resolvedVehicle = buildVehicleCard({
    decoded: vehicle,
    make: resolvedMake,
    model: resolvedModel,
    year: resolvedYear,
    engineDisplacementCc: resolvedDisplacementCc,
    enginePowerKw: resolvedPowerKw,
    trim: resolvedTrim,
    series: resolvedSeries,
    driveType: resolvedDriveType,
    fuelType: decodedFuelType || profile.fuelType,
    catalogFacts: filterFallbacks.identity,
  });

  const aspirationSignals = {
    nhtsaTurbo: vehicle?.turbo,
    engineCodes: trustedEngineCodes,
    engineDescription: vehicle?.engine,
    series: resolvedSeries,
    make: resolvedMake || vehicle?.make,
    model: resolvedModel,
    fuelType: decodedFuelType || profile.fuelType,
    year: resolvedYear,
    engineDisplacementCc: resolvedDisplacementCc,
    enginePowerKw: resolvedPowerKw,
  };
  let engineAspiration = detectEngineAspiration({ ...aspirationSignals, trim: resolvedTrim });
  // Наддув, названный источником по VIN, точнее правила «Toyota до 2016 года
  // турбо не ставила»: правило угадывает по эпохе, источник знает эту машину.
  if (engineAspiration.confidence !== "high" && aiFacts?.aspiration) {
    engineAspiration = {
      aspiration: aiFacts.aspiration,
      confidence: aiFacts.confidence === "high" ? "high" : "medium",
      reason: `Определено по VIN: ${aiFactsSummary(aiFacts) || aiFacts.engineCode || "данные производителя"}`,
    };
  }
  if (engineAspiration.confidence !== "high" && oilResult.specifications.length) {
    // Имя модификации из справочника масла («LS 460 4.6 V8 (1UR-FSE)») несёт
    // код мотора — по нему тип впуска читается надёжнее, чем по эпохе марки.
    const enriched = detectEngineAspiration({
      ...aspirationSignals,
      // Заметки справочника — только источник кодов мотора: маркетинговые
      // признаки наддува по ним искать нельзя, там перечисляются соседние
      // модификации и рынки.
      catalogText: oilResult.specifications.slice(0, 3).map((item) => item.note).filter(Boolean).join(" "),
    });
    if (enriched.aspiration !== "unknown" && (engineAspiration.aspiration === "unknown" || enriched.confidence === "high")) {
      engineAspiration = { ...enriched, reason: aspirationReason(enriched.reason, oilResult.specifications[0]?.note) };
    }
  }
  // Откуда взялся код, по которому прочитан наддув: «Код двигателя 4A31 —
  // атмосферный · мотор по кузову H57A: 4A31».
  if (frameEngineUsed && engineAspiration.reason.includes(frameEngineUsed.engineCode)) {
    engineAspiration = { ...engineAspiration, reason: `${engineAspiration.reason} · ${frameEngineUsed.label}` };
  }
  // Запись памяти подбора к этому моменту почти всегда уже прошла; ждём её
  // коротко, чтобы она не осталась висеть после ответа маршрута.
  await withDeadline(filterSavePromise, FILTER_CACHE_WRITE_WAIT_MS, "Память подбора").catch(() => undefined);

  // Каталоги отвечают про коробку одним словом «ATF» — заводской допуск
  // дописывается из локального справочника, иначе менеджер выбирает жидкость
  // наугад, а ошибка в допуске стоит коробки.
  const enrichedSpecifications = enrichTransmissionSpecifications(oilResult.specifications, {
    make: resolvedVehicle?.make || initialMake,
    model: resolvedVehicle?.model || initialModel,
    year: Number(resolvedVehicle?.modelYear || resolvedYear) || undefined,
  });

  return {
    query: vin,
    applications,
    applicationSelection,
    engineAspiration,
    // Что источник с веб-поиском узнал по VIN. Клиент передаёт это дальше в
    // подбор модификации: там по этим данным выбирается одна строка из многих.
    aiVehicle: aiFacts,
    /**
     * Мотор по японскому номеру кузова (таблица jdm-body-engine): менеджер
     * видит «Мотор по кузову H57A: 4A31» и источник. null — номер не японский,
     * кузова нет в таблице или мотор назван иначе (менеджером, правилом).
     */
    frameEngine: frameEngineUsed
      ? {
        body: frameEngineUsed.body,
        engineCode: frameEngineUsed.engineCode,
        make: frameEngineUsed.make,
        model: frameEngineUsed.model,
        models: frameEngineUsed.models,
        label: frameEngineUsed.label,
        source: frameEngineUsed.source,
        sourceUrl: frameEngineUsed.sourceUrl,
      }
      : null,
    identitySignals: {
      // Код мотора от каталога фильтров показываем наравне с доверенными: для
      // машин, которых нет в справочниках масла, это единственное, чем машина
      // вообще опознана. Раньше он оставался внутри подбора, и менеджер видел
      // «признаков нет» при том, что каталог модификацию назвал.
      engineCodes: [...trustedEngineCodes, filterFallbacks.identity?.engineCode]
        .filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index),
      bodyCodes: trustedBodyCodes,
      catalogEngineCode: filterFallbacks.identity?.engineCode ?? null,
      catalogEngineSource: filterFallbacks.identity?.engineCode ? filterFallbacks.identity.source : null,
      confidence: trustedEngineCodes.length || trustedBodyCodes.length
        ? "exact" as const
        : filterFallbacks.identity?.engineCode ? "catalog" as const : "insufficient" as const,
    },
    vehicle: resolvedVehicle,
    /** Сборка в КНР по первому знаку VIN — менеджер видит это до подбора фильтров. */
    assembly: china
      ? { country: china.country, plant: china.plant, wmi: china.wmi, make: china.make ?? null, note: describeChinaAssembly(china) }
      : kazakhstan
        ? { country: kazakhstan.country, plant: kazakhstan.plant, wmi: kazakhstan.wmi, make: kazakhstan.make ?? null, note: describeKazakhstanAssembly(kazakhstan) }
        : null,
    /** Варианты мотора из справочника КНР: выбран автоматически или ждёт выбора менеджера. */
    chinaModel: chinaChoice,
    // Что о машине сказал сам декодер, без подсказок документа.
    //
    // Карточка машины намеренно предпочитает данные техпаспорта: американская
    // база знает машину своего рынка, а к нам приезжает другая модификация.
    // Но из-за этого объём из документа возвращался на экран под именем
    // заводского, и проверка расхождения там сравнивала паспортное значение
    // само с собой — сработать она не могла ни разу, а цифры в документе
    // переписаны человеком и расходятся с заводом регулярно: 2362 против 2632.
    // Отдаём то, что декодер прочитал сам, отдельным полем: подменять им
    // документ не надо, а показать расхождение менеджеру — надо.
    decoded: vehicle ? {
      engineDisplacementCc: vehicle.engineDisplacementCc,
      enginePowerKw: vehicle.enginePowerKw,
      confidence: vehicle.decodeConfidence,
    } : null,
    oilFilters: mergedServiceFilters.oil,
    serviceFilters: mergedServiceFilters,
    serviceFilterNotes: {
      ...filterFallbacks.serviceNotes,
      // Китайская сборка корейской марки: у европейских каталогов такой
      // модификации нет, а «похожий» мотор (1.6 вместо 1.5) — чужие фильтры.
      // Говорим это в каждой строке фильтров, где применимости нет.
      ...(china ? Object.fromEntries((["oil", "air", "cabin"] as const)
        .filter((category) => mergedServiceFilters[category].length === 0 || aiOemNotes[category])
        .map((category) => [category, [
          ...(filterFallbacks.serviceNotes[category] ?? []),
          aiOemNotes[category] ?? `Китайская сборка${china.plant ? ` (${china.plant})` : ""}: в каталогах этой модификации нет — подберите по OEM-номеру снятого фильтра (поле ниже) или по кроссу поставщика.`,
        ]])) : {}),
      // «Фильтр не найден» и «фильтра нет по конструкции» — разные ответы:
      // первый отправляет механика искать деталь, второго достаточно, чтобы
      // не искать вовсе.
      transmission: [
        ...filterFallbacks.serviceNotes.transmission,
        ...transmissionFilterNotes({
          make: resolvedVehicle?.make || initialMake,
          model: resolvedVehicle?.model || initialModel,
          year: Number(resolvedVehicle?.modelYear || resolvedYear) || undefined,
        }, mergedServiceFilters.transmission.length, oilResult.specifications),
        ...verifiedTransmissionNotes({
          make: resolvedVehicle?.make || initialMake,
          model: resolvedVehicle?.model || initialModel,
          year: Number(resolvedVehicle?.modelYear || resolvedYear) || undefined,
          engineDisplacementCc: resolvedVehicle?.engineDisplacementCc || undefined,
        }),
      ],
    },
    oilSpecifications: enrichedSpecifications,
    /** Второе мнение ИИ по китайской сборке: его номера и масло против подбора CRM, что совпало. */
    aiOpinion: aiRaw
      ? buildAiOpinion({
        status: aiRaw.timedOut && !aiRaw.candidates.length && !aiRaw.aiOil.length ? "unavailable" : aiRaw.candidates.length || aiRaw.aiOil.length ? "ok" : "empty",
        candidates: aiRaw.candidates,
        crossesByOem: aiRaw.crossesByOem,
        aiOil: aiRaw.aiOil,
        crmFilters: mergedServiceFilters,
        crmOil: enrichedSpecifications,
        note: aiRaw.timedOut && !aiRaw.candidates.length ? "ИИ не успел ответить за отведённое время — нажмите «Подобрать» ещё раз, ответ придёт из памяти." : "",
      })
      : null,
    sources: {
      asakashi: {
        ok: rawApplications.length > 0,
        url: "https://www.jsfilter.jp/catalogue",
        note: "Подбор фильтров носит справочный характер; применяемость нужно сверять перед установкой.",
        error: asakashi.status === "rejected"
          ? "Источник временно недоступен"
          : rawApplications.length ? null : "VIN-поиск источника не вернул применимость; выполнен резервный поиск по данным автомобиля",
      },
      nhtsa: {
        ok: nhtsa.status === "fulfilled" && Boolean(nhtsa.value),
        url: "https://vpic.nhtsa.dot.gov/api/",
        note: resolvedVehicle?.decodeConfidence === "warning"
          ? "VIN декодирован с предупреждением проверки контрольной цифры или неполноты данных; техпаспорт остаётся главным подтверждением."
          : "Открытый VIN-декодер NHTSA; WMI используется для отсечения чужой марки.",
      },
      oil: {
        ok: oilResult.specifications.length > 0,
        configured: oilResult.configured,
        provider: oilResult.activeProvider,
        providersUsed: oilResult.providersUsed,
        attempts: oilResult.attempts,
        note: "Объем, вязкость и OEM-допуск должны подтверждаться сервисной документацией для точного двигателя.",
      },
      filters: filterSources,
    },
  };
}
