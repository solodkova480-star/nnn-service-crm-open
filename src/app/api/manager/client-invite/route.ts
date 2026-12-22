import { audit, getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { createInvite } from "@/lib/client-invites.server";
import { clientInvitePath } from "@/lib/client-routes";
import { normalizePhone } from "@/lib/phone";
import { publicRequestOrigin } from "@/lib/public-origin";
import { sendWhatsappMessage, wappiConfigured } from "@/lib/wappi.server";
import { buildInviteMessage } from "@/lib/whatsapp-messages";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Приглашение клиента в личный кабинет.
 *
 * Раньше завести клиента можно было только полным оформлением заказа: VIN,
 * госномер, подбор масла, сумма, механик. А менеджеру часто нужно другое —
 * записать телефон и отправить человеку ссылку, чтобы тот завёл кабинет и
 * пришёл уже с QR.
 *
 * Ссылка одноразовая и живёт двое суток (INVITE_TTL_MS). Отправляется в WhatsApp сама, если
 * канал подключён; если нет — возвращается готовая ссылка на wa.me, и менеджер
 * отправляет её со своего телефона.
 */
const schema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().min(10).max(24),
  vehicleId: z.number().int().positive().optional(),
});

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return Response.json({ error: "Нужны имя и телефон клиента" }, { status: 400 });
  }
  const phone = normalizePhone(body.data.phone);
  if (!phone) return Response.json({ error: "Проверьте номер телефона" }, { status: 400 });

  const db = getDb();
  const name = body.data.name.trim();
  try {
    // Клиент мог уже приезжать — тогда приглашение выписывается на его карточку,
    // а не заводится вторая с тем же номером.
    const existing = await db.prepare("SELECT id, name FROM customers WHERE phone = ? AND merged_into_id IS NULL ORDER BY id LIMIT 1")
      .get<{ id: number; name: string }>(phone).catch(() => null);

    const customerId = existing?.id ?? Number((await db.prepare(
      "INSERT INTO customers (phone, name) VALUES (?, ?)")
      .run(phone, name)).lastInsertRowid);

    // У клиента уже есть кабинет. Второе приглашение завело бы ему ВТОРОЙ
    // аккаунт на тот же телефон, а после этого восстановление пароля по номеру
    // не работает никогда: сервер видит два аккаунта и отказывается выбирать за
    // менеджера. Такому клиенту нужна не регистрация, а ссылка на вход; пароль,
    // если он его забыл, менеджер выдаёт кнопкой рядом.
    //
    // Кабинетом считается только подтверждённая связка — неподтверждённый
    // аккаунт карточку не видит, и отвечать по нему «кабинет уже есть» значит
    // оставить клиента вовсе без входа (см. cabinetExists в client-invites).
    const account = await db.prepare("SELECT id FROM client_accounts WHERE customer_id = ? AND customer_link_status = 'confirmed' LIMIT 1")
      .get<{ id: number }>(customerId).catch(() => null);
    if (account) {
      // Логин — отдельным запросом: на базе, где колонку ещё не завели,
      // проверка «кабинет уже есть» не должна ломаться вместе с ним.
      const login = await db.prepare("SELECT login FROM client_accounts WHERE id = ?")
        .get<{ login: string | null }>(account.id).then((row) => row?.login ?? null).catch(() => null);
      const loginLink = `${publicRequestOrigin(request)}/client/login`;
      // Логин называем прямо в сообщении: клиент, забывший его, иначе ходил
      // по кругу «попросите менеджера отправить ссылку» — «вот ссылка на
      // вход». У старых кабинетов логина нет вовсе: им — путь через «Забыли
      // пароль?» по этому номеру, логин кабинет попросит придумать сразу после
      // входа.
      const message = login
        ? `Здравствуйте, ${name}! Кабинет NNN Service у вас уже есть. Ваш логин: ${login}. Вход: ${loginLink} — если не помните пароль, нажмите «Забыли логин или пароль?», код придёт сюда, в WhatsApp.`
        : `Здравствуйте, ${name}! Кабинет NNN Service у вас уже есть. Откройте ${loginLink}, нажмите «Забыли логин или пароль?» и введите этот номер — код придёт сюда, в WhatsApp. После входа кабинет попросит придумать логин.`;
      return Response.json({
        customerId,
        existingAccount: true,
        link: loginLink,
        phone,
        message,
        delivered: false,
      }, { headers: { "Cache-Control": "no-store" } });
    }

    const invite = await createInvite({ customerId, vehicleId: body.data.vehicleId ?? null }, db);

    // /invite, а не /client/invite: старые сборки приложения перехватывают
    // /client/* и не знают экрана приглашения (см. clientInvitePath).
    const link = `${publicRequestOrigin(request)}${clientInvitePath(invite.secret)}`;
    const message = buildInviteMessage({ name, link });

    const sent = wappiConfigured() ? await sendWhatsappMessage(phone, message).catch(() => null) : null;

    await audit("manager", "manager", "client.invite", "customer", customerId, {
      phone, vehicleId: body.data.vehicleId ?? null, delivered: Boolean(sent?.ok),
    }, db).catch(() => undefined);

    // Текст возвращается целиком: когда канал не подключён или сообщение не ушло,
    // менеджер отправляет то же самое со своего телефона.
    return Response.json({
      customerId,
      link,
      phone,
      message,
      expiresAt: invite.expiresAt,
      delivered: Boolean(sent?.ok),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // Раньше отсюда на всё подряд уходил 429, и отказ базы менеджер читал как
    // «слишком часто, подождите» — хотя лимита он не превышал. Свой класс у
    // ошибки лимита в общей библиотеке не заведён, поэтому узнаём её по тексту;
    // не узнаем — тот же текст уйдёт как 409, а не как авария.
    if (error instanceof Error && /Слишком много приглашений/i.test(error.message)) {
      return Response.json({ error: error.message }, { status: 429, headers: { "Retry-After": "600" } });
    }
    return managerRouteFailure("manager/client-invite", request, error, "Не удалось выписать приглашение");
  }
}
