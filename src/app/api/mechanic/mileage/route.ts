import { isActiveMechanic } from "@/lib/employees.server";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const session = getStaffSession(request, ["mechanic", "manager", "owner"]);
  if (!session) return staffUnauthorized();
  // Сессия живёт 12 часов: уволенный механик не должен доработать смену
  // по старому токену.
  if (session.role === "mechanic" && !(await isActiveMechanic(session.employeeId))) {
    return Response.json({ error: "Учётная запись механика отключена" }, { status: 403 });
  }

  return Response.json({
    error: "Отдельная запись пробега отключена. Пробег фиксируется атомарно при завершении конкретной работы.",
    code: "MILEAGE_RECORDED_ON_COMPLETION",
  }, { status: 409 });
}
