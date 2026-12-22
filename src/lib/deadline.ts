/**
 * Общий срок для цепочки внешних обращений.
 *
 * Подбор по VIN и по марке идёт ступенями: опознание машины, веер каталогов,
 * масло, второй заход за маслом, склад. У каждой ступени были свои таймауты, а
 * общего срока не было ни у одной — и ступени складывались: 12 с источника по
 * VIN, 20 с ИИ, ещё 20 с ИИ на втором заходе. Pajero Junior 18.09 собрал так
 * 48 секунд при потолке маршрута 45 — и менеджер получил 504 вместо подбора,
 * где фильтры были готовы на шестой секунде.
 *
 * Здесь две вещи: ждать обещание не дольше срока и узнать, сколько времени
 * осталось до общего срока. Само обещание не отменяется — оно просто перестаёт
 * держать ответ.
 */

export class DeadlineExceededError extends Error {
  constructor(label: string) {
    super(`${label}: общий лимит времени исчерпан`);
    this.name = "DeadlineExceededError";
  }
}

/** Ждать не дольше timeoutMs (но хотя бы четверть секунды), затем — отказ с понятной подписью. */
export async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new DeadlineExceededError(label)), Math.max(250, timeoutMs));
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/** Сколько миллисекунд осталось до срока; без срока — Infinity. */
export function timeLeft(deadlineAt: number | undefined, now = Date.now()): number {
  return deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - now;
}
