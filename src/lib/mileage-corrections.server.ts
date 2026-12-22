import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Отметка «эта запись пробега признана ошибочной».
 *
 * Колонка появилась позже таблицы, поэтому добавляется на лету — как и другие
 * поздние поля проекта. Значения source и verification_status менять нельзя:
 * они закрыты CHECK-ограничением, а перестроить его в SQLite без пересоздания
 * таблицы невозможно. Отдельная колонка решает задачу, ничего не ломая.
 */
const globalForCorrections = globalThis as unknown as { mileageCorrectionReady?: Promise<void> };

export async function ensureMileageCorrectionSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForCorrections.mileageCorrectionReady) return globalForCorrections.mileageCorrectionReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'mileage_readings' AND column_name = 'corrected_at'`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 1) return true;
    }
    const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE mileage_readings ${clause} corrected_at ${stamp}`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForCorrections.mileageCorrectionReady === pending) globalForCorrections.mileageCorrectionReady = undefined;
      console.warn("[schema] mileage-corrections: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForCorrections.mileageCorrectionReady === pending) globalForCorrections.mileageCorrectionReady = undefined;
      throw error;
    });
    globalForCorrections.mileageCorrectionReady = pending;
    return pending;
  }
  await run();
}
