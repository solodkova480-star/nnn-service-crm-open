import { getDb } from "@/lib/db";
import { accountVehicleIds, getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { findBlank } from "@/lib/mobile-vehicles.server";
import { mobileUnavailable } from "@/lib/mobile-route";

export const runtime = "nodejs";

/** Электронный бланк замены — тот самый листок под капот, только в телефоне. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try { return await handleGet(request, context); } catch (error) { return mobileUnavailable("mobile-blank", request, error); }
}

async function handleGet(request: Request, context: { params: Promise<{ id: string }> }) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const { id } = await context.params;
  const db = getDb();
  const blank = await findBlank(id, await accountVehicleIds(account, db), db);
  if (!blank) return Response.json({ error: "Бланк не найден" }, { status: 404 });
  return Response.json({ blank, service: { name: "NNN SERVICE", phone: process.env.PAYMENT_RECIPIENT_MASK ?? "", address: process.env.SERVICE_ADDRESS ?? "" } });
}
