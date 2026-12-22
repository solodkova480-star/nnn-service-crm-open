import { isCronRequest } from "@/lib/cron-auth";
import { getDb } from "@/lib/db";
import { autoCloseShifts, backfillShiftsForDay, SERVICE_TIME_ZONE, startOfServiceDay } from "@/lib/mechanic-shifts.server";
import { reportRouteError } from "@/lib/error-monitor.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Смены механиков — по дням, без кнопки «Закрыть смену».
 *
 * Планировщик (vercel.json, 23:05 по Алматы) закрывает всё, что открыто и
 * чей день дошёл до 23:00, а за вчера и сегодня заводит смену задним числом
 * там, где машины сделаны, а смены нет. Владелец видит выработку каждого
 * дня отдельной строкой. Параметр `?date=YYYY-MM-DD` (по времени сервиса)
 * — подтянуть конкретный день руками. Владелец или Bearer CRON_SECRET.
 */
function serviceDayStart(date: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  // Полдень названного дня по UTC гарантированно лежит внутри того же дня по Алматы (+5).
  const noonUtc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  return Number.isFinite(noonUtc.getTime()) ? startOfServiceDay(noonUtc) : null;
}

export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner", "manager"])) return staffUnauthorized();
  const db = getDb();
  const url = new URL(request.url);
  const requested = url.searchParams.get("date");
  try {
    const now = new Date();
    const closed = await autoCloseShifts(db, now);
    const days: Date[] = [];
    if (requested) {
      const day = serviceDayStart(requested);
      if (!day) return Response.json({ error: "Дата — в виде ГГГГ-ММ-ДД" }, { status: 400 });
      days.push(day);
    } else {
      const today = startOfServiceDay(now);
      days.push(new Date(today.getTime() - 24 * 3_600_000), today);
    }
    const backfilled = [];
    for (const day of days) backfilled.push(...await backfillShiftsForDay(db, day));
    return Response.json({
      timeZone: SERVICE_TIME_ZONE,
      now: now.toISOString(),
      days: days.map((day) => day.toISOString()),
      closed,
      backfilled,
    });
  } catch (error) {
    await reportRouteError("cron/close-shifts", request, error).catch(() => undefined);
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось закрыть смены" }, { status: 500 });
  }
}

export const POST = GET;
