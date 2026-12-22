/**
 * Деньги за литры внутри SQL-отчёта.
 *
 * Объём в мл и цена литра в тиынах на боевой базе — обычный integer (int4,
 * потолок 2 147 483 647). Их произведение Postgres считает в том же int4 и
 * падает с «integer out of range» (код 22003) ещё до деления на 1000: 13 л по
 * 2 465 ₸ — это 13 000 × 246 500 = 3,2 млрд. Одна такая продажа роняла весь
 * блок сводки владельца, и из выручки молча выпадали все продажи со склада.
 * SQLite считает в int64 и этого не замечает — поэтому на разработке всё
 * сходилось, а на бою нет.
 *
 * Один множитель приводится к bigint до умножения: bigint × int даёт bigint,
 * деление на 1000.0 — уже numeric. Запись одинаково работает в Postgres и в
 * SQLite, поэтому живёт в одном месте, а не повторяется в каждом запросе.
 */
export function litresCostSql(millilitres: string, perLiterTiyn: string): string {
  return `CAST(${millilitres} AS BIGINT) * ${perLiterTiyn} / 1000.0`;
}

/**
 * Коды заминки базы, которую лечит повтор: занятая строка (55P03), запрос
 * снят по таймауту (57014), взаимная блокировка (40P01), нет свободных
 * соединений (53300), база перезапускается (57P01–57P03), класс 08 — обрыв
 * соединения; плюс коды драйвера postgres.js, сети и SQLite «база занята».
 */
const DATABASE_HICCUP_CODES = new Set([
  "55P03", "57014", "40P01", "40001", "53300", "57P01", "57P02", "57P03",
  "CONNECTION_DESTROYED", "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECT_TIMEOUT",
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "SQLITE_BUSY", "SQLITE_LOCKED",
]);

/**
 * Заминка базы, а не поломка: повтор через минуту посчитает.
 *
 * Модуль без импортов (его читают тесты напрямую), поэтому свой класс
 * DatabaseUnavailableError узнаётся по имени, а не через instanceof.
 */
export function isDatabaseHiccup(error: unknown): boolean {
  if (error instanceof Error && error.name === "DatabaseUnavailableError") return true;
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  if (DATABASE_HICCUP_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code)) return true;
  if (code) return false;
  // Без кода — только наши и драйверные тексты про связь с базой.
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /база данных не ответила|connection (?:terminated|closed|ended|refused|reset)|socket hang up|database is locked/i.test(message);
}

/**
 * Сбой расчёта, а не заминка базы: повтор его не вылечит, чинит разработчик.
 *
 * Раньше сюда попадал только класс 22 (переполнение 22003, деление на ноль
 * 22012, кривое приведение), а всё прочее экран называл «База не ответила —
 * нажмите «Обновить»». Под это попадали и ошибки схемы и запроса: нет колонки
 * после недоехавшей миграции (42703), нет таблицы (42P01), нет функции
 * (42883), не тот тип (42804), неподдерживаемое (0A000) — владелец жал
 * «Обновить» до бесконечности, а кнопки «Ошибки системы» у него не было.
 * Теперь «повторите» — только настоящая заминка базы (isDatabaseHiccup), всё
 * остальное — ошибка расчёта с отсылкой к журналу.
 */
export function isCalculationError(error: unknown): boolean {
  return !isDatabaseHiccup(error);
}
