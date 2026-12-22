import { attachVehicleByCode, getClientAccount, MobileAuthError, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { accountRateLimit } from "@/lib/mobile-rate-limit";
import { mobileUnavailable } from "@/lib/mobile-route";
import { z } from "zod";

export const runtime = "nodejs";

const schema = z.object({ code: z.string().trim().min(10).max(500) });

/** Кросс-авторизация: привязать машину кодом/ссылкой из WhatsApp к аккаунту. */
export async function POST(request: Request) {
  try { return await handlePost(request); } catch (error) { return mobileUnavailable("mobile-attach", request, error); }
}

async function handlePost(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  // Считаем по аккаунту: неавторизованные запросы больше не тратят чужой
  // бюджет, а клиенты за общим адресом оператора не мешают друг другу.
  const limited = accountRateLimit("mobile-attach", account.id, 20, 15 * 60_000)
    ?? rateLimitResponse(request, "mobile-attach-ip", 60, 15 * 60_000);
  if (limited) return limited;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Введите код или ссылку из WhatsApp" }, { status: 400 });
  try {
    return Response.json({ vehicle: await attachVehicleByCode(account, parsed.data.code) });
  } catch (error) {
    // 404 оставляем только за «такого кода нет». Сбой базы под этим же кодом
    // выглядел для клиента как испорченная ссылка: он переспрашивал у
    // менеджера новую, хотя ссылка была в порядке.
    if (error instanceof MobileAuthError) return Response.json({ error: error.message }, { status: 404 });
    return mobileUnavailable("mobile-attach", request, error);
  }
}
