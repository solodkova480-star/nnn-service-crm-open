import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { editVehicle, parseVehicleEdit, withOkFalse } from "@/lib/customer-edit.server";
import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";

/**
 * Правка машины клиента: госномер, VIN, марка, модель, год, цвет, мотор,
 * «км в день». Смена VIN или (у машины без VIN) госномера пересчитывает ключ
 * машины, как при регистрации. VIN другой машины — 409 с conflict и
 * подсказкой про «Передать машину»; госномер — 409, только когда он чей-то
 * ключ (машина без VIN), а переставленный номер между машинами с VIN
 * сохраняется с предупреждением. Пробег здесь не правится — для него
 * /api/manager/mileage-correction с причиной и журналом.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return withOkFalse(staffUnauthorized());
  const parsed = parseVehicleEdit(await request.json().catch(() => null));
  if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: 400 });
  try {
    const { status, body } = await editVehicle(getDb(), parsed.input, staffAuditIdentity(session));
    return Response.json(body, { status });
  } catch (error) {
    return withOkFalse(managerRouteFailure("manager/vehicle-edit", request, error, "Не удалось сохранить машину"));
  }
}
