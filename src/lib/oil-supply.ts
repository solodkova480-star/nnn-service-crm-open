import oilSupplies from "../data/oil-supplies.json" with { type: "json" };

/** Себестоимость литра по фактическим поставкам: берётся цена нужной фасовки после скидки. */

export type OilSupplyLine = {
  row: number;
  /** Название так, как оно напечатано в заказе — по нему сверяются с бумагой. */
  documentName: string;
  /** Название в каталоге CRM: в заказах встречаются опечатки и сокращения. */
  catalogName: string;
  brand: string;
  volumeLiters: number;
  quantity: number;
  litersTotal: number;
  unitPriceTenge: number;
  unitPriceTiyn: number;
  totalBeforeDiscountTiyn: number;
  discountTiyn: number;
  totalTiyn: number;
  costPerLiterTiyn: number;
  listPricePerLiterTiyn: number;
};

export type OilSupply = {
  orderNumber: string;
  orderedAt: string;
  supplier: string;
  supplierNote: string;
  document: string;
  discountPercent: number;
  currency: string;
  totalBeforeDiscountTiyn: number;
  discountTiyn: number;
  totalTiyn: number;
  litersTotal: number;
  lines: OilSupplyLine[];
};

export const OIL_SUPPLIES: OilSupply[] = oilSupplies.supplies as OilSupply[];

export type SupplyCost = {
  costPerLiterTiyn: number;
  /** Фасовка, по которой взята цена. Если она не та, о которой спрашивали, это видно. */
  volumeLiters: number;
  /** true, когда нашлась ровно запрошенная фасовка. */
  exactPackage: boolean;
  brand: string;
  orderNumber: string;
  orderedAt: string;
  discountPercent: number;
  listPricePerLiterTiyn: number;
};

function normalize(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Свежая поставка идёт первой: цена прошлого месяца интересна только истории. */
function byRecencyFirst(first: OilSupply, second: OilSupply): number {
  if (first.orderedAt !== second.orderedAt) return first.orderedAt < second.orderedAt ? 1 : -1;
  return Number(second.orderNumber) - Number(first.orderNumber);
}

/**
 * Почём обошёлся литр этого масла в последней поставке.
 *
 * `volumeLiters` — фасовка, которую принимают на склад. Когда такой фасовки в
 * заказе не было, берётся ближайшая по объёму, а `exactPackage` становится
 * `false`: цена в этом случае ориентировочная, и говорить о ней надо прямо.
 */
export function findSupplyCost(catalogName: string, volumeLiters?: number): SupplyCost | null {
  const wanted = normalize(catalogName);
  if (!wanted) return null;

  for (const supply of [...OIL_SUPPLIES].sort(byRecencyFirst)) {
    const lines = supply.lines.filter((line) => normalize(line.catalogName) === wanted);
    if (lines.length === 0) continue;

    let chosen = lines[0]!;
    let exactPackage = false;
    if (typeof volumeLiters === "number" && Number.isFinite(volumeLiters) && volumeLiters > 0) {
      const exact = lines.find((line) => line.volumeLiters === volumeLiters);
      if (exact) {
        chosen = exact;
        exactPackage = true;
      } else {
        // Ближайшая фасовка; при равном отрыве выигрывает большая — в ней литр
        // дешевле, и ошибка уходит в сторону осторожной оценки маржи.
        chosen = lines.reduce((best, line) => {
          const gap = Math.abs(line.volumeLiters - volumeLiters);
          const bestGap = Math.abs(best.volumeLiters - volumeLiters);
          if (gap < bestGap) return line;
          if (gap === bestGap && line.volumeLiters > best.volumeLiters) return line;
          return best;
        }, lines[0]!);
      }
    } else if (lines.length > 1) {
      // Фасовку не назвали — отвечаем по самой крупной: так масло и приходит.
      chosen = lines.reduce((best, line) => (line.volumeLiters > best.volumeLiters ? line : best), lines[0]!);
    }

    return {
      costPerLiterTiyn: chosen.costPerLiterTiyn,
      volumeLiters: chosen.volumeLiters,
      exactPackage,
      brand: chosen.brand,
      orderNumber: supply.orderNumber,
      orderedAt: supply.orderedAt,
      discountPercent: supply.discountPercent,
      listPricePerLiterTiyn: chosen.listPricePerLiterTiyn,
    };
  }

  return null;
}

/** Все фасовки одного масла из последней поставки — от мелкой к крупной. */
export function supplyPackages(catalogName: string): OilSupplyLine[] {
  const wanted = normalize(catalogName);
  for (const supply of [...OIL_SUPPLIES].sort(byRecencyFirst)) {
    const lines = supply.lines.filter((line) => normalize(line.catalogName) === wanted);
    if (lines.length > 0) return [...lines].sort((first, second) => first.volumeLiters - second.volumeLiters);
  }
  return [];
}

export type SupplyTotals = {
  supplies: number;
  lines: number;
  liters: number;
  spentTiyn: number;
  savedTiyn: number;
  /** Средневзвешенная цена литра по всей закупке — ориентир, не цена конкретного масла. */
  averageCostPerLiterTiyn: number;
};

export function oilSupplyTotals(): SupplyTotals {
  const liters = OIL_SUPPLIES.reduce((total, supply) => total + supply.litersTotal, 0);
  const spentTiyn = OIL_SUPPLIES.reduce((total, supply) => total + supply.totalTiyn, 0);
  return {
    supplies: OIL_SUPPLIES.length,
    lines: OIL_SUPPLIES.reduce((total, supply) => total + supply.lines.length, 0),
    liters,
    spentTiyn,
    savedTiyn: OIL_SUPPLIES.reduce((total, supply) => total + supply.discountTiyn, 0),
    averageCostPerLiterTiyn: liters > 0 ? Math.round(spentTiyn / liters) : 0,
  };
}
