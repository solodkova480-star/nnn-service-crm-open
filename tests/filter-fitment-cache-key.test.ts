import assert from "node:assert/strict";
import test from "node:test";
import { filterFitmentCacheKey } from "../src/lib/filter-fitment-key.ts";

test("VIN cache key includes the resolved powertrain and cannot reuse a stale modification", () => {
  const common = {
    identifier: "4s4brblc0e3222994",
    make: "SUBARU",
    model: "Outback",
    year: "2014",
    engineDisplacementCc: "2498",
    bodyCodes: ["BR"],
    fuelType: "gasoline" as const,
  };

  const unresolved = filterFitmentCacheKey(common);
  const resolved = filterFitmentCacheKey({ ...common, engineCodes: ["FB25B"] });

  assert.notEqual(unresolved, resolved);
  assert.match(resolved ?? "", /FB25B/);
});

test("formatting differences still produce one stable fitment key", () => {
  const left = filterFitmentCacheKey({
    identifier: "4S4-BRBLC0E3222994",
    make: "Subaru",
    model: "Outback",
    year: "2014",
    engineCodes: ["FB-25B"],
    bodyCodes: ["B R"],
  });
  const right = filterFitmentCacheKey({
    identifier: "4s4brblc0e3222994",
    make: "SUBARU",
    model: "OUTBACK",
    year: "2014",
    engineCodes: ["FB25B"],
    bodyCodes: ["BR"],
  });

  assert.equal(left, right);
});

test("selected modification and engine power cannot reuse another fitment cache entry", () => {
  const common = {
    identifier: "XW8ZZZ1KZAG507251",
    make: "VOLKSWAGEN",
    model: "JETTA",
    year: "2010",
    engineDisplacementCc: "1600",
    engineCodes: ["CFNA"],
  };
  const first = filterFitmentCacheKey({
    ...common,
    enginePowerKw: "75",
    modificationId: "jetta-1k2-16-75",
    modificationLabel: "Cars - Volkswagen (EU) - Jetta, 1K2 (2005-2010) - Jetta 1.6 (2009-2010)",
  });
  const anotherModification = filterFitmentCacheKey({ ...common, enginePowerKw: "75", modificationId: "jetta-1k2-20-103" });
  const anotherEngine = filterFitmentCacheKey({ ...common, enginePowerKw: "103", modificationId: "jetta-1k2-16-75" });

  assert.notEqual(first, anotherModification);
  assert.notEqual(first, anotherEngine);
  assert.match(first ?? "", /JETTA1K21675/);
  assert.match(first ?? "", /CFNA/);
});

test("regional modification labels remain stable after harmless formatting changes", () => {
  const matrix = [
    ["eu", "Cars - Volkswagen (EU) - Jetta, 1K2 (2005-2010) - Jetta 1.6 (2009-2010)"],
    ["usa", "Cars - Subaru (USA / CAN) - Legacy / Outback, BM, BR (2009-2014) - Legacy / Outback 2.5i (2013-2014)"],
    ["asia", "Cars - Honda (JPN) - Inspire, UA1 (1995-1998) - Inspire 2.0 (1995-1998)"],
    ["cis", "Cars - Lada (RUS) - Vesta, GFL (2015-2023) - Vesta 1.6 (2015-2023)"],
    ["china", "Cars - Geely (CHN) - Coolray, SX11 (2018-2025) - Coolray 1.5 (2018-2025)"],
    ["korea", "Cars - Hyundai (KOR) - Elantra, AD (2015-2020) - Elantra 1.6 (2015-2020)"],
  ] as const;

  for (const [region, label] of matrix) {
    const compact = filterFitmentCacheKey({ identifier: `VIN-${region}`, modificationId: `type-${region}`, modificationLabel: label });
    const spaced = filterFitmentCacheKey({ identifier: `vin ${region}`, modificationId: `TYPE ${region}`, modificationLabel: label.toLowerCase() });
    assert.equal(compact, spaced, region);
  }
});
