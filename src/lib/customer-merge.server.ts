import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Слияние карточек клиентов: отметка «эта карточка объединена в другую».
 *
 * Слияние переносит машины, историю, деньги и аккаунт приложения на выжившую
 * карточку. Раньше вторая карточка после этого удалялась — и если объединили
 * не тех (а отчёт по дублям показывал однофамильцев с разными телефонами),
 * вернуть было нечего: чужая машина со всей историей и VIN оставалась в
 * приложении постороннего человека.
 *
 * Теперь карточка не удаляется, а помечается: из поиска и отчётов она уходит,
 * но данные для отката остаются на месте.
 */
const globalForMerge = globalThis as unknown as { customerMergeReady?: Promise<void> };

export async function ensureCustomerMergeSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForMerge.customerMergeReady) return globalForMerge.customerMergeReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'customers' AND column_name = 'merged_into_id'`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 1) return true;
    }
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE customers ${clause} merged_into_id INTEGER`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForMerge.customerMergeReady === pending) globalForMerge.customerMergeReady = undefined;
      console.warn("[schema] customer-merge: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForMerge.customerMergeReady === pending) globalForMerge.customerMergeReady = undefined;
      throw error;
    });
    globalForMerge.customerMergeReady = pending;
    return pending;
  }
  await run();
}

/** Таблицы, которые переезжают на выжившую карточку при слиянии. */
export const MERGE_TABLES = [
  "vehicles", "orders", "service_jobs", "manager_payments", "service_reminders",
  "client_accounts", "vehicle_document_checks", "bookings", "client_notifications",
  // Приглашения в кабинет, рассылки (кулдаун), возвраты, продажи со склада,
  // оценки: без них кабинет по старому приглашению садился на мёртвую
  // карточку, а кулдаун рассылки обнулялся.
  "client_invites", "customer_outreach", "payment_refunds", "oil_sales", "job_ratings",
  // Детали со склада и очередь рассылки тоже держат customer_id: иначе продажи
  // фильтров оставались на слитой карточке, а рассылка шла «мёртвому» дублю.
  "storage_part_sales", "outreach_queue",
] as const;

/**
 * Какие из таблиц слияния существуют в базе. Часть заводится на лету и на
 * базе без миграции её может не быть; на Postgres обращение к несуществующей
 * таблице внутри транзакции отменяет всё слияние — проверяем ДО транзакции.
 */
export async function presentMergeTables(db: CrmDatabase): Promise<Array<(typeof MERGE_TABLES)[number]>> {
  const present: Array<(typeof MERGE_TABLES)[number]> = [];
  for (const table of MERGE_TABLES) {
    const exists = db.dialect === "postgres"
      ? Boolean((await db.prepare(`SELECT to_regclass('public.${table}') AS t`).get<{ t: string | null }>().catch(() => undefined))?.t)
      : Boolean(await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get<{ name: string }>(table).catch(() => undefined));
    if (exists) present.push(table);
  }
  return present;
}
