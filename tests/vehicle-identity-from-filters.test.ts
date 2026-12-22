import assert from "node:assert/strict";
import test from "node:test";

import { identifyVehicleFromFilters } from "../src/lib/vehicle-identity-from-filters.ts";

function filters(items: Partial<Record<string, Array<{ partNumber: string; url: string; source: string; confidence: "exact" | "catalog" }>>>) {
  return {
    oil: [], air: [], fuel: [], cabin: [], transmission: [],
    ...items,
  } as Parameters<typeof identifyVehicleFromFilters>[0];
}

test("код двигателя и топливо достаются из ссылки WIX Europe", () => {
  // Реальная ссылка для Toyota Caldina 2.0 TD, на которой ломался подбор масла.
  const hint = identifyVehicleFromFilters(filters({
    oil: [{
      partNumber: "WL7235",
      url: "https://wixeurope.com/en/catalogue-frame-nobtn?action=showFilter&cc=1975&engType=2C-T&hp=88&kw=65&prodFrom=01%2F1996&prodTo=08%2F1997&vehicleMake=TOYOTA&vehicleModel=Caldina+%7C+92-07&vehicleSubmodel=2.0+TD&vehicleType=cars&partNumber=WL7235",
      source: "WIX Europe Official Catalogue",
      confidence: "exact",
    }],
  }));
  assert.equal(hint?.engineCode, "2C-T");
  assert.equal(hint?.engineVolumeCc, 1975);
  assert.equal(hint?.powerKw, 65);
  assert.equal(hint?.fuelType, "diesel");
});

test("LYNXauto отдаёт мотор и кузов из строки модификации", () => {
  const hint = identifyVehicleFromFilters(filters({
    oil: [{
      partNumber: "LC-171",
      url: "https://ecatalogue.lynxauto.jp/index.php?route=product%2Fcategory%2Fpodbor&vendor=TOYOTA&car=CALDINA+Estate+%28_T19_%29+92-02&year=01%2F96-08%2F97&modification=2.0+TD+%28CT190_%29++%282C-T%29&power_engine=65+%2888%29",
      source: "LYNXauto Web Catalogue",
      confidence: "exact",
    }],
  }));
  assert.equal(hint?.engineCode, "2C-T");
  assert.equal(hint?.bodyCode, "CT190");
  assert.equal(hint?.fuelType, "diesel");
});

test("бензиновая модификация не помечается дизелем", () => {
  const hint = identifyVehicleFromFilters(filters({
    oil: [{
      partNumber: "WL7100",
      url: "https://wixeurope.com/en/catalogue-frame-nobtn?action=showFilter&cc=1998&engType=3S-FE&kw=94&vehicleMake=TOYOTA&vehicleSubmodel=2.0+16V&partNumber=WL7100",
      source: "WIX Europe Official Catalogue",
      confidence: "exact",
    }],
  }));
  assert.equal(hint?.engineCode, "3S-FE");
  assert.equal(hint?.fuelType, undefined);
});

test("ссылки без данных о модификации ничего не выдумывают", () => {
  const hint = identifyVehicleFromFilters(filters({
    oil: [{
      partNumber: "WP 1026",
      url: "https://www.mann-filter.com/en/catalog/search-results/product.html/wp1026_mann-filter.html",
      source: "MANN-FILTER Online Catalog",
      confidence: "catalog",
    }],
  }));
  assert.equal(hint, null);
});

test("кузов и топливо берутся из заметки источника", () => {
  const hint = identifyVehicleFromFilters(filters({}), [
    { label: "SCT Germany Catalogue", note: "тот же кузов, модификация «2.0 TD (CT190G)»" },
  ]);
  assert.equal(hint?.bodyCode, "CT190G");
  assert.equal(hint?.fuelType, "diesel");
  assert.equal(hint?.engineVolumeCc, 2000);
});
