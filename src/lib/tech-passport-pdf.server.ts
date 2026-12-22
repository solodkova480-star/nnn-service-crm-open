/**
 * Чтение техпаспорта из PDF на сервере.
 *
 * Что здесь изменилось и почему. Раньше модуль умел ровно одно: взять
 * выделяемый текстовый слой и склеить куски через пробел. На потоке это давало
 * две беды сразу.
 *
 * Первая — свидетельство нового образца фотографируют, а не печатают в PDF.
 * У фотографии текстового слоя нет вовсе, сервер возвращал пустую строку и
 * отдавал всю работу tesseract в браузере менеджера: три языковые модели на
 * телефоне у стойки. Теперь, если текста нет или он бессмысленный, страница
 * рисуется в картинку через @napi-rs/canvas и распознаётся на сервере.
 *
 * Вторая — склейка через пробел выбрасывала координаты. Карточка свёрстана в
 * две колонки, и pdf.js выдаёт куски в порядке потока содержимого, а не так,
 * как они видны: значения отрывались от своих номеров полей, строки шли
 * вперемешку. Теперь строки собираются по координатам (Y — строка, X — порядок
 * внутри строки), а пробел между кусками ставится там, где он виден глазом.
 * Это чинит и обратную беду: слитые «5.LSGHD...6.2021» разъезжаются обратно.
 *
 * Наружу отдаётся не только текст, но и откуда он взялся и насколько ему можно
 * верить: разбору полей и ИИ это нужно, чтобы не выдавать мусор за факт.
 */
import type { SKRSContext2D } from "@napi-rs/canvas";

import {
  LATIN_OCR_LANGS,
  isServerOcrEnabled,
  recognizeTechPassportImage,
  serverOcrLangs,
} from "./tech-passport-ocr.server.ts";

/** Текстовый слой читаем с запасом: у выписки eGov данные бывают на третьей странице. */
const MAX_TEXT_PAGES = 4;
/** Распознаём не больше двух страниц: это лицевая и оборотная сторона карточки. */
const MAX_OCR_PAGES = 2;
/** Во сколько пикселей по длинной стороне рисуем страницу под распознавание. */
const OCR_TARGET_LONGEST_PX = 2400;
/** Потолок по площади растра: держит и память функции, и время распознавания. */
const OCR_MAX_PIXELS = 4_000_000;
/**
 * Сколько времени отводится распознаванию всех страниц документа.
 *
 * Считается от предела функции. На Vercel Pro он 60 секунд, у маршрутов
 * техпаспорта стоит столько же, и распорядиться ими надо так: ожидание
 * готовности распознавания (до 15 с, свой срок ниже), собственно
 * распознавание (эти 20 с), отрисовка страниц в растр (пара секунд на
 * страницу) и дочитывание ИИ (до 12 с). В сумме остаётся запас на разбор PDF
 * и ответ. Прежние девять секунд были меньше одного холодного старта, и
 * первое фото у стойки обрывалось всегда.
 */
const DEFAULT_OCR_BUDGET_MS = 20_000;
/**
 * Отдельный, более щедрый срок на готовность распознавания. Первый вызов за
 * жизнь экземпляра тянет языковые модели — несколько мегабайт по сети, — и
 * засчитывать это в бюджет документа нельзя: тогда бюджет тратится не на
 * страницы, а на скачивание, и до самих страниц дело не доходит.
 */
const DEFAULT_OCR_WARMUP_MS = 15_000;
/** Ниже этого остатка второй, латинский проход уже не начинаем. */
export const LATIN_PASS_MIN_MS = 3_000;

function positiveEnvMs(name: string, fallback: number): number {
  const configured = Number(process.env[name]);
  return Number.isFinite(configured) && configured > 0 ? configured : fallback;
}

/** Бюджет на распознавание страниц. Ожидание готовности в него не входит. */
export function techPassportOcrBudgetMs(): number {
  return positiveEnvMs("TECH_PASSPORT_OCR_BUDGET_MS", DEFAULT_OCR_BUDGET_MS);
}

/** Срок на готовность распознавания: загрузку языковых моделей и запуск воркера. */
export function techPassportOcrWarmupMs(): number {
  return positiveEnvMs("TECH_PASSPORT_OCR_WARMUP_MS", DEFAULT_OCR_WARMUP_MS);
}

/**
 * Пустой белый растр 32×32 для прогрева. Работы в нём нет вовсе — вся цена
 * такого вызова это запуск воркера и загрузка языковых моделей, то есть ровно
 * то, что и надо увести из бюджета документа. Пустая страница возвращает отказ
 * «ни одной строки», и это здесь норма.
 */
const WARMUP_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAAAAABWESUoAAAAFklEQVR4nGP4TwAwjCoYVTCqYKQqAAA/aPwuq5iY/wAAAABJRU5ErkJggg==";

/** Языки, по которым прогрев уже проходил: повторно ждать нечего. */
const warmedLangs = new Set<string>();

/**
 * Дожидается готовности распознавания до того, как включится счётчик бюджета.
 * Ничего не бросает: не успели прогреться — документ всё равно пробуют
 * прочитать, просто с меньшими шансами.
 */
export async function warmUpTechPassportOcr(
  langs: string = serverOcrLangs(),
  warmupMs: number = techPassportOcrWarmupMs(),
): Promise<void> {
  if (!isServerOcrEnabled() || warmedLangs.has(langs)) return;
  try {
    const image = new Uint8Array(Buffer.from(WARMUP_PNG_BASE64, "base64"));
    const outcome = await recognizeTechPassportImage(image, {
      langs,
      deadline: Date.now() + Math.max(0, warmupMs),
    });
    // Прогрев засчитывается, если распознавание вообще дошло до работы. Срыв по
    // времени означает, что модели ещё грузятся, и следующий запрос обязан
    // подождать их снова, а не идти в документ на непрогретом воркере.
    if (outcome.ok || outcome.reason !== "timeout") warmedLangs.add(langs);
  } catch {
    // Прогрев — услуга, а не условие работы: документ читается и без него.
  }
}

export type TechPassportTextSource = "pdf_text" | "ocr" | "pdf_text+ocr" | "none";

export type TechPassportTextQuality = {
  /** Насколько текст похож на разбираемый документ, 0…100. */
  score: number;
  letters: number;
  digits: number;
  /** Сколько разных номеров полей 1…15 нашлось. */
  fieldMarkers: number;
  /** Сколько подписей полей словами нашлось (старая бумага и выписка eGov). */
  keywordHits: number;
  hasVinLike: boolean;
  hasPlateLike: boolean;
  /** Доля символов, которых в документе быть не может: битая кодировка шрифта. */
  junkRatio: number;
  /** Есть ли смысл отдавать этот текст разбору, или нужен запасной путь. */
  meaningful: boolean;
};

export type TechPassportPageText = {
  pageNumber: number;
  source: "pdf_text" | "ocr";
  text: string;
  quality: TechPassportTextQuality;
  /** Уверенность распознавания, если страницу читал OCR. */
  ocrConfidence?: number;
  /**
   * Другие прочтения той же страницы: порядок кусков как его выдал pdf.js и
   * отдельный латинский проход OCR. Разбору и ИИ они нужны как второе мнение
   * по VIN и госномеру, в основной текст не подмешиваются.
   */
  alternates: string[];
};

export type TechPassportExtraction = {
  /** Основной текст документа: страницы по порядку, через перевод строки. */
  text: string;
  /** Сколько страниц прочитано. Историческое поле, на него смотрит интерфейс. */
  pageCount: number;
  /** Сколько страниц в документе всего. */
  totalPageCount: number;
  source: TechPassportTextSource;
  quality: TechPassportTextQuality;
  /** Доверие к тексту, 0…100: качество разметки плюс уверенность распознавания. */
  confidence: number;
  ocrUsed: boolean;
  pages: TechPassportPageText[];
  alternates: string[];
  /** Человеческие пояснения для менеджера: что не получилось и что делать. */
  warnings: string[];
};

export type ExtractOptions = {
  /** Разрешено ли включать распознавание. Выключено — вернём то, что есть. */
  allowOcr?: boolean;
  /** Сколько миллисекунд можно потратить на распознавание всего документа. */
  ocrBudgetMs?: number;
  /** Сколько страниц текстового слоя читать (техпаспорт — 4, накладная длиннее). */
  maxTextPages?: number;
};

// --- оценка текста -------------------------------------------------------

/**
 * Подписи полей словами. Старый бумажный техпаспорт и выписка eGov номеров
 * полей не имеют вовсе, и без этого списка такой документ выглядел бы как
 * нечитаемый мусор, хотя текст в нём прекрасный.
 */
const FIELD_KEYWORDS = [
  "VIN", "FRAME", "CHASSIS", "КУЗОВ", "ШАССИ", "РАМЫ",
  "МАРКА", "МАРКАСЫ", "МОДЕЛ", "MAKE", "MODEL",
  "ГОД ВЫПУСКА", "ШЫҒАРЫЛҒАН", "ЦВЕТ", "ТҮСІ", "COLOUR", "COLOR",
  "ОБЪЕМ", "ОБЪЁМ", "КӨЛЕМІ", "МОЩНОСТ", "ҚУАТЫ",
  "СОБСТВЕННИК", "ВЛАДЕЛЕЦ", "OWNER", "МЕНШІК",
  "СВИДЕТЕЛЬСТВ", "КУӘЛІК", "ТІРКЕУ", "РЕГИСТРАЦИ", "REGISTRATION",
  "SEATS", "МЕСТ", "ОРЫНДАР", "МАССА", "ГОСУДАРСТВЕННЫЙ",
];

/**
 * Номер поля на карточке пишется как «N.», но точка регулярно теряется или
 * читается как запятая, двоеточие, скобка. Слева от номера не должно быть ни
 * цифры, ни точки — иначе датой 28.10.2024 насчитывается «поле 10».
 */
const FIELD_MARKER = /(?<![\d.,:])(1[0-5]|[1-9])\s*[.,:)·]/gu;
const LETTER = /\p{L}/u;
const DIGIT = /\d/;
/** Всё, чего в документе быть не может: следы битой кодировки шрифта. */
const JUNK = /[^\p{L}\p{N}\s.,:;\/\\()[\]{}«»"'’№+*#&%=<>?!|_-]/u;
/** Номер кузова японской или корейской машины: это не битый VIN, а своя форма. */
const FRAME_LIKE = /(?<![A-Z0-9])[A-Z]{2,6}\d{0,3}-\d{6,8}(?![A-Z0-9])/;
const PLATE_LIKE = /(?<![A-Z0-9])(?:\d{3}\s?[A-Z]{2,3}\s?\d{2}|[A-Z]\s?\d{3}\s?[A-Z]{2}\s?\d{2})(?![A-Z0-9])/;

function countMatches(text: string, pattern: RegExp) {
  let count = 0;
  for (const character of text) {
    if (pattern.test(character)) count += 1;
  }
  return count;
}

/**
 * Похож ли хоть один кусок текста на VIN. Считается по отдельным словам, а не
 * по всему сжатому документу: сжатие превращает страницу в одну длинную строку,
 * в которой семнадцать подряд идущих знаков находятся всегда. Соседние слова
 * пробуем склеить — распознавание регулярно рвёт VIN надвое.
 */
function hasVinShaped(upper: string) {
  const tokens = upper.match(/[A-Z0-9]{2,}/g) ?? [];
  const looksLikeVin = (value: string) => value.length === 17
    && /^[A-Z0-9]{17}$/.test(value)
    && /[A-Z]/.test(value)
    && /\d/.test(value);
  for (let index = 0; index < tokens.length; index += 1) {
    if (looksLikeVin(tokens[index])) return true;
    if (looksLikeVin(tokens[index] + (tokens[index + 1] ?? ""))) return true;
  }
  return false;
}

/**
 * Оценивает, похож ли текст на техпаспорт. Нужна ровно для одного решения:
 * хватит ли текстового слоя или надо поднимать распознавание. Поэтому здесь
 * нет разбора полей — только признаки, которые дешёвы и не врут.
 */
export function scoreTechPassportText(text: string): TechPassportTextQuality {
  const trimmed = (text ?? "").trim();
  const upper = trimmed.toUpperCase();
  const letters = countMatches(trimmed, LETTER);
  const digits = countMatches(trimmed, DIGIT);
  const junk = countMatches(trimmed, JUNK);
  const junkRatio = trimmed.length ? junk / trimmed.length : 1;

  const markers = new Set<string>();
  FIELD_MARKER.lastIndex = 0;
  for (const match of upper.matchAll(FIELD_MARKER)) markers.add(match[1]);
  const keywordHits = FIELD_KEYWORDS.filter((word) => upper.includes(word)).length;

  const hasVinLike = hasVinShaped(upper) || FRAME_LIKE.test(upper);
  const hasPlateLike = PLATE_LIKE.test(upper);

  const fieldMarkers = markers.size;
  let score = 0;
  score += Math.min(35, fieldMarkers * 5 + keywordHits * 4);
  score += Math.min(20, digits * 1.5);
  score += Math.min(15, letters * 0.3);
  if (hasVinLike) score += 20;
  if (hasPlateLike) score += 10;
  score -= junkRatio * 80;

  const meaningful = junkRatio < 0.2
    && digits >= 4
    && letters >= 12
    && (fieldMarkers >= 3 || keywordHits >= 2 || (hasVinLike && (hasPlateLike || fieldMarkers >= 1)));

  return {
    score: Math.max(0, Math.min(100, Math.round(score))),
    letters,
    digits,
    fieldMarkers,
    keywordHits,
    hasVinLike,
    hasPlateLike,
    junkRatio: Math.round(junkRatio * 1000) / 1000,
    meaningful,
  };
}

/**
 * Смешанный алфавит внутри значения, которое обязано быть латинским, —
 * верный признак того, что модель с kaz+rus+eng свалилась в кириллицу. Такую
 * страницу стоит перечитать отдельным латинским проходом.
 */
const CYRILLIC = /[Ѐ-ӿ]/;

export function needsLatinRecheck(text: string) {
  const upper = text.toUpperCase();
  if (!scoreTechPassportText(text).hasVinLike) return true;
  for (const token of upper.match(/[\p{L}\d-]{5,}/gu) ?? []) {
    // Кириллица внутри слова с цифрами. В документе таких слов не бывает:
    // цифры с буквами стоят рядом только в госномере, VIN и номере кузова, а
    // они латинские. Проверять наличие латиницы в том же слове бесполезно —
    // модель переводит в кириллицу весь госномер целиком, как «695АМЕ08».
    if (/\d/.test(token) && CYRILLIC.test(token)) return true;
  }
  return false;
}

// --- сборка текста по координатам ----------------------------------------

type Fragment = { text: string; x: number; y: number; width: number; height: number };

/**
 * Собирает строки из кусков текстового слоя. Куски упорядочены по потоку
 * содержимого PDF, а не по виду страницы: в двухколоночной карточке это
 * перемешивает поля. Y даёт строку, X — порядок внутри строки.
 */
function fragmentsToText(fragments: Fragment[]) {
  if (!fragments.length) return "";
  const sorted = [...fragments].sort((a, b) => (a.y - b.y) || (a.x - b.x));
  const rows: Fragment[][] = [];
  let current: Fragment[] = [];
  let anchorY = 0;
  let rowHeight = 0;

  for (const fragment of sorted) {
    // Допуск считаем от высоты шрифта: у мелкого текста строки стоят плотно, и
    // жёсткий порог в пикселях склеил бы соседние строки в одну кашу.
    const tolerance = Math.max(2, Math.max(rowHeight, fragment.height) * 0.5);
    if (!current.length) {
      current.push(fragment);
      anchorY = fragment.y;
      rowHeight = fragment.height;
      continue;
    }
    if (Math.abs(fragment.y - anchorY) <= tolerance) {
      current.push(fragment);
      rowHeight = Math.max(rowHeight, fragment.height);
      continue;
    }
    rows.push(current);
    current = [fragment];
    anchorY = fragment.y;
    rowHeight = fragment.height;
  }
  if (current.length) rows.push(current);

  const lines: string[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    let line = "";
    let previousEnd = 0;
    for (const fragment of row) {
      if (line) {
        const gap = fragment.x - previousEnd;
        // Пробел ставим там, где он виден: так номер поля отлипает от значения
        // даже когда в потоке содержимого разделителя не было вовсе.
        // Порог берётся заметно ниже ширины пробела: pdf.js часто режет строку
        // ровно по пробелам и сам пробел не отдаёт, а слипшиеся слова разбору
        // дороже, чем лишний пробел внутри слова.
        const needsSpace = gap > Math.max(0.5, fragment.height * 0.15)
          && !/\s$/.test(line)
          && !/^\s/.test(fragment.text);
        if (needsSpace) line += " ";
      }
      line += fragment.text;
      previousEnd = fragment.x + fragment.width;
    }
    const cleaned = line.replace(/[ \t]+/g, " ").trim();
    if (cleaned) lines.push(cleaned);
  }
  return lines.join("\n");
}

// --- работа с pdf.js ------------------------------------------------------

async function loadPdfEngine() {
  // PDF.js ждёт эти конструкторы веб-платформы прямо при загрузке модуля. В
  // Node на Vercel их нет, а необязательный динамический require пакета не
  // виден трассировке функции. Прямой импорт и конструкторы даёт, и кладёт в
  // функцию нужный двоичный файл.
  const canvas = await import("@napi-rs/canvas");
  if (typeof globalThis.DOMMatrix === "undefined") {
    globalThis.DOMMatrix = canvas.DOMMatrix as unknown as typeof DOMMatrix;
  }
  if (typeof globalThis.ImageData === "undefined") {
    globalThis.ImageData = canvas.ImageData as unknown as typeof ImageData;
  }
  if (typeof globalThis.Path2D === "undefined") {
    globalThis.Path2D = canvas.Path2D as unknown as typeof Path2D;
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // Turbopack собирает pdf.mjs в серверный кусок. Обычный поддельный воркер
  // PDF.js после этого пытается импортировать соседний pdf.worker.mjs, которого
  // там нет. Обработчик подкладывается явно и работает в том же процессе.
  const worker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  (globalThis as typeof globalThis & { pdfjsWorker?: typeof worker }).pdfjsWorker = worker;
  return { pdfjs, canvas };
}

type PdfEngine = Awaited<ReturnType<typeof loadPdfEngine>>;
type PdfPage = Awaited<ReturnType<Awaited<ReturnType<PdfEngine["pdfjs"]["getDocument"]>["promise"]>["getPage"]>>;

function readPageFragments(
  content: Awaited<ReturnType<PdfPage["getTextContent"]>>,
  viewport: ReturnType<PdfPage["getViewport"]>,
  util: PdfEngine["pdfjs"]["Util"],
) {
  const fragments: Fragment[] = [];
  const flow: string[] = [];
  for (const item of content.items) {
    if (!("str" in item)) continue;
    if (!item.str) continue;
    flow.push(item.str);
    if (!item.str.trim()) continue;
    const transform = util.transform(viewport.transform, item.transform);
    // Высота берётся из матрицы, а не из item.height: у повёрнутого текста
    // высота в свойстве нулевая, и строки после этого не группируются.
    const height = Math.hypot(transform[2], transform[3]) || item.height || 10;
    const width = (item.width || item.str.length * height * 0.5) * viewport.scale;
    fragments.push({ text: item.str, x: transform[4], y: transform[5], width, height });
  }
  return { fragments, flowText: flow.join(" ").replace(/[ \t]+/g, " ").trim() };
}

/**
 * Рисует страницу в растр под распознавание. Карточку почти всегда
 * фотографируют, поэтому берём запас по разрешению, уводим в оттенки серого и
 * бинаризуем по местному среднему: блик на ламинате глобальный порог съедает
 * вместе с цифрами под ним.
 */
async function renderPageForOcr(page: PdfPage, canvas: PdfEngine["canvas"]) {
  const base = page.getViewport({ scale: 1 });
  const longest = Math.max(base.width, base.height) || 1;
  let scale = Math.max(1, Math.min(4, OCR_TARGET_LONGEST_PX / longest));
  const pixels = base.width * scale * base.height * scale;
  if (pixels > OCR_MAX_PIXELS) scale *= Math.sqrt(OCR_MAX_PIXELS / pixels);

  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  const surface = canvas.createCanvas(width, height);
  const context = surface.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);

  const task = page.render({
    canvas: surface as unknown as HTMLCanvasElement,
    viewport,
    background: "#ffffff",
  });
  await task.promise;

  const mode = (process.env.TECH_PASSPORT_OCR_PREPROCESS ?? "binarize").trim().toLowerCase();
  if (mode !== "none") preprocess(context, width, height, mode === "grayscale" ? "grayscale" : "binarize");
  return new Uint8Array(await surface.encode("png"));
}

function preprocess(context: SKRSContext2D, width: number, height: number, mode: "grayscale" | "binarize") {
  const image = context.getImageData(0, 0, width, height);
  const data = image.data;
  const size = width * height;
  const gray = new Uint8Array(size);
  for (let pixel = 0, offset = 0; pixel < size; pixel += 1, offset += 4) {
    gray[pixel] = (data[offset] * 299 + data[offset + 1] * 587 + data[offset + 2] * 114) / 1000;
  }
  if (mode === "binarize") binarize(gray, width, height);
  for (let pixel = 0, offset = 0; pixel < size; pixel += 1, offset += 4) {
    const value = gray[pixel];
    data[offset] = value;
    data[offset + 1] = value;
    data[offset + 2] = value;
    data[offset + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

/** Порог по среднему в окне вокруг пикселя: интегральная сумма считает это за один проход. */
function binarize(gray: Uint8Array, width: number, height: number) {
  const stride = width + 1;
  const integral = new Int32Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      rowSum += gray[y * width + x];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + rowSum;
    }
  }
  const radius = Math.max(8, Math.round(width / 40));
  // Запас к среднему: без него ровный фон рассыпается в шум, а шум для
  // распознавания хуже, чем чуть более бледная буква.
  const bias = 12;
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - radius);
      const right = Math.min(width - 1, x + radius);
      const count = (bottom - top + 1) * (right - left + 1);
      const sum = integral[(bottom + 1) * stride + right + 1]
        - integral[top * stride + right + 1]
        - integral[(bottom + 1) * stride + left]
        + integral[top * stride + left];
      gray[y * width + x] = gray[y * width + x] < sum / count - bias ? 0 : 255;
    }
  }
}

/**
 * Отрисовка одной страницы с гарантированной уборкой. Возвращает пустое
 * значение вместо исключения: одна неудачная страница не повод бросать
 * документ, у которого есть вторая.
 */
async function renderPage(
  pdf: Awaited<ReturnType<PdfEngine["pdfjs"]["getDocument"]>["promise"]>,
  pageNumber: number,
  canvas: PdfEngine["canvas"],
) {
  const page = await pdf.getPage(pageNumber).catch(() => null);
  if (!page) return null;
  try {
    return await renderPageForOcr(page, canvas);
  } catch {
    return null;
  } finally {
    page.cleanup();
  }
}

// --- основной вход --------------------------------------------------------

export async function extractTechPassportPdfText(
  data: Uint8Array,
  options: ExtractOptions = {},
): Promise<TechPassportExtraction> {
  const { pdfjs, canvas } = await loadPdfEngine();
  const task = pdfjs.getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    // Всю работу держим на сервере: путь через воркер и canvas мобильного
    // Safari ронял разбор годных электронных свидетельств ещё до того, как их
    // текст успевал прочитаться.
    disableRange: true,
    disableStream: true,
  });

  let pdf: Awaited<typeof task.promise> | undefined;
  try {
    pdf = await task.promise;
    const totalPageCount = pdf.numPages;
    const pageCount = Math.min(totalPageCount, options.maxTextPages ?? MAX_TEXT_PAGES);
    const pages: TechPassportPageText[] = [];
    const warnings: string[] = [];

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const viewport = page.getViewport({ scale: 1 });
        const { fragments, flowText } = readPageFragments(content, viewport, pdfjs.Util);
        const laidOut = fragmentsToText(fragments);
        // Порядок потока держим запасным вариантом: если геометрия по какой-то
        // вёрстке соберёт строки неудачно, у разбора остаётся второе прочтение.
        const text = laidOut || flowText;
        const alternates = flowText && flowText !== text ? [flowText] : [];
        pages.push({ pageNumber, source: "pdf_text", text, quality: scoreTechPassportText(text), alternates });
      } finally {
        page.cleanup();
      }
    }

    const allowOcr = options.allowOcr ?? true;
    const documentQuality = scoreTechPassportText(pages.map((entry) => entry.text).join("\n"));
    let ocrUsed = false;

    // Запасной путь включается ровно тогда, когда текстовому слою верить
    // нельзя: его нет, он короткий, в нём нет цифр или нет ни одного признака
    // документа. Хороший PDF от eGov этой ветки не касается вовсе.
    if (!documentQuality.meaningful && allowOcr && pdf) {
      if (!isServerOcrEnabled()) {
        warnings.push("Распознавание сканов на сервере выключено, читается только текстовый слой.");
      } else {
        const budgetMs = options.ocrBudgetMs ?? techPassportOcrBudgetMs();
        // Готовность распознавания ждём до того, как включить счётчик бюджета:
        // холодный старт тянет языковые модели, и раньше это съедало весь срок
        // целиком — первое фото не успевало прочитаться никогда.
        const langs = serverOcrLangs();
        await warmUpTechPassportOcr(langs);
        const deadline = Date.now() + Math.max(0, budgetMs);
        const needy = pages.filter((entry) => !entry.quality.meaningful);
        const targets = needy.slice(0, MAX_OCR_PAGES);
        // Текстового слоя может не быть вовсе — тогда и страниц в списке нет,
        // а распознавать всё равно нужно первые две.
        const numbers = targets.length
          ? targets.map((entry) => entry.pageNumber)
          : Array.from({ length: Math.min(totalPageCount, MAX_OCR_PAGES) }, (_, index) => index + 1);
        // Страниц без текстового слоя больше, чем успеваем распознать. У
        // выписки eGov данные бывают на третьей странице, и промолчать об этом
        // нельзя: менеджер решил бы, что документ прочитан целиком.
        const skipped = targets.length ? needy.length - targets.length : Math.max(0, totalPageCount - numbers.length);
        if (skipped > 0) {
          warnings.push(`Распознаны первые ${numbers.length} страницы из ${numbers.length + skipped} без текстового слоя. Если данные на дальней странице — пришлите её отдельным файлом.`);
        }

        for (const pageNumber of numbers) {
          if (Date.now() >= deadline) {
            warnings.push("Распознать успели не все страницы: попробуйте отправить документ ещё раз.");
            break;
          }
          const image = await renderPage(pdf, pageNumber, canvas);
          if (!image) {
            warnings.push(`Страница ${pageNumber} не отрисовалась для распознавания.`);
            continue;
          }

          const primary = await recognizeTechPassportImage(image, { langs, deadline });
          if (!primary.ok) {
            if (!warnings.includes(primary.message)) warnings.push(primary.message);
            if (primary.reason === "timeout") break;
            continue;
          }

          ocrUsed = true;
          const alternates: string[] = [];
          // Со смесью языков модель тянет к кириллице и портит ровно те поля,
          // которые обязаны быть латинскими. Отдельный английский проход даёт
          // разбору второе прочтение VIN и госномера — но только если время
          // на него осталось.
          if (needsLatinRecheck(primary.text) && deadline - Date.now() > LATIN_PASS_MIN_MS) {
            const latin = await recognizeTechPassportImage(image, { langs: LATIN_OCR_LANGS, deadline });
            if (latin.ok && latin.text !== primary.text) alternates.push(latin.text);
          }

          const existing = pages.find((entry) => entry.pageNumber === pageNumber);
          const layerText = existing?.text ?? "";
          const recognizedQuality = scoreTechPassportText(primary.text);
          // Текстовый слой был плохим — иначе распознавания бы не случилось, —
          // но «плохой» не значит «хуже распознанного». Если в слое всё же
          // больше признаков документа, главным остаётся он, а распознанное
          // уходит во второе мнение. Ни одно прочтение не выбрасывается.
          const keepLayer = Boolean(layerText) && (existing?.quality.score ?? 0) > recognizedQuality.score;
          const recognized: TechPassportPageText = {
            pageNumber,
            source: keepLayer ? "pdf_text" : "ocr",
            text: keepLayer ? layerText : primary.text,
            quality: keepLayer && existing ? existing.quality : recognizedQuality,
            ocrConfidence: Math.round(primary.confidence),
            alternates: keepLayer
              ? [primary.text, ...alternates]
              : (layerText ? [...alternates, layerText] : alternates),
          };
          if (existing) pages[pages.indexOf(existing)] = recognized;
          else pages.push(recognized);
        }
        if (!ocrUsed && !warnings.length) {
          warnings.push("Ни одной строки распознать не удалось: пришлите фото без бликов или PDF из eGov.");
        }
      }
    }

    pages.sort((a, b) => a.pageNumber - b.pageNumber);
    const text = pages.map((entry) => entry.text).filter(Boolean).join("\n");
    const quality = scoreTechPassportText(text);
    const ocrConfidences = pages.map((entry) => entry.ocrConfidence).filter((value): value is number => typeof value === "number");
    const ocrConfidence = ocrConfidences.length
      ? ocrConfidences.reduce((sum, value) => sum + value, 0) / ocrConfidences.length
      : 0;
    // Доверие к тексту — это не «нашли VIN, значит всё верно». Разметка
    // документа и уверенность распознавания складываются, и обе умеют быть
    // низкими одновременно.
    const confidence = !text
      ? 0
      : ocrUsed
        ? Math.round(quality.score * 0.6 + ocrConfidence * 0.4)
        : quality.score;

    const hasLayer = pages.some((entry) => entry.source === "pdf_text" && entry.text);
    const source: TechPassportTextSource = ocrUsed
      ? (hasLayer ? "pdf_text+ocr" : "ocr")
      : (hasLayer ? "pdf_text" : "none");

    if (!text) {
      warnings.push("В документе не нашлось ни текста, ни распознаваемого изображения.");
    }

    return {
      text,
      pageCount: pages.length || pageCount,
      totalPageCount,
      source,
      quality,
      confidence,
      ocrUsed,
      pages,
      alternates: pages.flatMap((entry) => entry.alternates),
      warnings,
    };
  } finally {
    await pdf?.cleanup();
    await task.destroy();
  }
}
