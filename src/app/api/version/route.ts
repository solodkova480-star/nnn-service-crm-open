import { createHash } from "node:crypto";

export const runtime = "nodejs";
// Номер сборки спрашивают, чтобы узнать, не вышла ли новая: кэш ответил бы о прошлом.
export const dynamic = "force-dynamic";

/**
 * Номер сборки, которую сейчас отдаёт сервер (06.11.2026), — для плашки
 * «Вышла новая версия» (components/update-banner.tsx).
 *
 * Маршрут открыт без пароля — плашка нужна и на входе, и в кабинете клиента.
 * Поэтому наружу идёт не сам номер деплоя, а его отпечаток: по нему видно
 * только «сменилось или нет».
 */
export function GET() {
  const raw = process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_URL || process.env.VERCEL_GIT_COMMIT_SHA || process.env.APP_VERSION || "";
  const version = raw ? createHash("sha256").update(raw).digest("hex").slice(0, 12) : null;
  return Response.json({ version }, { headers: { "Cache-Control": "no-store, max-age=0" } });
}
