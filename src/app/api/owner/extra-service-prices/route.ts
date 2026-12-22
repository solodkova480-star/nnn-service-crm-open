import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";
import { EXTRA_SERVICES } from "@/lib/extra-services";
import { loadExtraServicePrices, saveExtraServicePrices } from "@/lib/extra-service-prices.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";

export const runtime = "nodejs";

/**
 * Прайс работ сверх масла. Читает и менеджер (приёмка складывает цены в
 * сумму), задаёт только владелец. Цены — в тенге, хранятся в тиынах.
 */
export async function GET(request: Request) {
  if (!getStaffSession(request, ["manager", "owner"])) return staffUnauthorized();
  try {
    const prices = await loadExtraServicePrices(getDb());
    return Response.json({
      services: EXTRA_SERVICES.map((service) => ({ ...service, priceTiyn: prices[service.id] ?? 0 })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return ownerRouteFailure("owner/extra-service-prices", request, error, "Прайс работ не прочитался");
  }
}

const schema = z.object({
  /** id услуги → цена в тенге; 0 — цена не задана. */
  pricesKzt: z.record(z.string().min(1).max(40), z.number().min(0).max(10_000_000)),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите цены работ числами в тенге" }, { status: 400 });
  try {
    const tiyn = Object.fromEntries(Object.entries(parsed.data.pricesKzt).map(([id, kzt]) => [id, Math.round(kzt * 100)]));
    const prices = await saveExtraServicePrices(getDb(), tiyn, staffAuditIdentity(session));
    return Response.json({ saved: true, services: EXTRA_SERVICES.map((service) => ({ ...service, priceTiyn: prices[service.id] ?? 0 })) });
  } catch (error) {
    return ownerRouteFailure("owner/extra-service-prices", request, error, "Прайс работ не сохранился");
  }
}
