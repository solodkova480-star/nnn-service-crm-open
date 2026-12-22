"use client";

/**
 * Обращения кабинета клиента к серверу.
 *
 * Кабинет открывается в браузере (в том числе как иконка на экране «Домой» у
 * айфона), поэтому сессия живёт в cookie, а не в заголовке. Те же самые роуты
 * /api/mobile/* обслуживают и Android-приложение — данные и правила общие,
 * расходиться им негде.
 */

import { fetchWithTimeout } from "@/lib/http-timeout";

export class ClientApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function clientFetch<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetchWithTimeout(path, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers: options.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: "same-origin",
    cache: "no-store",
  });
  const text = await response.text();
  let payload: Record<string, unknown> = {};
  try { payload = text ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { payload = {}; }
  if (!response.ok) {
    throw new ClientApiError(typeof payload.error === "string" ? payload.error : `Сервер ответил ${response.status}`, response.status);
  }
  return payload as T;
}

/** Общая обработка: сессия кончилась — уводим на вход, остальное показываем текстом. */
export function describeError(error: unknown, fallback: string): string {
  return error instanceof ClientApiError ? error.message : fallback;
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ClientApiError && error.status === 401;
}

export const formatKm = (value: number) => `${Math.round(value).toLocaleString("ru-KZ")} км`;
export const formatLitres = (ml: number) => `${(ml / 1000).toLocaleString("ru-KZ", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} л`;

export function formatDateTime(value: string, withTime = false): string {
  const date = new Date(value.includes("T") ? value : value.replace(" ", "T") + "Z");
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("ru-KZ", {
    day: "2-digit", month: "long", year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
}
