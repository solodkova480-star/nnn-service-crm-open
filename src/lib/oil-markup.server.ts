import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Цена масла для клиента: наценка и ручная цена.
 *
 * Каталог хранил одну цену за литр — прайс поставщика, по которому клиенту и
 * считали. Сколько на этом зарабатывает сервис, зависело от скидки и фасовки
 * и нигде не задавалось. Теперь владелец ставит наценку в процентах от
 * закупки или прямую цену; обе колонки пустые у масла, которого он не касался,
 * и тогда работает общая наценка сервиса из настроек.
 *
 * Схему на бою ведут миграции — эта же правка лежит в
 * `supabase/migrations/202609140001_oil_markup.sql`. Здесь она повторена на
 * случай, когда код доехал раньше миграции: без колонок каталог у владельца
 * не открылся бы вовсе. Действие идемпотентное.
 *
 * Локальная база сюда не заходит: у SQLite колонки добавляет db.ts при старте.
 */
const globalForMarkup = globalThis as unknown as { oilMarkupReady?: Promise<void> };

const COLUMNS: { name: string; definition: string }[] = [
  { name: "markup_percent", definition: "REAL" },
  { name: "sale_price_per_liter_tiyn", definition: "INTEGER" },
  // Прямая цена литра из канистры (миграция 202609150006).
  { name: "canister_sale_price_per_liter_tiyn", definition: "INTEGER" },
  // Масло больше не закупают (миграция 202609160005): вне прогноза и алертов.
  { name: "archived", definition: "INTEGER NOT NULL DEFAULT 0" },
  // Категория жидкости (миграция 202609160007): масло / антифриз / тормозная / ГУР / другое.
  { name: "category", definition: "TEXT NOT NULL DEFAULT 'oil'" },
];

export async function ensureOilMarkupSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect !== "postgres") return;
  if (globalForMarkup.oilMarkupReady) return globalForMarkup.oilMarkupReady;

  const run = async (): Promise<boolean> => {
    const existing = await db.prepare(`SELECT column_name AS name FROM ${PG_COLUMNS}
      WHERE table_schema = 'public' AND table_name = 'products'
        AND column_name IN ('markup_percent', 'sale_price_per_liter_tiyn', 'canister_sale_price_per_liter_tiyn', 'archived', 'category')`)
      .all<{ name: string }>();
    if (existing.length === COLUMNS.length) return true;

    const present = new Set(existing.map((column) => String(column.name)));
    for (const column of COLUMNS) {
      if (present.has(column.name)) continue;
      // SQLite бросил бы уже на разборе запроса, но сюда заходит только
      // Postgres, а он IF NOT EXISTS понимает.
      await db.prepare(`ALTER TABLE products ADD COLUMN IF NOT EXISTS ${column.name} ${column.definition}`)
        .run().catch(() => undefined);
    }
    return false;
  };

  const pending: Promise<void> = run().then((confirmed) => {
    if (confirmed) return;
    // «Готово» кэшируем только для подтверждённых колонок: DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится.
    if (globalForMarkup.oilMarkupReady === pending) globalForMarkup.oilMarkupReady = undefined;
  }).catch((error) => {
    if (globalForMarkup.oilMarkupReady === pending) globalForMarkup.oilMarkupReady = undefined;
    throw error;
  });
  globalForMarkup.oilMarkupReady = pending;
  return pending;
}
