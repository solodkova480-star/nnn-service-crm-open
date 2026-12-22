import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { fullOilCatalogMeta } from "@/lib/full-oil-catalog";
import { syncOilCatalog } from "@/lib/oil-catalog-sync.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Ручной прогон синхронизации каталога. Обычно не нужен: склад сам дотягивает
 * каталог при первом открытии после обновления кода (oil-catalog-sync).
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();

  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    const result = await syncOilCatalog(db, actor);
    return NextResponse.json({
      status: "synced",
      catalog: fullOilCatalogMeta,
      totalProducts: result.totalProducts,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return ownerRouteFailure("owner/catalog/sync", request, error, "Каталог не обновился — прежние позиции остались на месте.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}
