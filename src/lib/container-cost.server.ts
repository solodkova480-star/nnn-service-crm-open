import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Закупочная цена партии масла.
 *
 * По главному товару сервиса не считалась маржа: в системе была только цена
 * продажи за литр, а во что масло обошлось — нигде. Отсюда невозможно было
 * ответить на простые вопросы владельца: сколько заработали за месяц на самом
 * масле, выгодно ли брать эту марку, во что обошлись пролитые и списанные
 * литры.
 *
 * Цена хранится на бочке — за литр партии: масло одной марки приходит по
 * разной цене, и усреднять их значит терять смысл. Колонка появилась позже
 * таблицы, поэтому добавляется на лету.
 */
const globalForCost = globalThis as unknown as { containerCostReady?: Promise<void> };

export async function ensureContainerCostSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForCost.containerCostReady) return globalForCost.containerCostReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'containers' AND column_name = 'cost_per_liter_tiyn'`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 1) return true;
    }
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE containers ${clause} cost_per_liter_tiyn INTEGER NOT NULL DEFAULT 0`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForCost.containerCostReady === pending) globalForCost.containerCostReady = undefined;
      console.warn("[schema] container-cost: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForCost.containerCostReady === pending) globalForCost.containerCostReady = undefined;
      throw error;
    });
    globalForCost.containerCostReady = pending;
    return pending;
  }
  await run();
}
