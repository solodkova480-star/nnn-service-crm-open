/**
 * Минимальный писатель .xlsx: несколько листов, шапка, ширина колонок,
 * закреплённая шапка с автофильтром, денежный / литровый / датовый форматы.
 *
 * Библиотеку под это не тянем: книга для бухгалтера — это таблицы с числами
 * и текстом, без формул и картинок. Файл — обычный ZIP из XML-частей Office
 * Open XML; строки пишутся прямо в ячейки (inlineStr), без общей таблицы
 * строк. Excel, LibreOffice и загрузка 1С «из табличного документа» такие
 * файлы открывают.
 *
 * Файл без server-only: чистая сборка байтов, её гоняют тесты.
 */
import { deflateRawSync } from "node:zlib";

export type XlsxKind = "text" | "money" | "litres" | "qty" | "int" | "datetime" | "date";

export type XlsxColumn = { header: string; kind?: XlsxKind; width?: number };

/** Ячейка: строка, число, дата (ISO или Date) или пусто. Тип колонки решает формат. */
export type XlsxValue = string | number | Date | null | undefined;

export type XlsxSheet = {
  /** Имя листа (до 31 символа, без []:*?/\). */
  name: string;
  /** Строки над шапкой: заголовок отчёта, период. Первая — жирная. */
  title?: string[];
  columns: XlsxColumn[];
  rows: XlsxValue[][];
  /** Итоговая строка под таблицей — жирная. */
  totals?: XlsxValue[];
  /** Пояснения под таблицей мелким текстом. */
  notes?: string[];
};

// Индексы стилей в styles.xml (cellXfs) — порядок важен.
const STYLE = { text: 0, header: 1, money: 2, litres: 3, datetime: 4, int: 5, boldText: 6, boldMoney: 7, date: 8, qty: 9, title: 10, boldLitres: 11, boldQty: 12, boldInt: 13 } as const;

const ALMATY_OFFSET_MS = 5 * 60 * 60_000;

/** Буквы колонки Excel: 0 → A, 25 → Z, 26 → AA. */
export function columnLetter(index: number): string {
  let name = "";
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** Метка времени базы → мс. SQLite пишет «YYYY-MM-DD HH:MM:SS» в UTC без зоны. */
export function timestampMs(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  const text = String(value ?? "").trim();
  if (!text) return null;
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(" ", "T") : `${text.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Серийная дата Excel по времени Алматы (UTC+5): 1 = 01.01.1900, дробь — время суток. */
export function excelSerial(value: unknown): number | null {
  const ms = timestampMs(value);
  if (ms === null) return null;
  return (ms + ALMATY_OFFSET_MS) / 86_400_000 + 25_569;
}

function escapeXml(text: string): string {
  return text
    // Управляющие символы XML 1.0 не допускает вовсе — Excel откажется открыть файл.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function textCell(ref: string, text: string, style: number): string {
  return `<c r="${ref}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function numberCell(ref: string, value: number, style: number): string {
  return `<c r="${ref}" s="${style}"><v>${Number.isInteger(value) ? value : Number(value.toFixed(10))}</v></c>`;
}

function cellXml(ref: string, value: XlsxValue, kind: XlsxKind, bold: boolean): string {
  if (value === null || value === undefined || value === "") return "";
  if (kind === "datetime" || kind === "date") {
    const serial = excelSerial(value);
    if (serial === null) return textCell(ref, String(value), bold ? STYLE.boldText : STYLE.text);
    return numberCell(ref, kind === "date" ? Math.floor(serial) : serial, kind === "date" ? STYLE.date : STYLE.datetime);
  }
  if (kind !== "text" && typeof value === "number" && Number.isFinite(value)) {
    const style = kind === "money" ? (bold ? STYLE.boldMoney : STYLE.money)
      : kind === "litres" ? (bold ? STYLE.boldLitres : STYLE.litres)
        : kind === "qty" ? (bold ? STYLE.boldQty : STYLE.qty)
          : bold ? STYLE.boldInt : STYLE.int;
    return numberCell(ref, value, style);
  }
  return textCell(ref, value instanceof Date ? value.toISOString() : String(value), bold ? STYLE.boldText : STYLE.text);
}

function sheetXml(sheet: XlsxSheet): string {
  const rows: string[] = [];
  let rowNumber = 0;
  const pushRow = (cells: string) => { rowNumber += 1; rows.push(`<row r="${rowNumber}">${cells}</row>`); };
  for (const [index, line] of (sheet.title ?? []).entries()) {
    pushRow(textCell(`A${rowNumber + 1}`, line, index === 0 ? STYLE.title : STYLE.text));
  }
  if (sheet.title?.length) pushRow("");
  const headerRow = rowNumber + 1;
  pushRow(sheet.columns.map((column, index) => textCell(`${columnLetter(index)}${headerRow}`, column.header, STYLE.header)).join(""));
  for (const values of sheet.rows) {
    const r = rowNumber + 1;
    pushRow(sheet.columns.map((column, index) => cellXml(`${columnLetter(index)}${r}`, values[index], column.kind ?? "text", false)).join(""));
  }
  const lastDataRow = rowNumber;
  if (sheet.totals) {
    const r = rowNumber + 1;
    pushRow(sheet.columns.map((column, index) => cellXml(`${columnLetter(index)}${r}`, sheet.totals![index], column.kind ?? "text", true)).join(""));
  }
  if (sheet.notes?.length) {
    pushRow("");
    for (const note of sheet.notes) pushRow(textCell(`A${rowNumber + 1}`, note, STYLE.text));
  }
  const lastColumn = columnLetter(Math.max(0, sheet.columns.length - 1));
  const cols = sheet.columns.map((column, index) => {
    const width = column.width ?? (column.kind === "text" || !column.kind ? 18 : column.kind === "datetime" ? 17 : 13);
    return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
  }).join("");
  const filter = sheet.rows.length ? `<autoFilter ref="A${headerRow}:${lastColumn}${lastDataRow}"/>` : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
    + `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    + `<sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${rows.join("")}</sheetData>${filter}</worksheet>`;
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
  + `<numFmts count="5"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="0.000"/>`
  + `<numFmt numFmtId="166" formatCode="dd.mm.yyyy hh:mm"/><numFmt numFmtId="167" formatCode="dd.mm.yyyy"/><numFmt numFmtId="168" formatCode="0.##"/></numFmts>`
  + `<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="13"/><name val="Calibri"/></font></fonts>`
  + `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>`
  + `<fill><patternFill patternType="solid"><fgColor rgb="FFF2ECE2"/><bgColor indexed="64"/></patternFill></fill></fills>`
  + `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color auto="1"/></bottom><diagonal/></border></borders>`
  + `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
  + `<cellXfs count="14">`
  + `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`
  + `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf>`
  + `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
  + `<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
  + `<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
  + `<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
  + `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>`
  + `<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`
  + `<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
  + `<xf numFmtId="168" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`
  + `<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>`
  + `<xf numFmtId="165" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`
  + `<xf numFmtId="168" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`
  + `<xf numFmtId="1" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>`
  + `</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

/** Имя листа по правилам Excel: до 31 символа, без []:*?/\ и без повторов. */
function sheetNames(sheets: XlsxSheet[]): string[] {
  const used = new Set<string>();
  return sheets.map((sheet, index) => {
    let name = sheet.name.replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31) || `Лист${index + 1}`;
    let suffix = 2;
    while (used.has(name.toLowerCase())) name = `${name.slice(0, 28)} ${suffix++}`;
    used.add(name.toLowerCase());
    return name;
  });
}

export function buildXlsx(sheets: XlsxSheet[]): Buffer {
  if (!sheets.length) throw new Error("В книге нет ни одного листа");
  const names = sheetNames(sheets);
  const files: Array<{ name: string; data: string }> = [
    { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
      + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
      + `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
      + sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")
      + `</Types>` },
    { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`
      + names.map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")
      + `</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")
      + `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", data: STYLES_XML },
    ...sheets.map((sheet, index) => ({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheetXml(sheet) })),
  ];
  return zipFiles(files.map((file) => ({ name: file.name, data: Buffer.from(file.data, "utf8") })));
}

/* ---------- ZIP (deflate) ---------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xFFFFFFFF;
  for (let index = 0; index < data.length; index += 1) crc = CRC_TABLE[(crc ^ data[index]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/** ZIP с deflate: книга xlsx и архив сканов накладных. */
export function zipFiles(files: Array<{ name: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  // Дата и время DOS — фиксированные: содержимое книги от них не зависит, а
  // одинаковые данные дают одинаковый файл.
  const dosTime = 0, dosDate = (2026 - 1980) << 9 | 1 << 5 | 1;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const compressed = deflateRawSync(file.data);
    const crc = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034B50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, compressed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014B50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10); entry.writeUInt16LE(dosTime, 12); entry.writeUInt16LE(dosDate, 14); entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20); entry.writeUInt32LE(file.data.length, 24); entry.writeUInt16LE(name.length, 28);
    entry.writeUInt16LE(0, 30); entry.writeUInt16LE(0, 32); entry.writeUInt16LE(0, 34); entry.writeUInt16LE(0, 36);
    entry.writeUInt32LE(0, 38); entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = central.reduce((total, buffer) => total + buffer.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054B50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, ...central, end]);
}
