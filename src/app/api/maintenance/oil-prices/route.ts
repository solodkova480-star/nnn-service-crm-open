import { isCronRequest } from "@/lib/cron-auth";
import { getDb } from "@/lib/db";
import { loadPricedOilCatalog } from "@/lib/oil-catalog-pricing.server";
import { listContainers, storageMarkups } from "@/lib/storage.server";
import { ensureWarehouseSchema } from "@/lib/warehouse";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";

/**
 * Цены масел глазами стойки — для выгрузки прайса владельцу (09.10.2026:
 * «наша цена с маржой рядом с розничной»). Только чтение; CRON_SECRET или
 * вход владельца.
 *
 * Цена клиенту — тот же loadPricedOilCatalog, что у стойки и вкладки «Цены»:
 * литр из бочки и литр из канистры, закупка, на чём стоит цена (ценник тары,
 * ручная, наценка). Рядом — что лежит на складе, чтобы в прайс шло то, что
 * реально продаём, а не весь каталог поставщика.
 *
 * containers — каждая живая тара по цене склада «с собой» (канистру продают
 * целиком: литр × объём), parts — фильтры и детали по цене со склада.
 */
export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  await ensureWarehouseSchema(db);
  const [priced, markups, stock, containers, parts] = await Promise.all([
    loadPricedOilCatalog(db),
    storageMarkups(db).catch(() => null),
    db.prepare(`SELECT product_id AS productId, kind,
        COUNT(*) AS units, SUM(remaining_ml) AS remainingMl, MAX(nominal_ml) AS largestMl, MIN(nominal_ml) AS smallestMl,
        -- Закупка литра по остатку: партии приходят по разной цене, у канистр
        -- она своя, и маржу «с собой» считать надо от неё, а не от бочки.
        -- BIGINT: 208 000 мл × 400 000 тиын не влезают в integer Postgres.
        SUM(CASE WHEN cost_per_liter_tiyn > 0 THEN CAST(remaining_ml AS BIGINT) * cost_per_liter_tiyn ELSE 0 END) AS costWeighted,
        SUM(CASE WHEN cost_per_liter_tiyn > 0 THEN remaining_ml ELSE 0 END) AS costedMl
      FROM containers WHERE status IN ('open', 'sealed') AND remaining_ml > 0
      GROUP BY product_id, kind`)
      .all<{ productId: number; kind: "drum" | "canister"; units: number; remainingMl: number; largestMl: number; smallestMl: number; costWeighted: number; costedMl: number }>(),
    listContainers(db),
    // Все позиции штучного склада, а не только «в продаже» и с остатком:
    // деталь без цены клиенту склад прячет из продажи, закончившуюся снова
    // закажут по той же цене — в прайсе владелец должен видеть и те, и другие.
    db.prepare(`SELECT id, sku, name, category, unit, quantity, cost_tiyn AS costTiyn, sale_price_tiyn AS salePriceTiyn, availability
      FROM warehouse_items ORDER BY lower(category), lower(name), id`)
      .all<{ id: number; sku: string; name: string; category: string; unit: string; quantity: number; costTiyn: number; salePriceTiyn: number; availability: string }>(),
  ]);
  type Stock = {
    drums: number; drumMl: number; drumCostPerLiterTiyn: number | null;
    canisters: number; canisterMl: number; canisterCostPerLiterTiyn: number | null; canisterSizesMl: [number, number] | null;
  };
  const stockByProduct = new Map<number, Stock>();
  for (const row of stock) {
    const entry: Stock = stockByProduct.get(Number(row.productId))
      ?? { drums: 0, drumMl: 0, drumCostPerLiterTiyn: null, canisters: 0, canisterMl: 0, canisterCostPerLiterTiyn: null, canisterSizesMl: null };
    const costedMl = Number(row.costedMl ?? 0);
    const costPerLiterTiyn = costedMl > 0 ? Math.round(Number(row.costWeighted) / costedMl) : null;
    // COUNT/SUM у Postgres приходят строкой.
    if (row.kind === "canister") {
      entry.canisters = Number(row.units); entry.canisterMl = Number(row.remainingMl); entry.canisterCostPerLiterTiyn = costPerLiterTiyn;
      entry.canisterSizesMl = [Number(row.smallestMl), Number(row.largestMl)];
    } else {
      entry.drums = Number(row.units); entry.drumMl = Number(row.remainingMl); entry.drumCostPerLiterTiyn = costPerLiterTiyn;
    }
    stockByProduct.set(Number(row.productId), entry);
  }
  return Response.json({
    markups,
    products: priced.map((product) => ({ ...product, stock: stockByProduct.get(product.id) ?? null })),
    containers: containers.filter((container) => container.remainingMl > 0 && container.status !== "quarantine"),
    // NUMERIC/BIGINT у Postgres приходят строкой.
    parts: parts.map((part) => ({ ...part, quantity: Number(part.quantity), costTiyn: Number(part.costTiyn), salePriceTiyn: Number(part.salePriceTiyn) })),
  }, { headers: { "Cache-Control": "no-store" } });
}
