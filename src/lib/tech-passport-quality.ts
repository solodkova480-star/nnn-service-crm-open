/**
 * Насколько можно верить тому, что прочитано из техпаспорта.
 *
 * Зачем это появилось. Уверенность в разборе считалась так: «есть VIN — 99,
 * есть хоть что-то — 75, иначе 0». Это не уверенность, а подмена: VIN,
 * собранный из кириллических двойников и не прошедший бы контрольный разряд,
 * получал те же 99, что и идеально прочитанный. Менеджер видел «распознано
 * 99%» и не смотрел в поля. Наоборот, честно прочитанная японская машина с
 * коротким номером кузова (VIN у неё не бывает по определению) получала 75 и
 * выглядела подозрительной.
 *
 * Здесь уверенность складывается из проверок, которые можно предъявить:
 * контрольный разряд VIN, формат и код региона госномера, рамки правдоподобия
 * для года, объёма и мощности, перекрёстная сверка года из VIN с годом из
 * документа и мощности с объёмом. Каждое поле получает свою оценку, и поля
 * ниже порога уходят менеджеру на проверку, а не подставляются молча.
 *
 * Модуль намеренно без серверных зависимостей: те же проверки нужны и на
 * сервере, и в браузере, когда документ распознаётся резервным OCR на
 * устройстве менеджера. Один разбор — одна мера доверия.
 */

import type { DocumentKind, FieldOrigin } from "./tech-passport-fields.ts";

export type PassportFieldName =
  | "vin"
  | "plate"
  | "year"
  | "engineDisplacementCc"
  | "enginePowerKw"
  | "color"
  | "ownerName"
  | "make"
  | "model";

/** Откуда взялось значение: текстовый слой документа, распознавание картинки, дочитывание ИИ. */
export type PassportFieldOrigin = "text" | "ocr" | "ai";

export type PassportFieldReport = {
  value: string;
  confidence: number;
  origin: PassportFieldOrigin;
  /** Человеческая подсказка менеджеру: что именно не сошлось. Пустая строка — вопросов нет. */
  note: string;
};

export type PassportQuality = {
  fields: Record<PassportFieldName, PassportFieldReport>;
  /** Итоговая уверенность в разборе, 0–100. */
  confidence: number;
  /** Поля, на которые менеджер обязан посмотреть глазами. */
  needsReview: PassportFieldName[];
  /** Что именно вызвало сомнение — показывается человеку целиком. */
  warnings: string[];
};

export const PASSPORT_FIELD_NAMES: PassportFieldName[] = [
  "vin", "plate", "year", "engineDisplacementCc", "enginePowerKw", "color", "ownerName", "make", "model",
];

export const PASSPORT_FIELD_LABEL: Record<PassportFieldName, string> = {
  vin: "VIN",
  plate: "госномер",
  year: "год",
  engineDisplacementCc: "объём двигателя",
  enginePowerKw: "мощность",
  color: "цвет",
  ownerName: "владелец",
  make: "марка",
  model: "модель",
};

export const PASSPORT_ORIGIN_LABEL: Record<PassportFieldOrigin, string> = {
  text: "текст документа",
  ocr: "распознавание",
  ai: "дочитал ИИ",
};

/** Ниже этого порога поле подсвечивается и требует взгляда менеджера. */
export const PASSPORT_REVIEW_THRESHOLD = 70;

/**
 * Кириллические двойники латинских букв. Распознавание заведено сразу на трёх
 * языках (kaz+rus+eng) и свободно смешивает алфавиты внутри одного слова, а в
 * VIN и госномере алфавит только латинский — значит подмена лечится таблицей,
 * а не догадками. Казахские буквы сюда же: они лежат вне диапазона А-Я и
 * ломают наивные проверки.
 */
const CYRILLIC_TO_LATIN: Record<string, string> = {
  А: "A", В: "B", С: "C", Е: "E", Н: "H", К: "K", М: "M", О: "O", Р: "P", Т: "T", Х: "X", У: "Y",
  Ә: "A", Ғ: "F", Қ: "K", Ң: "H", Ө: "O", Ұ: "Y", Ү: "Y", Һ: "H", І: "I", Ѕ: "S", Ј: "J", З: "3",
};

/** Транслитерация букв для контрольного разряда VIN по ISO 3779. */
const VIN_LETTER_VALUE: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};

const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

/** Код модельного года в десятой позиции VIN. Цикл повторяется каждые 30 лет. */
const VIN_YEAR_CODES = "ABCDEFGHJKLMNPRSTVWXY123456789";

/** Коды регионов Казахстана: 01 Астана … 20 Ұлытау. Чего-то ещё в госномере быть не может. */
const KZ_REGION_MIN = 1;
const KZ_REGION_MAX = 20;

/**
 * Подписи полей с оборота карточки, где напечатана расшифровка, а не значения.
 *
 * Проверяются двумя условиями сразу: только в начале значения и только по
 * подписям своего поля. Прежде это был один общий список, и он искался
 * вхождением по всей строке — из-за чего «Model 3», «Model Y» и «Model S»
 * объявлялись расшифровкой и обнулялись, хотя у Tesla это и есть название
 * модели. Признак подписи — не наличие слова где-то внутри значения, а то, что
 * значение с неё начинается: на лицевой стороне поле начинается с данных, на
 * обороте — с названия поля. Ровно так это уже сделано в разборе
 * (FIELD_CAPTION_HEAD в tech-passport-fields.ts).
 *
 * Латинского MODEL в списке нет намеренно: кириллическое «МОДЕЛЬ» внутри
 * значения невозможно, а латинское — сплошь и рядом.
 */
const MAKE_MODEL_CAPTION_HEAD = /^(?:МАРКАСЫ|[ҮУ]ЛГІСІ|МАРКА(?!\p{L})|МОДЕЛЬ(?!\p{L})|САНАТЫ|КАТЕГОРИЯ(?!\p{L})|MAKE(?!\p{L})|CATEGORY(?!\p{L}))/u;

const FIELD_CAPTION_HEAD: Partial<Record<PassportFieldName, RegExp>> = {
  make: MAKE_MODEL_CAPTION_HEAD,
  model: MAKE_MODEL_CAPTION_HEAD,
  color: /^(?:Т[ҮУ]СІ|ЦВЕТ(?!\p{L})|COLOU?R(?!\p{L}))/u,
  ownerName: /^(?:МЕНШІК|ВЛАДЕЛЕЦ|СОБСТВЕННИК|OWNER(?!\p{L}))/u,
};

/** Приводит значение строгой формы (VIN, госномер) к латинице и выбрасывает разделители. */
export function toLatinCode(value: string): string {
  return value
    .toUpperCase()
    .split("")
    .map((character) => CYRILLIC_TO_LATIN[character] ?? character)
    .join("")
    .replace(/[^A-Z0-9-]/g, "");
}

/**
 * Детерминированный ремонт VIN. Букв I, O и Q в VIN не бывает вовсе — если они
 * там оказались, это ошибка чтения, и правится она однозначно: I→1, O→0, Q→0.
 * Гадать не приходится, поэтому исправление безопасно.
 *
 * Короткие номера кузова (UA1-1003618) сюда не попадают: у них своя форма, и
 * правила VIN к ним неприменимы.
 */
export function repairVin(value: string): string {
  const compact = toLatinCode(value).replace(/-/g, "");
  if (compact.length !== 17) return toLatinCode(value);
  return compact.replace(/I/g, "1").replace(/O/g, "0").replace(/Q/g, "0");
}

/** Контрольный разряд VIN (девятая позиция) по ISO 3779. */
export function isVinChecksumValid(vin: string): boolean {
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return false;
  let sum = 0;
  for (let index = 0; index < 17; index += 1) {
    const character = vin[index];
    const value: number | undefined = /\d/.test(character) ? Number(character) : VIN_LETTER_VALUE[character];
    if (value === undefined) return false;
    sum += value * VIN_WEIGHTS[index];
  }
  const remainder = sum % 11;
  return (remainder === 10 ? "X" : String(remainder)) === vin[8];
}

/**
 * Годы, которым может соответствовать десятая позиция VIN. Код цикличен, поэтому
 * подходящих года всегда два — 1985 и 2015, например.
 */
export function modelYearsFromVin(vin: string): number[] {
  if (vin.length !== 17) return [];
  const index = VIN_YEAR_CODES.indexOf(vin[9]);
  if (index < 0) return [];
  const currentYear = new Date().getFullYear();
  return [1980 + index, 2010 + index, 2040 + index].filter((year) => year >= 1980 && year <= currentYear + 1);
}

/**
 * Формы, которые ни при каких обстоятельствах не VIN: серия и номер
 * свидетельства (AJ99389679), номер бланка (VL00000001), номер электронного
 * документа eGov (2024-0455512). Все три стоят в документе рядом с VIN и
 * регулярно занимают его место, если ослабить правила разбора.
 */
function looksLikeDocumentNumber(value: string): boolean {
  return /^[A-Z]{2}\d{8}$/.test(value) || /^\d{4}-?\d{6,8}$/.test(value);
}

type PlateShape = { ok: boolean; region: number };

/** Госномер Казахстана: новый образец 123ABC02, старый A123BC07, мото и прицепы 123AB02. */
export function normalizePlate(value: string): { value: string; shape: PlateShape } {
  const compact = toLatinCode(value).replace(/-/g, "");
  const matched = /^(\d{3}[A-Z]{3}|[A-Z]\d{3}[A-Z]{2}|\d{3}[A-Z]{2})(\d{2})$/.exec(compact);
  if (!matched) return { value: compact, shape: { ok: false, region: 0 } };
  return { value: compact, shape: { ok: true, region: Number(matched[2]) } };
}

const numeric = (value: string) => Number(String(value).replace(",", ".").replace(/[^\d.]/g, ""));

/** Форма короткого номера кузова: буквенный код модели и шесть-восемь цифр. */
const BODY_NUMBER_SHAPE = /^[A-Z][A-Z0-9]{1,5}\d{6,8}$/;

/**
 * Документ сам объявил это номером кузова: значение пришло из поля 5 карточки
 * («VIN, кузов, шасси») или из-под подписи «Кузов №» на бумаге. Номер бланка и
 * серия свидетельства печатаются в другом месте — в поле 15 и внизу карточки,
 * без подписи, — поэтому в объявленном поле их не бывает по устройству
 * документа. Форма значения этого не показывает и показать не может.
 */
function bodyNumberIsDeclared(source: FieldOrigin | undefined, compact: string): boolean {
  return (source === "numbered" || source === "label") && BODY_NUMBER_SHAPE.test(compact);
}

function assessVin(raw: string, source?: FieldOrigin): PassportFieldReport {
  const empty: PassportFieldReport = { value: "", confidence: 0, origin: "text", note: "" };
  if (!raw.trim()) return empty;
  const latin = toLatinCode(raw);
  const compact = latin.replace(/-/g, "");
  const declared = bodyNumberIsDeclared(source, compact);

  // Дефис проверяется раньше чёрного списка, и это не мелочь. Номер кузова
  // Honda UA1-1003618 без дефиса сжимается в «UA11003618» — те же две буквы и
  // восемь цифр, что у серии свидетельства AJ99389679. Отличает их только
  // дефис: у служебных номеров его не бывает, а в номере кузова он есть.
  if (/^[A-Z0-9]{2,6}-\d{6,8}$/.test(latin)) {
    return { value: latin, confidence: 75, origin: "text", note: "" };
  }
  // Дефис, однако, доживает до оценки не всегда: распознавание его теряет, а
  // разбор снимает сам. Плоская строка «UA11003618» неотличима по форме от
  // серии свидетельства, и запрет по форме стирал номер кузова у каждой машины
  // внутреннего японского и корейского рынка — Honda Inspire, Toyota из
  // Японии, а таких в потоке сервиса много. Отличать надо не по форме, а по
  // происхождению: если разбор взял значение из поля, где документ объявляет
  // номер кузова, это номер кузова, что бы он ни напоминал.
  if (!declared && looksLikeDocumentNumber(compact)) {
    return { ...empty, note: "в поле VIN попал номер бланка или серия свидетельства — это не VIN" };
  }
  if (compact.length === 17) {
    const repaired = repairVin(raw);
    const illegalLetters = repaired !== compact;
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(repaired)) {
      return { value: repaired, confidence: 40, origin: "text", note: "в VIN есть знаки, которых в нём не бывает — сверьте с документом" };
    }
    if (isVinChecksumValid(repaired)) {
      return { value: repaired, confidence: illegalLetters ? 90 : 97, origin: "text", note: "" };
    }
    // Контрольный разряд у машин внутреннего японского и корейского рынка
    // часто просто не заполняют — отвергать такой VIN нельзя. У всех
    // остальных несошедшийся разряд почти всегда означает подменённый при
    // чтении символ, и такое поле обязано попасть менеджеру на проверку.
    const homeMarket = /^[JK]/.test(repaired);
    return {
      value: repaired,
      confidence: homeMarket ? 78 : 62,
      origin: "text",
      note: homeMarket
        ? "контрольный разряд VIN не сошёлся — у японских и корейских машин это норма"
        : "контрольный разряд VIN не сошёлся — скорее всего один символ прочитан неверно, сверьте с документом",
    };
  }
  if (/^[A-Z0-9]{2,6}\d{6,8}$/.test(compact) && compact.length >= 8) {
    // Тот же номер кузова, но дефис потерян при распознавании. Если документ
    // объявил поле номером кузова — вопросов нет; если значение подобрано по
    // форме в свободном тексте, принимаем, но просим менеджера взглянуть.
    return declared
      ? { value: latin, confidence: 80, origin: "text", note: "" }
      : { value: latin, confidence: 60, origin: "text", note: "похоже на короткий номер кузова — сверьте с документом" };
  }
  if (compact.length >= 11) {
    return { value: latin, confidence: 45, origin: "text", note: "длина VIN не 17 знаков — часть символов могла потеряться" };
  }
  return { value: latin, confidence: 30, origin: "text", note: "номер слишком короткий для VIN — сверьте с документом" };
}

function assessPlate(raw: string, documentKind?: DocumentKind): PassportFieldReport {
  if (!raw.trim()) return { value: "", confidence: 0, origin: "text", note: "" };
  // У чужого документа номер записан по другому стандарту: российский номер
  // кириллический, и код региона у него трёхзначный. Мерить его казахстанским
  // форматом бессмысленно, а приводить к латинице — вредно: разбор намеренно
  // сохранил написание из документа, и менеджер сверяет номер глазами именно с
  // ним. Проверить такой документ всё равно придётся целиком, поэтому поле
  // остаётся ниже порога и попадает в список на проверку.
  if (documentKind === "foreign") {
    return {
      value: raw.replace(/\s+/g, " ").trim(),
      confidence: 60,
      origin: "text",
      note: "госномер записан по стандарту другого государства — сверьте с документом",
    };
  }
  const { value, shape } = normalizePlate(raw);
  if (!shape.ok) return { value, confidence: 35, origin: "text", note: "госномер не похож на казахстанский формат" };
  if (shape.region < KZ_REGION_MIN || shape.region > KZ_REGION_MAX) {
    return { value, confidence: 55, origin: "text", note: `код региона ${String(shape.region).padStart(2, "0")} в Казахстане не выдаётся` };
  }
  return { value, confidence: 95, origin: "text", note: "" };
}

function assessYear(raw: string): PassportFieldReport {
  if (!raw.trim()) return { value: "", confidence: 0, origin: "text", note: "" };
  const year = numeric(raw);
  const limit = new Date().getFullYear() + 1;
  if (!Number.isFinite(year) || year < 1950 || year > limit) {
    return { value: raw.trim(), confidence: 20, origin: "text", note: "год выпуска вне разумных пределов" };
  }
  return { value: String(Math.round(year)), confidence: 90, origin: "text", note: "" };
}

function assessDisplacement(raw: string): PassportFieldReport {
  if (!raw.trim()) return { value: "", confidence: 0, origin: "text", note: "" };
  const cc = numeric(raw);
  // Значение отдаётся ровно таким, каким оно стоит в документе. 1499 — это
  // 1499, а решение «искать как полтора литра» принимает подбор: там есть
  // допуск и повтор без объёма. Округлить здесь — значит потерять документ.
  if (!Number.isFinite(cc) || cc < 600 || cc > 8000) {
    return { value: raw.trim(), confidence: 20, origin: "text", note: "объём двигателя не похож на правду — возможно, в поле попала масса" };
  }
  return { value: String(Math.round(cc)), confidence: 88, origin: "text", note: "" };
}

function assessPower(raw: string): PassportFieldReport {
  if (!raw.trim()) return { value: "", confidence: 0, origin: "text", note: "" };
  const kw = numeric(raw);
  if (!Number.isFinite(kw) || kw < 15 || kw > 800) {
    return { value: raw.trim(), confidence: 25, origin: "text", note: "мощность вне разумных пределов" };
  }
  return { value: String(kw), confidence: 88, origin: "text", note: "" };
}

function assessText(raw: string, name: PassportFieldName, source?: FieldOrigin): PassportFieldReport {
  const value = raw.replace(/\s+/g, " ").trim();
  if (!value) return { value: "", confidence: 0, origin: "text", note: "" };
  const caption = FIELD_CAPTION_HEAD[name];
  if (caption && caption.test(value.toUpperCase())) {
    // Это оборот карточки: там напечатана расшифровка полей без значений.
    // Подставлять «Марка, модель» в марку хуже, чем оставить поле пустым.
    return { value: "", confidence: 0, origin: "text", note: "прочитана расшифровка полей с оборота карточки, а не сами данные" };
  }
  if (/\d{6,}/.test(value)) {
    return { value, confidence: 30, origin: "text", note: "в значение попал служебный номер — уберите лишнее" };
  }
  if (value.length > 48) {
    return { value, confidence: 35, origin: "text", note: "значение слишком длинное — похоже, захвачено соседнее поле" };
  }
  // Марку и модель проверить не с чем: контрольного разряда у слова нет, а
  // справочник моделей тут не место. Единственное, что о значении известно
  // достоверно, — откуда разбор его взял. Значение из-под своего номера поля
  // («2. TOYOTA CAMRY») или из-под подписи словами документ объявил сам, и
  // сомневаться в нём не за что; значение, подобранное по форме в общем
  // тексте, — догадка, и она остаётся догадкой.
  //
  // Раньше этой разницы не было: любое текстовое поле получало 75, и целиком
  // прочитанная карточка не могла набрать больше 87 из ста. Менеджер читал
  // «распознано 87 %» как «что-то не дочитали» и шёл сверять поля, в которых
  // не было ни одной ошибки.
  const declared = source === "numbered" || source === "label";
  const base = declared ? 92 : name === "make" || name === "model" ? 75 : 78;
  return { value, confidence: base, origin: "text", note: "" };
}

/** Вес поля в итоговой оценке. Нулевой вес — поле идёт в плюс, но за его отсутствие не штрафуем. */
const FIELD_WEIGHT: Record<PassportFieldName, number> = {
  vin: 3,
  plate: 2,
  make: 1.5,
  model: 1.5,
  year: 1,
  engineDisplacementCc: 1,
  // Мощности нет на карточках образца 2014–2019 вовсе, цвет и владелец не
  // влияют на подбор масла. Пустое поле здесь — не провал разбора.
  enginePowerKw: 0,
  color: 0,
  ownerName: 0,
};

const BONUS_WEIGHT = 0.5;

/**
 * Пометки, которые ничего не требуют: они объясняют, почему необычное значение
 * — не ошибка. Остаются в самом поле, на экран предупреждением не идут.
 */
const EXPLANATORY_NOTE = /это норма|не бывает/i;

/**
 * Что разбор знает о документе сверх самих значений: какого документ образца и
 * каким способом добыто каждое поле (по номеру поля, по подписи словами, по
 * форме значения в тексте). Без этого знания оценка вынуждена судить по форме
 * плоской строки, а по форме серия свидетельства и номер кузова японской
 * машины неразличимы — и поле терялось у живых машин.
 *
 * Поле необязательное: черновик от ИИ происхождения не имеет вовсе, и для него
 * проверки остаются прежними, строгими.
 */
export type PassportSourceContext = {
  documentKind?: DocumentKind;
  /** Откуда внутри документа взято поле — origin разбора, поле за полем. */
  parsedFrom?: Partial<Record<PassportFieldName, FieldOrigin>>;
};

/**
 * Собирает контекст разбора для проверок — из результата parseTechPassport.
 *
 * Нужен потому, что контракт проверок легко исполнить наполовину: второй
 * аргумент (откуда взялся текст — слой документа, распознавание, ИИ) по имени
 * похож на третий (каким способом разбор нашёл поле внутри документа), и все
 * четыре вызывающих передавали только второй. Проверки при этом молча судили о
 * поле по одной лишь форме значения, а по форме короткий номер кузова японской
 * машины неотличим от серии свидетельства — и у каждой Honda, Toyota или
 * Nissan внутреннего рынка поле VIN обнулялось. Без VIN приёмка не запускала
 * подбор вовсе: менеджер видел прочитанный документ и пустой список фильтров.
 *
 * Поля, за которые ответил не документ, а ИИ, передаются в skip: своего
 * происхождения внутри документа у них нет, и поблажек им не полагается.
 */
export function passportSourceContext(
  parse: {
    documentKind: DocumentKind;
    fields: Partial<Record<PassportFieldName, { origin: FieldOrigin } | null | undefined>>;
  },
  skip: PassportFieldName[] = [],
): PassportSourceContext {
  const parsedFrom: Partial<Record<PassportFieldName, FieldOrigin>> = {};
  for (const name of PASSPORT_FIELD_NAMES) {
    if (skip.includes(name)) continue;
    const origin = parse.fields[name]?.origin;
    if (origin) parsedFrom[name] = origin;
  }
  return { documentKind: parse.documentKind, parsedFrom };
}

export function assessPassportFields(
  raw: Partial<Record<PassportFieldName, string>>,
  origins: Partial<Record<PassportFieldName, PassportFieldOrigin>> = {},
  context: PassportSourceContext = {},
): PassportQuality {
  const fields = {
    vin: assessVin(raw.vin ?? "", context.parsedFrom?.vin),
    plate: assessPlate(raw.plate ?? "", context.documentKind),
    year: assessYear(raw.year ?? ""),
    engineDisplacementCc: assessDisplacement(raw.engineDisplacementCc ?? ""),
    enginePowerKw: assessPower(raw.enginePowerKw ?? ""),
    color: assessText(raw.color ?? "", "color", context.parsedFrom?.color),
    ownerName: assessText(raw.ownerName ?? "", "ownerName", context.parsedFrom?.ownerName),
    make: assessText(raw.make ?? "", "make", context.parsedFrom?.make),
    model: assessText(raw.model ?? "", "model", context.parsedFrom?.model),
  } satisfies Record<PassportFieldName, PassportFieldReport>;

  const warnings: string[] = [];
  for (const name of PASSPORT_FIELD_NAMES) {
    fields[name] = { ...fields[name], origin: origins[name] ?? fields[name].origin };
    // В предупреждения идёт не всякая пометка, а только та, по которой
    // менеджеру есть что сделать. Пометка «контрольный разряд не сошёлся — у
    // японских и корейских машин это норма» объясняет, почему всё в порядке, и
    // на экране приёмки читалась как повод перепроверять верно прочитанный
    // документ. Ровно так же отсеивает пояснения и сам разбор.
    if (fields[name].note && !EXPLANATORY_NOTE.test(fields[name].note)) {
      warnings.push(`${PASSPORT_FIELD_LABEL[name]}: ${fields[name].note}`);
    }
  }

  // Перекрёстные сверки. Поля по отдельности могут выглядеть правдоподобно и
  // при этом противоречить друг другу — именно так выглядит сдвиг разбора на
  // одну позицию, из-за которого масса уезжает в объём двигателя.
  // Год в VIN зашит только у номеров, выданных по североамериканскому
  // соглашению: и контрольный разряд, и код года на десятой позиции —
  // требования оттуда, а не из ISO 3779. Если контрольный разряд не сошёлся,
  // значит номер выдан не по этому соглашению, и десятая позиция у него —
  // обычный знак серии. Раньше сверка шла по одной лишь уверенности: японскому
  // VIN мы верим на 78 (незаполненный разряд у них норма), порог 70 он
  // проходил — и верный год из документа объявлялся расходящимся с годом,
  // высчитанным из знака, который годом не является.
  const vinForYear = fields.vin.value.replace(/-/g, "");
  const vinYears = fields.vin.confidence >= 70 && isVinChecksumValid(vinForYear)
    ? modelYearsFromVin(vinForYear)
    : [];
  const documentYear = Number(fields.year.value);
  if (vinYears.length > 0 && Number.isFinite(documentYear) && documentYear > 0) {
    const agrees = vinYears.some((year) => Math.abs(year - documentYear) <= 1);
    if (!agrees) {
      fields.year = { ...fields.year, confidence: Math.min(fields.year.confidence, 50), note: fields.year.note || "год в документе расходится с годом, зашитым в VIN" };
      warnings.push(`год ${documentYear} расходится с VIN: по VIN машина ${vinYears.join(" или ")} года`);
    }
  }

  const cc = Number(fields.engineDisplacementCc.value);
  const kw = Number(fields.enginePowerKw.value);
  if (cc >= 600 && kw >= 15) {
    const kwPerLitre = kw / (cc / 1000);
    if (kwPerLitre < 18 || kwPerLitre > 130) {
      fields.engineDisplacementCc = { ...fields.engineDisplacementCc, confidence: Math.min(fields.engineDisplacementCc.confidence, 55) };
      fields.enginePowerKw = { ...fields.enginePowerKw, confidence: Math.min(fields.enginePowerKw.confidence, 55) };
      warnings.push("объём и мощность плохо сходятся между собой — проверьте оба поля");
    }
  }

  let weighted = 0;
  let total = 0;
  for (const name of PASSPORT_FIELD_NAMES) {
    const weight = FIELD_WEIGHT[name];
    if (weight > 0) {
      weighted += weight * fields[name].confidence;
      total += weight;
    } else if (fields[name].value) {
      weighted += BONUS_WEIGHT * fields[name].confidence;
      total += BONUS_WEIGHT;
    }
  }
  const confidence = total > 0 ? Math.round(weighted / total) : 0;

  const needsReview = PASSPORT_FIELD_NAMES.filter((name) => {
    const field = fields[name];
    if (field.note && !field.value) return true;
    return Boolean(field.value) && field.confidence < PASSPORT_REVIEW_THRESHOLD;
  });

  return { fields, confidence, needsReview, warnings };
}

/** Плоский набор значений — то, что уходит в форму приёмки. */
export function passportValues(quality: PassportQuality): Record<PassportFieldName, string> {
  return {
    vin: quality.fields.vin.value,
    plate: quality.fields.plate.value,
    year: quality.fields.year.value,
    engineDisplacementCc: quality.fields.engineDisplacementCc.value,
    enginePowerKw: quality.fields.enginePowerKw.value,
    color: quality.fields.color.value,
    ownerName: quality.fields.ownerName.value,
    make: quality.fields.make.value,
    model: quality.fields.model.value,
  };
}
