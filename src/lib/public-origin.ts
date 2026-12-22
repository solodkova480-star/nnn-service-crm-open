/**
 * Домен для ссылок, которые сервис отдаёт наружу: личная страница клиента,
 * QR задания механика, ссылка на приложение.
 *
 * Хост нельзя брать из заголовков запроса: x-forwarded-host ставит сам
 * отправитель, а эти ссылки уходят клиенту в WhatsApp вместе с постоянным
 * токеном доступа к машине. Механик, закрывая работу с подменённым
 * заголовком, заставил бы официальный номер сервиса разослать клиенту
 * фишинговую ссылку с настоящим токеном. Поэтому сперва берём домен из
 * окружения, а на заголовки опираемся только в локальной разработке, где
 * ничего не настроено.
 */

function normalizeOrigin(value: string) {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  // Значение без схемы (так Vercel отдаёт VERCEL_PROJECT_PRODUCTION_URL) считаем
  // https, кроме локальной разработки — там сертификата нет.
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(trimmed);
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `${local ? "http" : "https"}://${trimmed}`;
  try {
    const url = new URL(withProtocol);
    return url.origin;
  } catch {
    return "";
  }
}

/** Доверенный домен из окружения. На Vercel VERCEL_PROJECT_PRODUCTION_URL есть всегда. */
export function configuredPublicOrigin() {
  const candidates = [
    process.env.NEXT_PUBLIC_APP_ORIGIN,
    process.env.APP_PUBLIC_ORIGIN,
    // Свой сервер задаёт адрес под именем NEXT_PUBLIC_APP_URL (docker-compose,
    // .env.example, инструкция по развёртыванию). Раньше этого имени в списке
    // не было — ни один кандидат не совпадал, и защита от подменённого Host
    // молча выключалась на боевом стенде. Обращение через скобки оставляет
    // чтение рантаймовым: NEXT_PUBLIC_-переменные Next подставляет на сборке,
    // а на сборке этого значения нет.
    process.env["NEXT_PUBLIC_APP_URL"],
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
  ];
  for (const candidate of candidates) {
    const origin = normalizeOrigin(candidate ?? "");
    if (origin) return origin;
  }
  return "";
}

export function publicRequestOrigin(request: Request) {
  const configured = configuredPublicOrigin();
  if (configured) return configured;

  // Фолбэк только для локального запуска: домен не настроен, значит наружу
  // ссылки и не уходят. Даже здесь предпочитаем Host самого сервера
  // подставляемому x-forwarded-host.
  const host = request.headers.get("host")?.trim();
  const protocol = new URL(request.url).protocol.replace(":", "");
  if (host && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) return `${protocol}://${host}`;
  return new URL(request.url).origin;
}
