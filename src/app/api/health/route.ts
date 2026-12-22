import { getDb } from "@/lib/db";
import { cacheBackend, cacheGet, cacheSet } from "@/lib/cache.server";
import { rateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const maxDuration = 15;
// Состояние сервиса спрашивают когда угодно, в том числе при сбое: ответ
// обязан быть свежим, иначе он говорит о прошлом.
export const dynamic = "force-dynamic";

/**
 * Состояние сервиса одним запросом.
 *
 * Три читателя. Докер — решает, жив ли контейнер и пускать ли на него
 * посетителей. Владелец сервера — смотрит глазами, когда «что-то не
 * работает», и видит, что именно отвалилось: база, кэш или само приложение.
 * Внешний монитор — стучится раз в минуту и звонит, когда ответ перестал
 * быть `ok`.
 *
 * Поэтому ответ без подробностей о внутренностях (версий, адресов, имён
 * таблиц) — маршрут открыт без пароля, и лишнее в нём становится подсказкой
 * тому, кто ищет способ влезть.
 */

/**
 * Сколько ждём базу.
 *
 * Своего предела у пробы не было, и она уходила в общий бюджет запроса — 20
 * секунд с повтором. Ровно в том случае, ради которого маршрут и написан (база
 * висит), ответа не было вовсе: платформа убивала функцию на пятнадцатой
 * секунде, докер отваливался по своему таймауту на десятой, и вместо диагноза
 * приходила пустота. Четыре секунды больше любого здорового ответа базы.
 */
const DB_PROBE_TIMEOUT_MS = 4_000;

/** Что сказать наружу. Текст драйвера остаётся в логах: в нём адрес базы, имя роли и порт. */
function describeProbeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|ETIMEDOUT/i.test(message)) return "не отвечает";
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|CONNECTION/i.test(message)) return "нет соединения";
  if (/password|authentication|28P01/i.test(message)) return "доступ не принят";
  return "запрос не выполнен";
}

async function checkDatabase(): Promise<{ ok: boolean; ms: number; error?: string }> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      getDb().prepare("SELECT 1 AS ok").get(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout: база не ответила за 4 с")), DB_PROBE_TIMEOUT_MS);
      }),
    ]);
    return { ok: true, ms: Date.now() - startedAt };
  } catch (error) {
    console.error("[health] проба базы не прошла", error);
    return { ok: false, ms: Date.now() - startedAt, error: describeProbeFailure(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkCache(): Promise<{ ok: boolean; ms: number; backend: string }> {
  const startedAt = Date.now();
  const backend = cacheBackend();
  // Ключ свой у каждого процесса: на общий ключ инстансы писали друг поверх
  // друга, и проба показывала чужую запись как «кэш не отвечает».
  const probeKey = `health:probe:${process.pid}`;
  try {
    // Запись и чтение подряд: живой Redis отвечает на оба, мёртвый молча
    // отдаёт пустоту, и подмена памятью процесса становится видна.
    await cacheSet(probeKey, { at: startedAt }, 60);
    const back = await cacheGet<{ at: number }>(probeKey);
    return { ok: back?.at === startedAt, ms: Date.now() - startedAt, backend };
  } catch {
    return { ok: false, ms: Date.now() - startedAt, backend };
  }
}

export async function GET(request: Request) {
  // Лимит только для запросов снаружи. Внутренняя проба докера приходит на
  // 127.0.0.1 без прокси-заголовков: посади её в общее ведро — и чужой флуд
  // отправил бы контейнер в перезапуск по 429 на собственном healthcheck.
  if (request.headers.get("x-forwarded-for") || request.headers.get("x-real-ip")) {
    const limited = rateLimitResponse(request, "health", 60, 60_000);
    if (limited) return limited;
  }
  const startedAt = Date.now();
  const [database, cache] = await Promise.all([checkDatabase(), checkCache()]);

  // Без базы сервис бесполезен — это отказ. Без кэша он просто медленнее:
  // подбор снова пойдёт в каталоги, и ронять из-за этого контейнер нельзя.
  const ok = database.ok;

  return Response.json({
    status: ok ? "ok" : "degraded",
    database: { ok: database.ok, ms: database.ms, ...(database.error ? { error: database.error } : {}) },
    cache: { ok: cache.ok, ms: cache.ms, backend: cache.backend },
    ms: Date.now() - startedAt,
  }, {
    status: ok ? 200 : 503,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
