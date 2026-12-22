import assert from "node:assert/strict";
import test from "node:test";
import {
  LOOKUP_CACHE_TTL_SECONDS,
  LOOKUP_EMPTY_CACHE_TTL_SECONDS,
  lookupCacheKey,
  lookupCacheTtlSeconds,
  lookupWorthCaching,
} from "../src/lib/vehicle-lookup-cache.ts";

/**
 * Ключ кэша подбора по VIN.
 *
 * Одна машина проходит три экрана — приёмку, карточку механика, поиск в
 * RAVENOL — и каждый присылает подсказки чуть по-своему. Ключ обязан
 * совпасть, иначе кэш есть, а пользы от него нет.
 */

const empty = { oil: [], air: [], fuel: [], cabin: [], transmission: [] };

test("регистр, пробелы и порядок подсказок ключ не меняют", () => {
  const fromIntake = lookupCacheKey("x4xja56355c007197", { make: "kia ", year: "2005", engineDisplacementCc: "1998" });
  const fromMechanic = lookupCacheKey("X4XJA56355C007197", { engineDisplacementCc: "1998", year: "2005", make: "KIA" });
  assert.equal(fromIntake, fromMechanic);
  assert.match(fromIntake, /^lookup:X4XJA56355C007197:[0-9a-f]{16}$/);
});

test("пустые подсказки не отличают ключ", () => {
  assert.equal(lookupCacheKey("JZS171-0012345", { make: "", model: undefined }), lookupCacheKey("JZS171-0012345"));
});

test("другой объём — другая машина — другой ключ", () => {
  assert.notEqual(
    lookupCacheKey("JZS171-0012345", { engineDisplacementCc: "2491" }),
    lookupCacheKey("JZS171-0012345", { engineDisplacementCc: "4292" }),
  );
});

test("пустой ответ каталогов не стоит запоминать, найденный — стоит", () => {
  assert.equal(lookupWorthCaching({ applications: [], oilSpecifications: [], serviceFilters: empty }), false);
  assert.equal(lookupWorthCaching({
    applications: [],
    oilSpecifications: [],
    serviceFilters: { ...empty, oil: [{ partNumber: "C-110", url: "https://x", source: "test", confidence: "exact" }] },
  } as never), true);
  assert.equal(lookupWorthCaching({ applications: [{} as never], oilSpecifications: [], serviceFilters: empty }), true);
});

test("ответ без расходников живёт час, а не неделю", () => {
  // Машина опознана, применения каталога есть, а фильтров и масел нет ни
  // одного. Такой ответ раньше запоминался на неделю наравне с полным: по
  // этому VIN менеджер потом семь дней получал пустые карточки фильтров, и
  // никакая повторная загрузка техпаспорта этого не меняла. Чаще всего дело
  // не в машине, а в том, что каталоги не успели ответить.
  const withoutParts = { applications: [{} as never], oilSpecifications: [], serviceFilters: empty };
  const withParts = {
    applications: [{} as never],
    oilSpecifications: [],
    serviceFilters: { ...empty, air: [{ partNumber: "C-25114", url: "https://x", source: "test", confidence: "exact" }] },
  } as never;

  assert.equal(lookupWorthCaching(withoutParts), true, "запоминать стоит: машина опознана");
  assert.equal(lookupCacheTtlSeconds(withoutParts), LOOKUP_EMPTY_CACHE_TTL_SECONDS);
  assert.equal(lookupCacheTtlSeconds(withParts), LOOKUP_CACHE_TTL_SECONDS);
  assert.ok(LOOKUP_EMPTY_CACHE_TTL_SECONDS < LOOKUP_CACHE_TTL_SECONDS);
});
