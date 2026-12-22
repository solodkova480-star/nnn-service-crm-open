import "server-only";

import { createHash } from "node:crypto";

import { askOpenRouter, parseJsonObject } from "@/lib/ai-vehicle.server";
import { cached } from "@/lib/cache.server";
import {
  looksLikeServiceNumber,
  nominalEngineLiters,
  parseTechPassport,
  repairPlate,
  repairVin,
  type DocumentKind,
  type TechPassportValues,
} from "@/lib/tech-passport-fields";

/**
 * Дочитывание техпаспорта искусственным интеллектом.
 *
 * Зачем. Регулярки читают документ по номерам полей и рассыпаются от любого
 * отклонения: поля 6 и 7 стоят в одной строке, мощность спрятана внутри поля 13
 * («13. Орындар / Мест / Seats 5, 125kW, ГБЖ»), категории ТС в документе может
 * не быть вовсе — и тогда пропадают сразу марка и модель. Владелец описал это
 * так: «ИИ почему-то не сработал». Он и не мог: до сегодняшнего дня ИИ видел
 * только уже разобранные поля и ни разу — сырой текст документа.
 *
 * Что делаем. Правила остаются первым и основным читателем — они бесплатны,
 * мгновенны и на нормальной карточке справляются. ИИ включается ТОЛЬКО там,
 * где они не справились: чего-то важного нет или прочитанное не проходит
 * проверку формы. Полностью разобранный документ в сеть не уходит вовсе — это
 * и деньги, и лишние секунды на приёмке.
 *
 * Чему верим. Ровно тому же принципу, что и в ai-vehicle.server.ts: документ
 * первичен. Ответ модели не подменяет уверенно прочитанное правилами, а
 * закрывает пропуски. Каждое поле от ИИ проходит те же проверки формы, что и
 * поле от правил: VIN — 17 знаков и контрольный разряд, год — рамки, объём и
 * мощность — разумные пределы, госномер — казахстанский формат с кодом региона
 * 01–20. Не прошло — не берём: пустое поле менеджер заполнит сам, а неверное
 * уедет в подбор масла как факт.
 *
 * Персональные данные. ФИО владельца в запросе допустимы — это его же
 * документ, который он сам и принёс. В журнал не уходит ничего, кроме факта
 * вызова: ни текста документа, ни VIN, ни имени, ни ИИН.
 */

/**
 * Поля разбора техпаспорта — те же самые, что отдаёт разбор документа
 * (TechPassportValues из tech-passport-fields.ts). Своего списка здесь нет
 * намеренно: два списка неизбежно разъезжаются, и стоило бы добавить поле в
 * разбор, как ИИ-дочитывание про него не узнало бы. Прежний здешний тип звался
 * TechPassportFields — ровно как другой, непохожий тип в разборе, и на чтении
 * это путало сильнее, чем помогало.
 */
export type TechPassportFieldName = keyof TechPassportValues;

/**
 * Тип документа берётся оттуда же. Разбор знает на одно значение больше
 * («legend» — оборот карточки с расшифровкой полей), и это не помеха: модель
 * про такую страницу отвечает «unknown», а общий тип избавляет от второго
 * перечисления, которое пришлось бы поддерживать вручную.
 */
export type TechPassportDocumentKind = DocumentKind;

export type AiTechPassportReading = {
  /** Итог слияния: правила плюс то, что дочитал ИИ. */
  fields: TechPassportValues;
  /** Какие поля пришли от ИИ (в документе их правила не увидели). */
  filled: TechPassportFieldName[];
  /** Какие поля ИИ прочитал иначе, чем правила. Текст для менеджера. */
  conflicts: string[];
  /** Одной фразой по-русски: что именно дочитал ИИ. Показывается на приёмке. */
  summary: string;
  /** Что это за документ по мнению модели. */
  documentKind: TechPassportDocumentKind;
  /** Насколько уверена модель в собственном чтении. */
  aiConfidence: "high" | "medium" | "low";
  /** Ходили ли в сеть на самом деле (могли ответить из памяти). */
  fromCache: boolean;
};

/**
 * Быстрая и дешёвая модель: здесь не нужен ни веб-поиск, ни рассуждение о
 * машине — нужно вытащить поля из каши, которую выдал OCR. Модель с поиском
 * (она стоит в OPENROUTER_VEHICLE_MODEL) на этой задаче только медленнее.
 */
const MODEL = process.env.OPENROUTER_DOCUMENT_MODEL?.trim() || "openai/gpt-4o-mini";

/**
 * Таймаут короче, чем у подбора: маршрут приёмки живёт 15 секунд, и лучше
 * вернуть менеджеру разбор по правилам, чем упереться в предел функции.
 */
const REQUEST_TIMEOUT_MS = 11_000;

/** Один документ спрашивается один раз: карточка машины не меняется. */
const CACHE_TTL_SECONDS = 30 * 24 * 3600;

/** Версия промпта в ключе кэша: правим формулировку — старые ответы перестают читаться. */
const PROMPT_VERSION = "v1";

/** Сколько текста показываем модели. Больше страницы техпаспорта не бывает. */
const MAX_TEXT_CHARS = 6_000;

/** Ниже этого текста читать нечего: пустой текстовый слой ИИ не спасёт. */
const MIN_TEXT_CHARS = 12;

const FIELD_LABELS: Record<TechPassportFieldName, string> = {
  plate: "госномер",
  make: "марка",
  model: "модель",
  vin: "VIN",
  year: "год выпуска",
  engineDisplacementCc: "объём двигателя",
  enginePowerKw: "мощность",
  color: "цвет",
  ownerName: "владелец",
};

/** Порядок полей в слиянии и в подписи для менеджера. Один список на весь модуль. */
const FIELD_NAMES = Object.keys(FIELD_LABELS) as TechPassportFieldName[];

/** Поля, без которых приёмка буксует: их отсутствие — повод позвать ИИ. */
const CRITICAL_FIELDS: TechPassportFieldName[] = ["vin", "make", "model", "year", "engineDisplacementCc"];

// ---------------------------------------------------------------------------
// Проверки формы
//
// Проверка одна и та же для правил и для ИИ: источник значения не важен, важна
// форма. Раньше это был лозунг, а не факт: здесь лежала своя таблица
// кириллических двойников, свой контрольный разряд VIN, свой ремонт госномера
// и свои читатели цвета, марки и владельца — вторые экземпляры того, что уже
// умеет разбор документа. Они успели разойтись (один и тот же короткий номер
// кузова один модуль отдавал с дефисом, другой без; списки слов-подписей с
// оборота карточки были разными), и правка в одном месте до второго не
// доезжала.
//
// Теперь проверка устроена так: значение заворачивается в кусочек карточки и
// прогоняется тем же разбором, что и настоящий документ. Контрольный разряд
// VIN при этом считает vin-similarity.ts — он был в проекте раньше и остаётся
// единственным его владельцем; сюда он приходит через repairVin.
// ---------------------------------------------------------------------------

export type VinReading = { value: string; quality: "strict" | "weak" | "none" };

/** Значение в одну строку: перенос внутри значения сломал бы разметку карточки-пробы. */
function oneLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/**
 * VIN. Чинится ровно так же, как при разборе документа: кириллические двойники
 * — в латиницу, I, O и Q — в 1, 0 и 0 (этих букв в VIN по ISO 3779 не бывает),
 * контрольный разряд считает vin-similarity.ts.
 *
 * Служебные номера в VIN не пускаются никогда: серия свидетельства
 * (AJ99389679), номер бланка (VL00000001) и номер документа eGov по форме
 * похожи на короткий номер кузова, а машина по ним не находится вовсе.
 */
export function readVin(raw: string): VinReading {
  const value = oneLine(raw);
  if (!value || looksLikeServiceNumber(value)) return { value: "", quality: "none" };
  const repair = repairVin(value);
  if (repair.kind === "none") return { value: "", quality: "none" };
  // «strict» — это сошедшийся контрольный разряд. У короткого номера кузова
  // его не бывает вовсе, поэтому такой номер всегда «weak»: не повод отказать,
  // но и не повод считать проверку пройденной.
  return { value: repair.vin, quality: repair.checksumValid ? "strict" : "weak" };
}

/**
 * Единица к мощности дописывается только тогда, когда её нет в самом значении.
 * Голое «125» без якоря разбор принять не может — мало ли какое это число, —
 * а «150 л.с.» и «125 kW» он разберёт сам и лошадиные силы переведёт.
 */
function powerProbe(value: string): string {
  return /\p{L}/u.test(value) ? value : `Мощность, кВт ${value}`;
}

/**
 * Проверка набора значений разбором документа.
 *
 * Значения складываются в кусочек карточки с теми же номерами полей, что и в
 * настоящем свидетельстве, и читаются обратно. Что вернулось — прошло проверку
 * формы и заодно приведено к тому же виду, что и значение из документа
 * («MERCEDES BENZ» → «MERCEDES-BENZ», «ҚАРА/BLACK» → «ҚАРА / BLACK»). Что не
 * вернулось — формы не держит: масса вместо объёма, подпись с оборота карточки
 * вместо марки, год 1066.
 *
 * Набором, а не по одному полю: марка и модель стоят в документе одним полем,
 * и по отдельности их не проверить — «CAMRY» без марки разбор честно прочитает
 * как марку.
 */
export function checkTechPassportValues(draft: Partial<TechPassportValues>): TechPassportValues {
  const raw = {
    vin: oneLine(draft.vin),
    plate: oneLine(draft.plate),
    make: oneLine(draft.make),
    model: oneLine(draft.model),
    year: oneLine(draft.year),
    engineDisplacementCc: oneLine(draft.engineDisplacementCc),
    enginePowerKw: oneLine(draft.enginePowerKw),
    color: oneLine(draft.color),
    ownerName: oneLine(draft.ownerName),
  };

  const checked: TechPassportValues = {
    vin: "", plate: "", year: "", engineDisplacementCc: "", enginePowerKw: "",
    color: "", ownerName: "", make: "", model: "",
  };

  // VIN и госномер проверяются примитивами напрямую: у обоих жёсткая форма, и
  // заворачивать их в пробу незачем.
  checked.vin = readVin(raw.vin).value;
  checked.plate = raw.plate ? repairPlate(raw.plate)?.plate ?? "" : "";

  const makeModel = [raw.make, raw.model].filter(Boolean).join(" ");
  const probe: string[] = [];
  if (makeModel) probe.push(`2. ${makeModel}`);
  if (raw.year) probe.push(`6. ${raw.year}`);
  if (raw.engineDisplacementCc) probe.push(`7. ${raw.engineDisplacementCc}`);
  if (raw.color) probe.push(`8. ${raw.color}`);
  if (raw.ownerName) probe.push(`11. ${raw.ownerName}`);
  if (raw.enginePowerKw) probe.push(`13. ${powerProbe(raw.enginePowerKw)}`);

  if (probe.length) {
    const values = parseTechPassport(probe.join("\n")).values;
    // Берём только то, что сами же и положили: разбор ищет значения по всему
    // тексту, и без этого условия пустое поле могло бы «найтись» в соседнем.
    if (raw.year) checked.year = values.year;
    if (raw.engineDisplacementCc) checked.engineDisplacementCc = values.engineDisplacementCc;
    if (raw.enginePowerKw) checked.enginePowerKw = values.enginePowerKw;
    if (raw.color) checked.color = values.color;
    if (raw.ownerName) checked.ownerName = values.ownerName;
    if (raw.make) {
      checked.make = values.make;
      checked.model = values.model;
    } else if (raw.model) {
      // Марки нет — значит в поле 2 стоит одна модель, и разбор честно принял
      // её за марку. Возвращаем на место, иначе модель молча пропадёт.
      checked.model = [values.make, values.model].filter(Boolean).join(" ");
    }
  }

  // У электромобиля рабочего объёма нет, и ноль здесь — значение, а не провал
  // чтения. Разбор документа такого не отдаёт (в карточке стоит прочерк), но
  // от модели ноль прийти может, и терять его незачем.
  if (!checked.engineDisplacementCc && /^0+$/.test(raw.engineDisplacementCc)) {
    checked.engineDisplacementCc = "0";
  }

  return checked;
}

/**
 * Грубая сверка объёма с мощностью: атмосферный или турбированный мотор даёт
 * примерно 15–140 кВт с литра. Нужна ровно для одного случая — когда поля
 * съехали на позицию и в объём приехала масса без нагрузки. 1450 «см³» при
 * 92 кВт даёт 63 кВт/л и выглядит правдоподобно, а вот 1450 при 220 кВт — уже
 * нет. Возвращает null, когда сверять не с чем.
 *
 * Рамки те же, что у перекрёстной проверки в разборе документа: там она
 * выносит менеджеру предупреждение, здесь — выбирает между двумя значениями,
 * и расходиться им нельзя. Иначе разбор молча считает пару сомнительной, а
 * слияние — правдоподобной.
 */
function powerFitsDisplacement(cc: string, kw: string): boolean | null {
  const liters = Number(cc) / 1000;
  const power = Number(kw);
  if (!Number.isFinite(liters) || liters < 0.6 || !Number.isFinite(power) || power < 15) return null;
  const ratio = power / liters;
  return ratio >= 15 && ratio <= 140;
}

// ---------------------------------------------------------------------------
// Когда звать ИИ
// ---------------------------------------------------------------------------

export function techPassportAiConfigured(): boolean {
  return Boolean(process.env.OPENROUTER_API_KEY?.trim());
}

/**
 * Нужен ли ИИ этому документу.
 *
 * Три повода: важного поля нет вовсе; прочитанное поле не проходит проверку
 * формы (значит правила подобрали мусор); разбор сам себе не доверяет. Во всех
 * остальных случаях запрос не отправляется — и документ не покидает сервер.
 */
export function techPassportNeedsAi(
  draft: Partial<TechPassportValues>,
  options: { confidence?: number } = {},
): boolean {
  if (!techPassportAiConfigured()) return false;
  if (typeof options.confidence === "number" && options.confidence < 80) return true;
  for (const name of CRITICAL_FIELDS) {
    if (!oneLine(draft[name])) return true;
  }
  // Поле есть, но формы не держит: 1450 в объёме двигателя, «МАРКАСЫ» в марке.
  // Весь набор проверяется одним прогоном: разбор всё равно читает поля вместе.
  const checked = checkTechPassportValues(draft);
  for (const name of FIELD_NAMES) {
    if (oneLine(draft[name]) && !checked[name]) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Запрос
// ---------------------------------------------------------------------------

export type AiAnswer = {
  documentKind?: string;
  plate?: string;
  make?: string;
  model?: string;
  vin?: string;
  year?: string | number;
  engineDisplacementCc?: string | number;
  enginePowerKw?: string | number;
  color?: string;
  ownerName?: string;
  confidence?: string;
};

/**
 * Промпт.
 *
 * Без описания документа модель путает поля 6 и 7 (год и объём стоят в одной
 * строке), подставляет в объём массу из полей 9 и 10 и принимает номер бланка
 * за VIN. Поэтому структура карточки описана прямо здесь, вместе с ловушками,
 * на которых спотыкались правила.
 */
function buildPrompt(text: string): string {
  return [
    "Ты разбираешь документ на автомобиль из Казахстана. Текст ниже получен из PDF",
    "или из распознавания фотографии, поэтому он может быть с ошибками, без",
    "пробелов, с перепутанным порядком строк и со смешанными алфавитами.",
    "",
    "Свидетельство о регистрации ТС (пластиковая карта) имеет 15 пронумерованных полей:",
    "1 — регистрационный номер (госномер), 2 — марка и модель, 3 — категория,",
    "4 — дата выдачи свидетельства, 5 — VIN / номер кузова / шасси, 6 — год выпуска,",
    "7 — рабочий объём двигателя в куб. см, 8 — цвет, 9 — масса без нагрузки в кг,",
    "10 — разрешённая максимальная масса в кг, 11 — владелец, 12 — место жительства,",
    "13 — особые отметки, 14 — отметка о снятии с учёта, 15 — серия и номер свидетельства.",
    "",
    "Что важно знать про этот документ:",
    "— поля напечатаны в две колонки, поэтому 6 и 7, а также 9 и 10 часто стоят в одной строке;",
    "— мощность в киловаттах почти всегда спрятана внутри поля 13 среди других слов,",
    "  например «13. Орындар / Мест / Seats 5, 125kW, ГБЖ» — здесь 5 это число мест,",
    "  а 125 kW это мощность. Отдельного поля мощности на карточке нет;",
    "— значения двуязычные: цвет «ҚАРА/BLACK», владелец «СЕРІКОВ АЗАМАТ / SERIKOV AZAMAT»;",
    "— внизу карточки два служебных номера вида AJ99389679 и VL00000001. Это серия",
    "  свидетельства и номер бланка. Ни один из них не VIN и не госномер;",
    "— объём двигателя это 4 цифры около 1000–5000, масса это тоже 4 цифры. Не перепутай:",
    "  объём стоит в поле 7, массы в полях 9 и 10.",
    "",
    "Встречаются и другие документы:",
    "— старый бумажный техпаспорт без номеров полей, подписи словами («Рабочий объем",
    "  двигателя», «Мощность, кВт/л.с.» в виде пары «54/73,5», «Кузов №», «Двигатель №»).",
    "  Номер двигателя похож на VIN, но это не VIN;",
    "— электронное свидетельство с портала eGov: таблица «подпись: значение», сверху номер",
    "  документа вида 2024-0455512 (это не VIN), внизу отметка об электронной подписи;",
    "— иностранное свидетельство (Россия, Кыргызстан, Армения). Тогда сетка полей другая.",
    "",
    "Правила ответа:",
    "1. Пиши только то, что видишь в тексте. Ничего не достраивай и не угадывай по марке.",
    "2. Если поля в тексте нет — пустая строка. Пустое поле лучше выдуманного: по нему",
    "   механик подберёт не то масло.",
    "3. VIN это ровно 17 знаков, букв I, O и Q в нём не бывает. Короткий номер кузова",
    "   японской машины (например UA1-1003618) оставь как есть, не дополняй до 17 знаков.",
    "4. Госномер Казахстана: три цифры, три буквы и две цифры кода региона (123ABC02),",
    "   либо старого образца — буква, три цифры, две буквы, регион (A123BC07). Код региона",
    "   всегда от 01 до 20. Буквы в госномере латинские.",
    "5. Объём двигателя дай в кубических сантиметрах как есть, целым числом (1499, 2362).",
    "6. Мощность дай в киловаттах. Если в документе только лошадиные силы — переведи.",
    "7. Марку и модель дай латиницей, раздельно: марка отдельно, модель отдельно.",
    "8. Если попалась оборотная сторона карточки с расшифровкой полей и без значений —",
    "   верни пустые поля и documentKind \"unknown\".",
    "",
    "Ответь ТОЛЬКО объектом JSON, без пояснений и разметки:",
    "{",
    '  "documentKind": "kz_card" | "kz_paper" | "egov" | "foreign" | "unknown",',
    '  "plate": "госномер",',
    '  "make": "марка",',
    '  "model": "модель",',
    '  "vin": "VIN или номер кузова",',
    '  "year": "год выпуска",',
    '  "engineDisplacementCc": "объём в куб. см",',
    '  "enginePowerKw": "мощность в кВт",',
    '  "color": "цвет как написан в документе",',
    '  "ownerName": "владелец как написан в документе",',
    '  "confidence": "high" | "medium" | "low"',
    "}",
    "",
    "Текст документа:",
    "---",
    text,
    "---",
  ].join("\n");
}

/** Значения берутся из разбора документа: одно перечисление на оба читателя. */
const DOCUMENT_KINDS: TechPassportDocumentKind[] = ["kz_card", "kz_paper", "egov", "legend", "foreign", "unknown"];

function normalizeDocumentKind(value: string | undefined): TechPassportDocumentKind {
  const kind = String(value ?? "").trim().toLowerCase() as TechPassportDocumentKind;
  return DOCUMENT_KINDS.includes(kind) ? kind : "unknown";
}

function normalizeConfidence(value: string | undefined): "high" | "medium" | "low" {
  const level = String(value ?? "").trim().toLowerCase();
  return level === "high" || level === "low" ? level : "medium";
}

/** Отпечаток документа: один и тот же текст спрашивается один раз. */
function fingerprint(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim().toUpperCase();
  return createHash("sha256").update(`${PROMPT_VERSION}|${MODEL}|${normalized}`).digest("hex").slice(0, 32);
}

export type ValidatedAnswer = {
  fields: Partial<TechPassportValues>;
  vinQuality: VinReading["quality"];
  documentKind: TechPassportDocumentKind;
  confidence: "high" | "medium" | "low";
};

/**
 * Проверка ответа модели. Каждое поле проходит ту же проверку формы, что и
 * поле от правил: источник значения не даёт ему никаких послаблений.
 */
export function validateAiAnswer(answer: AiAnswer | null): ValidatedAnswer | null {
  if (!answer) return null;
  const checked = checkTechPassportValues({
    vin: oneLine(answer.vin),
    plate: oneLine(answer.plate),
    make: oneLine(answer.make),
    model: oneLine(answer.model),
    year: oneLine(answer.year),
    engineDisplacementCc: oneLine(answer.engineDisplacementCc),
    enginePowerKw: oneLine(answer.enginePowerKw),
    color: oneLine(answer.color),
    ownerName: oneLine(answer.ownerName),
  });

  const fields: Partial<TechPassportValues> = {};
  for (const name of FIELD_NAMES) {
    if (checked[name]) fields[name] = checked[name];
  }

  if (!Object.keys(fields).length) return null;
  return {
    fields,
    vinQuality: readVin(oneLine(answer.vin)).quality,
    documentKind: normalizeDocumentKind(answer.documentKind),
    confidence: normalizeConfidence(answer.confidence),
  };
}

// ---------------------------------------------------------------------------
// Слияние
// ---------------------------------------------------------------------------

function describeValue(name: TechPassportFieldName, value: string): string {
  if (name === "engineDisplacementCc") {
    // Литраж считает разбор документа: менеджер видит одну и ту же цифру и в
    // карточке, и в подписи ИИ, а округление живёт в одном месте.
    const liters = nominalEngineLiters(value);
    return liters ? `${value} см³ (${liters} л)` : `${value} см³`;
  }
  if (name === "enginePowerKw") return `${value} кВт`;
  return value;
}

/**
 * Слияние черновика от правил с ответом ИИ.
 *
 * Правило простое: уверенно прочитанное правилами остаётся. ИИ закрывает
 * пропуски и заменяет только то, что проверку формы не прошло, — то есть то,
 * что в карточку всё равно нельзя было пускать. Расхождение между источниками
 * не прячется, а выносится менеджеру: он видит документ и решит сам.
 */
export function mergeAiTechPassport(
  draft: Partial<TechPassportValues>,
  answer: ValidatedAnswer,
): { fields: TechPassportValues; filled: TechPassportFieldName[]; conflicts: string[] } {
  const fields = {} as TechPassportValues;
  const filled: TechPassportFieldName[] = [];
  const conflicts: string[] = [];
  // Черновик проверяется один раз на весь набор — теми же правилами, что и
  // ответ модели. Иначе сравнивали бы разное с разным.
  const checked = checkTechPassportValues(draft);
  // Мощность нужна раньше, чем до неё дойдёт очередь: ею сверяется объём.
  const knownKw = checked.enginePowerKw || String(answer.fields.enginePowerKw ?? "");

  for (const name of FIELD_NAMES) {
    const rawDraft = oneLine(draft[name]);
    const checkedDraft = checked[name];
    const fromAi = oneLine(answer.fields[name]);

    if (!fromAi) {
      // ИИ этого поля не увидел — остаётся то, что было, даже если проверку
      // формы оно не прошло: решать менеджеру, а не стирать молча.
      fields[name] = rawDraft;
      continue;
    }
    if (!rawDraft) {
      fields[name] = fromAi;
      filled.push(name);
      continue;
    }
    if (!checkedDraft) {
      // Правила подобрали значение, которое формы не держит (масса вместо
      // объёма, легенда вместо марки). Тут ИИ не спорит с документом, а чинит.
      fields[name] = fromAi;
      filled.push(name);
      conflicts.push(`${FIELD_LABELS[name]}: правила прочитали «${rawDraft}», это не похоже на правду — взяли «${describeValue(name, fromAi)}»`);
      continue;
    }
    if (checkedDraft === fromAi) {
      fields[name] = checkedDraft;
      continue;
    }
    // Особый случай VIN: если правила прочитали номер, у которого не сходится
    // контрольный разряд, а у ИИ сходится, — прав ИИ. Это ровно та ошибка,
    // из-за которой битый VIN уходил в декодер и «машина не находилась».
    if (name === "vin" && readVin(checkedDraft).quality === "weak" && answer.vinQuality === "strict") {
      fields[name] = fromAi;
      filled.push(name);
      conflicts.push(`VIN: правила прочитали «${checkedDraft}», по контрольному разряду верно «${fromAi}»`);
      continue;
    }
    // Особый случай объёма: он проходит рамки сам по себе, но может быть
    // массой из соседнего поля. Если с мощностью он не сходится, а объём от ИИ
    // сходится — правило подобрало не то число, а не ИИ ошибся.
    if (name === "engineDisplacementCc" && knownKw
      && powerFitsDisplacement(checkedDraft, knownKw) === false
      && powerFitsDisplacement(fromAi, knownKw) === true) {
      fields[name] = fromAi;
      filled.push(name);
      conflicts.push(`объём двигателя: прочитанные правилами ${checkedDraft} см³ не сходятся с мощностью ${knownKw} кВт — взяли ${describeValue(name, fromAi)}`);
      continue;
    }
    fields[name] = checkedDraft;
    conflicts.push(`${FIELD_LABELS[name]}: в документе прочитано «${checkedDraft}», ИИ увидел «${describeValue(name, fromAi)}» — оставили прочитанное`);
  }

  return { fields, filled, conflicts };
}

/** Подпись для менеджера: откуда взялись цифры, которых не было. */
export function aiReadingSummary(
  filled: TechPassportFieldName[],
  conflicts: string[],
  fields: TechPassportValues,
): string {
  const parts: string[] = [];
  if (filled.length) {
    const listed = filled.map((name) => `${FIELD_LABELS[name]} ${describeValue(name, fields[name])}`);
    parts.push(`ИИ дочитал по документу: ${listed.join(", ")}.`);
  }
  if (conflicts.length) parts.push(`Расхождения: ${conflicts.join("; ")}.`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Вход
// ---------------------------------------------------------------------------

async function askDocumentAi(text: string): Promise<ValidatedAnswer | null> {
  // В журнал — только факт вызова: в тексте документа лежат VIN, ФИО и адрес.
  console.log("[ии-документ] спрашиваем разбор техпаспорта");
  const raw = await askOpenRouter(buildPrompt(text), {
    model: MODEL,
    timeoutMs: REQUEST_TIMEOUT_MS,
    logTag: "ии-документ",
  });
  if (!raw) return null;
  return validateAiAnswer(parseJsonObject<AiAnswer>(raw));
}

/**
 * Убрать из текста то, что наружу отправлять незачем.
 *
 * Электронное свидетельство с портала содержит ИИН собственника. Для разбора
 * машины он не нужен ни для чего: ни одно поле формы из него не берётся.
 * А уходил бы он вместе со всем текстом к внешнему источнику — двенадцать
 * цифр, по которым человека находят в любой базе страны.
 *
 * Вырезаем ровно двенадцатизначные последовательности: VIN на них не похож
 * (семнадцать знаков с буквами), объём и массы короче, год тем более. Место
 * остаётся помеченным, чтобы модель не склеила соседние поля в одно.
 */
function withoutPersonalNumbers(text: string): string {
  return text.replace(/(?<!\d)\d{12}(?!\d)/g, "[личный номер скрыт]");
}

/**
 * Спросить источник о документе. Один текст спрашивается один раз: ключ — его
 * отпечаток, и повторное открытие того же файла на приёмке ничего не стоит.
 * Личный номер вырезается до отправки, наружу уходит уже без него.
 */
export async function askTechPassportAi(
  rawText: string,
): Promise<{ answer: ValidatedAnswer | null; fromCache: boolean }> {
  if (!techPassportAiConfigured()) return { answer: null, fromCache: false };
  const text = String(rawText ?? "").trim();
  if (text.length < MIN_TEXT_CHARS) return { answer: null, fromCache: false };

  let fromCache = true;
  const answer = await cached<ValidatedAnswer | null>(
    `tech-passport-ai:${fingerprint(text)}`,
    CACHE_TTL_SECONDS,
    async () => {
      fromCache = false;
      return askDocumentAi(withoutPersonalNumbers(text).slice(0, MAX_TEXT_CHARS));
    },
    // Пустой ответ не запоминаем: источник мог просто не ответить, а через
    // минуту тот же документ прочитается.
    { store: (value) => value !== null },
  );
  return { answer, fromCache };
}

/**
 * Дочитать техпаспорт.
 *
 * Возвращает null, когда ИИ не нужен, не настроен или не смог: приёмка в этом
 * случае просто идёт дальше на том, что прочитали правила. Отказ источника
 * никогда не роняет разбор документа — это то же правило, что и в подборе.
 */
export async function readTechPassportByAi(
  rawText: string,
  draft: Partial<TechPassportValues>,
  options: { confidence?: number; force?: boolean } = {},
): Promise<AiTechPassportReading | null> {
  if (!techPassportAiConfigured()) return null;
  if (!options.force && !techPassportNeedsAi(draft, options)) return null;

  const { answer, fromCache } = await askTechPassportAi(rawText);
  if (!answer) return null;

  const merged = mergeAiTechPassport(draft, answer);
  return {
    fields: merged.fields,
    filled: merged.filled,
    conflicts: merged.conflicts,
    summary: aiReadingSummary(merged.filled, merged.conflicts, merged.fields),
    documentKind: answer.documentKind,
    aiConfidence: answer.confidence,
    fromCache,
  };
}

/**
 * Вход для маршрутов приёмки. Отдаёт ровно то, что увидел ИИ, — без черновика
 * правил, чтобы вызывающий сам решал, что из этого взять.
 *
 * Он существует затем, чтобы второго читателя документа не было вовсе. Второй
 * был: конвейер приёмки держал собственного, со своим запросом, своим кэшем в
 * памяти процесса (после перезапуска функции пустым) и своей проверкой ответа,
 * которая проверяла не то же самое. Тот читатель удалён, а всё нужное —
 * разбор, кэш по отпечатку текста, вырезанный личный номер и проверка формы —
 * есть здесь.
 */
export async function readPassportByAi(
  text: string,
): Promise<Partial<TechPassportValues> | null> {
  const { answer } = await askTechPassportAi(text);
  return answer ? answer.fields : null;
}
