import assert from "node:assert/strict";
import { test } from "node:test";
import { detectEngineAspiration } from "../src/lib/engine-aspiration.ts";

test("поле Turbo от NHTSA даёт высокую уверенность", () => {
  const result = detectEngineAspiration({ nhtsaTurbo: "Yes" });
  assert.equal(result.aspiration, "turbocharged");
  assert.equal(result.confidence, "high");
});

test("известные турбо-коды двигателей распознаются", () => {
  for (const code of ["N55B30", "B58B30", "EA888", "8AR-FTS", "G4KH", "L15B7", "CZPA"]) {
    const result = detectEngineAspiration({ engineCodes: [code] });
    assert.equal(result.aspiration, "turbocharged", `код ${code} должен быть турбо`);
  }
});

test("известные атмосферные коды распознаются", () => {
  for (const code of ["2AR-FE", "1ZZ-FE", "N52B30", "K24A", "MR20DE", "FB25", "VQ35DE", "G4FC"]) {
    const result = detectEngineAspiration({ engineCodes: [code] });
    assert.equal(result.aspiration, "naturally_aspirated", `код ${code} должен быть атмо`);
  }
});

test("маркетинговые обозначения TSI/T-GDI/EcoBoost дают среднюю уверенность", () => {
  for (const trim of ["1.4 TSI", "Kona 1.6 T-GDI", "Mustang 2.3 EcoBoost", "X5 xDrive 2.0T"]) {
    const result = detectEngineAspiration({ trim });
    assert.equal(result.aspiration, "turbocharged", `комплектация ${trim}`);
    assert.equal(result.confidence, "medium");
  }
});

test("современный дизель считается турбированным", () => {
  const result = detectEngineAspiration({ fuelType: "diesel", year: "2015" });
  assert.equal(result.aspiration, "turbocharged");
});

test("без данных честно возвращает unknown", () => {
  const result = detectEngineAspiration({});
  assert.equal(result.aspiration, "unknown");
  assert.equal(result.confidence, "low");
});

test("заводские схемы кодов: Toyota -FTS/-FSE, Nissan DET/DE, Renault t, Opel NET/XER, Changan ZQ", () => {
  const turbo = ["1UR-FSE", "VQ35DE", "K4M", "A16XER", "JL478QEE", "4G64", "SQRE4G16", "GW4G15"];
  for (const code of turbo) {
    assert.equal(detectEngineAspiration({ engineCodes: [code] }).aspiration, "naturally_aspirated", `код ${code} должен быть атмо`);
  }
  for (const code of ["2JZ-GTE", "1KD-FTV", "V35A-FTS", "VR30DDTT", "KR20DDET", "H5FT", "A14NET", "JL476ZQ", "SQRE4T15C", "GW4C20", "4B11T", "476ZQA"]) {
    assert.equal(detectEngineAspiration({ engineCodes: [code] }).aspiration, "turbocharged", `код ${code} должен быть турбо`);
  }
});

test("код мотора вытаскивается из имени модификации справочника масла", () => {
  const result = detectEngineAspiration({ make: "Lexus", model: "LS", trim: "LS 460 4.6 V8 (1UR-FSE) 2006-2012", year: "2007" });
  assert.equal(result.aspiration, "naturally_aspirated");
  assert.equal(result.confidence, "high");
  const turbo = detectEngineAspiration({ make: "Toyota", model: "Camry", trim: "Camry 2.4 T (T24A-FTS) 2024-", year: "2024" });
  assert.equal(turbo.aspiration, "turbocharged");
});

test("удельная мощность отличает наддув от атмосферника", () => {
  assert.equal(detectEngineAspiration({ make: "Volkswagen", model: "Tiguan", engineDisplacementCc: 1984, enginePowerKw: 162 }).aspiration, "turbocharged");
  assert.equal(detectEngineAspiration({ make: "Lexus", model: "LS", engineDisplacementCc: 4608, enginePowerKw: 280, year: "2007" }).aspiration, "naturally_aspirated");
  // Спорная зона 60–78 кВт/л решается эпохой марки, а не удельной мощностью.
  const ambiguous = detectEngineAspiration({ make: "Mercedes-Benz", model: "E-Class", engineDisplacementCc: 3498, enginePowerKw: 225, year: "2012" });
  assert.equal(ambiguous.aspiration, "unknown");
});

test("эпоха марки: Lexus 2007 без турбо-маркера — атмосферник, Supra — исключение", () => {
  const ls = detectEngineAspiration({ make: "Lexus", model: "LS 460", year: "2007", engineDisplacementCc: 4600 });
  assert.equal(ls.aspiration, "naturally_aspirated");
  assert.equal(ls.confidence, "medium");
  assert.equal(detectEngineAspiration({ make: "Toyota", model: "Supra", year: "1996" }).aspiration, "unknown");
  assert.equal(detectEngineAspiration({ make: "Lada", model: "Vesta", year: "2022" }).aspiration, "naturally_aspirated");
  assert.equal(detectEngineAspiration({ make: "Toyota", model: "Camry", year: "2024", engineDisplacementCc: 2400 }).aspiration, "unknown");
});

test("дизель с 1995 года считается турбированным", () => {
  assert.equal(detectEngineAspiration({ fuelType: "diesel", year: "1998" }).aspiration, "turbocharged");
});

test("коды VW/Audi и Hyundai Smartstream: TSI/T-GDI — турбо, MPI/GDi — атмо", () => {
  for (const code of ["CAXA", "CJZA", "CZDA", "DADA", "CJSA", "CCZA", "CJXC", "DNKA", "BWA", "CAYC", "CLHA", "G4FP", "G4KP", "G3LF", "G4FT"]) {
    assert.equal(detectEngineAspiration({ engineCodes: [code] }).aspiration, "turbocharged", `код ${code} должен быть турбо`);
  }
  for (const code of ["BSE", "CFNA", "CWVA", "CHYA", "CGGB", "BLR", "CBTA", "G4FM", "G4NL", "G4KN", "G4FC"]) {
    assert.equal(detectEngineAspiration({ engineCodes: [code] }).aspiration, "naturally_aspirated", `код ${code} должен быть атмо`);
  }
});

test("Renault 1.3 TCe турбированный, хотя каталог обрезал суффикс кода", () => {
  // Завод пишет мотор как H5Ht, каталоги отдают «H5H 460». Прежнее правило
  // «код без t — атмосферный» уверенно записывало 150-сильный турбомотор
  // Duster в атмосферные.
  const result = detectEngineAspiration({
    engineCodes: ["H5H"],
    make: "Renault",
    model: "Duster",
    year: "2021",
    engineDisplacementCc: "1332",
    enginePowerKw: "110",
    fuelType: "gasoline",
  });
  assert.equal(result.aspiration, "turbocharged");
});

test("атмосферный Renault остаётся атмосферным", () => {
  // H4M 1.6 SCe: 84 кВт с 1598 см³ — 53 кВт/л, наддувом тут и не пахнет.
  const result = detectEngineAspiration({
    engineCodes: ["H4M"],
    make: "Renault",
    model: "Duster",
    year: "2021",
    engineDisplacementCc: "1598",
    enginePowerKw: "84",
    fuelType: "gasoline",
  });
  assert.equal(result.aspiration, "naturally_aspirated");
});

test("код без суффикса и без данных о мощности не выдумывает наддув", () => {
  const result = detectEngineAspiration({
    engineCodes: ["K4M"],
    make: "Renault",
    model: "Logan",
    fuelType: "gasoline",
  });
  assert.equal(result.aspiration, "naturally_aspirated");
});

/**
 * Приёмщику полезнее «атмосферный, предположительно», чем «не определён»:
 * от типа двигателя зависит совет по вязкости при большом пробеге. Но
 * догадка допустима только там, где ошибиться почти нельзя.
 */
test("крупный японский или корейский мотор без турбо-маркера считается атмосферным", () => {
  const rav4 = detectEngineAspiration({ make: "Toyota", model: "RAV4", year: "2020", engineDisplacementCc: 1987 });
  assert.equal(rav4.aspiration, "naturally_aspirated");
  assert.equal(rav4.confidence, "low");
  assert.equal(detectEngineAspiration({ make: "Lexus", model: "RX 350", year: "2018", engineDisplacementCc: 3456 }).aspiration, "naturally_aspirated");
  assert.equal(detectEngineAspiration({ make: "Kia", model: "Sportage", year: "2020", engineDisplacementCc: 1999 }).aspiration, "naturally_aspirated");
});

test("догадка молчит там, где наддув вероятен", () => {
  // Свежие машины: с начала двадцатых наддув ставят и на средние объёмы.
  assert.equal(detectEngineAspiration({ make: "Toyota", model: "Camry", year: "2024", engineDisplacementCc: 2400 }).aspiration, "unknown");
  // Малый объём — вотчина турбомоторов, догадка сюда не лезет.
  assert.equal(detectEngineAspiration({ make: "Hyundai", model: "Creta", year: "2021", engineDisplacementCc: 1591 }).aspiration, "unknown");
  // Турбо-маркер в обозначении важнее любой догадки.
  assert.equal(detectEngineAspiration({ make: "Kia", model: "Sportage", year: "2020", engineDisplacementCc: 1999, trim: "2.0 T-GDI" }).aspiration, "turbocharged");
  // Немецкие премиум-марки идут по своему правилу: у них с середины десятых
  // бензиновые моторы с наддувом, и E 200 2016 года — как раз такой.
  const mercedes = detectEngineAspiration({ make: "Mercedes-Benz", model: "E 200", year: "2016", engineDisplacementCc: 1991 });
  assert.equal(mercedes.aspiration, "turbocharged");
  assert.equal(mercedes.confidence, "low");
  // До этой эпохи догадка молчит: атмосферных моторов у них тогда хватало.
  assert.equal(detectEngineAspiration({ make: "BMW", model: "3", year: "2008", engineDisplacementCc: 2996 }).aspiration, "unknown");
});

/**
 * Спорная зона удельной мощности 60–78 кВт/л: у европейских марок малые
 * бензиновые моторы там давно все с наддувом, а крупные атмосферники выдают
 * ровно столько же — поэтому правило ограничено литражом.
 */
test("европейский малый мотор в спорной зоне считается турбированным", () => {
  const tiguan = detectEngineAspiration({ make: "Volkswagen", model: "Tiguan", year: "2019", engineDisplacementCc: 1984, enginePowerKw: 132 });
  assert.equal(tiguan.aspiration, "turbocharged");
  assert.equal(tiguan.confidence, "low");
  assert.equal(detectEngineAspiration({ make: "Ford", model: "Focus", year: "2018", engineDisplacementCc: 1498, enginePowerKw: 110 }).aspiration, "turbocharged");
  assert.equal(detectEngineAspiration({ make: "Opel", model: "Insignia", year: "2017", engineDisplacementCc: 1598, enginePowerKw: 100 }).aspiration, "turbocharged");
  assert.equal(detectEngineAspiration({ make: "Alfa Romeo", model: "Giulia", year: "2018", engineDisplacementCc: 1995, enginePowerKw: 147 }).aspiration, "turbocharged");
});

test("крупный мотор под это правило не попадает, а слабый остаётся атмосферным", () => {
  // Mercedes M276 3.5 V6 выдаёт те же 64 кВт/л и при этом атмосферный.
  assert.notEqual(detectEngineAspiration({ make: "Mercedes-Benz", model: "ML 350", year: "2012", engineDisplacementCc: 3498, enginePowerKw: 225 }).aspiration, "turbocharged");
  // VW Polo 1.6 MPI российской сборки — 41 кВт/л, обычный атмосферник.
  assert.equal(detectEngineAspiration({ make: "Volkswagen", model: "Polo", year: "2019", engineDisplacementCc: 1598, enginePowerKw: 66 }).aspiration, "naturally_aspirated");
});

test("код M276 читается как атмосферный, а соседние по ряду — как турбо", () => {
  assert.equal(detectEngineAspiration({ engineCodes: ["M276"] }).aspiration, "naturally_aspirated");
  assert.equal(detectEngineAspiration({ engineCodes: ["M274"] }).aspiration, "turbocharged");
  assert.equal(detectEngineAspiration({ engineCodes: ["M278"] }).aspiration, "turbocharged");
});

test("Pajero Junior 4A31 по коду — атмосферный, а 4A30 по коду не решается", () => {
  // 4A31 раньше выбрасывался из-за объёма Toyota 4A-FE и тип впуска
  // угадывался по эпохе марки «предположительно».
  const junior = detectEngineAspiration({ engineCodes: ["4A31"], make: "MITSUBISHI", model: "PAJERO JR", year: "1996", engineDisplacementCc: "1090", enginePowerKw: "36", fuelType: "gasoline" });
  assert.equal(junior.aspiration, "naturally_aspirated");
  assert.equal(junior.confidence, "high");
  assert.match(junior.reason, /4A31/);
  // Pajero Mini H58A: 4A30 бывает и атмо, и турбо под одним кодом — уверенного
  // ответа по коду быть не должно.
  const mini = detectEngineAspiration({ engineCodes: ["4A30"], make: "MITSUBISHI", model: "PAJERO MINI", year: "2005", engineDisplacementCc: "659", enginePowerKw: "47", fuelType: "gasoline" });
  assert.notEqual(mini.confidence, "high");
});
