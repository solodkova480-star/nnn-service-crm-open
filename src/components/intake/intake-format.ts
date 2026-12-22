import type { RavenolCardCapacity, RavenolCardUnit, RavenolVehicleCard } from "@/lib/ravenol-card";
import type { OilComparison } from "@/lib/catalog-compare";
import { BRAND_PATTERN, scrubBrand } from "../../lib/brand-scrub.ts";

/**
 * Чистые функции нового экрана приёмки: литраж в поле, поиск по каталогу масел,
 * клавиатура радио-групп, подписи карточки RAVENOL и фото фильтра.
 *
 * Здесь нет ни одного запрета. Владелец просил: масло и литраж решает
 * менеджер, допуски — только информация. Поэтому разбор литража не знает
 * никаких min/max (диапазон проверяет сервер), а сравнение с требованием
 * только красит подпись и считает «подходят», но ничего не прячет.
 *
 * Файл без JSX и без импортов значений — его гоняют node-тесты.
 */

/** Сколько масел показать сразу: дальше — «Показать все». */
export const OIL_LIST_LIMIT = 12;

/**
 * Целое без запятой больше этого — миллилитры, а не литры: так поле заполняли
 * раньше («4400»). То же правило, что у volumeInputToMl на стойке (200 л —
 * потолок сервиса); число здесь, а не импортом — файл гоняют node-тесты без
 * алиасов.
 */
const LITRES_AS_ML_ABOVE = 200;

/**
 * «4,4», «4.4», « 4,40 л» → 4.4; «4400» → 4.4 (миллилитры по-старому); пусто
 * или мусор → null. Ноль и огромные объёмы не отсекаем: это решение
 * менеджера, а свой диапазон проверит сервер.
 *
 * Разбор обязан совпадать со стойкой: кнопка «+0,5» раньше читала «4400» как
 * 4400 л, давала «4400,5» — стойка понимала это как 4 400 500 мл, и
 * появлялся блокер «не больше 200 л» (на iPad тап по кнопке не снимает фокус
 * с поля, и «4400» до кнопки не успевало превратиться в «4,4»).
 */
export function parseLitresText(text: string): number | null {
  const cleaned = String(text ?? "").replace(/\s+/g, "").replace(/л$/i, "").replace(",", ".");
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(cleaned)) return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return null;
  return !cleaned.includes(".") && value > LITRES_AS_ML_ABOVE ? value / 1000 : value;
}

/** 4.4 → «4,4»; 5 → «5»; 4.256 → «4,26». Для поля ввода — без «л». */
export function formatLitresText(litres: number): string {
  if (!Number.isFinite(litres)) return "";
  const rounded = Math.round(litres * 100) / 100;
  return String(rounded).replace(".", ",");
}

/** Кнопка «+0,5»: пустое поле считается нулём, чтобы кнопка работала и с нуля. */
export function addLitresText(text: string, delta: number): string {
  const current = parseLitresText(text) ?? 0;
  return formatLitresText(Math.max(0, current + delta));
}

/**
 * Пока менеджер печатает: цифры и один разделитель. «л», пробелы и буквы
 * выкидываем — их приносит вставка из накладной. Точку на запятую не меняем:
 * человек видит ровно то, что набрал, а разбор понимает оба варианта.
 */
export function cleanLitresTyping(text: string): string {
  let separatorSeen = false;
  let result = "";
  for (const char of String(text ?? "")) {
    if (char >= "0" && char <= "9") result += char;
    else if ((char === "," || char === ".") && !separatorSeen) {
      separatorSeen = true;
      result += char;
    }
  }
  return result;
}

/** В поле сейчас ровно этот литраж — чтобы подсветить нажатую быструю кнопку. */
export function sameLitres(text: string, litres: number): boolean {
  const value = parseLitresText(text);
  return value !== null && Number.isFinite(litres) && Math.abs(value - litres) < 0.005;
}

/**
 * Ключ поиска: регистр, «ё», пробелы, дефисы и слеши не важны — «5w30» находит
 * «5W-30», «sn/cf» находит «API SN/CF». Менеджер печатает как привык.
 */
export function searchKey(text: string): string {
  return String(text ?? "").toLowerCase().replace(/ё/g, "е").replace(/[\s\-_./]+/g, "");
}

/** Каждое слово запроса должно найтись в названии, вязкости или допусках. */
export function matchesOilQuery(product: { name: string; viscosity: string; approvals: string }, query: string): boolean {
  const tokens = String(query ?? "").split(/\s+/).map(searchKey).filter(Boolean);
  if (!tokens.length) return true;
  const haystack = searchKey(`${product.name ?? ""} ${product.viscosity ?? ""} ${product.approvals ?? ""}`);
  return tokens.every((token) => haystack.includes(token));
}

/**
 * Что показать в списке масел: первые limit строк, а выбранное — всегда, даже
 * если оно ниже. Иначе после поиска выбор «пропадает» из виду, и менеджер
 * думает, что масло сбросилось.
 */
export function visibleOilRows<T extends { product: { id: number } }>(rows: T[], selectedId: number | null, expanded: boolean, limit = OIL_LIST_LIMIT): T[] {
  if (expanded || rows.length <= limit) return rows;
  const head = rows.slice(0, limit);
  if (selectedId === null || head.some((row) => row.product.id === selectedId)) return head;
  const selected = rows.find((row) => row.product.id === selectedId);
  return selected ? [...head, selected] : head;
}

/**
 * Список масел, синхронный со складом: по умолчанию только то, что есть
 * (бочка со свободным остатком или канистры). Масла без остатка из списка
 * уходят, но выбранное остаётся видно всегда. Если наличие не передано —
 * показываем всё, как раньше.
 */
export function stockFilteredOilRows<T extends { product: { id: number; inStock?: boolean } }>(rows: T[], stockOnly: boolean, selectedId: number | null): T[] {
  if (!stockOnly) return rows;
  return rows.filter((row) => row.product.inStock !== false || row.product.id === selectedId);
}

/** «на складе 12 · подходят 5» — в режиме «только на складе»; при поиске — «найдено 3». */
export function oilStockCountText(inStock: number, suitable: number, found: number, query: string): string {
  return String(query ?? "").trim() ? `найдено ${found} на складе` : `на складе ${inStock} · подходят ${suitable}`;
}

/** «подходят 2 · всего 14» без поиска; «найдено 3 из 14» — при поиске. */
export function oilCountText(total: number, suitable: number, found: number, query: string): string {
  return String(query ?? "").trim() ? `найдено ${found} из ${total}` : `подходят ${suitable} · всего ${total}`;
}

/**
 * Цвет подписи сравнения. Несовпадение — янтарное, а не красное: это не запрет,
 * другое масло можно залить. Нейтрально — когда требование к машине неизвестно.
 */
export function oilMatchTone(comparison: Pick<OilComparison, "viscosityMatch" | "matched" | "missing" | "label">): "match" | "differs" | "unknown" {
  if (comparison.viscosityMatch) return "match";
  if (comparison.label === "требование неизвестно") return "unknown";
  return "differs";
}

/**
 * Клавиатура радио-группы: стрелки ходят по кругу, Home/End — к краям.
 * null — клавиша не наша, событие не трогаем.
 */
export function nextRadioIndex(current: number, key: string, length: number): number | null {
  if (length <= 0) return null;
  switch (key) {
    case "ArrowDown":
    case "ArrowRight":
      return current < 0 ? 0 : (current + 1) % length;
    case "ArrowUp":
    case "ArrowLeft":
      return current < 0 ? length - 1 : (current - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}

/** «Не хватает: госномер, масло» над кнопкой — вместо серой кнопки без объяснений. */
export function missingText(missing: string[] | undefined): string {
  const items = (missing ?? []).map((item) => String(item ?? "").trim()).filter(Boolean);
  return items.length ? `Не хватает: ${items.join(", ")}` : "";
}

/** Адрес фото фильтра. Бренд необязателен: без него сервер ищет по артикулу. */
export function partPhotoUrl(code: string, brand?: string): string {
  const params = new URLSearchParams({ code: String(code ?? "").trim() });
  const cleanBrand = String(brand ?? "").trim();
  if (cleanBrand) params.set("brand", cleanBrand);
  return `/api/parts/photo?${params.toString()}`;
}

/** Уверенность подбора фильтра словами — как на старой карточке стойки. */
export function filterConfidenceText(confidence: string): string {
  if (confidence === "exact") return "точно подходит";
  if (confidence === "catalog") return "по модели — сверьте размер";
  return String(confidence ?? "");
}

/** «2012 - 2018» → «2012–2018». */
export function formatYears(years: string): string {
  return String(years ?? "").trim().replace(/\s*[-–—]\s*/g, "–");
}

/**
 * Строка под названием машины: модель и годы без повтора — у RAVENOL годы
 * часто уже стоят в скобках модели («Camry, XV50 (2012-2018)»).
 */
export function ravenolModelLine(card: Pick<RavenolVehicleCard, "model" | "years">): string {
  const model = String(card.model ?? "").trim();
  const years = formatYears(card.years);
  const firstYear = years.match(/\d{4}/)?.[0];
  if (!years || (firstYear && model.includes(firstYear))) return model.replace(/\(\s*(\d{4})\s*-\s*(\d{4})\s*\)/, "($1–$2)");
  return model ? `${model} · ${years}` : years;
}

const FILTER_CAPACITY = /фильтр/i;

/**
 * Главный объём узла — его подсвечиваем. У двигателя это сервисная заправка
 * (с фильтром): именно её льют при замене, а не сухую. У коробки и охлаждения
 * RAVENOL чаще пишет просто «Объём» — тогда главный он.
 */
export function isMainCapacity(unit: Pick<RavenolCardUnit, "capacities" | "serviceFillLitres">, capacity: RavenolCardCapacity): boolean {
  const hasService = unit.capacities.some((item) => /сервис/i.test(item.label));
  if (hasService) return /сервис/i.test(capacity.label);
  if (unit.serviceFillLitres !== null && unit.serviceFillLitres !== undefined) {
    return capacity.litres === unit.serviceFillLitres && !FILTER_CAPACITY.test(capacity.label);
  }
  return capacity === unit.capacities.find((item) => !FILTER_CAPACITY.test(item.label) && !/сух/i.test(item.label));
}

/** Объём фильтра — не литраж заливки: подставлять его кнопкой бессмысленно. */
export function capacityUsable(capacity: RavenolCardCapacity): boolean {
  return capacity.litres !== null && capacity.litres > 0 && !FILTER_CAPACITY.test(capacity.label);
}

/** Допусков в строке рекомендуемых масел не больше стольких — остальное числом. */
const PRODUCT_STANDARDS_MAX = 6;

/**
 * Рекомендуемые масла узла одной строкой — БЕЗ названий и артикулов товаров
 * внешнего каталога: только вязкости и классы/допуски.
 * «Рекомендуемые масла: 0W-20, 5W-16 · API SP · ILSAC GF-6A». Без вязкости
 * (коробка, антифриз) — «Классы и допуски: Toyota WS».
 */
export function ravenolProductsLine(unit: Pick<RavenolCardUnit, "products"> & Partial<Pick<RavenolCardUnit, "standards">>): string {
  const viscosities = uniqueByKey(unit.products.map((product) => String(product.viscosity ?? "").trim()));
  const standards = uniqueByKey([...(unit.standards ?? []), ...unit.products.flatMap((product) => product.standards ?? [])]
    .map((standard) => String(standard ?? "").trim())
    // Строка с именем каталога — не допуск автопроизводителя, её не показываем вовсе.
    .filter((standard) => !BRAND_PATTERN.test(standard)));
  const shownStandards = standards.length > PRODUCT_STANDARDS_MAX
    ? [...standards.slice(0, PRODUCT_STANDARDS_MAX), `ещё ${standards.length - PRODUCT_STANDARDS_MAX}`]
    : standards;
  const parts = [viscosities.join(", "), ...shownStandards].filter(Boolean);
  if (!parts.length) return "";
  return `${viscosities.length ? "Рекомендуемые масла" : "Классы и допуски"}: ${parts.join(" · ")}`;
}

function uniqueByKey(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const key = searchKey(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

/**
 * Известные типы жидкости по общему допуску: «ATF T-WS» у каталога — это
 * допуск Toyota WS. Подпись для экрана — через общий тип, а не линейку товара.
 */
const FLUID_TYPE_NAMES: Array<[RegExp, string]> = [
  [/^ATF\s+T-?WS$/i, "ATF · Toyota WS"],
  [/^ATF\s+T-?IV$/i, "ATF · Toyota T-IV"],
  [/^ATF\s+Type\s+Z-?1$/i, "ATF · Honda Z1"],
  [/^ATF\s+8\s*HP$/i, "ATF · ZF 8HP"],
  [/^ATF\s+6\s*HP$/i, "ATF · ZF 6HP"],
];

/**
 * Тип жидкости узла для экрана: «ATF T-WS» → «ATF · Toyota WS», «OTC C12+»
 * (семейство антифриза у каталога) → «Антифриз · C12+», «CVTF NS-2» →
 * «CVT · NS-2». «DOT 4», «PSF» и уже готовые подписи не меняются. Только
 * подпись: сравнение с каталогом масел идёт по исходным fluidTypes.
 */
export function fluidTypeLabel(type: string): string {
  const text = scrubBrand(type).trim();
  for (const [pattern, label] of FLUID_TYPE_NAMES) if (pattern.test(text)) return label;
  const coolant = text.match(/^[A-Z]{2,4}\s+(C\d{2}\S*)$/);
  if (coolant) return `Антифриз · ${coolant[1]}`;
  if (/^CVTF?$/i.test(text)) return "CVT";
  const gear = text.match(/^(ATF|CVTF?|DCT|DSG)\s+(?!·)(.+)$/i);
  if (gear) return `${/^CVTF?$/i.test(gear[1]) ? "CVT" : gear[1].toUpperCase()} · ${gear[2]}`;
  return text;
}

/** Типы жидкости узла подписями для экрана, без повторов. */
export function fluidTypeLabels(unit: Pick<RavenolCardUnit, "fluidTypes">): string[] {
  return uniqueByKey(unit.fluidTypes.map(fluidTypeLabel));
}
