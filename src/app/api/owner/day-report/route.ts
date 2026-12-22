import { getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { almatyToday, isValidDay, loadDayLog } from "@/lib/day-log.server";
import { buildDayReport } from "@/lib/day-report-build";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";

export const runtime = "nodejs";
// Ступенью выше общего потолка чтения дня (DAY_LOG_BUDGET_MS = 20 с): день
// читается десятком запросов подряд, и платформа не должна оборвать маршрут
// раньше понятного ответа — что не успело, помечается в отчёте.
export const maxDuration = 30;

/**
 * «День по операциям» для владельца: кто что сделал за день — лента по
 * времени, итоги, люди и то, на что стоит посмотреть.
 *
 * GET ?date=YYYY-MM-DD (по Алматы; по умолчанию сегодня) → { report }.
 * Только владелец: в отчёте деньги, долги СТО и действия сотрудников.
 * Кэш запрещён — отчёт за сегодня меняется с каждой продажей.
 */
export async function GET(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const day = new URL(request.url).searchParams.get("date")?.trim() || almatyToday();
  if (!isValidDay(day)) {
    return Response.json({ error: "Дата — в виде ГГГГ-ММ-ДД, например 2026-09-29" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  try {
    const raw = await loadDayLog(getDb(), day);
    return Response.json({ report: buildDayReport(raw) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return ownerRouteFailure("owner/day-report", request, error, "Отчёт за день не собрался — сбой на стороне сервиса.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}
