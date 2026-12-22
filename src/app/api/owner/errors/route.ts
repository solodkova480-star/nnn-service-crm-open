import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { listRecentErrors } from "@/lib/error-monitor.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: иначе
// платформа обрывает маршрут раньше понятного ответа.
export const maxDuration = 30;

export async function GET(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  try {
    const errors = (await listRecentErrors(60)).map((row) => {
      let details: Record<string, unknown> = {};
      try { details = JSON.parse(row.details || "{}") as Record<string, unknown>; } catch { details = {}; }
      return { id: row.id, scope: row.scope, message: row.message, path: row.path, createdAt: row.createdAt, digest: typeof details.digest === "string" ? details.digest : "" };
    });
    return Response.json({ errors });
  } catch (error) {
    // Журнал сбоев сам отвечал сбоем без объяснений: чтение шло в базу без
    // всякой обработки, и её отказ уходил наружу пустым 500. Собственную
    // поломку журнал тоже обязан записать — иначе она не видна нигде.
    return ownerRouteFailure("owner/errors", request, error, "Журнал сбоев не прочитался — сбой на стороне сервиса.");
  }
}
