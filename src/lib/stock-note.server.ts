import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Причина движения по бочке.
 *
 * Списание и инвентаризация без объяснения — это не учёт, а способ спрятать
 * недостачу: через месяц никто не вспомнит, куда делись четыре литра. Колонка
 * появилась позже таблицы, поэтому добавляется на лету.
 */
const globalForStockNote = globalThis as unknown as { stockNoteReady?: Promise<void> };

export async function ensureStockNoteSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForStockNote.stockNoteReady) return globalForStockNote.stockNoteReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'stock_movements' AND column_name IN ('note', 'sale_price_per_liter_tiyn')`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 2) return true;
    }
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE stock_movements ${clause} note TEXT NOT NULL DEFAULT ''`).run().catch(() => undefined);
    // Цена литра клиенту на момент списания (миграция 202609160002): маржа по
    // прошлым периодам не должна меняться от сегодняшней наценки.
    await db.prepare(`ALTER TABLE stock_movements ${clause} sale_price_per_liter_tiyn ${db.dialect === "postgres" ? "BIGINT" : "INTEGER"}`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForStockNote.stockNoteReady === pending) globalForStockNote.stockNoteReady = undefined;
      console.warn("[schema] stock-note: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForStockNote.stockNoteReady === pending) globalForStockNote.stockNoteReady = undefined;
      throw error;
    });
    globalForStockNote.stockNoteReady = pending;
    return pending;
  }
  await run();
}
