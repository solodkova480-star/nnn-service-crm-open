import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { loadPricedOilCatalog } from "@/lib/oil-catalog-pricing.server";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

/** Каталог масел для приёмки — нужен только во вкладке «Приход», грузится по ней. */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  try {
    const products = await loadPricedOilCatalog(getDb());
    return Response.json({ products }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[storage/products] каталог не загрузился", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Каталог сейчас не открывается — попробуйте ещё раз" }, { status: 500 });
  }
}
