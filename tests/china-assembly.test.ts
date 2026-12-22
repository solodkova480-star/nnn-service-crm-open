import assert from "node:assert/strict";
import test from "node:test";

import { chinaAssembly, CHINA_WMI, describeChinaAssembly } from "../src/lib/china-assembly.ts";
import { engineCodeSiblings, expandEngineCodes } from "../src/lib/engine-code-siblings.ts";

/**
 * Китайская сборка читается из VIN без внешних сервисов: первый знак «L» —
 * завод в КНР, первые три — конкретное СП или марка. По этому менеджер видит,
 * что каталоги TecDoc могут не знать модификацию, ещё до подбора фильтров.
 */

test("VIN на «L» — сборка в КНР; завод и марка по WMI", () => {
  const kia = chinaAssembly("LJD5AA1DXR0174826");
  assert.equal(kia?.country, "Китай");
  assert.equal(kia?.make, "Kia");
  assert.match(kia?.plant ?? "", /Yueda Kia/);
  assert.equal(chinaAssembly("LVGBE40K8GG000001")?.make, "Toyota", "GAC Toyota");
  assert.equal(chinaAssembly("LFV3A23C5N3000001")?.make, undefined, "FAW-VW собирает VW, Audi и Jetta — марку уточняет техпаспорт");
  assert.deepEqual(chinaAssembly("LFV3A23C5N3000001")?.makes, ["Volkswagen", "Audi", "Jetta"]);
  assert.equal(chinaAssembly("LFV3A23C5N3000001", { make: "Volkswagen" })?.make, "Volkswagen");
  assert.equal(chinaAssembly("LGWEF6A55MH000001")?.plant.includes("Great Wall"), true);
});

test("неизвестный китайский завод всё равно помечается; не китайский VIN — нет", () => {
  const unknown = chinaAssembly("LZZ5EHNE0MA000001");
  assert.equal(unknown?.country, "Китай");
  assert.equal(unknown?.plant, "");
  assert.equal(unknown?.make, undefined);
  assert.match(describeChinaAssembly(unknown!), /завод LZZ/);
  assert.equal(chinaAssembly("KNAPH81ABM7000001"), null, "Kia корейской сборки");
  assert.equal(chinaAssembly("LJD"), null, "обрывок VIN не разбирается");
});

test("таблица заводов: только трёхзначные WMI на L, у каждого завод и марка", () => {
  assert.ok(Object.keys(CHINA_WMI).length >= 80);
  for (const [wmi, entry] of Object.entries(CHINA_WMI)) {
    assert.match(wmi, /^L[A-Z0-9]{2}$/, wmi);
    assert.ok(entry.plant.length > 2, wmi);
    assert.ok(entry.makes.length >= 1, wmi);
    assert.ok(entry.makes.every((make) => make.length >= 2 && !/[()]/.test(make)), `${wmi}: ${entry.makes.join(",")}`);
  }
});

test("китайские коды Toyota дополняются глобальными собратьями", () => {
  assert.deepEqual(engineCodeSiblings("M20C-FKS"), ["M20C-FKS", "M20A-FKS"]);
  assert.deepEqual(engineCodeSiblings("A25D-FXS"), ["A25D-FXS", "A25A-FXS"]);
  assert.deepEqual(engineCodeSiblings("G4FL"), ["G4FL"], "без собрата — как есть");
  assert.deepEqual(expandEngineCodes(["M20C-FKS", undefined, "M20A-FKS", "9NR-FTS"]), ["M20C-FKS", "M20A-FKS", "9NR-FTS", "8NR-FTS"]);
});
