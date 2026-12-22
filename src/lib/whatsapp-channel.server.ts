import "server-only";

import { getDb } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";
import { getSetting, setSetting } from "@/lib/settings.server";
import { wappiConfigured, wappiStatus, type WappiSendResult, type WappiStatus } from "@/lib/wappi.server";
import { isChannelFailure, wappiFailureText, wappiReasonFromText, type WappiFailureReason } from "@/lib/whatsapp-errors";

/**
 * Честное состояние WhatsApp-канала.
 *
 * 25.09 телефон сервиса вышел из WhatsApp, и пять дней клиенты не получали ни
 * подтверждений, ни бланков, а в настройках CRM всё это время горело «Wappi
 * подключён»: признаком служило наличие ключей в окружении. Теперь
 * «подключён» — только если Wappi сам сказал, что телефон авторизован, или
 * последнее сообщение действительно ушло.
 *
 * Состояние хранится в app_settings (общее для всех инстансов Vercel) и в
 * памяти инстанса. Его обновляют: планировщик каждые 15 минут, проверка
 * владельцем, запрос плашки (не чаще раза в 5 минут) и каждая отправка —
 * отказ канала сразу переводит стойку на ручную отправку.
 */

export type WhatsappChannelCode = "ok" | WappiFailureReason;

export type WhatsappChannelStatus = {
  ok: boolean;
  code: WhatsappChannelCode;
  /** Что показать человеку: «сообщения уходят» или почему нет и кто чинит. */
  reason: string;
  /** До какого числа оплачен профиль Wappi (ISO) — для жёлтой плашки. */
  paidUntil: string | null;
  checkedAt: string;
  /** profile — ответ Wappi о профиле; send — вывод из последней отправки. */
  source: "profile" | "send";
};

const STATUS_SETTING_KEY = "whatsapp_channel_status";

/** Сколько доверяем последней проверке, прежде чем спросить Wappi заново. */
export const CHANNEL_STATUS_CACHE_MS = 5 * 60_000;
/**
 * Отказ канала при отправке держит стойку на ручной отправке пять минут:
 * дольше — и починенный канал простаивал бы, короче — и каждая приёмка
 * снова ждала бы мёртвый Wappi.
 */
const SEND_FAILURE_HOLD_MS = 5 * 60_000;
/**
 * Проверка профиля старше получаса — «неизвестно»: планировщик ходит каждые
 * 15 минут, и если свежее его нет, судить по ней о канале уже нельзя.
 */
const PROFILE_STATUS_TRUST_MS = 30 * 60_000;
/** Как часто инстанс перечитывает общее состояние из базы на горячем пути. */
const MEMORY_TRUST_MS = 30_000;
/**
 * После неудачной (не ответившей) проверки профиля не спрашиваем Wappi снова
 * минуту: плашка на трёх вкладках иначе ждала бы по 5 секунд каждые две минуты.
 */
const FAILED_CHECK_PAUSE_MS = 60_000;

const OK_TEXT = "Телефон сервиса подключён — сообщения уходят";

/**
 * Осознанный отказ профиля: Wappi ответил, и ответ однозначный — телефон вышел
 * из WhatsApp, кончилась оплата, ключ или профиль не те. Само не пройдёт, пока
 * человек не починит, поэтому такой ответ держит стойку на ручной отправке
 * полчаса (до следующей проверки планировщиком).
 */
const DELIBERATE_PROFILE_REFUSALS: ReadonlySet<WhatsappChannelCode> = new Set<WhatsappChannelCode>([
  "not_authorized", "payment_required", "token_rejected", "profile_not_found",
]);

/**
 * Сбой самой проверки, а не ответ о телефоне: Wappi не ответил за 5 секунд,
 * оборвалась связь, 5xx или 429. Одна такая медленная проверка (крон, открытые
 * настройки, опрос плашки) раньше писала «канал лежит» на 30 минут в общее
 * состояние, и все приёмки уходили на ручную отправку при живом канале.
 */
function isTransientCheckFailure(code: WhatsappChannelCode): boolean {
  return code === "timeout" || code === "network" || code === "server_error" || code === "rate_limited";
}

type Memo = { status: WhatsappChannelStatus; seenAt: number };
const globalForChannel = globalThis as unknown as {
  nnnWhatsappChannel?: Memo;
  nnnWhatsappChannelCheck?: Promise<WhatsappChannelStatus>;
  nnnWhatsappCheckFailedAt?: number;
};

function ageMs(status: WhatsappChannelStatus, now = Date.now()): number {
  const at = new Date(status.checkedAt).getTime();
  return Number.isFinite(at) ? now - at : Number.POSITIVE_INFINITY;
}

function parseStored(raw: string): WhatsappChannelStatus | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<WhatsappChannelStatus>;
    if (typeof value.ok !== "boolean" || typeof value.checkedAt !== "string") return null;
    return {
      ok: value.ok,
      code: (value.code ?? (value.ok ? "ok" : "not_confirmed")) as WhatsappChannelCode,
      reason: String(value.reason ?? (value.ok ? OK_TEXT : "")),
      paidUntil: typeof value.paidUntil === "string" ? value.paidUntil : null,
      checkedAt: value.checkedAt,
      source: value.source === "send" ? "send" : "profile",
    };
  } catch {
    return null;
  }
}

function newer(a: WhatsappChannelStatus | null, b: WhatsappChannelStatus | null): WhatsappChannelStatus | null {
  if (!a) return b;
  if (!b) return a;
  return ageMs(a) <= ageMs(b) ? a : b;
}

/** Канал не настроен вовсе — состояние без сети и без базы. */
function notConfiguredStatus(): WhatsappChannelStatus {
  return {
    ok: false, code: "not_configured", reason: wappiFailureText("not_configured"),
    paidUntil: null, checkedAt: new Date().toISOString(), source: "profile",
  };
}

/** Ответ Wappi о профиле → состояние канала. */
export function statusFromProfileCheck(check: WappiStatus, now = new Date()): WhatsappChannelStatus {
  const ok = check.configured && check.authorized;
  const code: WhatsappChannelCode = ok
    ? "ok"
    : check.reason ?? (check.configured ? wappiReasonFromText(check.detail) : "not_configured");
  return {
    ok,
    // Текст ответа «не авторизован» у старых сборок заглушки нейтральный —
    // тогда причина берётся из кода, а не из формулировки.
    code: code === "not_confirmed" && check.configured ? "not_authorized" : code,
    reason: check.detail || (ok ? OK_TEXT : wappiFailureText("not_authorized")),
    paidUntil: check.paidUntil ?? null,
    checkedAt: now.toISOString(),
    source: "profile",
  };
}

/** Последнее известное состояние без обращения к Wappi: память, затем база. */
export async function readChannelStatus(db: CrmDatabase = getDb()): Promise<WhatsappChannelStatus | null> {
  const memo = globalForChannel.nnnWhatsappChannel;
  if (memo && Date.now() - memo.seenAt < MEMORY_TRUST_MS) return memo.status;
  const stored = parseStored(await getSetting(STATUS_SETTING_KEY, db).catch(() => ""));
  const best = newer(memo?.status ?? null, stored);
  if (best) globalForChannel.nnnWhatsappChannel = { status: best, seenAt: Date.now() };
  return best;
}

/** Запомнить состояние для всех инстансов. Сбой записи не мешает работе. */
export async function rememberChannelStatus(status: WhatsappChannelStatus, db: CrmDatabase = getDb()): Promise<void> {
  globalForChannel.nnnWhatsappChannel = { status, seenAt: Date.now() };
  await setSetting(STATUS_SETTING_KEY, JSON.stringify(status), db).catch((cause) => {
    console.error("[whatsapp] состояние канала не сохранилось", cause);
  });
}

/**
 * Записать итог проверки профиля — но не дать сбою самой проверки затереть
 * свежее «сообщения уходят».
 *
 * Wappi не ответил (таймаут, обрыв, 5xx, 429), а полчаса назад канал был жив
 * или сообщение ушло — о телефоне это ничего нового не говорит. Общее
 * состояние остаётся прежним (со старым checkedAt: через полчаса без удачной
 * проверки оно само станет «неизвестно»), а наружу уходит «подключён, но
 * последняя проверка не прошла». Нет свежего «ок» — сбой проверки
 * записывается как есть, но стойку он держит только пять минут (см.
 * channelSendMode).
 */
async function rememberCheckedStatus(status: WhatsappChannelStatus, db: CrmDatabase): Promise<WhatsappChannelStatus> {
  if (!status.ok && isTransientCheckFailure(status.code)) {
    globalForChannel.nnnWhatsappCheckFailedAt = Date.now();
    const previous = await readChannelStatus(db).catch(() => null);
    if (previous?.ok && ageMs(previous) < PROFILE_STATUS_TRUST_MS) {
      return { ...previous, reason: `${previous.reason}. Последняя проверка Wappi не прошла: ${status.reason} — проверим ещё раз` };
    }
  }
  await rememberChannelStatus(status, db);
  return status;
}

/**
 * Спросить Wappi о профиле и запомнить ответ. Параллельные вызовы на одном
 * инстансе ждут одну проверку: плашка открыта на трёх вкладках — к Wappi
 * идёт один запрос, а не три.
 */
export async function refreshChannelStatus(db: CrmDatabase = getDb()): Promise<WhatsappChannelStatus> {
  if (!wappiConfigured()) return notConfiguredStatus();
  const running = globalForChannel.nnnWhatsappChannelCheck;
  if (running) return running;
  const check = (async () => rememberCheckedStatus(statusFromProfileCheck(await wappiStatus()), db))()
    .finally(() => { globalForChannel.nnnWhatsappChannelCheck = undefined; });
  globalForChannel.nnnWhatsappChannelCheck = check;
  return check;
}

/**
 * Запомнить готовый ответ Wappi о профиле (планировщик и проверка владельцем
 * уже спросили сами). Возвращает сам ответ проверки: владелец, нажавший
 * «Проверить», должен увидеть, что Wappi не ответил, даже если общее
 * состояние из-за одного таймаута не переписано.
 */
export async function rememberProfileCheck(check: WappiStatus, db: CrmDatabase = getDb()): Promise<WhatsappChannelStatus> {
  const status = statusFromProfileCheck(check);
  if (check.configured) await rememberCheckedStatus(status, db);
  return status;
}

/**
 * Состояние для плашки и настроек: свежее пяти минут — из памяти или базы,
 * иначе живая проверка профиля (до 5 секунд). Если проверка только что не
 * прошла по вине Wappi, минуту отдаём то, что есть, а не ждём его снова.
 */
export async function getChannelStatus(options: { maxAgeMs?: number; db?: CrmDatabase } = {}): Promise<WhatsappChannelStatus> {
  if (!wappiConfigured()) return notConfiguredStatus();
  const db = options.db ?? getDb();
  const cached = await readChannelStatus(db).catch(() => null);
  if (cached && ageMs(cached) < (options.maxAgeMs ?? CHANNEL_STATUS_CACHE_MS)) return cached;
  const failedAt = globalForChannel.nnnWhatsappCheckFailedAt ?? 0;
  if (cached && Date.now() - failedAt < FAILED_CHECK_PAUSE_MS) return cached;
  return refreshChannelStatus(db);
}

export type ChannelSendMode =
  | { mode: "off" }
  | { mode: "up"; status: WhatsappChannelStatus | null }
  | { mode: "down"; status: WhatsappChannelStatus };

/**
 * Решение для приёмки и закрытия работы — без обращения к Wappi.
 *
 * off  — канал не подключали: ручная отправка, как всегда;
 * down — канал только что отказал (или Wappi сам сказал «не авторизован»):
 *        сообщение сразу отдаётся человеку (ручная отправка на экране и
 *        строка в «Не доставлено»), само оно больше не уйдёт;
 * up   — канал жив или о нём ничего свежего не известно: отправляем после
 *        ответа, провал поймает очередь недоставленного.
 *
 * Сколько держим «down»: осознанный отказ профиля (телефон вышел, кончилась
 * оплата) — полчаса, до следующей проверки планировщиком; отказ при отправке
 * и сбой самой проверки (Wappi не ответил) — пять минут. Раньше полчаса
 * держал любой неуспех проверки профиля, включая разовый таймаут.
 */
export async function channelSendMode(db: CrmDatabase = getDb()): Promise<ChannelSendMode> {
  if (!wappiConfigured()) return { mode: "off" };
  const status = await readChannelStatus(db).catch(() => null);
  if (!status || status.ok) return { mode: "up", status };
  const holdMs = status.source === "profile" && DELIBERATE_PROFILE_REFUSALS.has(status.code)
    ? PROFILE_STATUS_TRUST_MS
    : SEND_FAILURE_HOLD_MS;
  return ageMs(status) < holdMs ? { mode: "down", status } : { mode: "up", status };
}

/**
 * Итог отправки клиенту — сигнал о канале.
 *
 * Отказ канала (телефон вышел из WhatsApp, кончилась оплата, Wappi молчит)
 * сразу гасит «подключён»: следующая приёмка не ждёт Wappi, а плашка
 * краснеет, не дожидаясь планировщика. Успех после отказа возвращает
 * «подключён» — телефон пересканировали, и это видно по первому же сообщению.
 */
export async function noteSendResult(result: WappiSendResult, db: CrmDatabase = getDb()): Promise<void> {
  const previous = await readChannelStatus(db).catch(() => null);
  if (result.ok) {
    if (previous && !previous.ok) {
      await rememberChannelStatus({
        ok: true, code: "ok", reason: OK_TEXT, paidUntil: previous.paidUntil,
        checkedAt: new Date().toISOString(), source: "send",
      }, db);
    }
    return;
  }
  const reason = result.reason ?? wappiReasonFromText(result.error);
  if (!isChannelFailure(reason)) return;
  await rememberChannelStatus({
    ok: false, code: reason, reason: wappiFailureText(reason), paidUntil: previous?.paidUntil ?? null,
    checkedAt: new Date().toISOString(), source: "send",
  }, db);
}

/**
 * «Подключён» для сводки, сегментов и стойки — одним правилом и без сети.
 *
 * Раньше у кабинета было два разных «подключён»: настройки смотрели на живой
 * канал, а сводка и рассылка по сегментам — на наличие ключей. Здесь: ключей
 * нет — не подключён; свежий отказ (моложе получаса) — не подключён; свежего
 * ничего нет — считаем подключённым, чтобы не пугать и не блокировать
 * рассылку по устаревшей записи (планировщик перепроверит за 15 минут).
 */
export async function channelLooksConnected(db: CrmDatabase = getDb()): Promise<boolean> {
  if (!wappiConfigured()) return false;
  const status = await readChannelStatus(db).catch(() => null);
  if (!status || status.ok) return true;
  return ageMs(status) >= PROFILE_STATUS_TRUST_MS;
}

/** Сколько дней до конца оплаты Wappi; null — дата неизвестна. */
export function paidDaysLeft(paidUntil: string | null, now = Date.now()): number | null {
  if (!paidUntil) return null;
  const at = new Date(paidUntil).getTime();
  return Number.isFinite(at) ? Math.ceil((at - now) / 86_400_000) : null;
}

/** Только для тестов: забыть память инстанса, как у нового воркера. */
export function forgetChannelMemory(): void {
  globalForChannel.nnnWhatsappChannel = undefined;
  globalForChannel.nnnWhatsappChannelCheck = undefined;
  globalForChannel.nnnWhatsappCheckFailedAt = undefined;
}
