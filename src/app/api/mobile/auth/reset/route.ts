import { confirmPasswordReset, requestPasswordReset, ResetCodeError } from "@/lib/password-reset.server";
import { createClientToken, getClientAccount, loginClient } from "@/lib/mobile-auth.server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { withClientSession } from "@/lib/client-cookie";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * «Забыли пароль» спрашивает только номер телефона WhatsApp: у кабинетов,
 * заведённых по ссылке-приглашению, другого опознавательного знака нет. Поле
 * iin оставлено ради приложений до 1.4.4 — они ещё присылают его, и ломать им
 * восстановление ради чистоты схемы незачем.
 */
const identity = {
  iin: z.string().trim().regex(/^\d{12}$/).optional(),
  phone: z.string().trim().min(10).max(24).optional(),
};

const requestSchema = z.object(identity);
const confirmSchema = z.object({
  ...identity,
  code: z.string().trim().regex(/^\d{4,8}$/, "Код — 6 цифр из WhatsApp"),
  newPassword: z.string().min(6).max(64),
});

/** Шаг 1: клиент просит код — он уходит в WhatsApp на номер из его карточки. */
export async function POST(request: Request) {
  const limited = rateLimitResponse(request, "mobile-reset-request", 8, 60 * 60_000);
  if (limited) return limited;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || (!parsed.data.iin && !parsed.data.phone)) {
    return Response.json({ error: "Укажите номер телефона WhatsApp, с которым вы обслуживаетесь" }, { status: 400 });
  }
  const result = await requestPasswordReset(parsed.data);
  if (result.channelUnavailable) {
    return Response.json({
      error: "Отправка кода в WhatsApp временно недоступна — обратитесь к менеджеру на точке, он сбросит пароль.",
      code: "channel_unavailable",
    }, { status: 503 });
  }
  if (!result.sent) {
    return Response.json({
      error: "Код уже отправляли несколько раз за последний час — дождитесь сообщения или обратитесь к менеджеру.",
      code: "too_many_requests",
    }, { status: 429 });
  }
  // Одинаковый ответ и для существующего аккаунта, и для несуществующего:
  // иначе по одному номеру посторонний узнаёт, обслуживается ли человек у нас.
  return Response.json({
    sent: true,
    maskedPhone: null,
    message: "Если кабинет на этот номер заведён, код придёт в WhatsApp в течение минуты. Код действует 10 минут.",
  });
}

/** Шаг 2: код принят — ставим новый пароль и сразу пускаем клиента в приложение. */
export async function PUT(request: Request) {
  const limited = rateLimitResponse(request, "mobile-reset-confirm", 20, 60 * 60_000);
  if (limited) return limited;
  const parsed = confirmSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || (!parsed.data.iin && !parsed.data.phone)) {
    return Response.json({ error: parsed.success ? "Укажите номер телефона WhatsApp" : parsed.error.issues[0]?.message ?? "Проверьте данные" }, { status: 400 });
  }
  try {
    const { accountId, tokenVersion } = await confirmPasswordReset(parsed.data);
    // Новый пароль сразу пускает в приложение: клиент не вводит его дважды.
    const session = parsed.data.iin
      ? await loginClient({ iin: parsed.data.iin, password: parsed.data.newPassword }).catch(() => null)
      : null;
    // Поколение обязательно: старый пароль сменён, и токен первого поколения
    // сервер уже не примет.
    const token = session?.token ?? createClientToken(accountId, tokenVersion);
    // Сброс по номеру телефона (обычный путь): карточку аккаунта берём по
    // свежему токену, чтобы приложение впустило клиента сразу, а не
    // отправляло на вход ещё раз.
    const account = session?.account
      ?? await getClientAccount(new Request(request.url, { headers: { authorization: `Bearer ${token}` } })).catch(() => null);
    return withClientSession({ changed: true, token, account: account ?? null }, token);
  } catch (error) {
    if (error instanceof ResetCodeError) return Response.json({ error: error.message, code: error.code }, { status: 409 });
    return Response.json({ error: "Не удалось сменить пароль" }, { status: 500 });
  }
}
