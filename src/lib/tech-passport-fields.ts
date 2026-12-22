/**
 * Разбор свидетельства о регистрации ТС (Казахстан) из сырого текста —
 * текстового слоя PDF или результата OCR.
 *
 * Почему переписано. Прежний разбор держался на одной жёсткой регулярке на
 * поле вида /(?:^|\s)7\.\s*(\d{3,5})(?=\s|$)/. Такой разбор верен ровно для
 * идеально распечатанного документа и разваливается на том, что приходит
 * реально:
 *   — карточку фотографируют, поля слипаются без пробела («6.20217.1499»);
 *   — OCR с языками kaz+rus+eng смешивает алфавиты: «695АNЕ08» с кириллическими
 *     А и Е, «2Зб2» вместо 2362;
 *   — мощность на карточке нового образца лежит не отдельным полем, а внутри
 *     поля особых отметок: «13. Орындар / Мест / Seats 5, 125kW, ГБЖ»;
 *   — категорию (поле 3) печатают не всегда, а старый разбор марки требовал её
 *     как границу — без неё пропадали и марка, и модель;
 *   — на обороте карточки напечатана расшифровка полей, и подписи («Марка,
 *     модель / Make, model») старый разбор принимал за значения;
 *   — служебные номера внизу карточки (AJ99389679 — серия свидетельства,
 *     VL00000001 — номер бланка) по форме похожи на короткий номер кузова и
 *     легко уезжали в поле VIN.
 *
 * Здесь разбор устроен слоями. Сначала текст режется на пронумерованные поля
 * сканером, который не требует ни пробела перед номером, ни порядка полей.
 * Потом каждое поле достаётся тремя независимыми способами — по номеру, по
 * подписи словами (старый бумажный техпаспорт и выписка eGov номеров полей не
 * имеют) и по форме самого значения. Дальше значение чинится от типичных
 * ошибок распознавания и проверяется на правдоподобие. Каждое поле помнит,
 * откуда оно взялось и насколько ему можно верить, — чтобы дальше по цепочке
 * (ИИ-арбитр, подбор, форма менеджера) можно было решать, что перепроверять.
 *
 * Персональные данные отсюда никуда не логируются: ИИН вырезается из значения
 * владельца и не возвращается вовсе.
 */

import { resolveBrand } from "./brand-registry.ts";
import { isoVinChecksumValid, looksLikeIsoVin } from "./vin-similarity.ts";

/* ------------------------------------------------------------------ типы */

export type FieldConfidence = "high" | "medium" | "low";

/** Каким способом поле добыто — нужно и для отладки, и для ИИ-арбитра. */
export type FieldOrigin =
  | "numbered" // по номеру поля на карточке
  | "label" // по подписи словами (старая бумага, eGov)
  | "shape" // по форме значения в общем тексте
  | "remarks" // вытащено из поля особых отметок
  | "derived"; // посчитано из другого поля

export type ParsedField = {
  value: string;
  confidence: FieldConfidence;
  origin: FieldOrigin;
  /** Как значение выглядело в документе до починки — если чинили. */
  raw?: string;
  /** Почему уверенность не полная. Человеческим языком, годится показать. */
  note?: string;
};

/** Плоский набор значений — ровно то, что уходит в форму приёмки. */
export type TechPassportValues = {
  vin: string;
  plate: string;
  year: string;
  engineDisplacementCc: string;
  enginePowerKw: string;
  color: string;
  ownerName: string;
  make: string;
  model: string;
};

/** Дополнительное, что документ отдаёт бесплатно и что помогает проверкам. */
export type TechPassportExtras = {
  /** Номинальный литраж: 1499 см³ — это «1.5», под которым машину знают каталоги. */
  engineDisplacementLiters: string;
  seats: string;
  curbWeightKg: string;
  maxWeightKg: string;
};

export type TechPassportFieldKey = keyof TechPassportValues | keyof TechPassportExtras;

export type TechPassportFields = Record<TechPassportFieldKey, ParsedField | null>;

export type DocumentKind =
  | "kz_card" // пластиковая карточка с пронумерованными полями
  | "kz_paper" // старый бумажный техпаспорт с подписями словами
  | "egov" // электронное свидетельство с портала
  | "legend" // оборот карточки: расшифровка полей без значений
  | "foreign" // не казахстанский документ
  | "unknown";

export type TechPassportParseResult = {
  values: TechPassportValues;
  extras: TechPassportExtras;
  fields: TechPassportFields;
  documentKind: DocumentKind;
  /** Итоговая оценка 0..100: сколько нашли и насколько этому можно верить. */
  score: number;
  /** Что стоит перепроверить менеджеру. Готово к показу на экране. */
  warnings: string[];
};

export type ParseOptions = {
  /** Текущий год — вынесен ради предсказуемости проверок в тестах. */
  currentYear?: number;
};

/* --------------------------------------------------- алфавиты и починка */

/**
 * Кириллические двойники латинских букв. В VIN, госномере и кодах алфавит
 * только латинский, поэтому там подмена однозначна и делается до любых
 * проверок. В тексте (цвет, владелец) её делать нельзя — испортим слова.
 */
const CYRILLIC_TO_LATIN: Record<string, string> = {
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T",
  У: "Y", Х: "X", І: "I", Ј: "J", Ѕ: "S", Қ: "K", Ұ: "Y", Ү: "Y", Ө: "O", Ң: "H",
  Һ: "H", Ә: "A", Ғ: "F", "|": "I",
};

/** Буквы, которые OCR ставит вместо цифр. Применяем только в числовых полях. */
const LETTER_TO_DIGIT: Record<string, string> = {
  O: "0", Q: "0", D: "0", I: "1", L: "1", J: "1", S: "5", B: "8", Z: "2", G: "6",
  // Кириллица попадает сюда из «2Зб2» и подобного: в числовом поле её быть не может.
  З: "3", Б: "6", О: "0", І: "1",
};

/** Цифры, которые OCR ставит вместо букв. Применяем в буквенных позициях. */
const DIGIT_TO_LETTER: Record<string, string> = {
  "0": "O", "1": "I", "2": "Z", "5": "S", "6": "G", "8": "B",
};

/** Взаимозаменяемые знаки для перебора одной ошибки в VIN. */
const VIN_CONFUSABLES: Record<string, string[]> = {
  "0": ["D", "C", "8"], "1": ["7", "4"], "2": ["Z", "7"], "3": ["8", "9"],
  "4": ["A", "1"], "5": ["S", "6"], "6": ["5", "8", "G"], "7": ["1", "2"],
  "8": ["B", "6", "0"], "9": ["3", "0"],
  A: ["4"], B: ["8", "R"], C: ["G", "0"], D: ["0"], G: ["6", "C"], H: ["N"],
  K: ["X"], M: ["N"], N: ["M", "H"], P: ["R"], R: ["B", "P"], S: ["5"],
  U: ["V"], V: ["U", "Y"], X: ["K"], Y: ["V"], Z: ["2"],
};

/** Приводит значение строгой формы к латинице: кириллические двойники → латиница. */
export function latinizeStrict(value: string): string {
  return [...value.toUpperCase()].map((character) => CYRILLIC_TO_LATIN[character] ?? character).join("");
}

/**
 * Латиница для слова, набранного смесью алфавитов: «ТОYОТА» — это TOYOTA, у
 * которой распознавание отдало похожие буквы кириллицей. Марка и модель уходят
 * в каталог, и пока внутри них кириллица, подбор отвечает «ничего не найдено».
 *
 * Трогаем только смешанные слова. Целиком кириллическое слово — это настоящее
 * кириллическое название («ВАЗ», «ЛАДА»), и справочник марок знает его именно
 * в таком виде: латинизация превратила бы его в нечитаемый «BAЗ». Если после
 * перевода кириллица всё-таки осталась (двойника для буквы нет), значит слово
 * не было латинским — возвращаем как было.
 */
function latinizeMixed(token: string): string {
  const upper = token.toUpperCase();
  if (!/[A-Z]/.test(upper) || !/[Ѐ-ӿ]/.test(upper)) return upper;
  const latin = latinizeStrict(upper);
  return /[Ѐ-ӿ]/.test(latin) ? upper : latin;
}

/**
 * Цифры, которые распознавание отдаёт буквами в самом номере поля: «1О.» —
 * это поле 10, у которого ноль прочитан как О. Таблица отдельная и намеренно
 * короткая: номер поля — две позиции, ошибиться в них дорого.
 */
const FIELD_NUMBER_CONFUSABLES: Record<string, string> = {
  O: "0", О: "0", З: "3", Б: "6", І: "1", I: "1", L: "1",
};

/** Номер поля из одного-двух знаков с поправкой на буквы-двойники. */
function fieldNumberDigits(chunk: string, length: number): string | null {
  if (chunk.length < length) return null;
  let digits = "";
  for (const character of chunk.toUpperCase()) {
    const digit = /\d/.test(character) ? character : FIELD_NUMBER_CONFUSABLES[character];
    if (!digit) return null;
    digits += digit;
  }
  return digits;
}

function compactAlnum(value: string): string {
  return latinizeStrict(value).replace(/[^A-Z0-9]/g, "");
}

/**
 * То же написание, но без перевода кириллицы в латиницу. Нужно ровно для
 * одного: понять, чинили значение или нет. Дефис и пробел внутри номера —
 * типографика документа, а не ошибка чтения, и сравнение с исходной строкой
 * целиком объявляло починенным любой номер кузова с дефисом («UA1-1003618»),
 * из-за чего такое поле теряло уверенность ни за что. А вот подменённая
 * кириллическая буква здесь останется видна: её замена — настоящая починка.
 */
function strippedCandidate(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Единицы измерения прилипают к числу вплотную: «1450kg», «2362cm3». Их надо
 * срезать до перевода букв в цифры, иначе «kg» превращается в лишнюю шестёрку
 * и число перестаёт проходить проверку правдоподобия.
 */
function stripUnits(value: string): string {
  return value.replace(/(?:CM3|СМ3|KG|КГ|KW|КВТ|KM|КМ|CM|СМ|KGS|КУБ)\.?/giu, " ").trim();
}

/**
 * Первое правдоподобное число в куске текста. Берём именно так, а не «первое
 * слово»: перед числом сплошь и рядом стоит хвост подписи («куб.см 1568»), а
 * после — единицы и следующее поле.
 */
function firstPlausibleNumber(source: string, min: number, max: number, digits: number): { value: number; raw: string } | null {
  for (const token of stripUnits(source).split(/\s+/)) {
    if (!token) continue;
    const value = Number(digitsOf(token).slice(0, digits));
    if (Number.isFinite(value) && value >= min && value <= max) return { value, raw: token };
  }
  return null;
}

/**
 * Собирает число, разорванное пробелом и набранное буквами-двойниками:
 * «2 Зб2 см3» — это 2362. Порядок важен: единицы срезаются первыми, иначе
 * «см3» добавит к числу лишнюю цифру, и только после перевода букв в цифры
 * пробел между кусками перестаёт быть разделителем.
 */
function joinBrokenDigits(value: string): string {
  const converted = [...stripUnits(value).toUpperCase()]
    .map((character) => LETTER_TO_DIGIT[character] ?? character)
    .join("");
  return converted.replace(/(\d)\s+(?=\d)/g, "$1");
}

function digitsOf(value: string): string {
  return [...value.toUpperCase()]
    .map((character) => LETTER_TO_DIGIT[character] ?? character)
    .join("")
    .replace(/[^0-9]/g, "");
}

/**
 * Служебные номера, которые по форме похожи на номер кузова, но машиной не
 * являются: серия и номер свидетельства, номер бланка, номер электронного
 * документа, номер двигателя со старой бумаги. В свободном тексте такие
 * значения в VIN не пускаем никогда.
 */
export function looksLikeServiceNumber(value: string): boolean {
  const compact = compactAlnum(value);
  return /^[A-Z]{2}\d{8}$/.test(compact) // AJ99389679, VL00000001
    || /^\d{11,14}$/.test(compact); // 2024-0455512 (eGov), 21067-1234567 (номер двигателя)
}

/**
 * Короткий номер кузова японской и корейской машины внутреннего рынка
 * (UA1-1003618, JZX100-0012345). Это не битый VIN: дополнять до 17 знаков и
 * проверять контрольный разряд у него нельзя.
 */
export function looksLikeFrameNumber(value: string): boolean {
  const compact = compactAlnum(value);
  if (compact.length < 8 || compact.length > 15) return false;
  return /^[A-Z]{1,6}[A-Z0-9]{0,3}\d{6,8}$/.test(compact) && /[A-Z]/.test(compact);
}

export type VinRepair = {
  vin: string;
  kind: "iso" | "frame" | "none";
  checksumValid: boolean;
  /** Значение пришлось править — уверенность в нём ниже. */
  repaired: boolean;
};

/**
 * Приводит VIN к читаемому виду. Правки делятся на две категории.
 *
 * Детерминированные — делаются всегда: кириллические двойники → латиница, и
 * I → 1, O → 0, Q → 0, потому что этих трёх букв в VIN по ISO 3779 не бывает,
 * значит их появление — гарантированно ошибка распознавания.
 *
 * Перебор однознаковых замен по контрольному разряду — только по запросу
 * (aggressive). Вслепую его применять нельзя: у японских и корейских машин
 * внутреннего рынка контрольный разряд штатно не заполняется, и «починка»
 * превратила бы правильный VIN в выдуманный.
 */
export function repairVin(candidate: string, options: { aggressive?: boolean } = {}): VinRepair {
  const compact = compactAlnum(candidate);
  const stripped = strippedCandidate(candidate);
  if (compact.length === 17) {
    const deterministic = compact.replace(/[IOQ]/g, (character) => (character === "I" ? "1" : "0"));
    let vin = deterministic;
    let repaired = deterministic !== stripped;
    let checksumValid = isoVinChecksumValid(vin);
    if (!checksumValid && options.aggressive) {
      const fixed = searchChecksumFix(vin);
      if (fixed) {
        vin = fixed;
        repaired = true;
        checksumValid = true;
      }
    }
    return { vin, kind: "iso", checksumValid, repaired };
  }
  if (looksLikeFrameNumber(compact)) {
    return { vin: compact, kind: "frame", checksumValid: false, repaired: compact !== stripped };
  }
  return { vin: "", kind: "none", checksumValid: false, repaired: false };
}

/** Перебор одной замены знака до схождения контрольного разряда. */
function searchChecksumFix(vin: string): string | null {
  for (let index = 0; index < vin.length; index += 1) {
    for (const replacement of VIN_CONFUSABLES[vin[index]] ?? []) {
      const variant = `${vin.slice(0, index)}${replacement}${vin.slice(index + 1)}`;
      if (looksLikeIsoVin(variant) && isoVinChecksumValid(variant)) return variant;
    }
  }
  return null;
}

/* ------------------------------------------------------------- госномер */

/** D — цифра, L — латинская буква. Форматы Казахстана жёсткие, это и спасает. */
const PLATE_SHAPES = ["DDDLLLDD", "LDDDLLDD", "DDDLLDD"] as const;

/** Код региона в Казахстане строго 01..20 — бесплатная и очень сильная проверка. */
const REGION_NAMES: Record<string, RegExp> = {
  "01": /АСТАНА|НУР[- ]?СУЛТАН|ASTANA/,
  "02": /АЛМАТЫ|ALMATY/,
  "03": /АКМОЛ|АҚМОЛА|AKMOLA/,
  "04": /АКТЮБ|АҚТ[ӨО]БЕ|AKTOBE/,
  "05": /АЛМАТИНСК|АЛМАТЫ ОБЛ|ALMATY REGION/,
  "06": /АТЫРАУ/,
  "07": /ЗАПАДНО[- ]КАЗАХСТАН|БАТЫС ҚАЗАҚСТАН|WEST KAZAKHSTAN/,
  "08": /ЖАМБЫЛ|ZHAMBYL/,
  "09": /КАРАГАНД|ҚАРАҒАНДЫ|KARAGANDA/,
  "10": /КОСТАНА|ҚОСТАНАЙ|KOSTANAY/,
  "11": /КЫЗЫЛОРД|ҚЫЗЫЛОРДА|KYZYLORDA/,
  "12": /МАНГИСТА|МАҢҒЫСТАУ|MANGYSTAU/,
  "13": /ТУРКЕСТАН|Т[ҮУ]РКІСТАН|TURKESTAN/,
  "14": /ПАВЛОДАР/,
  "15": /СЕВЕРО[- ]КАЗАХСТАН|СОЛТ[ҮУ]СТІК ҚАЗАҚСТАН|NORTH KAZAKHSTAN/,
  "16": /ВОСТОЧНО[- ]КАЗАХСТАН|ШЫҒЫС ҚАЗАҚСТАН|EAST KAZAKHSTAN/,
  "17": /ШЫМКЕНТ|SHYMKENT/,
  "18": /АБАЙ|ABAY/,
  "19": /ЖЕТ[ІИ]СУ|ZHETYSU/,
  "20": /[ҰУ]ЛЫТАУ|ULYTAU/,
};

/**
 * Российский госномер: буква, три цифры, две буквы, код региона из двух или
 * трёх цифр. Алфавит по стандарту ограничен двенадцатью буквами, похожими на
 * латинские, и печатают их кириллицей. Приводить такой номер к латинице и
 * подгонять под казахстанский формат нельзя — это номер другого государства,
 * и менеджер должен увидеть его ровно таким, как он написан в документе.
 */
// Границу слева задаём группой, а не ретроспективной проверкой: этот модуль
// работает и в браузере менеджера, а lookbehind до Safari 16 не доживает.
const RU_PLATE = /(?:^|[^A-Za-z0-9Ѐ-ӿ])([АВЕКМНОРСТУХABEKMHOPCTYX])\s?(\d{3})\s?([АВЕКМНОРСТУХABEKMHOPCTYX]{2})\s?(\d{2,3})(?![A-Za-z0-9Ѐ-ӿ])/u;

/**
 * Документ другого государства. Сетку полей 1–15 к нему применять нельзя, и
 * молча отдавать половину полей под видом казахстанской карточки — тоже.
 *
 * Одной приметы мало: бланк российского СТС и старая казахстанская бумага
 * похожи подписями полей, а формат «буква, три цифры, две буквы, две цифры»
 * совпадает со старым казахстанским номером. Поэтому приметы складываются.
 *
 * Складывать их, однако, недостаточно. Среди примет нет ни одной, которая
 * встречается только в России: «свидетельство о регистрации ТС» вместе с
 * «Категорией ТС» набирали три очка, и казахстанский документ, где обе эти
 * строчки написаны по-русски, объявлялся чужим. Сетка полей 1–15 к нему после
 * этого не применялась, а таких документов в потоке подавляющее большинство.
 * Поэтому кроме суммы требуется хотя бы одна примета, которой на казахстанском
 * бланке быть не может: трёхзначный код региона в госномере (в Казахстане
 * выдаются только 01..20) или шапка мощности «л.с. (кВт)», которой здесь нет.
 */
export function looksLikeForeignDocument(text: string): boolean {
  const upper = text.toUpperCase();
  let hints = 0;
  /** Примета, невозможная на казахстанском бланке. Без неё документ свой. */
  let russianOnly = false;
  // Бланк называется иначе: в Казахстане «свидетельство о регистрации
  // транспортного средства», в России — «свидетельство о регистрации ТС».
  // Примета слабая: сокращение «ТС» пишут и у нас.
  if (/СВИДЕТЕЛЬСТВО\s+О\s+РЕГИСТРАЦИИ\s+ТС(?!\p{L})/u.test(upper)) hints += 2;
  // Трёхзначный код региона в Казахстане не выдаётся вовсе: там строго 01..20.
  const plate = upper.match(RU_PLATE);
  if (plate && plate[4].length === 3) {
    hints += 2;
    russianOnly = true;
  }
  // Подписи полей, которых на казахстанских бланках нет.
  if (/ТИП\s+ТС|КАТЕГОРИЯ\s+ТС|ШАССИ\s*\(\s*РАМА|КУЗОВ\s*\(\s*КАБИНА/u.test(upper)) hints += 1;
  // Мощность парой «л.с. (кВт)» под одной шапкой — российская форма записи:
  // в Казахстане мощность печатают только в киловаттах.
  if (/МОЩНОСТЬ\s+ДВИГАТЕЛЯ[^\p{L}]{0,3}Л\.?\s*С\.?\s*\(\s*К\s*ВТ/u.test(upper)) {
    hints += 1;
    russianOnly = true;
  }
  return russianOnly && hints >= 3;
}

export type PlateRepair = { plate: string; region: string; repairs: number };

/**
 * Чинит госномер позиционно: в цифровых местах буквы превращаются в цифры,
 * в буквенных — наоборот. Это возможно ровно потому, что формат жёсткий, и
 * именно этого не хватало раньше: старый разбор просто выкидывал из текста
 * все кириллические знаки, из-за чего номер «695АNЕ08» исчезал целиком.
 */
export function repairPlate(candidate: string): PlateRepair | null {
  const compact = compactAlnum(candidate);
  let best: PlateRepair | null = null;
  for (const shape of PLATE_SHAPES) {
    if (compact.length !== shape.length) continue;
    let repairs = 0;
    let fixed = "";
    let possible = true;
    for (let index = 0; index < shape.length; index += 1) {
      const character = compact[index];
      const wantsDigit = shape[index] === "D";
      if (wantsDigit ? /\d/.test(character) : /[A-Z]/.test(character)) {
        fixed += character;
        continue;
      }
      const replacement = wantsDigit ? LETTER_TO_DIGIT[character] : DIGIT_TO_LETTER[character];
      if (!replacement) {
        possible = false;
        break;
      }
      fixed += replacement;
      repairs += 1;
    }
    if (!possible || repairs > 2) continue;
    const region = fixed.slice(-2);
    if (!REGION_NAMES[region]) continue;
    if (!best || repairs < best.repairs) best = { plate: fixed, region, repairs };
  }
  return best;
}

/* -------------------------------------------- сканер пронумерованных полей */

const FIELD_SEPARATORS = ".,:·)";

type FieldMarker = { number: number; start: number; valueStart: number; quality: number };

/**
 * Значение такой формы ожидается у поля с этим номером. Нужно, чтобы принять
 * номер поля, перед которым не было пробела: «...MD1234566.2021» — здесь «6.»
 * прилипло к VIN, но за ним стоит правдоподобный год, и это поле 6.
 */
function valueFitsField(number: number, value: string): boolean {
  const head = value.slice(0, 40).trim();
  if (!head) return false;
  switch (number) {
    case 1:
      return repairPlate(head.split(/\s+/).slice(0, 3).join("")) !== null
        || repairPlate(head.split(/\s+/)[0] ?? "") !== null;
    case 2:
      return /^[A-ZА-ЯЁӘҒҚҢӨҰҮҺІ]{2,}/iu.test(head);
    case 3:
      return /^[A-ZА-Я0-9]{1,3}\s*\/\s*[A-ZА-Я0-9]{1,4}/iu.test(head);
    case 4:
      return /^\d{1,2}[.,]\d{1,2}[.,]\d{2,4}/.test(head);
    case 5:
      return repairVin(head.split(/\s+/).slice(0, 2).join("")).kind !== "none"
        || repairVin(head.split(/\s+/)[0] ?? "").kind !== "none";
    // У числовых полей берём ведущие цифры, а не весь кусок: в слитом тексте
    // «6.20217.1499» за номером поля стоит «20217.1499», и год здесь — 2021.
    case 6: {
      const year = Number(digitsOf(head).slice(0, 4));
      return year >= 1950 && year <= 2100;
    }
    case 7: {
      const cc = Number(digitsOf(head).slice(0, 4));
      return cc >= 600 && cc <= 8000;
    }
    case 8:
      return /^[A-ZА-ЯЁӘҒҚҢӨҰҮҺІ]{3,}/iu.test(head);
    case 9:
    case 10: {
      const mass = Number(digitsOf(head).slice(0, 5));
      return mass >= 300 && mass <= 40000;
    }
    case 11:
    case 12:
      return /^[A-ZА-ЯЁӘҒҚҢӨҰҮҺІ"«]{3,}/iu.test(head);
    default:
      return false;
  }
}

/**
 * Ищет номера полей в тексте. Отличия от прежнего подхода принципиальные:
 * пробел перед номером не обязателен, порядок полей не обязателен (на карточке
 * две колонки, и текстовый слой выдаёт их вперемешку), разделителем может быть
 * не только точка.
 */
function findFieldMarkers(text: string): FieldMarker[] {
  const candidates: FieldMarker[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (!/\d/.test(text[index])) continue;
    const previous = index > 0 ? text[index - 1] : "";
    const ahead = text.slice(index, index + 14);
    // Дата — не номер поля. «14.04.2026» иначе даст ложное поле 14. Но у даты
    // не бывает четырёх частей: «4.05.03.2024» — это номер поля 4, к которому
    // вплотную прилипла дата выдачи. Пока такая запись считалась датой целиком,
    // поле 4 пропадало, а дата уезжала в конец предыдущего поля — в модель.
    const gluedFieldDate = /^\d{1,2}[.,]\d{1,2}[.,]\d{1,2}[.,]\d{2,4}/.test(ahead);
    if (!gluedFieldDate && /^\d{1,2}[.,]\d{1,2}[.,]\d{2,4}/.test(ahead)) continue;
    // Запись «месяц.год» — тоже дата. Но ровно так же выглядит поле 6 со
    // слипшимся годом выпуска («6.2021»), и запрещать её нельзя: год выпуска
    // терялся целиком. Поэтому не запрет, а штраф — такой номер принимается,
    // только если значение за ним подходит полю по форме.
    const monthYear = !/\d/.test(previous) && /^(?:0?[1-9]|1[0-2])[.,](?:19|20)\d{2}(?!\d)/.test(ahead);
    for (const length of [2, 1]) {
      // Ноль в номере поля распознаётся буквой О («1О. 18ОО кг»), поэтому
      // номер читается с поправкой на двойников.
      const chunk = text.slice(index, index + length);
      const digits = fieldNumberDigits(chunk, length);
      if (!digits) continue;
      if (length === 2 && digits[0] === "0") continue; // номера полей не дополняют нулём
      const repairedNumber = digits !== chunk.toUpperCase();
      const number = Number(digits);
      if (number < 1 || number > 15) continue;
      let cursor = index + length;
      if (text[cursor] === " ") cursor += 1;
      const separator = text[cursor];
      if (!separator || !FIELD_SEPARATORS.includes(separator)) continue;
      cursor += 1;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
      // Знак перед номером внутри числа или дроби — почти наверняка не номер поля.
      if (previous && ".,/-".includes(previous)) break;
      const head = text.slice(cursor, cursor + 60);
      const spaced = !previous || /\s/.test(previous);
      const fits = valueFitsField(number, head);
      // Под тем же номером на обороте карточки стоит не значение, а подпись
      // поля. На двустороннем скане оба варианта попадают в один текст, и
      // выбирать надо тот, который похож на данные.
      const caption = FIELD_CAPTION_HEAD.test(head.toUpperCase());
      const quality = (spaced ? 3 : 0) + (fits ? 2 : 0)
        - (monthYear ? 3 : 0) - (caption ? 4 : 0) - (repairedNumber ? 1 : 0);
      // Номер без пробела перед ним принимаем только если значение за ним
      // подходит этому полю по форме — иначе это кусок другого числа.
      if (quality > 0 && (spaced || fits)) {
        candidates.push({ number, start: index, valueStart: cursor, quality });
        // Вторая цифра двузначного номера сама по себе номером поля не бывает:
        // иначе «12. АЛМАТЫ» давало ещё и поле 2 со значением «АЛМАТЫ», и город
        // уезжал в карточку машины как марка.
        if (length === 2) index += 1;
      }
      break;
    }
  }

  // На один номер поля берём лучшего кандидата: на скане двухсторонней карточки
  // те же номера встречаются второй раз на стороне с расшифровкой полей.
  const best = new Map<number, FieldMarker>();
  for (const candidate of candidates) {
    const current = best.get(candidate.number);
    if (!current || candidate.quality > current.quality) best.set(candidate.number, candidate);
  }
  return [...best.values()].sort((left, right) => left.start - right.start);
}

/** Текст, разложенный по номерам полей. Значение поля кончается там, где начинается следующее. */
function splitNumberedFields(text: string): Map<number, string> {
  const markers = findFieldMarkers(text);
  const segments = new Map<number, string>();
  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index];
    const end = markers[index + 1]?.start ?? text.length;
    const value = text.slice(marker.valueStart, Math.max(marker.valueStart, end)).replace(/\s+/g, " ").trim();
    if (value) segments.set(marker.number, value);
  }
  return segments;
}

/* ------------------------------------------------- подписи словами и легенда */

const LABELS = {
  vin: /(?:\bVIN\b|\bV\.I\.N\b|\bFRAME\b|\bCHASSIS\b|КУЗОВ[А]?|ШАССИ|ШАНАҚ|РАМ[АЫ]|ЗАВОДСКОЙ\s+НОМЕР)/u,
  plate: /(?:ГОС(?:\.|УДАРСТВЕННЫЙ)?\s*(?:РЕГИСТРАЦИОННЫЙ\s*)?НОМЕР|РЕГИСТРАЦИОННЫЙ\s+ЗНАК|НОМЕРНОЙ\s+ЗНАК|ГОСНОМЕР|REG(?:ISTRATION)?\s*(?:NUMBER|PLATE|MARK)|ТІРКЕУ\s+Н[ӨО]МІРІ|МЕМЛЕКЕТТІК\s+Н[ӨО]МІР)/u,
  year: /(?:ГОД\s+(?:ВЫПУСКА|ИЗГОТОВЛЕНИЯ)|YEAR\s+OF\s+(?:MANUFACTURE|PRODUCTION)|ШЫҒАРЫЛҒАН\s+ЖЫЛЫ)/u,
  displacement: /(?:(?:РАБОЧИЙ\s+)?ОБ[ЪЬ]?[ЕЁ]М\s+ДВИГАТЕЛЯ|ОБ[ЪЬ]?[ЕЁ]М[, ]+(?:КУБ|СМ)|ENGINE\s+(?:CAPACITY|DISPLACEMENT|VOLUME)|ҚОЗҒАЛТҚЫШ\s+К[ӨО]ЛЕМІ)/u,
  power: /(?:МОЩНОСТЬ|ENGINE\s+POWER|\bPOWER\b|ҚУАТЫ)/u,
  // «Цвет кузова» — одна подпись целиком: если оборвать её на «Цвет», значение
  // начнётся со слова «кузова», а оно служит границей соседнего поля, и цвет
  // пропадал целиком.
  color: /(?:ЦВЕТ\s+КУЗОВА|ЦВЕТ|COLOU?R|Т[ҮУ]СІ)/u,
  owner: /(?:ВЛАДЕЛЕЦ|СОБСТВЕННИК|\bOWNER\b|МЕНШІК\s+ИЕСІ)/u,
  makeModel: /(?:МАРКА[, ]+МОДЕЛЬ|МАРКА\s+И\s+МОДЕЛЬ|MAKE[, ]+MODEL|МАРКАСЫ)/u,
};

/**
 * Слова-подписи с оборота карточки. Если такое слово оказалось внутри
 * значения — распознана сторона с расшифровкой полей, а не сами данные.
 *
 * Подписи проверяются отдельно для каждого поля, а не одним общим списком:
 * общий список запрещал бы Tesla Model 3, потому что «MODEL» — подпись поля 2.
 * Кириллическое «МОДЕЛЬ» в значении невозможно, латинское «MODEL» — сплошь и
 * рядом, и разница ровно в этом.
 */
const LEGEND_WORDS = /(?:МАРКАСЫ|[ҮУ]ЛГІСІ|\bMAKE\b|МОДЕЛЬ|Т[ҮУ]СІ|\bCOLOU?R\b|МЕНШІК|\bOWNER\b|ВЛАДЕЛЕЦ|САНАТЫ|\bCATEGORY\b|ТІРКЕУ|ОСОБЫЕ\s+ОТМЕТКИ|ЖЫЛЫ)/u;
const MAKE_CAPTIONS = /(?:МАРКАСЫ|[ҮУ]ЛГІСІ|МОДЕЛЬ|\bMAKE\b|САНАТЫ)/u;
const MAKE_CAPTION_WORDS = /МАРКАСЫ|[ҮУ]ЛГІСІ|МОДЕЛЬ|МАРКА|САНАТЫ|\bMAKE\b|\bMODEL\b|\bCATEGORY\b/giu;
const COLOR_CAPTIONS = /(?:Т[ҮУ]СІ|ЦВЕТ|\bCOLOU?R\b)/u;
const OWNER_CAPTIONS = /(?:МЕНШІК|ВЛАДЕЛЕЦ|СОБСТВЕННИК|\bOWNER\b|ЖИТЕЛЬСТВА)/u;
/**
 * Подписи соседних полей: на документе без номеров они служат границей
 * значения. Категория, тип и дата сюда добавлены не для красоты —
 * без них в модель уезжало «ELANTRA Категория: B», и такой машины нет ни в
 * одном каталоге.
 */
const NEIGHBOUR_CAPTIONS = /^(?:КУЗОВ[АЕ]?|ШАССИ|ШАНАҚ|ДВИГАТЕЛ[ЬЯ]|РАМ[АЫ]|СОБСТВЕННИК|ВЛАДЕЛЕЦ|МЕНШІК|МЕСТО|ЖИТЕЛЬСТВА|Т[ҰУ]РҒЫЛЫҚТЫ|ОСОБЫЕ|ОТМЕТК[АИ]|ЕРЕКШЕ|МАССА|РАЗРЕШЕННАЯ|МОЩНОСТЬ|ҚУАТЫ|ГОД|ЖЫЛЫ|МАРКА|МОДЕЛЬ|КАТЕГОРИЯ|САНАТЫ|ТИП|ЦВЕТ|Т[ҮУ]СІ|ОБ[ЪЬ]?[ЕЁ]М|СЕРИЯ|СЕРИЯСЫ|ИИН|ЖСН|ДАТА|VIN|FRAME|CHASSIS|OWNER|COLOU?R|MAKE|MODEL|CATEGORY|ADDRESS|REMARKS)(?!\p{L})/u;

/**
 * Начало значения, которое на самом деле является подписью поля. Оборот
 * карточки печатает под теми же номерами расшифровку на трёх языках, и на
 * двустороннем скане обе стороны попадают в один текст. Отличить их можно по
 * началу: на лицевой стороне поле начинается со значения, на обороте — с
 * названия поля. Проверяем именно начало, а не вхождение: «Tesla Model 3» и
 * «Орындар / Мест / Seats 5» — настоящие значения, хотя слова знакомые.
 */
const FIELD_CAPTION_HEAD = /^(?:ТІРКЕУ|МАРКАСЫ|[ҮУ]ЛГІСІ|САНАТЫ|БЕРІЛГЕН|СТН(?!\p{L})|ШЫҒАРЫЛҒАН|ҚОЗҒАЛТҚЫШ|Т[ҮУ]СІ|Ж[ҮУ]КСІЗ|Р[ҰУ]ҚСАТ|МЕНШІК|Т[ҰУ]РҒЫЛЫҚТЫ|ЕРЕКШЕ|ЕСЕПТЕН|СЕРИЯСЫ|РЕГИСТРАЦИОННЫЙ|МАРКА[, ]|КАТЕГОРИЯ(?!\p{L})|ДАТА\s+ВЫДАЧИ|ГОД\s+ВЫПУСКА|ОБ[ЪЬ]?[ЕЁ]М\s+ДВИГАТЕЛЯ|ЦВЕТ(?!\p{L})|МАССА\s+БЕЗ|РАЗРЕШЕННАЯ|ВЛАДЕЛЕЦ|СОБСТВЕННИК|МЕСТО\s+ЖИТЕЛЬСТВА|ОСОБЫЕ\s+ОТМЕТКИ|ОТМЕТКА\s+О|СЕРИЯ\s+И|REGISTRATION\s+NUMBER|MAKE[, ]|DATE\s+OF|YEAR\s+OF|ENGINE\s+CAPACITY|COLOU?R(?!\p{L})|UNLADEN|MAX\s+PERMISSIBLE|OWNER(?!\p{L})|ADDRESS(?!\p{L})|REMARKS(?!\p{L}))/u;

function containsCaption(value: string, captions: RegExp): boolean {
  return captions.test(value.toUpperCase());
}

/**
 * Обрезает значение по подписи соседнего поля. Нужно там, где номеров полей
 * нет и границу значения задаёт только слово: «... ИВАНОВИЧ Место жительства
 * ...». Ограничение по числу слов — на случай, когда подписи соседнего поля в
 * тексте не нашлось вовсе.
 */
function cutAtNeighbourCaption(source: string, maxTokens: number): string {
  const tokens: string[] = [];
  for (const token of source.split(/\s+/).filter(Boolean)) {
    if (NEIGHBOUR_CAPTIONS.test(token.toUpperCase())) break;
    tokens.push(token);
    if (tokens.length >= maxTokens) break;
  }
  return tokens.join(" ");
}

/** Текст после подписи словами — до конца строки или до следующей подписи. */
function readAfterLabel(text: string, label: RegExp, length = 60): string {
  const upper = text.toUpperCase();
  const match = upper.match(new RegExp(`${label.source}[^\\p{L}\\p{N}]{0,4}`, "u"));
  if (!match || match.index === undefined) return "";
  const start = match.index + match[0].length;
  const tail = text.slice(start, start + length);
  return tail.split(/\r?\n/)[0].trim();
}

/* ------------------------------------------------------------ извлечение */

function field(value: string, confidence: FieldConfidence, origin: FieldOrigin, extra: Partial<ParsedField> = {}): ParsedField {
  return { value, confidence, origin, ...extra };
}

/** Куски одного значения, разорванные пробелом: «JTNBE40K5 03179276» — один VIN. */
function joinedWindows(value: string, maxTokens = 3): string[] {
  const tokens = value.split(/\s+/).filter(Boolean);
  const windows: string[] = [];
  for (let start = 0; start < tokens.length; start += 1) {
    for (let size = 1; size <= maxTokens && start + size <= tokens.length; size += 1) {
      windows.push(tokens.slice(start, start + size).join(""));
    }
  }
  return windows;
}

function pickVin(segments: Map<number, string>, text: string): ParsedField | null {
  // 1. Поле 5. Здесь значению доверяем: даже форма «две буквы плюс восемь цифр»
  //    в этом поле — настоящий номер кузова, а не серия свидетельства.
  const fromField = segments.get(5);
  if (fromField) {
    // До трёх кусков: OCR режет семнадцать знаков и на две, и на три части.
    // Границы поля уже известны, поэтому склеивать внутри него безопасно.
    for (const window of joinedWindows(fromField, 3)) {
      const repair = repairVin(window);
      if (repair.kind === "none") continue;
      const note = repair.kind === "frame"
        ? "Короткий номер кузова — контрольной цифры у него не бывает"
        : repair.checksumValid
          ? undefined
          : "Контрольный разряд VIN не сошёлся — сверьте номер с документом";
      const confidence: FieldConfidence = repair.kind === "iso" && repair.checksumValid && !repair.repaired
        ? "high"
        : "medium";
      return field(repair.vin, confidence, "numbered", { raw: window !== repair.vin ? window : undefined, note });
    }
  }

  // 2. Подпись словами — старый бумажный техпаспорт и выписка eGov.
  const labelled = readAfterLabel(text, LABELS.vin, 30);
  if (labelled) {
    for (const window of joinedWindows(labelled, 2)) {
      const repair = repairVin(window);
      if (repair.kind === "none" || looksLikeServiceNumber(window)) continue;
      return field(repair.vin, repair.checksumValid ? "high" : "medium", "label", {
        raw: window !== repair.vin ? window : undefined,
        note: repair.checksumValid ? undefined : "Контрольный разряд VIN не сошёлся — сверьте номер с документом",
      });
    }
  }

  // 3. Форма значения. Здесь служебные номера отсекаем жёстко: серия
  //    свидетельства и номер бланка стоят внизу карточки без всякой подписи.
  const candidates: Array<{ value: string; repair: VinRepair }> = [];
  for (const line of text.split(/\r?\n/)) {
    for (const window of joinedWindows(line, 2)) {
      if (looksLikeServiceNumber(window)) continue;
      const repair = repairVin(window);
      if (repair.kind === "iso") candidates.push({ value: window, repair });
    }
  }
  const valid = candidates.find((candidate) => candidate.repair.checksumValid);
  const chosen = valid ?? candidates[0];
  if (!chosen) return null;
  return field(chosen.repair.vin, valid ? "medium" : "low", "shape", {
    raw: chosen.value !== chosen.repair.vin ? chosen.value : undefined,
    note: valid ? "VIN найден по форме, без подписи поля" : "VIN найден по форме и не прошёл контрольный разряд",
  });
}

function pickPlate(segments: Map<number, string>, text: string, vin: string): ParsedField | null {
  const fromField = segments.get(1);
  if (fromField) {
    for (const window of joinedWindows(fromField, 3)) {
      const repaired = repairPlate(window);
      if (!repaired) continue;
      return field(repaired.plate, repaired.repairs === 0 ? "high" : "medium", "numbered", {
        raw: repaired.repairs ? window : undefined,
        note: repaired.repairs ? "В госномере поправлены похожие знаки — сверьте с номером на стекле" : undefined,
      });
    }
  }

  const labelled = readAfterLabel(text, LABELS.plate, 20);
  if (labelled) {
    for (const window of joinedWindows(labelled, 3)) {
      const repaired = repairPlate(window);
      if (repaired) return field(repaired.plate, repaired.repairs === 0 ? "high" : "medium", "label");
    }
  }

  // Поиск по форме идёт по строкам и только по соседним кускам: склеивать весь
  // документ в одну строку нельзя — так номер собирается из хвоста VIN и
  // начала серии бланка.
  for (const line of text.split(/\r?\n/)) {
    for (const window of joinedWindows(line, 3)) {
      const repaired = repairPlate(window);
      if (!repaired) continue;
      if (vin && vin.includes(repaired.plate)) continue; // кусок VIN — не госномер
      return field(repaired.plate, repaired.repairs === 0 ? "medium" : "low", "shape", {
        note: "Госномер найден по форме, без подписи поля",
      });
    }
  }
  return null;
}

/**
 * Госномер чужого документа. Российский номер кириллический по стандарту, и
 * регион у него трёхзначный: под казахстанский формат его подгонять нельзя и
 * в латиницу переводить тоже — менеджер сверяет его глазами с документом.
 */
function pickForeignPlate(text: string): ParsedField | null {
  const match = text.toUpperCase().match(RU_PLATE);
  if (!match) return null;
  return field(`${match[1]}${match[2]}${match[3]}${match[4]}`, "medium", "shape", {
    note: "Госномер записан по стандарту другого государства",
  });
}

function pickYear(segments: Map<number, string>, text: string, currentYear: number): ParsedField | null {
  const limit = currentYear + 1;

  const fromField = segments.get(6);
  if (fromField) {
    const found = firstPlausibleNumber(fromField, 1950, limit, 4);
    if (found) {
      const repaired = String(found.value) !== found.raw;
      return field(String(found.value), repaired ? "medium" : "high", "numbered", { raw: repaired ? found.raw : undefined });
    }
  }

  const labelled = readAfterLabel(text, LABELS.year, 24);
  const found = labelled ? firstPlausibleNumber(labelled, 1950, limit, 4) : null;
  if (found) return field(String(found.value), "high", "label");

  return null;
}

function pickDisplacement(segments: Map<number, string>, text: string): ParsedField | null {
  const read = (source: string, origin: FieldOrigin): ParsedField | null => {
    const normalized = source.replace(/(\d)\s+(?=\d)/g, "$1"); // «2 362» — одно число
    // Граница слова \b кириллицу за букву не считает, поэтому «Л\b» не
    // срабатывала вовсе и запись «1,6 л» не читалась как объём — а это половина
    // старых бумажных техпаспортов. Вместо границы слова — проверка, что дальше
    // не идёт буква. Сокращение «л.с.» при этом обязано остаться мощностью,
    // иначе «73,5 л.с.» превратится в объём 3500 см³.
    const liters = normalized.match(/(\d)[.,](\d)\s*(?:ЛИТР\p{L}*|LITERS?|LITRES?|Л(?!\p{L})(?!\s*\.?\s*[СC])|L(?!\p{L}))/iu);
    if (liters) {
      const cc = Number(`${liters[1]}.${liters[2]}`) * 1000;
      return field(String(Math.round(cc)), "medium", origin, { note: "Объём в документе указан в литрах" });
    }
    const direct = firstPlausibleNumber(normalized, 600, 8000, 4);
    // Фото с бликом отдаёт объём и буквами, и с разрывом: «2 Зб2 см3». Пока
    // куски не склеивались, объём терялся молча — а он решает, сколько лить
    // масла. Склейка идёт вторым заходом, чтобы на чистом документе ничего не
    // менять: сперва срезаются единицы, потом буквы переводятся в цифры, и
    // только после этого пробел между цифрами перестаёт быть разделителем.
    const found = direct ?? firstPlausibleNumber(joinBrokenDigits(source), 600, 8000, 4);
    if (!found) return null;
    const repaired = !direct || String(found.value) !== found.raw;
    return field(String(found.value), repaired ? "medium" : "high", origin, { raw: repaired ? found.raw : undefined });
  };

  const fromField = segments.get(7);
  if (fromField) {
    const parsed = read(fromField, "numbered");
    if (parsed) return parsed;
  }
  const labelled = readAfterLabel(text, LABELS.displacement, 24);
  if (labelled) {
    const parsed = read(labelled, "label");
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Номинальный литраж. Каталоги фильтров и масел знают Chevrolet Monza как
 * «1.5», а в документе стоит 1499 см³ — точное сравнение отсекало всё, и
 * менеджер видел «ничего не найдено». Округляем к десятой доле литра.
 */
export function nominalEngineLiters(cc: number | string): string {
  const value = typeof cc === "number" ? cc : Number(digitsOf(String(cc)));
  if (!Number.isFinite(value) || value < 600 || value > 8000) return "";
  return (Math.round(value / 100) / 10).toFixed(1);
}

function pickPower(segments: Map<number, string>, text: string): ParsedField | null {
  const plausible = (value: number) => value >= 15 && value <= 1000;
  const toNumber = (raw: string) => Number(raw.replace(",", "."));

  // Мощность на карточке нового образца лежит внутри поля особых отметок среди
  // прочего текста: «13. Орындар / Мест / Seats 5, 125kW, ГБЖ». Раньше разбор
  // требовал, чтобы кВт стояли сразу после «13.», и не находил ничего.
  const sources: Array<[string, FieldOrigin]> = [];
  const remarks = segments.get(13);
  if (remarks) sources.push([remarks, "remarks"]);
  const powerField = readAfterLabel(text, LABELS.power, 30);
  if (powerField) sources.push([powerField, "label"]);
  sources.push([text, "shape"]);

  for (const [source, origin] of sources) {
    // Российское СТС печатает мощность парой с общей шапкой: «л.с. (кВт) 87
    // (64)». Порядок значений повторяет порядок единиц в шапке, значит в
    // киловаттах здесь второе число, то самое, что в скобках.
    const hpThenKw = source.match(/Л\.?\s*С\.?\s*\(\s*К\s*ВТ\s*\)[^\p{N}]{0,6}(\d{2,4})\s*\(\s*(\d{2,4}(?:[.,]\d+)?)\s*\)/iu);
    if (hpThenKw) {
      const value = toNumber(hpThenKw[2]);
      if (plausible(value)) return field(String(value), "medium", origin, { note: "Мощность взята из пары л.с./кВт" });
    }
    // Граница слова \b в JavaScript считает кириллицу «не буквой», поэтому на
    // «125кВт» она не срабатывает вовсе. Вместо неё — явная проверка, что
    // дальше не идёт буква.
    const kw = source.match(/(\d{2,4}(?:[.,]\d+)?)\s*(?:KW|КВТ|К\.?ВТ)(?!\p{L})/iu);
    if (kw) {
      const value = toNumber(kw[1]);
      if (plausible(value)) return field(String(value), origin === "shape" ? "medium" : "high", origin);
    }
    // Единица стоит перед числом: «Мощность двигателя, кВт: 110». Так пишут в
    // выписке eGov, и пока разбор искал только запись «110 кВт», поле терялось.
    const kwFirst = source.match(/(?:KW|КВТ|К\.?ВТ)(?!\p{L})[^\p{L}\p{N}]{0,4}(\d{2,4}(?:[.,]\d+)?)/iu);
    if (kwFirst) {
      const value = toNumber(kwFirst[1]);
      if (plausible(value)) return field(String(value), origin === "shape" ? "medium" : "high", origin);
    }
    // Старая бумага пишет мощность парой «кВт/л.с.»: 54/73,5 — первым идёт кВт.
    const pair = source.match(/(\d{2,3})\s*\/\s*(\d{2,4}(?:[.,]\d+)?)/);
    if (pair && (origin === "label" || /КВТ|KW|Л\.?\s?С\.?|H\.?P\.?/iu.test(source))) {
      const value = toNumber(pair[1]);
      if (plausible(value)) return field(String(value), "medium", origin, { note: "Мощность взята из пары кВт/л.с." });
    }
    const hp = source.match(/(\d{2,4}(?:[.,]\d+)?)\s*(?:Л\.?\s?С\.?|H\.?P\.?|HORSEPOWER|АТ\s+К[ҮУ]ШІ)/iu);
    if (hp) {
      const value = Math.round(toNumber(hp[1]) / 1.35962);
      if (plausible(value)) return field(String(value), "medium", origin, { note: "Мощность пересчитана из лошадиных сил" });
    }
  }
  return null;
}

function pickColor(segments: Map<number, string>, text: string): ParsedField | null {
  const clean = (source: string, origin: FieldOrigin): ParsedField | null => {
    // Цвет — это только слова. Всё, что дальше первого не-слова, к цвету не
    // относится: раньше значение поля 8 вбирало в себя весь остаток документа
    // вместе с номером бланка.
    const tokens: string[] = [];
    for (const token of source.split(/\s+/)) {
      if (!/^[\p{L}/-]+$/u.test(token)) break;
      // На старой бумаге подписи идут подряд, без номеров полей: «Цвет СИНИЙ
      // Кузов № ...». Подпись следующего поля обрывает цвет.
      if (NEIGHBOUR_CAPTIONS.test(token.toUpperCase())) break;
      tokens.push(token);
      if (tokens.length >= 4) break;
    }
    const value = tokens.join(" ").replace(/\s*\/\s*/g, " / ").replace(/[\s/-]+$/u, "").trim();
    if (value.replace(/[^\p{L}]/gu, "").length < 3) return null;
    if (containsCaption(value, COLOR_CAPTIONS)) return null; // это подпись с оборота карточки
    return field(value.toUpperCase(), origin === "numbered" ? "high" : "medium", origin);
  };

  const fromField = segments.get(8);
  if (fromField) {
    const parsed = clean(fromField, "numbered");
    if (parsed) return parsed;
  }
  const labelled = readAfterLabel(text, LABELS.color, 40);
  if (labelled) return clean(labelled, "label");
  return null;
}

function pickOwner(segments: Map<number, string>, text: string): ParsedField | null {
  const clean = (source: string, origin: FieldOrigin): ParsedField | null => {
    // ИИН — персональные данные: вырезаем до разбора, наружу он не уходит.
    const withoutIin = source.replace(/\b\d{12}\b/g, " ").replace(/(?:ИИН|ЖСН|БИН|БСН)[^\p{L}\p{N}]*\d*/giu, " ");
    // На документе без номеров полей подписи идут подряд: «Собственник ПЕТРОВ
    // СЕРГЕЙ ИВАНОВИЧ Место жительства ...». Значение кончается там, где
    // начинается подпись соседнего поля. Раньше разбор видел внутри значения
    // слово «жительства» и выбрасывал всё целиком — владелец пропадал и на
    // старой бумаге, и в выписке eGov.
    const bounded = cutAtNeighbourCaption(withoutIin, 8);
    const parts = bounded.split(/\s*\/\s*/).map((part) => part.trim()).filter(Boolean);
    if (!parts.length) return null;
    // Владелец записан дважды — кириллицей и латиницей. В CRM нужен тот, что
    // кириллицей: прежний разбор просто брал первую часть и при обратном
    // порядке записи уводил в карточку латиницу.
    const cyrillicScore = (part: string) => (part.match(/[А-ЯЁӘҒҚҢӨҰҮҺІ]/giu) ?? []).length;
    const chosen = [...parts].sort((left, right) => cyrillicScore(right) - cyrillicScore(left))[0];
    const value = chosen
      .replace(/\s+\d+\s*[.,]\s*.*$/u, "") // прилипший следующий номер поля
      .replace(/[^\p{L}\p{N}"«»().\s-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (value.replace(/[^\p{L}]/gu, "").length < 3) return null;
    if (containsCaption(value, OWNER_CAPTIONS)) return null;
    return field(value, origin === "numbered" ? "high" : "medium", origin);
  };

  const fromField = segments.get(11);
  if (fromField) {
    const parsed = clean(fromField, "numbered");
    if (parsed) return parsed;
  }
  const labelled = readAfterLabel(text, LABELS.owner, 80);
  if (labelled) return clean(labelled, "label");
  return null;
}

/**
 * Составные марки. Список нужен потому, что реестр марок знает не всё, что
 * печатают в документах, а разрезание по первому пробелу превращает
 * «SSANG YONG ACTYON» в марку SSANG и модель YONG ACTYON.
 */
const COMPOUND_MAKES = [
  "MERCEDES BENZ", "MERCEDES-BENZ", "LAND ROVER", "RANGE ROVER", "ALFA ROMEO", "ASTON MARTIN",
  "GREAT WALL", "ROLLS ROYCE", "ROLLS-ROYCE", "DS AUTOMOBILES", "SAIC MAXUS", "GAC MOTOR",
  "BAIC MOTOR", "DONGFENG MOTOR", "LYNK & CO", "SSANG YONG", "SSANGYONG", "FAW BESTUNE",
  "LI XIANG", "LI AUTO", "CHERY EXEED", "VW VOLKSWAGEN", "GWM HAVAL", "KIA MOTORS",
  "CHANGAN AUTO", "GREAT WALL POER",
];

/**
 * Мусор, который прилипает к марке, если соседнее поле не распозналось:
 * категория «B/M1», дата выдачи, длинное число. Цифры в модели при этом
 * сохраняются — «GL 500» и «X5» это часть названия, а не мусор.
 */
const MAKE_STOP_TOKEN = /^(?:[A-ZА-Я0-9]{1,3}\/[A-ZА-Я0-9]{1,4}|\d{1,2}[.,]\d{1,2}[.,]\d{2,4}|\d{6,})$/u;

function endsMakeModel(token: string): boolean {
  if (MAKE_STOP_TOKEN.test(token)) return true;
  if (repairVin(token).kind === "iso") return true;
  return token.length >= 7 && repairPlate(token) !== null;
}

function pickMakeModel(segments: Map<number, string>, text: string): { make: ParsedField | null; model: ParsedField | null } {
  // Источников два: номер поля и подпись словами. Пробуем оба по очереди —
  // если под номером 2 оказалась подпись с оборота карточки (так бывает, когда
  // в один скан попали обе стороны), значение ещё может найтись по подписи.
  const sources: Array<[string, FieldOrigin]> = [];
  const numbered = segments.get(2);
  if (numbered) sources.push([numbered, "numbered"]);
  const labelled = readAfterLabel(text, LABELS.makeModel, 40);
  if (labelled) sources.push([labelled, "label"]);

  for (const [raw, origin] of sources) {
    const parsed = readMakeModel(raw, origin);
    if (parsed) return parsed;
  }
  return { make: null, model: null };
}

function readMakeModel(raw: string, origin: FieldOrigin): { make: ParsedField; model: ParsedField | null } | null {
  let source = raw;
  // Подписи с оборота карточки («Марка, модель / Make, model») значением быть
  // не могут: раньше они попадали в карточку машины как марка и модель.
  if (containsCaption(source, MAKE_CAPTIONS)) {
    // Подпись могла слипнуться со значением — так бывает на сканах, где обе
    // стороны карточки попали в один разворот. Если после вычёркивания подписей
    // остаётся известная марка, значение всё-таки есть.
    const stripped = source
      .replace(MAKE_CAPTION_WORDS, " ")
      .replace(/[,/]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!stripped || !resolveBrand(stripped.split(/\s+/)[0])) return null;
    source = stripped;
  }

  const tokens = source.toUpperCase().split(/\s+/).filter(Boolean);
  const cleaned: string[] = [];
  for (const token of tokens) {
    // Раньше границей марки служило обязательное поле 3, которого часто
    // попросту нет — и тогда пропадали и марка, и модель разом. На документе
    // без номеров полей границей служит подпись следующего поля.
    if (endsMakeModel(token) || NEIGHBOUR_CAPTIONS.test(token)) break;
    // Марка и модель уходят в каталог, а распознавание отдаёт их смесью
    // алфавитов: «ТОYОТА САMRY». Пока внутри значения кириллица, подбор
    // отвечает «ничего не найдено», и карточку заполняют руками. Проверки
    // выше идут по исходному написанию: подписи полей кириллические, и
    // латинизировать их до проверки нельзя.
    cleaned.push(latinizeMixed(token));
    if (cleaned.length >= 6) break;
  }
  if (!cleaned.length) return null;

  const confidence: FieldConfidence = origin === "numbered" ? "high" : "medium";

  // Марку ищем от длинного к короткому: сперва составные названия, потом одно слово.
  for (let size = Math.min(3, cleaned.length); size >= 1; size -= 1) {
    const candidate = cleaned.slice(0, size).join(" ");
    const resolved = resolveBrand(candidate);
    const compound = COMPOUND_MAKES.includes(candidate);
    if (!resolved && !compound) continue;
    const make = (resolved?.make ?? candidate).toUpperCase();
    const rest = cleaned.slice(size).join(" ").trim();
    const model = rest || resolved?.impliedModel?.toUpperCase() || "";
    return {
      make: field(make, confidence, origin),
      model: model ? field(model, confidence, origin) : null,
    };
  }

  // Марка неизвестна реестру — не повод терять данные: берём первое слово,
  // но помечаем, что уверенности меньше.
  const [make, ...rest] = cleaned;
  return {
    make: field(make, "medium", origin, { note: "Марка не найдена в справочнике — проверьте написание" }),
    model: rest.length ? field(rest.join(" "), "medium", origin) : null,
  };
}

function pickNumber(segments: Map<number, string>, number: number, min: number, max: number): ParsedField | null {
  const source = segments.get(number);
  if (!source) return null;
  const found = firstPlausibleNumber(source, min, max, 5);
  if (!found) return null;
  return field(String(found.value), "medium", "numbered");
}

function pickSeats(segments: Map<number, string>, text: string): ParsedField | null {
  const source = segments.get(13) ?? text;
  const match = source.match(/(?:SEATS|МЕСТ|ОРЫНДАР)[^\p{N}]{0,12}(\d{1,2})/iu)
    ?? source.match(/(\d{1,2})\s*(?:SEATS|МЕСТ|ОРЫНДАР)/iu);
  const value = Number(match?.[1]);
  if (!Number.isFinite(value) || value < 1 || value > 60) return null;
  return field(String(value), "medium", "remarks");
}

/* --------------------------------------------------------- тип документа */

function detectDocumentKind(
  text: string,
  segments: Map<number, string>,
  hasValues: boolean,
  foreign: boolean,
): DocumentKind {
  const upper = text.toUpperCase();
  // Чужой бланк проверяется первым. Подписи полей у российского СТС и у старой
  // казахстанской бумаги почти совпадают, поэтому по ним документ признавался
  // казахстанским и половина полей уходила в карточку молча.
  if (foreign) return "foreign";
  if (/ЭЛЕКТРОНД|ЭЛЕКТРОНН|ЭЦП|ЦИФРОВОЙ\s+ПОДПИС|EGOV|ПОРТАЛ/u.test(upper)) return "egov";
  const legendHits = (upper.match(new RegExp(LEGEND_WORDS.source, "gu")) ?? []).length;
  // Оборот карточки: подписи полей есть, значений нет ни одного.
  if (!hasValues && legendHits >= 2) return "legend";
  if (segments.size >= 4) return "kz_card";
  const labelHits = Object.values(LABELS).filter((label) => label.test(upper)).length;
  if (labelHits >= 3) return "kz_paper";
  return "unknown";
}

/* ------------------------------------------------------------ сам разбор */

const FIELD_WEIGHTS: Record<TechPassportFieldKey, number> = {
  vin: 30, plate: 20, make: 12, model: 8, year: 10, engineDisplacementCc: 10,
  enginePowerKw: 5, color: 3, ownerName: 2,
  engineDisplacementLiters: 0, seats: 0, curbWeightKg: 0, maxWeightKg: 0,
};

const CONFIDENCE_WEIGHT: Record<FieldConfidence, number> = { high: 1, medium: 0.7, low: 0.4 };

const EMPTY_VALUES: TechPassportValues = {
  vin: "", plate: "", year: "", engineDisplacementCc: "", enginePowerKw: "",
  color: "", ownerName: "", make: "", model: "",
};

const EMPTY_EXTRAS: TechPassportExtras = {
  engineDisplacementLiters: "", seats: "", curbWeightKg: "", maxWeightKg: "",
};

/**
 * Полный разбор документа. Возвращает не только значения, но и уверенность по
 * каждому полю и список того, что стоит перепроверить: прежняя уверенность
 * «есть VIN — значит 99» была фикцией и одинаково хвалила и чистое чтение, и
 * собранный из кириллических двойников мусор.
 */
export function parseTechPassport(text: string, options: ParseOptions = {}): TechPassportParseResult {
  const currentYear = options.currentYear ?? new Date().getFullYear();
  // Переносы строк сохраняем: поиск по форме идёт построчно, иначе госномер
  // соберётся из хвоста одного поля и начала другого. Неразрывные пробелы
  // приходят из текстового слоя PDF и ломают разбиение на слова.
  const normalized = (text ?? "").replace(/[\u00A0\u2007\u202F]/g, " ").replace(/[ \t]+/g, " ");
  // Чужой документ разбирается только по подписям: сетка полей у него другая,
  // и числа под теми же номерами означают там не то же самое.
  const foreign = looksLikeForeignDocument(normalized);
  const segments = foreign ? new Map<number, string>() : splitNumberedFields(normalized);

  const vin = pickVin(segments, normalized);
  const plate = (foreign ? pickForeignPlate(normalized) : null)
    ?? pickPlate(segments, normalized, vin?.value ?? "");
  const year = pickYear(segments, normalized, currentYear);
  const displacement = pickDisplacement(segments, normalized);
  const power = pickPower(segments, normalized);
  const color = pickColor(segments, normalized);
  const owner = pickOwner(segments, normalized);
  const { make, model } = pickMakeModel(segments, normalized);
  const curbWeight = pickNumber(segments, 9, 300, 6000);
  const maxWeight = pickNumber(segments, 10, 400, 40000);
  const seats = pickSeats(segments, normalized);
  const liters = displacement ? nominalEngineLiters(displacement.value) : "";

  const fields: TechPassportFields = {
    vin, plate, year, engineDisplacementCc: displacement, enginePowerKw: power,
    color, ownerName: owner, make, model,
    engineDisplacementLiters: liters ? field(liters, displacement?.confidence ?? "medium", "derived") : null,
    seats, curbWeightKg: curbWeight, maxWeightKg: maxWeight,
  };

  const warnings: string[] = [];
  const hasValues = Boolean(vin || plate || make || year);
  const documentKind = detectDocumentKind(normalized, segments, hasValues, foreign);

  if (documentKind === "legend") {
    warnings.push("Похоже, распознана оборотная сторона карточки с расшифровкой полей. Сфотографируйте лицевую сторону.");
  }
  if (documentKind === "foreign") {
    warnings.push("Документ не похож на казахстанское свидетельство — данные заполните вручную и проверьте.");
  }
  // В предупреждения попадают только те пометки, по которым менеджеру есть что
  // сделать. Пояснения вроде «у короткого номера кузова контрольной цифры не
  // бывает» остаются в самом поле и на экран не лезут.
  const actionable = /сверьте|проверьте|найден по форме/i;
  for (const parsed of [vin, plate, make, displacement]) {
    if (parsed?.note && actionable.test(parsed.note)) warnings.push(parsed.note);
  }

  // Перекрёстные проверки: они ловят сдвиг полей на одну позицию, из-за
  // которого масса без нагрузки молча становилась объёмом двигателя.
  if (curbWeight && maxWeight && Number(curbWeight.value) > Number(maxWeight.value)) {
    warnings.push("Масса без нагрузки больше разрешённой максимальной — поля 9 и 10 могли перепутаться.");
  }
  if (displacement && power) {
    const perLiter = Number(power.value) / (Number(displacement.value) / 1000);
    if (perLiter < 15 || perLiter > 140) {
      warnings.push("Объём и мощность плохо сходятся друг с другом — проверьте оба поля.");
    }
  }
  if (plate && segments.get(12)) {
    const region = plate.value.slice(-2);
    const expected = REGION_NAMES[region];
    const address = (segments.get(12) ?? "").toUpperCase();
    const matchesOther = Object.entries(REGION_NAMES).some(([code, pattern]) => code !== region && pattern.test(address));
    if (expected && !expected.test(address) && matchesOther) {
      warnings.push("Регион в госномере не совпадает с местом жительства — сверьте номер.");
    }
  }
  if (vin?.value && looksLikeIsoVin(vin.value) && year && isoVinChecksumValid(vin.value)) {
    const candidates = vinModelYears(vin.value[9], currentYear);
    if (candidates.length && !candidates.some((candidate) => Math.abs(candidate - Number(year.value)) <= 1)) {
      warnings.push("Год выпуска не сходится с годом, зашитым в VIN — проверьте поле 6.");
    }
  }

  let score = 0;
  for (const [key, parsed] of Object.entries(fields) as Array<[TechPassportFieldKey, ParsedField | null]>) {
    if (!parsed) continue;
    score += FIELD_WEIGHTS[key] * CONFIDENCE_WEIGHT[parsed.confidence];
  }
  score = Math.round(Math.min(100, score));
  if (documentKind === "legend") score = Math.min(score, 20);

  const values: TechPassportValues = {
    ...EMPTY_VALUES,
    vin: vin?.value ?? "",
    plate: plate?.value ?? "",
    year: year?.value ?? "",
    engineDisplacementCc: displacement?.value ?? "",
    enginePowerKw: power?.value ?? "",
    color: color?.value ?? "",
    ownerName: owner?.value ?? "",
    make: make?.value ?? "",
    model: model?.value ?? "",
  };

  const extras: TechPassportExtras = {
    ...EMPTY_EXTRAS,
    engineDisplacementLiters: liters,
    seats: seats?.value ?? "",
    curbWeightKg: curbWeight?.value ?? "",
    maxWeightKg: maxWeight?.value ?? "",
  };

  return { values, extras, fields, documentKind, score, warnings: [...new Set(warnings)] };
}

/** Год по десятому знаку VIN — только для сверки, самостоятельного значения не имеет. */
const VIN_YEAR_CODES = "ABCDEFGHJKLMNPRSTVWXY123456789";

/**
 * Все годы, которым может соответствовать десятый знак VIN. Их всегда
 * несколько: код повторяется каждые тридцать лет, и однозначно выбрать нельзя —
 * «V» это и 1997, и 2027. Поэтому сверка годится только на то, чтобы поймать
 * год, не подходящий ни под один вариант.
 */
export function vinModelYears(code: string, currentYear: number): number[] {
  const index = VIN_YEAR_CODES.indexOf(code.toUpperCase());
  if (index < 0) return [];
  const years: number[] = [];
  for (let year = 1980 + index; year <= currentYear + 1; year += 30) years.push(year);
  return years;
}
