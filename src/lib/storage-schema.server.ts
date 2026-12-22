import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Схема склада: тип тары, продажи масла, оптовые покупатели.
 *
 * На бою её ведёт миграция `202609140002_storage_sales.sql`. Здесь она повторена
 * на случай, когда код доехал раньше миграции: без колонки kind не открылся бы
 * список тары, без таблиц — продажа. Действие идемпотентное.
 *
 * Локальная база сюда не заходит: у SQLite всё создаёт db.ts при старте.
 */
const globalForStorage = globalThis as unknown as { storageSchemaReady?: Promise<void> };

export async function ensureStorageSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect !== "postgres") return;
  if (globalForStorage.storageSchemaReady) return globalForStorage.storageSchemaReady;

  const run = async (): Promise<boolean> => {
    const kind = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
      WHERE table_schema = 'public' AND table_name = 'containers' AND column_name = 'kind'`)
      .get<{ total: number }>();
    const salePrice = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
      WHERE table_schema = 'public' AND table_name = 'containers' AND column_name = 'sale_price_per_liter_tiyn'`)
      .get<{ total: number }>();
    const sales = await db.prepare("SELECT to_regclass('public.oil_sales') AS t").get<{ t: string | null }>();
    const buyers = await db.prepare("SELECT to_regclass('public.wholesale_buyers') AS t").get<{ t: string | null }>();
    const returned = sales?.t
      ? await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
          WHERE table_schema = 'public' AND table_name = 'oil_sales' AND column_name = 'returned_at'`).get<{ total: number }>()
      : { total: 0 };
    const movementPrice = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
      WHERE table_schema = 'public' AND table_name = 'stock_movements' AND column_name = 'sale_price_per_liter_tiyn'`)
      .get<{ total: number }>();
    const orderCode = sales?.t
      ? await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
          WHERE table_schema = 'public' AND table_name = 'oil_sales' AND column_name = 'order_code'`).get<{ total: number }>()
      : { total: 0 };
    const partSales = await db.prepare("SELECT to_regclass('public.storage_part_sales') AS t").get<{ t: string | null }>();
    if (Number(kind?.total ?? 0) === 1 && Number(salePrice?.total ?? 0) === 1 && sales?.t && buyers?.t
      && Number(returned?.total ?? 0) === 1 && Number(movementPrice?.total ?? 0) === 1
      && Number(orderCode?.total ?? 0) === 1 && partSales?.t) return true;

    const quiet = () => undefined;
    // Заказ-наряд со склада (миграция 202609160009): код заказа у продаж масла
    // и таблица продаж деталей с той же кассы.
    if (sales?.t && Number(orderCode?.total ?? 0) !== 1) {
      await db.prepare("ALTER TABLE oil_sales ADD COLUMN IF NOT EXISTS order_code TEXT NOT NULL DEFAULT ''").run().catch(quiet);
    }
    if (!partSales?.t) {
      await db.prepare(`CREATE TABLE IF NOT EXISTS storage_part_sales (
        id BIGSERIAL PRIMARY KEY,
        order_code TEXT NOT NULL DEFAULT '',
        item_id BIGINT NOT NULL REFERENCES warehouse_items(id),
        sku TEXT NOT NULL,
        name TEXT NOT NULL,
        quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
        unit_price_tiyn BIGINT NOT NULL CHECK (unit_price_tiyn >= 0),
        cost_tiyn BIGINT NOT NULL DEFAULT 0,
        amount_tiyn BIGINT NOT NULL CHECK (amount_tiyn >= 0),
        buyer_kind TEXT NOT NULL CHECK (buyer_kind IN ('walk_in', 'workshop', 'client')),
        workshop_id BIGINT REFERENCES wholesale_buyers(id),
        customer_id BIGINT REFERENCES customers(id),
        payment_method TEXT NOT NULL DEFAULT 'cash',
        paid INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        sold_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        returned_at TIMESTAMPTZ,
        return_reason TEXT NOT NULL DEFAULT ''
      )`).run().catch(quiet);
      await db.prepare("ALTER TABLE storage_part_sales ENABLE ROW LEVEL SECURITY").run().catch(quiet);
      await db.prepare("ALTER TABLE storage_part_sales FORCE ROW LEVEL SECURITY").run().catch(quiet);
    }
    // Цена литра клиенту на момент списания (миграция 202609160002): маржа
    // прошлых периодов перестаёт плыть при смене наценки.
    if (Number(movementPrice?.total ?? 0) !== 1) {
      await db.prepare("ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS sale_price_per_liter_tiyn BIGINT").run().catch(quiet);
    }
    // Цена клиенту, названная при приходе для конкретной тары (миграция 202609150003).
    if (Number(salePrice?.total ?? 0) !== 1) {
      await db.prepare("ALTER TABLE containers ADD COLUMN IF NOT EXISTS sale_price_per_liter_tiyn BIGINT").run().catch(quiet);
    }
    if (Number(kind?.total ?? 0) !== 1) {
      await db.prepare("ALTER TABLE containers ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'drum'").run().catch(quiet);
      await db.prepare("UPDATE containers SET kind = 'canister' WHERE nominal_ml < 20000 AND kind = 'drum'").run().catch(quiet);
    }
    if (!buyers?.t) {
      await db.prepare(`CREATE TABLE IF NOT EXISTS wholesale_buyers (
        id BIGSERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        markup_percent REAL,
        active INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`).run().catch(quiet);
      await db.prepare("ALTER TABLE wholesale_buyers ENABLE ROW LEVEL SECURITY").run().catch(quiet);
      await db.prepare("ALTER TABLE wholesale_buyers FORCE ROW LEVEL SECURITY").run().catch(quiet);
    }
    if (sales?.t && Number(returned?.total ?? 0) !== 1) {
      // Возврат продажи (миграция 202609160001).
      await db.prepare("ALTER TABLE oil_sales ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ").run().catch(quiet);
      await db.prepare("ALTER TABLE oil_sales ADD COLUMN IF NOT EXISTS return_reason TEXT NOT NULL DEFAULT ''").run().catch(quiet);
    }
    if (!sales?.t) {
      await db.prepare(`CREATE TABLE IF NOT EXISTS oil_sales (
        id BIGSERIAL PRIMARY KEY,
        container_id BIGINT NOT NULL REFERENCES containers(id),
        product_id BIGINT NOT NULL REFERENCES products(id),
        volume_ml INTEGER NOT NULL CHECK (volume_ml > 0),
        price_per_liter_tiyn INTEGER NOT NULL CHECK (price_per_liter_tiyn >= 0),
        cost_per_liter_tiyn INTEGER NOT NULL DEFAULT 0,
        amount_tiyn INTEGER NOT NULL CHECK (amount_tiyn >= 0),
        buyer_kind TEXT NOT NULL CHECK (buyer_kind IN ('walk_in', 'workshop', 'client')),
        workshop_id BIGINT REFERENCES wholesale_buyers(id),
        customer_id BIGINT REFERENCES customers(id),
        job_id BIGINT REFERENCES service_jobs(id),
        payment_method TEXT NOT NULL DEFAULT 'cash',
        paid INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        sold_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        returned_at TIMESTAMPTZ,
        return_reason TEXT NOT NULL DEFAULT '',
        order_code TEXT NOT NULL DEFAULT ''
      )`).run().catch(quiet);
      await db.prepare("ALTER TABLE oil_sales ENABLE ROW LEVEL SECURITY").run().catch(quiet);
      await db.prepare("ALTER TABLE oil_sales FORCE ROW LEVEL SECURITY").run().catch(quiet);
    }
    return false;
  };

  const pending: Promise<void> = run().then((confirmed) => {
    if (confirmed) return;
    // «Готово» кэшируем только для подтверждённой схемы: DDL мог пройти внутри
    // чужой транзакции, которая ещё откатится.
    if (globalForStorage.storageSchemaReady === pending) globalForStorage.storageSchemaReady = undefined;
  }).catch((error) => {
    if (globalForStorage.storageSchemaReady === pending) globalForStorage.storageSchemaReady = undefined;
    throw error;
  });
  globalForStorage.storageSchemaReady = pending;
  return pending;
}
