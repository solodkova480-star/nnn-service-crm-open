import { getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { audit, getDb } from "@/lib/db";
import { accountRateLimit } from "@/lib/mobile-rate-limit";
import { withoutClientSession } from "@/lib/client-cookie";

export const runtime = "nodejs";

/**
 * Выход со всех устройств: поднимает поколение токенов аккаунта, после чего
 * любой ранее выданный токен приложения перестаёт действовать. Нужен, когда
 * телефон потерян или остался у прежнего владельца — удаления токена на самом
 * устройстве для этого недостаточно.
 */
export async function POST(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  // Лимит считается по аккаунту и только после проверки сессии. Раньше он
  // стоял до неё и висел на адресе: тот, кто украл телефон, двумя десятками
  // пустых запросов лишал хозяина возможности отозвать сессии на целый час.
  const limited = accountRateLimit("mobile-logout", account.id, 60, 60 * 60_000);
  if (limited) return limited;
  await getDb().prepare("UPDATE client_accounts SET token_version = token_version + 1 WHERE id = ?").run(account.id);
  await audit("client", account.id, "client_sessions_revoked", "client_account", account.id, {});
  return withoutClientSession({ signedOut: true });
}

/**
 * Обычный выход на этом устройстве: гасим только cookie сайта. Поколение
 * токенов не трогаем — иначе выход с айфона выкидывал бы клиента и из
 * Android-приложения, и наоборот.
 */
export async function DELETE() {
  return withoutClientSession({ signedOut: true });
}
