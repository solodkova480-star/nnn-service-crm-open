import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { listUndelivered, OutboxItemNotFoundError, resolveUndelivered } from "@/lib/whatsapp-outbox.server";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { z } from "zod";

export const runtime = "nodejs";
// Повтор отправки уходит после ответа (after) — ему нужен запас времени.
export const maxDuration = 30;

/**
 * «Не доставлено клиентам» — для стойки (BP-01).
 *
 * После сбоя канала сообщения клиентам раньше пропадали навсегда: по работам
 * 40–45 не дошло 12 подтверждений и бланков, и никто этого не видел. Теперь
 * каждое такое сообщение лежит в очереди: пока канал жив — досылается само,
 * а что не ушло (нет WhatsApp у номера, устарело, пока лежал канал, Wappi не
 * подтвердил) — здесь, с готовой ссылкой wa.me и тем же текстом.
 *
 * GET  — список (новые сверху, за две недели).
 * POST { id, action } — manual: отправил сам по wa.me (планировщик второй раз
 *      не пришлёт); dismiss: отправлять не нужно; retry: ещё раз через Wappi.
 */
export async function GET(request: Request) {
  if (!getStaffSession(request, ["manager", "owner"])) return staffUnauthorized();
  try {
    const items = await listUndelivered(getDb());
    return Response.json({ items }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return managerRouteFailure("whatsapp/undelivered", request, error, "Список недоставленных не загрузился");
  }
}

const schema = z.object({
  id: z.number().int().positive(),
  action: z.enum(["manual", "dismiss", "retry"]),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Не понятно, что сделать с сообщением" }, { status: 400 });
  try {
    const outcome = await resolveUndelivered(getDb(), { ...parsed.data, actor: staffAuditIdentity(session) });
    return Response.json(outcome);
  } catch (error) {
    if (error instanceof OutboxItemNotFoundError) return Response.json({ error: error.message }, { status: 409 });
    return managerRouteFailure("whatsapp/undelivered", request, error, "Не удалось отметить сообщение");
  }
}
