import assert from "node:assert/strict";
import test from "node:test";

import { matchCatalogOils } from "../src/lib/oil-catalog-match.ts";
import { httpUrlOrEmpty, normalizeOilSpecifications } from "../src/lib/oil-specification-normalizer.ts";

test("normalizes an Olyslager-style engine record and prioritizes required OEM approvals", () => {
  const result = normalizeOilSpecifications({
    oilSpecifications: [{
      fluidType: "Engine oil",
      sae: "5W-30",
      requiredApprovals: [{ family: "VW", code: "504 00" }, "ACEA C3", "VW 504 00"],
      standards: ["API SP"],
      quantity: 4500,
      unit: "ml",
      note: "With filter",
    }],
  }, "Olyslager OEM API");

  assert.deepEqual(result, [{
    component: "Engine oil",
    system: "engine",
    variantCode: undefined,
    transmissionType: undefined,
    viscosity: "5W-30",
    approvals: ["VW 504 00", "ACEA C3"],
    capacity: "4,5 л",
    note: "With filter",
    source: "Olyslager OEM API",
    sourceUrl: undefined,
    serviceInterval: undefined,
    referenceProducts: [{
      code: "",
      name: "Olyslager OEM API · справочная рекомендация",
      viscosity: "5W-30",
      standards: ["API SP"],
      sourceUrl: undefined,
    }],
  }]);
});

test("normalizes a nested TecRMI automatic transmission record with a stable code", () => {
  const result = normalizeOilSpecifications({
    Data: {
      Items: [{
        ItemMPText: "Automatic transmission",
        QualColTextStr: "DCT",
        ManufacturerSpecifications: [{ name: "VW", value: "G 052 182" }],
        ValueText: "6.2",
        ADQuantityTextStr: "litre",
        TransmissionCode: "DQ250",
        TransmissionType: "DSG",
      }],
    },
  }, "TecAlliance TecRMI");

  assert.equal(result.length, 1);
  assert.equal(result[0]?.system, "transmission");
  assert.equal(result[0]?.transmissionType, "automatic");
  assert.equal(result[0]?.variantCode, "DQ250");
  assert.equal(result[0]?.capacity, "6,2 л");
  assert.deepEqual(result[0]?.approvals, ["VW G 052 182"]);
});

test("infers a manual gearbox code and normalizes litre ranges", () => {
  const [result] = normalizeOilSpecifications([{
    component: "Manual gearbox MQ200 5/1",
    viscosity: "75W-90",
    standards: "API GL-4; VW 501 50",
    capacity: "1.8-2.0 L",
  }], "Licensed provider");

  assert.equal(result?.system, "transmission");
  assert.equal(result?.transmissionType, "manual");
  assert.equal(result?.variantCode, "MQ200");
  assert.equal(result?.capacity, "1,8-2 л");
  assert.deepEqual(result?.approvals, []);
  assert.deepEqual(result?.referenceProducts?.[0]?.standards, ["API GL-4", "VW 501 50"]);
});

test("keeps generic product standards as references and never as vehicle requirements", () => {
  const [specification] = normalizeOilSpecifications([{
    component: "Engine oil",
    viscosity: "5W-30",
    productName: "Recommended brand oil",
    standards: ["ACEA C3", "MB 229.51"],
    capacity: "5 L",
  }], "Licensed provider");

  assert.deepEqual(specification?.approvals, []);
  assert.deepEqual(specification?.referenceProducts, [{
    code: "",
    name: "Recommended brand oil",
    viscosity: "5W-30",
    standards: ["ACEA C3", "MB 229.51"],
    sourceUrl: undefined,
  }]);
  const matches = matchCatalogOils(specification ? [specification] : [], [{
    id: 31,
    name: "Warehouse 5W-30",
    viscosity: "5W-30",
    approvals: "ACEA C3 · MB 229.51",
    pricePerLiterTiyn: 1,
  }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("does not leak coolant, steering or differential fluids into engine/gearbox choices", () => {
  const result = normalizeOilSpecifications({ fluids: [
    { fluidType: "Engine oil", viscosity: "0W-20", capacity: "4 L" },
    { fluidType: "Coolant", viscosity: "G12", capacity: "7 L" },
    { fluidType: "Power steering fluid", viscosity: "ATF", capacity: "1 L" },
    { fluidType: "Rear differential", viscosity: "75W-90", capacity: "1 litre" },
  ] }, "Licensed provider");

  assert.equal(result.length, 1);
  assert.equal(result[0]?.system, "engine");
});

test("normalizes capacity objects and millilitre ranges", () => {
  const [result] = normalizeOilSpecifications([{
    system: "transmission",
    component: "CVT transmission",
    grade: "CVT",
    capacity: { min: "3500", max: "4200", unit: "millilitres" },
  }], "Licensed provider");

  assert.equal(result?.transmissionType, "automatic");
  assert.equal(result?.variantCode, "АКПП · CVT");
  assert.equal(result?.capacity, "3,5-4,2 л");
});

test("source link survives only as http(s): AI prose instead of an address does not reach the order", () => {
  assert.equal(httpUrlOrEmpty("https://www.toyota.ru/owners/manuals"), "https://www.toyota.ru/owners/manuals");
  assert.equal(httpUrlOrEmpty("  http://example.com/a?b=1 "), "http://example.com/a?b=1");
  assert.equal(httpUrlOrEmpty("руководство по эксплуатации Toyota"), "");
  assert.equal(httpUrlOrEmpty("www.toyota.ru/manuals"), "");
  assert.equal(httpUrlOrEmpty("ftp://files.example.com/manual.pdf"), "");
  assert.equal(httpUrlOrEmpty("https://a b"), "");
  assert.equal(httpUrlOrEmpty(undefined), "");
  assert.equal(httpUrlOrEmpty("https://example.com/" + "x".repeat(600)), "");
  const [spec] = normalizeOilSpecifications({ engineOil: { viscosity: "5W-30", capacity: "4.2 l", approvals: ["API SN"], sourceUrl: "ссылка" } }, "engine");
  assert.equal(spec?.sourceUrl, undefined);
});
