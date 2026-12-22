import { getDb } from "@/lib/db";
import { accountVehicleIds, getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { mobileVehicle } from "@/lib/mobile-vehicles.server";
import { mobileUnavailable } from "@/lib/mobile-route";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try { return await handleGet(request, context); } catch (error) { return mobileUnavailable("mobile-vehicle", request, error); }
}

async function handleGet(request: Request, context: { params: Promise<{ id: string }> }) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const { id } = await context.params;
  const vehicleId = Number(id);
  const db = getDb();
  const ids = await accountVehicleIds(account, db);
  if (!ids.includes(vehicleId)) return Response.json({ error: "Автомобиль не привязан к вашему аккаунту" }, { status: 404 });
  const vehicle = await mobileVehicle(vehicleId, db, true);
  if (!vehicle) return Response.json({ error: "Автомобиль не найден" }, { status: 404 });
  return Response.json({ vehicle });
}
