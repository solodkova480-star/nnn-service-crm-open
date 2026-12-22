import "server-only";

import { getDb } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";

/**
 * Настройки владельца (ключ → значение) в таблице app_settings. Таблица
 * создаётся при первом обращении на любом диалекте — так же, как склад.
 */

export const SETTING_KEYS = {
  mechanicEarningPerItemTiyn: "mechanic_earning_per_item_tiyn",
  /**
   * Замена одних фильтров — работа другого объёма, чем замена масла: машину
   * не поднимают на слив, бочку не трогают. Раньше она оплачивалась как
   * полная замена, потому что ставка считалась «не меньше одной позиции».
   */
  mechanicEarningFiltersTiyn: "mechanic_earning_filters_tiyn",
  ownerAlertPhone: "owner_alert_phone",
  lowStockThresholdPercent: "low_stock_threshold_percent",
  errorAlertsEnabled: "error_alerts_enabled",
  /**
   * Общая наценка на масло, проценты от закупки. Применяется к маслам, у
   * которых нет своей: иначе владельцу пришлось бы задавать цену каждой из
   * тысячи позиций каталога, прежде чем принять первого клиента.
   */
  oilMarkupPercent: "oil_markup_percent",
  /** Наценка на канистры: масло с собой дороже за литр, чем с поста. */
  oilCanisterMarkupPercent: "oil_canister_markup_percent",
  /** Оптовая наценка для соседних СТО, если у покупателя нет своей. */
  oilWholesaleMarkupPercent: "oil_wholesale_markup_percent",
  /** Вечерняя сводка владельцу в WhatsApp ("1" — включена). */
  dailyDigestEnabled: "daily_digest_enabled",
  /**
   * Фильтр «заканчивается», когда штук на полке столько или меньше
   * (03.11.2026). Приходят фильтры по 2–10 штук на артикул, поэтому по
   * умолчанию — последняя штука: ноль — «закончился».
   */
  partsLowStockQuantity: "parts_low_stock_quantity",
} as const;

export const SETTING_DEFAULTS: Record<string, string> = {
  [SETTING_KEYS.mechanicEarningPerItemTiyn]: "300000",
  [SETTING_KEYS.mechanicEarningFiltersTiyn]: "150000",
  [SETTING_KEYS.ownerAlertPhone]: "",
  [SETTING_KEYS.lowStockThresholdPercent]: "20",
  [SETTING_KEYS.errorAlertsEnabled]: "true",
  [SETTING_KEYS.oilMarkupPercent]: "30",
  [SETTING_KEYS.oilCanisterMarkupPercent]: "40",
  // Опт для СТО-партнёров — по закупке (договорённость владельца 18.09.2026).
  [SETTING_KEYS.oilWholesaleMarkupPercent]: "0",
  [SETTING_KEYS.dailyDigestEnabled]: "1",
  [SETTING_KEYS.partsLowStockQuantity]: "1",
};

const globalForSettings = globalThis as unknown as { settingsSchemaReady?: Promise<void> };

export async function ensureSettingsSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForSettings.settingsSchemaReady) return globalForSettings.settingsSchemaReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare("SELECT to_regclass('public.app_settings') AS settings_table").get<{ settings_table: string | null }>();
      // Таблица уже есть в базе — можно закэшировать «готово».
      if (existing?.settings_table) return true;
    }
    const updatedAtType = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
    await db.prepare(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at ${updatedAtType} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`).run();
    if (db.dialect === "postgres") {
      await db.prepare("ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY").run().catch(() => undefined);
      await db.prepare("ALTER TABLE app_settings FORCE ROW LEVEL SECURITY").run().catch(() => undefined);
    }
    // Таблицы только что созданы — возможно, внутри чужой транзакции,
    // которая ещё может откатиться. Кэшируем только подтверждённое наличие.
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForSettings.settingsSchemaReady === pending) globalForSettings.settingsSchemaReady = undefined;
      console.warn("[schema] settings: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForSettings.settingsSchemaReady === pending) globalForSettings.settingsSchemaReady = undefined;
      throw error;
    });
    globalForSettings.settingsSchemaReady = pending;
    return pending;
  }
  await run();
}

export async function getSetting(key: string, db: CrmDatabase = getDb()): Promise<string> {
  await ensureSettingsSchema(db);
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = ?").get<{ value: string }>(key);
  return row?.value ?? SETTING_DEFAULTS[key] ?? "";
}

export async function getSettingNumber(key: string, fallback: number, db: CrmDatabase = getDb()): Promise<number> {
  const value = Number(await getSetting(key, db));
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Несколько настроек одним запросом.
 *
 * Значения, которые читались в цикле по одному, стоили по обращению к базе
 * каждое: на десятке масел в алерте это десять поездок до Supabase подряд —
 * секунды из бюджета функции на ровном месте.
 */
export async function getSettings(keys: string[], db: CrmDatabase = getDb()): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  if (!keys.length) return values;
  await ensureSettingsSchema(db);
  const rows = await db.prepare(`SELECT key, value FROM app_settings WHERE key IN (${keys.map(() => "?").join(",")})`)
    .all<{ key: string; value: string }>(...keys);
  for (const row of rows) values.set(row.key, row.value);
  return values;
}

export async function setSetting(key: string, value: string, db: CrmDatabase = getDb()): Promise<void> {
  await ensureSettingsSchema(db);
  await db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).run(key, value);
}

/** Запись нескольких настроек одним запросом — по той же причине, что и чтение. */
export async function setSettings(entries: Array<{ key: string; value: string }>, db: CrmDatabase = getDb()): Promise<void> {
  if (!entries.length) return;
  await ensureSettingsSchema(db);
  const rows = entries.map(() => "(?, ?, CURRENT_TIMESTAMP)").join(", ");
  await db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ${rows}
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`)
    .run(...entries.flatMap((entry) => [entry.key, entry.value]));
}

export async function listSettings(db: CrmDatabase = getDb()): Promise<Record<string, string>> {
  await ensureSettingsSchema(db);
  const rows = await db.prepare("SELECT key, value FROM app_settings").all<{ key: string; value: string }>();
  return { ...SETTING_DEFAULTS, ...Object.fromEntries(rows.map((row) => [row.key, row.value])) };
}
