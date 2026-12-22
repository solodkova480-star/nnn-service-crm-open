/**
 * Разбор корейского VIN своими силами.
 *
 * Открытый декодер NHTSA отказывается читать VIN корейского внутреннего рынка:
 * у него не сходится контрольный разряд (девятая позиция там не контрольная) и
 * возвращается пустая марка. Для менеджера это выглядит как «автомобиль не
 * найден в открытых источниках» — при том, что марка и модельная линия записаны
 * в самом номере и читаются без всякого сервиса.
 *
 * Здесь разбирается то, что стандартизировано и проверяемо: марка по WMI
 * (первые три знака — завод), модельная линия по четвёртой позиции и модельный
 * год по десятой. Комплектация, кузов и мотор кодируются позициями 5–8
 * по-своему у каждого производителя и года — их не угадываем.
 */

import { chinaAssembly } from "./china-assembly.ts";

export type KoreanVinIdentity = {
  make: string;
  /** Модель, если её удалось прочитать по модельной линии однозначно. */
  model?: string;
  /**
   * Модели, между которыми буква линии не различает.
   *
   * У Kia код «P» с 2016 по 2020 год служит и Sportage, и Sorento — это разные
   * машины с разными фильтрами. Угадывать нельзя, промолчать жалко: менеджер
   * видит два варианта и уточняет по машине во дворе за несколько секунд.
   */
  modelCandidates?: string[];
  /** Модельный год по десятой позиции. */
  modelYear?: number;
  /** Что именно прочитано — показывается менеджеру. */
  reason: string;
  /**
   * Машина собрана не в Корее и не в Европе — в Китае: двигатели и комплектации
   * там свои (Seltos 1.5 MPi Smartstream, которого нет ни у WIX, ни у MANN), и
   * европейские каталоги фильтров по такой машине подбирать не могут.
   */
  assembly?: { country: "Китай"; plant: string };
};

// Китайские заводы — общий модуль china-assembly.ts: марка по WMI читается,
// а модельная линия по четвёртой позиции — нет (кодировка у заводов КНР своя).

/** Заводы корейских марок: первые три знака VIN. */
const KOREAN_WMI: Record<string, string> = {
  KMH: "Hyundai",
  KM8: "Hyundai",
  KMF: "Hyundai",
  KMJ: "Hyundai",
  TMA: "Hyundai",
  NLH: "Hyundai",
  X7L: "Renault",
  KNA: "Kia",
  KNB: "Kia",
  KNC: "Kia",
  KND: "Kia",
  KNE: "Kia",
  KNM: "Renault Samsung",
  U5Y: "Kia",
  // Казахстан: однобрендовые заводы Astana Motors (Hyundai Trans Kazakhstan,
  // Алматы) и Kia Qazaqstan (Костанай). VIN повторяет корейский VDS —
  // отличается только кодом завода и одиннадцатым знаком, поэтому модельная
  // линия и модельный год читаются той же таблицей.
  MXH: "Hyundai",
  MXR: "Kia",
  U6Y: "Kia",
  KMT: "Genesis",
  KL3: "Chevrolet",
  KL1: "Chevrolet",
  KL5: "Chevrolet",
  KL7: "Chevrolet",
  KL8: "Chevrolet",
  XWB: "Chevrolet",
  XW8: "Volkswagen",
  Z94: "Hyundai",
  Z8T: "Kia",
  X4X: "Kia",
};

/**
 * Модельная линия Hyundai — четвёртая позиция VIN. Одна буква служит нескольким
 * поколениям разных лет, поэтому у каждой записи свой период: модельный год
 * из десятой позиции выбирает нужную.
 *
 * Источник: Wikibooks, «Vehicle Identification Numbers (VIN codes) / Hyundai»,
 * таблица Position 4 — Model Line. Сверено на живых VIN казахстанских машин.
 */
const HYUNDAI_MODEL_LINE: Record<string, Array<{ model: string; from?: number; to?: number; wmi?: string[] }>> = {
  A: [{ model: "i10" }],
  B: [{ model: "Sonata", from: 1989, to: 1994 }, { model: "i20", from: 2008 }],
  C: [{ model: "Sonata", from: 1995, to: 1998 }, { model: "Accent", from: 2000, to: 2022 }],
  D: [{ model: "Elantra", from: 2001, to: 2020 }],
  E: [{ model: "Sonata", from: 2006, to: 2022 }],
  F: [
    { model: "XG", from: 1998, to: 2005 },
    { model: "Grandeur", from: 2006, to: 2018 },
    { model: "Genesis G80", from: 2019, to: 2020 },
    { model: "Genesis G90", from: 2019 },
  ],
  G: [{ model: "Genesis", from: 2009, to: 2016 }, { model: "Equus", from: 2011, to: 2016 }],
  H: [{ model: "Tiburon", from: 2003, to: 2008 }, { model: "Genesis Coupe", from: 2010, to: 2016 }, { model: "Kona", from: 2024 }],
  J: [{ model: "Elantra", from: 1992, to: 2000 }, { model: "Tucson", from: 2005 }],
  K: [{ model: "Kona", from: 2018, to: 2023 }],
  L: [{ model: "Excel", from: 1986, to: 1989 }, { model: "Sonata", from: 2020 }, { model: "Elantra", from: 2021 }],
  R: [{ model: "Palisade", from: 2019 }],
  S: [{ model: "Santa Fe", from: 2001, to: 2023 }],
  T: [{ model: "Veloster", from: 2012, to: 2022 }],
  W: [{ model: "Sonata", from: 1999, to: 2005 }],
  Z: [{ model: "Santa Fe", from: 2011, to: 2018 }],
};

/**
 * Модельная линия Kia — та же четвёртая позиция, что и у Hyundai. Код завода на
 * неё не влияет: KNDP, U5YP и 5XYP одинаково означают Sportage.
 *
 * Источник: Wikibooks, «VIN codes / KIA», Position 4 — Vehicle Line. Строки,
 * отмеченные ниже как сверенные, подтверждены живыми ответами декодера NHTSA
 * на реальные номера.
 */
const KIA_MODEL_LINE: Record<string, Array<{ model: string; from?: number; to?: number; wmi?: string[] }>> = {
  // Rio под кодом «A» — мексиканской сборки (3KP), под «D» — корейской.
  A: [{ model: "Rio", from: 2018, to: 2023, wmi: ["3KP"] }, { model: "EV9", from: 2024 }],
  C: [{ model: "Niro", from: 2017, to: 2021 }, { model: "EV6", from: 2022 }],
  D: [{ model: "Rio", from: 2010 }],
  E: [{ model: "Stinger", from: 2018, to: 2020 }, { model: "Seltos", from: 2021 }],
  F: [{ model: "Cerato", from: 2010, to: 2024 }, { model: "K4", from: 2025 }],
  G: [{ model: "Optima", from: 2010, to: 2020 }, { model: "K5", from: 2021 }],
  H: [{ model: "Carens", from: 2010, to: 2017 }],
  J: [{ model: "Soul", from: 2010, to: 2025 }],
  K: [{ model: "Sorento", from: 2011, to: 2015 }, { model: "Sportage", from: 2010, to: 2010 }, { model: "Mohave", from: 2010, to: 2011, wmi: ["KNA", "KND"] }],
  L: [{ model: "Cadenza", from: 2014, to: 2020 }, { model: "K900", from: 2013, to: 2018 }],
  M: [{ model: "Carnival", from: 2010, to: 2021 }],
  N: [{ model: "Carnival", from: 2022 }],
  // Telluride собирают только в Джорджии, поэтому он привязан к тамошнему
  // коду завода: без этого «P» 2020 года читался бы и как Sportage, и как
  // Telluride, а в Казахстане ездит первый.
  P: [{ model: "Sportage", from: 2011 }, { model: "Sorento", from: 2016, to: 2020 }, { model: "Telluride", from: 2020, to: 2025, wmi: ["5XY"] }],
  R: [{ model: "Sorento", from: 2021 }],
  S: [{ model: "K900", from: 2019, to: 2020 }],
};

/**
 * Заводы, которые выпускают машины сразу двух марок под одним кодом.
 *
 * Z94 — Санкт-Петербург: с одного конвейера сходят Hyundai Solaris и Kia Rio,
 * и у обоих четвёртая позиция «C». Записать такой номер в одну марку значит
 * подобрать питерскому Rio фильтры от Accent.
 */
const SHARED_WMI: Record<string, string[]> = { Z94: ["Hyundai", "Kia"] };

/** Модельный год по десятой позиции VIN. Буквы I, O, Q, U, Z и ноль не используются. */
const YEAR_CODES = "ABCDEFGHJKLMNPRSTVWXY123456789";

/**
 * Модельный год по десятой позиции. Код повторяется каждые тридцать лет, поэтому
 * из двух вариантов берётся тот, что ближе к нашему времени: машина, приехавшая
 * на замену масла, почти наверняка младше тридцати лет. Если известен год из
 * техпаспорта, лучше довериться ему — здесь только оценка.
 */
export function vinModelYear(vin: string, referenceYear = new Date().getFullYear()): number | undefined {
  const code = vin.trim().toUpperCase()[9];
  if (!code) return undefined;
  const index = YEAR_CODES.indexOf(code);
  if (index < 0) return undefined;
  // Цикл начался в 1980 году и повторяется каждые 30 лет.
  const candidates = [1980 + index, 2010 + index, 2040 + index];
  const plausible = candidates.filter((year) => year <= referenceYear + 1);
  return plausible.length ? plausible[plausible.length - 1] : candidates[0];
}

export function decodeKoreanVin(vin: string, hints: { year?: string; make?: string } = {}): KoreanVinIdentity | null {
  const value = vin.trim().toUpperCase();
  if (value.length !== 17) return null;
  const chinese = chinaAssembly(value, { make: hints.make });
  if (chinese) {
    // Только корейские марки: остальные китайские заводы читает общий модуль.
    if (!chinese.make || !["Kia", "Hyundai", "Genesis"].includes(chinese.make)) return null;
    const modelYear = vinModelYear(value) ?? (Number(hints.year) || undefined);
    return {
      make: chinese.make,
      modelYear,
      assembly: { country: "Китай", plant: chinese.plant },
      reason: `VIN прочитан: марка по коду завода ${value.slice(0, 3)} — китайская сборка (${chinese.plant})${modelYear ? `, модельный год ${modelYear}` : ""}. Двигатели и комплектации отличаются от корейских и европейских: каталоги WIX/MANN/LYNX по такой машине применимости не дают, фильтры сверяйте по OEM-номеру снятой детали.`,
    };
  }
  const make = KOREAN_WMI[value.slice(0, 3)];
  if (!make) return null;

  // Модельный год из VIN и год выпуска из техпаспорта — разные вещи: машина
  // 2019 года выпуска бывает модельного 2018. Линию выбирает именно модельный
  // год, потому что производитель нарезает поколения по нему; год из
  // техпаспорта идёт в запас, когда десятая позиция нечитаема.
  const vinYear = vinModelYear(value);
  const passportYear = Number(hints.year) || undefined;
  const modelYear = vinYear ?? passportYear;
  const lineYear = vinYear ?? passportYear;
  const reasons = [`марка по коду завода ${value.slice(0, 3)}`];

  // Питерский конвейер выпускает Hyundai и Kia под одним кодом завода: марку
  // берём из техпаспорта, если менеджер её ввёл, а модельную линию не читаем
  // вовсе — таблицы у марок разные, и буква «C» означала бы Accent там, где
  // стоит Rio.
  const shared = SHARED_WMI[value.slice(0, 3)];
  const hintedMake = shared?.find((candidate) => candidate.toUpperCase() === (hints.make ?? "").trim().toUpperCase());
  const resolvedMake = hintedMake ?? make;
  if (shared && !hintedMake) reasons.push(`завод общий для ${shared.join(" и ")} — марку сверьте с техпаспортом`);

  let model: string | undefined;
  let modelCandidates: string[] | undefined;
  const table = shared && !hintedMake ? null
    : resolvedMake === "Kia" ? KIA_MODEL_LINE
    : resolvedMake === "Hyundai" || resolvedMake === "Genesis" ? HYUNDAI_MODEL_LINE
    : null;
  if (table) {
    const wmi = value.slice(0, 3);
    // Часть моделей выпускается на одном заводе: код завода отсекает их там,
    // где они иначе спорили бы за ту же букву линии.
    const line = (table[value[3]] ?? []).filter((entry) => !entry.wmi || entry.wmi.includes(wmi));
    const matched = lineYear
      ? line.filter((entry) => (!entry.from || lineYear >= entry.from) && (!entry.to || lineYear <= entry.to))
      : [];
    // Без года берём вариант только когда он единственный: одна буква служит
    // нескольким поколениям, и «примерно та модель» здесь хуже, чем ничего.
    const options = matched.length ? matched : line.length === 1 ? line : [];
    if (options.length === 1) {
      model = options[0].model;
      reasons.push(`модельная линия «${value[3]}»`);
    } else if (options.length > 1) {
      // Kia «P» в 2016–2020 — и Sportage, и Sorento. Показываем оба: выбрать
      // за менеджера здесь означало бы подобрать фильтры к чужой машине.
      modelCandidates = [...new Set(options.map((entry) => entry.model))];
      reasons.push(`линия «${value[3]}» — это ${modelCandidates.join(" или ")}, уточните по машине`);
    }
  }

  if (modelYear) reasons.push(`модельный год ${modelYear}`);
  return { make: resolvedMake, model, modelCandidates, modelYear, reason: `VIN прочитан: ${reasons.join(", ")}` };
}
