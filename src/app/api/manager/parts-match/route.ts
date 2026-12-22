import { z } from "zod";

import { getDb } from "@/lib/db";
import { matchWarehouseParts } from "@/lib/job-parts.server";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 15;

const schema = z.object({
  partNumbers: z.array(z.string().trim().max(80)).max(40).default([]),
});

/**
 * Подобранные фильтры против склада запчастей: что из найденного каталогом
 * лежит на полке, и что вообще есть из фильтров, если подобранного нет.
 * Пустой список артикулов — просто каталог фильтров: так форма в очереди
 * подставляет деталь к услуге, добавленной уже после приёмки.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Неверный список артикулов" }, { status: 400 });
  try {
    const result = await matchWarehouseParts(getDb(), parsed.data.partNumbers);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[manager/parts-match] склад не сверился", error);
    // Склад недоступен — приёмка идёт дальше без сверки, а не встаёт.
    return Response.json({ matches: {}, catalog: [], error: "Склад запчастей сейчас не отвечает — фильтр можно оформить без списания" }, { status: 200 });
  }
}
