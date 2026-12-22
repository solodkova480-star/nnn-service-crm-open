import { getDb } from "@/lib/db";
import { isCronRequest } from "@/lib/cron-auth";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Схема боевой базы как есть: таблицы, колонки, NOT NULL, тип.
 *
 * 18.09.2026 два падения подряд — «нет колонки closed_jobs у смен», «источник
 * длиннее 240» — были расхождением между кодом и базой, которое ни тесты
 * (свежая SQLite), ни проверки «таблица существует» не видят. Этот снимок
 * сравнивается со схемой в src/lib/db.ts скриптом, и расхождения видны до
 * того, как в них упрётся клиент у стойки. Владелец или планировщик по секрету.
 */
export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  if (db.dialect !== "postgres") return Response.json({ dialect: db.dialect, columns: [] });
  try {
    const columns = await db.prepare(`SELECT table_name AS table_name, column_name AS column_name, data_type AS data_type, is_nullable AS is_nullable, column_default AS column_default
      FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`)
      .all<{ table_name: string; column_name: string; data_type: string; is_nullable: string; column_default: string | null }>();
    const checks = await db.prepare(`SELECT conrelid::regclass::text AS table_name, conname AS name, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace ORDER BY 1, 2`)
      .all<{ table_name: string; name: string; definition: string }>().catch(() => []);
    return Response.json({ dialect: db.dialect, columns, checks });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось прочитать схему" }, { status: 500 });
  }
}
