import "server-only";

import type { ServiceFilterRecommendations } from "@/lib/vehicle-lookup";

/** Таблица фильтров коробки. В открытой версии пустая: заполните своими данными. */
export type TransmissionFilterEntry = {
  make: string;
  model: string;
  yearFrom: number;
  yearTo: number;
  /** Границы объёма двигателя, см³ — по ним отличаются соседние модификации. */
  ccFrom: number | null;
  ccTo: number | null;
  parts: Array<{ part: string; source: string; exact: boolean }>;
};

export const TRANSMISSION_FILTER_CATALOG: TransmissionFilterEntry[] = [];

const clean = (value: string) => value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Найти фильтр коробки в таблице.
 *
 * Модель сверяется в одну сторону: «Camry Hybrid» подходит записи «Camry», а
 * наоборот — нет. Год и объём проверяются с запасом: каталог пишет границы
 * поколения по-своему, и жёсткое совпадение отсекало бы ту же машину из-за
 * года, взятого из другого источника.
 */
export function findTransmissionFilters(query: {
  make?: string;
  model?: string;
  year?: string | number;
  engineDisplacementCc?: string | number;
}): TransmissionFilterEntry | null {
  const make = clean(query.make ?? "");
  const model = clean(query.model ?? "");
  if (!make || !model) return null;
  const year = Number(query.year) || 0;
  const cc = Number(query.engineDisplacementCc) || 0;

  const candidates = TRANSMISSION_FILTER_CATALOG.filter((entry) => {
    if (clean(entry.make) !== make) return false;
    const target = clean(entry.model);
    if (!target || !model.includes(target)) return false;
    // Три года запаса с каждой стороны: границы поколения у разных каталогов
    // разъезжаются, а агрегат при этом тот же.
    if (year && (year < entry.yearFrom - 3 || year > entry.yearTo + 3)) return false;
    // Десять процентов по объёму: 1998 и 2000 см³ — один и тот же мотор.
    if (cc && entry.ccFrom && entry.ccTo && (cc < entry.ccFrom * 0.9 || cc > entry.ccTo * 1.1)) return false;
    return true;
  });
  if (!candidates.length) return null;
  // Самая узкая запись: точнее по объёму, затем по годам.
  return candidates.sort((left, right) => {
    const width = (entry: TransmissionFilterEntry) =>
      (entry.ccTo && entry.ccFrom ? entry.ccTo - entry.ccFrom : 100_000) + (entry.yearTo - entry.yearFrom);
    return width(left) - width(right);
  })[0] ?? null;
}

/** То же в виде рекомендаций подбора — как их ждёт остальной код. */
export function transmissionFiltersFor(query: Parameters<typeof findTransmissionFilters>[0]): ServiceFilterRecommendations["transmission"] {
  const entry = findTransmissionFilters(query);
  if (!entry) return [];
  return entry.parts.map((part) => ({
    partNumber: part.part,
    url: "https://www.sct-germany.de/",
    source: `${part.source} · таблица CRM`,
    confidence: part.exact ? "exact" as const : "catalog" as const,
  }));
}
