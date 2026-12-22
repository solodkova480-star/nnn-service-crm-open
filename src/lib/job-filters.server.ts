import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Подобранные фильтры хранятся на самой работе.
 *
 * Раньше артикулы жили только внутри позиции масла (`selection_evidence`), и
 * у работы «только фильтры» — клиент со своим маслом, электромобиль — позиций
 * нет вовсе. Механик открывал QR и видел пустое задание: что именно менять,
 * приходилось выяснять голосом у стойки.
 */
const globalForJobFilters = globalThis as unknown as { jobFiltersReady?: Promise<void> };

export async function ensureJobFiltersSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForJobFilters.jobFiltersReady) return globalForJobFilters.jobFiltersReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'service_jobs' AND column_name = 'service_filters'`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 1) return true;
    }
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE service_jobs ${clause} service_filters TEXT NOT NULL DEFAULT '{}'`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForJobFilters.jobFiltersReady === pending) globalForJobFilters.jobFiltersReady = undefined;
      console.warn("[schema] job-filters: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForJobFilters.jobFiltersReady === pending) globalForJobFilters.jobFiltersReady = undefined;
      throw error;
    });
    globalForJobFilters.jobFiltersReady = pending;
    return pending;
  }
  await run();
}

export type FilterCategory = "oil" | "air" | "fuel" | "cabin" | "transmission";

export type JobServiceFilters = Partial<Record<FilterCategory,
  Array<{ partNumber: string; url?: string; source?: string; confidence?: string }>>>;

/** Пояснения по категории: «фильтр несъёмный», «Life-Time», «нет по конструкции». */
export type JobFilterNotes = Partial<Record<FilterCategory, string[]>>;

/**
 * Что задание помнит про фильтры.
 *
 * Артикулов мало. У коробки фильтр бывает сменный, несъёмный (промывается
 * сетка или меняется поддон в сборе) и не предусмотренный конструкцией, и
 * механик обязан знать это до того, как снял поддон. Раньше признак жил только
 * на экране менеджера и до цеха не доезжал.
 */
export type JobFilterPayload = { filters: JobServiceFilters; notes: JobFilterNotes };

/** Как задание пишется в базу: артикулы и пояснения одной записью. */
export function serializeJobFilters(filters: JobServiceFilters, notes: JobFilterNotes = {}): string {
  return JSON.stringify({ filters, notes });
}

/**
 * Прочитать фильтры задания.
 *
 * Записи бывают двух видов: новые — с артикулами и пояснениями по отдельности,
 * старые — плоский набор категорий, каким его писали раньше. Разбираем оба:
 * задания живут неделями, и заказ, оформленный до этой правки, механик должен
 * открыть без разницы.
 */
export function parseJobFilterPayload(raw: unknown): JobFilterPayload {
  if (typeof raw !== "string" || !raw.trim()) return { filters: {}, notes: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return { filters: {}, notes: {} };
    const record = parsed as Record<string, unknown>;
    if (record.filters && typeof record.filters === "object") {
      return {
        filters: record.filters as JobServiceFilters,
        notes: record.notes && typeof record.notes === "object" ? record.notes as JobFilterNotes : {},
      };
    }
    return { filters: record as JobServiceFilters, notes: {} };
  } catch {
    return { filters: {}, notes: {} };
  }
}

export function parseJobFilters(raw: unknown): JobServiceFilters {
  return parseJobFilterPayload(raw).filters;
}
