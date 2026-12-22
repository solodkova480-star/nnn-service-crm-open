import "server-only";

import type { CrmDatabase } from "@/lib/database";

/**
 * Регулярная уборка базы.
 *
 * В системе не было ни одной чистки: журнал событий, уведомления клиентам,
 * отработавшие QR-токены и кэш подбора копились без конца. На рабочей базе за
 * пару недель это уже тысячи строк, а дальше растёт только быстрее — вместе с
 * ним растёт время запросов на приёмке, где менеджер ждёт ответа с клиентом
 * перед стойкой.
 *
 * Что здесь НЕ трогается, и это принципиально: заказы, выполненные работы,
 * машины, клиенты, платежи, движения по складу и заработки механиков. Это
 * история сервиса — она нужна и через пять лет, по ней считают выработку и
 * разбирают спорные случаи. Убирается только то, что перестало значить
 * что-либо: истёкшее, использованное, доставленное, просроченное.
 */

/** Сколько дней храним каждый вид записей. */
const KEEP_DAYS = {
  /** Журнал действий: год закрывает любой разбор «кто что сделал». */
  audit: 365,
  /** Доставленные уведомления клиенту: полгода на случай вопросов. */
  notifications: 180,
  /** Ошибки приложения: три месяца, дальше они не про текущую версию. */
  errors: 90,
  /** Отработавшие QR-задания: месяц после закрытия работы. */
  jobTokens: 30,
  /** Коды восстановления пароля: неделя после истечения. */
  passwordResets: 7,
} as const;

/** События, которые ретенция не трогает: в них лежит то, что больше нигде не хранится. */
const MERGE_ACTIONS = ["customers_merged", "customers_merge_undone"] as const;

export type CleanupResult = {
  table: string;
  removed: number;
  note: string;
};

function cutoff(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
}

/**
 * Чистит то, что перестало быть нужным.
 *
 * Кэш подбора живёт своей жизнью: записи с истёкшим сроком удаляются, но сам
 * кэш остаётся — он и держит скорость. Машина, которую подбирали месяц назад,
 * открывается за секунду вместо десяти, и это то, ради чего он есть.
 */
export async function cleanupDatabase(db: CrmDatabase): Promise<CleanupResult[]> {
  const results: CleanupResult[] = [];
  const now = new Date().toISOString();

  const run = async (table: string, sql: string, params: unknown[], note: string) => {
    try {
      const result = await db.prepare(sql).run(...params);
      const removed = Number(result?.changes ?? 0);
      if (removed > 0) results.push({ table, removed, note });
    } catch {
      // Таблицы может не быть на старой базе — это не повод останавливать уборку.
    }
  };

  await run("vehicle_filter_cache",
    "DELETE FROM vehicle_filter_cache WHERE expires_at < ?", [now],
    "просроченный кэш подбора: сам кэш остаётся и держит скорость");

  // Слияние карточек клиентов — исключение: снимок «что и откуда переехало»
  // живёт только в этом событии, и по нему же слияние откатывается. Убрав его
  // по возрасту, уборка отняла бы единственную возможность разъединить
  // ошибочно слитых людей.
  const keepForever = MERGE_ACTIONS.map(() => "?").join(",");
  await run("audit_events",
    `DELETE FROM audit_events WHERE created_at < ? AND action NOT IN (${keepForever})`,
    [cutoff(KEEP_DAYS.audit), ...MERGE_ACTIONS],
    `журнал действий старше ${KEEP_DAYS.audit} дней, кроме слияний клиентов`);

  await run("client_notifications",
    "DELETE FROM client_notifications WHERE created_at < ? AND read_at IS NOT NULL", [cutoff(KEEP_DAYS.notifications)],
    `прочитанные уведомления старше ${KEEP_DAYS.notifications} дней`);

  await run("system_errors",
    "DELETE FROM system_errors WHERE created_at < ?", [cutoff(KEEP_DAYS.errors)],
    `ошибки приложения старше ${KEEP_DAYS.errors} дней`);

  // Токен задания живёт до закрытия работы. Использованный или истёкший месяц
  // назад открыть уже нельзя — он только занимает место в таблице, по которой
  // механик ищет своё задание.
  //
  // Незакрытую работу уборка не трогает, даже если её QR выписан давно: машина
  // могла простоять месяц в ожидании запчасти, и владелец требовал, чтобы QR
  // действовал, пока работа не завершена. Раньше условие смотрело только на
  // возраст, и такое задание становилось неоткрываемым.
  await run("service_job_tokens",
    `DELETE FROM service_job_tokens WHERE (used_at IS NOT NULL OR expires_at < ?) AND created_at < ?
      AND job_id NOT IN (SELECT id FROM service_jobs WHERE status IN ('ready','in_progress'))`,
    [now, cutoff(KEEP_DAYS.jobTokens)],
    `отработавшие QR-задания старше ${KEEP_DAYS.jobTokens} дней`);

  await run("service_tokens",
    "DELETE FROM service_tokens WHERE (used_at IS NOT NULL OR expires_at < ?) AND created_at < ?",
    [now, cutoff(KEEP_DAYS.jobTokens)],
    `отработавшие талоны старше ${KEEP_DAYS.jobTokens} дней`);

  await run("client_password_resets",
    "DELETE FROM client_password_resets WHERE (used_at IS NOT NULL OR expires_at < ?) AND created_at < ?",
    [now, cutoff(KEEP_DAYS.passwordResets)],
    "отработавшие коды восстановления пароля");

  return results;
}

/**
 * Сколько строк в самых быстрорастущих таблицах — чтобы видеть, куда идёт база,
 * не открывая её руками.
 */
export async function databaseFootprint(db: CrmDatabase): Promise<Array<{ table: string; rows: number }>> {
  const tables = [
    "audit_events", "client_notifications", "vehicle_filter_cache", "system_errors",
    "service_job_tokens", "mileage_readings", "service_jobs", "vehicles", "customers",
  ];
  const footprint: Array<{ table: string; rows: number }> = [];
  for (const table of tables) {
    try {
      const row = await db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get<{ total: number }>();
      footprint.push({ table, rows: Number(row?.total ?? 0) });
    } catch {
      // Нет таблицы — нет строки в отчёте.
    }
  }
  return footprint.sort((left, right) => right.rows - left.rows);
}
