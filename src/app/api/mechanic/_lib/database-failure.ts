import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { reportRouteError } from "@/lib/error-monitor.server";

/**
 * Разбор отказа на «повторите» и «сервер сломан».
 *
 * Раньше в обоих маршрутах механика стояла проверка «у ошибки есть строковый
 * code → это инфраструктура», и всё такое уезжало как 503 «база временно
 * недоступна, повторите через минуту». Но код есть у любого SQLSTATE, в том
 * числе у неустранимого: 42703 (нет колонки), 42P01 (нет таблицы), 23505
 * (дубль), 42501 (нет прав). Повтор их не лечит — механик жал бы кнопку по
 * кругу, а настоящая причина оставалась бы только в логах. Это и есть та
 * самая «кнопки молчат».
 *
 * Поэтому повторять предлагаем только по белому списку действительно
 * временных отказов. Всё остальное — 500 с честным «сервер сломан, позовите
 * менеджера» и записью в журнал ошибок владельца, чтобы поломку кто-то увидел
 * в тот же день.
 */

/** Коды драйвера (не SQLSTATE): оборванный сокет и занятый файл SQLite. */
const RETRYABLE_DRIVER_CODES = new Set([
  "CONNECTION_DESTROYED", "CONNECTION_CLOSED", "CONNECTION_ENDED",
  "ECONNRESET", "ETIMEDOUT", "EPIPE",
  "SQLITE_BUSY", "SQLITE_LOCKED",
]);

/**
 * Временные SQLSTATE сверх тех, для которых у нас уже есть текст в
 * describeDatabaseError (55P03, 57014, 40P01, 53300):
 *   08*   — соединение не установилось или оборвалось;
 *   53*   — у базы кончились ресурсы (память, диск, соединения);
 *   40001 — сериализация не прошла, транзакцию надо просто повторить;
 *   57P0* — база ушла на перезапуск и через минуту будет на месте.
 */
function isRetryableSqlState(code: string): boolean {
  return code.startsWith("08") || code.startsWith("53") || code === "40001"
    || code === "57P01" || code === "57P02" || code === "57P03";
}

/**
 * Готовый ответ на отказ базы или null, если это не она.
 *
 * Наши собственные отказы по правилам цеха (не хватило масла, работа на другом
 * механике, скачок пробега) кода не имеют и возвращаются как null — маршрут
 * разбирает их сам и отвечает своим 403/409.
 *
 * @param retry сообщение для временного отказа: что не записалось и что повторить
 * @param broken сообщение для поломки: повторять бессмысленно, нужен человек
 */
export function mechanicDatabaseFailure(
  scope: string,
  request: Request,
  error: unknown,
  texts: { retry: string; broken: string },
): Response | null {
  if (error instanceof DatabaseUnavailableError) {
    console.error(`[${scope}] база не ответила`, error);
    return Response.json({ error: error.message }, { status: 503, headers: { "Retry-After": "1" } });
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || code.length === 0) return null;
  const known = describeDatabaseError(error);
  if (known || isRetryableSqlState(code) || RETRYABLE_DRIVER_CODES.has(code)) {
    console.error(`[${scope}] база занята или недоступна`, error);
    return Response.json({ error: known ?? texts.retry }, { status: 503, headers: { "Retry-After": "1" } });
  }
  void reportRouteError(scope, request, error);
  console.error(`[${scope}] сбой базы, повтор не поможет`, error);
  return Response.json({ error: texts.broken }, { status: 500 });
}
