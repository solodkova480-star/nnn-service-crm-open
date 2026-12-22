import { createHash } from "node:crypto";
import "server-only";
import { getDb } from "@/lib/db";
import type { OilFilterRecommendation, ServiceFilterCategory, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
export { filterFitmentCacheKey } from "@/lib/filter-fitment-key";

const categories: ServiceFilterCategory[] = ["oil", "air", "fuel", "cabin", "transmission"];
const emptyFilters = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
const globalForFilterCache = globalThis as unknown as { filterCacheTableUnavailable?: boolean };

function safeFilters(value: unknown): ServiceFilterRecommendations | null {
  if (!value || typeof value !== "object") return null;
  const result = emptyFilters();
  for (const category of categories) {
    const items = (value as Record<string, unknown>)[category];
    if (!Array.isArray(items)) return null;
    result[category] = items.flatMap((item): OilFilterRecommendation[] => {
      if (!item || typeof item !== "object") return [];
      const part = item as Record<string, unknown>;
      if (typeof part.partNumber !== "string" || typeof part.url !== "string" || typeof part.source !== "string") return [];
      if (!/^https?:\/\//i.test(part.url) || !["exact", "catalog"].includes(String(part.confidence))) return [];
      return [{
        partNumber: part.partNumber.slice(0, 120),
        url: part.url.slice(0, 1000),
        source: `${part.source.slice(0, 180)} · кэш NNN`,
        confidence: part.confidence as "exact" | "catalog",
      }];
    });
  }
  return result;
}

/**
 * Таблицы vehicle_filter_cache нет (миграция не применена) — это навсегда, до
 * миграции, и память подбора переезжает в журнал. Таймаут и обрыв соединения —
 * разовые: раньше любой из них включал журнал на всё время жизни инстанса, и
 * каждый следующий подбор делал лишние обращения к базе в audit_events.
 */
export function isMissingTableError(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  const message = String((error as { message?: unknown } | null)?.message ?? "");
  return code === "42P01" || /no such table|relation .* does not exist/i.test(message);
}

/** Ключ кэша — JSON до 1 200 знаков, а entity_id журнала на бою — до 160: в журнал идёт хеш. */
const auditEntityId = (cacheKey: string) => createHash("sha256").update(cacheKey).digest("hex");

async function readAuditFallback(cacheKey: string) {
  const row = await getDb().prepare(`SELECT details, created_at AS createdAt FROM audit_events
    WHERE entity_type='vehicle_filter_cache' AND entity_id=? AND action='cache_filter_fitment'
    ORDER BY id DESC LIMIT 1`).get(auditEntityId(cacheKey)) as { details?: string; createdAt?: string } | undefined;
  if (!row?.details) return null;
  const details = JSON.parse(row.details) as { filters?: unknown; expiresAt?: string };
  const filters = safeFilters(details.filters);
  if (!filters) return null;
  const expiresAt = details.expiresAt || row.createdAt || "";
  return { filters, stale: Date.parse(expiresAt) < Date.now() };
}

async function saveAuditFallback(cacheKey: string, filters: ServiceFilterRecommendations, expiresAt: string) {
  const previous = await getDb().prepare(`SELECT details FROM audit_events
    WHERE entity_type='vehicle_filter_cache' AND entity_id=? AND action='cache_filter_fitment'
    ORDER BY id DESC LIMIT 1`).get(auditEntityId(cacheKey)) as { details?: string } | undefined;
  if (previous?.details) {
    try {
      const details = JSON.parse(previous.details) as { filters?: unknown; expiresAt?: string };
      if (JSON.stringify(details.filters) === JSON.stringify(filters)
        && Date.parse(details.expiresAt ?? "") > Date.now() + 7 * 24 * 60 * 60 * 1000) return;
    } catch {
      // Replace malformed legacy cache records with a fresh valid record.
    }
  }
  await getDb().prepare(`INSERT INTO audit_events
    (actor_type, actor_id, action, entity_type, entity_id, details)
    VALUES ('system', 'filter-cache', 'cache_filter_fitment', 'vehicle_filter_cache', ?, ?)
    RETURNING id`).get(auditEntityId(cacheKey), JSON.stringify({ filters, expiresAt }));
}

type FilterFitmentRecord = { filters: ServiceFilterRecommendations; stale: boolean };

/**
 * Чтение памяти подбора с честным ответом, удалось ли оно: ok=false — база не
 * ответила (таймаут, обрыв), и что лежит в памяти, неизвестно; ok=true и
 * value=null — записи нет. Запись по итогам подбора различает эти случаи:
 * после сбоя чтения она затёрла бы сохранённые категории пустыми.
 */
export async function readFilterFitmentCacheResult(cacheKey: string | null): Promise<{ ok: true; value: FilterFitmentRecord | null } | { ok: false }> {
  if (!cacheKey) return { ok: true, value: null };
  if (globalForFilterCache.filterCacheTableUnavailable) {
    try {
      return { ok: true, value: await readAuditFallback(cacheKey) };
    } catch {
      return { ok: false };
    }
  }
  try {
    const row = await getDb().prepare(`SELECT filters_json AS filtersJson, expires_at AS expiresAt
      FROM vehicle_filter_cache WHERE cache_key=?`).get(cacheKey) as { filtersJson?: string; expiresAt?: string } | undefined;
    if (!row?.filtersJson) return { ok: true, value: null };
    let parsed: unknown = null;
    // Испорченная запись — не сбой базы: её можно смело перезаписать свежей.
    try { parsed = JSON.parse(row.filtersJson); } catch { return { ok: true, value: null }; }
    const filters = safeFilters(parsed);
    return { ok: true, value: filters ? { filters, stale: Date.parse(row.expiresAt ?? "") < Date.now() } : null };
  } catch (error) {
    // Разовый сбой (таймаут, обрыв) — без памяти, и перезаписывать её вслепую нельзя.
    if (!isMissingTableError(error)) return { ok: false };
    globalForFilterCache.filterCacheTableUnavailable = true;
    try {
      return { ok: true, value: await readAuditFallback(cacheKey) };
    } catch (error) {
      console.warn("Filter fitment cache read unavailable:", error instanceof Error ? error.message : "unknown database error");
      return { ok: false };
    }
  }
}

export async function readFilterFitmentCache(cacheKey: string | null): Promise<FilterFitmentRecord | null> {
  const result = await readFilterFitmentCacheResult(cacheKey);
  return result.ok ? result.value : null;
}

export async function saveFilterFitmentCache(cacheKey: string | null, filters: ServiceFilterRecommendations) {
  if (!cacheKey || !Object.values(filters).some((items) => items.length)) return;
  const clean = safeFilters(filters);
  if (!clean) return;
  // Do not persist the display suffix; it is added only when a cached record is read.
  for (const category of categories) clean[category] = clean[category].map((item) => ({ ...item, source: item.source.replace(/ · кэш NNN$/, "") }));
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  if (globalForFilterCache.filterCacheTableUnavailable) {
    try {
      await saveAuditFallback(cacheKey, clean, expiresAt);
    } catch (error) {
      console.warn("Filter fitment cache write unavailable:", error instanceof Error ? error.message : "unknown database error");
    }
    return;
  }
  try {
    await getDb().prepare(`INSERT INTO vehicle_filter_cache(cache_key, filters_json, updated_at, expires_at)
      VALUES (?, ?, CURRENT_TIMESTAMP, ?)
      ON CONFLICT(cache_key) DO UPDATE SET filters_json=excluded.filters_json,
        updated_at=CURRENT_TIMESTAMP, expires_at=excluded.expires_at
      RETURNING cache_key`).get(cacheKey, JSON.stringify(clean), expiresAt);
  } catch (error) {
    if (!isMissingTableError(error)) {
      console.warn("Filter fitment cache write skipped:", error instanceof Error ? error.message : "unknown database error");
      return;
    }
    globalForFilterCache.filterCacheTableUnavailable = true;
    try {
      await saveAuditFallback(cacheKey, clean, expiresAt);
    } catch (error) {
      console.warn("Filter fitment cache write unavailable:", error instanceof Error ? error.message : "unknown database error");
      // Cache failure must never block a service lookup.
    }
  }
}
