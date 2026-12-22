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

const {
  WIX_FILTER_SOURCE,
  evaluateWixApplication,
  parseWixApplications,
  parseWixFilterPage,
  parseWixMakes,
  rankWixMakes,
  rankWixModels,
  selectWixApplications,
  wixIdentityCodes,
} = await import("../src/lib/wix-filter.server.ts");

const submodelLink = (params: Record<string, string>) => {
  const query = new URLSearchParams({
    action: "showSubmodelFilters",
    vehicleType: "cars",
    ...params,
  }).toString().replaceAll("&", "&amp;");
  return `<div class="tr" onclick="document.location='/en/catalogue-frame-nobtn?${query}'"></div>`;
};

test("reads WIX makes and resolves Chinese/CIS aliases without a fuzzy random match", () => {
  const makes = parseWixMakes(JSON.stringify([
    { make: "GWM (GREAT WALL)" },
    { make: "CHERY" },
    { make: "LADA (SHIGULI)" },
    { make: "VOLGA / GAZ" },
    { make: "CHEVROLET" },
    { make: "HYUNDAI" },
    { make: "MITSUBISHI" },
    { make: "VW (VOLKSWAGEN)" },
  ]));

  assert.equal(rankWixMakes(makes, "Great Wall")[0]?.value, "GWM (GREAT WALL)");
  assert.equal(rankWixMakes(makes, "ЛАДА")[0]?.value, "LADA (SHIGULI)");
  assert.equal(rankWixMakes(makes, "ГАЗ")[0]?.value, "VOLGA / GAZ");
  assert.equal(rankWixMakes(makes, "ШЕВРОЛЕ")[0]?.value, "CHEVROLET");
  assert.equal(rankWixMakes(makes, "ХЮНДАЙ")[0]?.value, "HYUNDAI");
  assert.equal(rankWixMakes(makes, "МИТСУБИСИ")[0]?.value, "MITSUBISHI");
  assert.equal(rankWixMakes(makes, "VOLKSWAKEN")[0]?.value, "VW (VOLKSWAGEN)");
  assert.equal(rankWixMakes(makes, "VOLKSVAGEN")[0]?.value, "VW (VOLKSWAGEN)");
  assert.equal(rankWixMakes(makes, "MITSHUBISHI")[0]?.value, "MITSUBISHI");
  assert.equal(rankWixMakes(makes, "MITSHUBISI")[0]?.value, "MITSUBISHI");
  assert.deepEqual(rankWixMakes(makes, "BMW"), []);
});

test("uses catalogue generation years when ranking a Chinese model", () => {
  const ranked = rankWixModels([
    "Tiggo 7 I | 16-22",
    "Tiggo 7 II | 20-",
    "Tiggo 8 | 18-",
  ], { model: "Tiggo 7", year: "2018" });

  assert.equal(ranked[0]?.value, "Tiggo 7 I | 16-22");
  assert.equal(ranked.some((item) => item.value === "Tiggo 7 II | 20-"), false);
  assert.equal(ranked.some((item) => item.value === "Tiggo 8 | 18-"), false);
});

test("ranks localized VW and Mercedes model names by family and generation year", () => {
  const jetta = rankWixModels([
    "Jetta III (1K2) | 05-10",
    "Jetta IV (162) | 10-",
  ], { model: "Джетта", year: "2012" });
  const mercedes = rankWixModels([
    "GL-Klasse (X164) | 06-12",
    "GL-Klasse (X166) | 12-16",
  ], { model: "GL500", year: "2010" });

  assert.equal(jetta[0]?.value, "Jetta IV (162) | 10-");
  assert.equal(mercedes[0]?.value, "GL-Klasse (X164) | 06-12");
});

const subaruApplicationsHtml = [
  submodelLink({
    vehicleMake: "SUBARU",
    vehicleModel: "Outback III | 09-",
    vehicleSubmodel: "2.5 CNG",
    prodFrom: "06/2014",
    prodTo: "12/2014",
    hp: "173",
    cc: "2498",
    kw: "127",
    engType: "FB25B",
  }),
  submodelLink({
    vehicleMake: "SUBARU",
    vehicleModel: "Outback III | 09-",
    vehicleSubmodel: "2.5i",
    prodFrom: "01/2013",
    prodTo: "12/2014",
    hp: "173",
    cc: "2498",
    kw: "127",
    engType: "FB25B",
  }),
].join("\n");

test("selects the Subaru Outback FB25B gasoline application, not the same-code CNG row", () => {
  const applications = parseWixApplications(subaruApplicationsHtml);
  const selection = selectWixApplications(applications, {
    make: "SUBARU",
    model: "Outback",
    year: "2014",
    engineCodes: ["FB25B"],
    engineDisplacementCc: "2498",
    enginePowerKw: "127",
    fuelType: "gasoline",
  });

  assert.equal(applications.length, 2);
  assert.equal(selection.applications.length, 1);
  assert.equal(selection.applications[0]?.submodel, "2.5i");
  assert.equal(selection.confidence, "exact");
  assert.match(selection.applications[0]?.url ?? "", /action=showSubmodelFilters/);
});

test("matches one requested VW engine code inside a multi-code WIX application", () => {
  const html = [
    submodelLink({
      vehicleMake: "VW (VOLKSWAGEN)",
      vehicleModel: "Jetta IV (162) | 10-",
      vehicleSubmodel: "1.2 TSI (162)",
      prodFrom: "01/2011",
      hp: "105",
      cc: "1198",
      kw: "77",
      engType: "CBZB, CYVD",
    }),
    submodelLink({
      vehicleMake: "VW (VOLKSWAGEN)",
      vehicleModel: "Jetta IV (162) | 10-",
      vehicleSubmodel: "1.6 TDI (162)",
      prodFrom: "01/2011",
      prodTo: "07/2015",
      hp: "105",
      cc: "1598",
      kw: "77",
      engType: "CAYC",
    }),
  ].join("\n");
  const query = {
    make: "VOLKSWAGEN",
    model: "JETTA",
    year: "2010",
    trim: "1.2 TSI",
    engineCodes: ["CBZB"],
    engineDisplacementCc: "1197",
    enginePowerKw: "77",
    fuelType: "gasoline" as const,
  };
  const applications = parseWixApplications(html);
  const evaluation = evaluateWixApplication(applications[0], query);
  const selection = selectWixApplications(applications, query);
  const weakBoundarySelection = selectWixApplications(applications, {
    year: "2010",
    engineDisplacementCc: "1197",
  });

  assert.deepEqual(wixIdentityCodes("CBZB, CYVD"), ["CBZB", "CYVD"]);
  assert.deepEqual(wixIdentityCodes("10FDOX (Fox) / M1DA, M1DC"), ["10FDOX", "M1DA", "M1DC"]);
  assert.equal(evaluation.engineMatch, true);
  assert.equal(evaluation.yearBoundaryMatch, true);
  assert.equal(evaluation.hardRejected, false);
  assert.equal(selection.applications[0]?.engineCode, "CBZB, CYVD");
  assert.equal(selection.confidence, "exact");
  assert.deepEqual(weakBoundarySelection.applications, []);
});

test("selects an exact Corolla powertrain across overlapping generic and generation rows", () => {
  const html = [
    submodelLink({
      vehicleMake: "TOYOTA",
      vehicleModel: "Corolla | 07-14",
      vehicleSubmodel: "1.8",
      prodFrom: "01/2007",
      prodTo: "12/2014",
      hp: "132",
      cc: "1798",
      kw: "97",
      engType: "2ZR-FE",
    }),
    submodelLink({
      vehicleMake: "TOYOTA",
      vehicleModel: "Corolla XI (E18) | 13-",
      vehicleSubmodel: "1.6 VVT-i",
      prodFrom: "06/2013",
      prodTo: "12/2018",
      hp: "122",
      cc: "1598",
      kw: "90",
      engType: "1ZR-FE",
    }),
  ].join("\n");
  const selection = selectWixApplications(parseWixApplications(html), {
    make: "TOYOTA",
    model: "Corolla",
    year: "2014",
    trim: "1.6 VVT-i",
    engineCodes: ["1ZR-FE"],
    engineDisplacementCc: "1598",
    enginePowerKw: "90",
    fuelType: "gasoline",
  });

  assert.equal(selection.applications.length, 1);
  assert.equal(selection.applications[0]?.model, "Corolla XI (E18) | 13-");
  assert.equal(selection.applications[0]?.engineCode, "1ZR-FE");
});

const productLink = (partNumber: string) => {
  const href = `/en/catalogue-frame-nobtn?action=showFilter&amp;vehicleMake=SUBARU&amp;vehicleModel=Outback+III+%7C+09-&amp;vehicleSubmodel=2.5i&amp;engType=FB25B&amp;partNumber=${partNumber}`;
  return `<div class="list-table-item"><p><a href="${href}">${partNumber}</a></p></div>`;
};

const subaruFiltersHtml = `
  <div class="list-table-title f-po">AIR FILTERS</div>
  ${productLink("WA9715")}
  <div class="list-table-title f-ol">OIL FILTERS</div>
  ${productLink("WL7541")}
  <div class="list-table-title f-pa">FUEL FILTERS</div>
  <div class="list-table-item"><p>&nbsp;</p></div>
  <div class="list-table-title f-ka">CABIN FILTERS</div>
  ${productLink("WP9290")}
  ${productLink("WP9291")}
  <div class="list-table-title f-sp">OTHER FILTERS</div>
  <div class="list-table-item"><p></p></div>
`;

test("maps the published Subaru filters and leaves the empty fuel section empty", () => {
  const filters = parseWixFilterPage(subaruFiltersHtml);

  assert.deepEqual(filters.air.map((item) => item.partNumber), ["WA9715"]);
  assert.deepEqual(filters.oil.map((item) => item.partNumber), ["WL7541"]);
  assert.deepEqual(filters.cabin.map((item) => item.partNumber), ["WP9290", "WP9291"]);
  assert.deepEqual(filters.fuel, []);
  assert.deepEqual(filters.transmission, []);
  assert.equal(filters.oil[0]?.source, WIX_FILTER_SOURCE);
  assert.match(filters.oil[0]?.url ?? "", /partNumber=WL7541/);
});

test("CIS fixture rejects the wrong diesel powertrain even when year and displacement are close", () => {
  const html = [
    submodelLink({
      vehicleMake: "UAZ",
      vehicleModel: "Patriot | 05-",
      vehicleSubmodel: "2.7 4x4",
      prodFrom: "01/2014",
      cc: "2693",
      kw: "99",
      engType: "ZMZ-40906",
    }),
    submodelLink({
      vehicleMake: "UAZ",
      vehicleModel: "Patriot | 05-",
      vehicleSubmodel: "2.3D 4x4",
      prodFrom: "01/2014",
      cc: "2235",
      kw: "84",
      engType: "ZSD-51432",
    }),
  ].join("\n");
  const applications = parseWixApplications(html);
  const dieselEvaluation = evaluateWixApplication(applications[1], {
    year: "2016",
    engineCodes: ["ZMZ40906"],
    engineDisplacementCc: "2693",
    fuelType: "gasoline",
  });
  const selection = selectWixApplications(applications, {
    make: "UAZ",
    model: "Patriot",
    year: "2016",
    engineCodes: ["ZMZ40906"],
    engineDisplacementCc: "2693",
    fuelType: "gasoline",
  });

  assert.equal(dieselEvaluation.hardRejected, true);
  assert.equal(selection.applications[0]?.engineCode, "ZMZ-40906");
  assert.equal(selection.confidence, "exact");
});

test("соседний мотор — не эта машина: Seltos 1.5 (1497 см³) не получает фильтры от 1.6 MPi (1591 см³)", () => {
  // Kia Seltos китайской сборки, 1497 см³ / 84 кВт. В WIX Europe у Seltos SP2
  // только 1.6 MPi (1591 см³, 89 кВт), 1.6 T-GDi и 2.0. Прежний допуск 8 %
  // считал 1.6 «точным» совпадением — менеджер купил фильтры, ни один не подошёл.
  const html = [
    submodelLink({ vehicleMake: "KIA MOTORS", vehicleModel: "Seltos (SP2, SP2I) | 19-", vehicleSubmodel: "1.6 MPi (SP2)", prodFrom: "09/2019", cc: "1591", kw: "89", engType: "G4FG" }),
    submodelLink({ vehicleMake: "KIA MOTORS", vehicleModel: "Seltos (SP2, SP2I) | 19-", vehicleSubmodel: "2.0 MPi (SP2)", prodFrom: "08/2019", cc: "1999", kw: "110", engType: "G4NH" }),
  ].join("\n");
  const applications = parseWixApplications(html);
  const evaluation = evaluateWixApplication(applications[0], { year: "2024", engineDisplacementCc: "1497", enginePowerKw: "84" });
  assert.equal(evaluation.hardRejected, true, "1591 против 1497 — другой мотор");
  const selection = selectWixApplications(applications, { make: "Kia", model: "Seltos", year: "2024", engineDisplacementCc: "1497", enginePowerKw: "84" });
  assert.deepEqual(selection.applications, [], "применимости нет — лучше пусто, чем чужие фильтры");
  // Округление литража — не соседний мотор: 1600 в документе против 1591 в каталоге проходит.
  const rounded = evaluateWixApplication(applications[0], { year: "2024", engineDisplacementCc: "1600", enginePowerKw: "89" });
  assert.equal(rounded.hardRejected, false);
  assert.equal(rounded.displacementMatch, true);
});
