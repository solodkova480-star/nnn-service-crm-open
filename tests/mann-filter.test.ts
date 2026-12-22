import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { mapMannProducts, selectMannBrand, selectMannModelType } = await import("../src/lib/mann-filter.server.ts");

test("selects the exact passenger-car MANN brand instead of another application segment", () => {
  const brand = selectMannBrand([
    { suggestion_id: "truck", suggestion_label: "SUBARU", suggestion_segment_id: "02" },
    { suggestion_id: "passenger", suggestion_label: "Subaru", suggestion_segment_id: "01" },
  ], "SUBARU");

  assert.equal(brand?.suggestion_id, "passenger");
});

test("recognizes official MANN manufacturer labels without confusing related brands", () => {
  const volkswagen = selectMannBrand([
    { suggestion_id: "vw-cars", suggestion_label: "VW (VOLKSWAGEN)", suggestion_segment_id: "01", suggestion_type: "Cars + Transporters" },
    { suggestion_id: "vw-trucks", suggestion_label: "VW (VOLKSWAGEN)", suggestion_segment_id: "02", suggestion_type: "Trucks + Buses" },
  ], "VOLKSWAGEN");
  const kia = selectMannBrand([
    { suggestion_id: "kia", suggestion_label: "KIA MOTORS", suggestion_segment_id: "01", suggestion_type: "Cars + Transporters" },
  ], "KIA");
  const bmw = selectMannBrand([
    { suggestion_id: "bmw", suggestion_label: "BMW", suggestion_segment_id: "01" },
    { suggestion_id: "mini", suggestion_label: "MINI (BMW GROUP)", suggestion_segment_id: "01" },
  ], "BMW");
  const haval = selectMannBrand([
    { suggestion_id: "haval-global", suggestion_label: "HAVAL", suggestion_segment_id: "01" },
    { suggestion_id: "haval-cn", suggestion_label: "哈弗 / HAVAL", suggestion_segment_id: "01" },
  ], "HAVAL");

  assert.equal(volkswagen?.suggestion_id, "vw-cars");
  assert.equal(kia?.suggestion_id, "kia");
  assert.equal(bmw?.suggestion_id, "bmw");
  assert.equal(haval?.suggestion_id, "haval-global");
});

const jettaTypes = [
  {
    modelTypeId: "00000000385095",
    modelSeriesName: "Jetta IV (162)",
    modelCode: "162",
    vehicleName: "1.2 TSI",
    ccm: 1198,
    kw: 77,
    engineCode: "CBZB, CYVD",
    fuelType: "04",
    vehicleManufacturedFrom: "2011-01-01",
    vehicleManufacturedTo: "9999-12-31",
  },
  {
    modelTypeId: "other-power",
    modelSeriesName: "Jetta IV (162)",
    modelCode: "162",
    vehicleName: "1.2 TSI",
    ccm: 1198,
    kw: 66,
    engineCode: "OTHER",
    fuelType: "04",
    vehicleManufacturedFrom: "2011-01-01",
    vehicleManufacturedTo: "2014-12-31",
  },
];

test("selects official VW Jetta 162 1.2 TSI 77 kW without a model-specific rule", () => {
  const selection = selectMannModelType(jettaTypes, {
    make: "VOLKSWAGEN",
    model: "Jetta",
    year: "2014",
    engineDisplacementCc: "1198",
    enginePowerKw: "77",
    fuelType: "gasoline",
  });

  assert.equal(selection?.type.modelTypeId, "00000000385095");
  assert.equal(selection?.confidence, "exact");
});

test("does not guess between same-displacement Jetta engines when power and engine code are absent", () => {
  const selection = selectMannModelType(jettaTypes, {
    model: "Jetta",
    year: "2014",
    engineDisplacementCc: "1198",
    fuelType: "gasoline",
  });

  assert.equal(selection, null);
});

test("does not move the official Jetta 1.2 TSI production start back into 2010", () => {
  const selection = selectMannModelType([jettaTypes[0]], {
    model: "Jetta",
    year: "2010",
    engineDisplacementCc: "1198",
    enginePowerKw: "77",
    fuelType: "gasoline",
  });

  assert.equal(selection, null);
});

test("uses the same matcher for official BMW, KIA and Toyota catalogue rows", () => {
  const cases = [
    {
      expected: {
        modelTypeId: "00000000149406", modelSeriesName: "X5 (F15, F85)", vehicleName: "35i",
        ccm: 2979, kw: 225, engineCode: "N55B30A", fuelType: "04",
        vehicleManufacturedFrom: "2013-10-01", vehicleManufacturedTo: "2018-07-01",
      },
      query: { model: "X5", year: "2016", engineDisplacementCc: "2979", enginePowerKw: "225", engineCodes: ["N55B30A"], fuelType: "gasoline" as const },
    },
    {
      expected: {
        modelTypeId: "00000000229617", modelSeriesName: "Sportage IV (QL, QLE)", vehicleName: "2.0",
        ccm: 1999, kw: 110, engineCode: "NU / G4NA", fuelType: "04",
        vehicleManufacturedFrom: "2015-12-01", vehicleManufacturedTo: "9999-12-31",
      },
      query: { model: "Sportage", year: "2016", engineDisplacementCc: "1999", enginePowerKw: "110", fuelType: "gasoline" as const },
    },
    {
      expected: {
        modelTypeId: "00000000345941", modelSeriesName: "Corolla IX Verso", vehicleName: "1.8",
        ccm: 1794, kw: 99, engineCode: "1ZZ-FE", fuelType: "04",
        vehicleManufacturedFrom: "2002-01-01", vehicleManufacturedTo: "2004-05-01",
      },
      query: { model: "Corolla", year: "2002", engineDisplacementCc: "1794", enginePowerKw: "92", engineCodes: ["1ZZFE"], fuelType: "gasoline" as const },
    },
  ];

  for (const { expected, query } of cases) {
    const decoy = { ...expected, modelTypeId: `decoy-${expected.modelTypeId}`, kw: Number(expected.kw) + 25, engineCode: "OTHER" };
    const selection = selectMannModelType([expected, decoy], query);
    assert.equal(selection?.type.modelTypeId, expected.modelTypeId);
  }
});

const outbackTypes = [
  {
    modelTypeId: "00000000335404",
    modelSeriesName: "Outback (BR)",
    vehicleName: "2.5i",
    ccm: 2498,
    engineCode: "FB25B",
    fuelType: "04",
    vehicleManufacturedFrom: "2013-01-01",
    vehicleManufacturedTo: "2014-12-01",
  },
  {
    modelTypeId: "000000005097743",
    modelSeriesName: "Outback (BR)",
    vehicleName: "2.5i BiFuel",
    ccm: 2498,
    engineCode: "FB25B",
    fuelType: "07",
    vehicleManufacturedFrom: "2013-01-01",
    vehicleManufacturedTo: "2014-12-01",
  },
  {
    modelTypeId: "older-ej253",
    modelSeriesName: "Outback (BR)",
    vehicleName: "2.5i",
    ccm: 2457,
    engineCode: "EJ253",
    fuelType: "04",
    vehicleManufacturedFrom: "2009-09-01",
    vehicleManufacturedTo: "2012-12-01",
  },
];

test("selects Subaru Outback 2014 FB25 gasoline by model, year, displacement and fuel", () => {
  const selection = selectMannModelType(outbackTypes, {
    make: "SUBARU",
    model: "Outback",
    year: "2014",
    engineDisplacementCc: "2498",
    fuelType: "gasoline",
  });

  assert.equal(selection?.type.modelTypeId, "00000000335404");
  assert.equal(selection?.confidence, "exact");
});

test("engine code is exact evidence and rejects another MANN engine variant", () => {
  const selection = selectMannModelType(outbackTypes, {
    model: "Outback",
    year: "2014",
    engineCodes: ["FB25B"],
    engineDisplacementCc: "2498",
    fuelType: "gasoline",
  });

  assert.equal(selection?.type.modelTypeId, "00000000335404");
  assert.equal(selection?.confidence, "exact");
});

test("does not auto-select when two model types remain indistinguishable", () => {
  const duplicate = { ...outbackTypes[0], modelTypeId: "duplicate-market-type" };
  const selection = selectMannModelType([outbackTypes[0], duplicate], {
    model: "Outback",
    year: "2014",
    engineDisplacementCc: "2498",
    fuelType: "gasoline",
  });

  assert.equal(selection, null);
});

test("maps official Subaru MANN products and never fabricates a Life-Time fuel-filter part", () => {
  const { filters, notices, serviceNotes } = mapMannProducts([
    { productIdentifier: "C 2201", product_type: "Air Filter", product: { sku: "C2201", urlKey: "c2201_mann-filter", attributes: [{ key: "sales_designation", value: "C 2201" }] } },
    { productIdentifier: "W 6019", product_type: "Oil Filter", product: { sku: "W6019", urlKey: "w6019_mann-filter", attributes: [{ key: "sales_designation", value: "W 6019" }] } },
    { productIdentifier: "LIFETIME-FILTER", product_type: "Fuel Filter", product: null },
    { productIdentifier: "CU 1919", product_type: "Cabin Air Filter", product: { sku: "CU1919", urlKey: "cu1919_mann-filter", attributes: [{ key: "sales_designation", value: "CU 1919" }] } },
    { productIdentifier: "CUK 1919", product_type: "Cabin Air Filter", product: { sku: "CUK1919", urlKey: "cuk1919_mann-filter", attributes: [{ key: "sales_designation", value: "CUK 1919" }] } },
    { productIdentifier: "FP 1919", product_type: "Cabin Air Filter", product: { sku: "FP1919", urlKey: "fp1919_mann-filter", attributes: [{ key: "sales_designation", value: "FP 1919" }] } },
  ], "exact");

  assert.deepEqual(filters.air.map((part) => part.partNumber), ["C 2201"]);
  assert.deepEqual(filters.oil.map((part) => part.partNumber), ["W 6019"]);
  assert.deepEqual(filters.cabin.map((part) => part.partNumber), ["CU 1919", "CUK 1919", "FP 1919"]);
  assert.deepEqual(filters.fuel, []);
  assert.match(notices.join(" "), /Life-Time Filter/);
  assert.match(serviceNotes.fuel.join(" "), /Life-Time Filter/);
  assert.deepEqual(serviceNotes.oil, []);
  assert.equal(filters.oil[0]?.source, "MANN-FILTER Online Catalog · точная применимость");
  assert.equal(filters.oil[0]?.confidence, "exact");
});
