import type { OilSpecification } from "./oil-provider-chain.ts";
import { resolveBrand } from "./brand-registry.ts";
import type { EngineAspiration } from "./engine-aspiration.ts";

/**
 * Советник по вязкости для машин с большим пробегом.
 *
 * Практика сервисов и руководства производителей сходятся в одном: изношенный
 * атмосферный мотор с увеличенными зазорами держит давление хуже, и переход на
 * следующую ступень летней вязкости (0W-20 → 0W-30, 5W-30 → 5W-40) снижает
 * расход масла на угар. При этом есть два жёстких исключения, где вязкость
 * повышать нельзя:
 *  1) современные моторы, спроектированные только под маловязкие масла
 *     (0W-8/0W-16 гибриды Toyota/Honda и новые китайские двигатели — Changan,
 *     Chery, Haval и другие: завод требует штатную вязкость на любом пробеге);
 *  2) турбомоторы с масляным охлаждением турбины — гуще, чем разрешает
 *     руководство, лить нельзя, иначе страдает подача масла к картриджу.
 * Совет всегда остаётся рекомендацией: если в руководстве есть список
 * допустимых вязкостей, предлагается только вариант из этого списка.
 */

export const HIGH_MILEAGE_SOFT_KM = 100_000;
export const HIGH_MILEAGE_FIRM_KM = 150_000;
/**
 * От 300 тыс. км совет расширяется второй ступенью — по зимнему индексу
 * (5W-30 → 5W-40 и 10W-40). Летняя вязкость остаётся на одну ступень выше
 * штатной: две ступени по лету ни один производитель не допускает, а вот
 * 10W вместо 5W на изношенном атмосферном моторе — обычная практика, пока
 * зимы не холоднее −25 °C (по SAE J300 10W прокачивается до −30 °C).
 */
export const HIGH_MILEAGE_HEAVY_KM = 300_000;

/** Суффикс псевдоспецификации повышенной вязкости — по нему UI находит её среди совпадений каталога. */
export const HIGH_MILEAGE_COMPONENT_SUFFIX = " · большой пробег";
export const highMileageComponent = (component: string) => `${component}${HIGH_MILEAGE_COMPONENT_SUFFIX}`;

export type HighMileageAdvice = {
  level: "keep" | "consider" | "recommend";
  baseViscosity: string;
  suggestedViscosities: string[];
  /** Предложенная вязкость взята из списка допустимых в руководстве. */
  approvedByManual: boolean;
  reason: string;
  warnings: string[];
};

export type HighMileageQuery = {
  mileageKm: number;
  make?: string;
  year?: string;
  aspiration?: EngineAspiration;
};

type ParsedViscosity = { winter: number; summer: number };

const SUMMER_LADDER = [8, 16, 20, 30, 40, 50, 60];

export function parseViscosity(value: string): ParsedViscosity | null {
  const match = value.toUpperCase().replace(/\s+/g, "").match(/^(\d{1,2})W-?(\d{1,2})$/);
  if (!match) return null;
  const winter = Number(match[1]);
  const summer = Number(match[2]);
  if (!SUMMER_LADDER.includes(summer)) return null;
  return { winter, summer };
}

function formatViscosity(parsed: ParsedViscosity): string {
  return `${parsed.winter}W-${parsed.summer}`;
}

function nextSummerGrade(summer: number): number | null {
  const index = SUMMER_LADDER.indexOf(summer);
  if (index < 0 || index + 1 >= SUMMER_LADDER.length) return null;
  return SUMMER_LADDER[index + 1];
}

const keep = (baseViscosity: string, reason: string, warnings: string[] = []): HighMileageAdvice => ({
  level: "keep",
  baseViscosity,
  suggestedViscosities: [],
  approvedByManual: false,
  reason,
  warnings,
});

/**
 * Совет по одной спецификации моторного масла. Для трансмиссионных жидкостей
 * и нечисловых вязкостей (ATF, CVT) совет не выдаётся.
 */
export function adviseHighMileageOil(specification: OilSpecification, query: HighMileageQuery): HighMileageAdvice | null {
  if (specification.system === "transmission") return null;
  // Провайдеры (например RAVENOL) пишут допустимый диапазон одной строкой:
  // «0W-20 / 0W-30 / 5W-30». База — самая маловязкая (современная
  // рекомендация), остальные — заводской допуск для повышения.
  const variants = specification.viscosity
    .split(/[\/,;]+/)
    .map((value) => parseViscosity(value.trim()))
    .filter((value): value is ParsedViscosity => Boolean(value))
    .sort((left, right) => left.summer - right.summer || left.winter - right.winter);
  const base = variants[0] ?? null;
  if (!base) return null;
  const baseViscosity = formatViscosity(base);
  // Запись по сторонним каталогам (4A31 Pajero Junior: руководства Mitsubishi
  // в открытом доступе нет) — не руководство производителя. Её вязкости не
  // выдаются за «допустимые у производителя», и штатная вязкость так не
  // называется: механик должен видеть, что цифру ещё никто не сверил.
  const thirdParty = specification.verification === "third_party";
  const listedAlternatives = thirdParty ? [] : variants.slice(1).map(formatViscosity);

  if (!Number.isFinite(query.mileageKm) || query.mileageKm < HIGH_MILEAGE_SOFT_KM) {
    return keep(baseViscosity, thirdParty
      ? "Пробег штатный: вязкость из справочника по сторонним каталогам — подтвердить по сервисной книжке"
      : "Пробег штатный: используется вязкость из руководства производителя");
  }

  const brand = resolveBrand(query.make);
  if (brand?.region === "china") {
    return keep(
      baseViscosity,
      "Современные китайские двигатели проектировались под штатную маловязкость: завод требует одно и то же масло на любом пробеге",
      ["Не повышать вязкость: зазоры и масляные каналы рассчитаны на штатное масло"],
    );
  }
  if (base.summer <= 16) {
    return keep(
      baseViscosity,
      "Двигатель спроектирован только под ультранизкую вязкость (0W-8/0W-16): повышение запрещено производителем",
      ["Гибридные и новые моторы с 0W-8/0W-16 не переводят на более густое масло"],
    );
  }

  const year = Number(query.year);
  const isVeryOld = Number.isFinite(year) && year > 0 && year < 2000;

  const nextSummer = nextSummerGrade(base.summer);
  if (nextSummer === null) {
    return keep(baseViscosity, "Штатная вязкость уже максимальная в линейке: повышать некуда");
  }

  // Кандидаты: та же зимняя ступень + следующая летняя (0W-20 → 0W-30),
  // и распространённая практика 5W-«та же летняя» (0W-30 ≈ 5W-30 по лету).
  const primary = formatViscosity({ winter: base.winter, summer: nextSummer });
  const alternate = base.winter === 0 ? formatViscosity({ winter: 5, summer: nextSummer }) : null;
  // От 300 тыс. км — ещё и ступень по зиме (5W-40 → 10W-40, 0W-30 → 10W-30).
  // Турбомотору не предлагается: густое на холодную душит подачу к турбине.
  const isHeavy = query.mileageKm >= HIGH_MILEAGE_HEAVY_KM && query.aspiration !== "turbocharged";
  const heavyWinter = base.winter === 0 ? 10 : Math.min(base.winter + 5, 15);
  const heavy = isHeavy ? formatViscosity({ winter: heavyWinter, summer: nextSummer }) : null;
  const candidates = [...new Set([primary, alternate, heavy].filter((candidate): candidate is string => Boolean(candidate)))];

  const allowed = thirdParty ? [] : [...new Set([...listedAlternatives, ...specificationAllowedViscosities(specification)])];
  const approvedCandidates = candidates.filter((candidate) => allowed.includes(candidate));

  const suggested = approvedCandidates.length ? approvedCandidates : candidates;
  const approvedByManual = approvedCandidates.length > 0;

  // Жёсткое правило турбомоторов: вязкость гуще разрешённой руководством
  // не предлагается вовсе — страдает подача масла к турбине.
  if (query.aspiration === "turbocharged" && !approvedByManual) {
    return keep(
      baseViscosity,
      "Турбомотор: более густая вязкость не входит в допущенные руководством — остаёмся на штатной, при расходе масла сначала диагностика турбины и уплотнений",
    );
  }

  const warnings: string[] = [];
  if (!approvedByManual) {
    warnings.push("Предложенная вязкость не подтверждена руководством: перед заливкой сверить допустимые вязкости для этого двигателя");
  }
  if (query.aspiration === "turbocharged") {
    warnings.push("Турбомотор: не подниматься выше одной ступени и не выходить за допуски руководства — страдает подача масла к турбине");
  }
  if (isVeryOld) {
    warnings.push("Старый двигатель: если исторически заливалось одно масло без расхода — оставить его, резкая смена вязкости не нужна");
  }
  if (heavy && suggested.includes(heavy)) {
    warnings.push(`${heavy} — только при заметном расходе масла и зимах не холоднее −25 °C; при более холодных зимах оставаться на ${primary}`);
  }

  if (query.mileageKm >= HIGH_MILEAGE_HEAVY_KM) {
    return {
      level: "recommend",
      baseViscosity,
      suggestedViscosities: suggested,
      approvedByManual,
      reason: `Пробег ${Math.round(query.mileageKm / 1000)} тыс. км: износ существенный — ступень вязкости выше (${primary}) держит давление и снижает угар${heavy && suggested.includes(heavy) ? `, при большом расходе допустимо ${heavy}` : ""}`,
      warnings,
    };
  }
  if (query.mileageKm >= HIGH_MILEAGE_FIRM_KM) {
    return {
      level: "recommend",
      baseViscosity,
      suggestedViscosities: suggested,
      approvedByManual,
      reason: `Пробег ${Math.round(query.mileageKm / 1000)} тыс. км: зазоры увеличены, ступень вязкости выше (${suggested.join(" / ")}) держит давление и снижает угар`,
      warnings,
    };
  }
  return {
    level: "consider",
    baseViscosity,
    suggestedViscosities: suggested,
    approvedByManual,
    reason: `Пробег ${Math.round(query.mileageKm / 1000)} тыс. км: при заметном расходе масла на угар можно перейти на ${suggested.join(" / ")}`,
    warnings,
  };
}

/** Достаёт допустимые вязкости из примечаний спецификации, если провайдер их передал. */
function specificationAllowedViscosities(specification: OilSpecification): string[] {
  const source = `${specification.note ?? ""}`;
  return [...source.toUpperCase().matchAll(/(\d{1,2})W-?(\d{1,2})/g)]
    .map((match) => `${Number(match[1])}W-${Number(match[2])}`)
    .filter((value, index, all) => all.indexOf(value) === index);
}

export type SpecificationAdvice = {
  specificationIndex: number;
  component: string;
  advice: HighMileageAdvice;
};

/** Советы для всех моторных спецификаций из ответа подбора. */
export function adviseForSpecifications(specifications: OilSpecification[], query: HighMileageQuery): SpecificationAdvice[] {
  return specifications.flatMap((specification, specificationIndex) => {
    const advice = adviseHighMileageOil(specification, query);
    return advice ? [{ specificationIndex, component: specification.component, advice }] : [];
  });
}

/**
 * Строит псевдоспецификации с повышенной вязкостью, чтобы прогнать их через
 * стандартный подбор по каталогу и показать складские масла для большого
 * пробега отдельным списком.
 */
export function highMileageSpecifications(specifications: OilSpecification[], adviceList: SpecificationAdvice[]): OilSpecification[] {
  return adviceList.flatMap(({ specificationIndex, advice }) => {
    if (!advice.suggestedViscosities.length) return [];
    const specification = specifications[specificationIndex];
    if (!specification) return [];
    return advice.suggestedViscosities.map((viscosity) => ({
      ...specification,
      viscosity,
      component: highMileageComponent(specification.component),
      note: advice.reason,
      referenceProducts: [],
    }));
  });
}
