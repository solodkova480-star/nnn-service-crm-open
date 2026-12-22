// Этот модуль лежит в горячем пути: его тянут пятьдесят три маршрута из
// шестидесяти семи. Всё, что здесь написано на верхнем уровне, исполняется при
// каждом холодном запуске каждого из них.
//
// Поэтому местная база и её справочники грузятся по требованию, а не сразу.
// На боевом сервере работает Postgres, и SQLite не открывается никогда — но
// раньше нативный модуль всё равно линковался, а справочник Toyota на двести
// восемьдесят девять килобайт разбирался, и это стоило времени на каждом
// первом запросе. Теперь до них доходит дело только при локальной разработке.
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { createCrmDatabase, type CrmDatabase } from "@/lib/database";
// Прайс поставщика — две тысячи символов, на холодный запуск не влияет.
import { fullOilCatalogProducts } from "@/lib/full-oil-catalog";
import { catalogProductCategory } from "@/lib/product-category";
import { normalizeVehicleIdentifier } from "@/lib/vehicle-identifier";

/** Нативный драйвер местной базы — только когда за ним действительно пришли. */
function openSqlite(file: string): Database.Database {
  const require = createRequire(import.meta.url);
  const Driver = require("better-sqlite3") as new (path: string) => Database.Database;
  return new Driver(file);
}

const databasePath = process.env.DATABASE_PATH
  ? path.resolve(/* turbopackIgnore: true */ process.env.DATABASE_PATH.trim())
  : path.join(process.cwd(), "data", "oil-crm.db");

const SCHEMA_VERSION = 19;
const globalForDb = globalThis as unknown as {
  oilCrmDb?: Database.Database;
  oilCrmSchemaVersion?: number;
  oilCrmCompatibilityDb?: CrmDatabase;
};

function getSqliteDb() {
  let db = globalForDb.oilCrmDb;
  if (!db) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    db = openSqlite(databasePath);
    db.pragma("busy_timeout = 5000");
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    globalForDb.oilCrmDb = db;
  }
  if (globalForDb.oilCrmSchemaVersion === SCHEMA_VERSION) return db;

  db.exec(`
  CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('mechanic', 'owner')),
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY,
    phone TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Через какое СТО-партнёра клиент пришёл (контрактный мотор с нашим
    -- обкаточным маслом). NULL — наш клиент. Ставится один раз при заведении
    -- карточки и не переписывается: владелец смотрит, откуда люди приходят.
    -- Без REFERENCES — wholesale_buyers объявлена ниже.
    workshop_id INTEGER
  );

  CREATE TABLE IF NOT EXISTS vehicles (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    vin TEXT NOT NULL UNIQUE,
    identifier_key TEXT NOT NULL DEFAULT '',
    plate TEXT NOT NULL,
    make TEXT NOT NULL,
    model TEXT NOT NULL,
    -- Откуда данные машины: 'file' — техпаспорт загружен, 'manual' — переписан
    -- с бумажного вручную, 'none' — со слов клиента.
    document_status TEXT NOT NULL DEFAULT 'none',
    year INTEGER,
    color TEXT NOT NULL DEFAULT '',
    engine_displacement_cc INTEGER,
    engine_power_kw REAL,
    engine_code TEXT NOT NULL DEFAULT '',
    body_code TEXT NOT NULL DEFAULT '',
    trim TEXT NOT NULL DEFAULT '',
    series TEXT NOT NULL DEFAULT '',
    drive_type TEXT NOT NULL DEFAULT '',
    fuel_type TEXT NOT NULL DEFAULT '',
    mileage_km INTEGER NOT NULL DEFAULT 0,
    estimated_daily_km INTEGER NOT NULL DEFAULT 0,
    mileage_estimated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    qr_public_id TEXT NOT NULL UNIQUE,
    client_access_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    viscosity TEXT NOT NULL,
    approvals TEXT NOT NULL,
    price_per_liter_tiyn INTEGER NOT NULL CHECK (price_per_liter_tiyn >= 0),
    -- Цена для клиента: наценка в процентах от закупки либо прямая цена за
    -- литр. Пустые они значат разное с нулём: пусто — «бери общую наценку
    -- сервиса», ноль — «продавай по закупке», поэтому без умолчаний.
    markup_percent REAL,
    sale_price_per_liter_tiyn INTEGER,
    -- Прямая цена литра из канистры: масло с собой стоит иначе, чем на посту,
    -- и владелец задаёт её отдельно. Пусто — наценка на канистры.
    canister_sale_price_per_liter_tiyn INTEGER,
    -- Масло больше не закупают: остаток может быть нулевым вечно, и это не
    -- повод кричать «пора заказывать».
    archived INTEGER NOT NULL DEFAULT 0,
    -- Что это за жидкость: масло, антифриз, тормозная, ГУР, другое. У не-масел
    -- в «вязкости» лежит тип («Super Long Life», «DOT 4»).
    category TEXT NOT NULL DEFAULT 'oil'
  );

  -- Piece goods are deliberately kept separate from oil containers: a motor,
  -- filter or spare part is counted in units and can never be consumed as ml.
  CREATE TABLE IF NOT EXISTS warehouse_items (
    id INTEGER PRIMARY KEY,
    sku TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'шт',
    quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
    cost_tiyn INTEGER NOT NULL DEFAULT 0 CHECK (cost_tiyn >= 0),
    sale_price_tiyn INTEGER NOT NULL DEFAULT 0 CHECK (sale_price_tiyn >= 0),
    availability TEXT NOT NULL DEFAULT 'available' CHECK (availability IN ('available', 'unavailable')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS warehouse_movements (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL REFERENCES warehouse_items(id),
    type TEXT NOT NULL CHECK (type IN ('receipt', 'sale', 'adjustment')),
    delta_quantity REAL NOT NULL CHECK (delta_quantity <> 0),
    balance_after_quantity REAL NOT NULL CHECK (balance_after_quantity >= 0),
    unit_cost_tiyn INTEGER NOT NULL DEFAULT 0 CHECK (unit_cost_tiyn >= 0),
    unit_sale_price_tiyn INTEGER NOT NULL DEFAULT 0 CHECK (unit_sale_price_tiyn >= 0),
    reference TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS vehicle_filter_cache (
    cache_key TEXT PRIMARY KEY,
    filters_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS containers (
    id INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id),
    code TEXT NOT NULL UNIQUE,
    nominal_ml INTEGER NOT NULL CHECK (nominal_ml > 0),
    remaining_ml INTEGER NOT NULL CHECK (remaining_ml >= 0),
    status TEXT NOT NULL CHECK (status IN ('sealed', 'open', 'empty', 'quarantine')),
    -- Во что обошёлся литр этой партии: по нему считается маржа на масле.
    cost_per_liter_tiyn INTEGER NOT NULL DEFAULT 0,
    -- Бочка или канистра. Из бочки льют клиентам на посту, канистру продают с
    -- собой или льют из неё же — цена за литр у них разная, и смешивать их в
    -- одном списке значило искать 208-литровую бочку среди литровок.
    kind TEXT NOT NULL DEFAULT 'drum' CHECK (kind IN ('drum', 'canister')),
    -- Цена клиенту, названная при приходе именно для этой тары. Сильнее
    -- наценки и цены каталога: канистру на полке продают по ценнику, а не
    -- по формуле. NULL — считать по наценке.
    sale_price_per_liter_tiyn INTEGER,
    opened_at TEXT
  );

  -- Соседние СТО, которые берут масло по оптовой цене. У каждого своя
  -- наценка: с кем-то договор один, с кем-то другой.
  CREATE TABLE IF NOT EXISTS wholesale_buyers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '',
    markup_percent REAL,
    active INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- Продажа масла отдельно от работы: канистра с собой после замены, случайный
  -- покупатель без машины, соседнее СТО по оптовой цене. Списание идёт через
  -- те же движения склада, а деньги и покупатель — здесь.
  CREATE TABLE IF NOT EXISTS oil_sales (
    id INTEGER PRIMARY KEY,
    container_id INTEGER NOT NULL REFERENCES containers(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    volume_ml INTEGER NOT NULL CHECK (volume_ml > 0),
    price_per_liter_tiyn INTEGER NOT NULL CHECK (price_per_liter_tiyn >= 0),
    cost_per_liter_tiyn INTEGER NOT NULL DEFAULT 0,
    amount_tiyn INTEGER NOT NULL CHECK (amount_tiyn >= 0),
    -- walk_in — случайный покупатель без карточки; workshop — СТО по опту;
    -- client — клиент сервиса, купивший масло с собой после замены.
    buyer_kind TEXT NOT NULL CHECK (buyer_kind IN ('walk_in', 'workshop', 'client')),
    workshop_id INTEGER REFERENCES wholesale_buyers(id),
    customer_id INTEGER REFERENCES customers(id),
    job_id INTEGER REFERENCES service_jobs(id),
    payment_method TEXT NOT NULL DEFAULT 'cash',
    -- Опт часто берут «под запись» и рассчитываются в конце смены.
    paid INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    sold_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Покупатель вернул канистру: масло легло обратно в тару, деньги отданы.
    -- Строка остаётся — в итогах дня она идёт возвратом, а не исчезает.
    returned_at TEXT,
    return_reason TEXT NOT NULL DEFAULT '',
    -- Заказ-наряд со склада: несколько строк одной продажи (масло, антифриз,
    -- фильтры) под одним кодом, одной оплатой и одним покупателем.
    order_code TEXT NOT NULL DEFAULT ''
  );
  -- Детали со склада запчастей, проданные с той же кассы: строка на позицию,
  -- под кодом заказа. Остаток списывает warehouse_movements (type='sale'), здесь —
  -- деньги, покупатель и оплата, как у oil_sales.
  CREATE TABLE IF NOT EXISTS storage_part_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_code TEXT NOT NULL DEFAULT '',
    item_id INTEGER NOT NULL REFERENCES warehouse_items(id),
    sku TEXT NOT NULL,
    name TEXT NOT NULL,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_price_tiyn INTEGER NOT NULL CHECK (unit_price_tiyn >= 0),
    cost_tiyn INTEGER NOT NULL DEFAULT 0,
    amount_tiyn INTEGER NOT NULL CHECK (amount_tiyn >= 0),
    buyer_kind TEXT NOT NULL CHECK (buyer_kind IN ('walk_in', 'workshop', 'client')),
    workshop_id INTEGER REFERENCES wholesale_buyers(id),
    customer_id INTEGER REFERENCES customers(id),
    payment_method TEXT NOT NULL DEFAULT 'cash',
    paid INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    sold_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    returned_at TEXT,
    return_reason TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    opened_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closed_at TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed'))
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
    mechanic_id INTEGER NOT NULL REFERENCES employees(id),
    status TEXT NOT NULL CHECK (status IN ('draft', 'awaiting_payment', 'receipt_verified', 'authorized', 'completed', 'cancelled')),
    payment_status TEXT NOT NULL CHECK (payment_status IN ('unpaid', 'receipt_submitted', 'receipt_verified', 'seen_by_mechanic', 'reconciled', 'rejected')),
    service_name TEXT NOT NULL,
    amount_tiyn INTEGER NOT NULL CHECK (amount_tiyn >= 0),
    expected_volume_ml INTEGER NOT NULL CHECK (expected_volume_ml >= 0),
    actual_volume_ml INTEGER,
    container_id INTEGER REFERENCES containers(id),
    mileage_km INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS receipts (
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    transaction_id TEXT NOT NULL UNIQUE,
    file_sha256 TEXT NOT NULL UNIQUE,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    amount_tiyn INTEGER NOT NULL,
    recipient TEXT NOT NULL,
    paid_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('verified', 'manual_review', 'rejected')),
    reasons TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS service_tokens (
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    receipt_id INTEGER NOT NULL REFERENCES receipts(id),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS stock_movements (
    id INTEGER PRIMARY KEY,
    container_id INTEGER NOT NULL REFERENCES containers(id),
    order_id INTEGER REFERENCES orders(id),
    job_id INTEGER REFERENCES service_jobs(id),
    type TEXT NOT NULL CHECK (type IN ('receipt', 'service', 'retail', 'loss', 'adjustment')),
    delta_ml INTEGER NOT NULL,
    balance_after_ml INTEGER NOT NULL,
    -- Причина списания или корректировки: без неё это не учёт, а способ
    -- спрятать недостачу.
    note TEXT NOT NULL DEFAULT '',
    -- Цена литра клиенту на момент списания. Маржа по прошлым периодам
    -- считалась по сегодняшней наценке и «плыла» при каждой её смене.
    sale_price_per_liter_tiyn INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS service_records (
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
    mechanic_id INTEGER NOT NULL REFERENCES employees(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    mileage_km INTEGER NOT NULL,
    volume_ml INTEGER NOT NULL,
    next_service_km INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS mileage_readings (
    id INTEGER PRIMARY KEY,
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
    order_id INTEGER REFERENCES orders(id),
    mileage_km INTEGER NOT NULL CHECK (mileage_km >= 0),
    source TEXT NOT NULL CHECK (source IN ('customer_reported', 'mechanic_verified')),
    verification_status TEXT NOT NULL CHECK (verification_status IN ('unverified', 'verified')),
    -- Проставляется, когда отметку признали ошибочной (опечатка в разряде).
    -- Историю не стираем, но из расчёта текущего пробега такие строки выпадают.
    corrected_at TEXT,
    recorded_by_type TEXT NOT NULL CHECK (recorded_by_type IN ('customer', 'employee')),
    recorded_by_id INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS vehicle_document_checks (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
    file_sha256 TEXT NOT NULL UNIQUE,
    original_name TEXT NOT NULL,
    parse_confidence REAL NOT NULL CHECK (parse_confidence >= 0 AND parse_confidence <= 100),
    extracted_fields TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('confirmed', 'manual_review')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS vehicle_media (
    id INTEGER PRIMARY KEY,
    vehicle_key TEXT NOT NULL UNIQUE,
    make TEXT NOT NULL,
    model TEXT NOT NULL,
    year INTEGER,
    image_url TEXT NOT NULL,
    source_page_url TEXT NOT NULL,
    source_title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    license_name TEXT NOT NULL DEFAULT '',
    license_url TEXT NOT NULL DEFAULT '',
    match_confidence TEXT NOT NULL CHECK (match_confidence IN ('exact_year', 'model', 'fallback')),
    checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS earnings (
    id INTEGER PRIMARY KEY,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
    amount_tiyn INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'accrued' CHECK (status IN ('accrued', 'approved', 'paid')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS oil_specifications (
    id INTEGER PRIMARY KEY,
    manufacturer TEXT NOT NULL,
    model TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    body_code TEXT NOT NULL DEFAULT '',
    engine_code TEXT NOT NULL DEFAULT '',
    engine_description TEXT NOT NULL DEFAULT '',
    manual_code TEXT NOT NULL,
    powertrain TEXT NOT NULL,
    market TEXT NOT NULL,
    recommended_viscosity TEXT NOT NULL,
    allowed_viscosities TEXT NOT NULL,
    approvals TEXT NOT NULL,
    capacity_without_filter_l REAL NOT NULL,
    capacity_with_filter_l REAL NOT NULL,
    manufacturer_oil_text TEXT NOT NULL,
    verification_status TEXT NOT NULL,
    source_url TEXT NOT NULL,
    source_last_modified TEXT,
    source_checked_at TEXT NOT NULL,
    UNIQUE(source_url, body_code, engine_code, recommended_viscosity, capacity_with_filter_l)
  );

  CREATE TABLE IF NOT EXISTS managers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS manager_payments (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    manager_id INTEGER NOT NULL REFERENCES managers(id),
    amount_tiyn INTEGER NOT NULL CHECK (amount_tiyn >= 0),
    method TEXT NOT NULL CHECK (method IN ('kaspi', 'transfer', 'cash', 'card', 'other')),
    payment_method TEXT NOT NULL DEFAULT 'transfer' CHECK (payment_method IN ('kaspi', 'transfer', 'cash', 'card', 'other')),
    status TEXT NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
    reference TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS service_jobs (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
    -- Пусто, пока механика не назначили: на приёмке его могут не выбрать,
    -- тогда менеджер ставит его позже в очереди.
    mechanic_id INTEGER REFERENCES employees(id),
    manager_id INTEGER NOT NULL REFERENCES managers(id),
    payment_id INTEGER NOT NULL REFERENCES manager_payments(id),
    service_scope TEXT NOT NULL CHECK (service_scope IN ('engine', 'transmission', 'both', 'filters')),
    status TEXT NOT NULL CHECK (status IN ('ready', 'in_progress', 'completed', 'cancelled')),
    initial_mileage_km INTEGER NOT NULL DEFAULT 0,
    -- Подобранные фильтры: у работы «только фильтры» это всё её содержимое.
    service_filters TEXT NOT NULL DEFAULT '{}',
    -- Переделка по гарантии: ссылка на работу, которую исправляем.
    warranty_for_job_id INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS service_job_items (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES service_jobs(id),
    system TEXT NOT NULL CHECK (system IN ('engine', 'transmission')),
    variant_code TEXT NOT NULL DEFAULT '',
    product_id INTEGER NOT NULL REFERENCES products(id),
    container_id INTEGER NOT NULL REFERENCES containers(id),
    expected_volume_ml INTEGER NOT NULL CHECK (expected_volume_ml > 0),
    -- Эталон коридора для механика: сверенная при приёмке ёмкость.
    reference_volume_ml INTEGER,
    actual_volume_ml INTEGER,
    selection_source TEXT NOT NULL DEFAULT '',
    selection_source_url TEXT NOT NULL DEFAULT '',
    selection_confidence TEXT NOT NULL DEFAULT 'manual' CHECK (selection_confidence IN ('confirmed','manual')),
    selection_evidence TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(job_id, system)
  );

  CREATE TABLE IF NOT EXISTS service_job_tokens (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES service_jobs(id),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS service_job_earnings (
    id INTEGER PRIMARY KEY,
    -- Не UNIQUE: ставка начисляется по позициям тому, кто их закрыл, и у
    -- работы, которую доделывал второй механик, две строки начисления.
    job_id INTEGER NOT NULL REFERENCES service_jobs(id),
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    amount_tiyn INTEGER NOT NULL CHECK (amount_tiyn >= 0),
    status TEXT NOT NULL DEFAULT 'accrued' CHECK (status IN ('accrued','approved','paid')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS service_job_records (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES service_jobs(id),
    item_id INTEGER NOT NULL UNIQUE REFERENCES service_job_items(id),
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
    mechanic_id INTEGER NOT NULL REFERENCES employees(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    system TEXT NOT NULL CHECK (system IN ('engine','transmission')),
    mileage_km INTEGER NOT NULL,
    volume_ml INTEGER NOT NULL,
    next_service_km INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS service_reminders (
    id INTEGER PRIMARY KEY,
    -- NULL — напоминание об обкатке контрактного мотора: заливка была на СТО,
    -- записи о работе у нас нет. Несколько NULL уживаются с UNIQUE.
    service_record_id INTEGER UNIQUE REFERENCES service_job_records(id),
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
    system TEXT NOT NULL CHECK (system IN ('engine','transmission')),
    channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp')),
    target_mileage_km INTEGER NOT NULL,
    estimated_daily_km INTEGER NOT NULL CHECK (estimated_daily_km > 0),
    scheduled_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','ready','sent','cancelled','failed')),
    message TEXT NOT NULL,
    sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_orders_vehicle ON orders(vehicle_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_mileage_vehicle ON mileage_readings(vehicle_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_events(entity_type, entity_id);
  CREATE INDEX IF NOT EXISTS idx_oil_specs_body_engine ON oil_specifications(body_code, engine_code);
  CREATE INDEX IF NOT EXISTS idx_oil_specs_vehicle ON oil_specifications(manufacturer, model_slug, engine_code);
  CREATE INDEX IF NOT EXISTS idx_service_jobs_mechanic ON service_jobs(mechanic_id, status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_job_items_job ON service_job_items(job_id);
  CREATE INDEX IF NOT EXISTS idx_service_reminders_due ON service_reminders(status, scheduled_at);
  CREATE INDEX IF NOT EXISTS idx_warehouse_items_availability ON warehouse_items(availability, category, name);
  CREATE INDEX IF NOT EXISTS idx_warehouse_movements_item ON warehouse_movements(item_id, id DESC);
  `);

  // Работа без механика: заказ оформляется, пока неизвестно, кто его возьмёт.
  // Снять NOT NULL с колонки SQLite не умеет, поэтому таблица пересобирается по
  // той же документированной процедуре, что и ниже. Условие смотрит на саму
  // колонку: на новой базе схема уже правильная, и пересборка не запускается.
  const jobsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='service_jobs'").get() as { sql?: string } | undefined)?.sql ?? "";
  if (jobsSql && /mechanic_id\s+INTEGER\s+NOT\s+NULL/i.test(jobsSql)) {
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec(`BEGIN;
        CREATE TABLE service_jobs_nomech (
          id INTEGER PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id),
          vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
          mechanic_id INTEGER REFERENCES employees(id),
          manager_id INTEGER NOT NULL REFERENCES managers(id),
          payment_id INTEGER NOT NULL REFERENCES manager_payments(id),
          service_scope TEXT NOT NULL CHECK (service_scope IN ('engine', 'transmission', 'both', 'filters')),
          status TEXT NOT NULL CHECK (status IN ('ready', 'in_progress', 'completed', 'cancelled')),
          initial_mileage_km INTEGER NOT NULL DEFAULT 0,
          service_filters TEXT NOT NULL DEFAULT '{}',
          warranty_for_job_id INTEGER,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          completed_at TEXT
        );
        INSERT INTO service_jobs_nomech (id, code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id,
            service_scope, status, initial_mileage_km, service_filters, warranty_for_job_id, created_at, completed_at)
          SELECT id, code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id,
            service_scope, status, initial_mileage_km, service_filters, warranty_for_job_id, created_at, completed_at
          FROM service_jobs;
        DROP TABLE service_jobs;
        ALTER TABLE service_jobs_nomech RENAME TO service_jobs;
        CREATE INDEX IF NOT EXISTS idx_service_jobs_mechanic ON service_jobs(mechanic_id, status, created_at DESC);
        COMMIT;`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  // Напоминание об обкатке контрактного мотора живёт без записи о работе:
  // масло залили на СТО-партнёре, а к нам клиент приедет на первую замену.
  // Снять NOT NULL с service_record_id SQLite не умеет — пересборка по той же
  // процедуре, что у service_jobs выше; на новой базе колонка уже без NOT NULL.
  const remindersSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='service_reminders'").get() as { sql?: string } | undefined)?.sql ?? "";
  if (remindersSql && /service_record_id\s+INTEGER\s+NOT\s+NULL/i.test(remindersSql)) {
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec(`BEGIN;
        CREATE TABLE service_reminders_nullrec (
          id INTEGER PRIMARY KEY,
          service_record_id INTEGER UNIQUE REFERENCES service_job_records(id),
          customer_id INTEGER NOT NULL REFERENCES customers(id),
          vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
          system TEXT NOT NULL CHECK (system IN ('engine','transmission')),
          channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp')),
          target_mileage_km INTEGER NOT NULL,
          estimated_daily_km INTEGER NOT NULL CHECK (estimated_daily_km > 0),
          scheduled_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','ready','sent','cancelled','failed')),
          message TEXT NOT NULL,
          sent_at TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO service_reminders_nullrec (id, service_record_id, customer_id, vehicle_id, system, channel, target_mileage_km,
            estimated_daily_km, scheduled_at, status, message, sent_at, created_at)
          SELECT id, service_record_id, customer_id, vehicle_id, system, channel, target_mileage_km,
            estimated_daily_km, scheduled_at, status, message, sent_at, created_at
          FROM service_reminders;
        DROP TABLE service_reminders;
        ALTER TABLE service_reminders_nullrec RENAME TO service_reminders;
        CREATE INDEX IF NOT EXISTS idx_service_reminders_due ON service_reminders(status, scheduled_at);
        COMMIT;`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  // Начисления по позициям (аудит #21): у старых локальных баз job_id UNIQUE —
  // SQLite не умеет снять ограничение, таблица пересобирается.
  const earningsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='service_job_earnings'").get() as { sql?: string } | undefined)?.sql ?? "";
  if (/job_id\s+INTEGER\s+NOT\s+NULL\s+UNIQUE/i.test(earningsSql)) {
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec(`BEGIN;
        CREATE TABLE service_job_earnings_rebuilt (
          id INTEGER PRIMARY KEY,
          job_id INTEGER NOT NULL REFERENCES service_jobs(id),
          employee_id INTEGER NOT NULL REFERENCES employees(id),
          amount_tiyn INTEGER NOT NULL CHECK (amount_tiyn >= 0),
          status TEXT NOT NULL DEFAULT 'accrued' CHECK (status IN ('accrued','approved','paid')),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO service_job_earnings_rebuilt (id, job_id, employee_id, amount_tiyn, status, created_at)
          SELECT id, job_id, employee_id, amount_tiyn, status, created_at FROM service_job_earnings;
        DROP TABLE service_job_earnings;
        ALTER TABLE service_job_earnings_rebuilt RENAME TO service_job_earnings;
        CREATE INDEX IF NOT EXISTS idx_service_job_earnings_job ON service_job_earnings(job_id);
        COMMIT;`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  // Услуга «только фильтры»: у старых локальных баз CHECK на service_scope без
  // 'filters' — SQLite не умеет менять CHECK, таблица пересобирается по
  // документированной процедуре (FK выключены, ссылки по имени сохраняются).
  const serviceJobsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='service_jobs'").get() as { sql?: string } | undefined)?.sql ?? "";
  if (serviceJobsSql && !serviceJobsSql.includes("'filters'")) {
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec(`BEGIN;
        CREATE TABLE service_jobs_rebuilt (
          id INTEGER PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          customer_id INTEGER NOT NULL REFERENCES customers(id),
          vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
          mechanic_id INTEGER NOT NULL REFERENCES employees(id),
          manager_id INTEGER NOT NULL REFERENCES managers(id),
          payment_id INTEGER NOT NULL REFERENCES manager_payments(id),
          service_scope TEXT NOT NULL CHECK (service_scope IN ('engine', 'transmission', 'both', 'filters')),
          status TEXT NOT NULL CHECK (status IN ('ready', 'in_progress', 'completed', 'cancelled')),
          initial_mileage_km INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          completed_at TEXT
        );
        INSERT INTO service_jobs_rebuilt (id, code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km, created_at, completed_at)
          SELECT id, code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km, created_at, completed_at FROM service_jobs;
        DROP TABLE service_jobs;
        ALTER TABLE service_jobs_rebuilt RENAME TO service_jobs;
        CREATE INDEX IF NOT EXISTS idx_service_jobs_mechanic ON service_jobs(mechanic_id, status, created_at DESC);
        COMMIT;`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  const vehicleColumns = db.prepare("PRAGMA table_info(vehicles)").all() as { name: string }[];
  if (!vehicleColumns.some((column) => column.name === "color")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN color TEXT NOT NULL DEFAULT ''");
  }
  if (!vehicleColumns.some((column) => column.name === "estimated_daily_km")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN estimated_daily_km INTEGER NOT NULL DEFAULT 0");
  }
  if (!vehicleColumns.some((column) => column.name === "mileage_estimated_at")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN mileage_estimated_at TEXT NOT NULL DEFAULT ''");
    db.exec("UPDATE vehicles SET mileage_estimated_at = CURRENT_TIMESTAMP WHERE mileage_estimated_at = ''");
  }
  if (!vehicleColumns.some((column) => column.name === "engine_displacement_cc")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN engine_displacement_cc INTEGER");
    db.exec("ALTER TABLE vehicles ADD COLUMN engine_power_kw REAL");
    db.exec("ALTER TABLE vehicles ADD COLUMN engine_code TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE vehicles ADD COLUMN body_code TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE vehicles ADD COLUMN trim TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE vehicles ADD COLUMN series TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE vehicles ADD COLUMN drive_type TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE vehicles ADD COLUMN fuel_type TEXT NOT NULL DEFAULT ''");
  }
  if (!vehicleColumns.some((column) => column.name === "identifier_key")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN identifier_key TEXT NOT NULL DEFAULT ''");
  }
  if (!vehicleColumns.some((column) => column.name === "client_access_id")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN client_access_id TEXT NOT NULL DEFAULT ''");
  }
  if (!vehicleColumns.some((column) => column.name === "released_at")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN released_at TEXT");
  }
  if (!vehicleColumns.some((column) => column.name === "document_status")) {
    db.exec("ALTER TABLE vehicles ADD COLUMN document_status TEXT NOT NULL DEFAULT 'none'");
    // У машин с загруженным техпаспортом отметка «файл» — по журналу проверок.
    db.exec("UPDATE vehicles SET document_status = 'file' WHERE EXISTS (SELECT 1 FROM vehicle_document_checks d WHERE d.vehicle_id = vehicles.id)");
  }
  // Цена масла клиенту: наценка в процентах от закупки либо прямая цена за
  // литр. Обе пустые у масла, которое владелец ещё не трогал — тогда
  // работает общая наценка сервиса.
  const productColumns = db.prepare("PRAGMA table_info(products)").all() as { name: string }[];
  if (!productColumns.some((column) => column.name === "markup_percent")) {
    db.exec("ALTER TABLE products ADD COLUMN markup_percent REAL");
  }
  if (!productColumns.some((column) => column.name === "sale_price_per_liter_tiyn")) {
    db.exec("ALTER TABLE products ADD COLUMN sale_price_per_liter_tiyn INTEGER");
  }
  if (!productColumns.some((column) => column.name === "canister_sale_price_per_liter_tiyn")) {
    db.exec("ALTER TABLE products ADD COLUMN canister_sale_price_per_liter_tiyn INTEGER");
  }
  if (!productColumns.some((column) => column.name === "archived")) {
    db.exec("ALTER TABLE products ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  }
  if (!productColumns.some((column) => column.name === "category")) {
    db.exec("ALTER TABLE products ADD COLUMN category TEXT NOT NULL DEFAULT 'oil'");
  }
  const containerColumns = db.prepare("PRAGMA table_info(containers)").all() as { name: string }[];
  if (!containerColumns.some((column) => column.name === "cost_per_liter_tiyn")) {
    db.exec("ALTER TABLE containers ADD COLUMN cost_per_liter_tiyn INTEGER NOT NULL DEFAULT 0");
  }
  if (!containerColumns.some((column) => column.name === "kind")) {
    db.exec("ALTER TABLE containers ADD COLUMN kind TEXT NOT NULL DEFAULT 'drum' CHECK (kind IN ('drum', 'canister'))");
    // Что уже стоит на складе, раскладываем по объёму: мелкая тара — канистры.
    db.exec("UPDATE containers SET kind = 'canister' WHERE nominal_ml < 20000");
  }
  if (!containerColumns.some((column) => column.name === "sale_price_per_liter_tiyn")) {
    db.exec("ALTER TABLE containers ADD COLUMN sale_price_per_liter_tiyn INTEGER");
  }
  const saleColumns = db.prepare("PRAGMA table_info(oil_sales)").all() as { name: string }[];
  if (saleColumns.length && !saleColumns.some((column) => column.name === "order_code")) {
    db.exec("ALTER TABLE oil_sales ADD COLUMN order_code TEXT NOT NULL DEFAULT ''");
  }
  if (saleColumns.length && !saleColumns.some((column) => column.name === "returned_at")) {
    db.exec("ALTER TABLE oil_sales ADD COLUMN returned_at TEXT");
    db.exec("ALTER TABLE oil_sales ADD COLUMN return_reason TEXT NOT NULL DEFAULT ''");
  }
  const customerColumns = db.prepare("PRAGMA table_info(customers)").all() as { name: string }[];
  if (!customerColumns.some((column) => column.name === "merged_into_id")) {
    db.exec("ALTER TABLE customers ADD COLUMN merged_into_id INTEGER");
  }
  if (!customerColumns.some((column) => column.name === "workshop_id")) {
    db.exec("ALTER TABLE customers ADD COLUMN workshop_id INTEGER");
  }
  const paymentColumns = db.prepare("PRAGMA table_info(manager_payments)").all() as { name: string }[];
  if (!paymentColumns.some((column) => column.name === "payment_method")) {
    db.exec("ALTER TABLE manager_payments ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'transfer'");
  }
  const movementColumns = db.prepare("PRAGMA table_info(stock_movements)").all() as { name: string }[];
  if (!movementColumns.some((column) => column.name === "job_id")) {
    db.exec("ALTER TABLE stock_movements ADD COLUMN job_id INTEGER REFERENCES service_jobs(id)");
  }
  if (!movementColumns.some((column) => column.name === "note")) {
    db.exec("ALTER TABLE stock_movements ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  }
  if (!movementColumns.some((column) => column.name === "sale_price_per_liter_tiyn")) {
    db.exec("ALTER TABLE stock_movements ADD COLUMN sale_price_per_liter_tiyn INTEGER");
  }
  const jobItemColumns = db.prepare("PRAGMA table_info(service_job_items)").all() as { name: string }[];
  if (!jobItemColumns.some((column) => column.name === "selection_source")) {
    db.exec("ALTER TABLE service_job_items ADD COLUMN selection_source TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE service_job_items ADD COLUMN selection_source_url TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE service_job_items ADD COLUMN selection_confidence TEXT NOT NULL DEFAULT 'manual'");
    db.exec("ALTER TABLE service_job_items ADD COLUMN selection_evidence TEXT NOT NULL DEFAULT '{}'");
  }
  if (!jobItemColumns.some((column) => column.name === "reference_volume_ml")) {
    db.exec("ALTER TABLE service_job_items ADD COLUMN reference_volume_ml INTEGER");
  }
  const jobColumns = db.prepare("PRAGMA table_info(service_jobs)").all() as { name: string }[];
  if (!jobColumns.some((column) => column.name === "service_filters")) {
    db.exec("ALTER TABLE service_jobs ADD COLUMN service_filters TEXT NOT NULL DEFAULT '{}'");
  }
  if (!jobColumns.some((column) => column.name === "warranty_for_job_id")) {
    db.exec("ALTER TABLE service_jobs ADD COLUMN warranty_for_job_id INTEGER");
  }

  const seedDemoData = process.env.NODE_ENV !== "production" || process.env.SEED_DEMO_DATA === "true";
  const seed = db.transaction(() => {
  db.prepare("INSERT OR IGNORE INTO employees (id, name, role) VALUES (1, 'Тимур', 'mechanic'), (2, 'Владелец', 'owner')").run();
  db.prepare("INSERT OR IGNORE INTO employees (id, name, role) VALUES (3, 'Арман', 'mechanic')").run();
  db.prepare("INSERT OR IGNORE INTO managers (id, name) VALUES (1, 'Менеджер точки')").run();
  if (seedDemoData) {
    db.prepare("INSERT OR IGNORE INTO customers (id, phone, name) VALUES (1, '+7 777 123 45 67', 'Алексей')").run();
    db.prepare(`INSERT OR IGNORE INTO vehicles
      (id, customer_id, vin, plate, make, model, year, mileage_km, qr_public_id, client_access_id)
      VALUES (1, 1, 'JTNBE46KX03012345', '777 ABC 02', 'Toyota', 'Camry', 2018, 86420, 'car_demo_camry', ?)`)
      .run(`client_${randomUUID()}`);
  }
  db.prepare(`INSERT OR IGNORE INTO products
    (id, name, viscosity, approvals, price_per_liter_tiyn)
    VALUES (1, 'Mobil 1 ESP', '5W-30', 'API SP · ACEA C3', 450000)`).run();
  const insertCatalogProduct = db.prepare(`INSERT OR IGNORE INTO products
    (id, name, viscosity, approvals, price_per_liter_tiyn) VALUES (?, ?, ?, ?, ?)`);
  for (const product of [
    [2, "United Oil GOLD 5W-30 C3 / DEXOS 2", "5W-30", "API SP · ILSAC GF-6 · ACEA C3 · DEXOS 2", 370000],
    [3, "United Oil GX PLUS 5W-30", "5W-30", "API SP · ILSAC GF-6 · FORD WSS-M2C961-A1", 304500],
    [4, "United Oil DURASYN DX-1 0W-20", "0W-20", "API SP · ILSAC GF-6 · DEXOS 1 Gen 2/3 · TOYOTA · NISSAN", 410000],
    [5, "United Oil GL-4 Unigear 75W-90", "75W-90", "API GL-4", 360000],
    [6, "United Oil ATF DIII Mercon", "ATF", "DEXRON III · DEXRON II · MERCON", 300000],
    [7, "United Oil ATF Multi 4/5/6 Speed", "ATF", "Toyota T-IV · Nissan Matic D/J/K/W · Honda Z1 · Mitsubishi SP-III", 335000],
    [8, "United Oil ATF WS", "ATF", "Toyota ATF WS · Lexus ATF WS", 420000],
  ] as const) insertCatalogProduct.run(...product);
  const upsertPriceProduct = db.prepare(`INSERT INTO products
    (id, name, viscosity, approvals, price_per_liter_tiyn, category) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,
      viscosity=excluded.viscosity,
      approvals=excluded.approvals,
      price_per_liter_tiyn=excluded.price_per_liter_tiyn,
      category=excluded.category`);
  for (const product of fullOilCatalogProducts) upsertPriceProduct.run(
    product.id,
    product.name,
    product.viscosity,
    product.approvals,
    product.pricePerLiterTiyn,
    catalogProductCategory(product.name, product.viscosity),
  );
  if (seedDemoData) {
    const insertContainer = db.prepare(`INSERT OR IGNORE INTO containers
      (id, product_id, code, nominal_ml, remaining_ml, status, opened_at)
      VALUES (?, ?, ?, 20000, 20000, 'open', CURRENT_TIMESTAMP)`);
    for (const container of [
      [2, 2, "BARREL-UO-GOLD-5W30-001"],
      [3, 3, "BARREL-UO-GX-5W30-001"],
      [4, 4, "BARREL-UO-DX1-0W20-001"],
      [5, 5, "BARREL-UO-GL4-75W90-001"],
      [6, 6, "BARREL-UO-ATF-DIII-001"],
      [7, 7, "BARREL-UO-ATF-MULTI-001"],
      [8, 8, "BARREL-UO-ATF-WS-001"],
    ] as const) insertContainer.run(...container);
    db.prepare(`INSERT OR IGNORE INTO containers
      (id, product_id, code, nominal_ml, remaining_ml, status, opened_at)
      VALUES (1, 1, 'BARREL-MOBIL-001', 20000, 14800, 'open', CURRENT_TIMESTAMP)`).run();
    db.prepare(`INSERT OR IGNORE INTO shifts
      (id, employee_id, status) VALUES (1, 1, 'open')`).run();
    db.prepare(`INSERT OR IGNORE INTO orders
      (id, code, customer_id, vehicle_id, mechanic_id, status, payment_status, service_name, amount_tiyn, expected_volume_ml, container_id, mileage_km)
      VALUES (1, 'MS-1048', 1, 1, 1, 'awaiting_payment', 'unpaid', 'Замена моторного масла', 1800000, 4200, 1, 87210)`).run();
    db.prepare(`INSERT OR IGNORE INTO mileage_readings
      (id, vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
      SELECT 1, id, mileage_km, 'mechanic_verified', 'verified', 'employee', 1, 'Начальное подтвержденное показание'
      FROM vehicles WHERE id = 1`).run();
    db.prepare(`UPDATE mileage_readings SET mileage_km = (SELECT mileage_km FROM vehicles WHERE id = 1)
      WHERE id = 1 AND note = 'Начальное подтвержденное показание'`).run();
  }

  const insertOilSpec = db.prepare(`INSERT OR IGNORE INTO oil_specifications
    (manufacturer, model, model_slug, body_code, engine_code, engine_description, manual_code, powertrain,
     market, recommended_viscosity, allowed_viscosities, approvals, capacity_without_filter_l,
     capacity_with_filter_l, manufacturer_oil_text, verification_status, source_url,
     source_last_modified, source_checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Двести восемьдесят девять килобайт разбираются здесь, внутри наполнения
  // местной базы, а не при загрузке модуля. На боевом сервере этот код не
  // вызывается, и файл даже не читается.
  const toyotaOilData = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "src", "data", "toyota-oem-oil-specs.json"), "utf8"),
  ) as { records: Array<Record<string, string | number | null | string[]>> };
  for (const record of toyotaOilData.records as Array<Record<string, never>>) {
    insertOilSpec.run(
      record.manufacturer, record.model, record.model_slug, record.body_code, record.engine_code,
      record.engine_description, record.manual_code, record.powertrain, record.market,
      record.recommended_viscosity, JSON.stringify(record.allowed_viscosities), JSON.stringify(record.approvals),
      record.capacity_without_filter_l, record.capacity_with_filter_l, record.manufacturer_oil_text,
      record.verification_status, record.source_url, record.source_last_modified, record.source_checked_at,
    );
  }
  });
  seed();

  const identifiers = db.prepare("SELECT id, vin, identifier_key AS identifierKey FROM vehicles ORDER BY id")
    .all() as Array<{ id: number; vin: string; identifierKey: string }>;
  const normalizedIdentifiers = identifiers.map((vehicle) => ({
    ...vehicle,
    normalized: normalizeVehicleIdentifier(vehicle.vin) || `UNKNOWN${vehicle.id}`,
  }));
  const occupied = new Map<string, number>();
  for (const vehicle of normalizedIdentifiers) {
    const previousId = occupied.get(vehicle.normalized);
    if (previousId !== undefined) {
      throw new Error(`Обнаружены дубликаты VIN/FRAME после нормализации: автомобили #${previousId} и #${vehicle.id}. Требуется ручное объединение карточек.`);
    }
    occupied.set(vehicle.normalized, vehicle.id);
  }
  // Recompute every key when normalization rules change. Dropping only the
  // derived index avoids transient collisions with keys produced by an older
  // normalizer; the raw VIN/FRAME records remain untouched.
  db.exec("DROP INDEX IF EXISTS idx_vehicles_identifier_key");
  const updateIdentifier = db.prepare("UPDATE vehicles SET identifier_key=? WHERE id=?");
  for (const vehicle of normalizedIdentifiers) {
    if (vehicle.identifierKey !== vehicle.normalized) updateIdentifier.run(vehicle.normalized, vehicle.id);
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_identifier_key ON vehicles(identifier_key) WHERE identifier_key <> ''");
  const vehiclesMissingClientAccess = db.prepare("SELECT id FROM vehicles WHERE client_access_id = '' OR client_access_id IS NULL")
    .all() as Array<{ id: number }>;
  const updateClientAccess = db.prepare("UPDATE vehicles SET client_access_id = ? WHERE id = ?");
  for (const vehicle of vehiclesMissingClientAccess) {
    updateClientAccess.run(`client_${randomUUID()}`, vehicle.id);
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_client_access ON vehicles(client_access_id) WHERE client_access_id <> ''");
  globalForDb.oilCrmSchemaVersion = SCHEMA_VERSION;
  return db;
}

export function getDb(): CrmDatabase {
  if (!globalForDb.oilCrmCompatibilityDb) {
    globalForDb.oilCrmCompatibilityDb = createCrmDatabase(getSqliteDb);
  }
  return globalForDb.oilCrmCompatibilityDb;
}

export async function audit(
  actorType: string,
  actorId: string | number,
  action: string,
  entityType: string,
  entityId: string | number,
  details: Record<string, unknown> = {},
  database: CrmDatabase = getDb(),
) {
  await database.prepare(`INSERT INTO audit_events
    (actor_type, actor_id, action, entity_type, entity_id, details)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    actorType,
    String(actorId),
    action,
    entityType,
    String(entityId),
    JSON.stringify(details),
  );
}

export type { CrmDatabase, DbRunResult, DbStatement, Row } from "@/lib/database";
