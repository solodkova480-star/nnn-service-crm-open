import { getDb } from "@/lib/db";
import { z } from "zod";
import { RatingError, ratingContext, submitRating } from "@/lib/job-ratings.server";
import { reportRouteError } from "@/lib/error-monitor.server";
import { rateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";

/**
 * Оценка работы по подписанной ссылке из WhatsApp — без входа в кабинет.
 * GET ?token= — что оцениваем; POST {token, score, comment} — поставить.
 */
function failure(scope: string, request: Request, error: unknown): Response {
  if (error instanceof RatingError) return Response.json({ error: error.message }, { status: error.status });
  void reportRouteError(scope, request, error);
  console.error(`[${scope}]`, error);
  return Response.json({ error: "Не получилось сохранить оценку — попробуйте ещё раз чуть позже" }, { status: 500 });
}

export async function GET(request: Request) {
  // Ручка открыта без входа: без лимита ею можно было долбить базу и перебирать ссылки.
  const limited = rateLimitResponse(request, "public-rating-read", 60, 15 * 60_000);
  if (limited) return limited;
  const token = new URL(request.url).searchParams.get("token") ?? "";
  try {
    const context = await ratingContext(getDb(), token);
    return Response.json(context, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure("public/rating", request, error);
  }
}

const schema = z.object({
  token: z.string().trim().min(3).max(64),
  score: z.number().int().min(1).max(5),
  comment: z.string().max(600).default(""),
});

export async function POST(request: Request) {
  const limited = rateLimitResponse(request, "public-rating-write", 20, 15 * 60_000);
  if (limited) return limited;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Выберите оценку от 1 до 5 звёзд" }, { status: 400 });
  try {
    const result = await submitRating(getDb(), parsed.data);
    return Response.json({ saved: true, ...result });
  } catch (error) {
    return failure("public/rating", request, error);
  }
}
