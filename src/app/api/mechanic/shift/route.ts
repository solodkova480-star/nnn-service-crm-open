import { mechanicDashboard } from "@/lib/mechanic-shifts.server";
import { isActiveMechanic } from "@/lib/employees.server";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";

export const runtime = "nodejs";
// Ступенью выше бюджета обращения к базе, как и в табеле менеджера: сервер
// должен успеть ответить словами раньше, чем платформа оборвёт его молча.
export const maxDuration = 30;

/** Механик видит свою смену и выработку: за смену, за день, за неделю и месяц. */
async function handleGet(request: Request) {
  const session = getStaffSession(request, ["mechanic", "manager", "owner"]);
  if (!session) return staffUnauthorized();
  // Сессия живёт 12 часов: уволенный механик не должен доработать смену
  // по старому токену.
  if (session.role === "mechanic" && !(await isActiveMechanic(session.employeeId))) {
    return Response.json({ error: "Учётная запись механика отключена" }, { status: 403 });
  }
  const url = new URL(request.url);
  // Менеджер и владелец могут посмотреть чужую выработку, механик — только свою.
  const requested = Number(url.searchParams.get("mechanicId") ?? 0);
  const mechanicId = session.role === "mechanic"
    ? Number(session.employeeId ?? 0)
    : (requested || Number(session.employeeId ?? 0));
  if (!mechanicId) return Response.json({ error: "Не указан механик" }, { status: 400 });
  return Response.json(await mechanicDashboard(mechanicId));
}

/**
 * Сбой базы — ответ словами, а не 500. Этот экран механик открывает с телефона у
 * подъёмника, и неудача со сводкой смены не должна выглядеть аварией всего кабинета:
 * открывать машины по QR это не мешает.
 */
export async function GET(request: Request) {
  try {
    return await handleGet(request);
  } catch (error) {
    console.error("[mechanic/shift] сводка смены не собралась", error);
    return Response.json({
      error: describeDatabaseError(error)
        ?? (error instanceof DatabaseUnavailableError ? error.message : "Смена сейчас не загружается — попробуйте через несколько секунд"),
    }, { status: 503 });
  }
}

/**
 * Открывать и закрывать смены механику нельзя — это делает менеджер через
 * /api/manager/shifts.
 *
 * Смена сама по себе денег не приносит, но это его же табель: закрыв смену
 * перед неудачным заказом и открыв новую, механик подправил бы картину,
 * которую смотрит владелец. Отметку ставит тот, кто видит цех целиком.
 */
export async function POST() {
  return Response.json(
    { error: "Смену открывает и закрывает менеджер" },
    { status: 403 },
  );
}
