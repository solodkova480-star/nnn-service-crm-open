/**
 * Человеческое название модификации.
 *
 * Каталог отвечает строкой вида
 * «Cars - Toyota (EU) - Corolla, E18 (2013-2018) - Corolla 1.6 VVT-i (90 kW) (2013-2018)».
 * Менеджер за стойкой не обязан знать, что E18 и E170 — это заводские индексы
 * кузова одного и того же поколения на разных рынках, а «Cars -» вообще ничего
 * не значит. Он видит частокол из букв и цифр и выбирает наугад — а от выбора
 * зависит, какое масло зальют в мотор.
 *
 * Здесь строка разбирается на понятные части: двигатель, мощность, годы
 * выпуска, рынок. Кузовной код не выбрасывается — он остаётся в конце, потому
 * что по нему сверяются с наклейкой под капотом, — но перестаёт быть главным.
 */

/** Рынок, для которого каталог публикует модификацию. */
const MARKETS: Record<string, string> = {
  EU: "Европа",
  RUS: "Россия и СНГ",
  USA: "США",
  MEX: "Мексика",
  FAW: "Китай (FAW)",
  GAC: "Китай (GAC)",
  SAIC: "Китай (SAIC)",
  JPN: "Япония",
  KOR: "Корея",
  AUS: "Австралия",
  IND: "Индия",
  BRA: "Бразилия",
};

export type ModificationLabelParts = {
  /** Что показать крупно: «Corolla 1.6 VVT-i · 90 кВт». */
  title: string;
  /** Годы выпуска: «2013–2018» или «с 2016». */
  years: string;
  /** Рынок по-русски. */
  market: string;
  /** Кузовной код: E18, E170, W204. */
  bodyCode: string;
  /** Готовая строка для списка. */
  display: string;
};

/** «(2013-2018)», «(2016- )», «(2013–2019)» → человеческий диапазон. */
function readYears(value: string): string {
  const match = value.match(/\((\d{4})\s*[-–—]\s*(\d{4})?\s*\)/);
  if (!match) {
    const single = value.match(/\((\d{4})\)/);
    return single ? single[1] : "";
  }
  return match[2] ? `${match[1]}–${match[2]}` : `с ${match[1]}`;
}

function stripYears(value: string): string {
  return value.replace(/\(\s*\d{4}\s*[-–—]?\s*\d{0,4}\s*\)/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** Мощность в лейбле каталог пишет как «(90 kW)» — переводим на русский. */
function readPower(value: string): { text: string; rest: string } {
  const match = value.match(/\((\d{2,4})\s*(kw|кВт|hp|ps|л\.?\s?с\.?)\s*\)/i);
  if (!match) return { text: "", rest: value };
  const amount = Number(match[1]);
  const isKw = /kw|квт/i.test(match[2]);
  return {
    text: isKw ? `${amount} кВт` : `${Math.round(amount * 0.7355)} кВт`,
    rest: value.replace(match[0], " ").replace(/\s{2,}/g, " ").trim(),
  };
}

export function parseModificationLabel(raw: string): ModificationLabelParts {
  const clean = String(raw ?? "").replace(/^Cars\s*-\s*/i, "").trim();
  const segments = clean.split(/\s+-\s+/).map((part) => part.trim()).filter(Boolean);

  // Рынок каталог пишет в скобках у марки: «Toyota (EU)».
  const marketCode = segments[0]?.match(/\(([A-Z]{2,4})\)/)?.[1]?.toUpperCase() ?? "";
  const market = MARKETS[marketCode] ?? (marketCode ? marketCode : "");

  // Кузов — во втором сегменте после запятой: «Corolla, E18 (2013-2018)».
  const modelSegment = segments[1] ?? "";
  const bodyCode = stripYears(modelSegment.split(",")[1] ?? "").trim();

  const modificationSegment = segments[segments.length - 1] ?? clean;
  const years = readYears(modificationSegment) || readYears(modelSegment);
  const power = readPower(stripYears(modificationSegment));
  const title = [power.rest, power.text].filter(Boolean).join(" · ").replace(/\s{2,}/g, " ").trim();

  const display = [
    title || clean,
    years,
    market,
    bodyCode ? `кузов ${bodyCode}` : "",
  ].filter(Boolean).join(" · ");

  return { title: title || clean, years, market, bodyCode, display };
}

/** Короткая строка для списка модификаций. */
export function humanModificationLabel(raw: string): string {
  return parseModificationLabel(raw).display;
}
