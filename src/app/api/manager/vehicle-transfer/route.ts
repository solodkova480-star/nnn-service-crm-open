import { audit, getDb } from "@/lib/db";
import { findOrCreateCustomerByPhone } from "@/lib/customer-lookup.server";
import { ensureBookingsSchema } from "@/lib/bookings.server";
import { normalizePhone, phoneSearchSuffix } from "@/lib/phone";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { ensureMobileSchema } from "@/lib/mobile-auth.server";
import { publicRequestOrigin } from "@/lib/public-origin";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { buildBreakInMessage, workshopClientsSchemaReady } from "@/lib/workshop-clients.server";
import { issueFirstInvite } from "@/lib/client-invites.server";
import { clientInvitePath } from "@/lib/client-routes";
import { buildInviteMessage } from "@/lib/whatsapp-messages";

export const runtime = "nodejs";

const schema = z.object({
  vehicleId: z.number().int().positive(), phone: z.string().trim().min(10).max(24), name: z.string().trim().min(2).max(120),
  /** Новый владелец пришёл через СТО-партнёра — отметка ставится только новой карточке. */
  workshopId: z.number().int().positive().nullable().optional(),
  /**
   * Переоформление из конфликта приёмки: приглашение в кабинет выпишет сама
   * приёмка и вложит в своё подтверждение. Иначе оно выписывалось здесь, ответ
   * стойка не показывала, а приёмка следом получала «приглашение уже есть» и
   * слала клиенту адрес входа без ключа.
   */
  issueInvite: z.boolean().default(true),
});

/**
 * Передача машины новому владельцу: новая (или существующая) карточка
 * клиента, новая личная ссылка, старые привязки приложения и напоминания
 * снимаются, история замен остаётся у машины.
 */
export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите машину, телефон и имя нового владельца" }, { status: 400 });
  const phone = normalizePhone(parsed.data.phone);
  const suffix = phoneSearchSuffix(parsed.data.phone);
  if (!phone || !suffix) return Response.json({ error: "Введите полный номер телефона" }, { status: 400 });
  const db = getDb();
  await ensureMobileSchema(db);
  // Таблица записей может ещё не существовать: на Postgres ошибка внутри
  // транзакции отменила бы всю передачу машины.
  await ensureBookingsSchema(db);
  // Отметка СТО у получателя — только когда колонка уже есть; передачу машины схема не задерживает.
  const workshopSchema = await workshopClientsSchemaReady(db);
  try {
    const result = await db.transaction(async (tx) => {
      const vehicle = await tx.prepare("SELECT id, customer_id AS customerId, make, model, plate FROM vehicles WHERE id = ? FOR UPDATE").get<{ id: number; customerId: number; make: string; model: string; plate: string }>(parsed.data.vehicleId);
      if (!vehicle) throw new Error("Автомобиль не найден");
      // Живая карточка получателя: по хвосту номера, минуя объединённые
      // дубли и служебную карточку «Бывшие владельцы».
      const { customer, created } = await findOrCreateCustomerByPhone(tx, phone, parsed.data.name, { forUpdate: true });
      if (customer.id === Number(vehicle.customerId)) throw new Error("Машина уже принадлежит этому клиенту");
      // Открытое задание держится за прежнего клиента: переоформи сейчас — и
      // работа закроется на одного, а карточка с историей уедет другому.
      const busy = await tx.prepare(`SELECT code FROM service_jobs WHERE vehicle_id = ? AND status IN ('ready', 'in_progress') ORDER BY id DESC LIMIT 1`)
        .get<{ code: string }>(vehicle.id);
      if (busy) throw new Error(`По машине идёт работа ${busy.code} — переоформить её можно после закрытия.`);
      if (created && parsed.data.workshopId && workshopSchema) {
        await tx.prepare("UPDATE customers SET workshop_id = ? WHERE id = ? AND workshop_id IS NULL").run(parsed.data.workshopId, customer.id);
      }
      const clientAccessId = `client_${randomUUID()}`;
      await tx.prepare("UPDATE vehicles SET customer_id = ?, client_access_id = ? WHERE id = ?").run(customer.id, clientAccessId, vehicle.id);
      await tx.prepare("DELETE FROM client_account_vehicles WHERE vehicle_id = ?").run(vehicle.id);
      // Напоминания прежнего владельца гаснут; обкаточное (без записи о работе)
      // переезжает к новому — мотор и обкатка теперь его.
      await tx.prepare("UPDATE service_reminders SET status = 'cancelled' WHERE vehicle_id = ? AND status IN ('scheduled','ready') AND service_record_id IS NOT NULL").run(vehicle.id);
      // Текст напоминания пересобирается: иначе новому владельцу ушло бы «Здравствуйте, <прежний>».
      const breakIns = await tx.prepare("SELECT id, target_mileage_km AS targetMileageKm FROM service_reminders WHERE vehicle_id = ? AND service_record_id IS NULL AND status IN ('scheduled','ready')")
        .all<{ id: number; targetMileageKm: number }>(vehicle.id);
      const workshopName = workshopSchema && parsed.data.workshopId
        ? (await tx.prepare("SELECT name FROM wholesale_buyers WHERE id = ?").get<{ name: string }>(parsed.data.workshopId))?.name ?? null
        : null;
      for (const reminder of breakIns) {
        await tx.prepare("UPDATE service_reminders SET customer_id = ?, message = ? WHERE id = ?").run(customer.id,
          buildBreakInMessage({ customerName: parsed.data.name, make: String(vehicle.make ?? ""), model: String(vehicle.model ?? ""), plate: String(vehicle.plate ?? ""), targetMileageKm: Number(reminder.targetMileageKm), workshopName }), reminder.id);
      }
      // Активные записи прежнего владельца на эту машину теряют смысл.
      await tx.prepare("UPDATE bookings SET status = 'cancelled' WHERE vehicle_id = ? AND status IN ('requested','confirmed')").run(vehicle.id);
      await audit("manager", 1, "vehicle_transferred", "vehicle", vehicle.id, { fromCustomerId: vehicle.customerId, toCustomerId: customer.id }, tx);
      return { vehicle, customerId: customer.id, clientAccessId, customerName: parsed.data.name };
    });
    // Домен для ссылки клиенту берётся из настроек сервиса, а не из адреса
    // запроса: это единственное место, где он собирался из request.url, и
    // менеджер, работающий с технического адреса развёртывания, рассылал новым
    // владельцам ссылки на этот адрес — по ним кабинет не открывается.
    const origin = publicRequestOrigin(request);
    // Ссылка /client?token=… открывает карточку только вошедшему клиенту с
    // машиной в гараже: новому владельцу без кабинета она отвечала «войдите»,
    // а войти ему было нечем. Поэтому — приглашение, как после приёмки; у кого
    // кабинет уже есть — адрес входа, машина появится в гараже сама.
    const invite = parsed.data.issueInvite
      ? await issueFirstInvite({ customerId: result.customerId, vehicleId: result.vehicle.id, createdBy: "manager" }, db).catch(() => ({ status: "no-link" as const }))
      : { status: "skipped" as const };
    // /invite, а не /client/invite: старые сборки приложения перехватывают
    // /client/* и не знают экрана приглашения (см. clientInvitePath).
    const clientAccessUrl = invite.status === "issued" ? `${origin}${clientInvitePath(invite.secret)}` : `${origin}/client/login`;
    const car = `${result.vehicle.make} ${result.vehicle.model}${result.vehicle.plate ? ` (${result.vehicle.plate})` : ""}`;
    const message = invite.status === "issued"
      ? buildInviteMessage({ name: result.customerName, link: clientAccessUrl })
      : invite.status === "has-cabinet"
        ? `Здравствуйте, ${result.customerName}! Ваш ${car} теперь закреплён за вами в NNN SERVICE. История обслуживания — в вашем личном кабинете: ${clientAccessUrl}`
        // Живое приглашение уже отправляли (или его выпишет приёмка) — адрес входа без ключа обещать нечего.
        : `Здравствуйте, ${result.customerName}! Ваш ${car} теперь закреплён за вами в NNN SERVICE. Ссылка в личный кабинет придёт отдельным сообщением.`;
    return Response.json({ ...result, clientAccessUrl, cabinetIsInvite: invite.status === "issued", message });
  } catch (error) {
    return managerRouteFailure("manager/vehicle-transfer", request, error, "Не удалось передать машину");
  }
}
