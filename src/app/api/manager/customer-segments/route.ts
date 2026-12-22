import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { buildSegments, enqueueOutreach, outreachMessage, outreachQueueState, recordManualOutreach } from "@/lib/customer-segments.server";
import { channelLooksConnected } from "@/lib/whatsapp-channel.server";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Сегменты клиентов по сроку замены: скоро / опаздывает / потерян.
 * GET — отчёт с текстами для кнопки WhatsApp. POST — рассылка через Wappi по
 * сегменту или выбранным клиентам (не чаще раза в 30 дней на клиента) либо
 * отметка «написал вручную», чтобы рассылка не дублировала.
 */
export async function GET(request: Request) {
  if (!getStaffSession(request, ["manager", "owner"])) return staffUnauthorized();
  try {
    const db = getDb();
    const report = await buildSegments(db);
    return Response.json({
      ...report,
      entries: report.entries.map((entry) => ({ ...entry, message: outreachMessage(entry) })),
      // Живое состояние канала, как в настройках владельца, а не наличие
      // ключей: 25–29.09 ключи были на месте, а сообщения не уходили.
      whatsappConnected: await channelLooksConnected(db),
      queue: await outreachQueueState(db),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return managerRouteFailure("manager/customer-segments", request, error, "Сегменты клиентов не посчитались");
  }
}

const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("send"),
    segment: z.enum(["due_soon", "overdue", "lost"]).optional(),
    customerIds: z.array(z.number().int().positive()).max(200).optional(),
  }),
  z.object({
    action: z.literal("manual"),
    customerId: z.number().int().positive(),
    vehicleId: z.number().int().positive().nullable().default(null),
    segment: z.enum(["due_soon", "overdue", "lost"]),
    message: z.string().trim().max(1000).default(""),
  }),
]);

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите сегмент или клиентов" }, { status: 400 });
  const actor = staffAuditIdentity(session);
  try {
    if (parsed.data.action === "manual") {
      await recordManualOutreach(getDb(), { ...parsed.data, actor });
      return Response.json({ recorded: true });
    }
    // Клик ставит в очередь — уходит планировщиком по десять за прогон.
    const result = await enqueueOutreach(getDb(), { segment: parsed.data.segment, customerIds: parsed.data.customerIds, actor });
    return Response.json({ ok: true, ...result, sent: 0 });
  } catch (error) {
    return managerRouteFailure("manager/customer-segments", request, error, "Рассылка не отправилась");
  }
}
