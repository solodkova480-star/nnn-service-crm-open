import { canonicalizeApprovals, singleApprovalMatches } from "./oil-catalog-match.ts";

/**
 * Сравнение нашего каталога с требованием к машине — как информация.
 *
 * Карточка RAVENOL (и справочники CRM) говорят, какая вязкость и какие
 * спецификации нужны узлу. Здесь каждое наше масло сверяется с этим
 * требованием: какая вязкость совпала, какие допуски есть, каких нет. Итог
 * нужен, чтобы поднять подходящие масла со склада наверх и подписать, ЧТО
 * именно совпало. Ничего не запрещается: менеджер может выбрать любое масло,
 * а сравнение только подсказывает.
 */

export type OilRequirement = {
  /** Допустимые вязкости по порядку предпочтения: первая — штатная. */
  viscosities: string[];
  /**
   * Допуски, которые требует производитель машины (руководство, справочник
   * CRM, Olyslager). Их отсутствие у масла показывается как «нет».
   */
  approvals: string[];
  /**
   * Спецификации рекомендованных RAVENOL масел. Это широкий список (объединение
   * по всем продуктам), поэтому он только добавляет совпадения и никогда не
   * записывает масло в «не хватает».
   */
  standards?: string[];
};

export type ComparableOil = {
  id: number;
  name: string;
  viscosity: string;
  approvals: string;
};

export type OilComparison = {
  productId: number;
  /** Вязкость масла есть среди допустимых. */
  viscosityMatch: boolean;
  /** Вязкость масла — штатная (первая в списке). */
  viscosityPrimary: boolean;
  /** Совпавшие требования: «5W-30», «API SP», «ILSAC GF-6A»… */
  matched: string[];
  /** Требования производителя, которых у масла нет. */
  missing: string[];
  /** Для сортировки: выше — ближе к требованию. */
  score: number;
  /** Короткая подпись: «совпало: 5W-30 · API SP · ILSAC GF-6A» или «вязкость не та: 10W-40». */
  label: string;
};

/** «SAE 5W30» → «5W-30»; «ATF» и прочее — как есть в верхнем регистре. */
export function normalizeViscosity(value: string): string {
  const text = String(value ?? "").toUpperCase().replace(/SAE/g, "").replace(/\s+/g, "");
  const grade = text.match(/^(\d{1,2})W-?(\d{1,2})$/);
  if (grade) return `${grade[1]}W-${grade[2]}`;
  return text;
}

/** Все вязкости из строки масла («5W-30 / 5W-40» у всесезонных линеек). */
function productViscosities(value: string): string[] {
  const grades = [...String(value ?? "").toUpperCase().matchAll(/(\d{1,2})\s*W\s*-?\s*(\d{1,2})/g)].map((match) => `${match[1]}W-${match[2]}`);
  return grades.length ? grades : [normalizeViscosity(value)].filter(Boolean);
}

/** Из широкого списка спецификаций — только общие классы (API, ILSAC, ACEA, JASO): OEM-допуски чужих продуктов сюда не относятся. */
function generalStandards(standards: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of standards) {
    const canonical = canonicalizeApprovals(String(raw ?? "").trim());
    for (const part of canonical.split(/\s*;\s*/)) {
      const value = part.trim();
      if (!/^(API|ILSAC|ACEA|JASO)\b/i.test(value)) continue;
      const key = value.toUpperCase().replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(value);
    }
  }
  return result;
}

/**
 * Сверка одного допуска с текстом масла — с памятью. Каждая сверка заново
 * канонизирует и допуск, и весь текст допусков масла (десяток регулярок), а
 * стойка сверяет весь каталог с требованием на каждом ответе подбора и
 * RAVENOL: ~125 мс на пересчёт при 220 маслах. Пары «допуск × текст масла»
 * повторяются от пересчёта к пересчёту — ответ не меняется, берём из памяти.
 * Память ограничена, чтобы не расти весь день открытой стойки.
 */
const APPROVAL_MEMO_LIMIT = 50_000;
const approvalMemo = new Map<string, boolean>();
function approvalMatchesMemo(approval: string, productText: string): boolean {
  const key = `${approval}\u0001${productText}`;
  const known = approvalMemo.get(key);
  if (known !== undefined) return known;
  const result = singleApprovalMatches(approval, productText);
  if (approvalMemo.size >= APPROVAL_MEMO_LIMIT) approvalMemo.clear();
  approvalMemo.set(key, result);
  return result;
}

/** Порядок по названию — один сборщик на модуль, а не localeCompare на каждое сравнение. */
const byName = new Intl.Collator("ru");

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toUpperCase().replace(/\s+/g, " ").trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Требование, разобранное один раз на весь каталог, а не заново на каждое масло. */
type PreparedRequirement = { wanted: string[]; required: string[]; standards: string[] };

function prepareRequirement(requirement: OilRequirement): PreparedRequirement {
  return {
    wanted: unique(requirement.viscosities.map(normalizeViscosity).filter(Boolean)),
    required: unique(requirement.approvals.map((item) => String(item ?? "").trim()).filter(Boolean)),
    // Канонизация трёх десятков спецификаций RAVENOL — самое дорогое в сверке;
    // раньше она повторялась для каждого масла каталога.
    standards: generalStandards(requirement.standards ?? []),
  };
}

export function compareOil(product: ComparableOil, requirement: OilRequirement): OilComparison {
  return comparePrepared(product, prepareRequirement(requirement));
}

function comparePrepared(product: ComparableOil, prepared: PreparedRequirement): OilComparison {
  const { wanted, required } = prepared;
  const offered = productViscosities(product.viscosity);
  const viscosityMatch = wanted.length > 0 && offered.some((grade) => wanted.includes(grade));
  const viscosityPrimary = wanted.length > 0 && offered.includes(wanted[0]);
  // Название — отдельным пунктом: иначе «ACEA C5 Kroon-Oil…» не читается как допуск.
  const productText = `${product.approvals ?? ""}; ${product.name ?? ""}`;

  const matchedRequired = required.filter((approval) => approvalMatchesMemo(approval, productText));
  const missing = required.filter((approval) => !matchedRequired.includes(approval));

  // Подсказки от RAVENOL: считаем только то, что у масла есть и что не
  // повторяет уже учтённые допуски производителя.
  const requiredKeys = new Set(matchedRequired.map((item) => item.toUpperCase()));
  const hints = prepared.standards
    .filter((standard) => !requiredKeys.has(standard.toUpperCase()))
    .filter((standard) => approvalMatchesMemo(standard, productText));

  const matchedViscosity = viscosityMatch ? offered.filter((grade) => wanted.includes(grade)) : [];
  const matched = unique([...matchedViscosity, ...matchedRequired, ...hints]);
  const score = (viscosityMatch ? 100 : 0) + (viscosityPrimary ? 10 : 0)
    + matchedRequired.length * 20 - missing.length * 15 + hints.length * 3;

  let label: string;
  if (!wanted.length && !required.length) label = "требование неизвестно";
  else if (!viscosityMatch && wanted.length) label = `вязкость не та: ${offered.join(" / ") || product.viscosity || "—"}`;
  else label = matched.length ? `совпало: ${matched.join(" · ")}` : "совпадений нет";
  if (missing.length && viscosityMatch) label += ` · нет: ${missing.join(", ")}`;

  return { productId: product.id, viscosityMatch, viscosityPrimary, matched, missing, score, label };
}

/**
 * Весь каталог по близости к требованию: сначала совпала вязкость и допуски,
 * внутри — по названию. Масла без совпадений остаются в списке ниже — их
 * тоже можно выбрать.
 */
export function rankCatalog<T extends ComparableOil>(products: T[], requirement: OilRequirement): Array<{ product: T; comparison: OilComparison }> {
  const prepared = prepareRequirement(requirement);
  return products
    .map((product) => ({ product, comparison: comparePrepared(product, prepared) }))
    .sort((left, right) => right.comparison.score - left.comparison.score
      || byName.compare(left.product.name, right.product.name));
}
