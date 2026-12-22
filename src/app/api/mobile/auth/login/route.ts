import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { loginClient, MobileAuthError } from "@/lib/mobile-auth.server";
import { reportRouteError } from "@/lib/error-monitor.server";
import { withClientSession } from "@/lib/client-cookie";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * В поле входа человек пишет логин, который придумал по ссылке-приглашению из
 * WhatsApp. Сайт и приложение с 1.4.5 шлют его полем login; приложения
 * постарше — полем iin (так оно называлось, когда вход был по ИИН). Принимаем
 * оба: заставить всех обновиться в один день нельзя. Старые аккаунты, у
 * которых вместо логина записан ИИН, входят через то же поле — сервер узнаёт
 * двенадцать цифр сам, но наружу слово «ИИН» больше нигде не произносит.
 */
const schema = z.object({
  login: z.string().trim().min(3).max(32).optional(),
  iin: z.string().trim().min(3).max(32).optional(),
  password: z.string().min(1).max(64),
}).refine((body) => Boolean(body.login || body.iin));

export async function POST(request: Request) {
  const limited = rateLimitResponse(request, "mobile-login", 12, 15 * 60_000);
  if (limited) return limited;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Введите логин и пароль" }, { status: 400 });
  // Лимит по IP не спасает от подбора пароля с разных адресов — считаем
  // попытки и на сам аккаунт. Ключ строим ровно по тому значению, по которому
  // потом ищется аккаунт: раньше он брался из сырой строки, и «123456789012»,
  // «123-456-789-012» и «123 456 789 012» давали три разных счётчика на один
  // и тот же ИИН — лимит снимался простой перестановкой разделителей.
  const typed = (parsed.data.login ?? parsed.data.iin ?? "").trim();
  const digits = typed.replace(/\D/g, "");
  const identity = digits.length === 12 ? `iin:${digits}` : `login:${typed.toLowerCase()}`;
  const perAccount = checkRateLimit(`mobile-login-iin:${identity}`, 10, 15 * 60_000);
  if (!perAccount.allowed) {
    return Response.json({ error: `Слишком много попыток входа. Повторите через ${Math.max(1, Math.ceil(perAccount.retryAfterSeconds / 60))} мин.` }, { status: 429, headers: { "Retry-After": String(perAccount.retryAfterSeconds) } });
  }
  try {
    const result = await loginClient({ login: typed, password: parsed.data.password });
    // Тот же токен уходит и в cookie — сайт, добавленный на экран «Домой»,
    // помнит вход без хранилища приложения.
    return withClientSession({ token: result.token, account: result.account }, result.token);
  } catch (error) {
    // Недоступная база — это не «неверный пароль»: 401 кабинет понимает как
    // «сессия кончилась» и молча уводит человека на форму входа, где он снова
    // получает 401. Про сбой сервера надо говорить прямо.
    const unavailable = describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : null);
    if (unavailable) return Response.json({ error: unavailable }, { status: 503 });
    if (error instanceof MobileAuthError) return Response.json({ error: error.message }, { status: 401 });
    // Раньше сюда же уходил текст любой другой ошибки — от «нужен
    // MOBILE_TOKEN_SECRET» до сообщения драйвера с именами колонок, — и всё
    // это анонимному посетителю формы входа. Теперь подробности идут в журнал
    // владельца, а человеку отвечаем, что это со стороны сервера.
    void reportRouteError("mobile-login", request, error);
    return Response.json({ error: "Вход временно не работает — повторите через минуту" }, { status: 503 });
  }
}
