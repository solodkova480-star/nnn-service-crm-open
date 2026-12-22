import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/** Телефон служебной карточки «Бывшие владельцы». */
export const ARCHIVE_PHONE = "+70000000000";

/**
 * Отметка «машина продана и ждёт нового владельца».
 *
 * Когда клиент отвязывает машину в приложении, она переезжает на служебную
 * карточку «Бывшие владельцы» — одну на весь сервис. Дальше начинались
 * странности: машина находилась в поиске под именем «Бывшие владельцы» с
 * телефоном +7 000 000 00 00, приёмка оформляла на эту карточку заказ,
 * подтверждение уходило в никуда, а история десятка чужих машин копилась в
 * одной куче.
 *
 * Отметка позволяет отличить «ничью» машину от обычной: в приёмке она не
 * упирается в «VIN привязан к другому клиенту», а спокойно переоформляется на
 * того, кто приехал.
 */
const globalForRelease = globalThis as unknown as { vehicleReleaseReady?: Promise<void> };

export async function ensureVehicleReleaseSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForRelease.vehicleReleaseReady) return globalForRelease.vehicleReleaseReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'vehicles' AND column_name = 'released_at'`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 1) return true;
    }
    const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE vehicles ${clause} released_at ${stamp}`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForRelease.vehicleReleaseReady === pending) globalForRelease.vehicleReleaseReady = undefined;
      console.warn("[schema] vehicle-release: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForRelease.vehicleReleaseReady === pending) globalForRelease.vehicleReleaseReady = undefined;
      throw error;
    });
    globalForRelease.vehicleReleaseReady = pending;
    return pending;
  }
  await run();
}
