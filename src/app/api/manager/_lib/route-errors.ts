import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { reportRouteError } from "@/lib/error-monitor.server";

/**
 * Разбор отказа менеджерского маршрута на три исхода.
 *
 * До этого во всех роутах стоял один catch: любая ошибка уходила менеджеру как
 * 409 с текстом драйвера — «canceling statement due to lock timeout». Читалось
 * это как «так нельзя», и человек не повторял то, что стоило повторить, и
 * повторял то, что повторять нельзя, — отсюда и вторые заказы, и ощущение, что
 * CRM «сыпется ошибками».
 *
 * Осмысленный отказ мы бросаем сами, обычным Error с русским текстом, — он и
 * остаётся 409. Занятая строка, таймаут запроса, оборванное соединение — 503:
 * запрос имеет смысл повторить. Всё остальное — 500 и запись в журнал ошибок
 * владельца: это поломка сервиса, а не действие менеджера.
 */
export function managerRouteFailure(scope: string, request: Request, error: unknown, fallbackMessage: string): Response {
  const retryable = describeDatabaseError(error)
    ?? (error instanceof DatabaseUnavailableError ? error.message : null);
  if (retryable) {
    console.error(`[${scope}] база не ответила`, error);
    return Response.json({ error: retryable }, { status: 503, headers: { "Retry-After": "1" } });
  }
  // Русский текст в сообщении — признак того, что отказ написан для человека
  // нами. Драйвер и платформа говорят по-английски, и такой текст показывать
  // менеджеру бессмысленно: он идёт в журнал владельца, а на экран выходит
  // понятная фраза.
  if (error instanceof Error && /[А-Яа-яЁё]/.test(error.message)) {
    return Response.json({ error: error.message }, { status: 409 });
  }
  void reportRouteError(scope, request, error);
  console.error(`[${scope}] запрос не удался`, error);
  return Response.json({ error: `${fallbackMessage}. Повторите ещё раз, а если повторится — покажите это владельцу.` }, { status: 500 });
}
