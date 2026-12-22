import { createHash } from "node:crypto";
import type { lookupVehicle } from "@/lib/vehicle-lookup";
import { scrubBrand } from "./brand-scrub.ts";
import { publicOilAttempts, publicOilSpecifications, scrubBrandDeep } from "./oil-provider-chain.ts";

/**
 * Ключ и правило хранения для кэша подбора по VIN.
 *
 * Чистая часть: без сети и базы, чтобы проверяться тестами отдельно от
 * самого подбора. Сам подбор оборачивается в `vehicle-lookup-cache.server`.
 */

export type LookupHints = NonNullable<Parameters<typeof lookupVehicle>[1]>;
export type LookupResult = Awaited<ReturnType<typeof lookupVehicle>>;

/** Неделя: машина успевает пройти приёмку, механика и повторный подбор, а справочники за неделю не меняются. */
export const LOOKUP_CACHE_TTL_SECONDS = 7 * 24 * 3600;

/**
 * Один VIN с одними и теми же данными документа — один ключ. Регистр и
 * порядок подсказок не важны, пустые подсказки не отличают ключ: приёмка
 * присылает `make: ""`, карточка механика — ничего, а машина та же.
 */
export function lookupCacheKey(vin: string, hints: LookupHints = {}): string {
  const normalized = Object.entries(hints)
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== "")
    .map(([name, value]) => [name, String(value).trim().toUpperCase()] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  const digest = createHash("sha1").update(JSON.stringify([LOOKUP_LOGIC_VERSION, normalized])).digest("hex").slice(0, 16);
  return `lookup:${vin.trim().toUpperCase()}:${digest}`;
}

/**
 * Версия логики подбора в ключе кэша. Меняется, когда подбор начинает отвечать
 * по-другому для уже подобранных машин: иначе старый ответ жил бы до недели.
 * 2 — мотор по японскому номеру кузова и масло 4A31 (Pajero Junior, 30.09.2026).
 * 3 — из таблицы кузовов убраны кей-кары с атмо и турбо под одним кодом
 *     (eK H81W/H82W, Toppo H82A), масло 4A30 у H41A/H46A/H51A/H56A — «подтвердить»,
 *     объём 4A31 по кузову (30.09.2026, ревью).
 */
export const LOOKUP_LOGIC_VERSION = 3;

/**
 * Короткая память для ответа без расходников: час.
 *
 * Столько живёт результат, в котором машина опознана, а ни одного фильтра и ни
 * одной спецификации масла нет. Такой ответ почти всегда означает не «этой
 * машине нечего менять», а «каталоги не успели»: веер источников идёт после
 * опознания машины и первым попадает под общий срок функции. Запомнить его на
 * неделю — значит на неделю оставить менеджера без фильтров по этому VIN, и
 * никакая повторная загрузка техпаспорта этого не исправит. Часа хватает,
 * чтобы та же машина в ту же смену открывалась быстро.
 */
export const LOOKUP_EMPTY_CACHE_TTL_SECONDS = 3600;

/** Нашлось ли в ответе то, ради чего подбор и делается: расходники. */
export function lookupHasParts(result: Pick<LookupResult, "oilSpecifications" | "serviceFilters">): boolean {
  const filters = Object.values(result.serviceFilters ?? {}).some((items) => Array.isArray(items) && items.length > 0);
  return filters || (result.oilSpecifications?.length ?? 0) > 0;
}

/**
 * Есть ли в ответе что запоминать. Совсем пустой ответ каталогов не
 * запоминается вовсе: «не нашли» чаще значит «источник не ответил», и
 * следующая попытка должна идти в каталоги, а не в память.
 */
export function lookupWorthCaching(result: Pick<LookupResult, "applications" | "oilSpecifications" | "serviceFilters">): boolean {
  return (result.applications?.length ?? 0) > 0 || lookupHasParts(result);
}

/** Насколько долго держать этот ответ: полный — неделю, без расходников — час. */
export function lookupCacheTtlSeconds(result: Pick<LookupResult, "oilSpecifications" | "serviceFilters">): number {
  return lookupHasParts(result) ? LOOKUP_CACHE_TTL_SECONDS : LOOKUP_EMPTY_CACHE_TTL_SECONDS;
}

/**
 * Подбор по VIN в том виде, в каком он уходит на экран (стойка, механик,
 * /vin-lookup, мобилка) и в заказ: без имени каталога масел, его адресов и
 * названий его масел. Чистится на выходе из кэша — ответы, запомненные до
 * переименования, живут неделю. Внутренние коды (provider "ravenol") не трогаются.
 */
export function publicLookupResult(result: LookupResult): LookupResult {
  if (!result || typeof result !== "object") return result;
  return {
    ...result,
    oilSpecifications: publicOilSpecifications(result.oilSpecifications),
    engineAspiration: result.engineAspiration
      ? { ...result.engineAspiration, reason: scrubBrand(result.engineAspiration.reason) }
      : result.engineAspiration,
    serviceFilterNotes: scrubBrandDeep(result.serviceFilterNotes),
    aiOpinion: result.aiOpinion ? scrubBrandDeep(result.aiOpinion) : result.aiOpinion,
    identitySignals: result.identitySignals?.catalogEngineSource
      ? { ...result.identitySignals, catalogEngineSource: scrubBrand(result.identitySignals.catalogEngineSource) }
      : result.identitySignals,
    sources: result.sources
      ? {
        ...result.sources,
        oil: { ...result.sources.oil, attempts: publicOilAttempts(result.sources.oil?.attempts) },
        filters: scrubBrandDeep(result.sources.filters),
      }
      : result.sources,
  };
}
