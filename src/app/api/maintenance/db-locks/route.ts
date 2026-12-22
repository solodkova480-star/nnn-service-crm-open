import { getDb } from "@/lib/db";
import { isCronRequest } from "@/lib/cron-auth";
import { listRecentErrors } from "@/lib/error-monitor.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Что сейчас делает база и кто кого держит.
 *
 * 18.09.2026 приёмка и закрытие работ висели по таймауту: ALTER TABLE на
 * таблице напоминаний встал в очередь за блокировкой, а за ним — все запросы
 * к этой таблице. Логов базы у сервиса нет, а Supabase SQL Editor есть только
 * у владельца. Этот маршрут показывает активные сессии Postgres и последние
 * ошибки системы; POST снимает застрявшие сессии — те, что ждут блокировку
 * или выполняют DDL дольше заданного времени. GET — владелец или служебный
 * ключ (только чтение, см. cron-auth). POST — только владелец: снятие сессий
 * обрывает чужие транзакции, по ключу это делать нельзя (аудит 30.09, SEC-02).
 * На SQLite — пусто.
 */
type ActivityRow = { pid: number; state: string | null; waitEventType: string | null; waitEvent: string | null; ageSeconds: number | null; query: string | null; applicationName: string | null };
type RawActivityRow = { pid: number; state: string | null; wait_type: string | null; wait_event: string | null; age_seconds: number | null; query: string | null; app_name: string | null };
const shape = (row: RawActivityRow): ActivityRow => ({ pid: Number(row.pid), state: row.state, waitEventType: row.wait_type, waitEvent: row.wait_event, ageSeconds: row.age_seconds === null ? null : Number(row.age_seconds), query: row.query, applicationName: row.app_name });

async function activity() {
  const db = getDb();
  if (db.dialect !== "postgres") return { dialect: db.dialect, sessions: [] as ActivityRow[] };
  // Без кавычек в алиасах: адаптер базы их не пропускает.
  const rows = await db.prepare(`SELECT pid, state, wait_event_type AS wait_type, wait_event AS wait_event,
      EXTRACT(EPOCH FROM (now() - query_start))::int AS age_seconds, left(query, 160) AS query, application_name AS app_name
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state IS NOT NULL AND state <> 'idle'
    ORDER BY query_start`).all<RawActivityRow>();
  return { dialect: db.dialect, sessions: rows.map(shape) };
}

export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  try {
    const [state, errors] = await Promise.all([activity(), listRecentErrors(15).catch(() => [])]);
    return Response.json({ ...state, errors });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось прочитать состояние базы" }, { status: 500 });
  }
}

/** Снять сессии, которые ждут блокировку или гоняют DDL дольше `olderThanSeconds` (по умолчанию 20 с). */
export async function POST(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const body = await request.json().catch(() => ({})) as { olderThanSeconds?: number };
  const olderThan = Math.max(5, Math.min(3600, Number(body.olderThanSeconds ?? 20) || 20));
  const db = getDb();
  if (db.dialect !== "postgres") return Response.json({ terminated: [] });
  try {
    const terminated = await db.prepare(`SELECT pid, pg_terminate_backend(pid) AS done, left(query, 160) AS query, wait_event_type AS wait_type
      FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state IS NOT NULL AND state <> 'idle'
        AND query_start < now() - make_interval(secs => ?)
        AND (wait_event_type = 'Lock' OR query ILIKE '%ALTER TABLE%' OR state = 'idle in transaction')`)
      .all<{ pid: number; done: boolean; query: string; wait_type: string | null }>(olderThan);
    return Response.json({ terminated, after: (await activity()).sessions });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось снять сессии" }, { status: 500 });
  }
}
