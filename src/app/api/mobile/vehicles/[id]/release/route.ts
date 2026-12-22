import { randomUUID } from "node:crypto";
import { audit, getDb } from "@/lib/db";
import { ensureBookingsSchema } from "@/lib/bookings.server";
import { accountVehicleIds, getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { ensureVehicleReleaseSchema } from "@/lib/vehicle-release.server";
import { mobileUnavailable } from "@/lib/mobile-route";

export const runtime = "nodejs";
// Отвязка идёт транзакцией на несколько таблиц: даём ей дожить до понятного
// ответа, а не до молчаливого обрыва платформой.
export const maxDuration = 30;

/**
 * «Я продал машину»: отвязать машину от аккаунта. Собственная машина
 * карточки клиента переводится на служебного клиента «Бывшие владельцы»,
 * напоминания по ней отменяются; привязанная кодом — просто отвязывается.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try { return await handlePost(request, context); } catch (error) { return mobileUnavailable("mobile-release", request, error); }
}

async function handlePost(request: Request, context: { params: Promise<{ id: string }> }) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const { id } = await context.params;
  const vehicleId = Number(id);
  const db = getDb();
  if (!(await accountVehicleIds(account, db)).includes(vehicleId)) return Response.json({ error: "Автомобиль не привязан к аккаунту" }, { status: 404 });
  // Машину на подъёмнике отвязывать нельзя: заказ закроется на служебную
  // карточку, и клиент не получит ни бланка, ни напоминания.
  // Таблица записей может ещё не существовать — создаём до транзакции.
  // Отказ самого досоздания не должен валить отвязку: на бою схему ведут
  // миграции, права на DDL у роли может не быть вовсе, а нужные таблицы при
  // этом на месте. Если их всё-таки нет, это увидит следующий запрос — и
  // ответит понятной ошибкой, а не «не смог выполнить ALTER TABLE».
  await ensureBookingsSchema(db).catch(() => undefined);
  await ensureVehicleReleaseSchema(db).catch(() => undefined);
  const openJob = await db.prepare(`SELECT code FROM service_jobs WHERE vehicle_id = ? AND status IN ('ready','in_progress') LIMIT 1`).get<{ code: string }>(vehicleId);
  if (openJob) return Response.json({ error: `По машине идёт работа ${openJob.code} — дождитесь её завершения или обратитесь к менеджеру.` }, { status: 409 });

  await db.transaction(async (tx) => {
    await tx.prepare("DELETE FROM client_account_vehicles WHERE account_id = ? AND vehicle_id = ?").run(account.id, vehicleId);
    const vehicle = await tx.prepare("SELECT customer_id AS customerId FROM vehicles WHERE id = ?").get<{ customerId: number }>(vehicleId);
    if (vehicle && account.customerId && Number(vehicle.customerId) === account.customerId) {
      let archive = await tx.prepare("SELECT id FROM customers WHERE phone = '+70000000000'").get<{ id: number }>();
      if (!archive) archive = { id: Number((await tx.prepare("INSERT INTO customers (phone, name) VALUES ('+70000000000', 'Бывшие владельцы')").run()).lastInsertRowid) };
      // Личная ссылка перевыпускается: по старой прежний владелец (и любой,
      // кому он её переслал) снова привязал бы машину к своему приложению.
      // Отметка «ждёт нового владельца»: по ней приёмка поймёт, что машину
      // нужно переоформить на того, кто приехал, а не отбивать «VIN привязан
      // к другому клиенту».
      await tx.prepare("UPDATE vehicles SET customer_id = ?, client_access_id = ?, released_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(archive.id, `client_${randomUUID()}`, vehicleId);
      await tx.prepare("UPDATE service_reminders SET status = 'cancelled' WHERE vehicle_id = ? AND status IN ('scheduled','ready')").run(vehicleId);
      await tx.prepare("UPDATE bookings SET status = 'cancelled' WHERE vehicle_id = ? AND status IN ('requested','confirmed')").run(vehicleId);
      await tx.prepare("DELETE FROM client_account_vehicles WHERE vehicle_id = ?").run(vehicleId);
    }
    await audit("client", account.id, "client_vehicle_released", "vehicle", vehicleId, {}, tx);
  });
  return Response.json({ released: true });
}
