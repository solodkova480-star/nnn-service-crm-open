import assert from "node:assert/strict";
import test from "node:test";
import { approvalMatches, matchCatalogOils } from "../src/lib/oil-catalog-match.ts";
import { filterApplicationsByWmi } from "../src/lib/vehicle-identity.ts";

test("подбирает современное 5W-30 API SP/ILSAC для Corolla с требованием API SJ", () => {
  const matches = matchCatalogOils([{
    component: "Масло двигателя",
    system: "engine",
    viscosity: "SAE 5W-30",
    approvals: ["API SJ Energy Conserving", "ILSAC"],
    capacity: "3,7 л",
    note: "",
    source: "Toyota",
  }], [{
    id: 2,
    name: "United Oil GOLD 5W-30",
    viscosity: "5W-30",
    approvals: "API SP · ILSAC GF-6 · ACEA C3",
    pricePerLiterTiyn: 370000,
  }]);

  assert.equal(matches[0]?.confidence, "confirmed");
});

test("не подтверждает для Corolla масло API SP без ILSAC или Energy Conserving", () => {
  const matches = matchCatalogOils([{
    component: "Масло двигателя", system: "engine", viscosity: "SAE 5W-30",
    approvals: ["API SJ Energy Conserving", "ILSAC"], capacity: "3,7 л", note: "", source: "Toyota",
  }], [{ id: 1, name: "5W-30 C3", viscosity: "5W-30", approvals: "API SP · ACEA C3", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("не выдаёт стандарты рекомендованного продукта RAVENOL за требование автомобиля", () => {
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "0W-30 / 5W-30", approvals: [], capacity: "9 л", note: "", source: "RAVENOL Oil Finder",
    referenceProducts: [{ code: "1111118", name: "RAVENOL HCL SAE 5W-30", viscosity: "5W-30", standards: ["ACEA A3/B4", "API SN", "MB -Freigabe 229.5"] }],
  }], [{ id: 11, name: "Складское 5W-30", viscosity: "5W-30", approvals: "API SP · MB 229.5", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("не путает близкие OEM-допуски MB 229.5 и MB 229.51", () => {
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-30", approvals: ["MB 229.51"], capacity: "5 л", note: "", source: "OEM",
  }], [{ id: 12, name: "MB 229.5 oil", viscosity: "5W-30", approvals: "ACEA A3/B4 · MB 229.5", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("считает MB-Approval и MB-Freigabe каноническим MB-допуском", () => {
  const approved = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-40",
    approvals: ["MB-Approval 229.5"], capacity: "8 л", note: "", source: "OEM",
  }], [{ id: 13, name: "MB oil", viscosity: "5W-40", approvals: "MB-Freigabe 229.5", pricePerLiterTiyn: 1 }]);
  assert.equal(approved[0]?.confidence, "confirmed");

  const wrongSuffix = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-40",
    approvals: ["MB-Approval 229.5"], capacity: "8 л", note: "", source: "OEM",
  }], [{ id: 14, name: "Different MB oil", viscosity: "5W-40", approvals: "MB 229.51", pricePerLiterTiyn: 1 }]);
  assert.equal(wrongSuffix[0]?.confidence, "viscosity_only");
});

test("не подтверждает GL-4 только по PDS эталонного продукта RAVENOL", () => {
  const matches = matchCatalogOils([{
    component: "Transaxle, manual", system: "transmission", transmissionType: "manual", variantCode: "C64 6/1",
    viscosity: "75W-90 / 75W-85", approvals: [], capacity: "2,3 л", note: "", source: "RAVENOL Oil Finder",
    referenceProducts: [{ code: "1222101", name: "RAVENOL TSG SAE 75W-90", viscosity: "75W-90", standards: ["API GL-4", "VW 501 50"] }],
  }], [{ id: 5, name: "United Oil GL-4", viscosity: "75W-90", approvals: "API GL-4", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("не предлагает обычный ATF для вариатора Subaru CVT", () => {
  const matches = matchCatalogOils([{
    component: "Transaxle, CVT", system: "transmission", transmissionType: "automatic", variantCode: "TR580",
    viscosity: "CVT", approvals: [], capacity: "11-11,9 л", note: "", source: "RAVENOL Oil Finder",
    referenceProducts: [{ code: "1211110", name: "RAVENOL ATF CVT Fluid", viscosity: "CVT", standards: ["Subaru CVT Lineartronic II K0425Y0711"] }],
  }], [{ id: 6, name: "United Oil ATF DIII Mercon", viscosity: "ATF", approvals: "DEXRON III · MERCON", pricePerLiterTiyn: 1 }]);
  assert.deepEqual(matches, []);
});

test("предлагает только явно обозначенную CVT-жидкость, но не подтверждает без требования автомобиля", () => {
  const matches = matchCatalogOils([{
    component: "Transaxle, CVT", system: "transmission", transmissionType: "automatic", variantCode: "TR580",
    viscosity: "CVT", approvals: [], capacity: "11-11,9 л", note: "", source: "RAVENOL Oil Finder",
    referenceProducts: [{ code: "1211110", name: "RAVENOL ATF CVT Fluid", viscosity: "CVT", standards: ["Subaru CVT Lineartronic II K0425Y0711"] }],
  }], [{ id: 9, name: "United Oil CVT Fluid", viscosity: "ATF", approvals: "Subaru CVT Lineartronic II K0425Y0711", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("не смешивает результат Toyota с Nissan по WMI", () => {
  const applications = [{
    make: "TOYOTA", model: "Corolla", yearRange: "2002", engineVolumeCc: 1800, engineCode: "1ZZ-FE", bodyCode: "ZZE130L",
    filters: { oil: [], air: [], fuel: [], cabin: [], transmission: [] },
  }, {
    make: "NISSAN", model: "Almera", yearRange: "1998", engineVolumeCc: 1600, engineCode: "GA16DE", bodyCode: "N15",
    filters: { oil: [], air: [], fuel: [], cabin: [], transmission: [] },
  }];

  const filtered = filterApplicationsByWmi(applications, { makes: ["NISSAN", "INFINITI", "DATSUN"], manufacturer: "Nissan" });
  assert.deepEqual(filtered.map((item) => item.make), ["NISSAN"]);
});

test("подтверждает более новый дизельный API CK-4 вместо требуемого CI-4", () => {
  const matches = matchCatalogOils([{
    component: "Дизельный двигатель", system: "engine", viscosity: "5W-40",
    approvals: ["API CI-4"], capacity: "7 л", note: "", source: "OEM",
  }], [{ id: 20, name: "Diesel 5W-40", viscosity: "5W-40", approvals: "API CK-4", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "confirmed");
});

test("не считает узкий ILSAC GF-6B заменой обычному GF-5", () => {
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "0W-16",
    approvals: ["ILSAC GF-5"], capacity: "4 л", note: "", source: "OEM",
  }], [{ id: 21, name: "0W-16 GF-6B", viscosity: "0W-16", approvals: "ILSAC GF-6B", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("не предлагает мотоциклетное и грузовое масло легковому двигателю", () => {
  const specification = [{
    component: "Двигатель",
    system: "engine" as const,
    viscosity: "10W-40",
    approvals: ["API SL"],
    capacity: "4 л",
    note: "",
    source: "OEM",
  }];
  const products = [
    { id: 101, name: "United Oil 4T MX Ultra 10W-40", viscosity: "10W-40", approvals: "API SL; JASO MA2; для мотоциклов", pricePerLiterTiyn: 1 },
    { id: 102, name: "United Oil HUDRO 600 Plus 10W-40", viscosity: "10W-40", approvals: "API CI-4/SL; Cummins; Mack", pricePerLiterTiyn: 1 },
    { id: 103, name: "United Oil XTG PLUS 10W-40", viscosity: "10W-40", approvals: "API SP/SN/CF", pricePerLiterTiyn: 1 },
  ];
  assert.deepEqual(matchCatalogOils(specification, products).map((item) => item.id), [103]);
});

test("требует совпадения разных семейств допусков, а не любого одного", () => {
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-30",
    approvals: ["ACEA C3", "BMW LL-04"], capacity: "6 л", note: "", source: "OEM",
  }], [{ id: 22, name: "Only ACEA", viscosity: "5W-30", approvals: "ACEA C3 · MB 229.51", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("не подтверждает продукт при совпадении только второго из двух обязательных семейств", () => {
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-30",
    approvals: ["ACEA C3", "BMW LL-04"], capacity: "6 л", note: "", source: "OEM",
  }], [{ id: 24, name: "Only BMW", viscosity: "5W-30", approvals: "BMW LL-04 · API SP", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("считает синонимы одного OEM-допуска альтернативами", () => {
  const matches = matchCatalogOils([{
    component: "АКПП", system: "transmission", viscosity: "ATF",
    approvals: ["Honda ATF-Z1", "Honda Z1"], capacity: "2,9 л", note: "", source: "OEM",
  }], [{ id: 23, name: "Honda compatible ATF", viscosity: "ATF", approvals: "Honda Z1", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "confirmed");
});

test("родственные допуски через косую черту читаются как отдельные", () => {
  // Так их пишут все каталоги: «VW 502.00/505.00» — это два допуска, а не один
  // код. Пока строка сравнивалась целиком, машина с требованием VW 502.00
  // получала «допуск нужно подтвердить» на масле, у которого он есть.
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-40",
    approvals: ["VW 502.00"], capacity: "5 л", note: "", source: "OEM",
  }], [{ id: 31, name: "Kroon-Oil Emperol 5W-40", viscosity: "5W-40",
    approvals: "API SP/CF; ACEA A3/B4; MB 229.5/229.3/226.5; VW 502.00/505.00", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "confirmed");
});

test("перечисление через косую черту не выдумывает чужих допусков", () => {
  // Требование MB 229.51 не должно удовлетворяться строкой MB 229.5/229.3:
  // 229.5 и 229.51 — разные одобрения, и путать их нельзя.
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-40",
    approvals: ["MB 229.51"], capacity: "5 л", note: "", source: "OEM",
  }], [{ id: 32, name: "Full SAPS", viscosity: "5W-40",
    approvals: "ACEA A3/B4; MB 229.5/229.3/226.5", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "viscosity_only");
});

test("ACEA C2/C3 покрывает требование ACEA C3", () => {
  const matches = matchCatalogOils([{
    component: "Двигатель", system: "engine", viscosity: "5W-30",
    approvals: ["ACEA C3"], capacity: "5 л", note: "", source: "OEM",
  }], [{ id: 33, name: "Mid SAPS", viscosity: "5W-30", approvals: "API SQ; ACEA C2/C3", pricePerLiterTiyn: 1 }]);
  assert.equal(matches[0]?.confidence, "confirmed");
});

test("approvalMatches: ручной подбор — 5W-40 с API SP/ACEA A3/B4 проходит по допускам к требованию API SN, а масло без допуска нет", () => {
  // Клиент с расходом масла просит 5W-40 вместо штатного 5W-30: вязкость
  // другая, но допуск производителя (API SN) у масла API SP сходится.
  assert.equal(approvalMatches(["API SN"], "API SP · ACEA A3/B4 · MB 229.5"), true);
  assert.equal(approvalMatches(["API SN", "ILSAC GF-5"], "API SP · ILSAC GF-6A"), true);
  // Требования из разных семейств накопительные: без ILSAC — не подходит.
  assert.equal(approvalMatches(["API SN", "ILSAC GF-5"], "API SP · ACEA A3/B4"), false);
  assert.equal(approvalMatches(["VW 504 00"], "API SN · ACEA C3"), false);
  assert.equal(approvalMatches(["VW 504 00"], "VW 504.00/507.00 · ACEA C3"), true);
});

test("допуски «как на канистре»: SN/CF, SP/GF-6A, A3/B4, C3 без слов API/ILSAC/ACEA читаются как допуски", async () => {
  const { canonicalizeApprovals } = await import("../src/lib/oil-catalog-match.ts");
  assert.equal(canonicalizeApprovals("SN/CF"), "API SN/CF");
  assert.equal(canonicalizeApprovals("SP/GF-6A"), "API SP; ILSAC GF-6A");
  assert.equal(canonicalizeApprovals("A3/B4"), "ACEA A3/B4");
  assert.equal(canonicalizeApprovals("MB 229.5 / C3"), "MB 229.5 / ACEA C3");
  assert.equal(canonicalizeApprovals("ACEA E6/E9"), "ACEA E6/E9", "уже подписанный список не переписывается");
  assert.equal(canonicalizeApprovals("Porsche C30"), "Porsche C30", "«C30» — код Porsche, не ACEA C3");
  assert.equal(canonicalizeApprovals("Ford WSS-M2C913-D"), "Ford WSS-M2C913-D");
  assert.equal(approvalMatches(["API SN"], "SN/CF"), true, "накладная United: «API SN/CF» приход записал как «SN/CF»");
  assert.equal(approvalMatches(["API SN", "ILSAC GF-5"], "SP/GF-6A"), true, "CWORKS «SP/GF-6A» покрывает SN и GF-5");
  assert.equal(approvalMatches(["ACEA C3"], "MB 229.51 / C3"), true);
  assert.equal(approvalMatches(["ACEA C3"], "Porsche C30"), false);
  assert.equal(approvalMatches(["API CF"], "SN / CF"), true);
  assert.equal(approvalMatches(["ACEA A3/B4"], "A3/B4; MB 229.3"), true);
});
