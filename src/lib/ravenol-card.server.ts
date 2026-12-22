import "server-only";

import {
  catalogFluidType,
  formatLitres,
  parseLitres,
  publicCardProduct,
  publicRavenolCard,
  publicStandards,
  type RavenolCardCapacity,
  type RavenolCardInterval,
  type RavenolCardProduct,
  type RavenolCardUnit,
  type RavenolUnitKind,
  type RavenolVehicleCard,
} from "./ravenol-card.ts";

/**
 * Разбор ответа RAVENOL getTypeID2Recommendation в карточку машины.
 *
 * Здесь только чистые функции: сеть, кэш и страницы продуктов живут в
 * ravenol-oil.server.ts. Так разбор проверяется на сохранённых живых ответах
 * без интернета, а подборщик RAVENOL может сколько угодно менять скорость.
 *
 * Перевод осторожный: знакомые метки RAVENOL переводятся на русский, а
 * незнакомые остаются как есть. Выдуманный перевод хуже английского оригинала:
 * менеджер по нему решает, что и сколько лить.
 */

export type RavenolRawProduct = {
  code?: string;
  label?: string;
  fromDB?: false | {
    title?: string;
    name_enu?: string;
  };
};

export type RavenolRawComponent = {
  label?: string;
  code?: string;
  use?: Array<{
    label?: string;
    intervals?: Array<{ intervals?: string }>;
    products?: RavenolRawProduct[];
  }>;
  capacities?: Array<{ label?: string }>;
};

export type RavenolRecommendationPayload = {
  error?: boolean;
  response?: {
    brandrangee?: Array<{ components?: RavenolRawComponent[] }>;
    vehicle?: { type?: string; model?: string; make?: string; yearrange?: string; image?: string };
  };
};

/** Спецификации продуктов по коду RAVENOL: Map или обычный объект. */
export type RavenolProductStandards = ReadonlyMap<string, string[]> | Record<string, string[]>;

function clean(value: unknown) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function uniqueText(values: string[]) {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toUpperCase().replace(/\s+/g, " ").trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Страница модификации в подборщике RAVENOL — та же, что у рекомендаций масла. */
export function ravenolTypeUrl(typeId: string) {
  return `https://oilguide.ravenol.de/?lang=en&selectedType=${encodeURIComponent(typeId)}`;
}

export function ravenolComponents(payload: RavenolRecommendationPayload | null | undefined): RavenolRawComponent[] {
  return payload?.response?.brandrangee?.flatMap((range) => range.components ?? []) ?? [];
}

/**
 * Вязкость SAE из названия продукта: «0W-20», «75W-140», «75W», «90».
 * Только класс SAE — «ATF T-WS» вязкостью не считается, это тип жидкости.
 */
export function ravenolSaeGrade(name: string): string {
  const text = String(name ?? "");
  const multi = text.match(/\b(\d{1,2})\s*W\s*-?\s*(\d{1,3})\b/i);
  if (multi) return `${multi[1]}W-${multi[2]}`;
  const winter = text.match(/\bSAE\s*(\d{1,2})\s*W\b/i);
  if (winter) return `${winter[1]}W`;
  // Односезонные трансмиссионные: «Getriebeöl EPX SAE 90».
  const mono = text.match(/\bSAE\s*(\d{2,3})\b/i);
  if (mono) return mono[1];
  return "";
}

/**
 * Тип жидкости немоторного узла по названию продукта RAVENOL: «DOT 4»,
 * «ATF Toyota WS», «Антифриз C12+», «PSF» — без марки и названия линейки.
 * Разбор общий с экраном: см. catalogFluidType в ravenol-card.ts.
 */
export function ravenolFluidType(name: string): string {
  return catalogFluidType(name);
}

type ComponentClass = { kind: RavenolUnitKind; title: string };

/** «Differential, rear, with differential lock» → «rear, with differential lock» (с исходным регистром). */
function componentQualifier(label: string) {
  const index = label.indexOf(",");
  return index < 0 ? "" : label.slice(index + 1).trim();
}

/** Узел по метке RAVENOL: вид и русское название. */
export function classifyRavenolComponent(label: string, code = ""): ComponentClass {
  const text = clean(label);
  const lower = text.toLowerCase();
  const head = lower.split(",")[0].trim();
  const qualifier = componentQualifier(text);
  const qualifierLower = qualifier.toLowerCase();

  if (/^engine\b/.test(head)) return { kind: "engine", title: "Двигатель" };

  if (/^(transmission|transaxle|gearbox)\b/.test(head)) {
    // Код тоже читается: у VW «Transaxle, semi-automatic» с кодом «DSG 7/1»,
    // у Nissan вариатор иногда подписан только кодом «K-CVT».
    const scope = `${qualifierLower} ${clean(code).toLowerCase()}`;
    let title = /semi-?automatic|\bdsg\b|\bdct\b|dual[ -]clutch/.test(scope) ? "Робот"
      : /\bcvt\b/.test(scope) ? "Вариатор"
      : /automatic/.test(qualifierLower) ? "АКПП"
      : /manual/.test(qualifierLower) ? "МКПП"
      : "Коробка передач";
    if (/transfer/.test(qualifierLower)) title += " + раздатка";
    return { kind: "transmission", title };
  }

  if (/^(differential|axle|final drive|front axle|rear axle)\b/.test(head)) {
    const scope = `${head} ${qualifierLower}`;
    const title = /\bfront\b/.test(scope) ? "Мост передний"
      : /\brear\b/.test(scope) ? "Мост задний"
      : /\bcent(?:er|re|ral)\b/.test(scope) ? "Межосевой дифференциал"
      : /from automatic/.test(scope) ? "Дифференциал АКПП"
      : /from manual/.test(scope) ? "Дифференциал МКПП"
      : "Дифференциал";
    const extras = [
      /differential lock|locking/.test(qualifierLower) ? "с блокировкой" : "",
      /limited[ -]slip|\blsd\b/.test(qualifierLower) ? "самоблок" : "",
    ].filter(Boolean);
    return { kind: "axle", title: extras.length ? `${title} (${extras.join(", ")})` : title };
  }

  if (/^transfer/.test(head)) {
    const extra = /full[- ]time/.test(qualifierLower) ? "постоянный полный привод"
      : /part[- ]time/.test(qualifierLower) ? "подключаемый полный привод"
      : "";
    return { kind: "transfer", title: extra ? `Раздатка (${extra})` : "Раздатка" };
  }

  if (/power steering/.test(lower)) return { kind: "steering", title: "ГУР" };
  if (/steering/.test(lower)) return { kind: "steering", title: "Рулевой механизм" };

  const abs = /\babs\b/.test(lower) ? " (с ABS)" : "";
  if (/brake\s*\/\s*clutch|clutch\s*\/\s*brake/.test(lower)) return { kind: "brake", title: `Тормоза и сцепление${abs}` };
  if (/brake/.test(lower)) return { kind: "brake", title: `Тормозная система${abs}` };
  if (/clutch/.test(lower)) return { kind: "brake", title: "Сцепление (гидравлика)" };

  if (/cooling|coolant|radiator/.test(lower)) {
    return { kind: "coolant", title: qualifier ? `Охлаждение (${translateQualifier(qualifier)})` : "Охлаждение" };
  }

  if (/air ?conditioning compressor/.test(lower)) return { kind: "other", title: "Компрессор кондиционера" };
  if (/air ?conditioning/.test(lower)) return { kind: "other", title: "Кондиционер" };
  if (/grease/.test(lower)) return { kind: "other", title: "Точки смазки" };
  if (/washer|windscreen/.test(lower)) return { kind: "other", title: "Омыватель" };
  if (/hydraulic system|central hydraulic/.test(lower)) return { kind: "other", title: "Гидравлическая система" };
  if (/wheel hub/.test(lower)) return { kind: "other", title: "Ступицы" };
  return { kind: "other", title: text || "Узел" };
}

/**
 * Пояснение в скобках у объёма или узла: «with manual transmission» →
 * «с МКПП», «Automatic transmission + Front and rear heater» →
 * «АКПП + передний и задний отопитель». Если после перевода осталось
 * непонятное английское слово — возвращается оригинал целиком: полуперевод
 * читается хуже.
 */
const QUALIFIER_PHRASES: Array<[RegExp, string]> = [
  [/\bwith manual (?:transmission|transaxle)(?:\/transaxle)?\b/gi, "с МКПП"],
  [/\bwith automatic (?:transmission|transaxle)(?:\/transaxle)?\b/gi, "с АКПП"],
  [/\bwith CVT(?: transmission)?\b/gi, "с вариатором"],
  [/\bwith (?:DSG|DCT)(?: transmission)?\b/gi, "с роботом"],
  [/\bwithout (?:oil )?filter\b/gi, "без фильтра"],
  [/\b(?:with|incl\.?|including) (?:oil )?filter\b/gi, "с фильтром"],
  [/\bwith oil cooler\b/gi, "с маслоохладителем"],
  [/\bwith front and rear heater\b/gi, "с передним и задним отопителем"],
  [/\bwith rear heater\b/gi, "с задним отопителем"],
  [/\bwith front heater\b/gi, "с передним отопителем"],
  [/\bwith rear air ?conditioning\b/gi, "с задним кондиционером"],
  [/\bwith air ?conditioning\b/gi, "с кондиционером"],
  [/\bwith differential lock\b/gi, "с блокировкой"],
  [/\bautomatic (?:transmission|transaxle)(?:\/transaxle)?\b/gi, "АКПП"],
  [/\bmanual (?:transmission|transaxle)(?:\/transaxle)?\b/gi, "МКПП"],
  [/\bCVT(?: transmission)?\b/gi, "вариатор"],
  [/\bfront and rear heater\b/gi, "передний и задний отопитель"],
  [/\bfront heater\b/gi, "передний отопитель"],
  [/\brear heater\b/gi, "задний отопитель"],
  [/\bheater\b/gi, "отопитель"],
  [/\brear air ?conditioning\b/gi, "задний кондиционер"],
  [/\bair ?conditioning\b/gi, "кондиционер"],
  [/\boil cooler\b/gi, "маслоохладитель"],
  [/\boil filter\b/gi, "масляный фильтр"],
  [/\bfilter\b/gi, "фильтр"],
  [/\bdifferential lock\b/gi, "блокировка дифференциала"],
  [/\btransfer ?(?:box|case)\b/gi, "раздатка"],
  [/\s*&\s*|\s+and\s+/gi, " и "],
];

/** Латиница, которую переводить не нужно: так пишут и по-русски. */
const KEPT_LATIN = /\b(?:ABS|ESP|DSG|DCT|AWD|4WD|2WD|4x4|4x2|ATF|DOT|LPG|CNG|min|max)\b/gi;

export function translateQualifier(qualifier: string): string {
  const original = clean(qualifier);
  if (!original) return "";
  let text = original;
  for (const [pattern, replacement] of QUALIFIER_PHRASES) text = text.replace(pattern, replacement);
  text = text.replace(/\s+/g, " ").trim();
  if (/[A-Za-z]{2,}/.test(text.replace(KEPT_LATIN, ""))) return original;
  return text;
}

const CAPACITY_PATTERN = /^(filter capacity|capacity)?\s*(\d+(?:[.,]\d+)?)(?:\s*-\s*(\d+(?:[.,]\d+)?))?\s*(liters?|litres?|ltr|l|ml|cm3|cm³|ccm|grams?|gr|g|kg)?\.?\s*(?:\((.*)\))?\s*$/i;

type CapacityRole = "service" | "dry" | "filter" | "plain" | "variant";
type ParsedCapacity = { capacity: RavenolCardCapacity; role: CapacityRole; withFilter: boolean };

function decimal(value: string) {
  return value.replace(".", ",");
}

function parseCapacity(raw: string): ParsedCapacity {
  const label = clean(raw);
  const match = label.match(CAPACITY_PATTERN);
  if (!match) {
    // «Between min and max.» — у ГУР и тормозов RAVENOL объёма не даёт.
    const text = /^between min(?:imum)? and max(?:imum)?\.?$/i.test(label) ? "Между min и max" : label;
    return { capacity: { label: "Объём", litres: null, text }, role: "variant", withFilter: false };
  }
  const [, prefix = "", from, to, unitRaw = "", qualifierRaw = ""] = match;
  const unit = unitRaw.toLowerCase();
  const qualifier = clean(qualifierRaw);
  const isVolume = !unit || /^l/.test(unit);
  const isMillilitres = unit === "ml" || unit === "cm3" || unit === "cm³" || unit === "ccm";
  const unitText = isVolume ? "л" : unit === "ml" ? "мл" : isMillilitres ? "см³" : unit === "kg" ? "кг" : "г";
  const low = parseLitres(from);
  const litres = low === null ? null : isVolume ? low : isMillilitres ? Math.round(low) / 1000 : null;
  const text = to
    ? `${decimal(from)}–${decimal(to)} ${unitText}`
    : isVolume && low !== null ? formatLitres(low) : `${decimal(from)} ${unitText}`;

  let role: CapacityRole;
  let labelRu: string;
  if (/filter/i.test(prefix)) {
    role = "filter";
    labelRu = "Фильтр";
  } else if (/service fill|drain and refill|refill/i.test(qualifier)) {
    role = "service";
    labelRu = "Сервисная заправка";
  } else if (/dry fill|initial fill|first fill|factory fill/i.test(qualifier)) {
    role = "dry";
    labelRu = "Сухая заправка";
  } else if (!qualifier) {
    role = "plain";
    labelRu = "Объём";
  } else {
    role = "variant";
    labelRu = `Объём (${translateQualifier(qualifier)})`;
  }
  const withFilter = role === "variant" && /(?:\+|\bwith\b|\bincl)[^)]*\bfilter\b/i.test(qualifier) && !/\bwithout\b/i.test(qualifier);
  return { capacity: { label: labelRu, litres, text }, role, withFilter };
}

/**
 * Что подставлять в литраж. Сервисная заправка (у Toyota — «Service fill»,
 * слив с заменой фильтра); у двигателя без неё — объём «с фильтром»
 * («+ filter & oil cooler» у Mitsubishi), затем просто объём. Сухая
 * заправка не подставляется никогда: после слива в узле остаётся масло, и
 * объём «на сухую» (9,9 л у АКПП A343F при сервисных 2,7) — это перелив.
 * Размер фильтра — не заправка.
 */
function serviceFillLitres(kind: RavenolUnitKind, parsed: ParsedCapacity[]) {
  const usable = parsed.filter((item) => item.capacity.litres !== null);
  const service = usable.find((item) => item.role === "service");
  const withFilter = kind === "engine" ? usable.find((item) => item.withFilter) : undefined;
  const plain = usable.find((item) => item.role === "plain");
  const variant = usable.find((item) => item.role === "variant");
  return (service ?? withFilter ?? plain ?? variant)?.capacity.litres ?? null;
}

const USE_LABELS: Array<[RegExp, string]> = [
  [/^normal$/i, "Обычные условия"],
  [/^severe$/i, "Тяжёлые условия"],
  [/^extreme$/i, "Экстремальные условия"],
  [/^first change(?: only)?$/i, "Первая замена"],
  [/^initial service$/i, "Первое ТО"],
  [/^initial service,\s*severe$/i, "Первое ТО, тяжёлые условия"],
];

export function translateUseLabel(label: string): string {
  const text = clean(label);
  return USE_LABELS.find(([pattern]) => pattern.test(text))?.[1] ?? text;
}

const INTERVAL_VERBS: Record<string, string> = {
  change: "Замена",
  replace: "Замена",
  renew: "Замена",
  check: "Проверка",
  inspect: "Проверка",
  clean: "Очистка",
  topup: "Долив",
  lubricate: "Смазка",
};

function groupThousands(value: number) {
  if (!Number.isInteger(value)) return String(value).replace(".", ",");
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function yearsWord(value: number) {
  if (!Number.isInteger(value)) return "года";
  const tens = value % 100;
  const ones = value % 10;
  if (tens >= 11 && tens <= 14) return "лет";
  if (ones === 1) return "год";
  if (ones >= 2 && ones <= 4) return "года";
  return "лет";
}

function translatePeriod(part: string): string {
  const match = part.match(/^(?:every\s+)?(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\s*(km|kilomet(?:er|re)s?|miles?|mi|months?|years?|operating hours|hours?|h)\.?$/i);
  if (!match) return "";
  // «10.000 km» по-немецки — это десять тысяч, а не десять.
  const digits = /^\d{1,3}(?:[.,]\d{3})+$/.test(match[1]) ? match[1].replace(/[.,]/g, "") : match[1].replace(",", ".");
  const value = Number(digits);
  if (!Number.isFinite(value)) return "";
  const unit = match[2].toLowerCase();
  const word = /^(km|kilomet)/.test(unit) ? "км"
    : /^(mile|mi$)/.test(unit) ? "миль"
    : /^month/.test(unit) ? "мес"
    : /^year/.test(unit) ? yearsWord(value)
    : "ч";
  return `${groupThousands(value)} ${word}`;
}

/** «Change 10000 km/ 6 months» → «Замена 10 000 км / 6 мес»; непонятное — как есть. */
export function translateRavenolInterval(raw: string): string {
  const text = clean(raw);
  const match = text.match(/^(change|replace|renew|check|inspect|clean|top[- ]?up|lubricate)\s+(.+)$/i);
  if (!match) return text;
  const verb = INTERVAL_VERBS[match[1].toLowerCase().replace(/[- ]/g, "")];
  const parts = match[2].replace(/^every\s+/i, "").split("/").map((part) => part.trim()).filter(Boolean);
  const periods = parts.map(translatePeriod);
  if (!verb || !periods.length || periods.some((period) => !period)) return text;
  return `${verb} ${periods.join(" / ")}`;
}

/** Картинка RAVENOL: голый base64 PNG → data URL; готовый data:image — как есть. */
export function ravenolImageDataUrl(image: unknown): string | null {
  const value = String(image ?? "").trim();
  if (!value) return null;
  if (value.startsWith("data:")) {
    return /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(value) ? value.replace(/\s+/g, "") : null;
  }
  const base64 = value.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const mime = base64.startsWith("/9j/") ? "image/jpeg"
    : base64.startsWith("R0lGOD") ? "image/gif"
    : base64.startsWith("UklGR") ? "image/webp"
    : "image/png";
  return `data:${mime};base64,${base64}`;
}

function formatYears(range: unknown) {
  const text = clean(range);
  const match = text.match(/^(\d{4})\s*-\s*(\d{4})?$/);
  if (!match) return text;
  return match[2] ? `${match[1]} - ${match[2]}` : `${match[1]} - н.в.`;
}

/** Продукты узла без дублей: у «Normal» и «Severe» списки обычно одинаковые. */
function componentProducts(component: RavenolRawComponent): RavenolRawProduct[] {
  const seen = new Set<string>();
  const result: RavenolRawProduct[] = [];
  for (const use of component.use ?? []) {
    for (const product of use.products ?? []) {
      const code = clean(product.code);
      const name = clean(product.label);
      // У кондиционера RAVENOL кладёт заглушку «Products not found» без кода.
      if (!code || !name || /^products? not found$/i.test(name) || seen.has(code)) continue;
      seen.add(code);
      result.push(product);
    }
  }
  return result;
}

/**
 * Продукты, чьи спецификации стоит подтянуть со страниц RAVENOL: двигатель и
 * коробка, первые `perUnit` по порядку RAVENOL. Остальным узлам спецификации
 * не нужны — там всё говорят тип жидкости и вязкость.
 */
export function ravenolStandardsProducts(payload: RavenolRecommendationPayload | null | undefined, perUnit = 4): RavenolRawProduct[] {
  const seen = new Set<string>();
  const result: RavenolRawProduct[] = [];
  for (const component of ravenolComponents(payload)) {
    const { kind } = classifyRavenolComponent(component.label ?? "", component.code ?? "");
    if (kind !== "engine" && kind !== "transmission") continue;
    for (const product of componentProducts(component).slice(0, perUnit)) {
      const code = clean(product.code);
      if (seen.has(code)) continue;
      seen.add(code);
      result.push(product);
    }
  }
  return result;
}

function standardsLookup(standards: RavenolProductStandards | undefined) {
  if (!standards) return () => [] as string[];
  if (standards instanceof Map) return (code: string) => standards.get(code) ?? [];
  const record = standards as Record<string, string[]>;
  return (code: string) => (Object.prototype.hasOwnProperty.call(record, code) ? record[code] ?? [] : []);
}

function buildUnit(component: RavenolRawComponent, standardsOf: (code: string) => string[]): RavenolCardUnit {
  const code = clean(component.code);
  const { kind, title } = classifyRavenolComponent(component.label ?? "", code);
  const parsed = (component.capacities ?? []).map((item) => clean(item.label)).filter(Boolean).map(parseCapacity);

  const intervals: RavenolCardInterval[] = [];
  const intervalKeys = new Set<string>();
  for (const use of component.use ?? []) {
    const useLabel = translateUseLabel(use.label ?? "");
    for (const item of use.intervals ?? []) {
      const raw = clean(item.intervals);
      if (!raw) continue;
      const interval = { use: useLabel, text: translateRavenolInterval(raw) };
      const key = `${interval.use}|${interval.text}`;
      if (intervalKeys.has(key)) continue;
      intervalKeys.add(key);
      intervals.push(interval);
    }
  }

  // Сырые продукты (с артикулом и названием линейки) нужны только здесь: по
  // артикулу берутся спецификации, по названию — вязкость и тип жидкости.
  const rawProducts: RavenolCardProduct[] = componentProducts(component).map((product) => {
    const productCode = clean(product.code);
    const name = clean(product.label);
    return {
      code: productCode,
      name,
      viscosity: ravenolSaeGrade(name),
      standards: publicStandards((standardsOf(productCode) ?? []).map(clean)),
    };
  });

  const fluidTypes = kind === "engine" ? [] : uniqueText([
    ...rawProducts.map((product) => ravenolFluidType(product.name)),
    // У кондиционера в коде узла — хладагент: «R-134a», «R-1234yf».
    ...(kind === "other" && /air ?conditioning system/i.test(component.label ?? "") && /^R-?\d{3,4}[a-z]{0,2}$/i.test(code) ? [code] : []),
  ]);

  return {
    kind,
    title,
    code,
    capacities: parsed.map((item) => item.capacity),
    serviceFillLitres: serviceFillLitres(kind, parsed),
    intervals,
    viscosities: uniqueText(rawProducts.map((product) => product.viscosity)),
    fluidTypes,
    // Наружу — без артикула и названия масла: «0W-20 моторное масло».
    products: rawProducts.map((product) => publicCardProduct(product, kind)),
    standards: uniqueText(rawProducts.flatMap((product) => product.standards)),
  };
}

/**
 * Карточка машины из сырого ответа getTypeID2Recommendation. `productStandards`
 * — спецификации со страниц продуктов по коду RAVENOL (для двигателя и
 * коробки); без них карточка всё равно полная, только standards пустые.
 * null — если RAVENOL ответил ошибкой или ответ не похож на рекомендацию.
 */
export function buildRavenolCard(
  payload: unknown,
  typeId: string,
  productStandards?: RavenolProductStandards,
): RavenolVehicleCard | null {
  const data = payload as RavenolRecommendationPayload | null | undefined;
  if (!data || typeof data !== "object" || data.error || !data.response || typeof data.response !== "object") return null;
  const vehicle = data.response.vehicle ?? {};
  const standardsOf = standardsLookup(productStandards);
  const units = ravenolComponents(data)
    .filter((component) => component && typeof component === "object" && clean(component.label))
    .map((component) => buildUnit(component, standardsOf));
  if (!units.length && !clean(vehicle.type) && !clean(vehicle.model)) return null;
  // Через publicRavenolCard — та же чистка, что у карточек из кэша: ни марки
  // каталога в тексте, ни ссылки на чужой сайт (ravenolTypeUrl — только для сервера).
  return publicRavenolCard({
    typeId,
    title: clean(vehicle.type),
    model: clean(vehicle.model) || clean(vehicle.make),
    years: formatYears(vehicle.yearrange),
    imageDataUrl: ravenolImageDataUrl(vehicle.image),
    units,
    sourceUrl: "",
  });
}
