/**
 * Заглушка WhatsApp-канала для тестов: сообщения не уходят наружу, а копятся
 * в памяти — так тест видит код, который получил бы клиент.
 */
export const sentMessages: Array<{ phone: string; message: string }> = [];

export function resetSentMessages(): void {
  sentMessages.length = 0;
  connected = true;
  authorized = true;
  failWith = null;
  failReason = undefined;
  deliverAnyway = false;
  delayMs = 0;
  paidUntil = null;
  sendAttempts = 0;
}

// Канал бывает не только исправным: сквозной тест напоминаний проверяет и то,
// как система ведёт себя при отключённом Wappi и при отказе отправки.
let connected = true;
let authorized = true;
let failWith: string | null = null;
// Причина отказа, как её отдаёт настоящий wappi.server (401 → not_authorized,
// no LID → no_whatsapp). Без неё очередь разбирает текст ошибки — как у
// старых записей журнала.
let failReason: string | undefined;
// Самый неприятный случай: сообщение клиенту ушло, а ответа мы не дождались.
// Без этого заглушка не умеет отличить «не доставлено» от «неизвестно», и
// повторная отправка того же напоминания тестами не ловится.
let deliverAnyway = false;
let delayMs = 0;
let paidUntil: string | null = null;
/** Сколько раз к «Wappi» обратились за отправкой — номер без WhatsApp трогать нельзя. */
let sendAttempts = 0;

export function setWappiState(options: { connected?: boolean; authorized?: boolean; failWith?: string | null; failReason?: string; deliverAnyway?: boolean; delayMs?: number; paidUntil?: string | null } = {}): void {
  connected = options.connected ?? true;
  authorized = options.authorized ?? connected;
  failWith = options.failWith ?? null;
  failReason = options.failReason;
  deliverAnyway = options.deliverAnyway ?? false;
  delayMs = options.delayMs ?? 0;
  paidUntil = options.paidUntil ?? null;
}

export function wappiSendAttempts(): number {
  return sendAttempts;
}

export function wappiConfigured(): boolean {
  return connected;
}

export async function wappiStatus(): Promise<{ configured: boolean; authorized: boolean; detail: string; profileHint: string; paidUntil: string | null }> {
  return {
    configured: connected,
    authorized: connected && authorized,
    detail: connected && authorized ? "Телефон профиля подключён" : "Телефон к профилю не привязан",
    profileHint: "…test",
    paidUntil,
  };
}

export async function sendWhatsappMessage(phone: string, message: string): Promise<{ ok: true } | { ok: false; error: string; reason?: string }> {
  sendAttempts += 1;
  // Живой канал отвечает не мгновенно — секунду-три. Задержка нужна тесту,
  // который проверяет, что планировщик успевает остановиться сам.
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (failWith) {
    if (deliverAnyway) sentMessages.push({ phone, message });
    return failReason ? { ok: false, error: failWith, reason: failReason } : { ok: false, error: failWith };
  }
  sentMessages.push({ phone, message });
  return { ok: true };
}
