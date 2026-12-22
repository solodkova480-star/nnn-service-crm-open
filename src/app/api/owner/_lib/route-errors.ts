import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { reportRouteError } from "@/lib/error-monitor.server";

/**
 * Разбор отказа владельческого маршрута на два исхода.
 *
 * Раньше каждый catch здесь отвечал одинаково: 503 «база не ответила, повторите
 * через несколько секунд» на что угодно. Под это попадали и сломанный SQL, и
 * отсутствующая таблица, и обычный TypeError — постоянная поломка выглядела как
 * временная заминка, владелец жал «повторить» до бесконечности. Хуже того, сама
 * ошибка нигде не оставалась: в журнал сбоев (`/api/owner/errors`) она попадает
 * только через reportRouteError либо как неперехваченная — а перехваченную и
 * никому не переданную не видит ни журнал, ни алерт в WhatsApp.
 *
 * Поэтому: занятая строка, таймаут, оборванное соединение — 503, повторять
 * осмысленно. Всё остальное — 500 и запись в журнал владельца.
 */
export function ownerRouteFailure(
  scope: string,
  request: Request,
  error: unknown,
  fallback: string,
  options: { hint?: string; retryAfter?: string; headers?: Record<string, string> } = {},
): Response {
  const { hint = "", retryAfter = "3", headers = {} } = options;
  const tail = hint ? ` ${hint}` : "";
  const retryable = describeDatabaseError(error)
    ?? (error instanceof DatabaseUnavailableError ? error.message : null);
  if (retryable) {
    console.error(`[${scope}] база не ответила`, error);
    // Подсказка про незавершённую запись нужна и здесь: отказ базы посреди
    // серии запросов — как раз тот случай, когда часть данных уже сохранена.
    return Response.json({ error: `${retryable}${tail}` }, {
      status: 503,
      headers: { "Retry-After": retryAfter, ...headers },
    });
  }
  void reportRouteError(scope, request, error);
  console.error(`[${scope}] запрос не удался`, error);
  return Response.json({
    error: `${fallback}${tail} Сбой записан в журнал — если повторится, покажите запись разработчику.`,
  }, { status: 500, headers });
}

/**
 * Сбой, который маршрут переживает и отвечает как ни в чём не бывало, тоже
 * должен остаться в журнале: иначе его не видит вообще никто. Известный отказ
 * базы туда не шлём — он временный и журнал только зашумит.
 */
export function reportUnexpected(scope: string, request: Request, error: unknown) {
  if (describeDatabaseError(error) || error instanceof DatabaseUnavailableError) return;
  void reportRouteError(scope, request, error);
}
