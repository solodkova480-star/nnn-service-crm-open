import { z } from "zod";
import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { handleRecommendation, RECOMMENDATION_OUTCOMES } from "@/lib/job-inspections.server";

export const runtime = "nodejs";

/**
 * Стойка отмечает, что сделала с рекомендацией механика: предложили клиенту,
 * клиент отказался, записан на работу. Карточка уходит с экрана, исход
 * остаётся в истории визита.
 */
const schema = z.object({
  jobId: z.number().int().positive(),
  outcome: z.enum(RECOMMENDATION_OUTCOMES),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите работу и исход: предложили, отказался или записан" }, { status: 400 });
  try {
    const items = await handleRecommendation(getDb(), parsed.data.jobId, parsed.data.outcome, staffAuditIdentity(session));
    if (items === 0) return Response.json({ error: "По этой работе нет открытых рекомендаций" }, { status: 409 });
    return Response.json({ handled: true, items, outcome: parsed.data.outcome });
  } catch (error) {
    return managerRouteFailure("manager/recommendations", request, error, "Отметка не записалась");
  }
}
