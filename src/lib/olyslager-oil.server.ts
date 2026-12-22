import "server-only";

import type { OilLookupQuery, OilSpecification } from "@/lib/oil-provider-chain";
import { catalogModelCandidates } from "./model-aliases.ts";

/**
 * Публичный доступ к базе Olyslager (глобальный справочник «автомобиль →
 * жидкости → объёмы»): у подборщиков Motul и Castrol общий Olyslager-бэкенд
 * с ОДИНАКОВЫМИ идентификаторами марок/моделей/модификаций.
 *  - Motul Oil Advisor  — дерево brands→models→types и рекомендации со
 *    структурированными допусками (ACEA/API/OEM) и объёмами заправки;
 *  - Castrol Oil Selector — метаданные модификаций (см³, кВт, топливо, годы)
 *    для точного матчинга по тем же id.
 * Покрытие глобальное: USDM/JDM (Nissan 240SX) и свежие китайцы с гибридами
 * (BYD Seal U DM-i = Song Plus DM-i) проверены вживую.
 */

const MOTUL_BASE = "https://gateway-apim.motul.com/oil-advisor";
/**
 * Бизнес-юнит каталога Motul. Запрос был жёстко американским, а у США своё,
 * заметно более бедное дерево: 8,6 КБ списка марок против 26,6 КБ у
 * европейского, и рекомендации там американские — для Camry это 0W-16
 * вместо положенных нашему рынку 0W-20.
 *
 * Идентификаторы моделей и модификаций привязаны к бизнес-юниту, поэтому в
 * пределах одного поиска он должен быть один и тот же.
 */
const MOTUL_BU_BY_MARKET: Record<string, string> = { usa: "USA", mex: "USA", eu: "EU", rus: "EU", asia: "EU" };
const motulQuery = (bu: string) => `BU=${bu}&locale=en-US`;
const motulBuForMarket = (market?: string) => MOTUL_BU_BY_MARKET[String(market ?? "").toLowerCase()] ?? "EU";
const CASTROL_BASE = "https://www.castrol.com/castrol-global-oil-selector-maps/api/oil-selector-experience-api/api/v1";
const REQUEST_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 24 * 60 * 60_000;

type MotulBrand = { id: string; name: string };
type MotulModel = { id: string; name: string };
type CastrolType = {
  id: number;
  type: string;
  yearFrom?: number;
  yearTo?: number;
  code?: string;
  fuel?: string;
  driveType?: string;
  cylinderCC?: number;
  powers?: { kw?: number; hp?: number };
};
type MotulProduct = {
  name?: string;
  emg?: string;
  details?: { normalizedData?: Record<string, { value?: string } | undefined> };
};
type MotulComponent = {
  category?: { name?: string; code?: string };
  capacities?: Array<{ label?: string }>;
  recommendations?: Array<{
    conditions?: { usage?: string; mileage?: string };
    products?: MotulProduct[];
  }>;
};

type Timed<T> = { value: T; expiresAt: number };
const jsonCache = new Map<string, Timed<unknown>>();

function cached(key: string) {
  const hit = jsonCache.get(key);
  if (!hit || hit.expiresAt <= Date.now()) {
    jsonCache.delete(key);
    return undefined;
  }
  return hit.value;
}

function remember<T>(key: string, value: T) {
  if (jsonCache.size > 1200) jsonCache.delete(jsonCache.keys().next().value as string);
  jsonCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

async function fetchJson(url: string, headers: Record<string, string> = {}) {
  const key = JSON.stringify({ url, headers });
  const hit = cached(key);
  if (hit !== undefined) return hit;
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "NNN-SERVICE/0.1 (+oil selection; Kazakhstan)", ...headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Olyslager: HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) throw new Error("Olyslager: ожидался JSON");
  return remember(key, await response.json());
}

const words = (value: string) => value.toUpperCase().replace(/[^A-ZА-ЯЁ0-9]+/g, " ").trim().split(/\s+/).filter((item) => item.length > 1);
const compact = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "");

/** «240SX, S13 (1988 - 1994)» / «Han (2022 - )» → base + кузова + годы. */
function parseModelName(name: string) {
  const years = name.match(/\((\d{4})\s*-\s*(\d{4})?\s*\)\s*$/);
  const withoutYears = name.replace(/\(\d{4}\s*-\s*(?:\d{4})?\s*\)\s*$/, "").replace(/,\s*$/, "").trim();
  const [base, ...codes] = withoutYears.split(",").map((item) => item.trim()).filter(Boolean);
  return {
    base: base ?? withoutYears,
    codes,
    yearFrom: years ? Number(years[1]) : null,
    yearTo: years?.[2] ? Number(years[2]) : years ? new Date().getFullYear() : null,
    // «(1998 - )» — выпуск не закончен. Верхняя граница выше подставлена
    // текущим годом, и по ней такая модель накрывает любой свежий год: у
    // иранского Peugeot 206 это делало его донором для 3008 2019 года.
    openEnded: Boolean(years && !years[2]),
  };
}

async function motulBrands(bu: string): Promise<MotulBrand[]> {
  const payload = await fetchJson(`${MOTUL_BASE}/vehicle-brands?${motulQuery(bu)}&categoryId=CAR`) as { brands?: MotulBrand[] };
  return payload.brands ?? [];
}

async function motulModels(brandId: string, bu: string): Promise<MotulModel[]> {
  const payload = await fetchJson(`${MOTUL_BASE}/vehicle-models?${motulQuery(bu)}&vehicleBrandId=${encodeURIComponent(brandId)}`) as { models?: MotulModel[] };
  return payload.models ?? [];
}

async function castrolTypes(modelId: string): Promise<CastrolType[]> {
  // countryCode = рынок наличия машины: GBR отдаёт глобальный каталог с
  // полными метаданными (включая китайцев и гибриды), USA добирает USDM.
  // KAZ отвечает, но с урезанными полями — не используется.
  for (const countryCode of ["GBR", "USA"]) {
    const payload = await fetchJson(
      `${CASTROL_BASE}/vehicleSearch?modelId=${encodeURIComponent(modelId)}`,
      { countryCode, languageCode: "ENG" },
    ).catch(() => null) as CastrolType[] | { types?: CastrolType[] } | null;
    const types = Array.isArray(payload) ? payload : payload?.types ?? [];
    if (types.length) return types;
  }
  return [];
}

async function motulRecommendation(typeId: string | number, bu = "EU") {
  const payload = await fetchJson(`${MOTUL_BASE}/recommendations?${motulQuery(bu)}&vehicleTypeId=${encodeURIComponent(String(typeId))}`) as {
    vehicle?: { type?: string; brand?: string; model?: string; startYear?: string; endYear?: string; components?: MotulComponent[] };
  };
  return payload.vehicle ?? null;
}

/**
 * Модификации у самого Motul.
 *
 * Дерево марок и моделей берётся у Motul, а модификации — у Castrol: у него
 * богаче метаданные (объём, мощность, топливо). Но идентификаторы рыночных
 * веток Motul Castrol знает не все — российские модели он не находит вовсе и
 * отвечает пустотой. Из-за этого ветка «Toyota (RUS)» с нужными Camry XV70
 * молча выбрасывалась, и подбор падал на американскую версию с её 0W-16.
 *
 * Здесь модификации спрашиваются у Motul: метаданных меньше — только имя и
 * годы из него, — но это лучше, чем чужой рынок.
 */
async function motulTypes(modelId: string, bu: string): Promise<CastrolType[]> {
  const payload = await fetchJson(`${MOTUL_BASE}/vehicle-types?${motulQuery(bu)}&vehicleModelId=${encodeURIComponent(modelId)}`)
    .catch(() => null) as { types?: Array<{ id?: string | number; name?: string }> } | null;
  return (payload?.types ?? []).map((type) => {
    const name = String(type.name ?? "");
    // «Camry 2.5 D-4S (2019 - )» — годы и литраж вытаскиваются из имени.
    const years = name.match(/\((\d{4})\s*-\s*(\d{4})?/);
    const litres = name.match(/(?:^|[^\d.])(\d[.,]\d)(?!\d)/);
    return {
      id: Number(type.id) || 0,
      type: name.replace(/\s*\([^)]*\)/g, " ").trim(),
      yearFrom: years ? Number(years[1]) : undefined,
      yearTo: years && years[2] ? Number(years[2]) : undefined,
      // Топливо у Motul отдельным полем не приходит, зато оно написано в самом
      // названии модификации. Без него дизель и бензин одного литража шли
      // вровень: Hyundai Accent 2014 доставался 1.6 CRDi, у которого моторной
      // строки в каталоге нет, и машина оставалась вообще без масла.
      // Немцы пишут дизель одной буквой в индексе: 730d, 320d, xDrive30d,
      // «GLE 400 d», «Sprinter 316 CDI». Общие маркеры вроде TDI её не ловят,
      // и топливо оставалось неизвестным: бензиновый BMW 730i получал карту
      // дизельного 730d — вязкость и заправочный объём от другого мотора.
      // Бензиновые индексы тех же марок кончаются на «i» и под правило не
      // подпадают.
      fuel: /\b(?:CRDI?|TDI|HDI|DCI|D-?4D|BLUEHDI|JTD|CDTI|TDCI|DIESEL|DI-?D|TD)\b/i.test(name)
        || /\b\d{2,3}\s?d\b/i.test(name) ? "Diesel"
        : /\b(?:CVVT|D-CVVT|MPI|GDI|T-GDI|VVT-?I|VTEC|TSI|TFSI|THP|VTI|PURETECH|PETROL|MIVEC|SKYACTIV-?G)\b/i.test(name)
        || /\b\d{2,3}\s?i\b/i.test(name) ? "Gasoline"
        : undefined,
      cylinderCC: litres ? Math.round(Number(litres[1].replace(",", ".")) * 1000) : undefined,
    } as CastrolType;
  }).filter((type) => type.id > 0);
}

function scoreType(type: CastrolType, query: OilLookupQuery) {
  let score = 0;
  const year = Number(query.modelYear);
  if (year && type.yearFrom) {
    // yearTo: null — модификация ещё в производстве (открытый диапазон).
    if (year >= type.yearFrom && (!type.yearTo || year <= type.yearTo)) score += 120;
    else {
      // Границы годов в каталогах масла и в каталоге модификаций расходятся:
      // рестайлинг, другой рынок, дата первой продажи вместо начала выпуска.
      // Небольшой выход за диапазон — это штраф, а не выбывание: иначе модель
      // теряется целиком, хотя мотор у неё тот же.
      const gap = year < type.yearFrom ? type.yearFrom - year : year - (type.yearTo ?? year);
      if (gap > 2) return -1000;
      score -= 40 * gap;
    }
  }
  // Чистый электромобиль не подходит, когда клиент описал ДВС.
  if (/^electric$/i.test(type.fuel ?? "") && (query.fuelType || Number(query.engineDisplacementCc) >= 500)) return -1000;
  const expectedCc = Number(query.engineDisplacementCc);
  if (expectedCc >= 500 && type.cylinderCC) {
    const tolerance = Math.max(60, expectedCc * 0.04);
    if (Math.abs(type.cylinderCC - expectedCc) <= tolerance) score += 130;
    else score -= 320;
  }
  const expectedKw = Number(query.enginePowerKw);
  if (expectedKw > 0 && type.powers?.kw) {
    const difference = Math.abs(type.powers.kw - expectedKw);
    if (difference <= 5) score += 150;
    else if (difference <= 15) score += 60;
    else if (difference >= Math.max(25, expectedKw * 0.2)) score -= 120;
  }
  const offeredFuel = /diesel/i.test(type.fuel ?? "") ? "diesel"
    : /gasoline|petrol/i.test(type.fuel ?? "") ? "gasoline" : "";
  // Топливо часто написано в самом названии машины, которое ввёл менеджер:
  // «730i» — бензин, «320d» — дизель. Без этого бензиновый BMW 730i получал
  // карту дизельного 730d: вязкость и заправочный объём от чужого мотора.
  const askedName = [query.model, query.trim].filter(Boolean).join(" ");
  const impliedFuel = query.fuelType
    ?? (/\b\d{2,3}\s?d\b|\b(?:TDI|CRDI?|HDI|DCI|CDI|BLUEHDI|TDCI|CDTI|JTD)\b/i.test(askedName) ? "diesel" as const
      : /\b\d{2,3}\s?i\b|\b(?:TSI|TFSI|GDI|MPI|VTEC|THP|PURETECH)\b/i.test(askedName) ? "gasoline" as const
      : undefined);
  if (impliedFuel && offeredFuel) {
    score += offeredFuel === impliedFuel ? 120 : -350;
  } else if (offeredFuel === "diesel") {
    // Топливо не назвали. Дизельная и бензиновая модификации одного литража
    // шли вровень, и выигрывала та, что стоит в каталоге раньше: Hyundai
    // Accent 2014 доставался дизельный 1.6 CRDi, у которого моторной строки
    // в каталоге нет вовсе — машина оставалась без масла при живом бензине
    // под капотом. Дизель здесь исключение и должен называться явно: в
    // Казахстане на легковых он редок, а признаки его (CRDi, TDI, HDi в
    // комплектации или коде мотора) подбор распознаёт заранее.
    score -= 60;
  }
  // Гибрид и чистый бензин иначе вечно в ничьей (Camry 2.5 vs 2.5 Hybrid):
  // признак гибрида берётся из комплектации/модели запроса.
  const offeredHybrid = /hybrid|electric/i.test(type.fuel ?? "") && !/^electric$/i.test(type.fuel ?? "");
  const requestedHybrid = /hybrid|phev|hev\b|dm-?i/i.test([query.trim, query.model].filter(Boolean).join(" "));
  if (offeredHybrid !== requestedHybrid) score -= 80;
  else if (offeredHybrid && requestedHybrid) score += 60;
  for (const code of query.engineCodes ?? []) {
    if (code && type.code && compact(type.code).includes(compact(code))) score += 160;
  }
  if (query.trim && compact(type.type).includes(compact(query.trim))) score += 90;
  if (query.driveType && type.driveType) {
    const requested = /awd|4wd|4x4|xdrive/i.test(query.driveType) ? "awd" : /rwd|4x2/i.test(query.driveType) ? "rwd" : /fwd/i.test(query.driveType) ? "fwd" : "";
    if (requested && requested === type.driveType.toLowerCase()) score += 60;
  }
  return score;
}

function productViscosity(name: string) {
  if (/\bCVT\b/i.test(name)) return "CVT";
  if (/\bDCT\b/i.test(name)) return "DCT";
  if (/\bATF\b/i.test(name)) return "ATF";
  return name.match(/\b(\d{1,2}W-?\d{2})\b/i)?.[1]?.toUpperCase().replace(/(\d)W(\d)/, "$1W-$2") ?? "";
}

/**
 * Веер вязкостей сужается до тех, что стоят рядом с основной.
 *
 * Подборщик отвечает списком продуктов, и в него попадают масла заметно гуще
 * рекомендованных: у Kia Sorento выходило «5W-30 / 5W-40 / 15W-50 / 5W-50»,
 * тогда как в заводской таблице Kia пятнадцати-пятидесяти нет вовсе. Такие
 * классы — для других условий и других моторов; на экране приёмки они читаются
 * как разрешённые, и механик может залить любой из них.
 *
 * Оставляем классы не гуще основного на одну ступень и не «зимнее» его больше
 * чем на пять единиц: 5W-30 и 5W-40 рядом, 15W-50 — уже другое масло.
 */
function narrowViscosities(viscosities: string[]): string[] {
  const parsed = viscosities.map((value) => {
    const match = value.match(/^(\d{1,2})W-(\d{2})$/);
    return match ? { value, winter: Number(match[1]), summer: Number(match[2]) } : { value, winter: NaN, summer: NaN };
  });
  const grades = parsed.filter((item) => Number.isFinite(item.summer));
  if (grades.length < 2) return viscosities;
  const minSummer = Math.min(...grades.map((item) => item.summer));
  const minWinter = Math.min(...grades.map((item) => item.winter));
  return parsed
    .filter((item) => !Number.isFinite(item.summer)
      || (item.summer <= minSummer + 10 && item.winter <= minWinter + 5))
    .map((item) => item.value);
}

function productStandards(product: MotulProduct) {
  const data = product.details?.normalizedData ?? {};
  const raw = [data.aceaStandards?.value, data.apiStandards?.value, data.approvals?.value, data.jasoStandards?.value]
    .filter((value): value is string => Boolean(value))
    .join(", ");
  return raw.split(/[,;]+/).map((item) => item.trim()).filter(Boolean)
    .filter((item, index, all) => all.indexOf(item) === index);
}

/**
 * Гоночные и специальные линейки подборщика.
 *
 * Каталог отвечает списком продуктов Motul, и вязкость собиралась склейкой их
 * SAE-классов. В список попадала линейка 300V — гоночное масло, — и менеджер
 * видел у Kia Sorento «5W-30 / 5W-40 / 15W-50 / 5W-50». Пятнадцати-пятидесяти
 * в заводской таблице Kia нет вовсе: это ассортимент магазина, а не допуск
 * производителя, и заливать такое в обычную машину нельзя.
 */
const RACING_PRODUCT = /\b(?:300V|COMPETITION|RACING|CIRCUIT|LE\s?MANS|POWER\s?RACE)\b/i;

/** Правдоподобный объём масла: литры на кубический сантиметр рабочего объёма. */
// Нижняя граница — под крупные атмосферники: у Kia Sorento 3.5 заводские
// 4,4 л на 3497 см³ дают 0,00126 л/см³.
const OIL_PER_CC_MIN = 0.0011;
const OIL_PER_CC_MAX = 0.0036;

/**
 * Заправочный объём из каталога — с проверкой на правдоподобие.
 *
 * Каталог отдаёт для одной машины несколько ёмкостей и не всегда ту, что нужна
 * при замене: у Kia Sportage 2.0 приходило «8,7-9,1 л» при заводских 4,0 —
 * двойной перелив, если механик поверит экрану. Числа вне разумного диапазона
 * на литр рабочего объёма отбрасываются: пустая графа безопаснее неверной,
 * а объём механик всё равно сверяет по щупу.
 */
function capacityLabel(component: MotulComponent, engineDisplacementCc?: number) {
  const labels = (component.capacities ?? []).map((item) => (item.label ?? "").trim()).filter(Boolean);
  const clean = (label: string) => label.replace(/^Capacity\s*/i, "").replace(/\bliter\b/gi, "л").trim();
  const cc = Number(engineDisplacementCc);
  if (!Number.isFinite(cc) || cc < 500) return clean(labels[0] ?? "");
  const measured = labels
    .map((label) => {
      // Из «8.7-9.1 liter» берём нижнюю границу: если и она невероятна, строка целиком не годится.
      const first = label.match(/(\d+[.,]?\d*)/);
      const litres = first ? Number(first[1].replace(",", ".")) : NaN;
      return { label, litres };
    })
    .filter((item) => Number.isFinite(item.litres)
      && item.litres >= cc * OIL_PER_CC_MIN && item.litres <= cc * OIL_PER_CC_MAX)
    // Каталог перечисляет для одной машины несколько ёмкостей — с фильтром,
    // без фильтра, объём сухого двигателя. Нужна самая маленькая: она
    // соответствует обычной замене. Недолив механик увидит на щупе и дольёт,
    // а перелитый литр вспенивается коленвалом и выдавливает сальники.
    .sort((left, right) => left.litres - right.litres);
  return clean(measured[0]?.label ?? "");
}

function isSupportedComponent(name: string) {
  return /^engine$/i.test(name) || /^(transmission|transaxle),/i.test(name);
}

function buildSpecifications(
  components: MotulComponent[],
  sourceUrl: string,
  matchedLabel: string,
  engineDisplacementCc?: number,
): OilSpecification[] {
  return components.filter((component) => isSupportedComponent(component.category?.name ?? "")).map((component) => {
    const name = component.category?.name ?? "";
    const system: "engine" | "transmission" = /^engine$/i.test(name) ? "engine" : "transmission";
    const recommendations = component.recommendations ?? [];
    const normalOnly = recommendations.filter((item) => !item.conditions?.usage || /normal/i.test(item.conditions.usage));
    // Некоторые машины размечены только Severe/Flexible — это не повод
    // оставить двигатель без вязкости.
    const normal = normalOnly.length ? normalOnly : recommendations;
    const lowMileage = normal.find((item) => (item.conditions?.mileage ?? "").startsWith("-")) ?? normal[0];
    const highMileage = normal.find((item) => (item.conditions?.mileage ?? "").startsWith("+"));
    // Гоночные линейки в подбор не идут: их вязкости не значатся в допусках завода.
    const usable = (product: MotulProduct) => Boolean(product.name)
      && !/products not found/i.test(product.name ?? "")
      && !RACING_PRODUCT.test(product.name ?? "");
    const products = (lowMileage?.products ?? []).filter(usable);
    const viscosities = narrowViscosities(products.map((product) => productViscosity(product.name ?? "")).filter(Boolean)
      .filter((item, index, all) => all.indexOf(item) === index));
    const highViscosities = narrowViscosities((highMileage?.products ?? []).filter(usable)
      .map((product) => productViscosity(product.name ?? "")).filter(Boolean)
      .filter((item, index, all) => all.indexOf(item) === index));
    const highDiffers = highViscosities.length > 0 && JSON.stringify(highViscosities) !== JSON.stringify(viscosities);
    const approvals = products.flatMap(productStandards).filter((item, index, all) => all.indexOf(item) === index).slice(0, 12);
    return {
      component: system === "engine" ? "Двигатель" : name,
      system,
      variantCode: system === "transmission" ? (component.category?.code || name) : undefined,
      transmissionType: system === "transmission"
        ? (/manual/i.test(name) ? "manual" as const : "automatic" as const)
        : undefined,
      viscosity: viscosities.join(" / "),
      approvals,
      capacity: capacityLabel(component, engineDisplacementCc),
      note: [
        matchedLabel,
        highDiffers ? `При пробеге 150 000+ км Olyslager допускает: ${highViscosities.join(" / ")}` : "",
      ].filter(Boolean).join(" · "),
      source: "Olyslager (Motul Oil Advisor)",
      sourceUrl,
      referenceProducts: products.slice(0, 6).map((product) => ({
        code: product.emg ?? "",
        name: product.name ?? "",
        viscosity: productViscosity(product.name ?? ""),
        standards: productStandards(product),
      })),
    } satisfies OilSpecification;
  }).filter((specification) => specification.viscosity || specification.capacity);
}

/**
 * Матч имени модели по границам токенов: «3» находит «3, BM/BN (2013-2019)»
 * и не находит «CX-3»; «CX-3» не цепляет «CX-30»/«CX-5» — substring-матч
 * приводил к чужим объёмам заправки у соседних моделей.
 */
function modelNameMatches(candidateName: string, requestedModel: string) {
  const tokens = (value: string) => value.toUpperCase().replace(/[^A-ZА-ЯЁ0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const base = tokens(candidateName.split(/[,(]/)[0]);
  const wanted = tokens(requestedModel);
  if (!base.length || !wanted.length) return false;
  for (let index = 0; index < Math.min(base.length, wanted.length); index += 1) {
    if (base[index] !== wanted[index]) return false;
  }
  return true;
}

/**
 * Вес рыночной ветки бренда. Для Казахстана ближе всего российская
 * спецификация: те же машины, тот же климат, те же интервалы.
 */
function marketRank(brandName: string, market?: string): number {
  const name = brandName.toUpperCase();
  const american = /\(USA|\(CAN|USA \/ CAN/.test(name);
  if (String(market ?? "").toLowerCase() === "usa" || String(market ?? "").toLowerCase() === "mex") {
    return american ? 0 : 3;
  }
  if (/\(RUS\)/.test(name)) return 0;
  if (/\(EU\)/.test(name)) return 1;
  if (/\(TUR\)|\(MEA\)|\(ASIA\)|\(JAP\)/.test(name)) return 2;
  if (american) return 4;
  return 3;
}

/**
 * Каталог по рынку машины, с запасным заходом в американское дерево.
 *
 * У каждого бизнес-юнита Motul своё дерево моделей: европейское втрое
 * богаче американского, зато американский импорт (Odyssey RA6, 240SX)
 * встречается только в американском. Поэтому сначала спрашиваем рынок
 * машины, и лишь при пустом ответе — США.
 */
export async function lookupOlyslagerOil(query: OilLookupQuery): Promise<OilSpecification[]> {
  const bu = motulBuForMarket(query.market);
  const primary = await lookupOlyslagerOilForBu(query, bu);
  if (primary.specifications.length || bu === "USA") return primary.specifications;
  // В американское дерево уходим, только когда своё не знает такой модели.
  // Если модель на своём рынке есть, а модификация не выбралась, американская
  // ветка не поможет и навредит: у Camry она отвечает 0W-16 вместо 0W-20,
  // положенных нашему рынку.
  if (primary.modelFound) return [];
  return (await lookupOlyslagerOilForBu(query, "USA")).specifications;
}

/** Пусто с пометкой, нашлась ли вообще такая модель на этом рынке. */
type BuLookupResult = { specifications: OilSpecification[]; modelFound: boolean };

async function lookupOlyslagerOilForBu(query: OilLookupQuery, bu: string): Promise<BuLookupResult> {
  const makeWords = words(query.make ?? "");
  if (!makeWords.length || !(query.model ?? "").trim()) return { specifications: [], modelFound: false };

  const brands = (await motulBrands(bu))
    .filter((brand) => makeWords.every((word) => brand.name.toUpperCase().includes(word)))
    // Каталог держит марку несколькими рыночными ветками: «Toyota (RUS)»,
    // «Toyota (EU)», «Toyota (USA / CAN)». Машины Казахстана — это почти
    // всегда российская или европейская спецификация, а американская ветка
    // даёт свои рекомендации: у Camry это 0W-16 вместо 0W-20. Раньше вперёд
    // выносились только записи (EU), и там, где европейской версии модели
    // нет вовсе — а Camry в Европе не продавалась пятнадцать лет, — выбор
    // молча падал на американскую.
    .sort((left, right) => marketRank(left.name, query.market) - marketRank(right.name, query.market))
    .slice(0, 6);
  if (!brands.length) return { specifications: [], modelFound: false };

  const requestedYear = Number(query.modelYear);
  // Каталог держит одну и ту же машину под именем своего рынка: Solaris — под
  // «Accent», Cerato — под «Forte», Grandeur — под «Azera». Раньше синонимы
  // знал только подбор фильтров, и Hyundai Accent 2014 оставался без масла,
  // хотя те же данные лежали в каталоге под именем Solaris.
  const modelNames = catalogModelCandidates(query.make ?? "", query.model ?? "");
  const models = (await Promise.all(brands.map(async (brand) => {
    const list = await motulModels(brand.id, bu).catch(() => []);
    return list
      .filter((model) => modelNames.some((name) => modelNameMatches(model.name, name)))
      .map((model) => ({ ...model, parsed: parseModelName(model.name), brand }));
  }))).flat()
    .filter((model) => !requestedYear || !model.parsed.yearFrom
      || (requestedYear >= model.parsed.yearFrom - 1 && (!model.parsed.yearTo || requestedYear <= model.parsed.yearTo + 1)))
    .slice(0, 4);
  // Модели нет в каталоге (Allion, Alphard, Aurion, Caldina — японский и
  // австралийский рынок), но двигатель у неё тот же, что у знакомой каталогу
  // модели той же марки. Масло определяется двигателем, поэтому ищем донора
  // по объёму, мощности и году — с явной пометкой, откуда данные.
  if (!models.length) return { specifications: await lookupByEngineTwin(brands, query, bu), modelFound: false };

  const scored = (await Promise.all(models.map(async (model) => {
    const fromCastrol = await castrolTypes(model.id).catch(() => [] as CastrolType[]);
    const types = fromCastrol.length ? fromCastrol : await motulTypes(model.id, bu).catch(() => [] as CastrolType[]);
    return types.map((type) => ({ type, model, score: scoreType(type, query) }));
  }))).flat()
    .filter((item) => item.score > -500)
    .sort((left, right) => right.score - left.score);
  // Модель в каталоге есть, а нужной модификации в ней нет. Донора по чужой
  // модели здесь искать нельзя: у Peugeot 3008 2019 года так подбиралось
  // масло от иранского 206 — 15W-50 вместо 5W-30, потому что у 206 совпал
  // литраж. Пустой ответ уводит подбор дальше по цепочке — в RAVENOL и в
  // справочник по коду двигателя, — и это честнее чужой рекомендации.
  // Донор остаётся только для случая, когда модели нет в каталоге вовсе.
  if (!scored.length) return { specifications: await lookupByEngineTwin(brands, query, bu, "same-model"), modelFound: true };

  const top = scored[0];
  const next = scored[1];
  // Достаточная уверенность: единственный кандидат с подтверждённым годом,
  // либо лидер с совпавшим признаком двигателя и заметным отрывом, либо
  // одинаковый мотор в разных оформлениях (2WD/AWD).
  const confident = (!next && top.score >= 100)
    || (top.score >= 180 && (!next || top.score - next.score >= 40 || sameEngineSignature(top.type, next.type)));
  // Кандидаты есть, но уверенно выбрать нельзя — два разных мотора с близким
  // счётом. Донор по чужой модели тут не спасает, а вредит: у Peugeot 3008
  // 2019 года модификации 1.6 THP кончились на 2018-м, уверенности не
  // хватило, и подбор уходил к иранскому Peugeot 206 с его 15W-50 вместо
  // положенных 5W-30. Пустой ответ уводит дальше по цепочке — в RAVENOL и в
  // справочник по коду двигателя, где данные привязаны к мотору, а не к
  // совпавшему литражу чужой машины.
  if (!confident) return { specifications: await lookupByEngineTwin(brands, query, bu, "same-model"), modelFound: true };

  // Каталог знает не все жидкости для каждой модификации: у части строк есть
  // только коробка. Раньше брался лидер и на этом всё — Hyundai Accent 2014
  // получал три строки трансмиссии и ни одной моторной, то есть менеджер
  // видел «спецификация не найдена» на самой обычной машине. Проходим
  // несколько лучших кандидатов и берём первого, у кого масло для двигателя
  // есть; если такого нет — отдаём лучшее из найденного, чтобы данные по
  // коробке не пропали.
  const describe = (candidate: typeof top) => [
    candidate.type.type,
    candidate.type.cylinderCC ? `${candidate.type.cylinderCC} см³` : "",
    candidate.type.powers?.kw ? `${candidate.type.powers.kw} кВт` : "",
    candidate.type.yearFrom ? `${candidate.type.yearFrom}–${candidate.type.yearTo ?? "н.в."}` : "",
  ].filter(Boolean).join(" · ");

  let fallbackSpecifications: OilSpecification[] = [];
  for (const candidate of scored.slice(0, 6)) {
    // Дальше лидера идём только по модификациям того же литража той же модели
    // и года: это разные исполнения одного мотора, и у одного из них данные
    // по маслу в каталоге есть, а у другого — нет. Чужой мотор так подставить
    // нельзя, потому что объём проверяется.
    if (candidate !== top) {
      const topCc = Number(top.type.cylinderCC) || 0;
      const candidateCc = Number(candidate.type.cylinderCC) || 0;
      const sameDisplacement = topCc > 0 && candidateCc > 0
        && Math.abs(topCc - candidateCc) <= Math.max(60, topCc * 0.04);
      if (!sameDisplacement && !sameEngineSignature(candidate.type, top.type)) continue;
    }
    const found = await motulRecommendation(candidate.type.id, bu);
    if (!found?.components?.length) continue;
    const specifications = buildSpecifications(
      found.components,
      "https://www.motul.com/us/en-US/oil-advisor",
      [found.brand, found.model, describe(candidate)].filter(Boolean).join(" · "),
      Number(candidate.type.cylinderCC) || Number(query.engineDisplacementCc) || undefined,
    );
    if (specifications.some((specification) => specification.system === "engine")) {
      return { specifications, modelFound: true };
    }
    if (!fallbackSpecifications.length) fallbackSpecifications = specifications;
  }
  if (fallbackSpecifications.length) return { specifications: fallbackSpecifications, modelFound: true };

  const vehicle = await motulRecommendation(top.type.id, bu);
  if (!vehicle?.components?.length) return { specifications: await lookupByEngineTwin(brands, query, bu, "same-model"), modelFound: true };
  const matchedLabel = [
    vehicle.brand,
    vehicle.model,
    top.type.type,
    top.type.cylinderCC ? `${top.type.cylinderCC} см³` : "",
    top.type.powers?.kw ? `${top.type.powers.kw} кВт` : "",
    top.type.yearFrom ? `${top.type.yearFrom}–${top.type.yearTo ?? "н.в."}` : "",
  ].filter(Boolean).join(" · ");
  return {
    specifications: buildSpecifications(
      vehicle.components,
      "https://www.motul.com/us/en-US/oil-advisor",
      matchedLabel,
      Number(top.type.cylinderCC) || Number(query.engineDisplacementCc) || undefined,
    ),
    modelFound: true,
  };
}

/**
 * Донор по двигателю: перебирает модели марки в каталоге и ищет модификацию с
 * тем же мотором (объём ±2 %, мощность ±4 кВт, пересекающиеся годы, то же
 * топливо). Для JDM-моделей это единственный способ получить данные
 * производителя, не выдумывая допуск.
 */
/**
 * Насколько старой может быть модель-донор для машины с известным годом.
 * Двенадцать лет — примерно два поколения мотора: за этот срок требования
 * к маслу меняются полностью (с 15W-50 на 5W-30 и ниже).
 */
const MAX_DONOR_AGE_YEARS = 12;

async function lookupByEngineTwin(
  brands: Array<{ id: string; name: string }>,
  query: OilLookupQuery,
  bu = "EU",
  // Донор из чужой модели допустим, только когда своей модели в каталоге нет
  // вовсе (Allion, Alphard, Caldina — японский рынок). Если модель есть, а
  // подвела модификация, чужая машина с похожим литражом — плохой советчик:
  // так Peugeot 3008 получал масло от иранского 206. Донор той же модели с
  // соседнего рынка при этом остаётся: «Camry (RUS)» ← «Camry (EU)» — та же
  // машина, и это единственный способ не остаться вообще без данных.
  scope: "any-model" | "same-model" = "any-model",
): Promise<OilSpecification[]> {
  const requestedCc = Number(query.engineDisplacementCc);
  const requestedKw = Number(query.enginePowerKw);
  const requestedYear = Number(query.modelYear);
  // Без объёма двигателя доноров искать нельзя — совпадение будет случайным.
  if (!Number.isFinite(requestedCc) || requestedCc < 500) return [];

  const candidates: Array<{ type: CastrolType; modelName: string; score: number }> = [];
  const engineCodes = (query.engineCodes ?? []).map(compact).filter(Boolean);

  const consider = (type: CastrolType, modelName: string) => {
    const cc = Number(type.cylinderCC);
    if (!Number.isFinite(cc) || Math.abs(cc - requestedCc) > requestedCc * 0.02) return;
    if (query.fuelType && type.fuel && !new RegExp(query.fuelType === "diesel" ? "diesel" : "petrol|gasoline", "i").test(type.fuel)) return;
    // Один и тот же мотор в разных исполнениях отличается настройкой
    // (2AZ-FE 117/123/125 кВт), но масло у него одно, поэтому допуск по
    // мощности широкий — он лишь ранжирует кандидатов.
    const kw = Number(type.powers?.kw);
    if (Number.isFinite(requestedKw) && requestedKw > 0 && Number.isFinite(kw) && Math.abs(kw - requestedKw) > 12) return;
    let score = 100;
    if (Number.isFinite(kw) && Number.isFinite(requestedKw)) score += Math.max(0, 60 - Math.abs(kw - requestedKw) * 6);
    // Точное совпадение объёма и мощности у одной марки — это тот же мотор,
    // даже если годы выпуска модели-донора и японской версии разошлись.
    if (Math.abs(cc - requestedCc) <= requestedCc * 0.005
      && Number.isFinite(kw) && Number.isFinite(requestedKw) && Math.abs(kw - requestedKw) <= 3) score += 60;
    if (requestedYear && type.yearFrom && requestedYear >= type.yearFrom && (!type.yearTo || requestedYear <= type.yearTo)) score += 80;
    const typeCode = compact(type.code ?? "");
    if (typeCode && engineCodes.includes(typeCode)) score += 200;
    candidates.push({ type, modelName, score });
  };

  // Каталог блокирует шквал запросов, поэтому модели опрашиваются пачками с
  // ранним выходом: как только найден уверенный донор, перебор прекращается.
  const CHUNK = 6;
  const GOOD_ENOUGH = 240;
  for (const brand of brands.slice(0, 3)) {
    const list = await motulModels(brand.id, bu).catch(() => []);
    const nearby = list
      // «Своя модель» — это и её имена на других рынках: Solaris публикуется
      // как Accent, Cerato как Forte. Без синонимов Hyundai Accent не находил
      // собственные данные, лежащие в каталоге под именем Solaris.
      .filter((model) => scope === "any-model"
        || catalogModelCandidates(query.make ?? "", query.model ?? "").some((name) => modelNameMatches(model.name, name)))
      .map((model) => ({ model, parsed: parseModelName(model.name) }))
      // Донор — чужая модель, и единственное, что удерживает его в пределах
      // здравого смысла, — годы выпуска. Здесь было два прохода насквозь.
      // Модель без распознанных лет пролезала любая. И модель с открытым
      // диапазоном — тоже: иранский Peugeot 206 выпускается с 1998 года по
      // сей день, поэтому «206 (1998–)» формально накрывал 2019-й, и в
      // Peugeot 3008 уходило масло от 206 — 15W-50 вместо 5W-30. Мотор,
      // выпуск которого начался поколение назад, донором для новой машины
      // быть не может, даже если конвейер ещё жив.
      .filter(({ parsed }) => !requestedYear
        || (parsed.yearFrom && requestedYear >= parsed.yearFrom - 3
          && (parsed.openEnded
            ? requestedYear - parsed.yearFrom <= MAX_DONOR_AGE_YEARS
            : Boolean(parsed.yearTo) && requestedYear <= (parsed.yearTo as number) + 3)))
      .slice(0, 18);
    for (let index = 0; index < nearby.length; index += CHUNK) {
      const chunk = nearby.slice(index, index + CHUNK);
      const typeLists = await Promise.all(chunk.map(async ({ model }) => {
        const fromCastrol = await castrolTypes(model.id).catch(() => [] as CastrolType[]);
        const types = fromCastrol.length ? fromCastrol : await motulTypes(model.id, bu).catch(() => [] as CastrolType[]);
        return types.map((type) => ({ type, modelName: model.name }));
      }));
      for (const { type, modelName } of typeLists.flat()) consider(type, modelName);
      if (candidates.some((candidate) => candidate.score >= GOOD_ENOUGH)) break;
    }
    if (candidates.some((candidate) => candidate.score >= GOOD_ENOUGH)) break;
  }
  // Донор принимается, только если совпал год выпуска или код двигателя:
  // одного объёма и мощности мало — у разных поколений мотора бывают разные
  // требования к маслу, и подставить чужое хуже, чем не подставить ничего.
  const best = candidates.sort((left, right) => right.score - left.score)[0];
  if (!best || best.score < 180) return [];
  const vehicle = await motulRecommendation(best.type.id, bu);
  if (!vehicle?.components?.length) return [];
  const label = [vehicle.brand, vehicle.model, best.type.type,
    best.type.cylinderCC ? `${best.type.cylinderCC} см³` : "",
    best.type.powers?.kw ? `${best.type.powers.kw} кВт` : ""].filter(Boolean).join(" · ");
  return buildSpecifications(vehicle.components, "https://www.motul.com/us/en-US/oil-advisor", label,
    Number(best.type.cylinderCC) || Number(query.engineDisplacementCc) || undefined)
    .map((specification) => ({
      ...specification,
      // Объём картера привязан к машине, а не к мотору: тот же OM651 у
      // Mercedes Sprinter требует 11,5 л, а у A-Class — около семи. Донор
      // чужой модели приносил свою цифру, и в одиннадцатилитровый картер
      // залили бы семь — это масляное голодание. От чужой модели берём только
      // вязкость и допуски, объём остаётся пустым: механик определит по щупу.
      capacity: scope === "same-model" ? specification.capacity : "",
      // Когда донор — та же машина под именем другого рынка (Solaris ↔ Accent,
      // Cerato ↔ Forte), пугать менеджера «модели нет в каталоге» незачем:
      // данные её собственные, просто опубликованы под экспортным именем.
      note: [specification.note, scope === "same-model"
        ? `Каталог публикует эту машину как «${label}». Сверьте с руководством.`
        : `Модели «${query.model ?? ""}» нет в каталоге масла — вязкость взята по такому же двигателю (${label}), заправочный объём по донору не переносится: сверьте по руководству и щупу.`]
        .filter(Boolean).join(" "),
    }));
}

/** Одинаковый мотор в разных оформлениях (2WD/AWD и т.п.) — выбор безопасен. */
function sameEngineSignature(left: CastrolType, right: CastrolType) {
  if (!left.cylinderCC || !right.cylinderCC || left.cylinderCC !== right.cylinderCC) return false;
  if ((left.fuel ?? "") !== (right.fuel ?? "")) return false;
  const leftCode = compact(left.code ?? "");
  const rightCode = compact(right.code ?? "");
  if (leftCode && rightCode) return leftCode === rightCode;
  // Castrol часто отдаёт пустые коды: два «одинаковых» мотора без кодов
  // подтверждаются близкой мощностью, иначе это разные двигатели одного
  // объёма (атмо против турбо) и гадать нельзя.
  return Boolean(left.powers?.kw && right.powers?.kw && Math.abs(left.powers.kw - right.powers.kw) <= 5);
}
