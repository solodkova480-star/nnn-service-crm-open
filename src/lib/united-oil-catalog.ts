import priceList from "../data/united-oil-price-2026-07.json" with { type: "json" };

const legacyProductIds = new Map<number, number>([
  [39, 2],
  [71, 3],
  [44, 4],
  [197, 5],
  [175, 6],
  [167, 7],
  [141, 8],
]);

export const unitedOilCatalogProducts = priceList.products.map((product) => ({
  id: legacyProductIds.get(product.sourceRow) ?? 1_000_000_000 + product.sourceRow,
  name: product.name,
  viscosity: product.viscosity,
  approvals: product.approvals,
  pricePerLiterTiyn: product.pricePerLiterTiyn,
  category: product.category,
  sourceRow: product.sourceRow,
  packages: product.packages,
}));

export const unitedOilCatalogMeta = {
  sourceFile: priceList.sourceFile,
  sourceSheet: priceList.sourceSheet,
  productCount: unitedOilCatalogProducts.length,
  packageCount: unitedOilCatalogProducts.reduce((total, product) => total + product.packages.length, 0),
};
