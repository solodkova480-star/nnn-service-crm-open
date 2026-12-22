import { getDb } from "@/lib/db";
import { accountVehicleIds, getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { createBooking, listBookingSlots, listBookingsForClient, updateBookingStatus } from "@/lib/bookings.server";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { rateLimitResponse } from "@/lib/rate-limit";
import { accountRateLimit } from "@/lib/mobile-rate-limit";
import { mobileUnavailable } from "@/lib/mobile-route";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * Отказ базы приезжал клиенту как 409 «конфликт» — тем же кодом, каким
 * отвечает занятый слот. Человек читал «не удалось записаться» и жал кнопку
 * ещё раз, а в «Ошибках системы» у владельца было пусто. Сбой инфраструктуры
 * теперь отделён от делового отказа и говорит, что это временно.
 */
function bookingFailure(request: Request, error: unknown, message: string): Response {
  const known = describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : null);
  if (known) return Response.json({ error: known }, { status: 503 });
  return Response.json({ error: error instanceof Error ? error.message : message }, { status: 409 });
}

export async function GET(request: Request) {
  try { return await handleGet(request); } catch (error) { return mobileUnavailable("mobile-bookings", request, error); }
}

async function handleGet(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const db = getDb();
  // Показываем и записи на машины гаража: чужая запись на свою машину иначе
  // блокировала клиента невидимо для него.
  const vehicleIds = await accountVehicleIds(account, db);
  const bookings = await listBookingsForClient({
    customerIds: account.customerId ? [account.customerId] : [], vehicleIds,
  }, db);
  // Свободные слоты на выбранный день — чтобы клиент выбирал из расписания,
  // а не угадывал время и получал отказ.
  const day = new URL(request.url).searchParams.get("day");
  const slots = day ? await listBookingSlots(new Date(day), db) : [];
  return Response.json({ bookings, slots });
}

const createSchema = z.object({ vehicleId: z.number().int().positive().nullable().optional(), scheduledAt: z.string().datetime({ offset: true }), note: z.string().trim().max(300).default("") });

/** Клиент записывается на визит из приложения. */
export async function POST(request: Request) {
  try { return await handlePost(request); } catch (error) { return mobileUnavailable("mobile-bookings", request, error); }
}

async function handlePost(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  // Лимит после проверки сессии и по аккаунту: за одним адресом оператора
  // сидит полгорода, и десять записей в час выбирали чужие люди.
  const limited = accountRateLimit("mobile-booking", account.id, 10, 60 * 60_000)
    ?? rateLimitResponse(request, "mobile-booking-ip", 60, 60 * 60_000);
  if (limited) return limited;
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Выберите дату и время" }, { status: 400 });
  const db = getDb();
  const vehicleId = parsed.data.vehicleId ?? null;
  if (vehicleId && !(await accountVehicleIds(account, db)).includes(vehicleId)) return Response.json({ error: "Автомобиль не привязан к аккаунту" }, { status: 404 });
  // Карточка клиента подтверждена не у всех: машину, привязанную кодом из
  // WhatsApp, аккаунт видит, а карточку её владельца — нет. Тогда запись
  // оформляем на владельца самой машины, иначе у таких клиентов кнопка
  // «записаться» просто молчала бы с ответом «аккаунт не привязан».
  const owner = !account.customerId && vehicleId
    ? await db.prepare("SELECT customer_id AS customerId FROM vehicles WHERE id = ?").get<{ customerId: number | null }>(vehicleId)
    : null;
  const customerId = account.customerId ?? owner?.customerId ?? null;
  if (!customerId) return Response.json({ error: "Выберите машину — запись оформляется на неё" }, { status: 409 });
  try {
    const booking = await createBooking({ customerId, vehicleId, accountId: account.id, scheduledAt: new Date(parsed.data.scheduledAt), note: parsed.data.note });
    return Response.json({ booking }, { status: 201 });
  } catch (error) {
    return bookingFailure(request, error, "Не удалось записаться");
  }
}

const cancelSchema = z.object({ id: z.number().int().positive() });

/** Отмена своей записи. */
export async function DELETE(request: Request) {
  try { return await handleDelete(request); } catch (error) { return mobileUnavailable("mobile-bookings", request, error); }
}

async function handleDelete(request: Request) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  const parsed = cancelSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите запись" }, { status: 400 });
  const db = getDb();
  const vehicleIds = await accountVehicleIds(account, db);
  const own = (await listBookingsForClient({
    customerIds: account.customerId ? [account.customerId] : [], vehicleIds,
  }, db)).find((booking) => booking.id === parsed.data.id);
  if (!own) return Response.json({ error: "Запись не найдена" }, { status: 404 });
  try {
    return Response.json({ booking: await updateBookingStatus(own.id, "cancelled", { type: "client", id: account.id }) });
  } catch (error) {
    return bookingFailure(request, error, "Не удалось отменить");
  }
}
