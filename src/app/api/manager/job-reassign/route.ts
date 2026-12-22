import { audit, getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

/**
 * Назначить или сменить механика у открытой работы (с 08.10.2026 механика
 * выбирает менеджер, QR не нужен). Работа остаётся в своём статусе, механик
 * просто меняется: ставку при закрытии получит тот, кто стоит сейчас, а
 * начисленное раньше за частично закрытые позиции остаётся у прежнего.
 *
 * Этот же маршрут давно вызывает мобильное приложение («Передать другому
 * механику»), а на сервере его не было — кнопка в APK падала с ошибкой.
 * Поля ответа qrDataUrl/expiresAt оставлены пустыми для совместимости с ним.
 */
const schema = z.object({
  jobId: z.number().int().positive(),
  mechanicId: z.number().int().positive(),
  reason: z.string().trim().max(300).optional().default(""),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const actor = staffAuditIdentity(session);
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите задание и механика" }, { status: 400 });
  const { jobId, mechanicId, reason } = parsed.data;
  const db = getDb();
  try {
    const result = await db.transaction(async (tx) => {
      const job = await tx.prepare(`SELECT j.id, j.code, j.status, j.mechanic_id AS mechanicId, e.name AS mechanicName
          FROM service_jobs j LEFT JOIN employees e ON e.id = j.mechanic_id WHERE j.id = ? FOR UPDATE OF j`)
        .get<{ id: number; code: string; status: string; mechanicId: number | null; mechanicName: string | null }>(jobId);
      if (!job) throw new Error("Задание не найдено");
      if (!["ready", "in_progress"].includes(job.status)) throw new Error("Задание уже завершено или отменено — механика не сменить");
      const next = await tx.prepare("SELECT id, name FROM employees WHERE id = ? AND role = 'mechanic' AND active = 1")
        .get<{ id: number; name: string }>(mechanicId);
      if (!next) throw new Error("Механик не найден или отключён");
      const from = job.mechanicName ?? "";
      if (Number(job.mechanicId) === next.id) return { jobCode: job.code, from, to: next.name, changed: false };
      await tx.prepare("UPDATE service_jobs SET mechanic_id = ? WHERE id = ? AND status IN ('ready','in_progress')").run(next.id, jobId);
      await audit(actor.actorType, actor.actorId, "job_mechanic_assigned", "service_job", jobId, {
        fromMechanicId: job.mechanicId ?? null, toMechanicId: next.id, reason,
      }, tx);
      return { jobCode: job.code, from, to: next.name, changed: true };
    });
    return Response.json({ ...result, qrDataUrl: "", expiresAt: "" });
  } catch (error) {
    if (error instanceof Error && /не найден|отключён|завершено|отменено/.test(error.message)) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return managerRouteFailure("manager/job-reassign", request, error, "Механика не удалось сменить — попробуйте ещё раз.");
  }
}
