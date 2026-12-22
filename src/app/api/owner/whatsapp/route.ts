import { audit } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { normalizePhone } from "@/lib/phone";
import { getSetting, SETTING_KEYS } from "@/lib/settings.server";
import { sendWhatsappMessage, wappiStatus } from "@/lib/wappi.server";
import { noteSendResult, rememberProfileCheck } from "@/lib/whatsapp-channel.server";
import { z } from "zod";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Проверка канала WhatsApp.
 *
 * Раньше единственным способом узнать, работает ли отправка, было принять
 * настоящий заказ и спросить клиента, дошло ли ему сообщение. Здесь владелец
 * видит состояние профиля Wappi и может отправить пробное сообщение себе —
 * до того, как на канале завязаны напоминания, бланки и коды восстановления.
 *
 * Ответ проверки запоминается для всех (whatsapp-channel): владелец
 * пересканировал QR и нажал «Проверить» — плашка на стойке гаснет, а приёмка
 * снова шлёт сообщения сама, не дожидаясь планировщика.
 */
export async function GET(request: Request) {
  if (!isStaffRequest(request, ["owner", "manager"])) return staffUnauthorized();
  const status = await wappiStatus();
  const channel = await rememberProfileCheck(status).catch(() => null);
  return Response.json({ ...status, ok: channel?.ok ?? status.authorized, checkedAt: channel?.checkedAt ?? new Date().toISOString() });
}

const schema = z.object({ phone: z.string().trim().min(10).max(24) });

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  // Номер по умолчанию — телефон владельца из настроек: проверять канал на
  // клиенте, который ничего не заказывал, нельзя.
  const phone = normalizePhone(parsed.success ? parsed.data.phone : await getSetting(SETTING_KEYS.ownerAlertPhone));
  if (!phone || phone.replace(/\D/g, "").length < 10) {
    return Response.json({ error: "Укажите номер для проверки — или сохраните телефон владельца в настройках" }, { status: 400 });
  }
  const status = await wappiStatus();
  if (!status.configured) return Response.json({ error: status.detail }, { status: 409 });
  await rememberProfileCheck(status).catch(() => undefined);
  const stamp = new Date().toLocaleString("ru-KZ", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const result = await sendWhatsappMessage(phone, `NNN SERVICE: проверка связи ${stamp}. Если вы видите это сообщение — WhatsApp подключён, клиентам уйдут подтверждения и напоминания о замене.`);
  // Пробное сообщение — такая же проверка канала, как и ответ профиля.
  await noteSendResult(result).catch(() => undefined);
  await audit("owner", "owner", result.ok ? "whatsapp_test_sent" : "whatsapp_test_failed", "setting", 0,
    { phone, error: result.ok ? undefined : result.error });
  if (!result.ok) return Response.json({ error: result.error, status }, { status: 502 });
  return Response.json({ sent: true, phone, status });
}
