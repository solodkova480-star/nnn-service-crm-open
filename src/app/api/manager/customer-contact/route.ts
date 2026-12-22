import { audit, getDb } from "@/lib/db";
import { phoneTakenByAnotherCustomer } from "@/lib/customer-lookup.server";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { normalizePhone, phoneSearchSuffix } from "@/lib/phone";
import { ARCHIVE_CUSTOMER_PHONE, ensureMobileSchema } from "@/lib/mobile-auth.server";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

/**
 * Правка контактов клиента: телефон и имя.
 *
 * Телефон менять было нечем — ни один роут не трогал customers.phone. Клиент
 * сменил номер, приезжает: менеджер ищет по новому телефону, не находит и
 * заводит вторую карточку. Машины, история замен и аккаунт приложения остаются
 * на старой, и дальше расходятся два клиента вместо одного: напоминания уходят
 * на мёртвый номер, а в приложении клиент своей истории не видит.
 *
 * Здесь же правится имя: приёмка перезаписывает его молча, а опечатку в
 * фамилии иначе не исправить.
 */
const schema = z.object({
  customerId: z.number().int().positive(),
  phone: z.string().trim().min(10).max(24).optional(),
  name: z.string().trim().min(2).max(120).optional(),
}).refine((value) => Boolean(value.phone) || Boolean(value.name), {
  message: "Укажите новый телефон или имя",
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: parsed.error.issues[0]?.message ?? "Проверьте данные клиента" }, { status: 400 });
  }
  const { customerId, name } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  // Маршрут пишет в client_accounts, а эту таблицу базовая схема не создаёт.
  // Поднимаем её до транзакции: на Postgres ошибка внутри транзакции отменила
  // бы и смену телефона в карточке клиента.
  await ensureMobileSchema(db);

  let phone: string | undefined;
  if (parsed.data.phone) {
    phone = normalizePhone(parsed.data.phone) ?? undefined;
    if (!phone) return Response.json({ error: "Введите полный номер телефона" }, { status: 400 });
    // На этом номере живёт служебная карточка «Бывшие владельцы».
    if (phone === ARCHIVE_CUSTOMER_PHONE) {
      return Response.json({ error: "Этот номер занят служебной записью сервиса" }, { status: 409 });
    }
  }

  try {
    const result = await db.transaction(async (tx) => {
      const customer = await tx.prepare("SELECT id, name, phone FROM customers WHERE id = ? FOR UPDATE")
        .get<{ id: number; name: string; phone: string }>(customerId);
      if (!customer) throw new Error("Клиент не найден");

      if (phone && phone !== customer.phone) {
        // Второй клиент с тем же номером — это будущие дубли и чужие машины в
        // одном аккаунте приложения. Такой перенос делается слиянием карточек,
        // а не сменой телефона.
        // Объединённые дубли не считаются занятыми: вернуть выжившей карточке
        // её старый номер после слияния — нормально.
        const taken = await phoneTakenByAnotherCustomer(tx, phone, customerId);
        if (taken) throw new Error(`Этот номер уже у клиента «${taken.name}» (#${taken.id}) — объедините карточки в разделе владельца`);
      }

      const changes: string[] = [];
      const params: unknown[] = [];
      const changed: Record<string, unknown> = {};
      if (phone && phone !== customer.phone) {
        changes.push("phone = ?"); params.push(phone);
        changed.phoneFrom = customer.phone; changed.phoneTo = phone;
      }
      if (name && name !== customer.name) {
        changes.push("name = ?"); params.push(name);
        changed.nameFrom = customer.name; changed.nameTo = name;
      }
      if (!changes.length) return { customerId, name: customer.name, phone: customer.phone, changed: false };

      await tx.prepare(`UPDATE customers SET ${changes.join(", ")} WHERE id = ?`).run(...params, customerId);

      // Аккаунт приложения привязан к карточке, но телефон в нём свой — иначе
      // восстановление пароля уйдёт на старый номер. Заглушка отсюда убрана:
      // на Postgres она всё равно не спасала (упавшая команда отменяет
      // транзакцию целиком), зато прятала расхождение — в карточке новый номер,
      // в приложении старый, и клиент не может восстановить пароль.
      if (changed.phoneTo) {
        await tx.prepare("UPDATE client_accounts SET phone = ? WHERE customer_id = ?")
          .run(phone, customerId);
      }

      await audit(actor.actorType, actor.actorId, "customer_contact_updated", "customer", customerId, changed, tx);
      return { customerId, name: name ?? customer.name, phone: phone ?? customer.phone, changed: true };
    });
    return Response.json(result);
  } catch (error) {
    return managerRouteFailure("manager/customer-contact", request, error, "Не удалось сохранить контакты");
  }
}
