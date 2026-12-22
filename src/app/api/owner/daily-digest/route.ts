import { getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { isCronRequest } from "@/lib/cron-auth";
import { buildDailyDigest, formatDailyDigest, sendDailyDigest } from "@/lib/daily-digest.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { recordSystemError } from "@/lib/error-monitor.server";
import { looksLikeScheduler } from "@/lib/cron-auth";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Вечерняя сводка владельцу.
 *
 * GET от планировщика (Authorization: Bearer CRON_SECRET, см. vercel.json,
 * 20:00 по Алматы) — собрать и отправить в WhatsApp, не чаще раза в день.
 * GET от владельца — посмотреть текст сводки за сегодня без отправки.
 * POST от владельца — отправить сейчас, даже если сегодня уже уходила.
 */
export async function GET(request: Request) {
  const fromScheduler = isCronRequest(request);
  if (!fromScheduler && !isStaffRequest(request, ["owner"])) {
    // Планировщик стучится без верного ключа: раньше это был молчаливый 401,
    // и сводка могла не приходить неделями. Теперь — запись в «Ошибки системы».
    if (looksLikeScheduler(request)) {
      await recordSystemError({ scope: "daily-digest.cron-secret", message: "Планировщик сводки не пущен: CRON_SECRET не задан, короче нужного или не совпадает. Вечерняя сводка не уходит.", path: "/api/owner/daily-digest" }).catch(() => undefined);
    }
    return staffUnauthorized();
  }
  try {
    const db = getDb();
    if (fromScheduler) {
      const result = await sendDailyDigest(db);
      // Пропуск — не успех: «wappi не подключён» или «нет телефона» без следа
      // означали, что владелец узнавал об отсутствии сводки сам.
      if (!result.sent && result.skipped && !/уже отправляли|выключена/.test(result.skipped)) {
        await recordSystemError({ scope: "daily-digest.skipped", message: `Вечерняя сводка не отправлена: ${result.skipped}`, path: "/api/owner/daily-digest" }).catch(() => undefined);
      }
      return Response.json({ ok: result.sent || /уже отправляли|выключена/.test(result.skipped ?? ""), sent: result.sent, skipped: result.skipped ?? null, day: result.digest.day });
    }
    const digest = await buildDailyDigest(db);
    return Response.json({ digest, text: formatDailyDigest(digest) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return ownerRouteFailure("owner/daily-digest", request, error, "Сводка не собралась");
  }
}

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  try {
    const result = await sendDailyDigest(getDb(), { force: true });
    if (!result.sent) return Response.json({ error: result.skipped ?? "Сводка не отправлена", text: result.text }, { status: 409 });
    return Response.json({ sent: true, text: result.text });
  } catch (error) {
    return ownerRouteFailure("owner/daily-digest", request, error, "Сводка не отправилась");
  }
}
