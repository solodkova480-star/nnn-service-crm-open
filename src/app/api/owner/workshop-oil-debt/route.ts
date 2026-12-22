import { z } from "zod";

import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { audit, getDb } from "@/lib/db";
import { recordWorkshopOilDebt } from "@/lib/storage.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { requestOrigin } from "@/lib/request-origin";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Долг СТО за масло, залитое до того, как приёмка научилась его записывать.
 *
 * Клиентам СТО-партнёров масло заливали и списывали, а счёт партнёру нигде не
 * появлялся: во вкладке «Опт» стояло «рассчитано». Здесь такие работы видно
 * списком — закрытые работы клиентов СТО, у которых нет строки долга, и
 * клиент за масло не платил (оплата меньше его стоимости). GET показывает
 * кандидатов, POST с `jobIds` записывает долг по цене, зафиксированной в
 * момент списания. Только владелец: ключ планировщика сюда больше не пускает —
 * по утёкшему ключу можно было выставлять СТО долги задним числом, а в журнале
 * оставалось «system» (аудит 30.09, SEC-02).
 */
type Candidate = {
  jobId: number; jobCode: string; completedAt: string; customerName: string; plate: string;
  workshopId: number; workshopName: string; volumeMl: number; amountTiyn: number; paidByClientTiyn: number;
  draws: Array<{ containerId: number; productId: number; volumeMl: number; pricePerLiterTiyn: number }>;
};

async function candidates(db: ReturnType<typeof getDb>, limit: number, includePaid = false): Promise<Candidate[]> {
  // Списания масла по закрытым работам клиентов СТО, у которых долга ещё нет.
  const rows = await db.prepare(`SELECT j.id AS jobId, j.code AS jobCode, j.completed_at AS completedAt,
      c.name AS customerName, v.plate, w.id AS workshopId, w.name AS workshopName,
      m.container_id AS containerId, m.delta_ml AS deltaMl, m.sale_price_per_liter_tiyn AS pricePerLiterTiyn,
      ct.product_id AS productId,
      COALESCE((SELECT SUM(p.amount_tiyn) FROM manager_payments p WHERE p.id = j.payment_id AND p.status = 'confirmed'), 0) AS paidByClientTiyn
    FROM stock_movements m
    JOIN service_jobs j ON j.id = m.job_id
    JOIN customers c ON c.id = j.customer_id
    JOIN vehicles v ON v.id = j.vehicle_id
    JOIN wholesale_buyers w ON w.id = c.workshop_id
    JOIN containers ct ON ct.id = m.container_id
    WHERE m.type = 'service' AND m.delta_ml < 0 AND j.status = 'completed'
      AND NOT EXISTS (SELECT 1 FROM oil_sales s WHERE s.job_id = j.id)
    ORDER BY j.completed_at DESC, m.id`)
    .all<{ jobId: number; jobCode: string; completedAt: string; customerName: string; plate: string; workshopId: number; workshopName: string; containerId: number; deltaMl: number; pricePerLiterTiyn: number | null; productId: number; paidByClientTiyn: number }>();
  const byJob = new Map<number, Candidate>();
  for (const row of rows) {
    const volumeMl = Math.abs(Number(row.deltaMl));
    const pricePerLiterTiyn = Math.max(0, Number(row.pricePerLiterTiyn ?? 0));
    const entry = byJob.get(Number(row.jobId)) ?? {
      jobId: Number(row.jobId), jobCode: String(row.jobCode), completedAt: String(row.completedAt ?? ""),
      customerName: String(row.customerName ?? ""), plate: String(row.plate ?? ""),
      workshopId: Number(row.workshopId), workshopName: String(row.workshopName ?? ""),
      volumeMl: 0, amountTiyn: 0, paidByClientTiyn: Number(row.paidByClientTiyn ?? 0), draws: [],
    };
    entry.volumeMl += volumeMl;
    entry.amountTiyn += Math.round((volumeMl / 1000) * pricePerLiterTiyn);
    entry.draws.push({ containerId: Number(row.containerId), productId: Number(row.productId), volumeMl, pricePerLiterTiyn });
    byJob.set(entry.jobId, entry);
  }
  // Клиент заплатил столько, что масло в его сумме уже есть, — счёт СТО сам
  // по себе не выставляем: деньги посчитались бы дважды. Такие работы видно
  // с ?includePaid=1 — владелец решает сам и правит платёж клиента отдельно.
  return [...byJob.values()]
    .filter((entry) => entry.amountTiyn > 0 && (includePaid || entry.paidByClientTiyn < entry.amountTiyn))
    .slice(0, limit);
}

export async function GET(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  try {
    const db = getDb();
    const includePaid = new URL(request.url).searchParams.get("includePaid") === "1";
    const found = await candidates(db, 100, includePaid);
    // Пустой список объясняем цифрами: кого ещё не пометили клиентом СТО, где
    // цена списания не записана, а где клиент за масло уже заплатил сам.
    const diagnostics = await db.prepare(`SELECT
        (SELECT COUNT(*) FROM customers WHERE workshop_id IS NOT NULL) AS workshopCustomers,
        (SELECT COUNT(*) FROM service_jobs j JOIN customers c ON c.id = j.customer_id WHERE c.workshop_id IS NOT NULL AND j.status = 'completed') AS completedWorkshopJobs,
        (SELECT COUNT(DISTINCT m.job_id) FROM stock_movements m WHERE m.type = 'service' AND m.job_id IS NOT NULL) AS jobsWithDraws,
        (SELECT COUNT(DISTINCT m.job_id) FROM stock_movements m WHERE m.type = 'service' AND m.job_id IS NOT NULL AND COALESCE(m.sale_price_per_liter_tiyn, 0) = 0) AS jobsWithoutPrice,
        (SELECT COUNT(DISTINCT s.job_id) FROM oil_sales s WHERE s.job_id IS NOT NULL) AS jobsWithSales`)
      .get<Record<string, number>>().catch(() => null);
    return Response.json({ candidates: found, totalTiyn: found.reduce((sum, entry) => sum + entry.amountTiyn, 0), diagnostics });
  } catch (error) {
    return ownerRouteFailure("owner/workshop-oil-debt", request, error, "Не удалось собрать список");
  }
}

const schema = z.object({ jobIds: z.array(z.number().int().positive()).min(1).max(100) });

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите работы: jobIds" }, { status: 400 });
  const db = getDb();
  try {
    // Работы названы поимённо — значит владелец уже решил, кто платит за масло.
    const found = await candidates(db, 100, true);
    const wanted = found.filter((entry) => parsed.data.jobIds.includes(entry.jobId));
    const written: Array<{ jobId: number; jobCode: string; amountTiyn: number }> = [];
    for (const entry of wanted) {
      await db.transaction(async (tx) => {
        for (const draw of entry.draws) {
          await recordWorkshopOilDebt(tx, {
            containerId: draw.containerId, productId: draw.productId, volumeMl: draw.volumeMl,
            pricePerLiterTiyn: draw.pricePerLiterTiyn, workshopId: entry.workshopId, customerId: null,
            jobId: entry.jobId, jobCode: entry.jobCode, soldBy: "долг записан владельцем задним числом",
          });
        }
        // Долг СТО — деньги: адрес и браузер в журнал рядом с суммой (SEC-02).
        await audit("owner", 1,
          "workshop_oil_debt_backfilled", "service_job", entry.jobId,
          { workshopId: entry.workshopId, workshopName: entry.workshopName, amountTiyn: entry.amountTiyn, volumeMl: entry.volumeMl, ...requestOrigin(request) }, tx);
      });
      written.push({ jobId: entry.jobId, jobCode: entry.jobCode, amountTiyn: entry.amountTiyn });
    }
    return Response.json({ written, totalTiyn: written.reduce((sum, entry) => sum + entry.amountTiyn, 0) });
  } catch (error) {
    return ownerRouteFailure("owner/workshop-oil-debt", request, error, "Не удалось записать долг");
  }
}
