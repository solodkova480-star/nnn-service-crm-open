/**
 * Спор двух источников о моторном масле: каталог по модели против руководства
 * по коду двигателя.
 *
 * Каталоги масляных брендов подбирают по названию модели, а название живёт
 * дольше машины. «Renault Duster» — это и 2.0 F4R 2012 года, и 1.3 TCe 2021-го;
 * первому по руководству положено 5W-40, второму — 5W-30 с допуском RN17.
 * Каталог, не разобравшись в поколении, отвечает первым и уверенно — и его
 * ответ побеждал, потому что справочник по коду мотора стоит в цепочке
 * последним и вызывается, только когда масла нет вообще.
 *
 * Правило здесь простое: код двигателя точнее названия модели. Если каталог
 * фильтров опознал мотор, а руководство производителя знает этот мотор, то
 * спецификация берётся из руководства. Ответ каталога не выбрасывается — он
 * остаётся в примечании, чтобы расхождение было видно человеку, а не спрятано.
 */

import { engineCodeFitsDisplacement } from "./engine-displacement.ts";
import { findEngineOilReference, referenceCapacityLitres } from "./engine-oil-reference.ts";
import type { OilSpecification } from "./oil-provider-chain.ts";

/** Классы вязкости SAE из строки вида «0W-40 / 5W-40 / 15W-40». */
export function viscosityGrades(value: string): string[] {
  return [...String(value ?? "").toUpperCase().matchAll(/\b(\d{1,2}W)\s*-?\s*(\d{1,2})\b/g)]
    .map((match) => `${match[1]}-${match[2]}`);
}

/**
 * Источники расходятся, если ни один класс вязкости не совпадает. Каталог часто
 * перечисляет несколько допустимых классов — пересечение хотя бы по одному
 * означает, что спора нет.
 */
export function viscosityConflict(catalogViscosity: string, referenceViscosity: string): boolean {
  const catalog = viscosityGrades(catalogViscosity);
  const reference = viscosityGrades(referenceViscosity);
  if (!catalog.length || !reference.length) return false;
  return !reference.some((grade) => catalog.includes(grade));
}

export type EngineOverrideResult = {
  specifications: OilSpecification[];
  /** Что именно заменили — для журнала и для сообщения менеджеру. */
  replaced: { code: string; from: string; to: string; reason: "conflict" | "narrowed" } | null;
};

/**
 * Заменяет моторную спецификацию на данные руководства по коду двигателя,
 * если каталог по модели предложил другую вязкость.
 */
export function applyEngineCodeOverride(
  specifications: OilSpecification[],
  engineCodes: Array<string | undefined>,
  options: {
    fuelType?: "gasoline" | "diesel";
    codeSource?: string;
    make?: string;
    engineDisplacementCc?: string | number;
    /** Кузов машины: у одного мотора в разных кузовах картер бывает разный. */
    bodyCodes?: string[];
    /**
     * Коды, у которых запись справочника к этой машине заводским документом
     * не подтверждена (4A30 у Pajero Mini H51A/H56A): каталог масел они не
     * перебивают — как и записи по сторонним каталогам.
     */
    unconfirmedEngineCodes?: string[];
  } = {},
): EngineOverrideResult {
  // Код, противоречащий объёму из техпаспорта, до справочника не доходит.
  // Так в подбор попал 1JZ-GE — рядная «шестёрка» 2,5 л — для Crown Majesta с
  // 4292 см³, и вместе с кодом приехали вязкость и объём заливки от чужого
  // мотора. Серия двигателя жёстко определяет рабочий объём, поэтому такие
  // сочетания видно сразу.
  const codes = engineCodes.filter((code) => engineCodeFitsDisplacement(code, options.engineDisplacementCc));
  const match = findEngineOilReference(codes, { make: options.make });
  if (!match) return { specifications, replaced: null };
  if ((options.unconfirmedEngineCodes ?? []).some((code) => findEngineOilReference([code], { make: options.make })?.code === match.code)) {
    return { specifications, replaced: null };
  }
  const capacityLitres = referenceCapacityLitres(match, options.bodyCodes);
  // Дизельная запись не должна подменить бензиновую спецификацию и наоборот.
  if (match.fuelType && options.fuelType && match.fuelType !== options.fuelType) {
    return { specifications, replaced: null };
  }
  // Код мотора точнее названия модели, но только когда за кодом стоит
  // руководство производителя. Запись по сторонним каталогам (4A31 Pajero
  // Junior) каталог масел не перебивает: она нужна, когда масла нет вовсе, а
  // не для спора с источником, который машину знает.
  if (match.verification === "third_party") return { specifications, replaced: null };
  const index = specifications.findIndex((specification) => specification.system === "engine"
    && String(specification.viscosity ?? "").trim().length > 0);
  if (index < 0) return { specifications, replaced: null };

  const current = specifications[index];
  const catalogGrades = viscosityGrades(current.viscosity);
  const conflict = viscosityConflict(current.viscosity, match.viscosity);
  // Каталог сплошь и рядом отдаёт веер: «0W-30 / 0W-40 / 10W-30 / 5W-30 /
  // 5W-40 / 15W-40 / 20W-50». Формально спора с руководством нет — нужный
  // класс в списке есть, — но механику этот список ничего не говорит: он
  // должен знать, что лить, а не из чего выбирать. Если руководство по коду
  // мотора называет один класс, он и становится рекомендацией, а остальное
  // уходит в примечание как допустимое.
  const fanOut = catalogGrades.length > 1;
  if (!conflict && !fanOut) {
    // Вязкость сошлась, но заправочный объём каталога и руководства расходятся
    // систематически: подборщик отдаёт свою цифру, и она стабильно больше
    // заводской — у Hyundai Grandeur 2.4 это 6,1 л против 4,8 по руководству,
    // у Camry 2.5 — 5,3 против 4,5. Литр лишнего масла в картере вспенивается
    // коленвалом и выдавливает сальники, поэтому объём берётся из руководства
    // даже тогда, когда спорить о классе не о чем.
    if (!capacityLitres) return { specifications, replaced: null };
    const manualCapacity = `${capacityLitres} л с фильтром`;
    if (current.capacity === manualCapacity) return { specifications, replaced: null };
    const corrected = [...specifications];
    corrected[index] = {
      ...current,
      capacity: manualCapacity,
      note: [
        current.note,
        `Заправочный объём — по руководству для мотора ${match.code}${current.capacity ? ` (каталог показывал ${current.capacity})` : ""}. Долить до уровня по щупу.`,
      ].filter(Boolean).join(" · "),
    };
    return {
      specifications: corrected,
      replaced: { code: match.code, from: current.capacity || "объём не указан", to: manualCapacity, reason: "narrowed" },
    };
  }

  const origin = options.codeSource ? ` (${options.codeSource})` : "";
  // Классы, которые руководство прямо разрешает как замену основного.
  const allowedByManual = (match.allowedViscosities ?? []).filter((grade) => catalogGrades.includes(grade));
  const explanation = conflict
    ? `Каталог по названию модели предлагал ${current.viscosity} — данные разошлись, взято руководство производителя по мотору.`
    : `Каталог перечислял ${catalogGrades.length} класса вязкости (${current.viscosity}); руководство по этому мотору называет один.`;
  const allowedNote = allowedByManual.length
    ? ` Руководство допускает также ${allowedByManual.join(", ")}.`
    : "";
  const replacement: OilSpecification = {
    ...current,
    viscosity: match.viscosity,
    approvals: match.approvals,
    capacity: capacityLitres ? `${capacityLitres} л с фильтром` : current.capacity,
    source: match.source,
    sourceUrl: match.sourceUrl,
    note: [
      `Подобрано по коду двигателя ${match.code}${origin}${match.note ? `: ${match.note}` : ""}`,
      explanation + allowedNote,
      "Сверьте с руководством машины.",
    ].join(" "),
  };
  const next = [...specifications];
  next[index] = replacement;
  return {
    specifications: next,
    replaced: { code: match.code, from: current.viscosity, to: match.viscosity, reason: conflict ? "conflict" : "narrowed" },
  };
}
