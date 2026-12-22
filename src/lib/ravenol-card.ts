/**
 * Карточка машины по RAVENOL — всё, что их подборщик знает о машине, в нашем
 * виде: двигатель, коробка, мосты, раздатка, ГУР, тормозная система,
 * охлаждение. Объёмы (сервисная и сухая заправка, фильтр), интервалы для
 * обычных и тяжёлых условий, вязкости и спецификации рекомендованных масел,
 * картинка машины.
 *
 * Это ИНФОРМАЦИЯ для менеджера и клиента, как в подборщике у СТО: она ни на
 * что не влияет. Какое масло и сколько лить, решает менеджер — любое, в любом
 * объёме. Раньше из ответа RAVENOL оставались только двигатель и коробка, а
 * допуски выбрасывались вовсе.
 *
 * Файл без server-only: типы и форматирование нужны и стойке.
 *
 * Наружу карточка уходит от имени сервиса: источник — «Каталог NNN Service»,
 * ссылок на чужой сайт нет, продукты — вязкость и назначение без марки и
 * линейки масла. Внутренние коды (typeId, provider "ravenol", ключи кэша) —
 * не текст для людей и остаются как есть.
 */

import { BRAND_PATTERN, CATALOG_BRAND, scrubBrand } from "./brand-scrub.ts";
import { podborImage } from "./ravenol-podbor.ts";

/** Как подписан источник данных каталога — на экране, в заказе, у механика. */
export const CATALOG_SOURCE = `Каталог ${CATALOG_BRAND}`;

export type RavenolUnitKind = "engine" | "transmission" | "axle" | "transfer" | "steering" | "brake" | "coolant" | "other";

export type RavenolCardCapacity = {
  /** «Сервисная заправка», «Сухая заправка», «Фильтр», «Объём». */
  label: string;
  /** Литры числом, если читаются однозначно; для диапазона — нижняя граница. */
  litres: number | null;
  /** Как показать: «4,4 л», «6,9–7,3 л». */
  text: string;
};

export type RavenolCardInterval = {
  /** «Обычные условия», «Тяжёлые условия», «Первая замена». */
  use: string;
  /** «Замена 10 000 км / 6 мес», «Проверка 40 000 км / 24 мес». */
  text: string;
};

export type RavenolCardProduct = {
  /** В ответах сервера всегда "": артикул чужого масла наружу не отдаётся. */
  code: string;
  /** Без марки и линейки: «0W-20 моторное масло», «ATF Toyota WS», «DOT 4». */
  name: string;
  viscosity: string;
  /** Спецификации и допуски продукта со страницы RAVENOL (может быть пусто). */
  standards: string[];
  /** Назначение, как подписано в подборщике: «Для двигателя», «Присадка», «Для АКПП». */
  purpose?: string;
  /** Фасовки из подборщика: «1 литр» → артикул «1111103-001». */
  packs?: RavenolCardPack[];
};

export type RavenolCardPack = {
  /** «1 литр», «4 литра», «208 литров» — как на сайте. */
  volume: string;
  /** Артикул фасовки RAVENOL: «1111103-004». */
  article: string;
};

export type RavenolCardUnit = {
  kind: RavenolUnitKind;
  /** По-русски: «Двигатель», «АКПП», «Мост задний», «Тормозная система», «Охлаждение». */
  title: string;
  /** Код узла у RAVENOL: «2AR-FE», «U760E 6/1»; может быть пустым. */
  code: string;
  capacities: RavenolCardCapacity[];
  /** Сервисная заправка (с фильтром для двигателя) — то, что подставляется в литраж. */
  serviceFillLitres: number | null;
  intervals: RavenolCardInterval[];
  /** Вязкости рекомендованных масел по порядку RAVENOL: «0W-20», «5W-30»… */
  viscosities: string[];
  /** Тип жидкости для немоторных узлов: «DOT 4», «ATF T-WS», «OTC C12+». */
  fluidTypes: string[];
  products: RavenolCardProduct[];
  /** Объединение спецификаций рекомендованных продуктов — для сравнения с нашим каталогом. */
  standards: string[];
  /** OEM-номера самого агрегата из подборщика: «19000-0V090» (у мотора, коробки, радиатора). */
  oem?: string[];
};

export type RavenolVehicleCard = {
  typeId: string;
  /** «Camry 2.5 ASV50». */
  title: string;
  /** «Camry, XV50 (2012-2018)». */
  model: string;
  /** «2012 - 2018». */
  years: string;
  /**
   * Картинка машины — ЛЮБОЙ src для <img>: data:image/png;base64,… (oilguide
   * отдаёт картинку внутри ответа) или наш прокси-URL
   * «/api/catalog/image?src=models%2F2326.png» (podbor.ravenol.ru); null — нет картинки.
   */
  imageDataUrl: string | null;
  units: RavenolCardUnit[];
  /** Всегда "": ссылка на чужой сайт наружу не отдаётся (поле оставлено ради старых клиентов). */
  sourceUrl: string;
};

/** «4.4» / «4,4» → 4.4; диапазон «6,9-7,3» → 6.9. */
export function parseLitres(text: string): number | null {
  const match = String(text ?? "").replace(",", ".").match(/(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** 4.4 → «4,4 л». */
export function formatLitres(litres: number | null | undefined): string {
  if (litres === null || litres === undefined || !Number.isFinite(litres)) return "";
  return `${litres.toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л`;
}

/** Узел двигателя, если он есть в карточке. */
export function engineUnit(card: RavenolVehicleCard | null | undefined): RavenolCardUnit | null {
  return card?.units.find((unit) => unit.kind === "engine") ?? null;
}

/** Узлы коробки передач (их бывает несколько — АКПП и МКПП в одной модификации). */
export function transmissionUnits(card: RavenolVehicleCard | null | undefined): RavenolCardUnit[] {
  return card?.units.filter((unit) => unit.kind === "transmission") ?? [];
}

// ───────────── Карточка от имени сервиса: без марки и линеек масла ─────────────

function clean(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function uniqueText(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = clean(value).toUpperCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Линейки ATF подборщика названы по допуску автопроизводителя: «ATF T-WS» —
 * это Toyota WS, «ATF Type Z1» — Honda Z1. На экран идёт допуск, а не имя
 * линейки. Незнакомое остаётся как есть: «ATF Dexron III H» — уже допуск.
 */
const ATF_SPEC_NAMES: Array<[RegExp, string]> = [
  [/^ATF\s+T-?WS\b/i, "ATF Toyota WS"],
  [/^ATF\s+T-?IV\b/i, "ATF Toyota T-IV"],
  [/^ATF\s+T-?ULV\b/i, "ATF Toyota ULV"],
  [/^ATF\s+Type\s+Z-?1\b/i, "ATF Honda Z1"],
  [/^ATF\s+DW-?1\b/i, "ATF Honda DW-1"],
  [/^ATF\s+MM\s+SP-?III\b/i, "ATF Mitsubishi SP-III"],
  [/^ATF\s+SP-?IV\b/i, "ATF Hyundai/Kia SP-IV"],
  [/^ATF\s+([5-9])\s*HP\b/i, "ATF ZF $1HP"],
];

/**
 * Антифриз прежнего вида «OTC C12+», «ETC C12evo», «HTC MB 325.0»: первое
 * слово — семейство антифризов одной марки, его на экран не выводим.
 */
const COOLANT_FAMILY = /^(?!(?:ATF|CVTF?|DCTF?|DSG|PSF|DOT|MTF)\s)[A-Z]{2,4}\s+(.+)$/;

/**
 * Тип жидкости без марки и названия линейки: «ATF T-WS» → «ATF Toyota WS»,
 * «OTC C12+» → «Антифриз C12+»; «DOT 4», «PSF», «R-134a» — как есть.
 * Повторный вызов ничего не меняет — так чистятся и карточки из старого кэша.
 */
export function neutralFluidType(value: string | null | undefined): string {
  const text = scrubBrand(clean(value).replace(/^RAVENOL\s+/i, ""));
  if (!text) return "";
  const coolant = text.match(COOLANT_FAMILY);
  if (coolant) return `Антифриз ${coolant[1].trim()}`;
  for (const [pattern, spec] of ATF_SPEC_NAMES) {
    if (pattern.test(text)) return text.replace(pattern, spec);
  }
  return text;
}

/**
 * Тип жидкости немоторного узла по названию продукта каталога: «DOT 4»,
 * «ATF Toyota WS», «Антифриз C12+», «PSF». Трансмиссионные масла для мостов
 * типа не получают — у них всё говорит вязкость, а класс GL в названии не пишется.
 */
export function catalogFluidType(name: string | null | undefined): string {
  const text = clean(name).replace(/^RAVENOL\s+/i, "");
  if (!text) return "";
  const dot = text.match(/\bDOT\s*(\d(?:\.\d)?)(\s*LV)?\b/i);
  if (dot) return `DOT ${dot[1]}${dot[2] ? " LV" : ""}`;
  // Антифризы: «OTC Concentrate Protect C12+», «ETC Premix -40°C Protect C12evo» →
  // класс: «Антифриз C12+», «Антифриз C12evo». Концентрат и готовая смесь — один тип.
  const coolant = text.match(/^([A-Z]{2,4})\s+(?:Concentrate|Premix|Hot Climate)\b.*?\bProtect\s+(.+)$/i);
  if (coolant) return `Антифриз ${coolant[2].trim()}`;
  if (/\b(ATF|CVTF?|DCT|DSG)\b/i.test(text)) {
    return neutralFluidType(text.replace(/\s+(?:Fluid|Lifetime)\b/gi, "").replace(/\s+/g, " ").trim());
  }
  if (/\bPSF\b/i.test(text)) return "PSF";
  return "";
}

/** Что это за продукт по узлу: подпись вместо названия масла. */
const KIND_PURPOSE: Record<RavenolUnitKind, string> = {
  engine: "моторное масло",
  transmission: "трансмиссионное масло",
  axle: "трансмиссионное масло",
  transfer: "трансмиссионное масло",
  steering: "жидкость ГУР",
  brake: "тормозная жидкость",
  coolant: "антифриз",
  other: "",
};

/** Узел по подписи назначения из подборщика: «Для двигателя», «Для АКПП». */
function kindFromPurpose(purpose: string): RavenolUnitKind | null {
  const text = purpose.toLowerCase();
  if (/двигател|мотор/.test(text)) return "engine";
  if (/акпп|кпп|коробк|вариатор|трансмисс|раздат|мост|редуктор|дифференциал/.test(text)) return "transmission";
  if (/гур|рулев|гидроусил/.test(text)) return "steering";
  if (/тормоз|сцеплен/.test(text)) return "brake";
  if (/антифриз|охлажд/.test(text)) return "coolant";
  return null;
}

/**
 * Название продукта для экрана — без марки и линейки: вязкость и назначение
 * («0W-20 моторное масло», «75W-90 трансмиссионное масло») или тип жидкости
 * («ATF Toyota WS», «DOT 4», «Антифриз C12+»).
 */
export function catalogProductName(
  product: { name?: string | null; viscosity?: string | null; purpose?: string | null },
  kind?: RavenolUnitKind | null,
): string {
  const purposeText = clean(product.purpose);
  const unitKind = kind ?? kindFromPurpose(purposeText);
  const fluid = unitKind === "engine" ? "" : catalogFluidType(product.name);
  if (fluid) return fluid;
  const grade = scrubBrand(clean(product.viscosity));
  const noun = unitKind
    ? KIND_PURPOSE[unitKind]
    : purposeText && !BRAND_PATTERN.test(purposeText) ? purposeText.charAt(0).toLowerCase() + purposeText.slice(1) : "";
  if (grade) return `${grade} ${noun || "масло"}`;
  return noun || "масло";
}

/** Спецификации продукта без строк с маркой каталога. */
export function publicStandards(standards: string[] | null | undefined): string[] {
  return uniqueText((standards ?? []).map(clean).filter((item) => item && !BRAND_PATTERN.test(item)));
}

/**
 * Продукт для экрана: без артикула, фасовок и названия линейки. Уже чистый
 * продукт (без кода и фасовок, без марки) возвращается как есть.
 */
export function publicCardProduct(product: RavenolCardProduct, kind?: RavenolUnitKind | null): RavenolCardProduct {
  const standards = publicStandards(product.standards);
  const neutral = !clean(product.code) && !product.packs?.length
    && !BRAND_PATTERN.test(`${product.name ?? ""} ${product.purpose ?? ""} ${product.viscosity ?? ""}`);
  if (neutral) return { ...product, standards };
  const result: RavenolCardProduct = {
    code: "",
    name: catalogProductName(product, kind),
    viscosity: scrubBrand(clean(product.viscosity)),
    standards,
  };
  const purpose = clean(product.purpose);
  if (purpose && !BRAND_PATTERN.test(purpose)) result.purpose = purpose;
  return result;
}

/**
 * src картинки для <img>: data: — как есть; ссылка на прокси (в том числе со
 * старым префиксом) или на картинку каталога — на новый прокси; прочее — null.
 */
export function catalogImageSrc(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (/^data:image\//i.test(text)) return text;
  return podborImage(text);
}

export function publicCardUnit(unit: RavenolCardUnit): RavenolCardUnit {
  const result: RavenolCardUnit = {
    ...unit,
    title: scrubBrand(unit.title),
    code: scrubBrand(unit.code),
    capacities: unit.capacities.map((capacity) => ({ ...capacity, label: scrubBrand(capacity.label), text: scrubBrand(capacity.text) })),
    intervals: unit.intervals.map((interval) => ({ ...interval, use: scrubBrand(interval.use), text: scrubBrand(interval.text) })),
    viscosities: uniqueText(unit.viscosities.map((item) => scrubBrand(item))),
    fluidTypes: uniqueText(unit.fluidTypes.map(neutralFluidType)),
    products: unit.products.map((product) => publicCardProduct(product, unit.kind)),
    standards: publicStandards(unit.standards),
  };
  if (unit.oem) result.oem = unit.oem.filter((item) => !BRAND_PATTERN.test(item));
  return result;
}

/**
 * Карточка, которую видит сотрудник: источник без имени и ссылки, продукты
 * без марки, картинка через наш прокси. Годится и для карточек из старого
 * кэша и черновиков стойки — повторный вызов ничего не меняет.
 */
export function publicRavenolCard(card: RavenolVehicleCard): RavenolVehicleCard;
export function publicRavenolCard(card: RavenolVehicleCard | null | undefined): RavenolVehicleCard | null;
export function publicRavenolCard(card: RavenolVehicleCard | null | undefined): RavenolVehicleCard | null {
  if (!card || typeof card !== "object") return null;
  return {
    ...card,
    title: scrubBrand(card.title),
    model: scrubBrand(card.model),
    years: scrubBrand(card.years),
    imageDataUrl: catalogImageSrc(card.imageDataUrl),
    units: (card.units ?? []).map(publicCardUnit),
    sourceUrl: "",
  };
}
