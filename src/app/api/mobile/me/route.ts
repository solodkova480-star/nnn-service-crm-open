import { getDb } from "@/lib/db";
import { accountVehicleIds, getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { mobileVehicleList } from "@/lib/mobile-vehicles.server";
import { mobileUnavailable } from "@/lib/mobile-route";
import { withRenewedClientSession } from "@/lib/client-cookie";

export const runtime = "nodejs";

/** Кабинет клиента: аккаунт и все его машины с фото, пробегом и следующей заменой. */
export async function GET(request: Request) {
  try { return await handleGet(request); } catch (error) { return mobileUnavailable("mobile-me", request, error); }
}

async function handleGet(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const db = getDb();
  const ids = await accountVehicleIds(account, db);
  // Потолка на число машин больше нет: список собирается четырьмя запросами на
  // весь гараж, а не по запросу на машину, поэтому и сотня, и тысяча
  // автомобилей отдаются одинаково. Раньше девятая машина молча пропадала.
  const vehicles = await mobileVehicleList(ids, db);
  // Открыл кабинет — значит пользуется: срок сессии отодвигается.
  return withRenewedClientSession({ account, vehicles }, request, account);
}
