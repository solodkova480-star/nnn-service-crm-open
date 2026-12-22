import "server-only";

/**
 * Внешний приёмник ошибок (Sentry) — заготовка без SDK.
 *
 * Свой журнал ошибок в кабинете владельца уже есть (system_errors + алерт в
 * WhatsApp). Чего в нём нет — группировки одинаковых ошибок, частоты и
 * истории по релизам: сто одинаковых падений выглядят как сто строк. Sentry
 * это делает из коробки, но ставить SDK ради этого рано: он тянет вес в
 * каждый маршрут и требует аккаунт.
 *
 * Здесь — отправка события в Sentry по его открытому протоколу (Store API)
 * одним HTTP-запросом, без зависимостей. Включается переменной SENTRY_DSN;
 * без неё функция ничего не делает. Когда аккаунт появится:
 *   1. sentry.io → Create project → Next.js → скопировать DSN;
 *   2. vercel env add SENTRY_DSN production (и preview — деплой промоутится из preview);
 *   3. redeploy. Ошибки из recordSystemError начнут приходить в Sentry.
 */

type ErrorEvent = {
  scope: string;
  message: string;
  stack?: string;
  path?: string;
  details?: Record<string, unknown>;
};

function parseDsn(dsn: string): { endpoint: string; publicKey: string } | null {
  try {
    const url = new URL(dsn);
    const projectId = url.pathname.replace(/^\//, "");
    if (!url.username || !projectId) return null;
    return { endpoint: `${url.protocol}//${url.host}/api/${projectId}/store/`, publicKey: url.username };
  } catch {
    return null;
  }
}

export function externalErrorSinkConfigured(): boolean {
  return Boolean(process.env.SENTRY_DSN && parseDsn(process.env.SENTRY_DSN));
}

/** Отправить событие; молча ничего не делает без SENTRY_DSN. Ошибки доставки не всплывают. */
export async function forwardErrorExternally(event: ErrorEvent): Promise<boolean> {
  const dsn = process.env.SENTRY_DSN;
  const parsed = dsn ? parseDsn(dsn) : null;
  if (!parsed) return false;
  const frames = (event.stack ?? "").split("\n").slice(1, 30).map((line) => line.trim()).filter(Boolean);
  const payload = {
    event_id: crypto.randomUUID().replace(/-/g, ""),
    timestamp: new Date().toISOString(),
    platform: "node",
    level: "error",
    logger: event.scope,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "development",
    release: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12),
    server_name: "nnn-service-crm",
    message: { formatted: event.message },
    tags: { scope: event.scope, path: event.path ?? "" },
    extra: { ...event.details, stack: frames },
    fingerprint: [event.scope, event.message.replace(/\d+/g, "N").slice(0, 120)],
  };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    const response = await fetch(parsed.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=nnn-service-crm/1.0, sentry_key=${parsed.publicKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return response.ok;
  } catch {
    return false;
  }
}
