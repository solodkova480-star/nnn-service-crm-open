import "server-only";

import type { CrmDatabase } from "@/lib/database";

/**
 * Начисления механикам по работе.
 *
 * Строка начисления была одна на работу (job_id UNIQUE) и писалась при
 * финальном закрытии за ВСЕ позиции тому, кто закрыл последнюю. Когда QR
 * переиздали на частично закрытой работе, второй механик получал ставку и за
 * двигатель, который сделал первый. Теперь ставка начисляется по позициям в
 * момент их закрытия — тому, кто закрыл, — и строк на работу может быть
 * несколько. Все отчёты читают начисления суммой, так что вторая строка их не
 * ломает; уникальность снимается здесь же (миграция 202609160003).
 */
const globalForEarnings = globalThis as unknown as { jobEarningsSchemaReady?: Promise<void> };

export async function ensureJobEarningsSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect !== "postgres") return; // SQLite пересобирает таблицу при старте в db.ts.
  if (globalForEarnings.jobEarningsSchemaReady) return globalForEarnings.jobEarningsSchemaReady;
  const run = async (): Promise<boolean> => {
    const unique = await db.prepare(`SELECT COUNT(*) AS total FROM pg_constraint
      WHERE conrelid = 'public.service_job_earnings'::regclass AND contype = 'u'`).get<{ total: number }>();
    if (Number(unique?.total ?? 0) === 0) return true;
    await db.prepare("ALTER TABLE service_job_earnings DROP CONSTRAINT IF EXISTS service_job_earnings_job_id_key").run().catch(() => undefined);
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_service_job_earnings_job ON service_job_earnings(job_id)").run().catch(() => undefined);
    return false;
  };
  const pending: Promise<void> = run().then((confirmed) => {
    if (confirmed) return;
    if (globalForEarnings.jobEarningsSchemaReady === pending) globalForEarnings.jobEarningsSchemaReady = undefined;
    console.warn("[schema] service_job_earnings: уникальность job_id снималась на лету — на бою схему должны вести миграции");
  }).catch((error) => {
    if (globalForEarnings.jobEarningsSchemaReady === pending) globalForEarnings.jobEarningsSchemaReady = undefined;
    throw error;
  });
  globalForEarnings.jobEarningsSchemaReady = pending;
  return pending;
}

export type JobEarning = { id: number; employeeId: number; amountTiyn: number; status: string };

/** Что уже начислено по работе — по всем механикам. */
export async function earningsForJob(tx: CrmDatabase, jobId: number): Promise<JobEarning[]> {
  const rows = await tx.prepare("SELECT id, employee_id AS employeeId, amount_tiyn AS amountTiyn, status FROM service_job_earnings WHERE job_id = ? ORDER BY id")
    .all<JobEarning>(jobId);
  return rows.map((row) => ({ id: Number(row.id), employeeId: Number(row.employeeId), amountTiyn: Number(row.amountTiyn), status: String(row.status) }));
}

/**
 * Начислить механику за работу. Если у этого механика по этой работе уже есть
 * строка — сумма дописывается в неё (вторая половина той же работы), иначе
 * заводится новая. Ноль записывается тоже: строка «начислено 0» по
 * гарантийной переделке — это факт, а не отсутствие данных.
 */
export async function accrueJobEarning(tx: CrmDatabase, input: { jobId: number; employeeId: number; amountTiyn: number }): Promise<void> {
  if (!Number.isSafeInteger(input.employeeId) || input.employeeId <= 0) return;
  const amount = Math.max(0, Math.round(input.amountTiyn));
  const existing = await tx.prepare("SELECT id, status FROM service_job_earnings WHERE job_id = ? AND employee_id = ? ORDER BY id DESC LIMIT 1")
    .get<{ id: number; status: string }>(input.jobId, input.employeeId);
  if (existing && existing.status !== "paid") {
    await tx.prepare("UPDATE service_job_earnings SET amount_tiyn = amount_tiyn + ? WHERE id = ?").run(amount, existing.id);
    return;
  }
  await tx.prepare("INSERT INTO service_job_earnings (job_id, employee_id, amount_tiyn) VALUES (?, ?, ?)").run(input.jobId, input.employeeId, amount);
}
