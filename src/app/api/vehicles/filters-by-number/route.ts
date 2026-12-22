import { z } from "zod";

import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { sctSearchByNumber, type SctNumberMatch } from "@/lib/sct-filter.server";
import { localSearchByNumber } from "@/lib/filter-oem.server";
import { getDb } from "@/lib/db";
import type { ServiceFilterCategory, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";

export const runtime = "nodejs";
export const maxDuration = 20;

const schema = z.object({
  /** Номера с снятых фильтров: OEM, кросс любого бренда или артикул SCT. */
  numbers: z.array(z.string().trim().min(3).max(40)).min(1).max(6),
});

const CATEGORY_LABEL: Record<ServiceFilterCategory, string> = {
  oil: "масляный", air: "воздушный", cabin: "салонный", fuel: "топливный", transmission: "фильтр коробки",
};

/**
 * Подбор по номеру снятого фильтра — когда дерева «марка → модель → мотор» в
 * каталогах для машины нет (китайская сборка, редкая модификация). Механик
 * читает номер с детали, менеджер вбивает его — SCT говорит, какой это фильтр
 * (категория) и какой артикул SCT ему соответствует. Совпадение по OEM —
 * точное; по кроссу стороннего бренда — сверить перед установкой.
 */
export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Впишите номер с фильтра — от 3 знаков" }, { status: 400 });

  const filters: ServiceFilterRecommendations = { oil: [], air: [], fuel: [], cabin: [], transmission: [] };
  const matches: Array<{ number: string; articles: Array<SctNumberMatch & { categoryLabel: string }>; error?: string }> = [];
  for (const number of parsed.data.numbers) {
    try {
      // Сначала свой справочник OEM-номеров: он полный и не зависит от чужого
      // сайта. Живой каталог — только если справочника нет или номер в нём не нашёлся.
      const local = await localSearchByNumber(getDb(), number);
      const found = local?.length ? local : await sctSearchByNumber(number);
      matches.push({ number, articles: found.map((match) => ({ ...match, categoryLabel: match.category ? CATEGORY_LABEL[match.category] : "" })) });
      for (const match of found) {
        if (!match.category) continue;
        if (filters[match.category].some((item) => item.partNumber === match.article)) continue;
        filters[match.category].push({
          partNumber: match.article,
          url: match.url,
          source: `SCT Germany Catalogue · по номеру ${match.matchedRef || number}${match.matchedBrand ? ` (${match.oem ? "OEM " : "кросс "}${match.matchedBrand})` : ""}`,
          confidence: match.matchType === "product_code" || match.oem ? "exact" : "catalog",
        });
      }
    } catch (error) {
      console.error("[filters-by-number] SCT не ответил", number, error);
      matches.push({ number, articles: [], error: "Каталог SCT сейчас не отвечает — повторите" });
    }
  }
  return Response.json({ filters, matches }, { headers: { "Cache-Control": "no-store" } });
}
