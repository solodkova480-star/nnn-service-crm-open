import assert from "node:assert/strict";
import { test } from "node:test";
import { adviseHighMileageOil, adviseForSpecifications, highMileageComponent, highMileageSpecifications, parseViscosity } from "../src/lib/high-mileage-advisor.ts";
import type { OilSpecification } from "../src/lib/oil-provider-chain.ts";

const engineSpec = (viscosity: string, note = ""): OilSpecification => ({
  component: "Моторное масло",
  viscosity,
  approvals: ["API SP", "ILSAC GF-6"],
  capacity: "4.2 л",
  note,
  source: "test",
});

test("парсит вязкость с дефисом и без", () => {
  assert.deepEqual(parseViscosity("0W-20"), { winter: 0, summer: 20 });
  assert.deepEqual(parseViscosity("5w30"), { winter: 5, summer: 30 });
  assert.equal(parseViscosity("ATF"), null);
  assert.equal(parseViscosity("CVT"), null);
});

test("до 100 тысяч км оставляет штатную вязкость", () => {
  const advice = adviseHighMileageOil(engineSpec("0W-20"), { mileageKm: 60_000, make: "Subaru", year: "2014" });
  assert.equal(advice?.level, "keep");
  assert.deepEqual(advice?.suggestedViscosities, []);
});

test("Subaru 2014 с пробегом 150+ тысяч получает ступень выше: 0W-20 → 0W-30", () => {
  const advice = adviseHighMileageOil(engineSpec("0W-20"), { mileageKm: 160_000, make: "Subaru", year: "2014" });
  assert.equal(advice?.level, "recommend");
  assert.ok(advice?.suggestedViscosities.includes("0W-30"));
  assert.ok(advice?.suggestedViscosities.includes("5W-30"));
});

test("между 100 и 150 тысячами — мягкая рекомендация", () => {
  const advice = adviseHighMileageOil(engineSpec("5W-30"), { mileageKm: 120_000, make: "Toyota", year: "2016" });
  assert.equal(advice?.level, "consider");
  assert.deepEqual(advice?.suggestedViscosities, ["5W-40"]);
});

test("китайские марки не переводятся на другую вязкость даже при 250 тысячах", () => {
  for (const make of ["Changan", "Chery", "Haval", "Geely", "JAC", "Omoda", "Jetour", "Exeed", "BYD", "Lixiang", "ЧАНГАН"]) {
    const advice = adviseHighMileageOil(engineSpec("0W-20"), { mileageKm: 250_000, make, year: "2022" });
    assert.equal(advice?.level, "keep", `марка ${make} должна оставаться на штатном масле`);
    assert.deepEqual(advice?.suggestedViscosities, []);
  }
});

test("ультранизкая вязкость 0W-8/0W-16 не повышается", () => {
  for (const viscosity of ["0W-8", "0W-16"]) {
    const advice = adviseHighMileageOil(engineSpec(viscosity), { mileageKm: 200_000, make: "Toyota", year: "2021" });
    assert.equal(advice?.level, "keep");
  }
});

test("предпочитает вязкость из допустимых в руководстве", () => {
  const spec = engineSpec("0W-20", "Допустимые вязкости: 0W-20, 5W-30 при жаркой эксплуатации");
  const advice = adviseHighMileageOil(spec, { mileageKm: 180_000, make: "Toyota", year: "2015" });
  assert.equal(advice?.approvedByManual, true);
  assert.deepEqual(advice?.suggestedViscosities, ["5W-30"]);
});

test("турбомотор без одобренной руководством вязкости остаётся на штатной", () => {
  const advice = adviseHighMileageOil(engineSpec("5W-30"), { mileageKm: 170_000, make: "BMW", year: "2015", aspiration: "turbocharged" });
  assert.equal(advice?.level, "keep");
  assert.ok(/турбо/i.test(advice?.reason ?? ""));
});

test("турбомотор с одобренной ступенью получает рекомендацию с предупреждением", () => {
  const advice = adviseHighMileageOil(
    engineSpec("5W-30", "допустимые вязкости: 5W-30, 5W-40"),
    { mileageKm: 170_000, make: "BMW", year: "2015", aspiration: "turbocharged" },
  );
  assert.equal(advice?.level, "recommend");
  assert.equal(advice?.approvedByManual, true);
  assert.ok(advice?.warnings.some((warning) => /турбо/i.test(warning)));
});

test("старая машина получает совет не менять исторически заливаемое масло", () => {
  const advice = adviseHighMileageOil(engineSpec("5W-30"), { mileageKm: 300_000, make: "Toyota", year: "1997" });
  assert.ok(advice?.warnings.some((warning) => /исторически/i.test(warning)));
});

test("трансмиссионные жидкости и ATF пропускаются", () => {
  const atf: OilSpecification = { ...engineSpec("ATF"), system: "transmission", component: "Жидкость АКПП" };
  assert.equal(adviseHighMileageOil(atf, { mileageKm: 200_000, make: "Toyota" }), null);
});

test("adviseForSpecifications строит советы только для моторных масел", () => {
  const specs: OilSpecification[] = [
    engineSpec("0W-20"),
    { ...engineSpec("ATF"), system: "transmission", component: "Жидкость АКПП" },
  ];
  const advice = adviseForSpecifications(specs, { mileageKm: 180_000, make: "Subaru", year: "2014" });
  assert.equal(advice.length, 1);
  assert.equal(advice[0].specificationIndex, 0);
});

test("highMileageSpecifications создаёт псевдоспецификации для подбора по каталогу", () => {
  const specs = [engineSpec("0W-20")];
  const advice = adviseForSpecifications(specs, { mileageKm: 180_000, make: "Subaru", year: "2014" });
  const pseudo = highMileageSpecifications(specs, advice);
  assert.ok(pseudo.length >= 1);
  assert.ok(pseudo.every((spec) => /большой пробег/.test(spec.component)));
  assert.ok(pseudo.some((spec) => spec.viscosity === "0W-30"));
});

test("от 300 тысяч км добавляется ступень по зиме: 5W-30 → 5W-40 и 10W-40", () => {
  const advice = adviseHighMileageOil(engineSpec("5W-30"), { mileageKm: 320_000, make: "Toyota", year: "2008", aspiration: "naturally_aspirated" });
  assert.equal(advice?.level, "recommend");
  assert.deepEqual(advice?.suggestedViscosities, ["5W-40", "10W-40"]);
  assert.ok(advice?.warnings.some((warning) => /10W-40/.test(warning) && /−25/.test(warning)));
});

test("500 тысяч км на 0W-20: 0W-30, 5W-30 и 10W-30 — летняя ступень не выше одной", () => {
  const advice = adviseHighMileageOil(engineSpec("0W-20"), { mileageKm: 500_000, make: "Toyota", year: "2012" });
  assert.deepEqual(advice?.suggestedViscosities, ["0W-30", "5W-30", "10W-30"]);
  assert.ok(!advice?.suggestedViscosities.some((item) => /-40$/.test(item)));
});

test("турбомотору на 300+ тысячах ступень по зиме не предлагается", () => {
  const advice = adviseHighMileageOil(engineSpec("5W-30", "допустимо 5W-40"), { mileageKm: 350_000, make: "Volkswagen", year: "2010", aspiration: "turbocharged" });
  assert.deepEqual(advice?.suggestedViscosities, ["5W-40"]);
});

test("между 150 и 300 тысячами остаётся одна ступень", () => {
  const advice = adviseHighMileageOil(engineSpec("5W-30"), { mileageKm: 220_000, make: "Toyota", year: "2012" });
  assert.deepEqual(advice?.suggestedViscosities, ["5W-40"]);
});

test("highMileageComponent совпадает с component псевдоспецификации — по нему UI ищет масло на складе", () => {
  const specs = [engineSpec("5W-30")];
  const advice = adviseForSpecifications(specs, { mileageKm: 300_000, make: "Toyota", year: "2008" });
  const pseudo = highMileageSpecifications(specs, advice);
  assert.ok(pseudo.length >= 2);
  assert.ok(pseudo.every((spec) => spec.component === highMileageComponent("Моторное масло")));
});
