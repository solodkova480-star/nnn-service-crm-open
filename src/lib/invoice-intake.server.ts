import "server-only";

import { createHash } from "node:crypto";
import { guessFluidType, guessProductCategory, type ProductCategory } from "./product-category.ts";

import type { CrmDatabase } from "@/lib/database";
import { askOpenRouter, parseJsonObject } from "./ai-vehicle.server.ts";
import { extractTechPassportPdfText, techPassportOcrBudgetMs, warmUpTechPassportOcr } from "./tech-passport-pdf.server.ts";
import { isServerOcrEnabled, recognizeTechPassportImage, serverOcrLangs } from "./tech-passport-ocr.server.ts";
import { containerKindByVolume } from "./oil-pricing.ts";
import { readFirstSheet, sheetToInvoiceText } from "./xlsx-read.ts";

/** Тип файла Excel-накладной (XLSX) — так его называет маршрут приёма. */
export const XLSX_INVOICE_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Накладная поставщика → черновик прихода на склад.
 *
 * Раньше приход заводили руками: позиция за позицией, литры и цена из
 * бумажки. Накладная на двадцать позиций — двадцать форм и час у стойки.
 * Здесь файл (PDF или фото) читается тем же движком, что техпаспорт, текст
 * уходит модели с просьбой вытащить позиции, а результат сверяется с
 * каталогом масел по названию и вязкости. Менеджер видит таблицу: что
 * распознано, к какому маслу привязано, объём тары, штук, закупка за литр —
 * правит, где надо, и принимает всё одной кнопкой.
 *
 * Модель — необязательна: без OPENROUTER_API_KEY работает разбор по правилам
 * (строки с литрами и штуками), он грубее, но лучше пустой формы. Документ
 * не сохраняется — только распознанные позиции в ответе.
 *
 * Про остатки: новая бочка — отдельная тара со своим кодом. Старая с 40 л
 * остаётся открытой, новая запечатанной; на складе они показываются одной
 * строкой масла «240 л», а когда старая кончится, механик дольёт из новой
 * автоматически (списание умеет добирать из следующей бочки).
 */

export type InvoiceLine = {
  /** Как написано в накладной. */
  rawName: string;
  /** Что модель/правила поняли: название и вязкость по отдельности. */
  name: string;
  viscosity: string;
  /** Объём одной единицы тары, мл. 0 — не понятно. */
  unitMl: number;
  /** Сколько единиц. */
  quantity: number;
  /** Цена закупки за единицу тары, тенге — уже со скидкой поставщика, если она в накладной есть. null — нет в накладной. */
  unitPriceKzt: number | null;
  /**
   * Цена за единицу до скидки и скидка за единицу — когда накладная печатает
   * колонку скидки («Цена | Скидка | Сумма»). Поставщик умножает цену на штуки,
   * вычитает скидку и в итоге пишет сумму со скидкой; закупка — это итог,
   * а не цена из колонки «Цена».
   */
  listUnitPriceKzt: number | null;
  discountPerUnitKzt: number | null;
  /** Итог по строке (колонка «Сумма» — уже со скидкой), тенге. Закупка за литр = итог ÷ (штук × литров). */
  lineTotalKzt: number | null;
  /** Цена закупки за литр, тенге (посчитана или взята из накладной). */
  costPerLiterKzt: number | null;
  kind: "drum" | "canister";
  /** Масло из каталога, к которому привязали; null — новое, заведём. */
  productId: number | null;
  productName: string | null;
  /** Насколько уверенно привязали: точное совпадение / похоже / не нашли. */
  match: "exact" | "fuzzy" | "none";
  /**
   * «Похоже на …»: подсказка менеджеру, а не выбор. Раньше «похоже» сразу
   * предзаполняло масло, и Divinol Syntholight уезжал в Divinol Multilight
   * одним общим словом бренда; без распознанной вязкости бралось первое масло
   * с таким именем любой вязкости.
   */
  suggestedProductId: number | null;
  suggestedProductName: string | null;
  /** Оставлено для старых экранов: не масло (антифриз, тормозная, ГУР). Теперь это категория, а не отказ. */
  nonOil: boolean;
  /** Жидкость: масло / антифриз / тормозная / ГУР / другое. Деталь (фильтр, свечи) — «part». */
  lineType: "fluid" | "part";
  category: ProductCategory;
  /** Для детали: артикул и категория фильтра, как их понял разбор. */
  sku: string;
  partCategory: "oil" | "air" | "cabin" | "fuel" | "transmission" | "spark" | "wiper" | "brake" | "other";
  /** Сомнения, которые менеджер должен глянуть. */
  warnings: string[];
};

/** Артикул детали в названии: «W 712/95», «C25114», «SM-106», «90915-YZZE1». */
const SKU_IN_NAME = /(?<![A-Za-z0-9])([A-Z]{1,4}[ -]?\d{3,}[A-Z0-9\/-]*|\d{4,}[- ]?[A-Z0-9]{2,}|[A-Z]\d{2,}[A-Z0-9-]*)(?![A-Za-z0-9])/;
const PART_WORDS = /фильтр|filter|свеч|spark|щ[её]тк|wiper|колодк|brake pad|лампа|ремень|belt|прокладк|gasket|пробк|drain plug/i;
/**
 * «STG 1058 АКПП» в накладной на фильтры — фильтр коробки: артикул, штуки,
 * ни литров, ни слова про масло. Слово «АКПП» без «фильтр» само по себе — не
 * деталь: «Масло АКПП Dexron 1 л» — жидкость, её держат литры и класс.
 */
const GEARBOX_PART = /(?<![a-zа-яё])(?:акпп|кпп|коробк[аи])(?![a-zа-яё])/i;
const FLUID_WORDS = /масл|жидкост|\batf\b|fluid|\boil\b|dexron|литр/i;
function gearboxPart(text: string): boolean {
  return GEARBOX_PART.test(text) && !FLUID_WORDS.test(text) && SKU_IN_NAME.test(text.toUpperCase());
}

/** Прокладка или уплотнение — первым-вторым словом («TG21001K Gasket (прокладка на фильтр)»): не фильтр, хоть «фильтр» и в строке. */
const GASKET_PART = /^(?:\S+\s+)?(?:прокладк|gasket|уплотнит)/i;

function guessPartCategory(name: string): InvoiceLine["partCategory"] {
  const text = name.toLowerCase();
  if (GASKET_PART.test(text.trim())) return "other";
  if (/салон|cabin|пыльц|pollen|угольн|кондиционер/.test(text)) return "cabin";
  if (/воздуш|air filter|\bair\b/.test(text)) return "air";
  if (/топлив|fuel/.test(text)) return "fuel";
  // «trasmission filter» — так печатает Example Parts (пример).
  if (/коробк|акпп|transmission|trasmission|transmision|atf filter|вариатор/.test(text)) return "transmission";
  if (/масл|oil filter|\boil\b/.test(text)) return "oil";
  if (/сепаратор|тонкой очистки|грубой очистки/.test(text)) return "fuel";
  if (/свеч|spark/.test(text)) return "spark";
  if (/щ[её]тк|wiper/.test(text)) return "wiper";
  if (/колодк|brake/.test(text)) return "brake";
  return "other";
}

/**
 * Аналог «(АС0340)» поставщик набрал русскими буквами: по нему не находится
 * ни артикул, ни поиск. Кириллица, похожая на латиницу, в кодах из букв и
 * цифр — латиницей; слова не трогаем.
 */
const LOOKALIKE_LATIN: Record<string, string> = { А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X" };
function latinLookalikes(text: string): string {
  return text.replace(/(?<![\p{L}\d])[A-ZАВЕКМНОРСТХ]{1,4}[ -]?\d{3,}[A-Z0-9\/-]*(?![\p{L}\d])/gu,
    (code) => code.replace(/[АВЕКМНОРСТХ]/g, (letter) => LOOKALIKE_LATIN[letter] ?? letter));
}

/**
 * Строка — один артикул («SPA 104»): поставщик не дописал, что это. Без
 * литров и вязкости это не масло — деталь; что за деталь, подскажут соседние
 * строки той же серии (applyDocumentPartContext).
 */
const BARE_SKU = /^[A-Z]{1,5}[ -]?\d{3,}[A-Z0-9\/-]*$/;
function bareSku(name: string): boolean {
  return BARE_SKU.test(latinLookalikes(name).replace(/\s+/g, " ").trim().toUpperCase());
}

export type InvoiceDraft = {
  supplier: string;
  documentNumber: string;
  documentDate: string;
  lines: InvoiceLine[];
  /** Откуда текст и как читался. */
  source: "pdf_text" | "pdf_ocr" | "image_ocr" | "xlsx";
  textConfidence: number;
  parsedBy: "ai" | "rules";
  warnings: string[];
  /** Сколько символов текста увидел разбор — для отладки «ничего не нашлось». */
  textChars: number;
  /**
   * «Итого» самой накладной (со скидкой) и сумма разобранных строк. Не все
   * поставщики печатают цену за штуку — экран сверяет сумму строк с итогом
   * документа, и расхождение видно сразу, а не после прихода на склад.
   */
  documentTotalKzt: number | null;
  linesTotalKzt: number | null;
  /** Доставка и прочие услуги из накладной — в «Итого» входят, на склад не идут. */
  servicesTotalKzt: number;
};

const MODEL = process.env.OPENROUTER_DOCUMENT_MODEL?.trim() || "openai/gpt-4o-mini";
const INVOICE_MAX_PAGES = 20;
const MAX_TEXT_CHARS = 60_000;
const REQUEST_TIMEOUT_MS = 40_000;

// ---------------------------------------------------------------------------
// Текст из файла
// ---------------------------------------------------------------------------

/**
 * Текстовый слой накладной годится, если в нём есть строки таблицы: деньги с
 * копейками, штуки и слова шапки. Проверка техпаспорта («1.», «VIN», «МАРКА»)
 * для накладной не подходит: электронная накладная 1С её не проходила, PDF
 * уходил в распознавание картинки — и чистый текст превращался в «СЕЧВО GULF»
 * с потерянными колонками скидки.
 */
export function invoiceTextLooksReadable(text: string): boolean {
  const value = (text ?? "").trim();
  if (value.length < 80) return false;
  const money = (value.match(/\d[\d\s]*[.,]\d{2}(?!\d)/g) ?? []).length;
  const pieces = (value.match(/\d+(?:[.,]\d+)?\s*(?:шт|pcs|ед|л(?![\p{L}\p{N}])|l(?![\p{L}\p{N}]))/giu) ?? []).length;
  const headings = (value.match(/накладн|заказ|товар|цена|сумма|количество|итого|скидк|invoice|qty|quantity|price|amount|total|discount/gi) ?? []).length;
  const letters = (value.match(/\p{L}/gu) ?? []).length;
  const junk = (value.match(/[^\p{L}\p{N}\s.,:;\/\()[\]{}«»"'’№+*#&%=<>?!|_-]/gu) ?? []).length;
  return junk / value.length < 0.05 && letters >= 40 && money >= 2 && (pieces >= 1 || headings >= 2);
}

export async function extractInvoiceText(data: Uint8Array, contentType: string, deadlineAt: number): Promise<{ text: string; source: InvoiceDraft["source"]; confidence: number; warnings: string[] }> {
  // Excel-выгрузка из 1С: таблица уже разложена по ячейкам — точнее любого
  // текстового слоя PDF. Лист превращается в тот же текст, что даёт PDF.
  if (contentType === XLSX_INVOICE_TYPE) {
    try {
      return { text: sheetToInvoiceText(readFirstSheet(data)), source: "xlsx", confidence: 100, warnings: [] };
    } catch (error) {
      return { text: "", source: "xlsx", confidence: 0, warnings: [`Файл Excel не прочитался (${error instanceof Error ? error.message : "повреждён"}) — пересохраните его в Excel как .xlsx или пришлите PDF.`] };
    }
  }
  if (contentType === "application/pdf") {
    // Сначала — только текстовый слой: у электронной накладной он точный, и
    // распознавать картинку поверх него незачем. Скан без слоя — в OCR.
    // Накладная длиннее техпаспорта: три накладные в одном PDF — пять-шесть
    // страниц, а лимит текстового слоя техпаспорта — четыре.
    const layer = await extractTechPassportPdfText(data, { allowOcr: false, maxTextPages: INVOICE_MAX_PAGES });
    if (invoiceTextLooksReadable(layer.text)) {
      const warnings = layer.warnings.filter((warning) => !/распознавание|текстовый слой/i.test(warning));
      if (layer.totalPageCount > layer.pageCount) warnings.push(`Прочитаны первые ${layer.pageCount} страниц из ${layer.totalPageCount} — остальные пришлите отдельным файлом.`);
      return { text: layer.text, source: "pdf_text", confidence: Math.max(layer.confidence, 90), warnings };
    }
    const extraction = await extractTechPassportPdfText(data);
    return { text: extraction.text, source: extraction.ocrUsed ? "pdf_ocr" : "pdf_text", confidence: extraction.confidence, warnings: extraction.warnings };
  }
  if (!isServerOcrEnabled()) {
    return { text: "", source: "image_ocr", confidence: 0, warnings: ["Распознавание фотографий на сервере выключено — пришлите PDF или заведите позиции руками."] };
  }
  await warmUpTechPassportOcr();
  const deadline = Date.now() + Math.min(techPassportOcrBudgetMs() * 2, Math.max(2_000, deadlineAt - Date.now()));
  const result = await recognizeTechPassportImage(data, { langs: serverOcrLangs(), deadline });
  if (!result.ok) return { text: "", source: "image_ocr", confidence: 0, warnings: [result.message] };
  return { text: result.text, source: "image_ocr", confidence: result.confidence, warnings: [] };
}

// ---------------------------------------------------------------------------
// Разбор: модель
// ---------------------------------------------------------------------------

type AiInvoiceAnswer = {
  supplier?: string;
  documentNumber?: string;
  documentDate?: string;
  lines?: Array<{
    rawName?: string; name?: string; viscosity?: string;
    unitLiters?: number | string | null; quantity?: number | string | null;
    unitPriceKzt?: number | string | null; totalKzt?: number | string | null;
    listUnitPriceKzt?: number | string | null; discountKzt?: number | string | null;
  }>;
};

function buildPrompt(text: string, catalogNames: string[]): string {
  return [
    "Ты разбираешь товарную накладную поставщика моторных и трансмиссионных масел для автосервиса в Казахстане.",
    "Из текста ниже (снят с PDF или распознан с фото, возможны ошибки OCR) извлеки позиции масел и технических жидкостей.",
    "Ответь ТОЛЬКО JSON без пояснений вида:",
    '{"supplier":"название поставщика или пусто","documentNumber":"номер накладной или пусто","documentDate":"дата как в документе или пусто",',
    '"lines":[{"rawName":"строка как в накладной","name":"бренд и линейка без вязкости, например Divinol Syntholight","viscosity":"5W-30 / 0W-20 / ATF / 75W-90 или пусто",',
    '"unitLiters":объём одной единицы тары в литрах числом (208, 200, 60, 20, 5, 4, 1) или null,"quantity":количество единиц числом или null,',
    '"unitPriceKzt":цена за единицу тары в тенге числом или null,"totalKzt":итоговая сумма по строке в тенге числом или null,',
    '"listUnitPriceKzt":цена за единицу ДО скидки числом или null,"discountKzt":скидка по строке в тенге числом или null}]}',
    "Правила: в файле может быть НЕСКОЛЬКО накладных подряд — извлеки позиции из ВСЕХ, ни одну не пропускай; номера и поставщиков перечисли через « + »;",
    "строки таблицы переносятся: объём («4л», «200л», «GF-7A 4л») или хвост названия могут стоять на следующей строке — приклей их к позиции выше;",
    "количество в накладных 1С печатается с тремя знаками после запятой: «2,000 шт» — это 2 штуки, «10,000 шт» — 10;",
    "единицы измерения могут быть «л», «шт», «канистра», «бочка»; если указана только сумма и количество — цену за единицу не выдумывай, оставь null;",
    "если объём написан в названии (например «5L», «4 л», «208L», «1л») — это unitLiters; вязкость пиши в формате 5W-30 (через дефис, латиницей);",
    "если в таблице есть колонка скидки (Скидка, Discount, % скидки, Сумма со скидкой) — totalKzt это сумма ПОСЛЕ скидки, unitPriceKzt = totalKzt / quantity (цена со скидкой за единицу), listUnitPriceKzt — цена до скидки, discountKzt — скидка по строке в тенге; без колонки скидки listUnitPriceKzt и discountKzt = null;",
    "колонка с заголовком «%» или «Скидка», в которой стоит сумма в тенге (не процент), — это скидка по строке, а не цена и не сумма; «Итоговая скидка по документу» и «Итого» — не строки товара;",
    "проверяй себя: unitPriceKzt × quantity должно равняться totalKzt (колонка «Сумма»); если не сходится — доверяй колонке «Сумма» и считай unitPriceKzt = totalKzt / quantity;",
    "строки без масла (доставка, скидка, итого, НДС) не включай. Числа — без пробелов и валюты.",
    catalogNames.length ? `Названия масел, которые уже есть в каталоге сервиса (используй их написание в поле name ТОЛЬКО если это тот же бренд и тот же продукт; чужой бренд из каталога не подставляй — KRAFT остаётся KRAFT): ${catalogNames.slice(0, 300).join("; ")}` : "",
    "",
    "ТЕКСТ НАКЛАДНОЙ:",
    text.slice(0, MAX_TEXT_CHARS),
  ].filter(Boolean).join("\n");
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(String(value).replace(/\s/g, "").replace(",", ".").replace(/[^\d.]/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

// ---------------------------------------------------------------------------
// Разбор: правила (без модели)
// ---------------------------------------------------------------------------

// Без \b: в JS граница слова знает только латиницу, после «л» она не срабатывает.
const SAE_VISCOSITY = /(?<![A-Za-z0-9])(\d{1,2}W-?\d{2,3})(?![A-Za-z0-9])/i;
const VOLUME = /(?<![A-Za-z0-9.,])(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:литр\w*|liter\w*|л|l)(?![a-zа-я])/i;
/**
 * Строка позиции 1С-накладной: «№ Название … Количество ед Цена Сумма».
 * Количество печатается с тремя знаками после запятой («2,000 шт» — это две
 * штуки, а не две тысячи), цена и сумма — с пробелами между разрядами.
 */
// Количество — без внутренних пробелов, кроме разряда тысяч: иначе цифры
// артикула («CU 2545 2,000 шт») жадно утекали в количество.
// Денежных колонок бывает две (цена, сумма) или четыре (цена, сумма, НДС,
// сумма без НДС / с НДС) — накладная Kroon-Oil печатает все четыре. Хвост
// берём целиком и разбираем отдельно: какая колонка цена, решает арифметика.
const ITEM_ROW = /^(\d{1,3})\s+(.+?)\s+(\d{1,3}(?:\s\d{3})*(?:[.,]\d{1,3})?)\s*(шт|ед|pcs|л|кг|бочк\w*|канистр\w*)\.?\s+((?:\d[\d\s]*[.,]\d{2}\s*){2,6})$/i;
const MONEY_COLUMN = /\d[\d\s]*[.,]\d{2}/g;
/**
 * Строка формы З-2 «Накладная на отпуск запасов на сторону» (Example Parts,
 * 29.10.2026): «1 UNITED ATF IID RED 200л У0000000126 0200133820692 шт 1 1
 * 395 250,00 395 250,00 54 517,24» — номенклатурный номер, штрихкод, единица,
 * количество «подлежит отпуску» и «отпущено», цена, сумма с НДС, НДС. Единица
 * стоит перед количеством, а не после, как у 1С-реализации, — ITEM_ROW её не
 * видел, и количеством становился хвост штрихкода (692 шт вместо одной бочки).
 * Количество без разрядов: иначе «1 1 395 250,00» читалось бы «1 395» штук.
 */
const Z2_ROW = /^(\d{1,3})\s+(.*?)\s*(?:(?<![\p{L}\d])\p{Lu}{1,3}\d{6,}\s+)?(?:\d{8,14}\s+)?(шт|ед|pcs|л|кг|компл\p{L}*|пар\p{L}*|уп\p{L}*)\.?\s+(\d{1,4}(?:[.,]\d{1,3})?)\s+(\d{1,4}(?:[.,]\d{1,3})?)\s+((?:\d{1,3}(?:\s\d{3})*[.,]\d{2}\s*){2,4})$/u;
/** Шапка З-2: номер и дата документа строкой под «Номер документа | Дата составления». */
const Z2_NUMBER = /^(\d{5,15})\s+(\d{1,2}\.\d{1,2}\.\d{2,4})$/;
/** «Организация (индивидуальный предприниматель) ИП "Example Parts" ИИН/БИН …» — отправитель З-2. */
const Z2_SUPPLIER = /^организация\s*\(индивидуальный\s+предприниматель\)\s+(.+?)\s+(?:ИИН|БИН)(?![а-яё])/i;
/** Строка номеров колонок под шапкой таблицы: «1 2 3 4 5 6 7 8 9 10». */
const COLUMN_NUMBERS = /^1(?:\s+\d{1,2}){4,}$/;
/**
 * Тара впереди названия: «1 L bottle Kroon-Oil Xedoz FE 0W-20», «5 L can …»,
 * «205 L drum …». Объём и вид тары читаются отсюда, в имя не идут.
 */
const LEADING_PACKAGE = /^(\d{1,3}(?:[.,]\d{1,2})?)\s*(l|л|liter\w*|литр\w*)\.?\s+(bottle|can|drum|canister|jerrycan|jerry can|pail|bucket|barrel|бутыл\w*|флакон|канистр\w*|бочк\w*|ведро)\s+(.+)$/i;

export type PickedMoney = {
  /** Цена за единицу, которую платим: со скидкой, если колонка скидки есть. */
  unitPrice: number | null;
  /** Сумма по строке, которую платим; null — колонки не сошлись с количеством, суммы нет. */
  total: number | null;
  /** Цена из колонки «Цена» до скидки — когда скидка распознана. */
  listUnitPrice: number | null;
  /** Скидка по строке, тенге — когда распознана. */
  discount: number | null;
  /** Сомнение, которое должен глянуть человек: колонка похожа и на НДС, и на скидку. */
  warning?: string;
};

/** Что известно о таблице из её шапки: есть ли колонка скидки, есть ли НДС. */
export type MoneyColumnsHint = { discountColumn?: boolean; vatColumn?: boolean };

const near = (left: number, right: number, tolerance = 0.01) => Math.abs(left - right) <= Math.max(1, Math.abs(right) * tolerance);
/**
 * «Сумма − НДС = Сумма без НДС» арифметически неотличимо от «Сумма − Скидка =
 * Всего». Отличает доля: НДС в сумме — ровно 16/116 (до 2026 года 12/112),
 * НДС сверху — ровно 16 % или 12 %; скидка поставщика такой ровной бывает
 * редко, а когда бывает — решает шапка таблицы (колонка «Скидка» или «НДС»).
 */
const looksLikeVat = (part: number, total: number) => [16 / 116, 12 / 112, 0.16, 0.12].some((share) => Math.abs(part / total - share) < 0.003);

/**
 * Цена и сумма из 2–6 денежных колонок: пара, где цена × количество даёт
 * сумму (±1 %), — она и есть; иначе первая колонка — цена, а суммы нет.
 *
 * Скидка. Поставщик печатает «Цена | Сумма | Скидка | Всего» или «Цена |
 * Скидка | Всего»: цена × штуки даёт сумму ДО скидки, а платим мы «Всего».
 * Раньше в закупку уезжала колонка «Цена» — завышенная на скидку. Пары
 * «скидка → итог» перебираются в порядке колонок документа (скидка печатается
 * раньше итога), поэтому скидка в 50 % и больше не путается с итогом.
 * Колонка, похожая на НДС, скидкой не считается — если шапка не сказала, что
 * колонка скидки в таблице есть; когда шапки нет, а доля попала в окно НДС,
 * строка получает предупреждение вместо молчаливой цены до скидки.
 */
export function pickPriceAndTotal(columns: number[], quantity: number | null, hint: MoneyColumnsHint = {}): PickedMoney {
  const empty: PickedMoney = { unitPrice: null, total: null, listUnitPrice: null, discount: null };
  if (!columns.length) return empty;
  const fallback = (): PickedMoney => {
    // Две колонки без количества — «цена, сумма» как напечатано; с количеством
    // сумма берётся, только если она действительно цена × штуки: иначе за сумму
    // уходила колонка НДС, а разбор потом «находил» в ней скидку.
    const total = columns.length >= 2
      ? (quantity && quantity > 0 ? (near(columns[1], columns[0] * quantity) ? columns[1] : null) : columns[1])
      : (quantity === 1 ? columns[0] : null);
    return { unitPrice: columns[0], total, listUnitPrice: null, discount: null };
  };
  if (columns.length < 3 || !quantity || quantity <= 0) return fallback();
  const indexes = columns.map((_, index) => index);
  let vatDoubt: string | undefined;
  for (const priceIndex of indexes) {
    const price = columns[priceIndex];
    const expected = price * quantity;
    const totalIndex = indexes.find((index) => index !== priceIndex && near(columns[index], expected));
    const base = totalIndex === undefined ? expected : columns[totalIndex];
    const others = indexes.filter((index) => index !== priceIndex && index !== totalIndex);
    const discounted = (finalIndex: number, discount: number): PickedMoney => ({ unitPrice: columns[finalIndex] / quantity, total: columns[finalIndex], listUnitPrice: price, discount });
    const vatLike = (part: number) => !hint.discountColumn && looksLikeVat(part, base);
    // «Сумма − Скидка = Всего»: сначала в порядке документа (скидка левее итога),
    // потом наоборот — но там скидка не больше половины, иначе колонки спутаны.
    for (const discountIndex of others) {
      const discount = columns[discountIndex];
      if (discount <= 0) continue;
      // Скидка больше половины допустима, только когда сумма до скидки напечатана
      // отдельной колонкой (она подтверждает базу): без неё «Цена | НДС | Сумма
      // с НДС» читалась бы как цена 11 600 со скидкой 10 000.
      if (discount >= base * 0.5 && totalIndex === undefined) continue;
      const finalIndex = others.find((index) => index > discountIndex && columns[index] < base && near(columns[index], base - discount));
      if (finalIndex === undefined) continue;
      if (vatLike(discount)) { if (!hint.vatColumn) vatDoubt = `колонка ${Math.round(discount).toLocaleString("ru-KZ")} похожа и на НДС, и на скидку ${Math.round(discount / base * 1000) / 10} % — проверьте, что платим: ${Math.round(base).toLocaleString("ru-KZ")} или ${Math.round(columns[finalIndex]).toLocaleString("ru-KZ")}`; continue; }
      return discounted(finalIndex, discount);
    }
    for (const discountIndex of others) {
      const discount = columns[discountIndex];
      if (discount <= 0 || discount >= base * 0.5 || vatLike(discount)) continue;
      const finalIndex = others.find((index) => index < discountIndex && columns[index] < base && near(columns[index], base - discount));
      if (finalIndex !== undefined) return discounted(finalIndex, discount);
    }
    // «% скидки | Всего»: процент печатается как деньги («10,00»).
    for (const percentIndex of others) {
      const percent = columns[percentIndex];
      if (percent <= 0 || percent >= 90) continue;
      const finalIndex = others.find((index) => index !== percentIndex && columns[index] < base && near(columns[index], base * (1 - percent / 100)));
      if (finalIndex !== undefined) return discounted(finalIndex, base - columns[finalIndex]);
    }
    if (totalIndex === undefined) continue;
    // Только «Всего» без колонки скидки: единственная оставшаяся колонка
    // меньше суммы, но это не НДС и не мелочь.
    if (others.length === 1 && columns[others[0]] < base && columns[others[0]] > base * 0.5 && !vatLike(base - columns[others[0]])) {
      return discounted(others[0], base - columns[others[0]]);
    }
    return { unitPrice: price, total: base, listUnitPrice: null, discount: null, ...(vatDoubt ? { warning: vatDoubt } : {}) };
  }
  return { ...fallback(), ...(vatDoubt ? { warning: vatDoubt } : {}) };
}
// Шапка — только с начала строки и целым словом: «Основание: Заказ клиента
// № 777 от …» и «Заказчик …» номером накладной не становятся.
const HEADER_NUMBER = /^(?:расходная\s+|товарная\s+|товарно-транспортная\s+)?(?:накладная|заказ(?:\s+клиента|\s+покупателя)?|сч[её]т(?:\s+на\s+оплату)?|реализаци[яи]\s+товаров(?:\s+и\s+услуг)?|invoice)(?![а-яё])\s*№?\s*([A-Za-zА-Яа-я0-9\-\/]+)\s+(?:от|from|dated)\s+(.+?)(?:\s*г\.?)?\s*$/i;
const HEADER_SUPPLIER = /^(?:поставщик|исполнитель|продавец|supplier|seller)\s*:?\s+(.+)$/i;
/** Шапка таблицы: по ней понятно, есть ли колонка скидки и колонка НДС. */
const TABLE_HEADER = /(?:^|\s)(?:цена|price)(?:\s|$)/i;
/** Служебные строки таблицы и подписи — не позиции и не продолжения позиций. */
const NOISE = /^(?:№|итого|всего|в том числе|ндс|скидк|доставк|подпись|печать|отпустил|получил|время печати|адрес|основание|склад|покупатель|поставщик|расходная|товарная|накладная|договор)/i;
// Без \b: граница слова в JS не знает кириллицы.
const CATEGORY_TAIL = /(?<![a-zа-я-])(?:масло|моторное|трансмиссионное|гидравлическое|жидкость|тормозная|охлаждающая|бочка|канистра|motor oil|oil|fluid)(?![a-zа-я])/gi;
/** Не масло: антифриз, тормозная, ГУР, стеклоомыватель — на склад масел обычно не идёт. */
const NON_OIL = /antifreeze|антифриз|coolant|brake\s*fluid|dot\s*[345]|glycol|тормозн|steering|гур\b|washer|омывател|grease|смазк/i;

function parseNumber(value: string): number | null {
  const compact = value.replace(/\s/g, "").replace(",", ".");
  const parsed = Number(compact);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Вязкость или класс жидкости из названия: SAE — как есть, трансмиссионные — по классу. */
export function detectViscosity(name: string): string {
  const sae = SAE_VISCOSITY.exec(name)?.[1];
  if (sae) return sae.toUpperCase().replace(/W-?(\d)/, "W-$1");
  // Тормозная и гидравлика — раньше ATF: «DOT-4» содержит «T-4», и он ловился как ATF T-IV.
  if (/\bDOT[\s-]*[345]\b/i.test(name)) return "DOT-4";
  if (/\bCHF\b/i.test(name)) return "CHF";
  if (/power\s*steering|\bPSF\b|гур(?![a-zа-я])/i.test(name)) return "PSF";
  if (/\bCVTF?\b|вариатор|lineartronic|multitronic/i.test(name)) return "CVT";
  if (/\bDCTF?\b|dual\s*clutch|dsg\b/i.test(name)) return "DCTF";
  if (/\bATF\b|\bWS\b|\bT-IV\b|\bZ-1\b|\bDW-1\b|\bSP-I{2,3}\b|\bSP-IV\b|\bSP-[34]\b|dexron|mercon|71141|autotrans|\bD-?I{2,3}H?\b|\bIIIH\b/i.test(name)) return "ATF";
  return "";
}

/** Название без объёма, вязкости и хвостов вроде «Масло моторное» — то, что пойдёт в каталог. */
function cleanName(raw: string, viscosity: string): string {
  return raw
    .replace(VOLUME, " ")
    .replace(viscosity ? SAE_VISCOSITY : /$^/, " ")
    .replace(CATEGORY_TAIL, " ")
    .replace(/[,;]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[-–·|,]+$/g, "")
    .trim();
}

export type RuleLine = NonNullable<AiInvoiceAnswer["lines"]>[number] & { nonOil?: boolean; isPart?: boolean; warning?: string; source?: "rules"; /** Единица строки — литры: штука одна, тара — весь объём. */ unitIsLiters?: boolean };
export type RuleInvoice = {
  supplier: string; documentNumber: string; documentDate: string; lines: RuleLine[];
  /** «Итого» накладной за товар — без доставки и прочих услуг. */
  documentTotalKzt: number | null;
  /** Доставка, упаковка и прочие услуги из табличной части: в товар не идут, но в «Итого» входят. */
  servicesTotalKzt: number;
};

/** Строка табличной части, которая не товар: доставка, услуги, упаковка. Входит в «Итого», на склад не идёт. */
const SERVICE_ROW = /^(?:доставк|услуг|транспорт|упаковк|бонус|пересылк|погрузк|delivery|shipping|service)[a-zа-я]*(?:\s|$)/i;

/**
 * Допуск при сверке суммы строк с «Итого»: только то, что даёт округление —
 * ₸/л до целого на каждый литр, копейки на строку. Процент от суммы документа
 * на накладной в пять миллионов прощал бы 50 000 ₸ — ровно ту ошибку, которую
 * сверка и должна ловить.
 */
export function totalTolerance(input: { liters?: number; pieces?: number; lines?: number }): number {
  return 5 + 0.5 * (input.liters ?? 0) + 0.5 * (input.pieces ?? 0) + 1 * (input.lines ?? 0);
}

/**
 * «Итого» накладной — по убыванию надёжности: «Всего наименований 5, на сумму
 * 108 464,00» и «Итого к оплате» (3), «Итого: 108 464,00» и «Итого с НДС /
 * со скидкой» (2), «Отгружено на сумму» (1). «Итого НДС», «Итого без НДС»,
 * «Итоговая скидка по документу» сюда не попадают: после «итого» там слово,
 * а не число. Несколько накладных в одном PDF — итоги складываются.
 */
const DOCUMENT_TOTAL: Array<{ pattern: RegExp; priority: number }> = [
  { pattern: /^всего\s+наименований\s+\d+\s*,?\s*на\s+сумму\s*:?\s*(\d[\d\s]*(?:[.,]\d{2})?)/i, priority: 3 },
  { pattern: /^(?:итого|всего)\s+к\s+оплате\s*:?\s*(\d[\d\s]*(?:[.,]\d{2})?)\s*(?:kzt|тг|₸|тенге)?\.?\s*$/i, priority: 3 },
  { pattern: /^итого\s*:?\s*(\d[\d\s]*[.,]\d{2})\s*(?:kzt|тг|₸|тенге)?\.?\s*$/i, priority: 2 },
  // «Итого: 5 904 281,00 501 863,89 5 402 417,11» — сумма до скидки, скидка, к оплате: берём последнее.
  { pattern: /^итого\s*:?\s*(?:\d[\d\s]*[.,]\d{2}\s+){1,5}(\d[\d\s]*[.,]\d{2})\s*(?:kzt|тг|₸|тенге)?\.?\s*$/i, priority: 2 },
  { pattern: /^(?:итого|всего)\s+(?:с\s+ндс|со\s+скидкой)\s*:?\s*(\d[\d\s]*[.,]\d{2})\s*(?:kzt|тг|₸|тенге)?\.?\s*$/i, priority: 2 },
  // З-2: «Итого 53 53 х 1 422 100,00 196 151,72» — штуки «подлежит» и «отпущено», «х» вместо цены, сумма с НДС, НДС.
  { pattern: /^итого\s+(?:\d+(?:[.,]\d+)?\s+){1,2}[хx]\s+(\d{1,3}(?:\s\d{3})*[.,]\d{2})(?:\s+\d{1,3}(?:\s\d{3})*[.,]\d{2})?\s*$/i, priority: 2 },
  { pattern: /^(?:отгружено|отпущено)\s+на\s+сумму\s*:?\s*(\d[\d\s]*(?:[.,]\d{2})?)/i, priority: 1 },
];

function documentTotalCandidate(line: string): { priority: number; value: number } | null {
  for (const { pattern, priority } of DOCUMENT_TOTAL) {
    const match = pattern.exec(line);
    if (!match) continue;
    const value = parseNumber(match[1]);
    if (value !== null && value > 0) return { priority, value };
  }
  return null;
}

/**
 * Разбор без модели. Раньше он терял цифры в спецификациях (SP/CF → SP/CF
 * без «6A» в GF-6A), считал «2,000 шт» нулём, не видел цену и не знал, что
 * объём «4л» бывает на следующей строке — накладная на 60 позиций
 * превращалась в кашу. Теперь строка позиции читается целиком, продолжение с
 * новой строки приклеивается, шапка даёт поставщика и номер, а несколько
 * накладных в одном PDF дают все свои позиции.
 */
export function parseInvoiceByRules(text: string): RuleInvoice {
  const lines: RuleLine[] = [];
  const suppliers: string[] = [];
  const numbers: string[] = [];
  const dates: string[] = [];
  let current: (RuleLine & { pieces: string[] }) | null = null;
  // Что сказала шапка таблицы про денежные колонки — действует до следующей шапки.
  let hint: MoneyColumnsHint = {};
  // «Итого» каждой накладной в файле: секции режутся шапкой с номером.
  const sectionTotals: number[] = [];
  let sectionBest: { priority: number; value: number } | null = null;
  let servicesTotalKzt = 0;
  const closeSection = () => {
    if (sectionBest) sectionTotals.push(sectionBest.value);
    sectionBest = null;
  };
  // Таблица З-2: длинное название начинается строкой ВЫШЕ номера позиции
  // («CWORKS SUPERIA MOTOR OIL 5W-30 SP/CF» / «1 4L Масло моторное У… шт 4 4 …»),
  // поэтому строки без номера копятся и уходят следующей позиции, а не прошлой.
  let z2Table = false;
  let pending: string[] = [];
  let previous = "";

  const finish = () => {
    // Хвост после последней позиции таблицы З-2 — её продолжение.
    if (current && pending.length) current.pieces.push(...pending);
    pending = [];
    if (!current) return;
    const full = current.pieces.join(" ").replace(/\s+/g, " ").trim();
    const viscosity = detectViscosity(full);
    const volume = VOLUME.exec(full);
    current.rawName = full;
    current.name = cleanName(full, viscosity) || full;
    current.viscosity = viscosity;
    // Объём с тары впереди («1 L bottle») уже прочитан — хвост строки его не перебивает.
    current.unitLiters = current.unitLiters ?? (volume ? parseNumber(volume[1]) : null);
    current.nonOil = NON_OIL.test(full);
    // Строка без литров и без класса жидкости, но с признаком детали — фильтр, свечи, щётки: идёт на склад запчастей.
    current.isPart = !current.unitLiters && !viscosity && (PART_WORDS.test(full) || gearboxPart(full));
    lines.push({ rawName: current.rawName, name: current.name, viscosity: current.viscosity, unitLiters: current.unitLiters, quantity: current.quantity, unitPriceKzt: current.unitPriceKzt, totalKzt: current.totalKzt, listUnitPriceKzt: current.listUnitPriceKzt, discountKzt: current.discountKzt, nonOil: current.nonOil, isPart: current.isPart, warning: current.warning, source: "rules", ...(current.unitIsLiters ? { unitIsLiters: true } : {}) });
    current = null;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const before = previous;
    previous = line;
    const header = HEADER_NUMBER.exec(line);
    // З-2: номер с ведущими нулями и дата — строкой под «документа составления».
    const z2Number = !header && /составлени/i.test(before) ? Z2_NUMBER.exec(line) : null;
    if (header || z2Number) {
      finish();
      z2Table = false;
      const number = header ? header[1] : z2Number![1].replace(/^0+(?=\d)/, "");
      // Та же шапка на второй странице («продолжение») — секция та же, итог один.
      if (!numbers.includes(number)) closeSection();
      numbers.push(number); dates.push((header ? header[2] : z2Number![2]).trim());
      continue;
    }
    const total = documentTotalCandidate(line);
    if (total) {
      finish();
      z2Table = false;
      // Внутри секции побеждает самый надёжный итог; при равной надёжности — последний.
      if (!sectionBest || total.priority >= sectionBest.priority) sectionBest = total;
      continue;
    }
    const supplier = HEADER_SUPPLIER.exec(line);
    if (supplier) { finish(); suppliers.push(supplier[1].trim()); continue; }
    const z2Supplier = Z2_SUPPLIER.exec(line);
    if (z2Supplier) { finish(); suppliers.push(z2Supplier[1].replace(/^индивидуальный\s+предприниматель\s+/i, "ИП ").trim()); continue; }
    // Шапка таблицы З-2 («… подлежит отпуску | отпущено …»): дальше названия переносятся вверх.
    if (/подлежит\s+отпуску/i.test(line)) { finish(); z2Table = true; continue; }
    const itemRow = ITEM_ROW.exec(line);
    const z2Row = itemRow ? null : Z2_ROW.exec(line);
    if (itemRow || z2Row) {
      // Начало названия со строк выше номера (З-2) — этой позиции.
      const above = pending.splice(0);
      finish();
      // В З-2 два количества — «подлежит отпуску» и «отпущено»: принимаем отпущенное.
      const [rawTitle, quantityText, unit, moneyText] = itemRow
        ? [itemRow[2], itemRow[3], itemRow[4], itemRow[5]]
        : [z2Row![2], z2Row![5], z2Row![3], z2Row![6]];
      if (z2Row) z2Table = true;
      const quantity = parseNumber(quantityText);
      const columns = [...moneyText.matchAll(MONEY_COLUMN)].map((match) => parseNumber(match[0])).filter((value): value is number => value !== null);
      // У З-2 всегда есть колонка «Сумма НДС» — её долю нельзя принять за скидку.
      const picked = pickPriceAndTotal(columns, quantity, z2Row ? { ...hint, vatColumn: true } : hint);
      const { listUnitPrice, discount } = picked;
      // «Доставка 1 шт 5 000,00 5 000,00» — не товар: на склад не идёт, но в «Итого» входит.
      if (SERVICE_ROW.test(rawTitle)) {
        servicesTotalKzt += picked.total ?? (picked.unitPrice ?? 0) * (quantity ?? 1);
        continue;
      }
      // Единица «л» вместо «шт»: тара — это литры целиком, штука одна, а цена
      // в колонке — за литр: цена единицы тары — это сумма по строке.
      const litersAsUnit = /^л$/i.test(unit) ? quantity : null;
      const unitPrice = litersAsUnit && quantity ? (picked.total ?? (picked.unitPrice === null ? null : picked.unitPrice * quantity)) : picked.unitPrice;
      const total = picked.total;
      // «1 L bottle Kroon-Oil …»: объём и тара стоят перед именем.
      const packaged = LEADING_PACKAGE.exec(rawTitle);
      const title = packaged ? packaged[4].trim() : rawTitle;
      const leadingLiters = packaged ? parseNumber(packaged[1]) : null;
      current = {
        pieces: [...above, title].filter(Boolean), rawName: title, name: title, viscosity: "",
        unitLiters: litersAsUnit ?? leadingLiters, quantity: litersAsUnit ? 1 : Math.max(1, Math.round(quantity ?? 1)),
        unitPriceKzt: unitPrice, totalKzt: total,
        listUnitPriceKzt: litersAsUnit && quantity && listUnitPrice !== null ? listUnitPrice * quantity : listUnitPrice, discountKzt: discount,
        ...(litersAsUnit ? { unitIsLiters: true } : {}),
        ...(picked.warning ? { warning: picked.warning } : {}),
      };
      continue;
    }
    // Шапка таблицы: «№ Товар Количество Цена Скидка Сумма» — запоминаем, какие
    // денежные колонки в ней есть, чтобы не путать скидку с НДС.
    if (TABLE_HEADER.test(line) && /(?:сумма|amount|total)/i.test(line) && /(?:количество|кол-во|qty|quantity)/i.test(line)) {
      finish();
      hint = { discountColumn: /скидк|discount/i.test(line), vatColumn: /ндс|vat/i.test(line) };
      continue;
    }
    if (NOISE.test(line) || /итого|всего наименований|ндс|подпись|печати|тиын/i.test(line)) { finish(); continue; }
    if (z2Table) {
      // Номера колонок под шапкой («1 2 3 … 10») — конец шапки: обрывки шапки до них не название.
      if (COLUMN_NUMBERS.test(line)) pending = [];
      else pending.push(line);
      continue;
    }
    // Продолжение позиции: объём, хвост спецификации или подпись категории.
    if (current) {
      if (/^(?:масло|моторное|трансмиссионное|жидкость)(?![a-zа-я])/i.test(line) && !VOLUME.test(line)) continue;
      current.pieces.push(line);
      continue;
    }
    // Строка без номера и цены, но с вязкостью или литрами — грубая позиция (фото, чужой формат).
    const viscosity = detectViscosity(line);
    const volume = VOLUME.exec(line);
    if (!viscosity && !volume) continue;
    if (line.length < 6) continue;
    // Количество — с разрядами и дробной частью 1С («4,000 шт» — четыре, не четыре тысячи).
    const quantity = /(\d{1,3}(?:\s\d{3})*)(?:[.,]\d{1,3})?\s*(?:шт|pcs|ед)(?![a-zа-я])/i.exec(line);
    const quantityValue = quantity ? Number(quantity[1].replace(/\s/g, "")) : null;
    const money = [...line.matchAll(/(?<![\w.,])(\d{1,3}(?:\s\d{3})+(?:[.,]\d{2})?|\d{4,7}(?:[.,]\d{2})?)(?![\w])/g)].map((match) => parseNumber(match[1]) ?? 0).filter((value) => value > 500);
    // Цена — та колонка, что даёт сумму при умножении на количество; «минимум
    // из всех чисел» на четырёх колонках выхватывал сумму НДС.
    const picked = pickPriceAndTotal(money, quantityValue, hint);
    const strippedLine = line.replace(/^\d{1,3}\s+/, "");
    const packaged = LEADING_PACKAGE.exec(strippedLine);
    const body = packaged ? packaged[4] : strippedLine;
    lines.push({
      rawName: packaged ? packaged[4].replace(/(\d+)\s*(?:шт|pcs|ед)(?![a-zа-я]).*$/i, "").trim() || line : line,
      name: cleanName(body.replace(/(\d+)\s*(?:шт|pcs|ед)(?![a-zа-я])/i, " ").replace(/(?<![\w.,])(\d{1,3}(?:\s\d{3})+(?:[.,]\d{2})?|\d{4,7}(?:[.,]\d{2})?)(?![\w])/g, " "), viscosity) || line,
      viscosity, unitLiters: packaged ? parseNumber(packaged[1]) : volume ? parseNumber(volume[1]) : null, quantity: quantityValue ?? 1,
      unitPriceKzt: money.length >= 2 ? picked.unitPrice : null, totalKzt: money.length ? (money.length >= 2 ? picked.total : Math.max(...money)) : null,
      listUnitPriceKzt: money.length >= 2 ? picked.listUnitPrice : null, discountKzt: money.length >= 2 ? picked.discount : null,
      ...(picked.warning ? { warning: picked.warning } : {}),
      source: "rules",
      nonOil: NON_OIL.test(line),
    });
  }
  finish();
  closeSection();
  return {
    supplier: [...new Set(suppliers)].join(" + "),
    documentNumber: [...new Set(numbers)].join(" + "),
    documentDate: [...new Set(dates)].join(" + "),
    lines,
    // «Итого» накладной — за товар: услуги из него вычтены, чтобы сверка со строками сходилась.
    documentTotalKzt: sectionTotals.length ? Math.round((sectionTotals.reduce((sum, value) => sum + value, 0) - servicesTotalKzt) * 100) / 100 : null,
    servicesTotalKzt: Math.round(servicesTotalKzt * 100) / 100,
  };
}

/** Сумма строк по разбору: итог строки, а без него — цена × штуки. */
function rulesLinesTotal(lines: ReadonlyArray<Pick<RuleLine, "totalKzt" | "unitPriceKzt" | "quantity">>): number | null {
  let sum = 0;
  let known = false;
  for (const line of lines) {
    const total = toNumber(line.totalKzt);
    const unit = toNumber(line.unitPriceKzt);
    const quantity = toNumber(line.quantity) ?? 1;
    if (total !== null) { sum += total; known = true; } else if (unit !== null) { sum += unit * quantity; known = true; }
  }
  return known ? sum : null;
}

/** Сумма строк сошлась с «Итого» накладной (допуск — только округление) — деньги правила прочитали верно. */
export function rulesMatchDocumentTotal(invoice: Pick<RuleInvoice, "lines" | "documentTotalKzt">): boolean {
  if (invoice.documentTotalKzt === null || invoice.documentTotalKzt <= 0) return false;
  const sum = rulesLinesTotal(invoice.lines);
  if (sum === null) return false;
  return Math.abs(sum - invoice.documentTotalKzt) <= totalTolerance({ lines: invoice.lines.length });
}

/**
 * Имя без артикулов и кодов номенклатуры: правила читают строку целиком
 * («НФ-00000001 KRAFT 5W30 4L»), модель отдаёт товар («KRAFT 5W30 4L»). Без
 * этого строки не сшивались, и деньги оставались от модели — у Emba она
 * приняла колонку «%» со скидкой в тенге за цену.
 */
// Код 1С — кириллические буквы, дефис и длинный номер («НФ-00000001») или одинокие
// шесть+ цифр. «X7000», «Top Tec 4200», «LT 71141», «ATF 3309» — это имена линеек, их не трогать.
const CODE_TOKEN = /(?<![a-zа-я0-9])(?:[а-я]{1,3}[-–]\d{5,}[a-zа-я0-9]*|\d{6,})(?![a-zа-я0-9])/gi;
/** Слова тары и единиц, по которым имена у модели и у правил расходятся: «4л» / «4 L» / «4 L can». */
const PACKAGE_NOISE = /(?<![a-zа-я])(?:шт|pcs|канистра|канистр\w*|бочка|бочк\w*|bottle|can|drum|canister|jerrycan|pail|bucket|barrel|бутыл\w*|флакон|ведро)(?![a-zа-я])/gi;
function looseKey(value: string): string {
  return normalizeName(String(value ?? "")
    .replace(CODE_TOKEN, " ")
    .replace(/(\d)\s*(?:литр\w*|liter\w*|л|l)(?![a-zа-я])/gi, "$1l")
    .replace(PACKAGE_NOISE, " "))
    .replace(/(\d)\s*w\s*(\d)/g, "$1w$2")
    .replace(/\s+/g, " ").trim();
}

/** Литраж из имени строки модели, когда поле unitLiters она не заполнила: «4 L can …», «… 5L». */
function litersFromName(name: string): number | null {
  const packaged = LEADING_PACKAGE.exec(name);
  if (packaged) return parseNumber(packaged[1]);
  const volume = VOLUME.exec(name);
  return volume ? parseNumber(volume[1]) : null;
}

/**
 * Строка модели → строка правил: по имени как есть, по имени без кодов, по
 * вхождению одного в другое; штуки и литраж должны сходиться. Каждая строка
 * правил берётся один раз — две фасовки одного масла не склеиваются в одну.
 * Если счёт строк совпал, несшитые остатки берутся по порядку.
 */
export function pairAiLinesWithRules(aiLines: ReadonlyArray<NonNullable<AiInvoiceAnswer["lines"]>[number]>, rules: ReadonlyArray<RuleLine>): Map<number, RuleLine> {
  const pairs = new Map<number, RuleLine>();
  const used = new Set<number>();
  const aiName = (entry: NonNullable<AiInvoiceAnswer["lines"]>[number]) => String(entry.rawName ?? entry.name ?? "");
  const aiLiters = (entry: NonNullable<AiInvoiceAnswer["lines"]>[number]) => toNumber(entry.unitLiters) ?? litersFromName(aiName(entry));
  const compatible = (entry: NonNullable<AiInvoiceAnswer["lines"]>[number], rule: RuleLine) => {
    const quantity = toNumber(entry.quantity), ruleQuantity = toNumber(rule.quantity);
    const liters = aiLiters(entry), ruleLiters = toNumber(rule.unitLiters);
    // Единица «л» у правил (бочка 200 л = 1 шт × 200 л), у модели — 200 × 1 л: один объём, одна строка.
    const sameVolume = quantity !== null && liters !== null && ruleQuantity !== null && ruleLiters !== null
      && Math.abs(quantity * liters - ruleQuantity * ruleLiters) < 0.01;
    if (!sameVolume) {
      if (quantity !== null && ruleQuantity !== null && Math.round(quantity) !== Math.round(ruleQuantity)) return false;
      if (liters !== null && ruleLiters !== null && Math.abs(liters - ruleLiters) > 0.01) return false;
    }
    // Torsynth 10W-40 и Torsynth 5W-40 — одно имя без вязкости: сшивать только при одной вязкости.
    const viscosity = detectViscosity(aiName(entry)) || String(entry.viscosity ?? ""), ruleViscosity = String(rule.viscosity ?? "");
    if (viscosity && ruleViscosity && viscosityClass(viscosity) !== viscosityClass(ruleViscosity)) return false;
    return true;
  };
  const passes: Array<(aiName: string, rule: RuleLine) => boolean> = [
    (aiName, rule) => normalizeName(aiName) === normalizeName(String(rule.rawName ?? rule.name ?? "")),
    (aiName, rule) => looseKey(aiName) === looseKey(String(rule.rawName ?? "")) || looseKey(aiName) === looseKey(String(rule.name ?? "")),
    (aiName, rule) => {
      const left = looseKey(aiName), right = looseKey(String(rule.rawName ?? rule.name ?? ""));
      return left.length >= 8 && right.length >= 8 && (left.includes(right) || right.includes(left));
    },
  ];
  for (const pass of passes) {
    aiLines.forEach((entry, index) => {
      if (pairs.has(index)) return;
      const name = aiName(entry);
      if (!name.trim()) return;
      const found = rules.findIndex((rule, ruleIndex) => !used.has(ruleIndex) && compatible(entry, rule) && pass(name, rule));
      if (found >= 0) { used.add(found); pairs.set(index, rules[found]); }
    });
  }
  // Запас по позиции — только когда строки и так похожи: тот же порядок, та же
  // вязкость и тот же литраж (оба известны). Иначе модель, переставившая строки,
  // получила бы чужие деньги.
  if (aiLines.length === rules.length) {
    aiLines.forEach((entry, index) => {
      if (pairs.has(index) || used.has(index)) return;
      const rule = rules[index];
      const liters = aiLiters(entry), ruleLiters = toNumber(rule.unitLiters);
      const viscosity = detectViscosity(aiName(entry)) || String(entry.viscosity ?? "");
      const sameViscosity = Boolean(viscosity) && Boolean(rule.viscosity) && viscosityClass(viscosity) === viscosityClass(String(rule.viscosity));
      const sameLiters = liters !== null && ruleLiters !== null && Math.abs(liters - ruleLiters) < 0.01;
      if (compatible(entry, rule) && sameViscosity && sameLiters) { used.add(index); pairs.set(index, rule); }
    });
  }
  return pairs;
}

/**
 * Деньги строки — из правил, когда им есть основание верить: правила прочли
 * колонку скидки; сумма их строк сошлась с «Итого» накладной; у модели цена ×
 * штуки не сходится с её же суммой или денег нет вовсе. Имена, литраж и
 * вязкость остаются от модели — их она читает лучше.
 */
export function mergeMoneyFromRules(answer: AiInvoiceAnswer, byRules: RuleInvoice): AiInvoiceAnswer {
  const aiLines = answer.lines ?? [];
  if (!aiLines.length || !byRules.lines.length) return answer;
  const trusted = rulesMatchDocumentTotal(byRules);
  const pairs = pairAiLinesWithRules(aiLines, byRules.lines);
  return {
    ...answer,
    lines: aiLines.map((entry, index) => {
      const rule = pairs.get(index);
      if (!rule) return entry;
      const ruleUnit = toNumber(rule.unitPriceKzt), ruleTotal = toNumber(rule.totalKzt);
      if (ruleUnit === null && ruleTotal === null) return entry;
      const ruleQuantity = Math.max(1, Math.round(toNumber(rule.quantity) ?? 1));
      // Правила без суммы по строке лишь угадали «первая колонка — цена»: такими
      // деньгами чужие не перекрывают. Согласованные (цена × штуки = сумма) или
      // с прочитанной скидкой — можно.
      const ruleHasDiscount = rule.listUnitPriceKzt !== null && rule.listUnitPriceKzt !== undefined;
      const ruleConsistent = ruleUnit !== null && ruleTotal !== null && Math.abs(ruleUnit * ruleQuantity - ruleTotal) <= Math.max(1, ruleTotal * 0.01);
      if (!ruleHasDiscount && !ruleConsistent) return entry;
      const quantity = Math.max(1, Math.round(toNumber(entry.quantity) ?? ruleQuantity));
      const aiUnit = toNumber(entry.unitPriceKzt), aiTotal = toNumber(entry.totalKzt);
      const aiEmpty = (aiUnit === null || aiUnit === 0) && (aiTotal === null || aiTotal === 0);
      const aiInconsistent = aiUnit !== null && aiTotal !== null && Math.abs(aiUnit * quantity - aiTotal) > Math.max(1, aiTotal * 0.01);
      if (!(ruleHasDiscount || trusted || aiInconsistent || aiEmpty)) return entry;
      // Деньги целиком из правил — вместе со штуками и литражом, к которым они
      // посчитаны: у бочки «200 л» правила дают 1 × 200 л, модель могла дать 200 × 1 л,
      // а «цена за штуку» без штук не имеет смысла. Пометка source — чтобы toLine
      // не «поправлял» уже согласованные деньги от итога ещё раз.
      const takeUnits = rule.unitIsLiters || toNumber(entry.quantity) === null || toNumber(entry.unitLiters) === null;
      return {
        ...entry,
        unitPriceKzt: rule.unitPriceKzt, totalKzt: rule.totalKzt, listUnitPriceKzt: rule.listUnitPriceKzt ?? null, discountKzt: rule.discountKzt ?? null,
        ...(takeUnits ? { quantity: rule.quantity ?? entry.quantity ?? null, unitLiters: rule.unitLiters ?? entry.unitLiters ?? null } : {}),
        source: "rules" as const,
        ...(rule.warning ? { warning: rule.warning } : {}),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Сверка с каталогом
// ---------------------------------------------------------------------------

/** Расстояние Левенштейна для коротких слов — сравнение токенов названия. */
function editDistance(left: string, right: string): number {
  if (left === right) return 0;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const temp = previous[j];
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = temp;
    }
  }
  return previous[right.length];
}

/** Одно и то же слово с опечаткой: от 6 знаков — одна ошибка, от 8 — две. Короткие и цифры — только точно. */
export function nearlySameToken(left: string, right: string): boolean {
  if (left === right) return true;
  if (left.length < 6 || right.length < 6) return false;
  if (/\d/.test(left) || /\d/.test(right)) return false;
  const allowed = Math.min(left.length, right.length) >= 8 ? 2 : 1;
  return Math.abs(left.length - right.length) <= allowed && editDistance(left, right) <= allowed;
}

type CatalogRow = { id: number; name: string; viscosity: string };

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/ё/g, "е").replace(/[^a-zа-я0-9]+/gi, " ").trim();
}

function normalizeViscosity(value: string): string {
  return value.toUpperCase().replace(/\s+/g, "").replace(/^(\d{1,2})W(\d{2,3})$/, "$1W-$2");
}

/** Кириллические двойники латинских букв: в прайсе United «С5/С6» набрано кириллицей. */
const CYRILLIC_LOOKALIKES: Record<string, string> = { а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x" };
/** Слова, которые ничего не говорят о том, какое это масло. */
const STOP_WORDS = new Set([
  "sae", "api", "acea", "ilsac", "jaso", "motor", "oil", "масло", "моторное", "трансмиссионное", "металл", "канистра", "бочка",
  "red", "green", "yellow", "blue", "красный", "зеленый", "зелёный", "желтый", "жёлтый", "синий", "hi", "high", "low", "wis", "vis", "viscosity",
  "fully", "full", "synthetic", "синтетическое", "полусинтетическое", "pao", "fs", "розлив", "roz", "rozl", "the", "of",
]);
/**
 * Спецификации — они в допусках, а не в имени: API SP, SN/CF, SQ-RC, ACEA
 * C5/C6, ILSAC GF-6A, GL-5, A3/B4. Вычищаются строкой целиком, а не по
 * токенам: «ATF SP-IV» и «ATF SP-III» — это названия жидкостей Hyundai, и
 * «SP» перед римской цифрой трогать нельзя.
 */
const SPEC_ITEM = String.raw`(?:s[a-z](?:-?rc)?|c[a-z](?:-4)?|c\d|a\d|b\d|e\d|gf-?\d[a-z]?|gl-?\d|ck-?\d|ci-?\d|dexos\s?\d?|ll-?\d+|rc)`;
const SPEC_PHRASE = new RegExp(String.raw`(?<![a-z0-9])(?:api|acea|ilsac|jaso)?\s*${SPEC_ITEM}(?:\s*[/-]\s*${SPEC_ITEM})*(?![a-z0-9])(?![\s-]*(?:iii|ii|iv|\d)(?![a-z0-9]))`, "gi");
const ROMAN: Record<string, string> = { ii: "2", iii: "3", iv: "4", vi: "6" };
/** Разные написания одного и того же у разных поставщиков. */
const ALIASES: Record<string, string> = { multy: "multi", iiih: "d3", iid: "d2", diii: "d3", dii: "d2", tiv: "t4" };

/**
 * Смысловые токены названия: без бренда-приставок вроде «Oil», без вязкости,
 * спецификаций и цветов, с дефисами как пробелами, римскими как цифрами и
 * буквами, отделёнными от цифр («NS-3», «NS III», «ns3» → ns 3).
 */
export function coreTokens(name: string): string[] {
  // Двойники правим только в смешанных словах («С5», «Сworks»): чисто русское
  // слово («металл», «канистра») должно остаться собой, чтобы попасть в стоп-слова.
  const latinized = name.toLowerCase().replace(/ё/g, "е").replace(/[a-zа-я0-9]+/gi, (word) =>
    /[a-z0-9]/.test(word) && /[а-я]/.test(word) ? [...word].map((char) => CYRILLIC_LOOKALIKES[char] ?? char).join("") : word);
  const withoutViscosity = latinized.replace(/(?<![a-z0-9])\d{1,2}w-?\d{2,3}(?![a-z0-9])/g, " ");
  const withoutSpecs = withoutViscosity.replace(/[()\[\],;:+]/g, " ").replace(SPEC_PHRASE, " ");
  const rawTokens = withoutSpecs.split(/[\s\-–—/.]+/).filter(Boolean);
  const tokens: string[] = [];
  for (const token of rawTokens) {
    const aliased = ALIASES[token] ?? token;
    if (STOP_WORDS.has(aliased)) continue;
    const roman = ROMAN[aliased];
    if (roman) { tokens.push(roman); continue; }
    // «ns3» → ns 3, «t4» → t 4, «dx1» → dx 1 — чтобы «NS-3», «NS III» и «NS3» сошлись.
    for (const part of aliased.match(/[a-zа-я]+|\d+/g) ?? []) tokens.push(ROMAN[part] ?? part);
  }
  // «ATF CVTF NS-3»: у поставщика ATF — рубрика, а не название. Класс жидкости решает вязкость.
  if (tokens.includes("cvtf") || tokens.includes("cvt") || tokens.includes("dctf")) return tokens.filter((token) => token !== "atf");
  return tokens;
}

const FLUID_CLASSES = new Set(["ATF", "CVT", "CVTF", "DCTF", "PSF", "CHF", "DOT-4", "DOT-3", "DOT-5", "EV AXLE", "FLUSH"]);
function viscosityClass(value: string): string {
  const normalized = normalizeViscosity(value);
  if (!normalized) return "";
  if (/^\d{1,2}W-\d{2,3}$/.test(normalized)) return `SAE:${normalized}`;
  // «DOT 4», «DOT4», «DOT-4» — один класс: тип тормозной в каталоге набирают по-разному.
  const dot = /^DOT-?([345](?:\.1)?)$/.exec(normalized);
  if (dot) return `DOT-${dot[1]}`;
  if (normalized.startsWith("CVT")) return "CVT";
  if (normalized.startsWith("ATF") || normalized.startsWith("DEXRON")) return "ATF";
  if (normalized.startsWith("DCT")) return "DCTF";
  if (FLUID_CLASSES.has(normalized)) return normalized;
  return normalized;
}
/** Вязкости совместимы: обе SAE и равны, либо один класс жидкости, либо одна из них не распознана. */
function viscosityCompatible(left: string, right: string): boolean {
  const a = viscosityClass(left), b = viscosityClass(right);
  if (!a || !b) return true;
  return a === b;
}

/**
 * Точное совпадение — те же смысловые токены имени И совместимая известная
 * вязкость («CWORKS SUPERIA MOTOR OIL 5W-30 SP/CF» = «CWORKS SUPERIA 5W-30»).
 * Похоже — одно название внутри другого или большая общая часть токенов.
 * Без распознанной вязкости точного совпадения нет: у одного имени бывает и
 * 5W-30, и 5W-40, угадывать нельзя — только подсказка.
 */
export function matchCatalog(name: string, viscosity: string, catalog: CatalogRow[]): { product: CatalogRow | null; match: InvoiceLine["match"] } {
  const wantedViscosity = normalizeViscosity(viscosity);
  const wanted = coreTokens(name);
  const wantedSet = new Set(wanted);
  const wantedSlug = wanted.join("");
  if (!wantedSlug) return { product: null, match: "none" };
  let best: { product: CatalogRow; score: number } | null = null;
  for (const product of catalog) {
    if (!viscosityCompatible(wantedViscosity, product.viscosity)) continue;
    const productTokens = coreTokens(product.name);
    const productSlug = productTokens.join("");
    if (!productSlug) continue;
    const productViscosity = normalizeViscosity(product.viscosity);
    const sameKnownViscosity = Boolean(wantedViscosity) && Boolean(productViscosity) && viscosityClass(wantedViscosity) === viscosityClass(productViscosity);
    if (productSlug === wantedSlug) {
      if (sameKnownViscosity) return { product, match: "exact" };
      // Имя то же, вязкость неизвестна — только подсказка, и самая сильная.
      if (!best || best.score < 1.5) best = { product, score: 1.5 };
      continue;
    }
    // Опечатка в одном знаке («Torthynth» против «Torsynth») — то же слово:
    // накладные набирают руками, а фото читает OCR.
    const shared = productTokens.filter((token) => wantedSet.has(token) || wanted.some((candidate) => nearlySameToken(token, candidate))).length;
    if (shared === 0) continue;
    // Одно название внутри другого («M2 Unique» внутри «M2 Unique FS») — почти
    // наверняка оно, но линейки различаются суффиксом: показываем как «похоже».
    const contained = (productSlug.length >= 6 && wantedSlug.includes(productSlug)) || (wantedSlug.length >= 6 && productSlug.includes(wantedSlug));
    const jaccard = shared / new Set([...productTokens, ...wanted]).size;
    // Общих слов должно быть больше половины — «XTG-N» и «XTG PLUS» делят
    // только «XTG», это не похоже, это другое масло.
    if (!contained && jaccard < 0.6) continue;
    const score = (contained ? 0.9 : jaccard) + (sameKnownViscosity ? 0.3 : 0);
    if (!best || score > best.score) best = { product, score };
  }
  if (best && best.score >= 0.7) return { product: best.product, match: "fuzzy" };
  return { product: null, match: "none" };
}

// ---------------------------------------------------------------------------
// Итог
// ---------------------------------------------------------------------------

/** Слова тары и рубрик, которые в накладной стоят перед брендом. */
const PACKAGE_WORDS = new Set(["bottle", "can", "drum", "canister", "jerrycan", "pail", "bucket", "barrel", "бутылка", "флакон", "канистра", "бочка", "ведро", "антифриз", "antifreeze", "coolant", "тосол", "жидкость", "fluid", "смазка", "grease", "масло", "oil"]);

/** Первое «брендовое» слово названия: буквы, от трёх знаков, не тара и не рубрика. */
function brandToken(value: string): string {
  return coreTokens(value).find((token) => /^[a-zа-я]{3,}$/.test(token) && !PACKAGE_WORDS.has(token)) ?? "";
}

/**
 * Разные бренды: у каждого имени свой бренд-токен, и ни один не встречается в
 * другом имени. Без бренда у одной из сторон сомнения нет — не мешаем сверке.
 */
export function brandMismatch(rawName: string, candidate: string): boolean {
  const left = brandToken(rawName), right = brandToken(candidate);
  if (!left || !right || left === right || nearlySameToken(left, right)) return false;
  // «Лукойл» и «Lukoil» — один бренд в разных алфавитах: сомнения нет, сверку не трогаем.
  const script = (token: string) => (/[а-я]/.test(token) ? "cyr" : "lat");
  if (script(left) !== script(right)) return false;
  const leftTokens = coreTokens(rawName), rightTokens = coreTokens(candidate);
  const contains = (tokens: string[], token: string) => tokens.some((item) => item === token || nearlySameToken(item, token));
  return !contains(rightTokens, left) && !contains(leftTokens, right);
}

const PART_SHELF_LABEL: Partial<Record<InvoiceLine["partCategory"], string>> = {
  oil: "Фильтр масляный", air: "Фильтр воздушный", cabin: "Фильтр салонный", fuel: "Фильтр топливный", transmission: "Фильтр АКПП",
};
/** Общие слова строки «SPH 4025 Масляные фильтры» / «STG 1058 АКПП» — их заменяет подпись категории. */
const GENERIC_PART_WORDS = /(?<![a-zа-яё])(?:масляные|масляный|масляного|воздушные|воздушный|салонные|салонный|угольные|угольный|топливные|топливный|фильтры|фильтр|filters?|oil|air|cabin|fuel|transmission|trasmission|transmision|акпп|кпп|коробки|коробка)(?![a-zа-яё])/gi;
/** «(60шт)», «(100 шт)» — сколько штук в коробке у поставщика, не про деталь: с полки убираем. */
const BOX_COUNT = /\(\s*\d+\s*шт\.?\s*\)/gi;

/** Где в строке кончается артикул поставщика: «SPB BYD DM-I | Воздушные фильтры». */
const PART_KIND_PHRASE = /(?<![a-zа-яё])(?:(?:масляные|масляный|воздушные|воздушный|салонные|салонный|угольные|угольный|топливные|топливный)\s+)?(?:фильтры|фильтр|акпп)(?![a-zа-яё])/i;
/** Серия, по которой поставщик EXAMPLETRADE делит фильтры (два примера). */
const KNOWN_PART_SERIES: Record<string, InvoiceLine["partCategory"]> = { SPA: "cabin", SPAK: "cabin", SPB: "air", SPH: "oil", SPK: "oil", SPM: "oil", STG: "transmission" };
const PART_CATEGORY_WORD: Partial<Record<InvoiceLine["partCategory"], string>> = {
  oil: "масляный фильтр", air: "воздушный фильтр", cabin: "салонный фильтр", fuel: "топливный фильтр", transmission: "фильтр АКПП",
};
const NO_SKU_WARNING = "артикул не распознан — впишите его, по нему деталь будут искать при приёмке";

/** Серия в начале строки: «SPB 003 …» → «SPB». Бренд словом («Фильтр …») — не серия. */
function seriesOf(rawName: string): string {
  return /^([A-Z]{2,5})(?![A-Za-z])/.exec(latinLookalikes(rawName).trim().toUpperCase())?.[1] ?? "";
}

/** Артикул без цифр серии — всё до «… фильтры», без скобок: «SPB LI789 (Lixiang SPB 2514)» → «SPB LI789». */
function headSku(rawName: string, series: string): string {
  const text = latinLookalikes(rawName);
  const at = text.search(PART_KIND_PHRASE);
  const head = (at >= 0 ? text.slice(0, at) : text).replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim().toUpperCase();
  return head && head !== series && head.length <= 32 && head.startsWith(series) ? head : "";
}

const skuKey = (sku: string) => sku.toUpperCase().replace(/[\s-]+/g, "");

function groupPartsBySku(lines: readonly InvoiceLine[]): InvoiceLine[][] {
  const bySku = new Map<string, InvoiceLine[]>();
  for (const line of lines) {
    if (line.lineType !== "part" || !line.sku) continue;
    const key = skuKey(line.sku);
    bySku.set(key, [...(bySku.get(key) ?? []), line]);
  }
  return [...bySku.values()].filter((group) => group.length > 1);
}

/**
 * Один артикул у двух строк накладной (№ 4398: «SPB 158 T2 TIGGO2» и «SPB 158
 * TIGGO2 (8016)» по 1 275 ₸; «SPA 1284 H …» по 765 ₸ и «SPA 1284» по 646 ₸):
 * - цены разные, а в начале строки у одной свой артикул («SPA 1284 H») —
 *   это разные детали, у каждой свой артикул;
 * - цена и категория одни — одна деталь двумя строками: штуки сложены в одну
 *   строку, сумма накладной не меняется;
 * - иначе — предупреждение: склад слил бы их в одну позицию, решает менеджер.
 */
function resolveSkuClashes(lines: InvoiceLine[]): { lines: InvoiceLine[]; clashing: Set<InvoiceLine> } {
  let current = [...lines];
  for (const group of groupPartsBySku(current)) {
    if (new Set(group.map((line) => line.unitPriceKzt)).size < 2) continue;
    const heads = group.map((line) => headSku(line.rawName, seriesOf(line.rawName)));
    for (const [position, line] of group.entries()) {
      const head = heads[position];
      if (!head || skuKey(head) === skuKey(line.sku) || heads.filter((other) => other && skuKey(other) === skuKey(head)).length > 1) continue;
      const renamed = { ...line, sku: head, name: partShelfName(latinLookalikes(line.rawName), head, line.partCategory) };
      current = current.map((item) => (item === line ? renamed : item));
    }
  }
  const absorbed = new Set<InvoiceLine>();
  const replaced = new Map<InvoiceLine, InvoiceLine>();
  const clashing = new Set<InvoiceLine>();
  for (const group of groupPartsBySku(current)) {
    const sameDetail = new Set(group.map((line) => line.unitPriceKzt)).size === 1 && new Set(group.map((line) => line.partCategory)).size === 1;
    if (!sameDetail) { group.forEach((line) => clashing.add(line)); continue; }
    const [first, ...rest] = group;
    const totals = group.map((line) => line.lineTotalKzt);
    replaced.set(first, {
      ...first,
      quantity: group.reduce((sum, line) => sum + line.quantity, 0),
      lineTotalKzt: totals.every((total) => total !== null) ? totals.reduce((sum, total) => sum + (total ?? 0), 0) : null,
      warnings: [...new Set([...group.flatMap((line) => line.warnings),
        `в накладной ${group.length} строками с одним артикулом и ценой — одна деталь, штуки сложены (${group.map((line) => `«${line.rawName}» ${line.quantity} шт`).join(" + ")})`])],
    });
    rest.forEach((line) => absorbed.add(line));
  }
  const result = current.filter((line) => !absorbed.has(line)).map((line) => replaced.get(line) ?? line);
  return { lines: result, clashing };
}

/**
 * Контекст всей накладной для деталей (05.11.2026, накладная № 4398 на 320
 * фильтров):
 * - «SPA 104» без слов — салонный, если остальные «SPA …» в этой накладной
 *   салонные (или по известной серии поставщика);
 * - «SPB BYD DM-I», «SPA LI789 (Lixiang)» — артикул без цифр серии, раньше
 *   оставался пустым или выхватывался из середины, и воздушный SPB LI789 с
 *   салонным SPA LI789 получали один артикул — на складе слились бы в одну
 *   позицию. Теперь артикул — серия с моделью до «… фильтры»;
 * - один артикул у разных строк — предупреждение, а не тихое слияние.
 */
function applyDocumentPartContext(lines: InvoiceLine[]): InvoiceLine[] {
  const parts = lines.filter((line) => line.lineType === "part");
  if (!parts.length) return lines;
  // Серия — приставка, с которой у строк этой накладной начинается артикул.
  const seriesCount = new Map<string, number>();
  const seriesCategories = new Map<string, Map<InvoiceLine["partCategory"], number>>();
  for (const line of parts) {
    const series = seriesOf(line.rawName);
    if (!series || !line.sku.toUpperCase().startsWith(series)) continue;
    seriesCount.set(series, (seriesCount.get(series) ?? 0) + 1);
    if (line.partCategory === "other") continue;
    const counts = seriesCategories.get(series) ?? new Map<InvoiceLine["partCategory"], number>();
    counts.set(line.partCategory, (counts.get(line.partCategory) ?? 0) + 1);
    seriesCategories.set(series, counts);
  }
  const categoryOfSeries = (series: string): InvoiceLine["partCategory"] | null => {
    const counts = [...(seriesCategories.get(series) ?? new Map()).entries()].sort((left, right) => right[1] - left[1]);
    return counts[0]?.[0] ?? KNOWN_PART_SERIES[series] ?? null;
  };
  const refined = lines.map((line) => {
    if (line.lineType !== "part") return line;
    const series = seriesOf(line.rawName);
    if (!series || ((seriesCount.get(series) ?? 0) < 2 && !KNOWN_PART_SERIES[series])) return line;
    let { sku, partCategory, name } = line;
    let warnings = line.warnings;
    if (!sku.toUpperCase().startsWith(series)) {
      const head = headSku(line.rawName, series);
      if (head) {
        sku = head;
        warnings = warnings.filter((warning) => warning !== NO_SKU_WARNING);
      }
    }
    if (partCategory === "other" && bareSku(line.rawName)) {
      const guessed = categoryOfSeries(series);
      if (guessed) {
        partCategory = guessed;
        warnings = [...warnings, `в строке только артикул — по остальным «${series} …» этой накладной это ${PART_CATEGORY_WORD[guessed] ?? "та же деталь"}, проверьте`];
      }
    }
    if (sku === line.sku && partCategory === line.partCategory) return line;
    name = partCategory === line.partCategory
      ? partShelfName(latinLookalikes(line.rawName), sku, partCategory)
      : PART_SHELF_LABEL[partCategory] ?? line.rawName;
    return { ...line, sku, partCategory, name, warnings };
  });
  // Прокладка к фильтру коробки (Example Parts: «TG21001K Gasket» к «TF21001K
  // trasmission filter») — номер тот же, буквы серии другие. На полке — «Прокладка
  // фильтра АКПП (к TF21001K)», чтобы механик брал их парой.
  const tail = (sku: string) => skuKey(sku).replace(/^[A-Z]+/, "");
  const transmissionBySku = new Map<string, string>();
  for (const line of refined) {
    if (line.lineType === "part" && line.partCategory === "transmission" && tail(line.sku).length >= 3) transmissionBySku.set(tail(line.sku), line.sku);
  }
  const withGaskets = refined.map((line) => {
    if (line.lineType !== "part" || !GASKET_PART.test(line.rawName.trim())) return line;
    const pair = line.sku ? transmissionBySku.get(tail(line.sku)) : undefined;
    const skuPattern = line.sku ? new RegExp(line.sku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*"), "i") : /$^/;
    const plain = latinLookalikes(line.rawName).replace(skuPattern, " ").replace(BOX_COUNT, " ").replace(/\s+/g, " ").trim();
    return { ...line, name: pair ? `Прокладка фильтра АКПП (к ${pair})` : plain || line.name };
  });
  const { lines: deduped, clashing } = resolveSkuClashes(withGaskets);
  return deduped.map((line) => {
    if (clashing.has(line)) {
      return { ...line, warnings: [...line.warnings, `артикул «${line.sku}» стоит и у другой строки этой накладной — на складе они сольются в одну позицию; поправьте артикул, если это разные детали`] };
    }
    if (line.lineType === "part" && line.partCategory === "other" && bareSku(line.rawName)) {
      return { ...line, warnings: [...line.warnings, "в строке только артикул — впишите, что это за деталь"] };
    }
    return line;
  });
}

/**
 * Название на полке: «Фильтр масляный (SH 4808)» вместо «SPH 4108 Масляные
 * фильтры (SH 4808)». Артикул и так в своей колонке, а общие слова у всех
 * девяноста строк одни — по ним полку не различить. Аналоги в скобках и
 * бренд остаются: по ним ищут.
 */
function partShelfName(name: string, sku: string, category: InvoiceLine["partCategory"]): string {
  const label = PART_SHELF_LABEL[category];
  if (!label) return name;
  const withoutSku = sku ? name.replace(new RegExp(sku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*"), "i"), " ") : name;
  if (!GENERIC_PART_WORDS.test(withoutSku)) return name;
  GENERIC_PART_WORDS.lastIndex = 0;
  const rest = withoutSku.replace(GENERIC_PART_WORDS, " ").replace(BOX_COUNT, " ").replace(/\(\s*\)/g, " ").replace(/\s+/g, " ").trim();
  return rest ? `${label} ${rest}` : label;
}

function toLine(entry: NonNullable<AiInvoiceAnswer["lines"]>[number], catalog: CatalogRow[]): InvoiceLine | null {
  const rawName = String(entry.rawName ?? entry.name ?? "").trim();
  const name = String(entry.name ?? rawName).trim();
  if (!name) return null;
  // Класс жидкости из вязкости модели или из названия: «ATF WS» → ATF, «CVTF» → CVT.
  const declared = normalizeViscosity(String(entry.viscosity ?? ""));
  const viscosity = /^\d{1,2}W-\d{2,3}$/.test(declared) ? declared : (detectViscosity(`${rawName} ${declared}`) || declared);
  const unitLiters = toNumber(entry.unitLiters);
  const quantity = Math.max(1, Math.round(toNumber(entry.quantity) ?? 1));
  const declaredUnitPrice = toNumber(entry.unitPriceKzt);
  const totalKzt = toNumber(entry.totalKzt);
  const unitMl = unitLiters && unitLiters > 0 ? Math.round(unitLiters * 1000) : 0;
  // Скидка: правила отдают цену со скидкой и цену до неё; модель — либо то же,
  // либо сумму по строке меньше, чем цена × штуки (тогда скидка — разница).
  let listUnitPriceKzt = toNumber(entry.listUnitPriceKzt);
  let discountKzt = toNumber(entry.discountKzt);
  const warnings: string[] = [];
  const ruleWarning = (entry as { warning?: string }).warning;
  if (ruleWarning) warnings.push(ruleWarning);
  // Цена «0» при известном итоге — это отсутствие цены, а не бесплатное масло.
  const declaredPrice = declaredUnitPrice && declaredUnitPrice > 0 ? declaredUnitPrice : null;
  let perUnit = declaredPrice ?? (totalKzt && quantity ? totalKzt / quantity : null);
  // Ответ модели сверяется с итогом строки — правила сами разбирают колонки и
  // сюда приходят согласованными. Не все поставщики печатают цену за штуку, а
  // модель путает колонки; итог строки — то, что заплатили. Если цена × штуки
  // с ним не сходится, цена за штуку = итог ÷ штуки: меньше цены — это скидка
  // (цена до скидки и скидка запоминаются), больше — модель взяла за цену
  // чужую колонку (у Emba — скидку за штуку, итог был в 4 раза больше).
  // На порядок больше или меньше — чужая колонка у итога (итог документа, НДС):
  // цену не трогаем, предупреждаем.
  const fromRules = (entry as { source?: string }).source === "rules";
  if (!fromRules && declaredPrice !== null && totalKzt !== null && totalKzt > 0 && quantity > 0) {
    const expected = declaredPrice * quantity;
    if (Math.abs(expected - totalKzt) > Math.max(1, totalKzt * 0.01)) {
      const fromTotal = totalKzt / quantity;
      if (totalKzt >= expected * 0.1 && totalKzt <= expected * 10) {
        if (totalKzt < expected) {
          if (listUnitPriceKzt === null) { listUnitPriceKzt = declaredPrice; discountKzt = discountKzt ?? Math.round((expected - totalKzt) * 100) / 100; }
        } else {
          warnings.push(`цена за штуку взята от итога строки: ${Math.round(totalKzt).toLocaleString("ru-KZ")} ₸ ÷ ${quantity} шт = ${Math.round(fromTotal).toLocaleString("ru-KZ")} ₸ (в колонке «Цена» было ${Math.round(declaredPrice).toLocaleString("ru-KZ")} ₸)`);
        }
        perUnit = fromTotal;
      } else {
        warnings.push(`итог строки ${Math.round(totalKzt).toLocaleString("ru-KZ")} ₸ не сходится с ценой ${Math.round(declaredPrice).toLocaleString("ru-KZ")} ₸ × ${quantity} шт — сверьте закупку с накладной`);
      }
    }
  }
  const discountPerUnitKzt = discountKzt !== null && quantity > 0 ? Math.round(discountKzt / quantity) : null;
  const costPerLiterKzt = perUnit && unitMl > 0 ? Math.round(perUnit / (unitMl / 1000)) : null;
  const lineTotalKzt = perUnit !== null ? Math.round(perUnit * quantity) : null;
  if (listUnitPriceKzt !== null && perUnit !== null && listUnitPriceKzt > perUnit) {
    warnings.push(`скидка поставщика ${Math.round(listUnitPriceKzt - perUnit).toLocaleString("ru-KZ")} ₸/шт учтена: закупка ${Math.round(perUnit).toLocaleString("ru-KZ")} ₸ вместо ${Math.round(listUnitPriceKzt).toLocaleString("ru-KZ")} ₸ по колонке «Цена»`);
  }
  // Деталь, а не жидкость: нет литров и класса жидкости, есть «шт» и слово-признак или артикул.
  const looksLikePart = !unitMl && !viscosity && (PART_WORDS.test(rawName) || gearboxPart(rawName) || bareSku(rawName) || Boolean((entry as { isPart?: boolean }).isPart));
  if (looksLikePart) {
    // Артикул — как напечатан («W 712/95»); склад запчастей сам приводит его к ключу («W-712/95»).
    const partText = latinLookalikes(rawName);
    const sku = SKU_IN_NAME.exec(partText.toUpperCase())?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    const partCategory = guessPartCategory(rawName);
    if (perUnit === null) warnings.push("цены в накладной нет — закупка останется пустой");
    if (!sku) warnings.push(NO_SKU_WARNING);
    return {
      rawName, name: partShelfName(latinLookalikes(name || rawName), sku, partCategory), viscosity: "", unitMl: 0, quantity, unitPriceKzt: perUnit === null ? null : Math.round(perUnit), costPerLiterKzt: null, lineTotalKzt,
      listUnitPriceKzt: listUnitPriceKzt === null ? null : Math.round(listUnitPriceKzt), discountPerUnitKzt,
      kind: "canister", productId: null, productName: null, match: "none", suggestedProductId: null, suggestedProductName: null,
      nonOil: false, lineType: "part", category: "oil", sku, partCategory, warnings,
    };
  }
  const category = guessProductCategory(rawName);
  const nonOil = category !== "oil";
  // У антифриза и тормозной вязкости нет — есть тип, он угадывается по названию.
  const spec = viscosity || (nonOil ? guessFluidType(rawName, category) : "");
  if (!unitMl) warnings.push("объём тары не распознан — впишите литры");
  if (perUnit === null) warnings.push("цены в накладной нет — закупка останется пустой");
  if (!spec) warnings.push("вязкость не распознана");
  if (nonOil) warnings.push(`это ${category === "antifreeze" ? "антифриз" : category === "brake_fluid" ? "тормозная жидкость" : category === "psf" ? "жидкость ГУР" : "не масло"} — примется на склад жидкостей со своей категорией, тип вместо вязкости`);
  // Модели показывают каталог, чтобы она писала имена как у нас, — и она
  // подставляет чужой бренд: «KRAFT 5W30» приходил как «Divinol Syntholight C2»
  // с точным совпадением. Бренд из строки накладной решает: чужой — новая позиция.
  // Сверка по строке накладной — опорная: если она приводит к тому же продукту,
  // что и имя модели, бренд не чужой (опечатки и переводы matchCatalog терпит сам).
  const invoiceName = cleanName(rawName, viscosity) || rawName;
  const fromInvoice = matchCatalog(invoiceName, spec, catalog);
  const byAiName = matchCatalog(name, spec, catalog);
  const sameProduct = Boolean(byAiName.product) && byAiName.product?.id === fromInvoice.product?.id;
  const foreignName = !sameProduct && brandMismatch(rawName, name);
  const catalogName = foreignName ? invoiceName : name;
  const matched = foreignName ? fromInvoice : byAiName;
  const foreignProduct = Boolean(matched.product) && matched.product?.id !== fromInvoice.product?.id && brandMismatch(rawName, matched.product!.name);
  const product = foreignProduct ? null : matched.product;
  const match: InvoiceLine["match"] = foreignProduct ? "none" : matched.match;
  if (foreignName || foreignProduct) warnings.push(`бренд в накладной — «${rawName}», в подсказке был чужой (${foreignName ? name : matched.product!.name}); оставлено как в накладной`);
  if (match === "fuzzy") warnings.push(`похоже на «${product!.name} ${product!.viscosity}» — подтвердите или выберите другое`);
  if (match === "none") warnings.push("в каталоге такого масла нет — заведём новое");
  // «Похоже» не предвыбирает масло: менеджер подтверждает подсказку кнопкой.
  const chosen = match === "exact" ? product : null;
  return {
    rawName, name: catalogName, viscosity: spec, unitMl, quantity, unitPriceKzt: perUnit === null ? null : Math.round(perUnit), costPerLiterKzt, lineTotalKzt,
    listUnitPriceKzt: listUnitPriceKzt === null ? null : Math.round(listUnitPriceKzt), discountPerUnitKzt,
    kind: unitMl > 0 ? containerKindByVolume(unitMl) : "canister",
    productId: chosen?.id ?? null, productName: chosen ? `${chosen.name} ${chosen.viscosity}`.trim() : null, match,
    suggestedProductId: match === "fuzzy" ? product?.id ?? null : null,
    suggestedProductName: match === "fuzzy" && product ? `${product.name} ${product.viscosity}`.trim() : null,
    nonOil, lineType: "fluid", category, sku: "", partCategory: "other",
    warnings,
  };
}

/**
 * Отпечаток накладной: поставщик, номер и позиции (название, вязкость, тара,
 * штуки). Без номера код тары строился из даты — вторая накладная за день
 * давала ложный «код занят», а та же накладная через день принималась второй
 * раз незаметно. По отпечатку приём узнаёт «такую уже принимали».
 */
export function invoiceFingerprint(input: { supplier: string; documentNumber: string; lines: ReadonlyArray<{ name: string; viscosity: string; unitMl: number; quantity: number }> }): string {
  const parts = [
    normalizeName(input.supplier), input.documentNumber.trim().toLowerCase(),
    ...[...input.lines].map((line) => `${normalizeName(line.name)}|${normalizeViscosity(line.viscosity)}|${line.unitMl}|${line.quantity}`).sort(),
  ];
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
}

/** Для тестов: строка разбора → строка черновика со сверкой по каталогу. */
export function toLineForTest(entry: RuleLine, catalog: CatalogRow[]): InvoiceLine {
  const line = toLine(entry, catalog);
  if (!line) throw new Error("строка без названия");
  return line;
}

export async function parseInvoice(db: CrmDatabase, data: Uint8Array, contentType: string, deadlineAt: number): Promise<InvoiceDraft> {
  const extraction = await extractInvoiceText(data, contentType, deadlineAt);
  const text = extraction.text.trim();
  const catalog = await db.prepare("SELECT id, name, viscosity FROM products ORDER BY name").all<CatalogRow>();
  const warnings = [...extraction.warnings];
  if (text.length < 20) {
    return { supplier: "", documentNumber: "", documentDate: "", lines: [], source: extraction.source, textConfidence: extraction.confidence, parsedBy: "rules", warnings: [...warnings, "В файле не нашлось текста: если это фото — снимите ровнее и при свете, либо пришлите PDF от поставщика."], textChars: text.length, documentTotalKzt: null, linesTotalKzt: null, servicesTotalKzt: 0 };
  }
  let answer: AiInvoiceAnswer | null = null;
  let parsedBy: InvoiceDraft["parsedBy"] = "rules";
  // Excel-накладная разложена по ячейкам: правила читают её точно, а модель
  // настроена на масла и на фильтрах только путает колонки.
  if (extraction.source !== "xlsx" && process.env.OPENROUTER_API_KEY?.trim() && Date.now() < deadlineAt - 3_000) {
    const catalogNames = [...new Set(catalog.map((row) => `${row.name} ${row.viscosity}`.trim()))];
    const raw = await askOpenRouter(buildPrompt(text, catalogNames), { model: MODEL, timeoutMs: Math.min(REQUEST_TIMEOUT_MS, Math.max(5_000, deadlineAt - Date.now() - 1_000)), logTag: "ии-накладная", maxTokens: 16_000 });
    answer = raw ? parseJsonObject<AiInvoiceAnswer>(raw) : null;
    if (answer?.lines?.length) parsedBy = "ai";
    else warnings.push("Модель не разобрала накладную — позиции найдены по правилам, проверьте внимательнее.");
  }
  const byRules = parseInvoiceByRules(text);
  if (!answer?.lines?.length) answer = byRules;
  else if (byRules.lines.length > (answer.lines?.length ?? 0) + 2) {
    // Модель вернула заметно меньше строк, чем нашли правила: обрезала ответ
    // или прочитала одну накладную из двух. Недостающие строки — из правил, а
    // шапку (поставщик, номер) берём откуда полнее.
    // Пропуски ищутся той же сшивкой, что и деньги: по имени как есть, без кодов
    // номенклатуры, по вхождению — иначе «KRAFT 5W30 4L» модели и «НФ-00000001
    // KRAFT 5W30 4L» правил считались разными строками, и позиция приходила дважды.
    const paired = new Set(pairAiLinesWithRules(answer.lines ?? [], byRules.lines).values());
    const missing = byRules.lines.filter((line) => !paired.has(line));
    answer = {
      supplier: answer.supplier || byRules.supplier, documentNumber: answer.documentNumber || byRules.documentNumber, documentDate: answer.documentDate || byRules.documentDate,
      lines: [...(answer.lines ?? []), ...missing],
    };
    warnings.push(`Модель прочитала не всё: ${missing.length} ${missing.length === 1 ? "позиция добавлена" : "позиций добавлено"} по правилам — проверьте их внимательнее.`);
  }
  // Деньги — из правил, когда им есть основание верить (скидка по колонкам,
  // сумма строк сошлась с «Итого», у модели цена × штуки не сходится с её
  // суммой): модель видит тот же текст, но колонку скидки в тенге принимает за
  // цену, а «Сумму без скидки» — за сумму. Строки сшиваются по имени без кодов.
  if (parsedBy === "ai" && byRules.lines.length) answer = mergeMoneyFromRules(answer, byRules);
  const lines = applyDocumentPartContext((answer.lines ?? []).map((entry) => toLine(entry, catalog)).filter((line): line is InvoiceLine => line !== null));
  if (!lines.length) warnings.push("Позиций с маслом в тексте не нашлось — заведите приход руками.");
  // Сверка с «Итого» накладной: расхождение значит, что чьи-то деньги прочитаны
  // не из той колонки, — менеджер видит это до прихода, а не по сумме склада.
  const documentTotalKzt = byRules.documentTotalKzt;
  const knownTotals = lines.filter((line) => line.lineTotalKzt !== null);
  const linesTotalKzt = knownTotals.length ? knownTotals.reduce((sum, line) => sum + (line.lineTotalKzt ?? 0), 0) : null;
  if (documentTotalKzt !== null && linesTotalKzt !== null && knownTotals.length === lines.length
    && Math.abs(linesTotalKzt - documentTotalKzt) > totalTolerance({ lines: lines.length })) {
    warnings.push(`Сумма строк ${Math.round(linesTotalKzt).toLocaleString("ru-KZ")} ₸ не сходится с итогом накладной ${Math.round(documentTotalKzt).toLocaleString("ru-KZ")} ₸${byRules.servicesTotalKzt ? ` (без доставки/услуг ${Math.round(byRules.servicesTotalKzt).toLocaleString("ru-KZ")} ₸)` : ""} — проверьте закупку по строкам: закупка за литр = итог строки ÷ (штук × литров).`);
  }
  return {
    supplier: String(answer.supplier ?? "").trim(),
    documentNumber: String(answer.documentNumber ?? "").trim(),
    documentDate: String(answer.documentDate ?? "").trim(),
    lines, source: extraction.source, textConfidence: extraction.confidence, parsedBy, warnings, textChars: text.length,
    documentTotalKzt, linesTotalKzt, servicesTotalKzt: byRules.servicesTotalKzt,
  };
}
