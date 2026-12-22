import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { getDb } from "@/lib/db";
import { startOfServiceDay } from "@/lib/mechanic-shifts.server";

/**
 * История работ механика за период.
 *
 * Сводка смены отвечает на «сколько сегодня», а на вопросы «что я делал во
 * вторник» и «сколько вышло за месяц» ответить было нечем: кабинет отдавал
 * последние двадцать пять работ без разбора по дням и без возможности
 * пролистать дальше.
 *
 * День считается по времени сервиса, как и везде в системе: смена, начатая
 * вечером и закрытая ночью, целиком относится к своему дню, а не разваливается
 * на два по календарной полуночи.
 */

export type HistoryPeriod = "day" | "week" | "month";

export type HistoryJob = {
  jobId: number;
  code: string;
  completedAt: string;
  serviceScope: string;
  customerName: string;
  make: string;
  model: string;
  plate: string;
  year: number | null;
  mechanicId: number;
  mechanicName: string;
  litres: number;
  earningsTiyn: number;
  items: Array<{ system: string; productName: string; viscosity: string; volumeMl: number }>;
};

export type HistoryPage = {
  period: HistoryPeriod;
  /** Границы периода — их же показывает календарь в кабинете. */
  from: string;
  to: string;
  page: number;
  pageSize: number;
  total: number;
  totals: { jobs: number; vehicles: number; litres: number; earningsTiyn: number };
  jobs: HistoryJob[];
};

export const HISTORY_PAGE_SIZE = 10;

/**
 * Границы периода вокруг выбранного дня. `day` — сам этот день, `week` — семь
 * дней по этот включительно, `month` — тридцать.
 */
export function historyRange(period: HistoryPeriod, day: Date): { from: Date; to: Date } {
  const start = startOfServiceDay(day);
  const to = new Date(start.getTime() + 24 * 60 * 60_000);
  if (period === "day") return { from: start, to };
  const days = period === "week" ? 7 : 30;
  return { from: new Date(to.getTime() - days * 24 * 60 * 60_000), to };
}

type Options = {
  mechanicId?: number;
  period?: HistoryPeriod;
  /** День, вокруг которого строится период. По умолчанию сегодняшний. */
  day?: Date;
  page?: number;
  pageSize?: number;
};

export async function mechanicHistory(options: Options, db: CrmDatabase = getDb()): Promise<HistoryPage> {
  const period: HistoryPeriod = options.period ?? "day";
  const { from, to } = historyRange(period, options.day ?? new Date());
  const pageSize = Math.min(Math.max(options.pageSize ?? HISTORY_PAGE_SIZE, 1), 50);
  const page = Math.max(options.page ?? 0, 0);

  const mechanicFilter = options.mechanicId ? " AND j.mechanic_id = ?" : " AND j.mechanic_id IS NOT NULL";
  const rangeParams: unknown[] = [from.toISOString(), to.toISOString()];
  if (options.mechanicId) rangeParams.push(options.mechanicId);

  const totals = await db.prepare(`SELECT COUNT(*) AS jobs, COUNT(DISTINCT j.vehicle_id) AS vehicles
    FROM service_jobs j
    WHERE j.status = 'completed' AND j.completed_at >= ? AND j.completed_at < ?${mechanicFilter}`)
    .get<{ jobs: number; vehicles: number }>(...rangeParams);

  const litresRow = await db.prepare(`SELECT COALESCE(SUM(r.volume_ml), 0) AS volumeMl
    FROM service_job_records r JOIN service_jobs j ON j.id = r.job_id
    WHERE j.status = 'completed' AND j.completed_at >= ? AND j.completed_at < ?${mechanicFilter}`)
    .get<{ volumeMl: number }>(...rangeParams);

  const earningsRow = await db.prepare(`SELECT COALESCE(SUM(e.amount_tiyn), 0) AS earningsTiyn
    FROM service_job_earnings e JOIN service_jobs j ON j.id = e.job_id
    WHERE j.status = 'completed' AND j.completed_at >= ? AND j.completed_at < ?${mechanicFilter}`)
    .get<{ earningsTiyn: number }>(...rangeParams);

  const jobs = await db.prepare(`SELECT j.id AS jobId, j.code, j.completed_at AS completedAt,
      j.service_scope AS serviceScope, j.mechanic_id AS mechanicId,
      c.name AS customerName, v.make, v.model, v.plate, v.year,
      COALESCE(emp.name, 'Механик') AS mechanicName,
      COALESCE((SELECT SUM(r.volume_ml) FROM service_job_records r WHERE r.job_id = j.id), 0) AS volumeMl,
      COALESCE((SELECT SUM(e.amount_tiyn) FROM service_job_earnings e WHERE e.job_id = j.id), 0) AS earningsTiyn
    FROM service_jobs j
    JOIN customers c ON c.id = j.customer_id
    JOIN vehicles v ON v.id = j.vehicle_id
    LEFT JOIN employees emp ON emp.id = j.mechanic_id
    WHERE j.status = 'completed' AND j.completed_at >= ? AND j.completed_at < ?${mechanicFilter}
    ORDER BY j.completed_at DESC, j.id DESC LIMIT ? OFFSET ?`)
    .all<Record<string, unknown>>(...rangeParams, pageSize, page * pageSize);

  const ids = jobs.map((row) => Number(row.jobId));
  const records = ids.length
    ? await db.prepare(`SELECT r.job_id AS jobId, r.system, r.volume_ml AS volumeMl, p.name AS productName, p.viscosity
        FROM service_job_records r JOIN products p ON p.id = r.product_id
        WHERE r.job_id IN (${ids.map(() => "?").join(",")})`)
      .all<{ jobId: number; system: string; volumeMl: number; productName: string; viscosity: string }>(...ids)
    : [];

  return {
    period,
    from: from.toISOString(),
    to: to.toISOString(),
    page,
    pageSize,
    total: Number(totals?.jobs ?? 0),
    totals: {
      jobs: Number(totals?.jobs ?? 0),
      vehicles: Number(totals?.vehicles ?? 0),
      litres: Number(litresRow?.volumeMl ?? 0) / 1000,
      earningsTiyn: Number(earningsRow?.earningsTiyn ?? 0),
    },
    jobs: jobs.map((row) => ({
      jobId: Number(row.jobId),
      code: String(row.code ?? ""),
      completedAt: String(row.completedAt ?? ""),
      serviceScope: String(row.serviceScope ?? ""),
      customerName: String(row.customerName ?? ""),
      make: String(row.make ?? ""),
      model: String(row.model ?? ""),
      plate: String(row.plate ?? ""),
      year: row.year === null || row.year === undefined ? null : Number(row.year),
      mechanicId: Number(row.mechanicId ?? 0),
      mechanicName: String(row.mechanicName ?? "Механик"),
      litres: Number(row.volumeMl ?? 0) / 1000,
      earningsTiyn: Number(row.earningsTiyn ?? 0),
      items: records.filter((record) => Number(record.jobId) === Number(row.jobId)).map((record) => ({
        system: String(record.system ?? ""),
        productName: String(record.productName ?? ""),
        viscosity: String(record.viscosity ?? ""),
        volumeMl: Number(record.volumeMl ?? 0),
      })),
    })),
  };
}
