import { HISTORY_PAGE_SIZE, mechanicHistory, type HistoryPeriod } from "@/lib/mechanic-history.server";
import { isActiveMechanic } from "@/lib/employees.server";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";

export const runtime = "nodejs";
export const maxDuration = 30;

const PERIODS: HistoryPeriod[] = ["day", "week", "month"];

/**
 * История работ: что сделано за день, неделю или месяц, постранично.
 *
 * Механик видит только себя — чужая выработка его не касается. Менеджер и
 * владелец могут смотреть по любому механику или по всем сразу: это тот же
 * список, из которого считается ведомость.
 */
async function handleGet(request: Request) {
  const session = getStaffSession(request, ["mechanic", "manager", "owner"]);
  if (!session) return staffUnauthorized();
  if (session.role === "mechanic" && !(await isActiveMechanic(session.employeeId))) {
    return Response.json({ error: "Учётная запись механика отключена" }, { status: 403 });
  }

  const url = new URL(request.url);
  const requestedPeriod = String(url.searchParams.get("period") ?? "day") as HistoryPeriod;
  const period = PERIODS.includes(requestedPeriod) ? requestedPeriod : "day";
  const page = Math.max(Number(url.searchParams.get("page") ?? 0) || 0, 0);

  // День, вокруг которого строится период: календарь в кабинете шлёт его как
  // ГГГГ-ММ-ДД. Кривую дату не считаем ошибкой — просто берём сегодняшнюю.
  const dayParam = String(url.searchParams.get("day") ?? "");
  const parsedDay = dayParam ? new Date(`${dayParam}T12:00:00`) : new Date();
  const day = Number.isNaN(parsedDay.getTime()) ? new Date() : parsedDay;

  // Механик смотрит только свою историю, кем бы ни представился запрос.
  const requestedMechanic = Number(url.searchParams.get("mechanicId") ?? 0);
  const mechanicId = session.role === "mechanic"
    ? Number(session.employeeId ?? 0)
    : (requestedMechanic > 0 ? requestedMechanic : undefined);
  if (session.role === "mechanic" && !mechanicId) {
    return Response.json({ error: "Не указан механик" }, { status: 400 });
  }

  const history = await mechanicHistory({ mechanicId, period, day, page, pageSize: HISTORY_PAGE_SIZE });
  return Response.json(history, { headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  try {
    return await handleGet(request);
  } catch (error) {
    // Этот экран открывают с телефона в цехе: отказ базы должен объясняться
    // словами, а не пустым пятисотым посреди смены.
    console.error("[mechanic/history] история не собралась", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, {
        status: 503,
        headers: { "Retry-After": "1" },
      });
    }
    return Response.json({ error: "История сейчас не открывается — попробуйте ещё раз" }, { status: 500 });
  }
}
