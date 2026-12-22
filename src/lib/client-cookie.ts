import { CLIENT_COOKIE_NAME, CLIENT_COOKIE_MAX_AGE, createClientToken, readClientToken } from "@/lib/mobile-auth.server";
import type { ClientAccount } from "@/lib/mobile-auth.server";
import { NextResponse } from "next/server";

/**
 * Сессия клиента в cookie — для сайта, добавленного на экран «Домой» (iPhone
 * без Android-приложения). Приложение работает по Authorization и cookie
 * просто игнорирует.
 *
 * sameSite: "lax" — клиент приходит по ссылке из WhatsApp, и при "strict"
 * cookie не отправилась бы на первом же переходе, то есть вход бы не помнился.
 */
export function withClientSession<T>(payload: T, token: string, status = 200) {
  const response = NextResponse.json(payload, { status });
  response.cookies.set(CLIENT_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: CLIENT_COOKIE_MAX_AGE,
  });
  return response;
}

/**
 * Сессия продлевается сама, пока человек пользуется кабинетом.
 *
 * Раньше срок отсчитывался от дня входа и не двигался: клиент, заходивший
 * каждую неделю, всё равно упирался в него через три месяца и снова вводил
 * пароль — на телефоне, где пароль обычно и не помнят. Теперь каждый заход в
 * кабинет отодвигает срок, а тому, кто не появлялся, он честно истекает.
 *
 * Новый ключ выписывается не на каждый запрос, а когда до конца остаётся
 * меньше трети срока: перевыпуск на каждый чих — это лишняя работа и лишняя
 * возможность ошибиться.
 */
const RENEW_WHEN_LEFT_SECONDS = Math.floor(CLIENT_COOKIE_MAX_AGE / 3);

export function withRenewedClientSession<T>(payload: T, request: Request, account: ClientAccount) {
  const response = NextResponse.json(payload);
  const claim = readClientToken(request);
  if (!claim) return response;
  const secondsLeft = claim.expiresAt - Math.floor(Date.now() / 1000);
  if (secondsLeft > RENEW_WHEN_LEFT_SECONDS) return response;
  response.cookies.set(CLIENT_COOKIE_NAME, createClientToken(account.id, Number(account.tokenVersion ?? 1)), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: CLIENT_COOKIE_MAX_AGE,
  });
  return response;
}

export function withoutClientSession<T>(payload: T) {
  const response = NextResponse.json(payload);
  response.cookies.set(CLIENT_COOKIE_NAME, "", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 0 });
  return response;
}
