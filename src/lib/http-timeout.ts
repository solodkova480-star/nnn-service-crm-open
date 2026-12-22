"use client";

/**
 * Запрос к серверу, который не может висеть вечно.
 *
 * Обычный fetch ждёт ответа столько, сколько его держит сеть. На телефоне в
 * цеху это выглядело так: механик жал «Войти», кнопка уходила в «Проверяем…» —
 * и оставалась там навсегда. Человек не знал, идёт ли что-то, и перезагружал
 * страницу наугад. Ограничение по времени превращает зависание в понятную
 * ошибку, после которой можно просто нажать ещё раз.
 *
 * Тридцать пять секунд — верхняя ступень лестницы таймаутов: база обрывает
 * запрос на пятнадцатой секунде, обращение к ней укладывается в двадцать,
 * функция живёт тридцать. Значит сервер успевает ответить понятной ошибкой
 * раньше, чем браузер перестанет ждать, и человек видит причину, а не обрыв.
 * Раньше эти два срока были равны, и до экрана доезжало только «проверьте
 * связь» — даже когда связь была ни при чём.
 */

export const REQUEST_TIMEOUT_MS = 35_000;

export class RequestTimeoutError extends Error {
  constructor(message = "Сервер не ответил вовремя. Проверьте связь и попробуйте ещё раз.") {
    super(message);
    this.name = "RequestTimeoutError";
  }
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  // Свой AbortController, а не AbortSignal.timeout: нужно отличить наш обрыв по
  // времени от отмены, которую запросил вызывающий код.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const external = init.signal;
  const forward = () => controller.abort();
  external?.addEventListener("abort", forward);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (cause) {
    if (controller.signal.aborted && !external?.aborted) throw new RequestTimeoutError();
    throw cause;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", forward);
  }
}

/** Текст для человека: обрыв связи объясняется словами, а не кодом ошибки. */
export function describeRequestError(error: unknown, fallback: string): string {
  if (error instanceof RequestTimeoutError) return error.message;
  if (error instanceof TypeError) return "Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.";
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Чтение для экрана с одним тихим повтором.
 *
 * Вкладка при первом открытии делает один запрос, и кратковременный сбой —
 * холодный старт функции, обрыв вайфая в цеху, 503 от базы — превращался в
 * пустой экран «не загрузилось, нажмите ещё раз». Повтор через полторы
 * секунды снимает почти все такие случаи молча. Повторяется только сбой
 * связи и ответы 5xx: 401 (вход истёк) и 4xx (ошибка запроса) повторять
 * бессмысленно — они возвращаются сразу, как есть.
 */
export async function fetchForScreen(input: RequestInfo | URL, init: RequestInit = {}, retryDelayMs = 1_500): Promise<Response> {
  try {
    const response = await fetchWithTimeout(input, init);
    if (response.status < 500) return response;
  } catch (error) {
    if (init.signal?.aborted) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  return fetchWithTimeout(input, init);
}
