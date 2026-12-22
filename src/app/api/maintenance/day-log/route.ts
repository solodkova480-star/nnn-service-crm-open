import { getDb } from "@/lib/db";
import { isCronRequest } from "@/lib/cron-auth";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { almatyToday, isValidDay, loadDayLog } from "@/lib/day-log.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Всё, что произошло за один день сервиса: журнал действий (кто — менеджер,
 * механик, владелец, система — и что сделал), заказы, платежи, продажи и
 * движения склада, смены. Нужен, чтобы разобрать день целиком: «что менеджер
 * делал по операциям», а не только последние 50 строк из /recent.
 *
 * Загрузка общая с отчётом владельца «День по операциям» (loadDayLog): здесь
 * те же строки отдаются как есть, для разбора руками.
 *
 * День — календарный по Алматы (UTC+5, без летнего времени): ?date=YYYY-MM-DD,
 * по умолчанию сегодня. Только чтение. Владелец или Bearer CRON_SECRET.
 */
const DETAILS_LIMIT = 4000;

/** Большие детали журнала в выгрузке обрезаются: разбирать день хватает. */
function compactDetails(value: unknown) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.length > DETAILS_LIMIT ? `${value.slice(0, DETAILS_LIMIT)}…` : value;
  const compact = JSON.stringify(value);
  return compact.length > DETAILS_LIMIT ? `${compact.slice(0, DETAILS_LIMIT)}…` : value;
}

export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const url = new URL(request.url);
  const day = url.searchParams.get("date")?.trim() || almatyToday();
  if (!isValidDay(day)) return Response.json({ error: "date: YYYY-MM-DD" }, { status: 400 });
  try {
    const raw = await loadDayLog(getDb(), day);
    return Response.json({
      ...raw,
      audits: Array.isArray(raw.audits) ? raw.audits.map((row) => ({ ...row, details: compactDetails(row.details) })) : raw.audits,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return ownerRouteFailure("maintenance/day-log", request, error, "День не прочитался — сбой на стороне сервиса.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}
