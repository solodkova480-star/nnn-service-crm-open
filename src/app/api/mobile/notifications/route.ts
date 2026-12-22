import { getDb } from "@/lib/db";
import { accountVehicleIds, getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { listNotifications, markNotificationsRead } from "@/lib/client-notifications.server";
import { mobileUnavailable } from "@/lib/mobile-route";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * Область видимости ленты: свои машины (и привязанные по коду) плюс общие
 * уведомления собственной карточки клиента. Владельцев привязанных чужих
 * машин сюда не добавляем — иначе видна их полная лента.
 */
async function scopeOf(account: { id: number; customerId: number | null }) {
  const vehicleIds = await accountVehicleIds(account as Parameters<typeof accountVehicleIds>[0], getDb());
  return { customerIds: account.customerId ? [account.customerId] : [], vehicleIds };
}

/** Лента уведомлений клиента (заказ, закрытие работы, напоминания, записи). */
export async function GET(request: Request) {
  try { return await handleGet(request); } catch (error) { return mobileUnavailable("mobile-notifications", request, error); }
}

async function handleGet(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const notifications = await listNotifications(await scopeOf(account));
  return Response.json({ notifications, unread: notifications.filter((item) => !item.readAt).length });
}

const readSchema = z.object({ ids: z.array(z.number().int().positive()).min(1).max(100) });

export async function POST(request: Request) {
  try { return await handlePost(request); } catch (error) { return mobileUnavailable("mobile-notifications", request, error); }
}

async function handlePost(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const parsed = readSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите уведомления" }, { status: 400 });
  return Response.json({ marked: await markNotificationsRead(await scopeOf(account), parsed.data.ids) });
}
