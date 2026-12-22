import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";
import { listPartSales, listSales, summarizeSales } from "@/lib/storage.server";

export const runtime = "nodejs";
export const maxDuration = 30;

/** Продажи со склада за день и их итог — грузятся, когда открыли вкладку. */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const db = getDb();
  try {
    const url = new URL(request.url);
    const dayParam = String(url.searchParams.get("day") ?? "");
    const parsed = dayParam ? new Date(`${dayParam}T12:00:00`) : new Date();
    const day = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
    const sales = await listSales(db, day, 500);
    const parts = await listPartSales(db, day, 300);
    return Response.json({ sales, parts, summary: summarizeSales(sales, day, parts) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[storage/sales] продажи не загрузились", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Продажи сейчас не открываются — попробуйте ещё раз" }, { status: 500 });
  }
}
