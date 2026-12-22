import { audit, getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { isCronRequest } from "@/lib/cron-auth";
import { cleanupDatabase, databaseFootprint } from "@/lib/maintenance.server";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Еженедельная уборка базы.
 *
 * Ходит сюда планировщик — без staff-cookie, по заголовку с общим секретом,
 * как и рассылка напоминаний. Проверка секрета теперь общая для обоих
 * маршрутов (см. cron-auth): раньше в каждом лежала своя копия, и обе
 * сравнивали секрет посимвольно. Владелец может вызвать то же самое руками из
 * своего кабинета: иногда нужно посмотреть, куда растёт база, не дожидаясь
 * воскресенья.
 */

export async function GET(request: Request) {
  // Планировщик Vercel ходит по расписанию из vercel.json только GET-ом, а
  // уборка живёт в POST — из-за этого еженедельная чистка не выполнялась ни
  // разу, GET лишь показывал, куда растёт база. Для крона делаем работу, для
  // владельца всё остаётся как было.
  if (isCronRequest(request)) return POST(request);
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  const footprint = await databaseFootprint(db);
  return Response.json({ footprint }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  // Результат проверки запоминается: ниже он нужен ещё раз для метки актора в
  // аудите, а сверка в постоянное время — это два HMAC, считать их дважды на
  // каждый запрос незачем.
  const fromCron = isCronRequest(request);
  if (!fromCron && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  const before = await databaseFootprint(db);
  const cleaned = await cleanupDatabase(db);
  const after = await databaseFootprint(db);
  const removed = cleaned.reduce((total, item) => total + item.removed, 0);

  if (removed > 0) {
    await audit(
      "system",
      fromCron ? "cron" : "owner",
      "maintenance.cleanup",
      "database",
      "cleanup",
      { removed, tables: cleaned },
      db,
    ).catch(() => undefined);
  }

  return Response.json({ removed, cleaned, before, after }, { headers: { "Cache-Control": "no-store" } });
}
