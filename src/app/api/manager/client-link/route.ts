import { audit, getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { publicRequestOrigin } from "@/lib/public-origin";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * Перевыпуск персональной ссылки клиента: старая ссылка перестаёт работать
 * сразу (утечка ссылки, смена владельца, просьба клиента).
 */
const schema = z.object({ vehicleId: z.number().int().positive() });

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите автомобиль" }, { status: 400 });
  const db = getDb();
  const vehicle = await db.prepare(`SELECT v.id, v.make, v.model, v.plate, c.name AS customerName, c.phone
    FROM vehicles v JOIN customers c ON c.id = v.customer_id WHERE v.id = ?`).get<{ id: number; make: string; model: string; plate: string; customerName: string; phone: string }>(parsed.data.vehicleId);
  if (!vehicle) return Response.json({ error: "Автомобиль не найден" }, { status: 404 });
  const clientAccessToken = `client_${randomUUID()}`;
  await db.prepare("UPDATE vehicles SET client_access_id = ? WHERE id = ?").run(clientAccessToken, vehicle.id);
  await audit("manager", 1, "client_link_reissued", "vehicle", vehicle.id, {});
  const clientAccessUrl = `${publicRequestOrigin(request)}/client?token=${encodeURIComponent(clientAccessToken)}`;
  const message = `${vehicle.customerName}, ваша новая личная ссылка на автомобиль ${vehicle.make} ${vehicle.model} (${vehicle.plate}) в NNN SERVICE: ${clientAccessUrl}\nСтарая ссылка больше не действует.`;
  return Response.json({ clientAccessUrl, customerPhone: vehicle.phone, customerName: vehicle.customerName, message });
}
