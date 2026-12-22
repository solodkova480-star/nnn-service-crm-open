"use client";

import { useEffect, useSyncExternalStore } from "react";
import { fetchWithTimeout } from "@/lib/http-timeout";
import {
  VEHICLE_IMAGE_MAX_PARALLEL,
  chooseVehicleImage,
  displayableCarImage,
  imageCandidatesFromHits,
  pruneVehicleImageCache,
  readVehicleImageCache,
  vehicleImageKey,
  vehicleImageQuery,
  vehicleImagesCacheable,
  writeVehicleImageCache,
  type ListableVehicleImageStorage,
  type VehicleImageCandidate,
} from "@/lib/intake-vehicle-image";
import { PODBOR_API } from "@/lib/ravenol-podbor";
import { podborQueryString } from "@/lib/ravenol-podbor-ui";

/**
 * Картинка машины для стойки: из карточки RAVENOL, а без неё — фоновый поиск
 * подборщика по «марка модель».
 *
 * Хранилище общее на страницу (модуль), а не на компонент: тёмная карточка и
 * чип той же машины берут одну запись, и на пару марка+модель уходит не
 * больше одного запроса — даже если чипов пять, а карточка перерисовалась
 * сто раз. Ответ ложится под СВОЙ ключ, а компонент читает только ключ своей
 * машины — ответ, пришедший для прежней машины, на экран не попадает.
 */

type Entry = VehicleImageCandidate[] | "loading" | "failed";
type Job = { key: string; run: () => Promise<void> };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
/**
 * Сколько компонентов сейчас показывают машину с этим ключом. Поиск для
 * машины, которой уже нет на экране (открыли другого клиента), не
 * запускается: каждый такой поиск — до трёх страниц RAVENOL в общей с
 * подборщиком очереди сервера.
 */
const watchers = new Map<string, number>();
const waiting: Job[] = [];
let running = 0;
/** Неудачи по ключу подряд: повторяем не бесконечно. */
const failures = new Map<string, number>();
let pruned = false;

/** Поиск картинок — фон: дольше этого ждать незачем, останется силуэт. */
const IMAGE_SEARCH_TIMEOUT_MS = 25_000;
/**
 * Через сколько повторить неудачный поиск. Стойка открыта весь день, и одна
 * минута без RAVENOL в 9 утра не должна оставлять силуэт до вечера.
 */
const IMAGE_RETRY_AFTER_MS = 3 * 60 * 1000;
const IMAGE_RETRY_LIMIT = 3;

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function imageStore(): ListableVehicleImageStorage | null {
  // В приватном режиме Safari сам доступ к хранилищу бросает исключение.
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function watch(key: string) {
  watchers.set(key, (watchers.get(key) ?? 0) + 1);
  return () => {
    const left = (watchers.get(key) ?? 1) - 1;
    if (left > 0) watchers.set(key, left);
    else watchers.delete(key);
  };
}

/** Не больше VEHICLE_IMAGE_MAX_PARALLEL поисков сразу: у клиента бывает десяток машин. */
function pump() {
  while (running < VEHICLE_IMAGE_MAX_PARALLEL && waiting.length) {
    const job = waiting.shift();
    if (!job) break;
    if (!watchers.get(job.key)) {
      // Машины уже нет на экране — поиск не нужен. Запись снимаем: вернётся
      // на экран — спросим заново.
      if (entries.get(job.key) === "loading") entries.delete(job.key);
      continue;
    }
    running += 1;
    void job.run().finally(() => {
      running -= 1;
      pump();
    });
  }
}

function requestVehicleImages(key: string, make: string, model: string, urgent: boolean) {
  // Запись есть — картинки уже найдены, ищутся или недавно не нашлись
  // («failed» снимет таймер повтора).
  if (entries.has(key)) return;
  if (!pruned) {
    // Раз за загрузку страницы: протухшие записи прошлых дней — вон.
    pruned = true;
    pruneVehicleImageCache(imageStore());
  }
  const stored = readVehicleImageCache(imageStore(), key);
  if (stored?.length) {
    entries.set(key, stored);
    emit();
    return;
  }
  entries.set(key, "loading");
  const job: Job = {
    key,
    run: async () => {
      let next: Entry = "failed";
      try {
        const query = podborQueryString("search", { q: vehicleImageQuery(make, model) });
        const response = await fetchWithTimeout(`${PODBOR_API}?${query}`, { headers: { Accept: "application/json" } }, IMAGE_SEARCH_TIMEOUT_MS);
        const payload = await response.json().catch(() => null) as { hits?: unknown; notice?: unknown } | null;
        if (response.ok && payload && Array.isArray(payload.hits)) {
          const candidates = imageCandidatesFromHits(payload.hits, make);
          // Пустой список — чаще сбой RAVENOL (капча, лимит), чем правда о
          // каталоге: считаем его неудачей, которую стоит повторить позже.
          if (candidates.length) next = candidates;
          if (vehicleImagesCacheable(candidates, payload.notice)) writeVehicleImageCache(imageStore(), key, candidates);
        }
      } catch {
        // Сеть или таймаут — картинки пока не будет, останется силуэт. Стойке это не мешает.
      }
      entries.set(key, next);
      if (next === "failed") scheduleRetry(key, make, model);
      else failures.delete(key);
      emit();
    },
  };
  // Картинка текущей машины (тёмная карточка) — вперёд очереди: миниатюры
  // чипов подождут, а главный экран — нет.
  if (urgent) waiting.unshift(job);
  else waiting.push(job);
  pump();
}

/**
 * Неудача не навсегда: через несколько минут запись снимается, и если машина
 * всё ещё на экране — поиск повторяется. Не больше IMAGE_RETRY_LIMIT раз
 * подряд, чтобы модель без картинки у RAVENOL не гоняла поиск весь день.
 */
function scheduleRetry(key: string, make: string, model: string) {
  const count = (failures.get(key) ?? 0) + 1;
  failures.set(key, count);
  if (typeof window === "undefined") return;
  window.setTimeout(() => {
    if (entries.get(key) !== "failed") return;
    entries.delete(key);
    if (count <= IMAGE_RETRY_LIMIT && watchers.get(key)) requestVehicleImages(key, make, model, false);
  }, IMAGE_RETRY_AFTER_MS);
}

/**
 * src картинки машины или null (тогда рисуется силуэт).
 *
 * preferred — картинка из карточки RAVENOL: если она есть, поиск не идёт.
 * delayMs — пауза перед поиском, пока марку и модель печатают руками: без неё
 * «C», «Ca», «Cam»… ушли бы в RAVENOL отдельными запросами.
 * urgent — картинка главного экрана: её поиск встаёт в начало очереди.
 */
export function useVehicleImage(
  make: string | null | undefined,
  model: string | null | undefined,
  year?: string | number | null,
  preferred?: string | null,
  delayMs = 0,
  urgent = false,
): string | null {
  const own = displayableCarImage(preferred);
  const makeText = String(make ?? "").trim();
  const modelText = String(model ?? "").trim();
  const key = own ? null : vehicleImageKey(makeText, modelText);
  const entry = useSyncExternalStore(subscribe, () => (key ? entries.get(key) : undefined), () => undefined);

  useEffect(() => {
    if (!key) return;
    // Подписка — сразу, до паузы: иначе очередь сочла бы машину ушедшей с экрана.
    const unwatch = watch(key);
    if (delayMs <= 0) {
      requestVehicleImages(key, makeText, modelText, urgent);
      return unwatch;
    }
    const timer = window.setTimeout(() => requestVehicleImages(key, makeText, modelText, urgent), delayMs);
    return () => {
      window.clearTimeout(timer);
      unwatch();
    };
  }, [key, makeText, modelText, delayMs, urgent]);

  if (own) return own;
  return Array.isArray(entry) ? chooseVehicleImage(entry, modelText, year) : null;
}
