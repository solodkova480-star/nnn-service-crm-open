import { checkRateLimit } from "@/lib/rate-limit";

/**
 * Лимит на аккаунт клиента, а не на адрес.
 *
 * Клиенты сидят за NAT оператора: у половины города один внешний адрес, и
 * бюджет запросов на этом адресе выжигали друг у друга посторонние люди. Плюс
 * лимит, стоявший ДО проверки сессии, тратился неавторизованным мусором —
 * достаточно было слать пустые запросы, чтобы хозяин аккаунта не смог
 * отозвать сессии с потерянного телефона.
 *
 * Поэтому такие лимиты ставятся ПОСЛЕ getClientAccount и считаются по id
 * аккаунта; общий лимит по адресу остаётся рядом, но с запасом.
 */
export function accountRateLimit(scope: string, accountId: number, limit: number, windowMs: number): Response | null {
  const result = checkRateLimit(`${scope}:${accountId}`, limit, windowMs);
  if (result.allowed) return null;
  const minutes = Math.max(1, Math.ceil(result.retryAfterSeconds / 60));
  return Response.json(
    { error: `Слишком много запросов. Повторите через ${minutes} мин.` },
    { status: 429, headers: { "Retry-After": String(result.retryAfterSeconds) } },
  );
}
