import type { OilLookupQuery, OilSpecification } from "./oil-provider-chain.ts";

/**
 * Когда и на сколько спрашивать ИИ о масле и сколько помнить его ответ.
 *
 * Чистая часть без сети и базы — её проверяют тесты. Сам запрос — в
 * ai-oil.server.ts, кэш и цепочка — в oil-providers.server.ts.
 *
 * Почему это понадобилось. 18.09 подбор Pajero Junior спросил ИИ о масле
 * дважды подряд по 20 секунд (второй раз — на повторном заходе за маслом, вне
 * всякого бюджета) и упал в 504. А ответ «не найдено» нигде не запоминался:
 * «второй раз быстрее» для этой машины было неправдой — каждый повтор снова
 * платил за те же двадцать секунд.
 */

/** Дольше ответ с веб-поиском не ждём никогда. */
export const AI_OIL_MAX_MS = 20_000;
/** Меньше этого ИИ не успевает ответить с поиском — запрос только стоит денег. */
export const AI_OIL_MIN_MS = 6_000;
/** Сколько оставить после ответа ИИ: сборка ответа и склад. */
export const AI_OIL_RESERVE_MS = 2_000;

/** Найденное масло машина не меняет: месяц. */
export const AI_OIL_FOUND_TTL_SECONDS = 30 * 24 * 3600;
/** «Не найдено» помним три дня: справочники в сети пополняются, а платить за каждый повтор незачем. */
export const AI_OIL_MISS_TTL_SECONDS = 3 * 24 * 3600;

export type AiOilOptions = {
  /** false — без ИИ: второй заход за маслом, расширенный поиск без объёма. */
  ai?: boolean;
  /** Общий срок подбора: ИИ получает только остаток, а не свои двадцать секунд. */
  deadlineAt?: number;
};

/**
 * Сколько миллисекунд дать ИИ, или null — не спрашивать вовсе: запрещено
 * вызывающим либо до общего срока осталось слишком мало.
 */
export function aiOilBudgetMs(options: AiOilOptions = {}, now = Date.now()): number | null {
  if (options.ai === false) return null;
  const left = options.deadlineAt === undefined ? AI_OIL_MAX_MS : options.deadlineAt - now - AI_OIL_RESERVE_MS;
  if (left < AI_OIL_MIN_MS) return null;
  return Math.min(AI_OIL_MAX_MS, left);
}

const part = (value: string | undefined) => String(value ?? "").trim().toUpperCase().replace(/\s+/g, " ");

/**
 * Ключ памяти: всё, что попадает в вопрос к ИИ. VIN не входит — модель спрашивают
 * о модификации, а не о конкретной машине, и две Pajero Junior 1996 года с
 * одинаковым документом — один вопрос.
 */
export function aiOilCacheKey(query: OilLookupQuery): string {
  const codes = [...new Set((query.engineCodes ?? []).map(part).filter(Boolean))].sort();
  return [
    "ai-oil:v1",
    part(query.make), part(query.model), part(query.modelYear),
    part(query.engineDisplacementCc), part(query.enginePowerKw), part(query.fuelType),
    codes.join(","), part(query.trim),
    part(query.assembly), part(query.modelCn), part(query.engineFamily),
  ].join("|");
}

/** Срок памяти по самому ответу: нашлось — месяц, не нашлось — три дня. */
export function aiOilCacheTtlSeconds(specifications: OilSpecification[]): number {
  return specifications.length ? AI_OIL_FOUND_TTL_SECONDS : AI_OIL_MISS_TTL_SECONDS;
}
