/**
 * Формирование CSV для выгрузок владельца.
 *
 * Excel и LibreOffice выполняют ячейку, которая начинается с =, +, - или @.
 * Часть значений человек задаёт себе сам (имя при регистрации в приложении,
 * заметка к записи), поэтому «=cmd|'/c …'!A1» или =HYPERLINK(…) попали бы в
 * файл владельца как рабочая формула. Апостроф впереди делает такую ячейку
 * обычным текстом (CWE-1236).
 */
export function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const text = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, "\"\"")}"` : text;
}

export function csv(headers: Array<[string, string]>, rows: Array<Record<string, unknown>>): string {
  const lines = [headers.map(([, label]) => csvCell(label)).join(";")];
  for (const row of rows) lines.push(headers.map(([key]) => csvCell(row[key])).join(";"));
  // BOM — чтобы Excel открыл кириллицу без «кракозябр».
  return `﻿${lines.join("\r\n")}\r\n`;
}
