/**
 * Причины, по которым Wappi не отправил сообщение, и что с ними делать.
 *
 * Модуль без серверных зависимостей: его читают и отправка (wappi.server),
 * и очередь напоминаний (customer-segments), и тесты напрямую — поэтому
 * здесь нет ни «@/»-импортов, ни обращения к сети.
 *
 * Раньше человек видел «Wappi HTTP 401: Not authorized in whatsapp» и не знал,
 * что делать: менеджер жал «Оформить» ещё раз, механик звал менеджера, а
 * телефон сервиса пять дней как вышел из WhatsApp. Теперь каждый ответ Wappi
 * переводится в «что случилось и кто чинит», а код остаётся в скобках — для
 * разбора по журналу.
 */

export type WappiFailureReason =
  /** Переменные WAPPI_* не заданы: канал не подключали вовсе. */
  | "not_configured"
  /** Номер короче десяти цифр — до Wappi дело не дошло. */
  | "bad_phone"
  /** 401: телефон сервиса вышел из WhatsApp, нужен новый QR. */
  | "not_authorized"
  /** 402: у профиля Wappi кончилась оплата. */
  | "payment_required"
  /** 400 «no LID found»: у получателя нет WhatsApp. */
  | "no_whatsapp"
  /** 403: Wappi не принял ключ доступа. */
  | "token_rejected"
  /** 404: профиля с таким идентификатором нет. */
  | "profile_not_found"
  /** 429: Wappi притормозил отправку. */
  | "rate_limited"
  /** Прочие 4xx: Wappi осознанно отказал именно этому сообщению. */
  | "rejected"
  /** 5xx: сбой на стороне Wappi — дошло ли сообщение, неизвестно. */
  | "server_error"
  /** Не дождались ответа — сообщение могло уйти. */
  | "timeout"
  /** Обрыв соединения — сообщение могло уйти. */
  | "network"
  /** Ответ 200 с незнакомым статусом: подтверждения нет. */
  | "not_confirmed";

/** Сколько ждём Wappi: живой канал отвечает за секунду-полторы (замер 26–29.09). */
export const WAPPI_TIMEOUT_MS = 5_000;

const HUMAN_TEXT: Record<WappiFailureReason, string> = {
  not_configured: "WhatsApp-канал не подключён: не заданы WAPPI_PROFILE_ID и WAPPI_API_TOKEN",
  bad_phone: "Номер телефона неполный — проверьте номер клиента",
  not_authorized: "Телефон сервиса отключился от WhatsApp — владелец должен отсканировать QR на wappi.pro",
  payment_required: "Закончилась оплата Wappi — владелец должен продлить профиль на wappi.pro",
  no_whatsapp: "На этот номер нет WhatsApp — позвоните клиенту или уточните номер",
  token_rejected: "Wappi не принял ключ доступа — проверьте WAPPI_API_TOKEN в настройках сервера",
  profile_not_found: "Профиль Wappi не найден — проверьте WAPPI_PROFILE_ID в настройках сервера",
  rate_limited: "Wappi временно ограничил отправку — сообщение уйдёт позже",
  rejected: "Wappi отклонил сообщение",
  server_error: "Сбой на стороне Wappi — дошло ли сообщение, неизвестно",
  timeout: `Wappi не ответил за ${WAPPI_TIMEOUT_MS / 1000} секунд — дошло ли сообщение, неизвестно`,
  network: "Нет связи с Wappi — дошло ли сообщение, неизвестно",
  not_confirmed: "Wappi не подтвердил отправку",
};

export function wappiFailureText(reason: WappiFailureReason): string {
  return HUMAN_TEXT[reason];
}

/** Причина по коду ответа. Тело ответа нужно ради «no LID»: это 400, но смысл другой. */
export function wappiReasonForHttp(status: number, detail = ""): WappiFailureReason {
  // Только 400 или 200 «не done»: 404 «profile not exists» — про наш профиль,
  // а не про номер клиента, и помечать из-за него номер нельзя.
  if ((status === 400 || status < 300) && looksLikeNoWhatsapp(detail)) return "no_whatsapp";
  if (status === 401 || /not authori[sz]ed/i.test(detail)) return "not_authorized";
  if (status === 402) return "payment_required";
  if (status === 403) return "token_rejected";
  if (status === 404) return "profile_not_found";
  if (status === 429) return "rate_limited";
  if (status >= 400 && status < 500) return "rejected";
  if (status >= 500) return "server_error";
  return "not_confirmed";
}

/**
 * Текст для человека: суть и что делать, а код Wappi — в скобках в конце.
 * Код нужен не менеджеру, а тому, кто потом разбирает журнал дня.
 */
export function describeWappiHttpFailure(status: number, detail = ""): { reason: WappiFailureReason; text: string } {
  const reason = wappiReasonForHttp(status, detail);
  const cleanDetail = detail.replace(/\s+/g, " ").trim().slice(0, 160);
  // Для «прочих» отказов ответ Wappi — единственная зацепка, почему именно.
  const base = reason === "rejected" && cleanDetail ? `${HUMAN_TEXT.rejected}: ${cleanDetail}` : HUMAN_TEXT[reason];
  return { reason, text: `${base} (Wappi ${status})` };
}

/** Исключение fetch → причина: таймаут и обрыв различаются, но оба «неизвестно». */
export function wappiReasonForException(error: unknown): WappiFailureReason {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (name === "TimeoutError" || name === "AbortError" || /timeout|timed out|aborted/i.test(message)) return "timeout";
  return "network";
}

/** Ответы Wappi про номер без WhatsApp (аудит 30.09, F13) и наш же текст о нём. */
const NO_WHATSAPP_PATTERN = /no LID|not on WhatsApp|not exists?|doesn'?t exist|not registered|нет WhatsApp/i;

function looksLikeNoWhatsapp(text: string): boolean {
  return NO_WHATSAPP_PATTERN.test(text) && !/profile|профил/i.test(text);
}

/**
 * Причина по одному тексту ошибки.
 *
 * Нужна там, где структурного ответа нет: старые записи в журнале, заглушка
 * канала в тестах, тексты вида «Wappi HTTP 403: …» из прошлых версий.
 */
export function wappiReasonFromText(error: string): WappiFailureReason {
  const text = String(error ?? "");
  if (/номер телефона/i.test(text)) return "bad_phone";
  if (/не настроен|не подключён|не заданы WAPPI/i.test(text)) return "not_configured";
  const code = Number(/(?:HTTP|Wappi)\s+(\d{3})/i.exec(text)?.[1] ?? 0);
  if (looksLikeNoWhatsapp(text) && (!code || code === 400 || code < 300)) return "no_whatsapp";
  if (code) return wappiReasonForHttp(code, text);
  if (/not authori[sz]ed|отключился от WhatsApp/i.test(text)) return "not_authorized";
  if (/оплата Wappi/i.test(text)) return "payment_required";
  if (/timeout|timed out|aborted|не ответил за/i.test(text)) return "timeout";
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|нет связи/i.test(text)) return "network";
  return "not_confirmed";
}

/**
 * Чем закончилась попытка:
 * refused    — канал отказал осознанно, сообщение точно не ушло: можно повторить;
 * unsendable — на этот номер не отправить никогда: повторять незачем;
 * unknown    — ответа нет или он невнятный: сообщение могло уйти, повтор вслепую
 *              прислал бы клиенту второе такое же.
 */
export type SendOutcome = "refused" | "unsendable" | "unknown";

export function sendOutcomeFor(reason: WappiFailureReason): SendOutcome {
  switch (reason) {
    case "bad_phone":
    case "no_whatsapp":
      return "unsendable";
    case "not_configured":
    case "not_authorized":
    case "payment_required":
    case "token_rejected":
    case "profile_not_found":
    case "rate_limited":
    case "rejected":
      return "refused";
    default:
      return "unknown";
  }
}

/**
 * Отказ всего канала, а не одного сообщения.
 *
 * После такого отказа следующему клиенту слать бесполезно: Wappi ответит тем
 * же. Стойка на пять минут сразу переходит на ручную отправку, а не ждёт
 * секунды на каждой приёмке.
 */
export function isChannelFailure(reason: WappiFailureReason): boolean {
  return reason === "not_authorized" || reason === "payment_required" || reason === "token_rejected"
    || reason === "profile_not_found" || reason === "timeout" || reason === "network" || reason === "server_error";
}
