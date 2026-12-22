/**
 * «На сколько денег товара на складе» — Баука: «добавить в склад, на сколько
 * миллионов товара есть… общую стоимость показал, которые мы покупали».
 *
 * Считается по закупке (сколько денег лежит в остатках) и по ценам продажи
 * (сколько выручки в них заложено). Тара — остаток в литрах × закупка за литр;
 * детали — количество × закупка за штуку. Карантинная тара в товар не входит:
 * её нельзя ни продать, ни залить. Позиции без закупочной цены в сумму не
 * попадают, но считаются отдельно — чтобы цифра не выглядела полной, когда
 * это не так.
 */

export type ValuationContainer = {
  category?: string;
  status: string;
  remainingMl: number;
  costPerLiterTiyn: number;
  retailPerLiterTiyn: number;
};

export type ValuationParts = {
  /** Σ quantity × cost_tiyn по деталям с остатком. */
  costTiyn: number;
  /** Σ quantity × sale_price_tiyn. */
  retailTiyn: number;
  /** Позиций с остатком. */
  count: number;
  /** Позиций с остатком, но без закупочной цены. */
  missingCost: number;
};

export type StorageValuation = {
  /** Всего по закупке, тиыны. */
  costTiyn: number;
  /** Всего по ценам продажи, тиыны. */
  retailTiyn: number;
  oil: { costTiyn: number; retailTiyn: number; containers: number };
  fluids: { costTiyn: number; retailTiyn: number; containers: number };
  parts: { costTiyn: number; retailTiyn: number; items: number };
  /** Тары и деталей без закупочной цены — их в сумме нет. */
  missingCost: number;
};

const OIL_CATEGORIES = new Set(["", "oil"]);

export function storageValuation(containers: ValuationContainer[], parts: ValuationParts): StorageValuation {
  const oil = { costTiyn: 0, retailTiyn: 0, containers: 0 };
  const fluids = { costTiyn: 0, retailTiyn: 0, containers: 0 };
  let missingCost = 0;
  for (const container of containers) {
    if (container.status === "quarantine" || container.status === "empty") continue;
    const liters = Math.max(0, Number(container.remainingMl) || 0) / 1000;
    if (liters <= 0) continue;
    const bucket = OIL_CATEGORIES.has(String(container.category ?? "").trim()) ? oil : fluids;
    bucket.containers += 1;
    const cost = Math.max(0, Number(container.costPerLiterTiyn) || 0);
    if (cost > 0) bucket.costTiyn += Math.round(liters * cost);
    else missingCost += 1;
    bucket.retailTiyn += Math.round(liters * Math.max(0, Number(container.retailPerLiterTiyn) || 0));
  }
  const partsCost = Math.max(0, Math.round(Number(parts.costTiyn) || 0));
  const partsRetail = Math.max(0, Math.round(Number(parts.retailTiyn) || 0));
  return {
    costTiyn: oil.costTiyn + fluids.costTiyn + partsCost,
    retailTiyn: oil.retailTiyn + fluids.retailTiyn + partsRetail,
    oil,
    fluids,
    parts: { costTiyn: partsCost, retailTiyn: partsRetail, items: Math.max(0, Number(parts.count) || 0) },
    missingCost: missingCost + Math.max(0, Number(parts.missingCost) || 0),
  };
}
