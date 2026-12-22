"use client";

import { useEffect, useState } from "react";

import { APP_VERSION_PATH } from "@/lib/app-version";

/**
 * Страж сетевых запросов: ни одно действие не пропадает молча.
 *
 * В приложении больше сорока мест, где кнопка дёргает сервер. Написать в
 * каждом обработку обрыва — работа на неделю, и каждая новая кнопка снова
 * заводила бы ту же мину: `await fetch(...)` без try/catch роняет обработчик,
 * исключение уходит в пустоту, и человек видит, что «нажал — ничего не
 * произошло». Так весь день и выглядела CRM для владельца.
 *
 * Поэтому защита стоит не в кнопках, а под ними — на самом fetch:
 *
 *  1. Предел ожидания. Запрос к нашему серверу, который молчит дольше минуты,
 *     обрывается с понятной ошибкой. Раньше он висел, сколько держала сеть, —
 *     на телефоне в цеху это выглядело как намертво зависший экран.
 *  2. Видимое сообщение. Любой сбойный запрос к /api поднимает полосу внизу
 *     экрана: что случилось и что делать. Даже если обработчик кнопки ошибку
 *     проглотил, человек знает, что действие не прошло, и не думает, что
 *     заказ оформлен.
 *
 * Трогаются только наши /api-запросы: навигация Next.js и загрузка страниц
 * идут своим чередом.
 */

/** Минута — потолок для любого нашего запроса: столько не отвечает только оборвавшаяся связь. */
const HARD_TIMEOUT_MS = 60_000;

type Trouble = { text: string; at: number };

/**
 * Фоновая сверка номера сборки (плашка «Вышла новая версия») — не действие
 * человека: оборвалась связь — промолчать, а не поднимать «Действие не выполнено».
 */
function isBackgroundCheck(input: RequestInfo | URL): boolean {
  try {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(url, window.location.origin).pathname === APP_VERSION_PATH;
  } catch {
    return false;
  }
}

function isOurApi(input: RequestInfo | URL): boolean {
  try {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("/api/")) return true;
    return new URL(url, window.location.origin).origin === window.location.origin
      && new URL(url, window.location.origin).pathname.startsWith("/api/");
  } catch {
    return false;
  }
}

/**
 * Что показать при отказе сервера: его собственное объяснение, если оно есть.
 * Номер кода человеку не говорит ничего — он остаётся в консоли для разбора.
 */
async function serverExplanation(response: Response): Promise<string> {
  // Шлюз Vercel обрывает функцию, не уложившуюся в лимит, и отвечает 504 без
  // JSON. Чаще всего это подбор по VIN у машины, которой нет в быстрых
  // каталогах: веер источников идёт до конца бюджета. Повтор обычно быстрее —
  // ответы источников уже в кэше — и об этом стоит сказать прямо, а не
  // общим «сервер не смог».
  const timedOut = response.status === 504 || response.status === 503;
  const fallback = timedOut
    ? "Сервер не успел ответить за отведённое время — внешние каталоги отвечали медленно. Повторите: второй раз обычно быстрее."
    : "Сервер не смог выполнить действие. Повторите через несколько секунд.";
  try {
    const body = await response.clone().json() as { error?: unknown } | null;
    const explained = typeof body?.error === "string" ? body.error.trim() : "";
    console.error(`[network-guard] ${response.status} ${response.url}: ${explained || "ответ без описания"}`);
    return explained || fallback;
  } catch {
    console.error(`[network-guard] ${response.status} ${response.url}: тело ответа не прочиталось`);
    return fallback;
  }
}

function isAbort(reason: unknown): boolean {
  return Boolean(reason && typeof reason === "object" && (reason as { name?: string }).name === "AbortError");
}

const reported = new WeakSet<object>();

function markReported(reason: unknown) {
  if (reason && typeof reason === "object") reported.add(reason as object);
}

function alreadyReported(reason: unknown): boolean {
  return Boolean(reason && typeof reason === "object" && reported.has(reason as object));
}

/**
 * Что показать по упавшему промису. Своё сообщение ошибки берём только если оно
 * написано для человека по-русски: внутренние английские фразы вроде
 * «Failed to fetch» человеку у стойки не говорят ничего.
 */
function humanReason(reason: unknown): string {
  const message = reason instanceof Error ? reason.message.trim() : "";
  console.error("[network-guard] необработанный сбой:", reason);
  return /[А-Яа-яЁё]/.test(message) ? message : "Действие не выполнено. Повторите ещё раз.";
}

export function NetworkGuard() {
  const [trouble, setTrouble] = useState<Trouble | null>(null);

  useEffect(() => {
    const original = window.fetch;
    // Повторная установка ничего не сломает, но и смысла не имеет: страж
    // ставится один раз на всё приложение.
    if ((original as { __nnnGuarded?: boolean }).__nnnGuarded) return;

    const guarded = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
      if (!isOurApi(input) || isBackgroundCheck(input)) return original(input, init);

      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), HARD_TIMEOUT_MS);
      const external = init.signal;
      const forward = () => controller.abort();
      external?.addEventListener("abort", forward);
      try {
        const response = await original(input, { ...init, signal: controller.signal });
        // Сбой сервера показываем сразу: обработчик кнопки мог и не показать.
        if (response.status >= 500) {
          // Маршруты отвечают на такой сбой готовой русской фразой — что
          // именно отвалилось и что делать. Раньше страж тело не читал и
          // накрывал её номером кода: человек видел «ошибка 503» и ни одной
          // причины, а иногда два номера сразу — свой и от обработчика.
          setTrouble({ text: await serverExplanation(response), at: Date.now() });
        }
        return response;
      } catch (cause) {
        // Отмену, которую запросил сам вызывающий код, не считаем сбоем.
        if (external?.aborted) throw cause;
        setTrouble(controller.signal.aborted
          ? { text: "Сервер не ответил. Действие не выполнено — проверьте связь и повторите.", at: Date.now() }
          : { text: "Нет связи с сервером. Действие не выполнено — проверьте интернет и повторите.", at: Date.now() });
        // Метка «об этом уже сказано»: обработчик кнопки чаще всего пробрасывает
        // эту же ошибку дальше, и без метки обработчик необработанных промисов
        // затирал бы точную фразу общей.
        markReported(cause);
        throw cause;
      } finally {
        window.clearTimeout(timer);
        external?.removeEventListener("abort", forward);
      }
    };
    (guarded as { __nnnGuarded?: boolean }).__nnnGuarded = true;
    window.fetch = guarded as typeof window.fetch;

    // Обработчик кнопки уронил промис — покажем и это: пустой экран после
    // нажатия хуже любой ошибки.
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      if (isAbort(reason)) return;
      // Раньше сюда проходили только TypeError и SyntaxError, и всё остальное
      // пропадало молча: и обрыв по времени из http-timeout, и честные
      // «Не удалось загрузить склад» из обработчиков — человек жал кнопку и не
      // видел ровно ничего. Теперь показывается любой упавший промис.
      if (alreadyReported(reason)) return;
      setTrouble({ text: humanReason(reason), at: Date.now() });
    };
    window.addEventListener("unhandledrejection", onRejection);

    return () => {
      window.fetch = original;
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  // Полоса больше не гаснет сама. Двенадцать секунд — это ровно тот срок, за
  // который человек успевает отвернуться к машине: он возвращался к экрану, не
  // видел ничего и считал, что действие прошло. Закрывает её теперь только он
  // сам, кнопкой.

  if (!trouble) return null;
  return (
    <div className="network-guard" role="alert">
      <span>{trouble.text}</span>
      <button type="button" onClick={() => setTrouble(null)} aria-label="Закрыть сообщение">×</button>
    </div>
  );
}
