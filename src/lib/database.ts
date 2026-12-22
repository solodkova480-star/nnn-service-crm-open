import type Database from "better-sqlite3";
import postgres from "postgres";

export type Row = Record<string, unknown>;

export type DbRunResult = {
  changes: number;
  lastInsertRowid: number;
};

export interface DbStatement {
  get<T extends Row = Row>(...params: unknown[]): Promise<T | undefined>;
  all<T extends Row = Row>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<DbRunResult>;
}

export interface CrmDatabase {
  readonly dialect: "postgres" | "sqlite";
  prepare(query: string): DbStatement;
  transaction<T>(callback: (tx: CrmDatabase) => Promise<T>): Promise<T>;
}

type PostgresExecutor = ReturnType<typeof postgres>;

// ВАЖНО: через Transaction Pooler Supabase (порт 6543) эти параметры сессии
// НЕ применяются — серверное соединение общее, и настройки одного клиента к
// нему не привязываются. На бою запрос ждал блокировку 35 секунд при «лимите»
// в три. Настоящие лимиты стоят на роли базы: см. миграцию
// 202609110001_role_timeouts.sql. Здесь они остаются для прямого подключения
// и локальной разработки.
// These are PostgreSQL startup parameters, not client-side Promise timers.
// They therefore stop an active statement or a lock wait on the database
// connection instead of returning an HTTP response while the one Supavisor
// connection keeps working in the background.  The limits deliberately leave
// normal manager/owner reports ample room, while preventing Vercel's 300 s
// function timeout when a migration lock or a bad query is encountered.
const SERVERLESS_STATEMENT_TIMEOUT_MS = 15_000;
const SERVERLESS_LOCK_TIMEOUT_MS = 3_000;
const SERVERLESS_IDLE_TRANSACTION_TIMEOUT_MS = 15_000;

const globalForDatabase = globalThis as unknown as {
  oilCrmPostgres?: PostgresExecutor;
  /** Когда база в последний раз ответила. По нему видно, что соединение простаивало. */
  oilCrmLastReply?: number;
};

/**
 * Сколько запрос к базе может ждать ответа, прежде чем мы перестанем ждать.
 *
 * Серверные таймауты (statement_timeout и остальные ниже) срабатывают, только
 * когда запрос уже исполняется на базе. Но соединение может застрять раньше:
 * пулер принял его и поставил в очередь за свободным слотом, или сокет умер, а
 * клиент об этом не знает. Тогда ни один серверный лимит не поможет — запрос
 * висит до сетевого таймаута, а с одним соединением на инстанс за ним встают
 * и все остальные. Так выглядело «то работает за 60 мс, то висит минуту».
 *
 * Восемь секунд — с запасом: живая база в том же регионе отвечает за десятки
 * миллисекунд, и столько не отвечает только соединение, которое уже не вернётся.
 */
/**
 * Сколько соединений с базой держать открытыми.
 *
 * Значение приходит из окружения: на своём сервере в docker-compose стоит
 * десяток, на serverless переменной нет и остаётся одно — там больше и нельзя.
 */
const POOL_MAX = Math.max(1, Math.min(50, Number(process.env.POSTGRES_POOL_MAX) || 1));

/**
 * Через сколько секунд простоя драйвер сам закрывает соединение (idle_timeout).
 * На serverless — десять: пулер Supabase всё равно закрыл бы спящий сокет со
 * своей стороны. На своём сервере задаётся переменной окружения.
 */
const IDLE_TIMEOUT_SECONDS = Number(process.env.POSTGRES_IDLE_TIMEOUT) || 10;

const QUERY_DEADLINE_MS = 20_000;
/**
 * Сколько получает на выполнение запрос, который долго простоял в очереди.
 * Раньше срок очереди и срок выполнения были общими: запрос, дождавшийся своей
 * очереди за зависшим соседом на девятнадцатой секунде, получал отказ через
 * секунду после старта — хотя соединение к тому времени уже сменили на свежее,
 * и ответ пришёл бы за миллисекунды. Пять секунд свежему соединению хватает с
 * запасом, а потолок «очередь + выполнение» остаётся ниже срока маршрута.
 */
const MIN_RUN_BUDGET_MS = 5_000;

/**
 * Быстрая замена information_schema.columns.
 *
 * Системный вид information_schema.columns на Supabase отвечает секундами:
 * он проверяет права на каждую колонку каждой таблицы всех схем — включая
 * расширения, auth и storage, — и только потом фильтрует по имени таблицы.
 * Каталожные таблицы pg_attribute и pg_class отдают тот же ответ за
 * миллисекунды. Подзапрос повторяет имена колонок исходного вида, поэтому
 * прежние условия WHERE (table_schema, table_name, column_name) работают как
 * были. Признак обязательности тоже повторён под именем is_nullable ('YES' или
 * 'NO'): без него проверка «снято ли NOT NULL» падала с «column is_nullable
 * does not exist», и приёмка переставала создавать заказы — в pg_attribute это
 * поле называется attnotnull и означает обратное.
 */
export const PG_COLUMNS = `(SELECT n.nspname AS table_schema, c.relname AS table_name, a.attname AS column_name,
    CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f')) AS columns`;

/**
 * Читающий запрос можно безбоязненно повторить: он ничего не меняет.
 * Всё остальное — вставки, правки, создание схем — повтору не подлежит.
 */
function isReadOnly(query: string): boolean {
  return /^\s*(select|with|show|pragma)\b/i.test(query);
}

/**
 * Отказы базы, у которых есть понятная человеку причина.
 *
 * Механик читал «canceling statement due to lock timeout» и не понимал, что
 * делать. Повторять такие запросы нельзя: соединение живое и исправное, просто
 * кто-то другой держит ту же строку или запрос оказался слишком тяжёлым.
 */
const DATABASE_MESSAGES: Record<string, string> = {
  "55P03": "Эту запись сейчас редактирует кто-то другой. Подождите пару секунд и повторите.",
  "57014": "Запрос к базе занял слишком долго и был остановлен. Повторите ещё раз.",
  "40P01": "Две операции столкнулись на одной записи. Повторите действие.",
  "53300": "База не принимает новые подключения — слишком много одновременных. Повторите через минуту.",
};

/** Понятный текст отказа базы, если он известен. */
export function describeDatabaseError(error: unknown): string | null {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  return DATABASE_MESSAGES[code] ?? null;
}

/** Стоит ли повторить запрос на свежем соединении. */
function isRetryable(error: unknown): boolean {
  return error instanceof DatabaseUnavailableError || isConnectionFailure(error);
}

/** Сокет закрыт, оборван или уничтожен нами же — соединению больше нельзя верить. */
function isConnectionFailure(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  return ["CONNECTION_DESTROYED", "CONNECTION_CLOSED", "CONNECTION_ENDED", "ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(code);
}

export class DatabaseUnavailableError extends Error {
  constructor() {
    super("База данных не ответила вовремя. Попробуйте ещё раз — соединение переустановлено.");
    this.name = "DatabaseUnavailableError";
  }
}

/**
 * Отпускает клиента: следующий запрос откроет соединение заново.
 *
 * Здесь была строка `client.end({ timeout: 0 })`, и она стоила нам половины
 * рабочего дня. В драйвере нулевой таймаут означает не «закройся аккуратно», а
 * «убей всё немедленно»: обрывается запрос, который прямо сейчас летит по
 * сокету, весь конвейер за ним и вся очередь ожидающих. При одном соединении
 * на инстанс это все параллельные запросы разом — и каждый из убитых, поймав
 * обрыв, звал этот же сброс и резал уже новое соединение. Один медленный
 * запрос превращался в пачку отказов на экранах у всех сразу.
 *
 * Убивать ничего не нужно. Драйвер сам замечает закрытый сокет, возвращает
 * соединение в пул и переподключается, а единственную жертву обрыва
 * подхватывает повтор ниже. Достаточно перестать держать ссылку.
 */
function releasePostgresClient(): void {
  globalForDatabase.oilCrmPostgres = undefined;
  globalForDatabase.oilCrmLastReply = undefined;
}

/**
 * Через сколько простоя соединению перестаём верить на слово.
 *
 * Между запросами платформа замораживает процесс: наши таймеры стоят, а пулер
 * и сетевое оборудование на той стороне продолжают считать время и закрывают
 * неактивный сокет. Клиент об этом не узнаёт — он видит открытое соединение,
 * пишет в него и ждёт ответа, которого не будет. Ровно так выглядели «база не
 * ответила вовремя»: двадцать секунд в мёртвый сокет, потом отказ, а следом
 * всё работает за полсекунды.
 *
 * Доверие не дольше idle_timeout драйвера (и не дольше минуты): простоявшее
 * дольше соединение драйвер закрыл бы сам, если бы процесс не заморозили, —
 * значит, либо оно уже новое, либо его сокет мог умереть. Раньше доверяли
 * минуту при idle_timeout в десять секунд, и между ними запрос шёл в сокет без
 * проверки. Лишняя проба стоит одного короткого запроса.
 */
const CONNECTION_TRUST_MS = Math.min(60_000, IDLE_TIMEOUT_SECONDS * 1000);
/** Проба обязана либо ответить сразу, либо не ответить вовсе. */
const PREFLIGHT_TIMEOUT_MS = 3_000;

/**
 * Проверка соединения перед работой.
 *
 * Дешёвый запрос с коротким сроком: живое соединение отвечает за единицы
 * миллисекунд, мёртвое не отвечает и выбрасывается. Для чтения это просто
 * быстрее — раньше та же проверка происходила ценой двадцати секунд и повтора.
 * Для записи это единственный способ вообще: повторить INSERT нельзя, он мог
 * дойти до базы, поэтому убедиться в живом соединении нужно ДО отправки.
 */
export async function ensureLiveConnection(): Promise<void> {
  const sql = globalForDatabase.oilCrmPostgres;
  if (!sql) return; // Соединения нет — следующий запрос откроет свежее.
  const since = globalForDatabase.oilCrmLastReply ?? 0;
  if (Date.now() - since < CONNECTION_TRUST_MS) return;
  try {
    await withDeadline(sql`select 1`, PREFLIGHT_TIMEOUT_MS);
    globalForDatabase.oilCrmLastReply = Date.now();
  } catch {
    // Молча: это не сбой запроса, а отбракованное соединение. Человеку знать
    // не о чем — его запрос сейчас пойдёт по свежему.
    releasePostgresClient();
  }
}

/**
 * Лестница таймаутов. Каждый уровень должен быть строго ниже следующего,
 * иначе ошибка не успевает дойти до человека и он видит не причину, а обрыв:
 *
 *   15 с — statement_timeout на роли базы: обрывает затянувшийся запрос
 *   20 с — бюджет на всё обращение к базе, вместе с повтором (здесь)
 *   30 с — maxDuration маршрута: сколько живёт функция
 *   35 с — ожидание в браузере (src/lib/http-timeout.ts)
 *
 * Раньше нижние два уровня были равны, и серверный ответ «база не ответила»
 * физически не успевал доехать: человек читал «проверьте связь» и шёл смотреть
 * вайфай в цеху, хотя дело было не в нём.
 */

/**
 * Собственный предел ожидания — последняя страховка, а не рабочий механизм.
 *
 * Прошлая версия обрывала запрос через девять секунд и выбрасывала соединение
 * целиком. Получилось хуже болезни: при одном соединении на инстанс вместе с
 * медленным запросом падали все параллельные, и половина обращений отвечала
 * ошибкой, хотя база была жива и просто не успела ответить на холодном старте.
 *
 * Настоящие лимиты стоят там, где им место: statement_timeout и lock_timeout
 * на роли базы обрывают затянувшийся запрос, connect_timeout — зависшее
 * подключение. Здесь остаётся потолок заметно выше их всех: он ловит только
 * случай, когда соединение молчит вообще без ответа, и при этом НЕ трогает
 * соседние запросы — умершее соединение меняется уже при повторе.
 */
async function withDeadline<T>(
  pending: Promise<T> & { cancel?: () => void },
  budgetMs: number = QUERY_DEADLINE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Отмена возвращает промис: без перехвата отказ уходит в пустоту и
      // роняет процесс целиком, когда база недоступна.
      try { void Promise.resolve(pending.cancel?.()).catch(() => undefined); }
      catch { /* сокет мог умереть раньше нас */ }
      reject(new DatabaseUnavailableError());
    }, budgetMs);
  });
  try {
    return await Promise.race([pending, deadline]);
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) throw error;
    // Сокет умер — наружу уходит одна понятная ошибка вместо сырого кода
    // драйвера. Соединение здесь НЕ трогаем: раньше каждый пострадавший от
    // чужого обрыва звал сброс и рушил следующее поколение соединения. Один
    // сброс на один повтор, и только там, где повтор действительно нужен.
    if (isConnectionFailure(error)) throw new DatabaseUnavailableError();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(operation: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const previous = this.tail;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

function normalizeSqliteQuery(query: string) {
  return query
    .replace(/\s+FOR\s+UPDATE(?:\s+OF\s+[A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)?(?:\s+SKIP\s+LOCKED)?\b/gi, "")
    .replace(/\s+SKIP\s+LOCKED\b/gi, "");
}

function quoteCamelCaseIdentifiers(query: string) {
  // PostgreSQL folds unquoted aliases to lower case. Existing SQLite queries
  // intentionally expose camelCase DTO keys, so quote those identifiers while
  // keeping the SQL itself provider-neutral.
  return query.replace(/\b([a-z_][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g, '"$1"');
}

function questionMarksToPostgres(query: string) {
  let index = 0;
  let result = "";
  let singleQuoted = false;
  let doubleQuoted = false;

  for (let cursor = 0; cursor < query.length; cursor += 1) {
    const character = query[cursor];
    const next = query[cursor + 1];
    if (character === "'" && !doubleQuoted) {
      result += character;
      if (singleQuoted && next === "'") {
        result += next;
        cursor += 1;
      } else {
        singleQuoted = !singleQuoted;
      }
      continue;
    }
    if (character === '"' && !singleQuoted) {
      result += character;
      if (doubleQuoted && next === '"') {
        result += next;
        cursor += 1;
      } else {
        doubleQuoted = !doubleQuoted;
      }
      continue;
    }
    if (character === "?" && !singleQuoted && !doubleQuoted) {
      index += 1;
      result += `$${index}`;
    } else {
      result += character;
    }
  }
  return result;
}

/**
 * Postgres не умеет lastInsertRowid, поэтому к INSERT дописывается
 * `RETURNING id`. Но у таблиц с составным ключом (client_account_vehicles)
 * колонки id нет — такой INSERT падает с 42703, а внутри транзакции роняет
 * её целиком. Поэтому целевая таблица проверяется один раз и кэшируется.
 */
const insertTargetPattern = /^INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+(?:"?public"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i;
const idColumnCache = new Map<string, boolean>();

function insertTargetTable(query: string): string | null {
  return query.trim().match(insertTargetPattern)?.[1]?.toLowerCase() ?? null;
}

function normalizePostgresQuery(query: string, returningId: boolean) {
  let normalized = quoteCamelCaseIdentifiers(questionMarksToPostgres(query.trim().replace(/;\s*$/, "")))
    .replace(/^INSERT\s+OR\s+IGNORE\s+INTO\b/i, "INSERT INTO");

  const insertOrIgnore = /^INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(query.trim());
  if (insertOrIgnore && !/\bON\s+CONFLICT\b/i.test(normalized)) normalized += " ON CONFLICT DO NOTHING";
  if (returningId && /^INSERT\s+INTO\b/i.test(normalized) && !/\bRETURNING\b/i.test(normalized)) {
    normalized += " RETURNING id";
  }
  return normalized;
}

function numberFromDatabase(value: unknown) {
  if (typeof value !== "string" || !/^-?(?:\d+|\d+\.\d+)$/.test(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.abs(parsed) <= Number.MAX_SAFE_INTEGER ? parsed : value;
}

function normalizePostgresRows<T extends Row>(result: T[] & { columns?: Array<{ name: string; type: number }> }) {
  const numericColumns = new Set(
    (result.columns ?? []).filter((column) => column.type === 20 || column.type === 1700).map((column) => column.name),
  );
  if (!numericColumns.size) return [...result] as T[];
  return result.map((row) => {
    const normalized: Row = { ...row };
    for (const column of numericColumns) normalized[column] = numberFromDatabase(normalized[column]);
    return normalized as T;
  });
}

class SqliteStatement implements DbStatement {
  private readonly database: Database.Database;
  private readonly mutex: AsyncMutex;
  private readonly inTransaction: boolean;
  private readonly query: string;

  constructor(
    database: Database.Database,
    mutex: AsyncMutex,
    inTransaction: boolean,
    query: string,
  ) {
    this.database = database;
    this.mutex = mutex;
    this.inTransaction = inTransaction;
    this.query = query;
  }

  private execute<T>(operation: () => T): Promise<T> {
    if (this.inTransaction) return Promise.resolve(operation());
    return this.mutex.run(operation);
  }

  get<T extends Row = Row>(...params: unknown[]): Promise<T | undefined> {
    return this.execute(() => this.database.prepare(normalizeSqliteQuery(this.query)).get(...params) as T | undefined);
  }

  all<T extends Row = Row>(...params: unknown[]): Promise<T[]> {
    return this.execute(() => this.database.prepare(normalizeSqliteQuery(this.query)).all(...params) as T[]);
  }

  run(...params: unknown[]): Promise<DbRunResult> {
    return this.execute(() => {
      const result = this.database.prepare(normalizeSqliteQuery(this.query)).run(...params);
      return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
    });
  }
}

class SqliteCrmDatabase implements CrmDatabase {
  readonly dialect = "sqlite" as const;
  private readonly database: Database.Database;
  private readonly mutex: AsyncMutex;
  private readonly inTransaction: boolean;

  constructor(
    database: Database.Database,
    mutex = new AsyncMutex(),
    inTransaction = false,
  ) {
    this.database = database;
    this.mutex = mutex;
    this.inTransaction = inTransaction;
  }

  prepare(query: string): DbStatement {
    return new SqliteStatement(this.database, this.mutex, this.inTransaction, query);
  }

  transaction<T>(callback: (tx: CrmDatabase) => Promise<T>): Promise<T> {
    if (this.inTransaction) return callback(this);
    return this.mutex.run(async () => {
      this.database.exec("BEGIN IMMEDIATE");
      const transactionDatabase = new SqliteCrmDatabase(this.database, this.mutex, true);
      try {
        const result = await callback(transactionDatabase);
        this.database.exec("COMMIT");
        return result;
      } catch (error) {
        this.database.exec("ROLLBACK");
        throw error;
      }
    });
  }
}

/**
 * Запросы, куда код передал undefined вместо значения.
 *
 * Драйвер Postgres на undefined бросает UNDEFINED_VALUE — и бросает посреди
 * отправки: база уже получила текст запроса, а завершения не дождалась. На
 * serverless у функции одно соединение, и оно так и висело «в ожидании
 * клиента»: все следующие запросы стояли за ним до дедлайна в 20 секунд.
 * Загрузка приёмки падала с 503, каталог масел на стойке оставался пустым.
 *
 * Теперь undefined уходит в базу как NULL (для SQL это одно и то же «нет
 * значения»), а сам запрос запоминается — его видно в /api/maintenance/perf,
 * чтобы поправить место, где значение потерялось.
 */
export type UndefinedParamReport = { at: string; query: string; positions: number[] };
const globalForUndefined = globalThis as unknown as { nnnUndefinedParams?: UndefinedParamReport[] };
export function undefinedParamReports(): UndefinedParamReport[] {
  return globalForUndefined.nnnUndefinedParams ?? [];
}
function sanitizeParams(query: string, params: unknown[]): unknown[] {
  const positions: number[] = [];
  const clean = params.map((value, index) => {
    if (value === undefined) { positions.push(index + 1); return null; }
    return value;
  });
  if (positions.length) {
    const report = { at: new Date().toISOString(), query: query.replace(/\s+/g, " ").trim().slice(0, 300), positions };
    console.error(`[nnn-db] undefined в параметрах ${positions.join(", ")}: ${report.query}`);
    const list = globalForUndefined.nnnUndefinedParams ?? [];
    list.unshift(report);
    globalForUndefined.nnnUndefinedParams = list.slice(0, 20);
  }
  return clean;
}

/**
 * Один запрос за раз на единственном соединении.
 *
 * На serverless у функции одно соединение с базой (POOL_MAX = 1). Экраны
 * запускают чтения параллельно — загрузка стойки отправляла по нему десяток
 * запросов разом (цены, канистры, наценки, настройки). На «прогретом»
 * экземпляре функции соединение в такой момент залипало: база показывала
 * запрос «в ожидании клиента», а стойка ждала дедлайн в 20 секунд и получала
 * 503 — каталог масел оставался пустым. На свежем экземпляре те же запросы
 * проходили за 0,4 с. База отвечает за 2 мс, поэтому параллельность по одному
 * соединению ничего не выигрывает, а залипание стоит 20 секунд.
 *
 * Очередь выстраивает запросы вне транзакций друг за другом. Транзакция
 * занимает очередь целиком — снаружи в неё никто не вклинится; запросы внутри
 * транзакции идут по её собственному соединению и очередь не ждут.
 */
const globalForQueue = globalThis as unknown as { nnnQueryQueue?: Promise<unknown> };
/**
 * work получает свой срок выполнения: остаток общего бюджета с момента
 * постановки в очередь, но не меньше MIN_RUN_BUDGET_MS. Срок выполнения
 * обязан соблюдать сам work — очередь ограничивает только ожидание.
 */
export function serialized<T>(work: (budgetMs: number) => Promise<T>): Promise<T> {
  const enqueuedAt = Date.now();
  let started = false;
  let abandoned = false;
  const previous = globalForQueue.nnnQueryQueue ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => {
    // Ждавший слишком долго уже получил отказ — запрос не отправляем вовсе:
    // запись, выполненная после отказа, была бы хуже ошибки.
    if (abandoned) throw new DatabaseUnavailableError();
    started = true;
    return work(Math.max(MIN_RUN_BUDGET_MS, QUERY_DEADLINE_MS - (Date.now() - enqueuedAt)));
  });
  // Следующий в очереди ждёт окончания этого, но не его успеха.
  globalForQueue.nnnQueryQueue = next.catch(() => undefined);
  // Ожидание в очереди ограничено: если впереди что-то встало (например, код
  // внутри транзакции по ошибке пошёл к базе мимо неё), человек получает отказ
  // через тот же бюджет, а не вечную загрузку. Но только ожидание: запрос,
  // который уже начал выполняться, живёт по своему сроку. Раньше срок был
  // общим, и один зависший запрос ронял всех, кто встал за ним, — даже тех,
  // кто успел дождаться очереди и уже шёл по свежему соединению.
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (started) return;
      abandoned = true;
      reject(new DatabaseUnavailableError());
    }, QUERY_DEADLINE_MS);
    next.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

class PostgresStatement implements DbStatement {
  private readonly getSql: () => PostgresExecutor;
  private readonly query: string;
  private readonly inTransaction: boolean;

  constructor(getSql: () => PostgresExecutor, query: string, inTransaction = false) {
    this.getSql = getSql;
    this.query = query;
    this.inTransaction = inTransaction;
  }

  private async rows<T extends Row>(returningId: boolean, params: unknown[]) {
    const startedAt = Date.now();
    // Внутри транзакции соединение уже захвачено и только что работало —
    // проверять нечего, а лишний запрос сбил бы её ход.
    if (!this.inTransaction) await ensureLiveConnection();
    const run = (budgetMs: number) => withDeadline(
      this.getSql().unsafe<T[]>(normalizePostgresQuery(this.query, returningId), sanitizeParams(this.query, params) as never[]),
      budgetMs,
    );
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = this.inTransaction ? await run(QUERY_DEADLINE_MS) : await serialized((budgetMs) => run(budgetMs));
      globalForDatabase.oilCrmLastReply = Date.now();
    } catch (error) {
      // Соединение через пулер может оказаться мёртвым к моменту запроса:
      // сокет закрыли с той стороны, а клиент об этом ещё не знает. Раньше
      // человек получал «сервер не отвечает» и жал кнопку сам. Теперь
      // соединение выбрасывается и запрос идёт заново по свежему — молча.
      //
      // Повтор только для чтения: запись повторять нельзя, она могла дойти до
      // базы и выполниться, а второй заход создал бы её дважды.
      // Внутри транзакции повторять нечего: соединение уже захвачено ею, а
      // повторный запрос пойдёт по тому же мёртвому и только добавит ожидания.
      // Записи не повторяются никогда — заливка масла или начисление механику
      // выполнились бы дважды.
      if (this.inTransaction || !isRetryable(error)) throw error;
      if (!isReadOnly(this.query)) {
        // Запись не повторяем, но и соединению, которое промолчало весь срок,
        // больше не верим: иначе следующие в очереди пошли бы в тот же мёртвый
        // сокет и каждый ждал бы свои двадцать секунд.
        releasePostgresClient();
        throw error;
      }
      // Повтор укладывается в остаток общего бюджета, а не начинает отсчёт
      // заново: иначе один запрос законно занимал бы сорок секунд, когда
      // браузер ушёл на двадцатой.
      const left = QUERY_DEADLINE_MS - (Date.now() - startedAt);
      if (left < 1_000) throw error;
      // Ссылку на клиента отпускаем здесь и только здесь — ровно перед
      // повтором, когда уже понятно, что этому соединению доверять нельзя.
      releasePostgresClient();
      result = await serialized((budgetMs) => run(Math.min(budgetMs, left)));
      globalForDatabase.oilCrmLastReply = Date.now();
    }
    return { result, rows: normalizePostgresRows(result as T[] & { columns?: Array<{ name: string; type: number }> }) };
  }

  async get<T extends Row = Row>(...params: unknown[]): Promise<T | undefined> {
    const { rows } = await this.rows<T>(false, params);
    return rows[0];
  }

  async all<T extends Row = Row>(...params: unknown[]): Promise<T[]> {
    const { rows } = await this.rows<T>(false, params);
    return rows;
  }

  /** Есть ли у целевой таблицы колонка id — иначе `RETURNING id` уронит вставку. */
  private async wantsReturningId(): Promise<boolean> {
    const table = insertTargetTable(this.query);
    if (!table) return false;
    const cached = idColumnCache.get(table);
    if (cached !== undefined) return cached;
    try {
      const found = await withDeadline(this.getSql().unsafe<Array<Record<string, unknown>>>(
        `SELECT 1 FROM ${PG_COLUMNS} WHERE table_schema = current_schema() AND table_name = $1 AND column_name = 'id' LIMIT 1`,
        [table] as never[],
      ));
      const hasId = found.length > 0;
      idColumnCache.set(table, hasId);
      return hasId;
    } catch {
      // Не удалось спросить каталог — ведём себя как раньше.
      return true;
    }
  }

  async run(...params: unknown[]): Promise<DbRunResult> {
    const { result, rows } = await this.rows<{ id?: number | string }>(await this.wantsReturningId(), params);
    const lastInsertRowid = numberFromDatabase(rows[0]?.id ?? 0);
    return {
      changes: Number(result.count ?? rows.length),
      lastInsertRowid: typeof lastInsertRowid === "number" ? lastInsertRowid : Number(lastInsertRowid) || 0,
    };
  }
}

class PostgresCrmDatabase implements CrmDatabase {
  readonly dialect = "postgres" as const;
  // Соединение не хранится, а спрашивается каждый раз: объект базы живёт весь
  // инстанс, и захваченное в поле соединение пережило бы собственную смерть.
  private readonly getSql: () => PostgresExecutor;
  private readonly inTransaction: boolean;

  constructor(getSql: () => PostgresExecutor, inTransaction = false) {
    this.getSql = getSql;
    this.inTransaction = inTransaction;
  }

  prepare(query: string): DbStatement {
    return new PostgresStatement(this.getSql, query, this.inTransaction);
  }

  async transaction<T>(callback: (tx: CrmDatabase) => Promise<T>): Promise<T> {
    if (this.inTransaction) return callback(this);
    // Приёмка машины и закрытие работы идут одной транзакцией. Начать её на
    // мёртвом соединении — значит подвесить менеджера у стойки на всё время
    // ожидания и отдать отказ, хотя база в порядке. Проверяем до начала:
    // внутри транзакции соединение уже не сменить.
    await ensureLiveConnection();
    // Срок транзакции прежний — очередь больше не ограничивает выполнение сама,
    // поэтому он задаётся здесь явно.
    return serialized((budgetMs) => withDeadline(this.getSql().begin(async (transactionSql) => {
      const tx = transactionSql as unknown as PostgresExecutor;
      return callback(new PostgresCrmDatabase(() => tx, true));
    }) as Promise<T>, budgetMs));
  }
}

function getPostgresClient(connectionString: string) {
  if (!globalForDatabase.oilCrmPostgres) {
    // Первый запрос к новому инстансу отвечал 504, хотя сами запросы к базе
    // занимают десятки миллисекунд. Отметка показывает, сколько ушло на
    // подключение: без неё непонятно, тянется запуск функции или рукопожатие
    // с базой через пулер.
    const connectingAt = Date.now();
    globalForDatabase.oilCrmPostgres = postgres(connectionString, {
      onnotice: () => undefined,
      prepare: false,
      // Размер пула зависит от того, где живёт приложение.
      //
      // На serverless процесс живёт секунды, инстансов много, и каждый со своим
      // соединением: одного на инстанс хватает, иначе внешний пулер захлёбывается.
      // Спящее соединение там отпускается быстро — пулер всё равно закроет его
      // со своей стороны, а клиент узнает об этом, только упёршись в мёртвый
      // сокет.
      //
      // На своём сервере процесс живёт всегда, база стоит рядом, и расходиться
      // соединению не с чем: держим пул из нескольких штук и не торопимся их
      // закрывать — параллельные экраны перестают ждать друг друга в очереди.
      max: POOL_MAX,
      // Спящее соединение отпускаем быстро независимо от размера пула. Через
      // внешний пулер долго живущий сокет закрывают с той стороны, и клиент
      // узнаёт об этом, только упёршись в мёртвый. На своём сервере, где база
      // рядом, значение задаётся отдельно.
      idle_timeout: IDLE_TIMEOUT_SECONDS,
      connect_timeout: 10,
      connection: {
        application_name: "nnn-service-crm",
        statement_timeout: SERVERLESS_STATEMENT_TIMEOUT_MS,
        lock_timeout: SERVERLESS_LOCK_TIMEOUT_MS,
        idle_in_transaction_session_timeout: SERVERLESS_IDLE_TRANSACTION_TIMEOUT_MS,
      },
    });
    // Первый реальный запрос покажет, сколько заняло рукопожатие.
    void globalForDatabase.oilCrmPostgres`select 1`.then(
      () => console.log(`[база] соединение установлено за ${Date.now() - connectingAt}мс`),
      (error) => console.error(`[база] соединение не установилось за ${Date.now() - connectingAt}мс`, error),
    );
  }
  return globalForDatabase.oilCrmPostgres;
}

export function createCrmDatabase(getSqliteDatabase: () => Database.Database): CrmDatabase {
  const connectionString = process.env.SUPABASE_DB_URL?.trim();
  if (connectionString) return new PostgresCrmDatabase(() => getPostgresClient(connectionString));
  if (process.env.VERCEL) {
    throw new Error("SUPABASE_DB_URL is required on Vercel; refusing ephemeral SQLite fallback");
  }
  return new SqliteCrmDatabase(getSqliteDatabase());
}

/** Explicit local/test backend that can never connect to a configured production database. */
export function createSqliteCrmDatabase(database: Database.Database): CrmDatabase {
  return new SqliteCrmDatabase(database);
}
