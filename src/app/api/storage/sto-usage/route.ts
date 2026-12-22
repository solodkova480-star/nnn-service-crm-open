import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";
import { parseReportingPeriod, periodClause } from "@/lib/reporting-period";
import { buildStoUsageReport, readStoMark, type StoUsageRow } from "@/lib/sto-usage";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Масло для СТО «без цены» за период: по СТО, по маслу, по дням.
 * GET ?from=ISO&to=ISO — менеджер и владелец. Период — по закрытию работы,
 * а пока работа не закрыта — по приёмке (такое масло ещё не залито и идёт
 * отдельной строкой «ждёт заливки»). Отменённые заказы не считаются.
 */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const db = getDb();
  try {
    const period = parseReportingPeriod(new URL(request.url));
    const when = periodClause(db, "COALESCE(j.completed_at, j.created_at)", period);
    // Отметка живёт в selection_evidence позиции; LIKE отсекает остальные
    // позиции ещё в базе, точный разбор — ниже, в коде.
    const items = await db.prepare(`SELECT ji.id AS itemId, ji.job_id AS jobId, ji.system, ji.product_id AS productId,
        p.name AS productName, p.viscosity, ji.expected_volume_ml AS expectedMl, ji.actual_volume_ml AS actualMl,
        ji.selection_evidence AS evidence, j.code AS jobCode, j.status, j.created_at AS createdAt, j.completed_at AS completedAt,
        v.plate, v.make, v.model
      FROM service_job_items ji
      JOIN service_jobs j ON j.id = ji.job_id
      LEFT JOIN products p ON p.id = ji.product_id
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      WHERE ji.selection_evidence LIKE ? AND j.status <> 'cancelled' AND ${when.sql}
      ORDER BY ji.id DESC LIMIT 5000`)
      .all<{
        itemId: number; jobId: number; system: string; productId: number; productName: string | null; viscosity: string | null;
        expectedMl: number; actualMl: number | null; evidence: string; jobCode: string; status: string;
        createdAt: string; completedAt: string | null; plate: string | null; make: string | null; model: string | null;
      }>("%stoNoCharge%", ...when.params);
    const toIso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value ?? "");
    const rows: StoUsageRow[] = [];
    for (const item of items) {
      const sto = readStoMark(item.evidence);
      if (!sto) continue;
      const done = item.actualMl !== null && item.actualMl !== undefined;
      rows.push({
        itemId: Number(item.itemId), jobId: Number(item.jobId), jobCode: String(item.jobCode ?? ""), status: String(item.status ?? ""),
        system: String(item.system ?? ""), productId: Number(item.productId),
        productName: [item.productName, item.viscosity && !String(item.productName ?? "").includes(String(item.viscosity)) ? item.viscosity : ""].filter(Boolean).join(" ") || `масло #${item.productId}`,
        volumeMl: Number(done ? item.actualMl : item.expectedMl) || 0, done, breakIn: sto.breakIn,
        workshopId: sto.mark.workshopId, workshopName: sto.mark.workshopName,
        at: toIso(item.completedAt ?? item.createdAt),
        plate: String(item.plate ?? ""), car: [item.make, item.model].filter(Boolean).join(" "),
      });
    }
    return Response.json({ report: buildStoUsageReport(rows, period) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[storage/sto-usage] отчёт не собрался", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Отчёт по СТО сейчас не открывается — попробуйте ещё раз" }, { status: 500 });
  }
}
