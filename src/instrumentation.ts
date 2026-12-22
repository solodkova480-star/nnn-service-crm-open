import type { Instrumentation } from "next";

/**
 * Необработанные серверные ошибки (рендер, роуты) уходят в мониторинг:
 * запись в system_errors + WhatsApp владельцу (см. error-monitor.server.ts).
 */
export async function register() {
  // Инициализация не требуется: таблица ошибок создаётся при первой записи.
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { recordSystemError } = await import("./lib/error-monitor.server");
    await recordSystemError({
      scope: `${context.routeType}:${context.routerKind}`,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      path: request.path,
      method: request.method,
      digest: typeof error === "object" && error !== null && "digest" in error ? String((error as { digest?: unknown }).digest) : undefined,
      details: { routePath: context.routePath, renderSource: context.renderSource },
    });
  } catch (cause) {
    console.error("[nnn-error] onRequestError failed", cause);
  }
};
