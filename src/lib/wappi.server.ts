import "server-only";

// Относительный путь с расширением: этот модуль собирают и тесты, которые
// читают его напрямую (customer-segments.server → ./wappi.server.ts), без
// разрешения алиасов «@/».
import {
  describeWappiHttpFailure,
  WAPPI_TIMEOUT_MS,
  wappiFailureText,
  wappiReasonForException,
  wappiReasonForHttp,
  type WappiFailureReason,
} from "./whatsapp-errors.ts";

/**
 * Отправка WhatsApp-сообщений через Wappi (https://wappi.pro).
 * Профиль и токен задаются в окружении: WAPPI_PROFILE_ID и WAPPI_API_TOKEN.
 * Пока переменные не заданы, отправка отключена и напоминания остаются
 * в статусе ready для ручной обработки.
 */

const WAPPI_BASE_URL = process.env.WAPPI_BASE_URL || "https://wappi.pro";

export function wappiConfigured(): boolean {
  return Boolean(process.env.WAPPI_PROFILE_ID && process.env.WAPPI_API_TOKEN);
}

/**
 * Итог отправки. В отказе, кроме текста для человека, — причина: по ней
 * очередь решает, повторять ли (см. sendOutcomeFor), а стойка — переходить
 * ли на ручную отправку. Раньше решение принималось разбором строки «Wappi
 * HTTP 4xx», и любой другой текст ошибки молча считался «неизвестно».
 */
export type WappiSendResult =
  | { ok: true }
  | { ok: false; error: string; reason?: WappiFailureReason; httpStatus?: number };

/**
 * Живое состояние канала.
 *
 * Одних переменных окружения мало: Wappi работает через телефон с WhatsApp, и
 * канал отваливается молча — телефон разрядился, вышли из аккаунта, кончилась
 * оплата профиля. Сообщения при этом не уходят, а сервис узнаёт об этом от
 * клиента, который не получил напоминание. Проверка отвечает на один вопрос:
 * уйдёт ли сообщение прямо сейчас.
 */
export type WappiStatus = {
  configured: boolean;
  authorized: boolean;
  /** Что показать человеку: «телефон подключён» либо причина молчания. */
  detail: string;
  /** Хвост идентификатора профиля — чтобы отличить боевой профиль от чужого. */
  profileHint: string;
  /** До какого числа оплачен профиль (ISO), если Wappi его сообщил. */
  paidUntil?: string | null;
  /** Почему канал молчит — для плашки на стойке; у живого канала не задано. */
  reason?: WappiFailureReason;
};

export async function wappiStatus(): Promise<WappiStatus> {
  const profileId = process.env.WAPPI_PROFILE_ID;
  const token = process.env.WAPPI_API_TOKEN;
  const profileHint = profileId ? `…${profileId.slice(-4)}` : "";
  if (!profileId || !token) {
    return { configured: false, authorized: false, profileHint, detail: "Не заданы WAPPI_PROFILE_ID и WAPPI_API_TOKEN", reason: "not_configured", paidUntil: null };
  }
  try {
    const response = await fetch(`${WAPPI_BASE_URL}/api/sync/get/status?profile_id=${encodeURIComponent(profileId)}`, {
      headers: { Authorization: token },
      // Пять секунд, а не пятнадцать: живой Wappi отвечает за секунду, и
      // проверка статуса не должна держать экран владельца дольше этого.
      signal: AbortSignal.timeout(WAPPI_TIMEOUT_MS),
      cache: "no-store",
    });
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      const failure = describeWappiHttpFailure(response.status, String(payload?.detail ?? ""));
      return { configured: true, authorized: false, profileHint, detail: failure.text, reason: failure.reason, paidUntil: null };
    }
    // Признак ровно один: Wappi отдаёт authorized. Смягчать проверку нельзя —
    // ложное «подключено» хуже молчания: сервис будет считать, что клиент
    // получил напоминание, а тот не получил ничего. Соседнее app_status
    // «connecting» означает как раз «QR ещё не отсканирован».
    const authorized = payload?.authorized === true
      || String(payload?.app_status ?? "").toLowerCase() === "connected";
    const profileName = String(payload?.name ?? "").trim();
    const phone = String(payload?.phone ?? "").trim();
    const paidUntilRaw = String(payload?.payment_expired_at ?? "").trim();
    const paidUntilDate = paidUntilRaw ? new Date(paidUntilRaw) : null;
    const paidUntil = paidUntilDate && !Number.isNaN(paidUntilDate.getTime()) ? paidUntilDate : null;
    // Профиль Wappi платный помесячно. Кончилась оплата — молчат и
    // подтверждения, и напоминания, и коды восстановления пароля.
    const daysLeft = paidUntil ? Math.ceil((paidUntil.getTime() - Date.now()) / 86_400_000) : null;
    const paymentNote = paidUntil && daysLeft !== null && daysLeft <= 7
      ? ` Оплата профиля ${daysLeft > 0 ? `заканчивается через ${daysLeft} дн. (${paidUntil.toLocaleDateString("ru-KZ")})` : "закончилась"} — продлите на wappi.pro, иначе отправка встанет.`
      : "";
    return {
      configured: true,
      authorized,
      profileHint: profileName ? `${profileName} ${profileHint}`.trim() : profileHint,
      paidUntil: paidUntil ? paidUntil.toISOString() : null,
      reason: authorized ? undefined : "not_authorized",
      detail: authorized
        ? `Телефон ${phone || "профиля"} подключён — сообщения уходят.${paymentNote}`
        : `Телефон сервиса отключился от WhatsApp (${String(payload?.app_status ?? "нет связи")}). Откройте wappi.pro, зайдите в профиль и отсканируйте QR телефоном сервиса — тем, с которого пишете клиентам.${paymentNote}`,
    };
  } catch (error) {
    const reason = wappiReasonForException(error);
    return { configured: true, authorized: false, profileHint, detail: wappiFailureText(reason), reason, paidUntil: null };
  }
}

export async function sendWhatsappMessage(phone: string, message: string): Promise<WappiSendResult> {
  const profileId = process.env.WAPPI_PROFILE_ID;
  const token = process.env.WAPPI_API_TOKEN;
  if (!profileId || !token) return { ok: false, error: "Wappi не настроен: заполните WAPPI_PROFILE_ID и WAPPI_API_TOKEN", reason: "not_configured" };
  const recipient = phone.replace(/\D/g, "");
  if (recipient.length < 10) return { ok: false, error: "Номер телефона неполный", reason: "bad_phone" };
  try {
    const response = await fetch(`${WAPPI_BASE_URL}/api/sync/message/send?profile_id=${encodeURIComponent(profileId)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: token,
      },
      body: JSON.stringify({ recipient, body: message }),
      // Отправка идёт после ответа стойке (after), но и там дольше пяти
      // секунд ждать нечего: исход всё равно «неизвестно», а функция живёт
      // ограниченное время на всю очередь.
      signal: AbortSignal.timeout(WAPPI_TIMEOUT_MS),
      cache: "no-store",
    });
    const payload = await response.json().catch(() => null) as { status?: string; detail?: string } | null;
    if (!response.ok) {
      const failure = describeWappiHttpFailure(response.status, String(payload?.detail ?? ""));
      return { ok: false, error: failure.text, reason: failure.reason, httpStatus: response.status };
    }
    if (payload?.status && payload.status !== "done") {
      // 200, но «не done»: иногда так приходит и «нет WhatsApp у номера».
      const detail = String(payload.detail ?? payload.status);
      const reason = wappiReasonForHttp(response.status, detail);
      const text = reason === "no_whatsapp" ? wappiFailureText(reason) : `${wappiFailureText("not_confirmed")}: ${detail.slice(0, 160)}`;
      return { ok: false, error: text, reason, httpStatus: response.status };
    }
    return { ok: true };
  } catch (error) {
    const reason = wappiReasonForException(error);
    return { ok: false, error: wappiFailureText(reason), reason };
  }
}
