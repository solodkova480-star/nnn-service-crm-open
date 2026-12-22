import assert from "node:assert/strict";
import test from "node:test";

import { MODEL_ALIASES, catalogModelCandidates, modelAliasNote, modelAliases } from "../src/lib/model-aliases.ts";

/**
 * Каталоги публикуют машину под экспортным именем. Если синонима нет, поиск по
 * имени из техпаспорта возвращает пустоту, и менеджер решает, что машины в базе
 * нет — ровно так потерялся Hyundai Grandeur IG, лежащий как AZERA (IG).
 */

test("Grandeur находит своё каталожное имя", () => {
  assert.deepEqual(modelAliases("Hyundai", "Grandeur"), ["Azera"]);
  assert.deepEqual(modelAliases("Hyundai", "AZERA"), ["Grandeur"]);
});

test("имя с поколением тоже опознаётся", () => {
  assert.deepEqual(modelAliases("Hyundai", "Grandeur IG"), ["Azera"]);
});

test("у одной машины бывает несколько имён", () => {
  assert.deepEqual(modelAliases("Hyundai", "Solaris"), ["Accent", "Verna"]);
  assert.deepEqual(modelAliases("Kia", "Cerato"), ["Forte", "K3"]);
});

test("марка отсекает чужие модели", () => {
  // «Sonata» у Kia не существует — подсказок быть не должно.
  assert.deepEqual(modelAliases("Kia", "Sonata"), []);
  assert.deepEqual(modelAliases("Toyota", "Grandeur"), []);
});

test("машины Genesis ищутся и под маркой Hyundai, и под своей", () => {
  assert.ok(modelAliases("Genesis", "G80").includes("Genesis"));
  assert.ok(modelAliases("Hyundai", "Genesis").includes("G80"));
});

test("незнакомая модель не выдумывает синонимов", () => {
  assert.deepEqual(modelAliases("Hyundai", "Palisade"), []);
});

test("к группе прилагается пояснение про поколения", () => {
  assert.match(modelAliasNote("Hyundai", "Tucson"), /LM 2009–2015/);
  assert.equal(modelAliasNote("Toyota", "Camry"), "");
  assert.match(modelAliasNote("Toyota", "Corolla"), /Levin/, "китайский Levin — тот же Corolla E210");
});

test("в справочнике нет пустых групп и одиночек", () => {
  for (const group of MODEL_ALIASES) {
    assert.ok(group.names.length + (group.exportNames?.length ?? 0) >= 2, `группа ${group.make} ${group.names[0]} должна связывать хотя бы два имени`);
    assert.ok(group.note.length > 10, `группе ${group.names[0]} нужно пояснение про поколения`);
  }
});

test("индекс модификации приводится к классу модели", () => {
  // В техпаспорте пишут «E 200», а каталог держит машину как «E-CLASS (W212)».
  assert.ok(catalogModelCandidates("Mercedes-Benz", "E 200").includes("E-CLASS"));
  assert.ok(catalogModelCandidates("Mercedes-Benz", "ML 350").includes("ML-CLASS"));
  assert.ok(catalogModelCandidates("Mercedes-Benz", "GLC 250 d").includes("GLC-CLASS"));
  assert.ok(catalogModelCandidates("BMW", "320i").includes("3"));
  assert.ok(catalogModelCandidates("BMW", "530d").includes("5"));
  assert.ok(catalogModelCandidates("Lexus", "RX 350").includes("RX"));
  assert.ok(catalogModelCandidates("Audi", "A6 2.0 TFSI").includes("A6"));
});

test("своё имя модели всегда первое в списке кандидатов", () => {
  const candidates = catalogModelCandidates("Mercedes-Benz", "E 200");
  assert.equal(candidates[0], "E 200");
});

test("обычные модели не превращаются в классы", () => {
  // «X5» у BMW — это и есть модель, отрезать от неё нечего.
  assert.deepEqual(catalogModelCandidates("BMW", "X5"), ["X5"]);
  assert.deepEqual(catalogModelCandidates("Toyota", "Camry"), ["Camry"]);
});

test("синонимы моделей тоже попадают в кандидаты", () => {
  const candidates = catalogModelCandidates("Hyundai", "Grandeur");
  assert.ok(candidates.includes("Grandeur"));
  assert.ok(candidates.includes("Azera"));
});

test("китайские имена мировых марок ведут к каталожным братьям", () => {
  assert.ok(catalogModelCandidates("Toyota", "Wildlander").some((name) => /^RAV ?4$/i.test(name)), "Wildlander → RAV4");
  assert.ok(catalogModelCandidates("Toyota", "Levin").includes("Corolla"));
  assert.ok(catalogModelCandidates("Honda", "Breeze").includes("CR-V"));
  assert.ok(catalogModelCandidates("Volkswagen", "Sagitar").includes("Jetta"));
  assert.ok(catalogModelCandidates("Volkswagen", "Tiguan L").includes("Tiguan Allspace"));
  assert.ok(catalogModelCandidates("Kia", "KX5").includes("Sportage"));
  assert.ok(catalogModelCandidates("Haval", "Dargo").includes("Dagou"), "в SCT Dargo опубликован как DAGOU");
  // Модели только для КНР братьев не получают: Lavida — не Jetta и не Polo.
  assert.deepEqual(catalogModelCandidates("Volkswagen", "Lavida"), ["Lavida"]);
  // Honda Inspire 90-х (UA1) и китайский Inspire = Accord — группа Accord не должна ломать старую запись.
  assert.ok(catalogModelCandidates("Honda", "Inspire").includes("Accord"));
});

test("JDM-имена ведут к экспортным, но не наоборот", () => {
  // Техпаспорт: «PAJERO JR», «VITZ», «FIELDER» — каталоги знают Pajero Junior,
  // Yaris, Corolla Estate. Обратно синонимов нет: Camry не тянет Gracia/Scepter,
  // Pajero не превращается в Pajero Junior.
  assert.ok(modelAliases("Mitsubishi", "PAJERO JR").includes("Pajero Junior"));
  assert.deepEqual(modelAliases("Mitsubishi", "Pajero"), []);
  assert.ok(modelAliases("Toyota", "Vitz").includes("Yaris"));
  assert.deepEqual(modelAliases("Toyota", "Yaris"), []);
  assert.ok(modelAliases("Toyota", "Corolla Fielder").includes("Corolla Estate"));
  assert.ok(!modelAliases("Toyota", "Corolla").some((name) => /Fielder|Runx|Allex|Spacio|Sprinter|Carib/i.test(name)));
  assert.deepEqual(modelAliases("Toyota", "Camry"), []);
  assert.ok(modelAliases("Subaru", "Legacy Lancaster").includes("Outback"));
  assert.ok(!modelAliases("Subaru", "Legacy").includes("Outback"));
  assert.ok(modelAliases("Nissan", "March").includes("Micra"));
  assert.ok(modelAliases("Honda", "Fit").includes("Jazz"));
  assert.deepEqual(modelAliases("Honda", "Fit Aria").filter((name) => name === "Jazz"), []);
  assert.ok(catalogModelCandidates("Toyota", "Hilux Surf").includes("4Runner"));
});
