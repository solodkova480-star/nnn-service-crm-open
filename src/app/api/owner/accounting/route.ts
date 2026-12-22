import { getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { parseReportingPeriod } from "@/lib/reporting-period";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { accountingFileName, accountingWorkbook, buildAccountingReport } from "@/lib/accounting.server";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Бухгалтерия владельца за период.
 * GET ?from=ISO&to=ISO — сводка для экрана (касса по способам и итоги);
 * GET ?from=ISO&to=ISO&format=xlsx — книга Excel для бухгалтера: касса,
 * касса по дням, реестр продаж, возвраты, поступления, движение склада.
 * Только владелец: здесь вся выручка и закупка.
 */
async function handle(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const url = new URL(request.url);
  const period = parseReportingPeriod(url);
  const report = await buildAccountingReport(getDb(), period);
  if (url.searchParams.get("format") === "xlsx") {
    const fileName = accountingFileName(period);
    return new Response(new Uint8Array(accountingWorkbook(report)), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store",
      },
    });
  }
  return Response.json({
    period: report.period,
    cash: report.cash,
    facts: report.facts,
    counts: { sales: report.sales.length, refunds: report.refunds.length, purchases: report.purchases.length, stock: report.stock.length, days: report.days.length, documents: report.documents.length },
    warnings: report.warnings,
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  try {
    return await handle(request);
  } catch (error) {
    return ownerRouteFailure("owner/accounting", request, error, "Отчёт для бухгалтера не собрался — сбой на стороне сервиса.");
  }
}
