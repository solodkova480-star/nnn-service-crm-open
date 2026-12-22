import "server-only";

/**
 * Вызов OpenRouter, который отличает «ИИ ответил» от «ИИ не пустили».
 *
 * Зачем (аудит 30.09, F06 · R8 · HTTP-16). askOpenRouter из ai-vehicle.server.ts
 * на любой неуспех отвечает null, и для подбора фильтров null значил «номеров
 * нет»: пустой список ложился в память на 60 дней. Когда на OpenRouter
 * кончаются деньги (402), ключ отзывают (401) или ключ упирается в лимит (429),
 * ИИ выключается сразу для всех машин — и молча: менеджер решает, что машина
 * редкая, а после пополнения баланса машины, опрошенные во время сбоя, ещё два
 * месяца остаются без ИИ-фильтров.
 *
 * Здесь сбой — отдельный ответ с причиной: вызывающий его не запоминает и
 * показывает «ИИ недоступен», а не «не найдено». Сбой доступа (401/402/429)
 * вдобавок поднимает тревогу владельцу — запись в «Ошибки системы» с тем, что
 * сделать, не чаще раза в час.
 *
 * В журнал не уходит ни промпт, ни ответ: в них VIN и ФИО владельца машины.
 */

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_TIMEOUT_MS = 15_000;
/** Та же модель по умолчанию, что у askOpenRouter: с веб-поиском, иначе ответ идёт по памяти. */
const DEFAULT_MODEL = process.env.OPENROUTER_VEHICLE_MODEL || "perplexity/sonar-pro";

/** Подбор зовёт ИИ десятки раз в день; про один и тот же пустой баланс владельцу хватит раза в час. */
export const OPENROUTER_ALARM_INTERVAL_MS = 60 * 60_000;
/** Одна строка «Ошибок системы» на все три причины: чинить одно и то же — кабинет OpenRouter. */
export const OPENROUTER_ALARM_SCOPE = "openrouter.billing";

export type OpenRouterFailure =
  | "not_configured"
  | "billing"
  | "auth"
  | "rate_limit"
  | "http"
  | "timeout"
  | "network"
  | "empty";

export type OpenRouterReply =
  | { ok: true; content: string }
  | { ok: false; failure: OpenRouterFailure; status: number | null };

export function classifyOpenRouterStatus(status: number): OpenRouterFailure {
  if (status === 402) return "billing";
  if (status === 401) return "auth";
  if (status === 429) return "rate_limit";
  // 403 у OpenRouter — отказ модерации по конкретному запросу, а не выключенный
  // ключ: он касается одной машины, тревога по нему была бы ложной.
  return "http";
}

/** ИИ выключен целиком, а не промахнулся по одной машине: чинит владелец, а не менеджер. */
export function isOpenRouterAccessFailure(failure: OpenRouterFailure): boolean {
  return failure === "billing" || failure === "auth" || failure === "rate_limit";
}

/** Текст для экрана менеджера: почему ИИ промолчал, вместо «не найдено». */
export function aiUnavailableMessage(failure: OpenRouterFailure): string {
  switch (failure) {
    case "billing":
      return "ИИ недоступен: закончился баланс OpenRouter. Подбор идёт только по каталогам — сообщите владельцу";
    case "auth":
      return "ИИ недоступен: ключ OpenRouter не принят. Подбор идёт только по каталогам — сообщите владельцу";
    case "rate_limit":
      return "ИИ недоступен: OpenRouter ограничил запросы (баланс или лимит ключа). Подбор идёт только по каталогам — сообщите владельцу";
    case "timeout":
      return "ИИ не успел ответить — повторите подбор позже";
    case "not_configured":
      return "ИИ-подбор не настроен";
    default:
      return "ИИ не ответил — повторите подбор позже";
  }
}

/** Текст для владельца: что сломалось и где чинить. Владелец не программист — без кодов ошибок в главном. */
function ownerAlarmMessage(failure: OpenRouterFailure, status: number): string {
  const effect = "Пока это не исправлено, подбор фильтров и масла идёт только по каталогам, техпаспорт распознаётся без ИИ.";
  if (failure === "billing") {
    return `ИИ-подбор выключен: на OpenRouter закончился баланс (ответ ${status}). Пополните баланс на openrouter.ai в разделе Credits и включите автопополнение. ${effect}`;
  }
  if (failure === "auth") {
    return `ИИ-подбор выключен: OpenRouter не принял ключ (ответ ${status}) — ключ отозван или неверен. Выпустите новый ключ на openrouter.ai/keys и замените OPENROUTER_API_KEY в настройках Vercel. ${effect}`;
  }
  return `ИИ-подбор выключен: OpenRouter ограничил запросы (ответ ${status}). Так бывает, когда кончается баланс или ключ упёрся в свой лимит расходов. Проверьте баланс и лимит ключа на openrouter.ai. ${effect}`;
}

const globalForOpenRouter = globalThis as unknown as { openRouterAlarmAt?: number };

type AfterFn = (task: () => Promise<unknown>) => void;

/**
 * after() из next/server — загружен заранее, при подключении модуля.
 *
 * Статический импорт здесь нельзя: модуль ИИ тянут подбор, каталоги и
 * приходные накладные, и тесты этих модулей (node --test) next/server не
 * подключают. А ленивый импорт прямо в момент сбоя звал after() уже в .then —
 * через несколько тиков: если ответ к этому времени ушёл, Vercel замораживал
 * функцию, и тревога «кончился баланс OpenRouter» терялась молча. Теперь
 * модуль грузится один раз при старте инстанса, и к первому сбою after() уже
 * в руках — вызывается синхронно, пока запрос ещё жив.
 */
let preloadedAfter: AfterFn | null = null;
const afterReady: Promise<AfterFn | null> = import("next/server")
  .then((module) => {
    preloadedAfter = module.after as AfterFn;
    return preloadedAfter;
  })
  .catch(() => null);

/**
 * Без after() на Vercel недописанная запись замерзает вместе с функцией. Вне
 * запроса Next (тест, скрипт) after() бросает — тогда обещание допишется само.
 */
function keepAliveAfterResponse(pending: Promise<unknown>) {
  const hold = (after: AfterFn | null) => {
    if (!after) return;
    try {
      after(() => pending.then(() => undefined, () => undefined));
    } catch {
      // Вне запроса Next — ничего не держим.
    }
  };
  if (preloadedAfter) {
    hold(preloadedAfter);
    return;
  }
  // Самый первый запрос инстанса, модуль ещё грузится: ждём его — это один
  // микротик после загрузки, контекст запроса Next при этом сохраняется.
  void afterReady.then(hold);
}

/**
 * Неуспешный статус OpenRouter — в журнал; сбой доступа — ещё и владельцу.
 *
 * Никогда не бросает и не задерживает подбор: запись идёт в фоне. Возвращает
 * обещание «запись сделана» — оно нужно тестам, вызывающему ждать его незачем.
 * Годится и для askOpenRouter: там достаточно позвать эту функцию на !response.ok.
 */
export function reportOpenRouterStatus(status: number, tag: string): Promise<boolean> {
  const failure = classifyOpenRouterStatus(status);
  const access = isOpenRouterAccessFailure(failure);
  console.error(`[${tag}] источник ответил ${status}${access ? " — ИИ недоступен (баланс или ключ OpenRouter)" : ""}`);
  if (!access) return Promise.resolve(false);
  const now = Date.now();
  // Память инстанса — первый барьер и защита от гонки: фильтры и масло
  // спрашивают ИИ параллельно и получают 402 одновременно. Второй барьер —
  // recordSystemErrorThrottled: воркеров несколько, у каждого своя память.
  if (now - (globalForOpenRouter.openRouterAlarmAt ?? 0) < OPENROUTER_ALARM_INTERVAL_MS) return Promise.resolve(false);
  globalForOpenRouter.openRouterAlarmAt = now;
  // Монитор ошибок тянет за собой базу — грузим его только когда он нужен:
  // модули ИИ подключаются и там, где базы нет.
  const pending = import("./error-monitor.server.ts")
    .then(({ recordSystemErrorThrottled }) => recordSystemErrorThrottled({
      scope: OPENROUTER_ALARM_SCOPE,
      message: ownerAlarmMessage(failure, status),
      details: { status, failure, source: tag },
    }, OPENROUTER_ALARM_INTERVAL_MS))
    .catch((error: unknown) => {
      console.error("[openrouter] тревога владельцу не записана", error instanceof Error ? error.message : error);
      return false;
    });
  keepAliveAfterResponse(pending);
  return pending;
}

/**
 * Один вопрос модели. Успех — непустой текст ответа; всё остальное — сбой с
 * причиной. Сбой не ответ: запоминать его как «не найдено» нельзя.
 */
export async function requestOpenRouter(
  prompt: string,
  options: { model?: string; timeoutMs?: number; logTag?: string; maxTokens?: number } = {},
): Promise<OpenRouterReply> {
  const key = process.env.OPENROUTER_API_KEY?.trim();
  if (!key) return { ok: false, failure: "not_configured", status: null };
  const tag = options.logTag ?? "ии";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://nnn-service-crm.vercel.app",
        "X-Title": "NNN Service CRM",
      },
      body: JSON.stringify({
        model: options.model ?? DEFAULT_MODEL,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      }),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!response.ok) {
      void reportOpenRouterStatus(response.status, tag);
      return { ok: false, failure: classifyOpenRouterStatus(response.status), status: response.status };
    }
    const payload = await response.json().catch(() => null) as { choices?: Array<{ message?: { content?: string | null } }> } | null;
    const content = payload?.choices?.[0]?.message?.content ?? "";
    if (!content.trim()) {
      // Тело оборвалось по таймауту — это таймаут, а не пустой ответ модели.
      const failure: OpenRouterFailure = controller.signal.aborted ? "timeout" : "empty";
      console.error(`[${tag}] источник не прислал текста ответа (${failure})`);
      return { ok: false, failure, status: response.status };
    }
    return { ok: true, content };
  } catch (error) {
    const timedOut = controller.signal.aborted;
    console.error(`[${tag}] запрос не удался`, timedOut ? "таймаут" : error instanceof Error ? error.message : error);
    return { ok: false, failure: timedOut ? "timeout" : "network", status: null };
  } finally {
    clearTimeout(timer);
  }
}
