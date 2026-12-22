import "server-only";

import { createHash } from "node:crypto";

import {
  parseTechPassport,
  type DocumentKind,
  type FieldConfidence,
  type FieldOrigin,
  type TechPassportExtras,
  type TechPassportParseResult,
} from "@/lib/tech-passport-parser";
import {
  LATIN_OCR_LANGS,
  isServerOcrEnabled,
  recognizeTechPassportImage,
  serverOcrLangs,
} from "@/lib/tech-passport-ocr.server";
import {
  LATIN_PASS_MIN_MS,
  extractTechPassportPdfText,
  needsLatinRecheck,
  scoreTechPassportText,
  techPassportOcrBudgetMs,
  warmUpTechPassportOcr,
} from "@/lib/tech-passport-pdf.server";
import {
  PASSPORT_FIELD_NAMES,
  PASSPORT_REVIEW_THRESHOLD,
  assessPassportFields,
  passportSourceContext,
  passportValues,
  type PassportFieldName,
  type PassportFieldOrigin,
  type PassportFieldReport,
  type PassportQuality,
} from "@/lib/tech-passport-quality";
// Читатель документа один на весь сервис. Их было два: этот конвейер звал
// собственного, а проверенный — с общим кэшем по отпечатку текста, вырезанным
// личным номером и строгой проверкой ответа — не вызывался ниоткуда, хотя
// тесты написаны именно на него. Два читателя молча расходились: один и тот же
// документ читался по-разному в зависимости от того, кто спрашивал.
import { readPassportByAi, techPassportAiConfigured } from "@/lib/tech-passport-ai.server";

/**
 * Один конвейер чтения техпаспорта на оба входа — стойку менеджера и
 * самостоятельную регистрацию клиента.
 *
 * Раньше каждый маршрут делал своё: доставал текстовый слой, звал регулярки и
 * объявлял уверенность равной 99, если нашёлся хоть какой-то VIN. Ни проверок,
 * ни понимания, откуда взялось значение, ни запасного пути, когда документ —
 * фотография без текстового слоя. Теперь шаги разнесены и каждый честно
 * сообщает о себе: извлечение текста, разбор правилами, дочитывание ИИ,
 * проверка правдоподобия.
 *
 * Что чинилось здесь после ревью.
 *
 * Первое — фотография с телефона не читалась вовсе. Распознавание картинки
 * доставалось из пространства имён модуля разбора PDF приведением типа через
 * unknown, а тот его не реэкспортировал: свойства не было, признак
 * возможности всегда оказывался ложью, и маршрут отвечал «фото распознаём на
 * устройстве» даже там, где сервер прекрасно справился бы сам. Теперь функция
 * берётся прямым типизированным импортом из модуля распознавания, и угадывать
 * по свойствам больше нечего.
 *
 * Второе — богатый результат разбора выбрасывался. parseTechPassport отдаёт по
 * каждому полю уверенность, способ находки и исходную строку, а сверх девяти
 * полей формы — вид документа, предупреждения и дополнительные сведения
 * (литраж, число мест, массы). Обёртка брала только девять строк и считала
 * уверенность заново, второй реализацией; две оценки одного и того же
 * расходились. Теперь разбор проходит через маршрут целиком и служит основой
 * отчёта по полям: уверенность считается один раз — проверками правдоподобия,
 * а разбор её только понижает там, где сам себе не верил.
 *
 * Третье — извлечение текста приводилось к словарю неизвестных значений, и из
 * него брались text и pageCount. Предупреждения («распознать успели не все
 * страницы», «страница не отрисовалась»), доверие к тексту и альтернативные
 * прочтения терялись по дороге. Теперь тип возврата настоящий, предупреждения
 * доходят до менеджера, а второе прочтение той же страницы участвует в разборе
 * наравне с основным.
 *
 * Порядок доверия не меняется ни на одном шаге: документ первичен. ИИ получает
 * поле только там, где правила промолчали или сами себе не поверили, и его
 * ответ проходит ровно те же проверки.
 */

/** Отчёт по полю: проверки плюс то, как его нашёл разбор. */
export type TechPassportFieldDetail = PassportFieldReport & {
  /** Каким способом разбор добыл значение: по номеру поля, по подписи, по форме. */
  method?: FieldOrigin;
  /** Как значение выглядело в документе до починки — если чинили. */
  raw?: string;
};

export type TechPassportReadResult = {
  hash: string;
  /** Плоские значения — ровно то, что уходит в форму приёмки. Совместимо с прежним ответом. */
  parsed: Record<PassportFieldName, string>;
  confidence: number;
  fieldsFound: boolean;
  pageCount: number;
  /** Сколько страниц в документе всего: прочитано может быть меньше. */
  totalPageCount: number;
  source: string;
  /** По каждому полю: значение, уверенность, откуда оно взялось и как найдено. */
  fields: Record<PassportFieldName, TechPassportFieldDetail>;
  /** Поля, на которые менеджер обязан посмотреть глазами. */
  needsReview: PassportFieldName[];
  warnings: string[];
  /** Карточка, старая бумага, выписка eGov или оборот карточки с расшифровкой полей. */
  documentKind: DocumentKind;
  /** Что документ отдаёт сверх девяти полей формы: литраж, число мест, массы. */
  extras: TechPassportExtras;
  /** Доверие к самому тексту (качество слоя или распознавания), 0…100. */
  textConfidence: number;
  ai: { available: boolean; used: boolean; filled: PassportFieldName[] };
};

/**
 * Распознавание фотографии на сервере есть всегда — модуль распознавания
 * импортирован напрямую. Выключить его можно только переменной окружения: на
 * слабой машине или на время разбора инцидентов фото уходит на распознавание в
 * браузере менеджера, как было раньше.
 *
 * Значение считается один раз при загрузке модуля, потому что маршруты
 * проверяют его как обычное булево: окружение функции к этому моменту уже
 * задано и по ходу жизни экземпляра не меняется.
 */
export const serverImageRecognitionAvailable = isServerOcrEnabled();

type ExtractionOutcome = {
  text: string;
  /**
   * Другие прочтения того же документа: запасной порядок кусков из текстового
   * слоя и отдельный латинский проход распознавания. Разбору они нужны как
   * второе мнение по VIN и госномеру.
   */
  alternates: string[];
  pageCount: number;
  totalPageCount: number;
  /** Текст снят со слоя документа или распознан с картинки. */
  origin: PassportFieldOrigin;
  source: string;
  /** Доверие к самому тексту, 0…100. */
  textConfidence: number;
  warnings: string[];
};

async function extractFromPdf(data: Uint8Array): Promise<ExtractionOutcome> {
  // Тип возврата настоящий, а не словарь неизвестных значений: вместе с
  // текстом до маршрута доходят предупреждения, доверие к тексту и вторые
  // прочтения страниц. Признак «это распознавание, а не текстовый слой»
  // берётся из самого результата, а не угадывается по названию источника.
  const extraction = await extractTechPassportPdfText(data);
  return {
    text: extraction.text,
    alternates: extraction.alternates,
    pageCount: extraction.pageCount,
    totalPageCount: extraction.totalPageCount,
    origin: extraction.ocrUsed ? "ocr" : "text",
    source: extraction.source === "pdf_text+ocr"
      ? "server_pdf_text_ocr"
      : extraction.ocrUsed ? "server_pdf_ocr" : "server_pdf_text",
    textConfidence: extraction.confidence,
    warnings: extraction.warnings,
  };
}

async function extractFromImage(data: Uint8Array, deadlineAt: number): Promise<ExtractionOutcome> {
  const base: ExtractionOutcome = {
    text: "",
    alternates: [],
    pageCount: 1,
    totalPageCount: 1,
    origin: "ocr",
    source: "server_image_ocr",
    textConfidence: 0,
    warnings: [],
  };
  if (!isServerOcrEnabled()) {
    return { ...base, warnings: ["Распознавание фотографий на сервере выключено."] };
  }

  // Готовность распознавания ждём отдельно и щедрее, чем само распознавание:
  // первый вызов за жизнь экземпляра тянет языковые модели, и если засчитывать
  // это в бюджет документа, первое фото у стойки всегда упирается в срок.
  await warmUpTechPassportOcr();
  // Распознавание знает про общий срок документа, а не живёт своим: прежде оно
  // заводило собственный бюджет поверх прогрева и могло одно съесть больше
  // половины времени функции.
  const ocrBudgetMs = Math.min(techPassportOcrBudgetMs(), Math.max(1_000, deadlineAt - Date.now()));
  const deadline = Date.now() + ocrBudgetMs;

  const primary = await recognizeTechPassportImage(data, { langs: serverOcrLangs(), deadline });
  // Отказ распознавания — не ошибка приёмки: маршрут отвечает пустым разбором
  // с пояснением, а экран уходит на распознавание в браузере.
  if (!primary.ok) return { ...base, warnings: [primary.message] };

  const alternates: string[] = [];
  // Со смесью kaz+rus+eng модель тянет к кириллице и портит ровно те поля,
  // которые обязаны быть латинскими. Второй, английский проход даётся только
  // если на него осталось время.
  if (needsLatinRecheck(primary.text) && deadline - Date.now() > LATIN_PASS_MIN_MS) {
    const latin = await recognizeTechPassportImage(data, { langs: LATIN_OCR_LANGS, deadline });
    if (latin.ok && latin.text !== primary.text) alternates.push(latin.text);
  }

  const quality = scoreTechPassportText(primary.text);
  return {
    ...base,
    text: primary.text,
    alternates,
    // Доверие к тексту — это разметка документа и уверенность распознавания
    // вместе: обе умеют быть низкими одновременно.
    textConfidence: Math.round(quality.score * 0.6 + primary.confidence * 0.4),
    warnings: quality.meaningful
      ? []
      : ["Фотография прочиталась плохо: проверьте поля глазами или пришлите снимок без бликов."],
  };
}

function extractText(data: Uint8Array, contentType: string, deadlineAt: number): Promise<ExtractionOutcome> {
  return contentType === "application/pdf" ? extractFromPdf(data) : extractFromImage(data, deadlineAt);
}

/**
 * Насколько верить самому разбору. Уверенность по полю считает проверка
 * правдоподобия — она одна и общая с браузерным запасным путём. Разбор к ней
 * добавляет только собственное сомнение: значение, найденное по форме в общем
 * тексте, заслуживает меньшего доверия, чем то же значение под своим номером
 * поля. Понижать разбор может, повышать — нет.
 */
const PARSER_TRUST: Record<FieldConfidence, number> = { high: 1, medium: 0.9, low: 0.78 };

/** Поля, без которых приёмка не поедет: по ним считается общее доверие к разбору. */
const IMPORTANT_FIELDS: PassportFieldName[] = ["vin", "plate", "make", "model", "year", "engineDisplacementCc"];

type Reading = { parse: TechPassportParseResult; quality: PassportQuality };

function originsOf(origin: PassportFieldOrigin): Record<PassportFieldName, PassportFieldOrigin> {
  return Object.fromEntries(
    PASSPORT_FIELD_NAMES.map((name) => [name, origin]),
  ) as Record<PassportFieldName, PassportFieldOrigin>;
}

function readDocument(text: string, origin: PassportFieldOrigin): Reading {
  const parse = parseTechPassport(text);
  // Контекст нужен и здесь, а не только на сведённом наборе. По этим оценкам
  // выбирается лучшее прочтение поля, и без контекста выбор слеп: номер кузова
  // японской машины получал ноль у всех прочтений сразу, поэтому побеждало
  // любое — в том числе то, где его не прочитали вовсе.
  const context = passportSourceContext(parse);
  return { parse, quality: assessPassportFields(parse.values, originsOf(origin), context) };
}

/**
 * Контекст разбора для проверок, собранный по сведённому набору: у каждого
 * поля своё прочтение-победитель, и происхождение берётся именно из него.
 *
 * Вид документа при этом всегда один — основного прочтения: альтернативы это
 * тот же документ, снятый другим способом, и объявлять оборот карточки
 * иностранным свидетельством они права не имеют.
 */
function sourceContext(
  primary: Reading,
  chosen: Record<PassportFieldName, Reading>,
  skip: PassportFieldName[] = [],
) {
  const fields: Partial<Record<PassportFieldName, { origin: FieldOrigin } | undefined>> = {};
  for (const name of PASSPORT_FIELD_NAMES) {
    fields[name] = chosen[name]?.parse.fields[name] ?? undefined;
  }
  return passportSourceContext({ documentKind: primary.parse.documentKind, fields }, skip);
}

function parserTrust(reading: Reading, name: PassportFieldName): number {
  const parsed = reading.parse.fields[name];
  return parsed ? PARSER_TRUST[parsed.confidence] : 1;
}

/** Насколько хорошо это прочтение справилось с полем: проверки с поправкой на сомнение разбора. */
function fieldScore(reading: Reading, name: PassportFieldName): number {
  const report = reading.quality.fields[name];
  if (!report.value) return 0;
  return report.confidence * parserTrust(reading, name);
}

/**
 * Сводит несколько прочтений одного документа в один черновик. Прочтения — это
 * основной текст и его альтернативы: запасной порядок кусков текстового слоя и
 * латинский проход распознавания. По каждому полю берётся то прочтение, которое
 * прошло проверки лучше; при равенстве побеждает основное.
 */
function mergeReadings(readings: Reading[]) {
  const draft: Partial<Record<PassportFieldName, string>> = {};
  const chosen = {} as Record<PassportFieldName, Reading>;
  for (const name of PASSPORT_FIELD_NAMES) {
    let best = readings[0];
    let bestScore = fieldScore(readings[0], name);
    for (const reading of readings.slice(1)) {
      const score = fieldScore(reading, name);
      if (score > bestScore) {
        best = reading;
        bestScore = score;
      }
    }
    chosen[name] = best;
    // В черновик кладётся значение разбора, а не уже проверенное: проверки
    // прогоняются один раз на сведённом наборе, чтобы перекрёстные сверки
    // (год против VIN, объём против мощности) видели итоговую картину.
    const value = best.parse.values[name];
    if (value) draft[name] = value;
  }
  return { draft, chosen };
}

function mergeExtras(readings: Reading[]): TechPassportExtras {
  const keys = ["engineDisplacementLiters", "seats", "curbWeightKg", "maxWeightKg"] as const;
  const extras: TechPassportExtras = {
    engineDisplacementLiters: "", seats: "", curbWeightKg: "", maxWeightKg: "",
  };
  for (const key of keys) {
    // Порядок прочтений сохраняется: основной текст первый, альтернативы после.
    extras[key] = readings.map((reading) => reading.parse.extras[key]).find((value) => value) ?? "";
  }
  return extras;
}

/** Есть ли смысл тревожить ИИ: если правила уверенно прочитали всё важное — нет. */
function needsAiHelp(fields: Record<PassportFieldName, TechPassportFieldDetail>): boolean {
  return IMPORTANT_FIELDS.some((name) => fields[name].confidence < PASSPORT_REVIEW_THRESHOLD);
}

/**
 * Собирает отчёт по полям: проверки правдоподобия как основа, разбор как
 * поправка к ней и как объяснение, откуда значение взялось. Поля, за которые
 * ответил ИИ, разбор не трогает — у него по ним нет ни находки, ни сомнения.
 */
function buildFields(
  quality: PassportQuality,
  chosen: Record<PassportFieldName, Reading>,
  aiFilled: PassportFieldName[],
): Record<PassportFieldName, TechPassportFieldDetail> {
  const fields = {} as Record<PassportFieldName, TechPassportFieldDetail>;
  for (const name of PASSPORT_FIELD_NAMES) {
    const checked = quality.fields[name];
    const parsed = aiFilled.includes(name) ? null : chosen[name]?.parse.fields[name];
    if (!parsed) {
      fields[name] = { ...checked };
      continue;
    }
    fields[name] = {
      ...checked,
      confidence: Math.round(checked.confidence * PARSER_TRUST[parsed.confidence]),
      // Пояснение проверки важнее: оно говорит, что именно не сошлось. Пометка
      // разбора идёт в дело, когда проверкам сказать нечего.
      note: checked.note || parsed.note || "",
      method: parsed.origin,
      ...(parsed.raw ? { raw: parsed.raw } : {}),
    };
  }
  return fields;
}

/** Итоговое доверие: одна оценка от проверок, понижённая сомнением разбора. */
function overallConfidence(
  quality: PassportQuality,
  chosen: Record<PassportFieldName, Reading>,
  primary: Reading,
  aiFilled: PassportFieldName[],
): number {
  let trust = 1;
  for (const name of IMPORTANT_FIELDS) {
    if (!quality.fields[name].value || aiFilled.includes(name)) continue;
    const reading = chosen[name];
    if (reading) trust = Math.min(trust, parserTrust(reading, name));
  }
  const confidence = Math.round(quality.confidence * trust);
  // Оборот карточки и чужой документ разбор узнаёт сам и оценивает низко.
  // Показывать по ним высокую уверенность нельзя ни при каких проверках:
  // значений в таком снимке нет, а те, что нашлись, — из расшифровки полей.
  return primary.parse.documentKind === "legend" || primary.parse.documentKind === "foreign"
    ? Math.min(confidence, primary.parse.score)
    : confidence;
}

/**
 * Сколько всего времени маршрут может потратить на документ.
 *
 * Предел функции — 60 секунд, браузер менеджера ждёт ответа 55. Сервер обязан
 * уложиться раньше обоих: когда его срок совпадал с браузерным, тяжёлое фото
 * доходило до конца разбора ровно в тот момент, когда экран уже бросил ждать,
 * и вся работа выбрасывалась — менеджер ждал распознавание второй раз, теперь
 * на своём телефоне. Дочитывание ИИ идёт последним и получает тот остаток,
 * который к нему дожил.
 */
const TOTAL_BUDGET_MS = 42_000;

/** Меньше этого остатка ИИ не спрашиваем: он всё равно не успеет ответить. */
const AI_MIN_BUDGET_MS = 13_000;

/** Ровно то же правило, что и в проверке полей: пересчитываем после поправок разбора. */
function fieldsNeedingReview(fields: Record<PassportFieldName, TechPassportFieldDetail>): PassportFieldName[] {
  return PASSPORT_FIELD_NAMES.filter((name) => {
    const field = fields[name];
    if (field.note && !field.value) return true;
    return Boolean(field.value) && field.confidence < PASSPORT_REVIEW_THRESHOLD;
  });
}

export async function readTechPassport(
  data: Uint8Array,
  contentType: string,
  options: { allowAi?: boolean } = {},
): Promise<TechPassportReadResult> {
  const startedAt = Date.now();
  const hash = createHash("sha256").update(data).digest("hex");
  // Распознаванию оставляем время на дочитывание ИИ: без этого запаса фото
  // занимало весь срок, и правила оставались единственным читателем.
  const extraction = await extractText(data, contentType, startedAt + TOTAL_BUDGET_MS - AI_MIN_BUDGET_MS);

  // Альтернативные прочтения разбираются наравне с основным: латинский проход
  // читает VIN и госномер чище, а порядок кусков из потока содержимого
  // выручает там, где геометрия собрала строки неудачно. Больше трёх запасных
  // не берём — дальше это только время функции.
  const readings = [
    readDocument(extraction.text, extraction.origin),
    ...extraction.alternates.filter((text) => text.trim()).slice(0, 3)
      .map((text) => readDocument(text, extraction.origin)),
  ];
  const primary = readings[0];
  const { draft, chosen } = mergeReadings(readings);
  // Третий аргумент — то, что разбор знает о документе сверх значений: вид
  // бланка и способ находки каждого поля. Без него проверки судили по одной
  // форме значения и стирали короткий номер кузова японской машины, приняв его
  // за серию свидетельства.
  let quality = assessPassportFields(draft, originsOf(extraction.origin), sourceContext(primary, chosen));
  let fields = buildFields(quality, chosen, []);

  const aiAvailable = options.allowAi !== false && techPassportAiConfigured();
  let aiUsed = false;
  const aiFilled: PassportFieldName[] = [];

  // Спрашиваем только если на ответ есть время: запрос наружу держит свои
  // одиннадцать секунд, и начинать его на исходе срока функции — значит
  // потерять разбор целиком вместо того, чтобы отдать черновик правил.
  const budgetLeftMs = TOTAL_BUDGET_MS - (Date.now() - startedAt);
  if (aiAvailable && budgetLeftMs > AI_MIN_BUDGET_MS && needsAiHelp(fields)) {
    // Падение источника не роняет приёмку: черновик правил уже есть, и при
    // любом исходе разбор продолжается на нём.
    const answer = await readPassportByAi(extraction.text).catch(() => null);
    if (answer) {
      aiUsed = true;
      const aiQuality = assessPassportFields(answer);
      const merged: Partial<Record<PassportFieldName, string>> = {};
      const origins: Partial<Record<PassportFieldName, PassportFieldOrigin>> = {};
      for (const name of PASSPORT_FIELD_NAMES) {
        const fromRules = fields[name];
        const fromAi = aiQuality.fields[name];
        // Документ первичен. Уверенно прочитанное правилами поле ИИ не трогает
        // вовсе, а там, где правила промолчали, его ответ принимается только
        // если сам прошёл проверки лучше. Сравнение идёт с уже понижённой
        // уверенностью правил — иначе поле, найденное по форме в общем тексте,
        // выглядело бы надёжнее, чем оно есть.
        const takeAi = fromRules.confidence < PASSPORT_REVIEW_THRESHOLD
          && Boolean(fromAi.value)
          && fromAi.confidence > fromRules.confidence;
        merged[name] = takeAi ? fromAi.value : (draft[name] ?? "");
        origins[name] = takeAi ? "ai" : extraction.origin;
        if (takeAi) aiFilled.push(name);
      }
      quality = assessPassportFields(merged, origins, sourceContext(primary, chosen, aiFilled));
      fields = buildFields(quality, chosen, aiFilled);
    }
  }

  const parsed = passportValues(quality);
  const fieldsFound = Boolean(parsed.vin || parsed.plate || parsed.ownerName || parsed.make || parsed.model);
  // Предупреждения складываются из трёх голосов: чтения документа («распознать
  // успели не все страницы»), разбора («похоже, это оборот карточки») и
  // проверок («год расходится с VIN»). Менеджеру нужны все три, повторы — нет.
  const warnings = [...new Set([...extraction.warnings, ...primary.parse.warnings, ...quality.warnings])];

  return {
    hash,
    parsed,
    confidence: overallConfidence(quality, chosen, primary, aiFilled),
    fieldsFound,
    pageCount: extraction.pageCount,
    totalPageCount: extraction.totalPageCount,
    source: aiUsed && aiFilled.length > 0 ? `${extraction.source}_ai` : extraction.source,
    fields,
    needsReview: fieldsNeedingReview(fields),
    warnings,
    documentKind: primary.parse.documentKind,
    extras: mergeExtras(readings),
    textConfidence: extraction.textConfidence,
    ai: { available: aiAvailable, used: aiUsed, filled: aiFilled },
  };
}
