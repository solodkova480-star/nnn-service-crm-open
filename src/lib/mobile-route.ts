import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { reportRouteError } from "@/lib/error-monitor.server";

/**
 * Ответ на сбой в маршрутах кабинета клиента.
 *
 * Роуты /api/mobile/* читают базу и не были ничем прикрыты: любой отказ —
 * недоступная база, блокировка, упавший запрос — уходил в приложение на
 * телефоне пустым 500. Клиент видел белый экран и звонил в сервис, а в
 * «Ошибках системы» у владельца при этом не было ничего.
 *
 * Теперь отказ базы объясняется словами (её же текстом, если он известен), а
 * всё остальное записывается в журнал и отвечает общей фразой: подробности
 * драйвера — имена таблиц и колонок — наружу не уходят.
 */
export function mobileUnavailable(scope: string, request: Request, error: unknown): Response {
  const known = describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : null);
  if (known) return Response.json({ error: known }, { status: 503 });
  console.error(`[${scope}] запрос не удался`, error);
  void reportRouteError(scope, request, error);
  return Response.json({ error: "Сервер временно недоступен — повторите через минуту" }, { status: 503 });
}
