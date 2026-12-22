import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Переделка по гарантии: ссылка на работу, которую переделываем.
 *
 * Машина вернулась через два дня — течь по фильтру, недолив, не та жидкость.
 * Сервис переделывает бесплатно, но для системы это была обычная замена:
 * механику начислялась полная ставка второй раз (в том числе тому, кто и
 * налажал), масло уходило со склада как проданное, а в истории клиента
 * появлялись две замены подряд — будто он приезжал дважды по своей воле.
 *
 * Ссылка на исходную работу превращает переделку в то, чем она является:
 * расход сервиса на собственный брак.
 */
const globalForWarranty = globalThis as unknown as { warrantyJobReady?: Promise<void> };

export async function ensureWarrantyJobSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForWarranty.warrantyJobReady) return globalForWarranty.warrantyJobReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'service_jobs' AND column_name = 'warranty_for_job_id'`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 1) return true;
    }
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE service_jobs ${clause} warranty_for_job_id INTEGER`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForWarranty.warrantyJobReady === pending) globalForWarranty.warrantyJobReady = undefined;
      console.warn("[schema] warranty-job: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForWarranty.warrantyJobReady === pending) globalForWarranty.warrantyJobReady = undefined;
      throw error;
    });
    globalForWarranty.warrantyJobReady = pending;
    return pending;
  }
  await run();
}
