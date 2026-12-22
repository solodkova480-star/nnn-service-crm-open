import { inflateRawSync } from "node:zlib";

/**
 * Чтение первого листа XLSX без сторонних библиотек (03.11.2026): поставщики
 * шлют накладные Excel-выгрузкой из 1С («Реализация товаров № 4391»), а
 * разбор умел только PDF и фото. XLSX — это ZIP с XML внутри: читаем
 * центральный каталог архива, разжимаем общий словарь строк и лист, собираем
 * значения ячеек по строкам. Формулы не считаем — берём сохранённое значение.
 *
 * Файл без серверных зависимостей Next — его гоняют node-тесты.
 */

export type SheetCell = string | number | null;

/** Файлы ZIP-архива по имени — только то, что нужно для листа. */
function unzip(data: Uint8Array, wanted: (name: string) => boolean): Map<string, Buffer> {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // Конец центрального каталога — в последних 64 КБ (плюс 22 байта записи).
  let end = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65_557); offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { end = offset; break; }
  }
  if (end < 0) throw new Error("это не файл Excel (XLSX)");
  const entries = buffer.readUInt16LE(end + 10);
  let pointer = buffer.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let index = 0; index < entries; index += 1) {
    if (buffer.readUInt32LE(pointer) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(pointer + 10);
    const compressedSize = buffer.readUInt32LE(pointer + 20);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const extraLength = buffer.readUInt16LE(pointer + 30);
    const commentLength = buffer.readUInt16LE(pointer + 32);
    const localOffset = buffer.readUInt32LE(pointer + 42);
    const name = buffer.subarray(pointer + 46, pointer + 46 + nameLength).toString("utf8");
    pointer += 46 + nameLength + extraLength + commentLength;
    if (!wanted(name)) continue;
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(start, start + compressedSize);
    files.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
  }
  return files;
}

const decodeXml = (value: string) => value
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
  .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
  .replace(/&amp;/g, "&");

/** Весь текст узла: у строк с форматированием он разбит на куски <t>. */
const textOf = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((match) => decodeXml(match[1])).join("");

function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/.exec(reference)?.[0] ?? "A";
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

/** Строки первого листа: ячейки по колонкам, пустые — null. */
export function readFirstSheet(data: Uint8Array): SheetCell[][] {
  const files = unzip(data, (name) => name === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  const sheetName = [...files.keys()].filter((name) => name.startsWith("xl/worksheets/"))
    .sort((left, right) => Number(/(\d+)\.xml$/.exec(left)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(right)?.[1] ?? 0))[0];
  if (!sheetName) throw new Error("в файле Excel нет листа");
  const shared = [...(files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((match) => textOf(match[1]));
  const sheet = files.get(sheetName)!.toString("utf8");
  const rows: SheetCell[][] = [];
  for (const rowMatch of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: SheetCell[] = [];
    for (const cell of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attributes = cell[1];
      const body = cell[2] ?? "";
      const reference = /\br="([A-Z]+\d+)"/.exec(attributes)?.[1];
      const type = /\bt="([a-zA-Z]+)"/.exec(attributes)?.[1] ?? "n";
      const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value: SheetCell = null;
      if (type === "s" && raw !== undefined) value = shared[Number(raw)] ?? null;
      else if (type === "inlineStr") value = textOf(body);
      else if (type === "str" || type === "b" || type === "e") value = raw === undefined ? null : decodeXml(raw);
      else if (raw !== undefined && raw.trim() !== "") value = Number.isFinite(Number(raw)) ? Number(raw) : decodeXml(raw);
      if (typeof value === "string" && !value.trim()) value = null;
      const index = reference ? columnIndex(reference) : row.length;
      while (row.length < index) row.push(null);
      row[index] = value;
    }
    rows.push(row);
  }
  return rows;
}

/** «1450» → «1 450,00»: так выглядят деньги в тексте PDF-накладной. */
function moneyText(value: number): string {
  const [whole, fraction] = Math.abs(value).toFixed(2).split(".");
  return `${value < 0 ? "-" : ""}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, " ")},${fraction}`;
}

const UNIT_CELL = /^(?:шт|ед|pcs|л|кг|компл|комплект|пар[аы]?|уп\p{L}*)\.?$/iu;

/**
 * Лист накладной → текст, как его даёт PDF 1С: «1 SPH 4025 Масляные фильтры
 * 2 шт 725,00 1 450,00». Количество — число перед единицей, деньги — числа
 * после неё; итоги («Итого: 270 210,00») — деньгами. Дальше работают те же
 * правила разбора, что и для PDF: номер, поставщик, строки, сверка с итогом.
 */
export function sheetToInvoiceText(rows: readonly SheetCell[][]): string {
  const lines: string[] = [];
  for (const row of rows) {
    // Число, сохранённое текстом («2», «1 450,00»), — тоже число: так пишут
    // иные выгрузки, и без этого количество не узнавалось.
    const cells = row.filter((cell): cell is string | number => cell !== null && String(cell).trim() !== "")
      .map((cell) => typeof cell === "string" && /^-?\d{1,3}(?:[\s\u00a0]?\d{3})*(?:[.,]\d+)?$/.test(cell.trim())
        ? Number(cell.trim().replace(/[\s\u00a0]/g, "").replace(",", ".")) : cell);
    if (!cells.length) continue;
    const unitAt = cells.findIndex((cell) => typeof cell === "string" && UNIT_CELL.test(cell.trim()));
    const quantity = unitAt > 0 ? cells[unitAt - 1] : null;
    const money = unitAt >= 0 ? cells.slice(unitAt + 1).filter((cell): cell is number => typeof cell === "number") : [];
    if (unitAt > 0 && typeof quantity === "number" && money.length) {
      const head = cells.slice(0, unitAt - 1);
      const number = typeof head[0] === "number" && Number.isInteger(head[0]) ? String(head.shift()) : "";
      const title = head.map((cell) => String(cell).replace(/\s+/g, " ").trim()).join(" ");
      lines.push([number, title, String(quantity).replace(".", ","), String(cells[unitAt]).trim(), ...money.map(moneyText)].filter(Boolean).join(" "));
      continue;
    }
    lines.push(cells.map((cell) => typeof cell === "number"
      ? (Number.isInteger(cell) && Math.abs(cell) < 1000 ? String(cell) : moneyText(cell))
      : String(cell).replace(/\s+/g, " ").trim()).join(" "));
  }
  return lines.join("\n");
}
