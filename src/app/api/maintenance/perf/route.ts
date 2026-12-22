import { isCronRequest } from "@/lib/cron-auth";
import { getDb } from "@/lib/db";
import { undefinedParamReports } from "@/lib/database";
import { createStaffSession, isStaffRequest, STAFF_COOKIE_NAME, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Где CRM тратит время — цифрами, а не на глаз.
 *
 * «Вкладка открывается долго», «каталог пустой» — это почти всегда время
 * ответа базы и число запросов на экран. Здесь: задержка до базы (десять
 * SELECT 1), регион функции, индексы на горячих таблицах и время каждого
 * экрана — обработчики вызываются изнутри с сессией владельца, ровно как их
 * вызывает браузер. Только чтение. Владелец или Bearer CRON_SECRET.
 */
type Probe = { name: string; path: string; load: () => Promise<{ GET: (request: Request) => Promise<Response> }> };

const PROBES: Probe[] = [
  { name: "Приёмка (bootstrap)", path: "/api/manager/bootstrap", load: () => import("@/app/api/manager/bootstrap/route") },
  { name: "Записи клиентов", path: "/api/manager/bookings", load: () => import("@/app/api/manager/bookings/route") },
  { name: "Смены (табель)", path: "/api/manager/shifts", load: () => import("@/app/api/manager/shifts/route") },
  { name: "Клиенты", path: "/api/manager/customers", load: () => import("@/app/api/manager/customers/route") },
  { name: "Склад", path: "/api/storage", load: () => import("@/app/api/storage/route") },
  { name: "Склад · продажи дня", path: "/api/storage/sales", load: () => import("@/app/api/storage/sales/route") },
  { name: "Склад · каталог масел", path: "/api/storage/products", load: () => import("@/app/api/storage/products/route") },
  { name: "Склад · СТО", path: "/api/storage/buyers", load: () => import("@/app/api/storage/buyers/route") },
  { name: "Склад · накладные", path: "/api/storage/invoice-documents", load: () => import("@/app/api/storage/invoice-documents/route") },
  { name: "Механик · смена", path: "/api/mechanic/shift", load: () => import("@/app/api/mechanic/shift/route") },
  { name: "Владелец (сводка)", path: "/api/owner/summary", load: () => import("@/app/api/owner/summary/route") },
  // Бухгалтерия за всё время — худший случай по объёму; наружу только статус и размер.
  { name: "Бухгалтерия (сводка)", path: "/api/owner/accounting", load: () => import("@/app/api/owner/accounting/route") },
  { name: "Бухгалтерия (Excel)", path: "/api/owner/accounting?format=xlsx", load: () => import("@/app/api/owner/accounting/route") },
];

export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  const url = new URL(request.url);
  const only = url.searchParams.get("only");

  // Задержка до базы: сколько стоит один круг «спросил — получил».
  const pings: number[] = [];
  for (let index = 0; index < 10; index += 1) {
    const started = performance.now();
    await db.prepare("SELECT 1 AS one").get().catch(() => null);
    pings.push(Math.round(performance.now() - started));
  }
  const sortedPings = [...pings].sort((left, right) => left - right);

  const indexes = db.dialect === "postgres"
    ? await db.prepare(`SELECT tablename AS tableName, indexname AS indexName FROM pg_indexes
        WHERE schemaname = 'public' AND tablename IN ('containers', 'stock_movements', 'service_jobs', 'service_job_items', 'oil_sales', 'customers', 'vehicles', 'service_reminders', 'mechanic_shifts', 'audit_events')
        ORDER BY tablename, indexname`).all().catch((error) => ({ error: String(error) }))
    : [];

  // Экраны — изнутри, с сессией владельца.
  let cookie = "";
  try { cookie = `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("owner"))}`; } catch { cookie = ""; }
  const screens: Array<{ name: string; path: string; ms: number; status: number; bytes: number; error?: string; body?: string }> = [];
  for (const probe of PROBES) {
    if (only && !probe.path.includes(only)) continue;
    const started = performance.now();
    try {
      const handler = await probe.load();
      const response = await handler.GET(new Request(new URL(probe.path, url.origin), { headers: { cookie } }));
      const text = await response.text();
      screens.push({ name: probe.name, path: probe.path, ms: Math.round(performance.now() - started), status: response.status, bytes: text.length,
        ...(response.status >= 400 ? { body: text.slice(0, 400) } : {}) });
    } catch (error) {
      screens.push({ name: probe.name, path: probe.path, ms: Math.round(performance.now() - started), status: 0, bytes: 0, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return Response.json({
    region: process.env.VERCEL_REGION ?? "local",
    dialect: db.dialect,
    database: { pingsMs: pings, minMs: sortedPings[0], medianMs: sortedPings[Math.floor(sortedPings.length / 2)] },
    screens,
    undefinedParams: undefinedParamReports(),
    bootstrapTrace: (await import("@/app/api/manager/bootstrap/route")).lastBootstrapTrace(),
    indexes,
  }, { headers: { "Cache-Control": "no-store" } });
}
