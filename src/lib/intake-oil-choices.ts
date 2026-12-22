import { rankCatalog, type ComparableOil, type OilComparison, type OilRequirement } from "./catalog-compare.ts";
import { FLUID_VOLUME_MAX_ML } from "./extra-services.ts";
import { engineUnit, transmissionUnits, type RavenolCardUnit, type RavenolVehicleCard } from "./ravenol-card.ts";

/**
 * Выбор масла на стойке — весь каталог, а не «разрешённое».
 *
 * Раньше стойка заранее вычёркивала из списка всё, что шаблон счёл чужим:
 * универсальное 10W-40 с ACEA E7 в мотор не выбиралось, ATF в механику и
 * моторное масло в коробку — тоже. Владелец сказал прямо: масло выбирает
 * сервис, любое и в любом объёме, а допуски — только подсказка. Поэтому
 * здесь ничего не отбрасывается: каталог только сортируется. Сначала жидкость
 * нужного рода (моторное — в мотор, ATF — в автомат), внутри — по вязкости,
 * при одинаковой вязкости — сначала то, что есть на складе, потом по допускам
 * и спецификациям RAVENOL. Всё остальное стоит ниже и выбирается так же.
 */

export type IntakeOilSystem = "engine" | "transmission";
export type GearboxKind = "manual" | "automatic" | "cvt" | "dct" | "unknown";
/** Род жидкости по названию, вязкости и допускам товара. */
export type FluidKind = "engine" | "atf" | "cvt" | "dct" | "gear" | "other";

/** Спецификация узла в том виде, в каком её отдаёт подбор (FluidSpec стойки). */
export type IntakeFluidSpec = {
  system?: IntakeOilSystem;
  component: string;
  variantCode?: string;
  transmissionType?: "manual" | "automatic";
  viscosity: string;
  approvals?: string[];
  capacity?: string;
  referenceProducts?: Array<{ standards?: string[] }>;
};

export type OilChoice<T extends ComparableOil = ComparableOil> = {
  product: T;
  /** Что совпало с требованием и чего нет — подпись под маслом, а не запрет. */
  comparison: OilComparison;
  /** Жидкость того рода, что нужен узлу. Влияет только на порядок в списке. */
  fitsUnit: boolean;
};

const TRANSMISSION_KINDS = new Set<FluidKind>(["atf", "cvt", "dct", "gear"]);

export function fluidKind(product: Pick<ComparableOil, "name" | "viscosity" | "approvals">): FluidKind {
  const identity = `${product.name ?? ""} ${product.viscosity ?? ""} ${product.approvals ?? ""}`;
  if (/\bCVTF?\b|ВАРИАТОР/i.test(identity)) return "cvt";
  if (/\bDCTF?\b|\bDSG\b|DUAL[ -]?CLUTCH/i.test(identity)) return "dct";
  if (/\bATF\b|DEXRON|MERCON/i.test(identity)) return "atf";
  if (/\bMTF\b|\bGL-?[345]\b|\b(?:70|75|80|85)W(?:-?\d{2,3})?\b|\bSAE\s*(?:90|140)\b|GEAR|ТРАНСМИСС/i.test(identity)) return "gear";
  if (/\bDOT[- ]?[345]|\bPSF\b|\bCHF\b|\bLHM\b|ISO\s*VG|HYDRAULIC|ГИДРАВЛ|FLUSH|ПРОМЫВ|ANTIFREEZE|АНТИФРИЗ|COOLANT|ТОРМОЗН|EV\s*AXLE/i.test(identity)) return "other";
  return "engine";
}

/**
 * Какая коробка: по спецификации подбора, иначе по узлу из карточки RAVENOL.
 * Нужна только для порядка списка — «сначала ATF для автомата».
 */
export function gearboxKind(spec?: IntakeFluidSpec | null, unit?: RavenolCardUnit | null): GearboxKind {
  const specText = spec ? `${spec.component} ${spec.variantCode ?? ""} ${spec.viscosity}` : "";
  if (/\bCVT\b|ВАРИАТОР/i.test(specText)) return "cvt";
  if (/\bDCT\b|\bDSG\b|РОБОТ/i.test(specText)) return "dct";
  if (spec?.transmissionType === "manual") return "manual";
  if (spec?.transmissionType === "automatic") return "automatic";
  const unitText = unit ? `${unit.title} ${unit.code} ${unit.fluidTypes.join(" ")} ${unit.viscosities.join(" ")}` : "";
  if (/\bCVT\b|ВАРИАТОР/i.test(unitText)) return "cvt";
  if (/\bDCT\b|\bDSG\b|РОБОТ/i.test(unitText)) return "dct";
  if (/МКПП|МЕХАНИЧ|MANUAL|\bMTF\b|\bGL-?[345]\b|\b7[05]W/i.test(unitText)) return "manual";
  if (/АКПП|АВТОМАТ|AUTOMATIC|\bATF\b/i.test(unitText)) return "automatic";
  if (/\bATF\b|DEXRON|MERCON/i.test(specText)) return "automatic";
  if (/\bMTF\b|\bGL-?[345]\b|\b7[05]W/i.test(specText)) return "manual";
  return "unknown";
}

function fitsUnit(kind: FluidKind, system: IntakeOilSystem, gearbox: GearboxKind): boolean {
  if (system === "engine") return kind === "engine";
  if (gearbox === "manual") return kind === "gear";
  if (gearbox === "automatic") return kind === "atf";
  if (gearbox === "cvt") return kind === "cvt";
  if (gearbox === "dct") return kind === "dct";
  return TRANSMISSION_KINDS.has(kind);
}

const GRADE = /(\d{1,2})\s*W\s*-?\s*(\d{1,3})/gi;

/** «SAE 0W-20 / 5W-30» → ["0W-20", "5W-30"]; классы SAE по порядку, первый — штатный. */
export function viscosityGrades(value: string): string[] {
  return [...String(value ?? "").matchAll(GRADE)].map((match) => `${match[1]}W-${match[2]}`.toUpperCase());
}

/**
 * Тип жидкости вместо класса SAE: «ATF WS», «Dexron VI», «CVTF TC». Для
 * коробки он и есть требование, поэтому сравнивается как допуск.
 */
function fluidTypeTokens(value: string): string[] {
  const text = String(value ?? "").replace(GRADE, " ");
  return text.split(/\s*[/;,]\s*|\s+или\s+/i).map((item) => item.replace(/^SAE\b/i, "").trim()).filter((item) => item.length >= 3);
}

/**
 * Требование к маслу узла: из спецификации подбора (руководство, справочники
 * CRM) и из карточки RAVENOL. Вязкости — классы SAE по порядку; допуски —
 * то, что требует автопроизводитель; спецификации рекомендованных масел
 * RAVENOL — широкий список, который только добавляет совпадения.
 */
export function oilRequirement(system: IntakeOilSystem, spec?: IntakeFluidSpec | null, unit?: RavenolCardUnit | null): OilRequirement {
  const viscosities = [...viscosityGrades(spec?.viscosity ?? ""), ...(unit?.viscosities ?? []).flatMap(viscosityGrades)];
  const approvals = [
    ...(spec?.approvals ?? []),
    ...(system === "transmission" ? fluidTypeTokens(spec?.viscosity ?? "") : []),
  ].map((item) => String(item ?? "").trim()).filter(Boolean);
  const standards = [
    ...(spec?.referenceProducts ?? []).flatMap((product) => product.standards ?? []),
    ...(unit?.standards ?? []),
    ...(unit?.fluidTypes ?? []),
  ].map((item) => String(item ?? "").trim()).filter(Boolean);
  return { viscosities: [...new Set(viscosities)], approvals: [...new Set(approvals)], standards: [...new Set(standards)] };
}

/**
 * Совпадение вязкости ступенькой: 2 — штатный класс (первый в требовании),
 * 1 — допустимый, 0 — не та или требование неизвестно.
 */
function viscosityLevel(comparison: OilComparison): number {
  return comparison.viscosityPrimary ? 2 : comparison.viscosityMatch ? 1 : 0;
}

/**
 * Весь каталог по порядку для узла. Ничего не отбрасывается: сначала жидкость
 * нужного рода, для коробки дальше прочие трансмиссионные, потом всё
 * остальное. Внутри — по совпадению вязкости, а при одинаковой вязкости
 * первым идёт то, что ЕСТЬ на складе (остаток больше нуля), и только потом —
 * по допускам. Владелец: менеджер льёт то, что стоит в боксе; 0W-20 с полным
 * набором допусков, которого нет, не должно стоять выше 0W-20 на полке.
 * Масла без остатка остаются в списке ниже — их тоже можно выбрать.
 */
export function rankOilChoices<T extends ComparableOil>(
  products: T[],
  options: { system: IntakeOilSystem; requirement: OilRequirement; gearbox?: GearboxKind; inStock?: (product: T) => boolean },
): Array<OilChoice<T>> {
  const gearbox = options.gearbox ?? "unknown";
  const tierOf = (product: T) => {
    const kind = fluidKind(product);
    if (fitsUnit(kind, options.system, gearbox)) return 0;
    if (options.system === "transmission" && TRANSMISSION_KINDS.has(kind)) return 1;
    return 2;
  };
  // Сортировка устойчивая: при равенстве остаётся порядок rankCatalog (по названию).
  return rankCatalog(products, options.requirement)
    .map((row) => ({ ...row, tier: tierOf(row.product), stocked: Boolean(options.inStock?.(row.product)) }))
    .sort((left, right) => left.tier - right.tier
      || viscosityLevel(right.comparison) - viscosityLevel(left.comparison)
      || Number(right.stocked) - Number(left.stocked)
      || right.comparison.score - left.comparison.score)
    .map(({ product, comparison, tier }) => ({ product, comparison, fitsUnit: tier === 0 }));
}

/**
 * «Подходит по подсказке»: совпала вязкость, либо без требования к вязкости
 * сошлись все названные допуски. Только для зелёной подписи и группы
 * «Подходящие» в выборе — выбрать можно любое масло.
 */
export function isCloseMatch(comparison: OilComparison | undefined): boolean {
  if (!comparison) return false;
  return comparison.viscosityMatch || (comparison.matched.length > 0 && comparison.missing.length === 0);
}

/** Допуски производителя у масла есть все (вязкость может быть другой). */
export function approvalsCovered(comparison: OilComparison | undefined): boolean {
  if (!comparison) return false;
  return comparison.missing.length === 0 && comparison.matched.some((item) => !/^\d{1,2}W-\d{1,3}$/.test(item));
}

/**
 * Узел карточки RAVENOL, который соответствует системе заказа. Коробок в
 * модификации бывает несколько (АКПП и МКПП): берётся та, чей код совпал с
 * выбранной спецификацией, иначе та же по типу, иначе единственная.
 */
export function cardUnitFor(card: RavenolVehicleCard | null | undefined, system: IntakeOilSystem, spec?: IntakeFluidSpec | null): RavenolCardUnit | null {
  if (!card) return null;
  if (system === "engine") return engineUnit(card);
  const units = transmissionUnits(card);
  if (!units.length) return null;
  const key = (value: string) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9А-ЯЁ]/g, "");
  const variant = key(spec?.variantCode ?? "");
  if (variant.length >= 3) {
    const byCode = units.find((unit) => {
      const code = key(unit.code);
      return code.length >= 3 && (code.includes(variant) || variant.includes(code));
    });
    if (byCode) return byCode;
  }
  if (spec) {
    const wanted = gearboxKind(spec);
    const sameKind = units.filter((unit) => gearboxKind(null, unit) === wanted);
    if (wanted !== "unknown" && sameKind.length === 1) return sameKind[0];
  }
  return units.length === 1 ? units[0] : null;
}

/** Сервисная заправка узла по карточке RAVENOL, мл; 0 — карточка её не знает. */
export function cardServiceFillMl(unit: RavenolCardUnit | null | undefined): number {
  const litres = unit?.serviceFillLitres ?? null;
  return litres && Number.isFinite(litres) && litres > 0 ? Math.round(litres * 1000) : 0;
}

/**
 * Литраж, как его набирают за стойкой, — в миллилитры.
 *
 * Поле теперь в литрах и принимает запятую: «4,4», «4.4», «0,25». Целое число
 * больше 200 — это миллилитры: так поле заполняли раньше («4400»), и 200 л —
 * потолок сервиса, так что путаницы не бывает. Явные «мл» и «л» в конце тоже
 * понимаются. Пусто — 0; не число (пока человек печатает) — null.
 */
export const LITRE_INPUT_CEILING = FLUID_VOLUME_MAX_ML / 1000;

export function volumeInputToMl(text: string): number | null {
  let cleaned = String(text ?? "").toLowerCase().replace(/\s+/g, "");
  if (!cleaned) return 0;
  let unit: "ml" | "l" | "" = "";
  if (/(?:мл|ml)$/.test(cleaned)) { unit = "ml"; cleaned = cleaned.replace(/(?:мл|ml)$/, ""); }
  else if (/(?:л|l)$/.test(cleaned)) { unit = "l"; cleaned = cleaned.replace(/(?:л|l)$/, ""); }
  cleaned = cleaned.replace(",", ".");
  if (!/^\d*\.?\d*$/.test(cleaned) || cleaned === "." || cleaned === "") return cleaned === "" && unit ? 0 : null;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value < 0) return null;
  const asMillilitres = unit === "ml" || (unit === "" && !cleaned.includes(".") && value > LITRE_INPUT_CEILING);
  return Math.round(asMillilitres ? value : value * 1000);
}

/** 4400 → «4,4»; 250 → «0,25»; 0 → пусто. Для поля литража без единиц. */
export function formatVolumeInput(ml: number): string {
  if (!Number.isFinite(ml) || ml <= 0) return "";
  return String(Math.round(ml) / 1000).replace(".", ",");
}

export type VolumePreset = { key: string; label: string; ml: number };

/**
 * Быстрые кнопки литража: «4,4 сервисная», «5,3 сухая», «7,5 полная». Сначала
 * карточка RAVENOL, потом справочник подбора; одинаковые цифры не дублируются.
 */
export function volumePresets(input: { unit?: RavenolCardUnit | null; serviceMl?: number; fullMl?: number }): VolumePreset[] {
  const presets: VolumePreset[] = [];
  const add = (key: string, caption: string, ml: number) => {
    if (!(ml > 0) || presets.some((preset) => preset.ml === ml)) return;
    presets.push({ key, label: `${formatVolumeInput(ml)} ${caption}`.trim(), ml });
  };
  add("service", "сервисная", cardServiceFillMl(input.unit));
  add("service-spec", "сервисная", Math.round(input.serviceMl ?? 0));
  for (const capacity of input.unit?.capacities ?? []) {
    // Объём фильтра — не литраж заказа, это часть сервисной заправки.
    if (!capacity.litres || /фильтр/i.test(capacity.label)) continue;
    add(`card:${capacity.label}`, capacity.label.toLowerCase().replace(/\s*заправка$/, ""), Math.round(capacity.litres * 1000));
  }
  add("full", "полная", Math.round(input.fullMl ?? 0));
  return presets;
}
