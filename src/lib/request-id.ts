/**
 * Ключ попытки для денежной записи (продажа со склада, возврат, списание).
 *
 * Сервер помнит ключ неделю и на повтор с тем же ключом отдаёт прежний ответ,
 * а не пишет вторую продажу. Поэтому ключ живёт ровно столько, сколько
 * живёт «та же самая попытка»: пока содержимое не изменилось, повтор идёт с
 * прежним ключом; поменяли строку, покупателя или причину — это уже другая
 * запись и другой ключ. После успеха ключ сбрасывают.
 */

export type AttemptRef = { current: { body: string; requestId: string } | null };

/**
 * Случайный ключ. randomUUID есть только на https и localhost — стойка в
 * локальной сети по http без него осталась бы без защиты, поэтому запасной
 * путь через getRandomValues (он работает и без https).
 */
export function newRequestId(): string {
  const cryptoApi = (globalThis as { crypto?: Crypto }).crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    try { return cryptoApi.randomUUID(); } catch { /* небезопасный контекст — ниже */ }
  }
  const bytes = new Uint8Array(16);
  if (typeof cryptoApi?.getRandomValues === "function") cryptoApi.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Ключ для этого содержимого: то же самое — прежний ключ, другое — новый. */
export function attemptRequestId(attempt: AttemptRef, payload: unknown): string {
  const body = JSON.stringify(payload);
  if (!attempt.current || attempt.current.body !== body) attempt.current = { body, requestId: newRequestId() };
  return attempt.current.requestId;
}
