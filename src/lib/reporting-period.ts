import type { CrmDatabase } from "@/lib/database";

/**
 * Отчёты владельца за период.
 *
 * До сих пор кабинет считал всё «за всё время MVP»: закрыть день, смену или
 * месяц было нечем, а значит нечем было и свести кассу. Здесь общая часть —
 * разбор границ и сравнение дат, одинаковое для SQLite и Postgres.
 *
 * Время в SQLite пишется двумя способами: CURRENT_TIMESTAMP даёт
 * «2026-09-01 03:08:10» через пробел, а код проекта — ISO с «T». При
 * строковом сравнении пробел меньше буквы «T», поэтому границы периода
 * промахиваются мимо половины записей — отсюда нормализация.
 */
export type ReportingPeriod = {
  from: string | null;
  to: string | null;
};

export function parseReportingPeriod(url: URL): ReportingPeriod {
  const normalize = (value: string | null) => {
    if (!value) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  };
  return { from: normalize(url.searchParams.get("from")), to: normalize(url.searchParams.get("to")) };
}

export function timestampExpression(db: CrmDatabase, column: string) {
  return db.dialect === "postgres" ? column : `replace(${column}, ' ', 'T')`;
}

/**
 * Условие «попадает в период» и параметры к нему. Пустой период даёт
 * безусловную истину — отчёт за всё время, как было раньше.
 */
export function periodClause(db: CrmDatabase, column: string, period: ReportingPeriod) {
  const timestamp = timestampExpression(db, column);
  const conditions: string[] = [];
  const params: string[] = [];
  if (period.from) { conditions.push(`${timestamp} >= ?`); params.push(period.from); }
  if (period.to) { conditions.push(`${timestamp} <= ?`); params.push(period.to); }
  return { sql: conditions.length ? conditions.join(" AND ") : "1=1", params };
}
