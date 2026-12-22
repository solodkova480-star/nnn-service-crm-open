/**
 * Ограничение частоты запросов для публичных роутов (регистрация клиента,
 * личная страница, разбор техпаспорта, проверка чека). Счётчики живут в
 * памяти инстанса: на Vercel это лимит «на один воркер», чего достаточно,
 * чтобы бот не выжег квоты внешних источников и не залил базу мусором.
 */

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const MAX_TRACKED_KEYS = 5_000;

export function clientAddress(request: Request): string {
  // X-Real-IP ставит наш же вход: на Vercel — платформа, на своём сервере —
  // Caddy строкой `header_up X-Real-IP {remote_host}`, которая затирает
  // присланное клиентом. Раньше её не было, заголовок шёл насквозь, и ключ
  // ограничителя оказывался в руках того, кто подбирает пароль: он менял
  // адрес на каждом запросе и не упирался в лимит никогда.
  //
  // Мимо входа к приложению не попасть: в docker-compose у него `expose`, а не
  // `ports`, наружу торчит только Caddy. Поэтому заголовку здесь можно верить.
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  // Запасной путь, если заголовка нет: первые элементы цепочки пишет клиент,
  // а настоящий адрес прокси дописывает в конец. Сколько звеньев с конца —
  // наши, знает только тот, кто ставил вход: за Vercel и за нашим Caddy оно
  // одно, но если перед ними встанет ещё один прокси, последним окажется его
  // адрес и все посетители сольются в один счётчик. Отсюда TRUSTED_PROXY_HOPS.
  const chain = request.headers.get("x-forwarded-for")?.split(",").map((part) => part.trim()).filter(Boolean) ?? [];
  const hops = Number(process.env.TRUSTED_PROXY_HOPS);
  const trusted = Number.isSafeInteger(hops) && hops >= 1 ? hops : 1;
  // Пустая строка — честное «адрес не определён»: раньше здесь стояло слово
  // «unknown», и все такие запросы попадали в один общий счётчик. Один бот
  // выбирал его целиком, а вместе с ним запирал вход и приёмку всем сразу.
  return chain.at(-trusted) ?? chain.at(-1) ?? "";
}

let addressWarnedAt = 0;

/**
 * Ключ счётчика или null, если адрес определить нечем.
 *
 * Считать всех неизвестных одним ключом нельзя — это выключает работу всему
 * сервису вместо одного нарушителя. Поэтому запрос пропускается, а в журнал
 * уходит предупреждение: адрес не доходит только при неверно настроенном
 * прокси, и владелец должен это увидеть, а не гадать, почему лимиты молчат.
 * Вход при этом остаётся прикрыт: неудачные попытки считаются ещё и по самой
 * учётной записи (lib/login-throttle).
 */
function limitKey(request: Request, scope: string): string | null {
  const address = clientAddress(request);
  if (address) return `${scope}:${address}`;
  const now = Date.now();
  if (now - addressWarnedAt > 60_000) {
    addressWarnedAt = now;
    console.error("[лимиты] адрес посетителя не определён: вход не проставляет X-Real-IP или X-Forwarded-For — ограничения по адресу не работают");
  }
  return null;
}

/**
 * Убирает лишние корзины: сначала протухшие, а если их не хватило — те, чьё
 * окно кончится раньше всех. Раньше удалялись только протухшие, и поток
 * запросов с разными ключами (адрес в IPv6-сети меняется каждым запросом)
 * растил карту без потолка, пока инстанс не упирался в память.
 */
function prune(map: Map<string, Bucket>, now: number) {
  if (map.size <= MAX_TRACKED_KEYS) return;
  for (const [key, bucket] of map) if (bucket.resetAt <= now) map.delete(key);
  if (map.size <= MAX_TRACKED_KEYS) return;
  const byExpiry = [...map.entries()].sort((left, right) => left[1].resetAt - right[1].resetAt);
  for (const [key] of byExpiry.slice(0, map.size - MAX_TRACKED_KEYS)) map.delete(key);
}

export function checkRateLimit(key: string, limit: number, windowMs: number): { allowed: boolean; retryAfterSeconds: number; remaining: number } {
  const now = Date.now();
  prune(buckets, now);
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: 0, remaining: limit - 1 };
  }
  current.count += 1;
  if (current.count > limit) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)), remaining: 0 };
  }
  return { allowed: true, retryAfterSeconds: 0, remaining: limit - current.count };
}

/** Возвращает 429-ответ, если лимит исчерпан; иначе null — роут продолжает работу. */
export function rateLimitResponse(request: Request, scope: string, limit: number, windowMs: number): Response | null {
  const key = limitKey(request, scope);
  if (!key) return null;
  const result = checkRateLimit(key, limit, windowMs);
  if (result.allowed) return null;
  const minutes = Math.max(1, Math.ceil(result.retryAfterSeconds / 60));
  return Response.json(
    { error: `Слишком много запросов. Повторите через ${minutes} мин.` },
    { status: 429, headers: { "Retry-After": String(result.retryAfterSeconds) } },
  );
}

/** Для тестов и ручного сброса. */
export function resetRateLimits() {
  buckets.clear();
}

/**
 * Ограничитель подбора пароля: считаются только неудачные попытки, успешный
 * вход обнуляет счётчик.
 *
 * Обычный лимит по числу запросов для входа не годится: точка сидит за одним
 * внешним адресом, и менеджер, два механика и владелец, переустановившие
 * приложение утром, выбирали бы его на ровном месте — вся смена оставалась бы
 * без CRM на четверть часа. Подбор PIN при этом упирается в тот же порог,
 * потому что подбор — это и есть поток неудач.
 */
const loginFailures = new Map<string, Bucket>();

function loginKey(request: Request, scope: string) {
  return limitKey(request, scope);
}

/*
 * Ниже — та же корзина, но по готовому ключу. Считать неудачи нужно не только
 * по адресу: подбор пароля с мобильного оператора меняет адрес каждой попыткой,
 * поэтому вход считается ещё и по учётной записи (lib/login-throttle).
 * Раньше входа по ключу не было, и логин подсовывали в заголовке поддельного
 * Request — ключ тогда зависел от того, как clientAddress разберёт заголовки, и
 * стоило разбору измениться, как все учётные записи сливались в один общий
 * счётчик: десять ошибок любого человека запирали вход всей смене.
 */

/** Окно задаётся при записи неудачи, здесь достаточно порога. */
export function loginThrottledByKey(key: string, limit: number): Response | null {
  const now = Date.now();
  prune(loginFailures, now);
  const bucket = loginFailures.get(key);
  if (!bucket || bucket.resetAt <= now || bucket.count < limit) return null;
  const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  return Response.json(
    { error: `Слишком много попыток. Повторите через ${Math.max(1, Math.ceil(retryAfterSeconds / 60))} мин.` },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
  );
}

export function noteLoginFailureByKey(key: string, windowMs: number): void {
  const now = Date.now();
  const bucket = loginFailures.get(key);
  if (!bucket || bucket.resetAt <= now) loginFailures.set(key, { count: 1, resetAt: now + windowMs });
  else bucket.count += 1;
}

export function clearLoginFailuresByKey(key: string): void {
  loginFailures.delete(key);
}

/** Возвращает 429, если с этого адреса уже слишком много неудачных попыток. */
export function loginThrottled(request: Request, scope: string, limit: number): Response | null {
  const key = loginKey(request, scope);
  return key ? loginThrottledByKey(key, limit) : null;
}

export function noteLoginFailure(request: Request, scope: string, windowMs: number): void {
  const key = loginKey(request, scope);
  if (key) noteLoginFailureByKey(key, windowMs);
}

export function clearLoginFailures(request: Request, scope: string): void {
  const key = loginKey(request, scope);
  if (key) clearLoginFailuresByKey(key);
}

/** Для тестов. */
export function resetLoginFailures() {
  loginFailures.clear();
}
