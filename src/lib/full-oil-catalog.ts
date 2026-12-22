import cworksCatalog from "../data/cworks-catalog-2026-09.json" with { type: "json" };
import divinolPriceList from "../data/divinol-price-2026-05.json" with { type: "json" };
import euroGulfPriceList from "../data/euro-gulf-price-2026.json" with { type: "json" };
import kroonOilPriceList from "../data/kroon-oil-price-2026-05.json" with { type: "json" };
import { approvalsForCatalog } from "./oil-approvals.ts";
import { unitedOilCatalogMeta, unitedOilCatalogProducts } from "./united-oil-catalog.ts";

type SourceProduct = {
  name: string;
  viscosity: string;
  approvals: string;
  pricePerLiterTiyn: number;
  category?: string;
  sourcePage?: number;
  packages?: unknown[];
};

function externalCatalogProducts(
  products: SourceProduct[],
  idBase: number,
  source: string,
) {
  return products.map((product, index) => ({
    id: idBase + index + 1,
    name: product.name,
    viscosity: product.viscosity,
    // Прайс поставщика перечисляет допуски с чужих слов. Там, где их сверили с
    // техлистом производителя, в каталог идёт проверенная строка.
    approvals: approvalsForCatalog(product.name, product.approvals),
    pricePerLiterTiyn: product.pricePerLiterTiyn,
    category: product.category ?? "",
    source,
    sourcePage: product.sourcePage ?? null,
    packages: product.packages ?? [],
  }));
}

export const fullOilCatalogProducts = [
  // Прайс United перечисляет допуски со своих слов (а иногда вместо них — имя позиции);
  // проверенная по техлисту строка перекрывает прайсовую так же, как у остальных брендов.
  ...unitedOilCatalogProducts.map((product) => ({ ...product, approvals: approvalsForCatalog(product.name, product.approvals), source: "United Oil", sourcePage: null })),
  ...externalCatalogProducts(kroonOilPriceList.products, 1_100_000_000, "Kroon-Oil"),
  ...externalCatalogProducts(euroGulfPriceList.products, 1_200_000_000, "Euro Gulf"),
  ...externalCatalogProducts(divinolPriceList.products, 1_300_000_000, "Divinol"),
  // CWORKS (Toyota Tsusho): с сайта продавца и по накладной поставщика Example Parts.
  ...externalCatalogProducts(cworksCatalog.products, 1_400_000_000, "CWORKS"),
];

export const fullOilCatalogMeta = {
  productCount: fullOilCatalogProducts.length,
  packageCount: fullOilCatalogProducts.reduce((total, product) => total + product.packages.length, 0),
  sources: [
    { brand: "United Oil", products: unitedOilCatalogMeta.productCount, packages: unitedOilCatalogMeta.packageCount, source: unitedOilCatalogMeta.sourceFile },
    { brand: "Kroon-Oil", products: kroonOilPriceList.productCount, packages: kroonOilPriceList.products.reduce((total, product) => total + product.packages.length, 0), source: kroonOilPriceList.sourceFile },
    { brand: "Euro Gulf", products: euroGulfPriceList.productCount, packages: euroGulfPriceList.products.reduce((total, product) => total + product.packages.length, 0), source: euroGulfPriceList.sourceFile },
    { brand: "Divinol", products: divinolPriceList.productCount, packages: divinolPriceList.products.reduce((total, product) => total + product.packages.length, 0), source: divinolPriceList.sourceFile },
    { brand: "CWORKS", products: cworksCatalog.productCount, packages: cworksCatalog.products.reduce((total, product) => total + product.packages.length, 0), source: cworksCatalog.sourceFile },
  ],
};
