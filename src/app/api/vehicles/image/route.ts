import { findVehicleImage } from "@/lib/vehicle-image.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";

export const runtime = "nodejs";

const schema = z.object({
  make: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(80),
  year: z.number().int().min(1886).max(new Date().getFullYear() + 1).nullable().optional(),
});

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json());
  if (!parsed.success) return Response.json({ error: "Некорректные данные автомобиля" }, { status: 400 });
  const image = await findVehicleImage(parsed.data.make, parsed.data.model, parsed.data.year);
  return Response.json({ image });
}
