import "server-only";
import { cached } from "@/lib/cache.server";
import { lookupVehicle } from "@/lib/vehicle-lookup";
import { LOOKUP_CACHE_TTL_SECONDS, lookupCacheKey, lookupCacheTtlSeconds, lookupWorthCaching, publicLookupResult, type LookupHints, type LookupResult } from "@/lib/vehicle-lookup-cache";

/**
 * Подбор по VIN с памятью.
 *
 * Первое обращение к машине идёт в каталоги и к источнику по VIN — десять-
 * двадцать секунд. Дальше та же машина открывается у механика, ищется в
 * RAVENOL, проходит приёмку — и каждый раз веер повторялся заново. Теперь
 * ответ отдаётся из общего кэша: на своём сервере — из Redis, иначе из памяти
 * процесса. Пустой ответ не запоминается — см. `lookupWorthCaching`.
 */
export async function lookupVehicleCached(vin: string, hints: LookupHints = {}): Promise<LookupResult> {
  const startedAt = Date.now();
  // Ответ без расходников живёт час, а не неделю: машина опознана, но веер
  // каталогов мог просто не успеть за общий срок функции, и запоминать такое
  // надолго — значит оставить менеджера без фильтров по этому VIN до
  // следующей недели.
  const result = await cached(lookupCacheKey(vin, hints), LOOKUP_CACHE_TTL_SECONDS, () => lookupVehicle(vin, hints), { store: lookupWorthCaching, ttl: lookupCacheTtlSeconds });
  // В журнал попадает только долгий подбор — тот, что шёл во внешние каталоги.
  // Попадание в кэш не пишется вовсе: на приёмке подбор идёт по нескольку раз
  // за машину, и строка на каждый превращала журнал в шум, из которого потом
  // не выловить настоящую проблему.
  const elapsed = Date.now() - startedAt;
  if (elapsed > 2_000) console.log(`[подбор] ${vin.trim().toUpperCase()}: каталоги ответили за ${elapsed}мс`);
  // Ответ из кэша мог быть собран до переименования каталога — чистится здесь,
  // один раз для всех: стойки, механика, /vin-lookup и записи в заказ.
  return publicLookupResult(result);
}
