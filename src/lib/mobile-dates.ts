/**
 * Разбор дат, пришедших из базы.
 *
 * Два диалекта отдают время по-разному: SQLite — строкой ISO, Postgres —
 * готовым объектом Date (колонки timestamptz). Код, который делал
 * `new Date(String(value).replace(" ", "T"))`, на Postgres получал
 * «Mon Sep 14 2026 14:00:00 GMT+0500» → replace бил по первому пробелу →
 * Invalid Date → .toISOString() кидал RangeError, и карточка машины отдавала
 * 500 у каждого клиента, которому уже назначили напоминание.
 */

export function parseDbDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value === null || value === undefined || value === "") return null;
  const text = String(value);
  // Старая форма SQLite «2026-09-14 14:00:00» — без «Z» она читалась бы как
  // местное время и уезжала на пять часов назад.
  const date = new Date(text.includes("T") ? text : `${text.replace(" ", "T")}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Та же дата, но сразу в ISO — формат, который ждут кабинет и приложение. */
export function dbDateIso(value: unknown): string | null {
  return parseDbDate(value)?.toISOString() ?? null;
}
