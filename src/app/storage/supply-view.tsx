"use client";

import { useMemo } from "react";
import { Banknote } from "lucide-react";

import { formatDay, formatLiters, formatMoney } from "@/lib/format";
import { OIL_SUPPLIES, oilSupplyTotals } from "@/lib/oil-supply";

import type { PricedProduct } from "./prices-view";

/**
 * Почём в итоге обошёлся литр каждого масла по накладным поставщика — и
 * сколько на нём остаётся при нынешней цене клиенту. Отсортировано от худшего
 * заработка к лучшему: смотреть надо именно туда.
 */
export function SupplyView({ products }: { products: PricedProduct[] }) {
  const totals = useMemo(() => oilSupplyTotals(), []);
  const rows = useMemo(() => {
    const retail = new Map(products.map((product) => [product.name.trim().toLowerCase(), product.salePricePerLiterTiyn]));
    const byName = new Map<string, {
      name: string; brand: string; liters: number; spentTiyn: number;
      packages: { volumeLiters: number; quantity: number; costPerLiterTiyn: number }[];
    }>();
    for (const supply of OIL_SUPPLIES) {
      for (const line of supply.lines) {
        const entry = byName.get(line.catalogName) ?? { name: line.catalogName, brand: line.brand, liters: 0, spentTiyn: 0, packages: [] };
        entry.liters += line.litersTotal;
        entry.spentTiyn += line.totalTiyn;
        entry.packages.push({ volumeLiters: line.volumeLiters, quantity: line.quantity, costPerLiterTiyn: line.costPerLiterTiyn });
        byName.set(line.catalogName, entry);
      }
    }
    return [...byName.values()].map((entry) => {
      const best = Math.min(...entry.packages.map((item) => item.costPerLiterTiyn));
      const price = retail.get(entry.name.trim().toLowerCase()) ?? 0;
      return {
        ...entry,
        packages: [...entry.packages].sort((first, second) => first.volumeLiters - second.volumeLiters),
        bestCostPerLiterTiyn: best,
        retailPerLiterTiyn: price,
        marginPerLiterTiyn: price > 0 ? price - best : 0,
        marginPercent: price > 0 ? Math.round(((price - best) / price) * 100) : null,
      };
    }).sort((first, second) => (first.marginPercent ?? 999) - (second.marginPercent ?? 999));
  }, [products]);

  return (
    <section className="panel">
      <div className="panel-heading">
        <div><span className="eyebrow">Накладные поставщика</span><h2>Почём обошёлся литр</h2></div>
        <Banknote />
      </div>
      <div className="stock-chips" style={{ marginBottom: 14 }}>
        {OIL_SUPPLIES.map((supply) => (
          <span className="stock-chip" key={supply.orderNumber}>
            Заказ № {supply.orderNumber} от {formatDay(supply.orderedAt)} · скидка {supply.discountPercent} % · <strong>{formatMoney(supply.totalTiyn)}</strong>
          </span>
        ))}
        <span className="stock-chip dark">Всего {formatLiters(totals.liters * 1_000)} на {formatMoney(totals.spentTiyn)} · скидка сберегла <strong>{formatMoney(totals.savedTiyn)}</strong></span>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Масло</th><th>Фасовки и цена литра</th><th>Куплено</th><th>Литр нам</th><th>Клиенту</th><th>Заработок с литра</th></tr></thead>
          <tbody>{rows.map((oil) => (
            <tr key={oil.name}>
              <td><strong>{oil.name}</strong><small>{oil.brand}</small></td>
              <td>{oil.packages.map((item) => `${formatLiters(item.volumeLiters * 1_000)} — ${formatMoney(item.costPerLiterTiyn)}/л`).join(" · ")}</td>
              <td><strong>{formatLiters(oil.liters * 1_000)}</strong><small>на {formatMoney(oil.spentTiyn)}</small></td>
              <td><strong>{formatMoney(oil.bestCostPerLiterTiyn)}</strong><small>лучшая фасовка</small></td>
              <td>{oil.retailPerLiterTiyn > 0 ? formatMoney(oil.retailPerLiterTiyn) : "—"}</td>
              <td>{oil.marginPercent === null
                ? <small>цены ещё нет</small>
                : <><strong>{formatMoney(oil.marginPerLiterTiyn)}</strong><small>{oil.marginPercent} % от цены</small></>}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}
