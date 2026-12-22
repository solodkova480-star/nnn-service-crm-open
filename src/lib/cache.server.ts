import "server-only";

/**
 * Общий кэш сервиса.
 *
 * Зачем. Подбор по VIN ходит в четыре внешних каталога и к источнику с
 * веб-поиском — десять-двадцать секунд на первое обращение. Та же машина
 * проходит приёмку, потом открывается у механика, потом ищется в RAVENOL —
 * и каждый раз веер повторялся заново. Теперь ответ лежит здесь и отдаётся
 * сразу: нажал — показалось.
 *
 * Где лежит. На своём сервере — в Redis (REDIS_URL): память переживает
 * перезапуск приложения и общая для всех его копий. Без REDIS_URL — в памяти
 * процесса: на serverless это память одного инстанса, живёт, пока живёт он;
 * на постоянном сервере без Redis — до перезапуска.
 *
 * Правило: кэш никогда не ломает запрос. Redis не ответил за триста
 * миллисекунд — запрос идёт мимо кэша, как будто его нет, а в лог уходит одна
 * строка в минуту, не тысяча. Значение `null` не запоминается: «не нашли» —
 * не то же, что «не бывает», источник мог просто не ответить.
 */

type RedisClient = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "PX", milliseconds: number): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  connect(): Promise<void>;
  on(event: string, handler: (...args: unknown[]) => void): unknown;
};

/** Версия в префиксе: когда меняется логика подбора, старые ответы просто перестают читаться. */
const PREFIX = "nnn:v1:";
const REDIS_OP_TIMEOUT_MS = 300;
const REDIS_RETRY_AFTER_MS = 30_000;
const MEMORY_LIMIT = 2_000;

type MemoryEntry = { value: string; expiresAt: number };
const globalForCache = globalThis as unknown as {
  nnnCacheMemory?: Map<string, MemoryEntry>;
  nnnCacheInflight?: Map<string, Promise<unknown>>;
  nnnCacheRedis?: Promise<RedisClient | null>;
  nnnCacheRedisRetryAt?: number;
  nnnCacheLastWarning?: number;
};
const memory = (globalForCache.nnnCacheMemory ??= new Map());
const inflight = (globalForCache.nnnCacheInflight ??= new Map());

function warnOnce(message: string, error?: unknown) {
  const now = Date.now();
  if (now - (globalForCache.nnnCacheLastWarning ?? 0) < 60_000) return;
  globalForCache.nnnCacheLastWarning = now;
  console.warn(`[кэш] ${message}`, error instanceof Error ? error.message : error ?? "");
}

async function redisClient(): Promise<RedisClient | null> {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;
  if (Date.now() < (globalForCache.nnnCacheRedisRetryAt ?? 0)) return null;
  if (!globalForCache.nnnCacheRedis) {
    globalForCache.nnnCacheRedis = (async () => {
      try {
        const { default: Redis } = await import("ioredis");
        const client = new Redis(url, {
          lazyConnect: true,
          connectTimeout: 1_500,
          maxRetriesPerRequest: 1,
          // Пока соединения нет, команды отказывают сразу, а не копятся в
          // очереди: запрос уходит мимо кэша, а не ждёт Redis.
          enableOfflineQueue: false,
          retryStrategy: (times: number) => Math.min(times * 500, 5_000),
        }) as unknown as RedisClient;
        client.on("error", (error) => warnOnce("Redis не отвечает — работаем из памяти", error));
        await client.connect();
        console.log("[кэш] Redis подключён");
        return client;
      } catch (error) {
        warnOnce("Redis недоступен — работаем из памяти", error);
        globalForCache.nnnCacheRedis = undefined;
        globalForCache.nnnCacheRedisRetryAt = Date.now() + REDIS_RETRY_AFTER_MS;
        return null;
      }
    })();
  }
  return globalForCache.nnnCacheRedis;
}

async function withTimeout<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Redis не ответил за ${ms} мс`)), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function memoryGet(key: string): string | null {
  const hit = memory.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    memory.delete(key);
    return null;
  }
  return hit.value;
}

function memorySet(key: string, value: string, ttlMs: number) {
  // Самое старое — на выход: карта хранит порядок вставки.
  if (memory.size >= MEMORY_LIMIT) memory.delete(memory.keys().next().value as string);
  memory.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export async function cacheGet<T>(key: string): Promise<T | null> {
  const full = PREFIX + key;
  let raw: string | null;
  const redis = await redisClient();
  if (redis) {
    try {
      raw = await withTimeout(redis.get(full), REDIS_OP_TIMEOUT_MS);
    } catch (error) {
      warnOnce("чтение из Redis не удалось", error);
      raw = memoryGet(full);
    }
  } else {
    raw = memoryGet(full);
  }
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const full = PREFIX + key;
  const raw = JSON.stringify(value);
  if (raw === undefined || raw === "null") return;
  const ttlMs = Math.max(1, Math.round(ttlSeconds * 1000));
  const redis = await redisClient();
  if (redis) {
    try {
      await withTimeout(redis.set(full, raw, "PX", ttlMs), REDIS_OP_TIMEOUT_MS);
      return;
    } catch (error) {
      warnOnce("запись в Redis не удалась", error);
    }
  }
  memorySet(full, raw, ttlMs);
}

export async function cacheDelete(...keys: string[]): Promise<void> {
  if (!keys.length) return;
  const full = keys.map((key) => PREFIX + key);
  for (const key of full) memory.delete(key);
  const redis = await redisClient();
  if (!redis) return;
  try {
    await withTimeout(redis.del(...full), REDIS_OP_TIMEOUT_MS);
  } catch (error) {
    warnOnce("сброс в Redis не удался", error);
  }
}

/**
 * Взять из кэша или вычислить.
 *
 * Одновременные обращения за одним ключом ждут одно вычисление, а не
 * запускают по своему: менеджер нажал «Подобрать» дважды — каталоги
 * опрашиваются один раз. `store` решает, стоит ли запоминать результат —
 * пустой ответ каталогов на неделю запоминать нельзя. `ttl` позволяет
 * назначить срок по самому результату: неполный ответ имеет право пожить
 * недолго, но занимать место полного на неделю не должен.
 */
export async function cached<T>(
  key: string,
  ttlSeconds: number,
  compute: () => Promise<T>,
  options: { store?: (value: T) => boolean; ttl?: (value: T) => number } = {},
): Promise<T> {
  const hit = await cacheGet<T>(key);
  if (hit !== null) return hit;
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const pending = (async () => {
    try {
      const value = await compute();
      if (value !== undefined && value !== null && (options.store?.(value) ?? true)) {
        await cacheSet(key, value, options.ttl?.(value) ?? ttlSeconds).catch(() => undefined);
      }
      return value;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, pending);
  return pending;
}

/** Что сейчас за кэшем: для страницы состояния и логов при запуске. */
export function cacheBackend(): "redis" | "memory" {
  return process.env.REDIS_URL?.trim() ? "redis" : "memory";
}

/** Для тестов: забыть всё, что лежит в памяти процесса. */
export function clearMemoryCache() {
  memory.clear();
  inflight.clear();
}
