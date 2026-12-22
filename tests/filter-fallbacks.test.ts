import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// `server-only` is a Next.js marker package resolved by the framework. The
// standalone Node test runner needs the same empty react-server entrypoint.
const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { enrichFilterLookupQuery, evaluateSakuraApplication, lookupFilterFallbacks, mapSakuraProducts, mergeMissingFilters, parseAsakashiBrands, parseAzumiApplications, rankAsakashiModels, selectJdaVehicleFilters } = await import("../src/lib/filter-fallbacks.server.ts");
const { lookupCuratedFilters } = await import("../src/lib/local-filter-catalog.server.ts");

test("reads JS Asakashi brands from the real catalogue select shape", () => {
  const brands = parseAsakashiBrands(`<select id="selBrand"><option value="7">BMW</option><option value="479">HAVAL</option></select>`);
  assert.deepEqual(brands, [{ id: "7", name: "BMW" }, { id: "479", name: "HAVAL" }]);
});

test("ranks the matching BMW engine variant without crossing into diesel", () => {
  const ranked = rankAsakashiModels([
    { app_model_id: "1", app_model_name: "X5 xDrive 30d" },
    { app_model_id: "2", app_model_name: "X5 xDrive 35i" },
    { app_model_id: "3", app_model_name: "X5 xDrive 50i" },
  ], { model: "X5", trim: "sDrive35i", fuelType: "gasoline" });
  assert.equal(ranked[0]?.id, "2");
  assert.equal(ranked.some((item) => item.id === "1"), false);
});

test("parses all five AZUMI filter columns", () => {
  const columns = [["Oil", "OE32053"], ["Air", "A32290"], ["Fuel", "FSP32002"], ["Cabin", "AC32007"], ["Transmission", "JT32000"]]
    .map(([type, part]) => `<div class="search-res-application__filter-type">${type}</div><ul class="search-res-application__list"><a href="/catalogue/catalogue/1" class="search-res-application__filter-link">${part}</a></ul>`).join("");
  const applications = parseAzumiApplications(`<div class="spollers__item"><button class="spollers__title">BMW » X5 xDrive 35i <span>10.13~07.18</span></button>${columns}</div>`);
  assert.deepEqual(Object.fromEntries(Object.entries(applications[0]?.filters ?? {}).map(([key, parts]) => [key, parts.map((part) => part.partNumber)])), {
    oil: ["OE32053"], air: ["A32290"], fuel: ["FSP32002"], cabin: ["AC32007"], transmission: ["JT32000"],
  });
});

const hondaUa1JdaRow = `<table><tr>
  <td>02.95 ~ 10.98</td><td>HONDA</td><td>INSPIRE2000</td><td>2000</td><td>G20A</td><td>E-UA1</td>
  <td><a href="https://jdafilter.com/detail-oil/589">T62</a></td>
  <td><a href="https://jdafilter.com/detail-air/612">WA63</a></td>
  <td><a href="https://jdafilter.com/detail-fuel/340">FT112</a></td>
  <td>--</td><td>--</td>
</tr></table>`;

test("JDA adds the published Honda UA1 fuel filter without inventing empty categories", () => {
  const filters = selectJdaVehicleFilters(hondaUa1JdaRow, {
    vin: "UA110036184",
    make: "HONDA",
    model: "INSPIRE",
    year: "1995",
    engineDisplacementCc: "2000",
    engineCodes: ["G20A"],
    bodyCodes: ["UA1"],
    fuelType: "gasoline",
  });

  assert.deepEqual(filters.oil.map((part) => part.partNumber), ["T62"]);
  assert.deepEqual(filters.air.map((part) => part.partNumber), ["WA63"]);
  assert.deepEqual(filters.fuel.map((part) => part.partNumber), ["FT112"]);
  assert.deepEqual(filters.cabin, []);
  assert.deepEqual(filters.transmission, []);
  assert.equal(filters.fuel[0]?.confidence, "exact");
});

test("JDA does not leak a fuel filter from another confirmed engine or body", () => {
  const filters = selectJdaVehicleFilters(hondaUa1JdaRow, {
    make: "HONDA",
    model: "INSPIRE",
    year: "1995",
    engineDisplacementCc: "2500",
    engineCodes: ["G25A"],
    bodyCodes: ["UA2"],
  });
  assert.deepEqual(filters.fuel, []);
});

const dieselApplication = {
  slug: "bmw-x5-diesel",
  model: { description: "X5" },
  engine_series: { description: "N57D30" },
  engine_cc: { name: "2993" },
  fuel: { name: "Diesel" },
};

test("hard rejects an explicit Sakura diesel/gasoline mismatch", () => {
  const mismatch = evaluateSakuraApplication(dieselApplication, {
    model: "X5",
    engineDisplacementCc: "2993",
    fuelType: "gasoline",
  });
  const match = evaluateSakuraApplication(dieselApplication, {
    model: "X5",
    engineDisplacementCc: "2993",
    fuelType: "diesel",
  });

  assert.equal(mismatch.fuelMismatch, true);
  assert.equal(mismatch.hardRejected, true);
  assert.equal(match.fuelMismatch, false);
  assert.equal(match.hardRejected, false);
});

test("model-only Sakura products stay catalogue recommendations", () => {
  const evaluation = evaluateSakuraApplication({
    model: { description: "X5" },
    engine_series: { description: "N55B30" },
    fuel: { name: "Gasoline" },
  }, { model: "X5", year: "2016" });
  const products = mapSakuraProducts([
    { sakura_number: "C-1234", product_type: "Oil Filter", slug: "c-1234" },
  ], !evaluation.powertrainEvidence);

  assert.equal(evaluation.powertrainEvidence, false);
  assert.equal(products.oil[0]?.confidence, "catalog");
  assert.match(products.oil[0]?.source ?? "", /модели\/поколения/i);
});

test("matching engine displacement is powertrain evidence for exact Sakura applicability", () => {
  const evaluation = evaluateSakuraApplication(dieselApplication, {
    model: "X5",
    engineDisplacementCc: "2993",
    fuelType: "diesel",
  });
  const products = mapSakuraProducts([
    { sakura_number: "C-1234", product_type: "Oil Filter", slug: "c-1234" },
  ], !evaluation.powertrainEvidence);

  assert.equal(evaluation.powertrainEvidence, true);
  assert.equal(products.oil[0]?.confidence, "exact");
});

test("confirmed RAVENOL modification fills the filter query without replacing document evidence", () => {
  const enriched = enrichFilterLookupQuery({
    vin: "XW8ZZZ1KZAG507251",
    make: "VOLKSWAGEN",
    model: "JETTA",
    year: "2010",
    engineDisplacementCc: "1598",
    bodyCodes: ["1K"],
    modificationId: "f9d6d4a6b9d6c321",
    modificationLabel: "Cars - Volkswagen (EU) - Jetta, 1K2 (2005-2010) - Jetta 1.6 (2009-2010)",
  });

  assert.equal(enriched.make, "VOLKSWAGEN");
  assert.equal(enriched.model, "JETTA");
  assert.equal(enriched.trim, "1.6");
  assert.equal(enriched.engineDisplacementCc, "1598");
  assert.deepEqual(enriched.bodyCodes, ["1K", "1K2"]);
  assert.equal(enriched.modificationId, "f9d6d4a6b9d6c321");
});

test("modification parser covers regional labels and never leaves make/model empty", () => {
  const matrix = [
    ["eu", "Cars - Volkswagen (EU) - Jetta, 1K2 (2005-2010) - Jetta 1.6 (2009-2010)", "Volkswagen", "Jetta", "1600"],
    ["usa", "Cars - Subaru (USA / CAN) - Outback, BR (2009-2014) - Outback 2.5i (2013-2014)", "Subaru", "Outback", "2500"],
    ["asia", "Cars - Honda (JPN) - Inspire, UA1 (1995-1998) - Inspire 2.0 (1995-1998)", "Honda", "Inspire", "2000"],
    ["cis", "Cars - Lada (RUS) - Vesta, GFL (2015-2023) - Vesta 1.6 (2015-2023)", "Lada", "Vesta", "1600"],
    ["china", "Cars - Geely (CHN) - Coolray, SX11 (2018-2025) - Coolray 1.5 (2018-2025)", "Geely", "Coolray", "1500"],
    ["korea", "Cars - Hyundai (KOR) - Elantra, AD (2015-2020) - Elantra 1.6 (2015-2020)", "Hyundai", "Elantra", "1600"],
  ] as const;

  for (const [region, modificationLabel, make, model, displacement] of matrix) {
    const query = enrichFilterLookupQuery({ modificationId: `type-${region}`, modificationLabel });
    assert.equal(query.make, make, region);
    assert.equal(query.model, model, region);
    assert.equal(query.engineDisplacementCc, displacement, region);
    assert.ok(query.trim, region);
  }
});

test("fan-out invokes every automatic source and one failure does not erase the others", async () => {
  const calls: string[] = [];
  const empty = () => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
  const filters = (category: "oil" | "air" | "fuel" | "cabin" | "transmission", partNumber: string) => ({
    ...empty(),
    [category]: [{ partNumber, url: `https://example.test/${partNumber}`, source: "test exact", confidence: "exact" as const }],
  });
  const query = {
    modificationId: "vw-jetta-1k2-16",
    modificationLabel: "Cars - Volkswagen (EU) - Jetta, 1K2 (2005-2010) - Jetta 1.6 (2009-2010)",
    year: "2010",
  };
  const result = await lookupFilterFallbacks(query, {
    asakashi: async (received) => { calls.push(`asakashi:${received.model}:${received.trim}`); return filters("oil", "A-OIL"); },
    azumi: async () => { calls.push("azumi"); throw new Error("offline"); },
    jda: async () => { calls.push("jda"); return filters("fuel", "J-FUEL"); },
    sakura: async () => { calls.push("sakura"); return filters("cabin", "S-CABIN"); },
    mann: async () => {
      calls.push("mann");
      return { filters: filters("air", "M-AIR"), notices: [], serviceNotes: empty(), selection: null };
    },
    wix: async () => {
      calls.push("wix");
      return {
        filters: filters("transmission", "W-TRANS"),
        application: null,
        source: { id: "wix-europe", label: "WIX Europe Official Catalogue", url: "https://example.test/wix", ok: true, note: "ok" },
      };
    },
    rockauto: async () => {
      calls.push("rockauto");
      return { filters: empty(), source: { id: "rockauto" as const, label: "RockAuto USA Catalog" as const, url: "https://example.test/rockauto", ok: false, note: "мок" } };
    },
    lynx: async () => {
      calls.push("lynx");
      return { filters: empty(), source: { id: "lynx" as const, label: "LYNXauto Web Catalogue" as const, url: "https://example.test/lynx", ok: false, note: "мок" } };
    },
    wixUsa: async () => {
      calls.push("wix-usa");
      return { filters: empty(), source: { id: "wix-usa" as const, label: "WIX USA Catalogue" as const, url: "https://example.test/wix-usa", ok: false, note: "мок" } };
    },
  });

  assert.deepEqual(calls.sort(), ["asakashi:Jetta:1.6", "azumi", "jda", "lynx", "mann", "rockauto", "sakura", "wix", "wix-usa"]);
  // Замокан весь веер, кроме SCT: он единственный ходит в живой каталог,
  // поэтому его позиции проверяются по наличию, а не по точному списку.
  // Раньше тест ждал ровно ["A-OIL"] и проходил лишь потому, что адаптер SCT
  // падал на разборе категорий и не приносил вообще ничего.
  for (const [category, partNumber] of [["oil", "A-OIL"], ["air", "M-AIR"], ["fuel", "J-FUEL"], ["cabin", "S-CABIN"], ["transmission", "W-TRANS"]] as const) {
    const parts = result.filters[category].map((item) => item.partNumber);
    assert.ok(parts.includes(partNumber), `${category}: ожидался артикул ${partNumber}, получено ${parts.join(", ") || "пусто"}`);
    // Артикулы SCT идут первыми: приёмка сверяется по нему, аналоги — следом.
    const sctCount = result.filters[category].filter((item) => item.source.toUpperCase().includes("SCT")).length;
    if (sctCount) {
      const firstNonSct = result.filters[category].findIndex((item) => !item.source.toUpperCase().includes("SCT"));
      assert.ok(firstNonSct === -1 || firstNonSct >= sctCount, `${category}: артикулы SCT должны стоять перед аналогами`);
    }
  }
  assert.equal(result.sources.find((source) => source.id === "azumi")?.ok, false);
  assert.equal(result.sources.find((source) => source.id === "wix-europe")?.ok, true);
});

test("тот же артикул, признанный точным другим каталогом, не теряет отметку точности", () => {
  // Дедуп оставляет позицию приоритетного каталога — правильно, по нему в
  // сервисе и работают. Но отметку «подошёл точно» он при этом стирал, если её
  // проставил второй каталог, и артикул показывался менеджеру как подобранный
  // по модели, хотя подтверждён по самой модификации.
  const empty = () => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
  const primary = { ...empty(), transmission: [
    { partNumber: "SG-1010", url: "https://sct.test/sg", source: "SCT Germany Catalogue", confidence: "catalog" as const },
  ] };
  const fallback = { ...empty(), transmission: [
    { partNumber: "SG-1010", url: "https://asakashi.test/sg", source: "JS Asakashi", confidence: "exact" as const },
  ] };

  const merged = mergeMissingFilters(primary, fallback);

  assert.equal(merged.transmission.length, 1, "дубль по артикулу остаётся один");
  assert.equal(merged.transmission[0]?.confidence, "exact");
  assert.match(merged.transmission[0]?.source ?? "", /^SCT/, "каталог остаётся приоритетным");
  assert.match(merged.transmission[0]?.source ?? "", /подтверждён/i);
});

test("бренд детали в подписи не делает позицию артикулом этого бренда", () => {
  // Подпись RockAuto содержит бренд: «RockAuto catalogue · MANN». Пока
  // приоритет искали подстрокой по всей строке, такая позиция вставала выше
  // артикулов из каталогов, по которым сервис действительно работает.
  const empty = () => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
  const primary = { ...empty(), oil: [
    { partNumber: "RA-1", url: "https://rockauto.test/1", source: "RockAuto catalogue · MANN", confidence: "exact" as const },
    { partNumber: "SH-4790", url: "https://sct.test/1", source: "SCT Germany Catalogue", confidence: "exact" as const },
  ] };

  const merged = mergeMissingFilters(primary, empty());

  assert.deepEqual(merged.oil.map((item) => item.partNumber), ["SH-4790", "RA-1"]);
});

test("ручная база: Smartstream G4FL получает картридж, а не накручиваемый 1.6; воздушный и салонный — по кузову SP2", () => {
  // Seltos 1.5 MPi китайской сборки: SM 121 (26300-35505) не встал — у G4FL картридж 26350-2M000.
  const seltos = lookupCuratedFilters({ make: "Kia", model: "SELTOS", year: "2024", engineCodes: ["G4FL"], engineDisplacementCc: "1497" });
  assert.deepEqual(seltos.oil.map((item) => item.partNumber), ["SH 4109 P", "26350-2M000"]);
  assert.equal(seltos.oil[0].confidence, "catalog", "по семейству, не «точно»");
  assert.deepEqual(seltos.air.map((item) => item.partNumber), ["SB 2395", "28113-Q5000"]);
  assert.deepEqual(seltos.cabin.map((item) => item.partNumber), ["SA 1338", "97133-J9000"]);
  // Тот же кузов SP2, но мотор 2.0 (G4NH) — масляный из ручной базы не даём, кузовные — даём.
  const seltos2 = lookupCuratedFilters({ make: "Kia", model: "SELTOS", year: "2022", engineCodes: ["G4NH"], engineDisplacementCc: "1999" });
  assert.deepEqual(seltos2.oil, []);
  assert.equal(seltos2.air[0].partNumber, "SB 2395");
  // Без кода мотора, но с объёмом 1497 — G4FL единственный 1.5 у Seltos; без кода и объёма — молчим.
  assert.equal(lookupCuratedFilters({ make: "Kia", model: "KX3", year: "2021", engineDisplacementCc: "1497" }).oil[0]?.partNumber, "SH 4109 P");
  assert.deepEqual(lookupCuratedFilters({ make: "Kia", model: "SELTOS", year: "2024" }).oil, []);
  // Hyundai Creta 1.5 (G4FL) — тот же картридж; Creta 1.6 (G4FG) — нет.
  assert.equal(lookupCuratedFilters({ make: "Hyundai", model: "CRETA", year: "2021", engineCodes: ["G4FL"], engineDisplacementCc: "1497" }).oil[0]?.partNumber, "SH 4109 P");
  assert.deepEqual(lookupCuratedFilters({ make: "Hyundai", model: "CRETA", year: "2021", engineCodes: ["G4FG"], engineDisplacementCc: "1591" }).oil, []);
});
