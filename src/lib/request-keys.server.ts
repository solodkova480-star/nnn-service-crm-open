import "server-only";

import { createHash } from "node:crypto";

import type { CrmDatabase } from "@/lib/database";

/**
 * Ключ запроса — защита денежных записей от повтора.
 *
 * Продажа со склада и возврат денег пишут деньги и остатки. Когда ответ не
 * доходит до браузера (сеть в цеху, медленная база), человек жмёт кнопку ещё
 * раз — 19.09 так ушли две одинаковые продажи по 27 л. Теперь браузер
 * придумывает ключ для попытки и шлёт тот же ключ при повторе того же самого.
 *
 * Ключ пишется в той же транзакции, что и сама операция, первым делом, а
 * ответ — последним. Поэтому в базе либо есть и продажа, и ключ с ответом,
 * либо нет ни того ни другого: повтор после обрыва получает сохранённый
 * ответ, а не вторую продажу. Два одновременных запроса с одним ключом база
 * выстраивает в очередь на уникальном ключе — второй видит первый уже
 * записанным.
 */

/**
 * Сколько сервер помнит ключ — неделю.
 *
 * Браузер держит ключ попытки, пока она не удалась или не изменилось
 * содержимое, то есть сколько угодно: продажа записалась, ответ потерялся,
 * вкладка с «нажмите Продать ещё раз» простояла до утра. Сутки для этого
 * мало — наутро ключ был бы уже удалён, повтор с тем же содержимым прошёл бы
 * как новая продажа, а мягкая проверка дубля смотрит только 10 минут назад.
 * Ключ сбрасывать на браузере по времени тоже нельзя — это и есть вторая
 * продажа. Таблица крошечная (строка на денежную операцию), неделя ей не в тягость.
 */
export const REQUEST_KEY_TTL_MS = 7 * 24 * 60 * 60_000;
/** Уборку старых ключей делаем не на каждом запросе — раз в десять минут на инстанс. */
const PRUNE_EVERY_MS = 10 * 60_000;

export type RequestKey = {
  /** scope:requestId — один и тот же UUID в разных действиях не пересекается. */
  key: string;
  scope: string;
  /** Отпечаток содержимого: тот же ключ с другой продажей — ошибка клиента, а не повтор. */
  fingerprint: string;
  actor: string;
};

/** Шаги внутри транзакции операции: первым делом и последним, с готовым результатом. */
export type TransactionHooks<T> = {
  begin?: (tx: CrmDatabase) => Promise<void>;
  end?: (tx: CrmDatabase, result: T) => Promise<void>;
};

/** Ключ уже записан другим запросом — значит, это повтор, и ответ надо отдать сохранённый. */
export class RequestKeyTakenError extends Error {
  constructor() {
    super("Этот запрос уже записан");
    this.name = "RequestKeyTakenError";
  }
}

const globalForKeys = globalThis as unknown as { requestKeysReady?: Promise<void>; requestKeysPrunedAt?: number };

/** JSON с упорядоченными ключами: одинаковое содержимое — одинаковый отпечаток. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Ключ из того, что прислал браузер. Нет ключа (старая вкладка) — нет и защиты, как раньше. */
export function requestKeyFor(scope: string, requestId: string | null | undefined, payload: unknown, actor: string): RequestKey | null {
  const id = String(requestId ?? "").trim();
  if (!id) return null;
  return {
    key: `${scope}:${id}`.slice(0, 200),
    scope,
    fingerprint: createHash("sha256").update(stableJson(payload)).digest("hex"),
    actor: actor.slice(0, 120),
  };
}

/**
 * Таблица ключей. Новая и маленькая — не горячая: создаётся на лету, как
 * возвраты, а на бою её ведёт миграция 202609300091_request_keys.sql. DDL —
 * только здесь, до транзакции: внутри чужой транзакции на Postgres он встаёт.
 */
export async function ensureRequestKeysSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForKeys.requestKeysReady) return globalForKeys.requestKeysReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare("SELECT to_regclass('public.request_keys') AS t").get<{ t: string | null }>();
      if (existing?.t) return true;
    }
    const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ NOT NULL DEFAULT now()" : "TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP";
    await db.prepare(`CREATE TABLE IF NOT EXISTS request_keys (
      request_key TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 0,
      response TEXT NOT NULL DEFAULT '',
      created_at ${stamp}
    )`).run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_request_keys_created ON request_keys(created_at)").run();
    if (db.dialect === "postgres") {
      await db.prepare("ALTER TABLE request_keys ENABLE ROW LEVEL SECURITY").run().catch(() => undefined);
      await db.prepare("ALTER TABLE request_keys FORCE ROW LEVEL SECURITY").run().catch(() => undefined);
    }
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы (как у возвратов).
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForKeys.requestKeysReady === pending) globalForKeys.requestKeysReady = undefined;
      console.warn("[schema] request_keys: таблица создавалась на лету — на бою схему должны вести миграции");
    }).catch((error) => {
      if (globalForKeys.requestKeysReady === pending) globalForKeys.requestKeysReady = undefined;
      throw error;
    });
    globalForKeys.requestKeysReady = pending;
    return pending;
  }
  await run();
}

/**
 * Подготовка перед операцией с ключом: таблица на месте, старые ключи убраны.
 * Не вышло — операция идёт без защиты от повтора (как раньше), а не
 * отказывает: продать масло важнее, чем запомнить ключ.
 */
export async function prepareRequestKey(db: CrmDatabase, key: RequestKey | null): Promise<RequestKey | null> {
  if (!key) return null;
  try {
    await ensureRequestKeysSchema(db);
  } catch (error) {
    console.error("[request-keys] таблица ключей недоступна — запрос идёт без защиты от повтора", error);
    return null;
  }
  const now = Date.now();
  if (!globalForKeys.requestKeysPrunedAt || now - globalForKeys.requestKeysPrunedAt > PRUNE_EVERY_MS) {
    globalForKeys.requestKeysPrunedAt = now;
    await db.prepare("DELETE FROM request_keys WHERE created_at < ?").run(new Date(now - REQUEST_KEY_TTL_MS).toISOString())
      .catch((error) => console.error("[request-keys] старые ключи не убраны", error));
  }
  return key;
}

/**
 * Ответ на уже записанный запрос. null — такого ключа ещё не было.
 * Тот же ключ с другим содержимым — отказ: повтором это быть не может.
 */
export async function replayRequest(db: CrmDatabase, key: RequestKey | null): Promise<Response | null> {
  if (!key) return null;
  const row = await db.prepare("SELECT fingerprint, status, response FROM request_keys WHERE request_key = ?")
    .get<{ fingerprint: string; status: number; response: string }>(key.key);
  if (!row) return null;
  if (row.fingerprint !== key.fingerprint) {
    return Response.json({
      error: "Этот запрос уже записан с другим содержимым. Обновите страницу и оформите заново — прежняя запись в журнале дня.",
    }, { status: 409, headers: { "Cache-Control": "no-store" } });
  }
  const status = Number(row.status);
  let body: unknown = null;
  try { body = row.response ? JSON.parse(row.response) : null; } catch { body = null; }
  if (!(status >= 200 && status < 300) || !body || typeof body !== "object") {
    // Ключ записан, а ответа нет — так бывает только на полпути внутри той же
    // транзакции, то есть снаружи не видно. На всякий случай — честный отказ.
    return Response.json({ error: "Этот запрос уже записан — обновите журнал дня, прежде чем повторять." }, { status: 409 });
  }
  return Response.json({ ...(body as Record<string, unknown>), replayed: true }, {
    status, headers: { "Cache-Control": "no-store", "Idempotent-Replay": "true" },
  });
}

/** Первым делом в транзакции: занять ключ. Занят — это повтор. */
export async function claimRequestKey(tx: CrmDatabase, key: RequestKey): Promise<void> {
  const inserted = await tx.prepare(`INSERT OR IGNORE INTO request_keys (request_key, scope, fingerprint, actor, created_at)
      VALUES (?, ?, ?, ?, ?)`)
    .run(key.key, key.scope, key.fingerprint, key.actor, new Date().toISOString());
  if (Number(inserted.changes ?? 0) === 0) throw new RequestKeyTakenError();
}

/** Последним делом в транзакции: запомнить ответ, который получит повтор. */
export async function rememberResponse(tx: CrmDatabase, key: RequestKey, status: number, body: unknown): Promise<void> {
  await tx.prepare("UPDATE request_keys SET status = ?, response = ? WHERE request_key = ?")
    .run(status, JSON.stringify(body), key.key);
}

/** Крючки для операции: занять ключ в начале, записать ответ в конце — одной транзакцией с ней. */
export function requestKeyHooks<T>(key: RequestKey | null, respond: (result: T) => { status: number; body: unknown }): TransactionHooks<T> | undefined {
  if (!key) return undefined;
  return {
    begin: (tx) => claimRequestKey(tx, key),
    end: async (tx, result) => {
      const { status, body } = respond(result);
      await rememberResponse(tx, key, status, body);
    },
  };
}

/**
 * Проигравший в гонке запрос: ключ занят другим, и тот уже записал ответ.
 * Если ответа всё-таки нет — просим подождать, а не пишем второй раз.
 */
export async function replayAfterRace(db: CrmDatabase, key: RequestKey | null): Promise<Response> {
  const replay = await replayRequest(db, key).catch(() => null);
  return replay ?? Response.json({
    error: "Такой же запрос уже записывается. Подождите пару секунд и обновите журнал дня — повторять не нужно.",
  }, { status: 409, headers: { "Retry-After": "2" } });
}
