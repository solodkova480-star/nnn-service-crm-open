import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Работа заводится без механика.
 *
 * Колонка `service_jobs.mechanic_id` была обязательной. С 13.09.2026 заказ
 * оформлялся без механика — работу забирал тот, кто отсканировал QR задания.
 * С 08.10.2026 механика снова выбирает менеджер (на приёмке или позже в
 * очереди), но выбор можно отложить — до назначения поле пустое.
 *
 * Схему на бою ведут миграции — эта же правка лежит в
 * `supabase/migrations/202609130005_job_without_mechanic.sql`. Здесь она
 * повторена на случай, когда код доехал раньше миграции: без снятого
 * ограничения первая же приёмка упала бы на вставке, а менеджер у стойки
 * прочитал бы «сбой на сервере» с живым клиентом перед собой. Действие
 * идемпотентное — на базе, где ограничение уже снято, оно ничего не делает.
 *
 * Локальная база сюда не заходит: SQLite не умеет менять ограничение колонки,
 * и там таблица пересобирается целиком в db.ts.
 */
const globalForJobMechanic = globalThis as unknown as { jobWithoutMechanicReady?: Promise<void> };

export async function ensureJobWithoutMechanicSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect !== "postgres") return;
  if (globalForJobMechanic.jobWithoutMechanicReady) return globalForJobMechanic.jobWithoutMechanicReady;

  const run = async (): Promise<boolean> => {
    const column = await db.prepare(`SELECT is_nullable AS nullable FROM ${PG_COLUMNS}
      WHERE table_schema = 'public' AND table_name = 'service_jobs' AND column_name = 'mechanic_id'`)
      .get<{ nullable: string }>();
    // Колонки нет вовсе — значит и таблицы ещё нет: её создаст миграция, а не мы.
    if (!column) return false;
    if (String(column.nullable).toUpperCase() === "YES") return true;
    await db.prepare("ALTER TABLE service_jobs ALTER COLUMN mechanic_id DROP NOT NULL").run();
    return false;
  };

  const pending: Promise<void> = run().then((confirmed) => {
    if (confirmed) return;
    if (globalForJobMechanic.jobWithoutMechanicReady === pending) globalForJobMechanic.jobWithoutMechanicReady = undefined;
    console.warn("[schema] job-without-mechanic: ограничение снималось на лету — схему на бою должны вести миграции");
  }).catch((error) => {
    if (globalForJobMechanic.jobWithoutMechanicReady === pending) globalForJobMechanic.jobWithoutMechanicReady = undefined;
    throw error;
  });
  globalForJobMechanic.jobWithoutMechanicReady = pending;
  return pending;
}
