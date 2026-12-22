import { getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { getChannelStatus, paidDaysLeft } from "@/lib/whatsapp-channel.server";
import { undeliveredCounts } from "@/lib/whatsapp-outbox.server";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";
// Живая проверка Wappi — до 5 секунд, плюс база; с запасом до ответа.
export const maxDuration = 30;

/**
 * Состояние WhatsApp для плашки на стойке и у владельца (F04, R1).
 *
 * «Подключён» — только если Wappi подтвердил, что телефон сервиса в WhatsApp,
 * или последнее сообщение действительно ушло. Проверка профиля кэшируется на
 * 5 минут (общая для всех инстансов), поэтому плашку можно спрашивать хоть
 * раз в минуту — Wappi от этого чаще не дёргается.
 *
 * Ответ: { ok, reason, code, paidUntil, daysLeft, checkedAt, undelivered,
 * waiting, needsPerson, unconfirmed }. undelivered — сколько сообщений
 * клиентам не дошло (список — /api/whatsapp/undelivered); из них waiting
 * уйдут сами, когда канал оживёт, а needsPerson — только руками (отдано
 * человеку, пока лежал канал; нет WhatsApp у номера; устарело). unconfirmed —
 * Wappi не ответил, дошло ли: в undelivered не входит.
 */
export async function GET(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  try {
    const db = getDb();
    const status = await getChannelStatus({ db });
    // Счётчик — дело второе: сбой на нём не должен прятать состояние канала.
    const counts = await undeliveredCounts(db).catch(() => null);
    return Response.json({
      ok: status.ok,
      reason: status.reason,
      code: status.code,
      paidUntil: status.paidUntil,
      daysLeft: paidDaysLeft(status.paidUntil),
      checkedAt: status.checkedAt,
      undelivered: counts?.total ?? null,
      waiting: counts?.waiting ?? null,
      needsPerson: counts?.needsPerson ?? null,
      unconfirmed: counts?.unconfirmed ?? null,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return managerRouteFailure("whatsapp/status", request, error, "Состояние WhatsApp не проверилось");
  }
}
