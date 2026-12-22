import { getDb } from "@/lib/db";
import { findLiveCustomerByPhone } from "@/lib/customer-lookup.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { createBooking, listBookingSlots, listUpcomingBookings, updateBookingStatus } from "@/lib/bookings.server";
import { normalizePhone } from "@/lib/phone";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

export async function GET(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  // Расписание на день: менеджер по телефону сразу видит, куда есть место.
  const day = new URL(request.url).searchParams.get("day");
  const slots = day ? await listBookingSlots(new Date(day)) : [];
  return Response.json({ bookings: await listUpcomingBookings(), slots });
}

const createSchema = z.object({
  phone: z.string().trim().min(10).max(24),
  name: z.string().trim().min(2).max(120).default(""),
  vehicleId: z.number().int().positive().nullable().optional(),
  scheduledAt: z.string().datetime({ offset: true }),
  note: z.string().trim().max(300).default(""),
});

/**
 * Запись по звонку.
 *
 * Записаться можно было только из приложения. Клиент звонит — менеджер либо
 * держит время в голове, либо просит поставить приложение. Теперь запись
 * заводится прямо со стойки: карточка находится по телефону, а если клиент
 * новый — заводится сразу.
 */
export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите телефон клиента, дату и время" }, { status: 400 });
  const phone = normalizePhone(parsed.data.phone);
  if (!phone) return Response.json({ error: "Введите полный номер телефона" }, { status: 400 });
  const db = getDb();
  try {
    // Живая карточка (с проходом по объединённым дублям): запись на слитую
    // карточку потом не находилась ни в поиске, ни при «принять».
    let customer: { id: number; name: string } | null = await findLiveCustomerByPhone(db, phone);
    if (!customer) {
      if (!parsed.data.name) return Response.json({ error: "Клиента с таким номером нет — укажите имя, чтобы завести карточку" }, { status: 409 });
      customer = { id: Number((await db.prepare("INSERT INTO customers (phone, name) VALUES (?, ?)").run(phone, parsed.data.name)).lastInsertRowid), name: parsed.data.name };
    }
    const booking = await createBooking({
      customerId: customer.id, vehicleId: parsed.data.vehicleId ?? null, accountId: null,
      scheduledAt: new Date(parsed.data.scheduledAt), note: parsed.data.note, createdBy: "manager",
    }, db);
    return Response.json({ booking, customerName: customer.name }, { status: 201 });
  } catch (error) {
    return managerRouteFailure("manager/bookings", request, error, "Не удалось записать клиента");
  }
}

const schema = z.object({ id: z.number().int().positive(), status: z.enum(["confirmed", "cancelled", "done"]) });

/** Менеджер подтверждает, отменяет или закрывает запись. */
export async function PATCH(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите запись и статус" }, { status: 400 });
  try {
    return Response.json({ booking: await updateBookingStatus(parsed.data.id, parsed.data.status, { type: "manager", id: 1 }) });
  } catch (error) {
    return managerRouteFailure("manager/bookings", request, error, "Не удалось изменить запись");
  }
}
