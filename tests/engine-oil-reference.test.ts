import assert from "node:assert/strict";
import test from "node:test";

import { engineCodeVariants, engineReferenceSize, findEngineOilReference, referenceCapacityLitres } from "../src/lib/engine-oil-reference.ts";

test("справочник наполнен", () => {
  assert.ok(engineReferenceSize() > 200, `в справочнике ${engineReferenceSize()} записей`);
});

test("из строки каталога собираются все разумные варианты кода", () => {
  // Mitsubishi: конструктивный суффикс в скобках.
  assert.deepEqual(engineCodeVariants("6G74 (DOHC 24V)").sort(), ["6G74", "6G74DOHC24V", "DOHC24V"].sort());
  // Renault/Nissan: числовой индекс исполнения.
  assert.ok(engineCodeVariants("K9K 872").includes("K9K"));
  // PSA: коммерческий код снаружи, семейство внутри скобок.
  const psa = engineCodeVariants("9HX (DV6ATED4)");
  assert.ok(psa.includes("9HX"));
  assert.ok(psa.includes("DV6ATED4"));
});

test("код с конструктивным суффиксом находит запись двигателя", () => {
  const plain = findEngineOilReference(["6G74"]);
  const suffixed = findEngineOilReference(["6G74 (DOHC 24V)"]);
  assert.ok(plain, "6G74 должен быть в справочнике");
  assert.equal(suffixed?.viscosity, plain?.viscosity);
});

test("код с числовым индексом исполнения находит запись семейства", () => {
  const family = findEngineOilReference(["K9K 872"]);
  assert.ok(family, "K9K 872 должен находить семейство K9K");
  assert.match(family.viscosity, /W-/);
});

test("несуществующий код ничего не выдумывает", () => {
  assert.equal(findEngineOilReference(["ZZZ-QQQ-000"]), null);
  assert.equal(findEngineOilReference([undefined, ""]), null);
});

test("у каждой записи есть источник и вязкость", () => {
  const sample = findEngineOilReference(["2AZ-FE"]);
  assert.ok(sample?.source, "запись должна ссылаться на источник");
  assert.match(String(sample?.viscosity), /^\d+W-\d+/);
});

test("короткое семейство не подхватывает мотор чужой марки", () => {
  // «LF» — это Mazda MZR 2.0. Honda LFB1 (2.0 Earth Dreams) начинается так же,
  // и без проверки марки получал бы правильную вязкость чужого производителя —
  // самая тихая из возможных ошибок подбора.
  const mazda = findEngineOilReference(["LF-VE"], { make: "Mazda" });
  assert.ok(mazda, "своя марка должна находиться");
  assert.equal(findEngineOilReference(["LFB1"], { make: "Honda" }), null);
});

test("семейство альянса доступно всем его маркам", () => {
  // K9K ставился на Renault, Nissan, Dacia и Lada — ни одну нельзя отсечь.
  for (const make of ["Renault", "Nissan", "Dacia", "Lada"]) {
    assert.ok(findEngineOilReference(["K9K 872"], { make }), `K9K должен находиться для ${make}`);
  }
});

test("без указания марки поиск работает как раньше", () => {
  // Марку знают не всегда: приёмка без техпаспорта, короткий номер кузова.
  assert.ok(findEngineOilReference(["LF-VE"]));
  assert.ok(findEngineOilReference(["K9K 872"]));
});

test("точный код находится независимо от марки", () => {
  // Полный код уникален, гадать по марке незачем.
  const exact = findEngineOilReference(["G4NA"], { make: "Совершенно другая марка" });
  assert.ok(exact);
  assert.equal(exact?.code, "G4NA");
});

test("G4FL (Smartstream G1.5 MPi) — 0W-20 API SP/ILSAC GF-6, 3,8 л по официальному руководству Kia", () => {
  const match = findEngineOilReference(["G4FL"], { make: "Kia" });
  assert.ok(match);
  assert.equal(match!.viscosity, "0W-20");
  assert.deepEqual(match!.approvals, ["API SN PLUS", "API SP", "ILSAC GF-6"]);
  assert.equal(match!.capacityLitres, 3.8);
  assert.match(match!.sourceUrl ?? "", /kia\.com/);
  // Не путать с Gamma II 1.6 (G4FG): другая вязкость и объём.
  assert.equal(findEngineOilReference(["G4FG"], { make: "Kia" })?.capacityLitres, 3.6);
  // Hyundai — тот же мотор в Creta.
  assert.equal(findEngineOilReference(["G4FL"], { make: "Hyundai" })?.viscosity, "0W-20");
});

test("4A31 Pajero Junior: запись по сторонним каталогам с честной пометкой", async () => {
  const { ENGINE_OIL_REFERENCE, THIRD_PARTY_REFERENCE_LABEL } = await import("../src/lib/engine-oil-reference.ts");
  const match = findEngineOilReference(["4A31"], { make: "MITSUBISHI" });
  assert.ok(match, "4A31 должен находиться");
  // Руководства Mitsubishi по 4A31 в открытом доступе нет — запись не выдаёт
  // себя за заводскую.
  assert.equal(match!.verification, "third_party");
  assert.equal(match!.viscosity, "10W-30");
  assert.deepEqual(match!.allowedViscosities, ["5W-30"]);
  assert.deepEqual(match!.approvals, ["API SJ"]);
  // Литраж по кузову: Pajero Junior H57A — 3,5 л с фильтром (3,3 без
  // фильтра), Toppo BJ Wide H43A/H48A — 3,2 л. Без кузова — наименьший, 3,2.
  assert.equal(match!.capacityLitres, 3.2);
  assert.equal(referenceCapacityLitres(match!, ["H57A"]), 3.5);
  assert.equal(referenceCapacityLitres(match!, ["E-H57A"]), 3.5);
  assert.equal(referenceCapacityLitres(match!, ["GF-H43A"]), 3.2);
  assert.equal(referenceCapacityLitres(match!, ["H48A"]), 3.2);
  assert.equal(referenceCapacityLitres(match!, []), 3.2);
  assert.equal(referenceCapacityLitres(match!, ["U65W"]), 3.2);
  assert.match(match!.note ?? "", /3,3 л без фильтра/);
  assert.match(match!.note ?? "", /НЕ РУКОВОДСТВА MITSUBISHI/);
  assert.match(match!.source, /^Сторонние каталоги, не руководство Mitsubishi/);
  assert.match(match!.source, /maintbook\.jp/);
  assert.match(match!.source, /motorist\.expert/);
  assert.equal(THIRD_PARTY_REFERENCE_LABEL, "По сторонним каталогам, подтвердить");
  // Код каталога в любом написании ведёт к той же записи.
  assert.equal(findEngineOilReference(["4A31 (SOHC 16V)"], { make: "Mitsubishi" })?.code, "4A31");
  // Заводских записей с этой пометкой нет: исключение одно и намеренное.
  const thirdParty = ENGINE_OIL_REFERENCE.filter((entry) => entry.verification === "third_party").map((entry) => entry.code);
  assert.deepEqual(thirdParty, ["4A31"]);
});

test("3G83: основная вязкость 10W-30 — единственная, которую руководство допускает и атмо, и турбо", () => {
  const match = findEngineOilReference(["3G83"], { make: "MITSUBISHI" });
  assert.ok(match);
  assert.equal(match!.viscosity, "10W-30");
  // Турбо руководство запрещает 0W-20 и 5W-30, а код мотора исполнение не различает.
  for (const grade of ["0W-20", "5W-30"]) assert.equal((match!.allowedViscosities ?? []).includes(grade), false, grade);
  assert.match(match!.source, /ターボ車は0W―20および5W―30を使用しないでください/);
});

test("4A30: руководство Mitsubishi Pajero Mini добавлено, основное масло прежнее", () => {
  const match = findEngineOilReference(["4A30"], { make: "MITSUBISHI" });
  assert.ok(match);
  assert.equal(match!.verification, undefined, "4A30 — по руководствам производителя");
  assert.equal(match!.viscosity, "10W-30");
  // Для турбо 5W-30 запрещён — в допустимые он не попадает.
  assert.equal((match!.allowedViscosities ?? []).includes("5W-30"), false);
  assert.match(match!.source, /Pajero Mini \(H53A\/H58A/);
  assert.match(match!.source, /ターボ車は5W-20および5W-30を使用しないでください/);
});
