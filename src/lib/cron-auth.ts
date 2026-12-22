import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Пропуск планировщика.
 *
 * Мимо сессии сотрудника ходят только плановые задачи из vercel.json и
 * служебная диагностика на чтение. Проверка их общего секрета жила в каждом
 * файле своей копией и сравнивалась обычным `===`: посимвольно, с выходом на
 * первом несовпадении. Здесь сверка в постоянное время, как у паролей и
 * подписей сессий.
 *
 * Второе: у CRON_SECRET нигде не было требования к длине. На своём сервере
 * docker-compose хотя бы не даёт оставить его пустым, а на Vercel не проверяет
 * никто — короткий секрет уезжал на бой молча.
 *
 * Третье (аудит 30.09, SEC-02): ключ планировщика пускал и в денежные
 * операции — возврат продажи, «оплачено» по долгу СТО, удаление СТО, слияние
 * позиций каталога. Ключ лежит в Vercel, в docker-compose, в скриптах и
 * побывал в сессиях агентов; его утечка давала всё это, а в журнале оставалось
 * безликое «system». Теперь, какой бы маршрут ни позвал isCronRequest, ключ
 * действует только на адресах из двух списков ниже: плановые задачи и
 * диагностика только на чтение (GET). Новый маршрут сам собой в них не
 * попадёт — его придётся вписать сюда, и тест сверит список с vercel.json.
 */

/** Такой же порог, как у STAFF_SESSION_SECRET: короче — это уже не секрет. */
export const CRON_SECRET_MIN_LENGTH = 32;

/**
 * Плановые задачи из vercel.json. Им ключ даёт полный доступ к своему
 * маршруту — ради них он и существует.
 */
export const SCHEDULED_TASK_PATHS: readonly string[] = [
  "/api/reminders/process",
  "/api/maintenance/cleanup",
  "/api/owner/daily-digest",
  "/api/cron/close-shifts",
];

/**
 * Служебная диагностика: что делает база, что легло в таблицы, где тратится
 * время. Ключ пускает сюда только на чтение — GET. Снять зависшие сессии
 * (db-locks POST) и применить сверку склада (supply-reconcile POST) может
 * только владелец из своего кабинета.
 */
export const MAINTENANCE_READ_PATHS: readonly string[] = [
  "/api/maintenance/perf",
  "/api/maintenance/recent",
  "/api/maintenance/day-log",
  "/api/maintenance/schema",
  "/api/maintenance/db-locks",
  "/api/maintenance/rockauto",
  "/api/maintenance/oil-prices",
];

function equal(left: string, right: string) {
  // Сравниваются дайджесты, а не сами строки: timingSafeEqual на строках
  // разной длины бросает исключение и этим же выдаёт длину секрета.
  const leftDigest = createHmac("sha256", "nnn-constant-time").update(left).digest();
  const rightDigest = createHmac("sha256", "nnn-constant-time").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

/** Пригодный секрет либо null — с объяснением в журнале, если он задан, но короток. */
export function cronSecret(): string | null {
  const secret = process.env.CRON_SECRET ?? "";
  if (secret.length >= CRON_SECRET_MIN_LENGTH) return secret;
  if (secret) {
    console.error(`[cron] CRON_SECRET короче ${CRON_SECRET_MIN_LENGTH} символов — запросы планировщика отклоняются. Новый: openssl rand -base64 36`);
  }
  return null;
}

/**
 * Отдельный ключ только для чтения диагностики. Необязателен: без него
 * диагностику читает CRON_SECRET, как и раньше. Нужен, чтобы дать ключ
 * разработчику, не отдавая ему планировщик, и чтобы CRON_SECRET можно было
 * перевыпустить, не ломая чужие скрипты диагностики.
 */
function maintenanceReadSecret(): string | null {
  const secret = process.env.MAINTENANCE_READ_SECRET ?? "";
  return secret.length >= CRON_SECRET_MIN_LENGTH ? secret : null;
}

function requestPath(request: Request): string {
  try {
    // Хвостовой «/» Next и так уводит редиректом, но сравнение не должно от него зависеть.
    return new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  } catch {
    return "";
  }
}

type ServiceKeyScope = "scheduled" | "maintenance-read";

function serviceKeyScope(request: Request): ServiceKeyScope | null {
  const path = requestPath(request);
  if (SCHEDULED_TASK_PATHS.includes(path)) return "scheduled";
  const method = request.method.toUpperCase();
  if (MAINTENANCE_READ_PATHS.includes(path) && (method === "GET" || method === "HEAD")) return "maintenance-read";
  return null;
}

/**
 * Запрос несёт служебный ключ И адресован туда, где ключ вообще действует.
 *
 * На любом другом адресе — false даже при верном ключе: денежные и удаляющие
 * операции требуют входа владельца или менеджера.
 */
export function isCronRequest(request: Request): boolean {
  const scope = serviceKeyScope(request);
  if (!scope) return false;
  const authorization = request.headers.get("authorization") ?? "";
  const secret = cronSecret();
  if (secret && equal(authorization, `Bearer ${secret}`)) return true;
  const readSecret = scope === "maintenance-read" ? maintenanceReadSecret() : null;
  return Boolean(readSecret && equal(authorization, `Bearer ${readSecret}`));
}

/**
 * Похоже ли, что стучался именно планировщик, а не случайный прохожий.
 *
 * Нужно, чтобы отличить «ключ не настроен» от чужого стука: жаловаться на
 * ненастроенный ключ в ответ на каждый анонимный запрос — значит завалить
 * мусором журнал ошибок владельца.
 *
 * Vercel Cron помечает свои запросы отдельным заголовком. Внешний cron шлёт
 * только Authorization, и здесь важно не спутать его с сотрудником из
 * мобильного приложения: у того в этом же заголовке лежит сессия вида
 * «payload.подпись», всегда с точкой, а секрет планировщика — сплошная строка.
 */
export function looksLikeScheduler(request: Request): boolean {
  if (request.headers.get("x-vercel-cron")) return true;
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer\s+/i.test(authorization)) return false;
  return !authorization.replace(/^Bearer\s+/i, "").includes(".");
}
