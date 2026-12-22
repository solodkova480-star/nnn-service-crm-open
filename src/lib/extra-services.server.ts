import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Хранение дополнительных услуг работы.
 *
 * Отдельная таблица, а не колонка со списком в service_jobs: по услугам нужно
 * считать — сколько антифризов за месяц, какие машины ездят без салонного
 * фильтра. Строка в колонке такого не даёт, а разбирать её при каждом отчёте
 * значит платить за неаккуратность каждый раз.
 *
 * Подписи пишутся рядом с кодом намеренно. Справочник со временем меняется —
 * услугу переименуют или уберут, — а в карточке клиента за прошлый год должно
 * остаться то, что ему тогда сделали.
 */
const globalForExtras = globalThis as unknown as { extraServicesReady?: Promise<void> };

export async function ensureExtraServicesSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForExtras.extraServicesReady) return globalForExtras.extraServicesReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare("SELECT to_regclass('public.service_job_extras') AS table_name")
        .get<{ table_name: string | null }>();
      if (existing?.table_name) {
        // Таблица есть, но могла быть создана до того, как услуги стал
        // назначать менеджер: тогда у неё нет колонок платежа и автора.
        const columns = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
          WHERE table_schema = 'public' AND table_name = 'service_job_extras'
            AND column_name IN ('payment_id', 'added_by', 'warehouse_item_id', 'part_sku', 'part_price_tiyn', 'labor_price_tiyn', 'list_price_tiyn',
              'fluid_product_id', 'fluid_container_id', 'fluid_volume_ml', 'fluid_price_tiyn')`).get<{ total: number }>();
        if (Number(columns?.total ?? 0) === 11) return true;
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS payment_id BIGINT").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS added_by TEXT NOT NULL DEFAULT ''").run().catch(() => undefined);
        // Деталь со склада, которой закрыта услуга: фильтр списывается штукой
        // в момент оплаты, а не остаётся подписью «замена фильтра».
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS warehouse_item_id BIGINT").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS part_sku TEXT NOT NULL DEFAULT ''").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS part_price_tiyn BIGINT NOT NULL DEFAULT 0").run().catch(() => undefined);
        // Цена работы в заказе и прайс на тот момент: владелец видит, продавали
        // ли работу ниже прайса (миграция 202609160002).
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS labor_price_tiyn BIGINT NOT NULL DEFAULT 0").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS list_price_tiyn BIGINT NOT NULL DEFAULT 0").run().catch(() => undefined);
        // Жидкость со склада под услугой (антифриз, тормозная, ГУР): что, из
        // какой тары, сколько литров и почём клиенту (миграция 202609160008).
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS fluid_product_id BIGINT").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS fluid_container_id BIGINT").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS fluid_volume_ml BIGINT NOT NULL DEFAULT 0").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS fluid_price_tiyn BIGINT NOT NULL DEFAULT 0").run().catch(() => undefined);
        return false;
      }
    } else {
      // SQLite: таблица могла быть создана прежней версией — дополняем колонки.
      const columns = await db.prepare("PRAGMA table_info(service_job_extras)").all<{ name: string }>().catch(() => []);
      if (columns.length && !columns.some((column) => column.name === "payment_id")) {
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN payment_id INTEGER").run().catch(() => undefined);
      }
      if (columns.length && !columns.some((column) => column.name === "added_by")) {
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN added_by TEXT NOT NULL DEFAULT ''").run().catch(() => undefined);
      }
      if (columns.length && !columns.some((column) => column.name === "warehouse_item_id")) {
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN warehouse_item_id INTEGER").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN part_sku TEXT NOT NULL DEFAULT ''").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN part_price_tiyn INTEGER NOT NULL DEFAULT 0").run().catch(() => undefined);
      }
      if (columns.length && !columns.some((column) => column.name === "fluid_product_id")) {
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN fluid_product_id INTEGER").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN fluid_container_id INTEGER").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN fluid_volume_ml INTEGER NOT NULL DEFAULT 0").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN fluid_price_tiyn INTEGER NOT NULL DEFAULT 0").run().catch(() => undefined);
      }
      if (columns.length && !columns.some((column) => column.name === "labor_price_tiyn")) {
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN labor_price_tiyn INTEGER NOT NULL DEFAULT 0").run().catch(() => undefined);
        await db.prepare("ALTER TABLE service_job_extras ADD COLUMN list_price_tiyn INTEGER NOT NULL DEFAULT 0").run().catch(() => undefined);
      }
    }
    const id = db.dialect === "postgres" ? "BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY" : "INTEGER PRIMARY KEY";
    const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
    await db.prepare(`CREATE TABLE IF NOT EXISTS service_job_extras (
      id ${id},
      job_id INTEGER NOT NULL REFERENCES service_jobs(id),
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
      service_id TEXT NOT NULL,
      label TEXT NOT NULL,
      -- Доплата за услугу, если клиент добавил её уже после оплаты замены.
      payment_id INTEGER,
      -- Кто назначил: менеджер у стойки или механик при закрытии старой работы.
      added_by TEXT NOT NULL DEFAULT '',
      -- Деталь со склада запчастей, списанная под услугу, и её артикул с ценой
      -- на момент продажи: склад потом переоценят, а бланк клиента — нет.
      warehouse_item_id INTEGER,
      part_sku TEXT NOT NULL DEFAULT '',
      part_price_tiyn INTEGER NOT NULL DEFAULT 0,
      -- Цена работы в этом заказе и прайс владельца на тот момент.
      labor_price_tiyn INTEGER NOT NULL DEFAULT 0,
      list_price_tiyn INTEGER NOT NULL DEFAULT 0,
      -- Жидкость со склада под услугой: товар, тара, литры и цена клиенту на момент оплаты.
      fluid_product_id INTEGER,
      fluid_container_id INTEGER,
      fluid_volume_ml INTEGER NOT NULL DEFAULT 0,
      fluid_price_tiyn INTEGER NOT NULL DEFAULT 0,
      created_at ${stamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`).run().catch(() => undefined);
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_service_job_extras_job ON service_job_extras(job_id)")
      .run().catch(() => undefined);
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_service_job_extras_vehicle ON service_job_extras(vehicle_id)")
      .run().catch(() => undefined);
    if (db.dialect === "postgres") {
      await db.prepare("ALTER TABLE service_job_extras ENABLE ROW LEVEL SECURITY").run().catch(() => undefined);
      await db.prepare("ALTER TABLE service_job_extras FORCE ROW LEVEL SECURITY").run().catch(() => undefined);
    }
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForExtras.extraServicesReady === pending) globalForExtras.extraServicesReady = undefined;
      console.warn("[schema] extra-services: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForExtras.extraServicesReady === pending) globalForExtras.extraServicesReady = undefined;
      throw error;
    });
    globalForExtras.extraServicesReady = pending;
    return pending;
  }
  await run();
}
