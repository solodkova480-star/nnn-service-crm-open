import { createMechanic, deleteMechanic, EmployeeError, listMechanics, updateMechanic } from "@/lib/employees.server";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { z } from "zod";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: иначе
// платформа обрывает маршрут раньше понятного ответа.
export const maxDuration = 30;

/**
 * Отказ базы словами и с подсказкой, что делать дальше.
 *
 * Все три обработчика отвечали на любой сбой одинаковым «Не удалось завести
 * механика» со статусом 500. Владелец не понимал главного: дошло до базы или
 * нет. Он жал кнопку ещё раз и получал «Логин уже занят» — потому что механик
 * в первый раз всё-таки завёлся.
 */
function unavailable(request: Request, error: unknown, fallback: string, hint = "") {
  return ownerRouteFailure("owner/employees", request, error, fallback, { hint });
}

/**
 * Механики глазами владельца: завести человека, поправить данные, сменить
 * пароль, отключить доступ уволенному. До того как владелец задал пароль,
 * механик сам войти не может; работу ему ставить можно — с 08.10.2026 её
 * назначает и закрывает менеджер у стойки.
 */
export async function GET(request: Request) {
  if (!getStaffSession(request, ["owner"])) return staffUnauthorized();
  try {
    return Response.json({ mechanics: await listMechanics() });
  } catch (error) {
    return unavailable(request, error, "Список механиков не загрузился.");
  }
}

const createSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(10).max(24),
  login: z.string().trim().min(3).max(32),
  password: z.string().min(6).max(128),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: parsed.error.issues[0]?.message ?? "Проверьте данные механика" }, { status: 400 });
  }
  try {
    return Response.json({ mechanic: await createMechanic(parsed.data, staffAuditIdentity(session)) }, { status: 201 });
  } catch (error) {
    if (error instanceof EmployeeError) return Response.json({ error: error.message }, { status: 409 });
    return unavailable(request, error, "Не удалось завести механика.", "Механик мог уже сохраниться — обновите список перед повтором.");
  }
}

const updateSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().min(10).max(24).optional(),
  login: z.string().trim().min(3).max(32).optional(),
  active: z.boolean().optional(),
  password: z.string().min(6).max(128).optional(),
});

export async function PATCH(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: parsed.error.issues[0]?.message ?? "Проверьте данные механика" }, { status: 400 });
  }
  const { id, ...changes } = parsed.data;
  try {
    return Response.json({ mechanic: await updateMechanic(id, changes, staffAuditIdentity(session)) });
  } catch (error) {
    if (error instanceof EmployeeError) return Response.json({ error: error.message }, { status: 409 });
    return unavailable(request, error, "Не удалось сохранить механика.", "Изменения могли записаться — обновите список перед повтором.");
  }
}

const deleteSchema = z.object({ id: z.number().int().positive() });

/** Удалить карточку, заведённую по ошибке. С историей работ — только отключение. */
export async function DELETE(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  const parsed = deleteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите механика" }, { status: 400 });
  try {
    return Response.json({ deleted: await deleteMechanic(parsed.data.id, staffAuditIdentity(session)) });
  } catch (error) {
    if (error instanceof EmployeeError) return Response.json({ error: error.message }, { status: 409 });
    return unavailable(request, error, "Не удалось удалить механика.", "Карточка могла уже удалиться — обновите список перед повтором.");
  }
}
