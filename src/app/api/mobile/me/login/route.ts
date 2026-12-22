import { getDb } from "@/lib/db";
import { getClientAccount, MobileAuthError, mobileUnauthorized, setClientLogin } from "@/lib/mobile-auth.server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { accountRateLimit } from "@/lib/mobile-rate-limit";
import { mobileUnavailable } from "@/lib/mobile-route";
import { z } from "zod";

export const runtime = "nodejs";

const schema = z.object({ login: z.string().trim().min(1).max(64) });

/**
 * «Придумайте логин» — для кабинета, у которого логина нет.
 *
 * Это старые аккаунты, заведённые по ИИН. Интерфейс про ИИН больше не говорит,
 * поэтому такой клиент входит по коду из WhatsApp («Забыли пароль?»), а сразу
 * после входа гараж просит придумать логин — дальше он входит им, как все.
 * Сайт шлёт cookie, приложение — Bearer; сервер понимает оба.
 */
export async function POST(request: Request) {
  try { return await handlePost(request); } catch (error) { return mobileUnavailable("mobile-me-login", request, error); }
}

async function handlePost(request: Request) {
  const db = getDb();
  const account = await getClientAccount(request, db);
  if (!account) return mobileUnauthorized();
  const limited = accountRateLimit("mobile-me-login", account.id, 20, 15 * 60_000)
    ?? rateLimitResponse(request, "mobile-me-login-ip", 60, 15 * 60_000);
  if (limited) return limited;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Придумайте логин" }, { status: 400 });
  try {
    const login = await setClientLogin(account.id, parsed.data.login, db);
    return Response.json({ account: { ...account, login } });
  } catch (error) {
    // Занятый логин и нарушенное правило — отказ по делу, его текст для
    // человека; всё остальное — сбой, наружу уходит без подробностей базы.
    if (error instanceof MobileAuthError) return Response.json({ error: error.message }, { status: 409 });
    return mobileUnavailable("mobile-me-login", request, error);
  }
}
