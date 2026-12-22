import assert from "node:assert/strict";
import test from "node:test";
import {
  describeWappiHttpFailure,
  isChannelFailure,
  sendOutcomeFor,
  wappiReasonForException,
  wappiReasonFromText,
} from "../src/lib/whatsapp-errors.ts";

/**
 * Тексты отказов Wappi и что с ними делать (аудит 30.09: HTTP-01, F13).
 *
 * Менеджер видел «Wappi HTTP 401: Not authorized in whatsapp» и не понимал,
 * что телефон сервиса вышел из WhatsApp. А «no LID found» (у номера нет
 * WhatsApp) считался обычным отказом, и напоминание на такой номер
 * возвращалось в очередь каждые 15 минут бесконечно.
 */

test("401 — телефон сервиса отключился: понятный текст, код остаётся в скобках", () => {
  const failure = describeWappiHttpFailure(401, "Not authorized in whatsapp");
  assert.equal(failure.reason, "not_authorized");
  assert.match(failure.text, /Телефон сервиса отключился от WhatsApp/);
  assert.match(failure.text, /отсканировать QR на wappi\.pro/);
  assert.match(failure.text, /\(Wappi 401\)$/);
  assert.doesNotMatch(failure.text, /Not authorized/, "английский ответ Wappi человеку не показываем");
});

test("402 — кончилась оплата, 403 — ключ, 404 — профиль", () => {
  assert.match(describeWappiHttpFailure(402).text, /Закончилась оплата Wappi/);
  assert.equal(describeWappiHttpFailure(403).reason, "token_rejected");
  assert.equal(describeWappiHttpFailure(404, "Profile not exists").reason, "profile_not_found",
    "404 про наш профиль — не повод помечать номер клиента «без WhatsApp»");
});

test("400 «no LID found» — у номера нет WhatsApp, повторять бесполезно", () => {
  const failure = describeWappiHttpFailure(400, "no LID found");
  assert.equal(failure.reason, "no_whatsapp");
  assert.match(failure.text, /На этот номер нет WhatsApp/);
  assert.equal(sendOutcomeFor(failure.reason), "unsendable");
  // Прочий 400 — отказ именно этому сообщению, с ответом Wappi в тексте.
  const other = describeWappiHttpFailure(400, "body is too long");
  assert.equal(other.reason, "rejected");
  assert.match(other.text, /body is too long/);
  assert.equal(sendOutcomeFor(other.reason), "refused");
});

test("разбор по тексту понимает и старые записи «Wappi HTTP …», и новые тексты", () => {
  assert.equal(wappiReasonFromText("Wappi HTTP 403: токен не принят"), "token_rejected");
  assert.equal(wappiReasonFromText("Wappi HTTP 401: Not authorized in whatsapp"), "not_authorized");
  assert.equal(wappiReasonFromText("Wappi HTTP 400: no LID found"), "no_whatsapp");
  assert.equal(wappiReasonFromText("Wappi HTTP 502"), "server_error");
  assert.equal(wappiReasonFromText("The operation was aborted due to timeout"), "timeout");
  assert.equal(wappiReasonFromText("fetch failed"), "network");
  assert.equal(wappiReasonFromText("Номер телефона неполный"), "bad_phone");
  assert.equal(wappiReasonFromText("Wappi не настроен: заполните WAPPI_PROFILE_ID и WAPPI_API_TOKEN"), "not_configured");
  // Собственные тексты разбираются обратно в ту же причину — по ним решает очередь.
  for (const status of [401, 402, 403, 404, 429, 500]) {
    const failure = describeWappiHttpFailure(status);
    assert.equal(wappiReasonFromText(failure.text), failure.reason, `код ${status}`);
  }
  assert.equal(wappiReasonFromText(describeWappiHttpFailure(400, "no LID found").text), "no_whatsapp");
  assert.equal(wappiReasonFromText("канал недоступен"), "not_confirmed", "невнятное — «неизвестно», а не «отказ»");
});

test("исходы: отказ повторяем, неизвестное — нет, безнадёжное — закрываем", () => {
  assert.equal(sendOutcomeFor("not_authorized"), "refused");
  assert.equal(sendOutcomeFor("payment_required"), "refused");
  assert.equal(sendOutcomeFor("timeout"), "unknown");
  assert.equal(sendOutcomeFor("server_error"), "unknown");
  assert.equal(sendOutcomeFor("bad_phone"), "unsendable");
});

test("отказ всего канала отличается от отказа одному сообщению", () => {
  assert.equal(isChannelFailure("not_authorized"), true);
  assert.equal(isChannelFailure("payment_required"), true);
  assert.equal(isChannelFailure("timeout"), true);
  assert.equal(isChannelFailure("no_whatsapp"), false, "нет WhatsApp у одного клиента — канал жив");
  assert.equal(isChannelFailure("rejected"), false);
  assert.equal(isChannelFailure("not_confirmed"), false);
});

test("исключения fetch: таймаут отдельно от обрыва", () => {
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  assert.equal(wappiReasonForException(timeout), "timeout");
  assert.equal(wappiReasonForException(new TypeError("fetch failed")), "network");
});
