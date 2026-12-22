import assert from "node:assert/strict";
import test from "node:test";
import { engineByJdmFrame, engineByJdmModel, isJapanOnlyModel, jdmModelName, JDM_BODY_ENGINE } from "../src/lib/jdm-body-engine.ts";

test("Pajero Junior из задачи 18.09: номер кузова без дефиса даёт 4A31", () => {
  const result = engineByJdmFrame({ frame: "H57A0029434", make: "MITSUBISHI", engineDisplacementCc: "1090", year: "1996" });
  assert.equal(result?.engineCode, "4A31");
  assert.equal(result?.body, "H57A");
  assert.equal(result?.serial, "0029434");
  assert.equal(result?.make, "Mitsubishi");
  assert.equal(result?.model, "Pajero Junior");
  assert.equal(result?.fuel, "gasoline");
  assert.equal(result?.bodyIsModelCode, true);
  assert.equal(result?.label, "Мотор по кузову H57A: 4A31");
  assert.match(result?.sourceUrl ?? "", /^https:\/\/ja\.wikipedia\.org\//);
});

test("тот же номер с дефисом, пробелами и без марки", () => {
  assert.equal(engineByJdmFrame({ frame: "H57A-0029434" })?.engineCode, "4A31");
  assert.equal(engineByJdmFrame({ frame: " h57a 0029434 " })?.engineCode, "4A31");
  // Марка из техпаспорта может прийти с «MOTORS» — это та же марка.
  assert.equal(engineByJdmFrame({ frame: "H57A0029434", make: "MITSUBISHI MOTORS", engineDisplacementCc: 1090 })?.engineCode, "4A31");
});

test("объём из техпаспорта не сходится — мотор не подставляется", () => {
  assert.equal(engineByJdmFrame({ frame: "H57A0029434", make: "MITSUBISHI", engineDisplacementCc: "659" }), null);
  assert.equal(engineByJdmFrame({ frame: "H57A0029434", make: "MITSUBISHI", engineDisplacementCc: "1.5" }), null);
});

test("объём в литрах и с округлением техпаспорта принимается", () => {
  assert.equal(engineByJdmFrame({ frame: "H57A0029434", make: "MITSUBISHI", engineDisplacementCc: "1.1" })?.engineCode, "4A31");
  assert.equal(engineByJdmFrame({ frame: "H57A0029434", make: "MITSUBISHI", engineDisplacementCc: "1094" })?.engineCode, "4A31");
});

test("чужая марка в техпаспорте — мотор не подставляется", () => {
  assert.equal(engineByJdmFrame({ frame: "H57A0029434", make: "HONDA" }), null);
});

test("семнадцатизначный VIN таблица не читает", () => {
  assert.equal(engineByJdmFrame({ frame: "JHMGD18508S012345", make: "HONDA" }), null);
  assert.equal(engineByJdmFrame({ frame: "" }), null);
  assert.equal(engineByJdmFrame({ frame: null }), null);
});

test("серийный номер не той длины — это не японский номер кузова", () => {
  // У Mitsubishi после кода кузова семь цифр: шесть или восемь — чужой номер.
  assert.equal(engineByJdmFrame({ frame: "H57A002943" }), null);
  assert.equal(engineByJdmFrame({ frame: "H57A00294341" }), null);
  // Буквы в серийной части — тоже не номер кузова.
  assert.equal(engineByJdmFrame({ frame: "H57A-00294X4" }), null);
});

test("Toyota: номер кузова без буквы G/W, код кузова в подбор не идёт", () => {
  const result = engineByJdmFrame({ frame: "NZE121-3012345", make: "TOYOTA", engineDisplacementCc: 1496 });
  assert.equal(result?.engineCode, "1NZ-FE");
  assert.equal(result?.bodyIsModelCode, false);
  assert.equal(engineByJdmFrame({ frame: "NZE1213012345", make: "TOYOTA" })?.engineCode, "1NZ-FE");
});

test("без дефиса длина серийного номера различает NCP10 и NCP100", () => {
  assert.equal(engineByJdmFrame({ frame: "NCP100-1234567" })?.engineCode, "1NZ-FE");
  assert.equal(engineByJdmFrame({ frame: "NCP1001234567" })?.engineCode, "1NZ-FE");
  assert.equal(engineByJdmFrame({ frame: "NCP101234567" })?.engineCode, "2NZ-FE");
});

test("кузова с двумя моторами в таблицу не попали", () => {
  for (const body of ["JZX100", "JZX110", "ZRT260", "ZRT265", "ST210", "NSP130", "ZRE142", "ZRE144", "NT30"]) {
    assert.equal(JDM_BODY_ENGINE.some((row) => row.body === body), false, body);
  }
  // Airtrek CU2W: атмо и Turbo-R под одним кодом 4G63 — масло разошлось бы.
  assert.equal(JDM_BODY_ENGINE.some((row) => row.body === "CU2W"), false);
  assert.equal(engineByJdmFrame({ frame: "CU2W-0123456", make: "MITSUBISHI", engineDisplacementCc: 1997 }), null);
});

test("кей-кары с атмо и турбо под одним кодом мотора в таблицу не попали (ревью 30.09)", () => {
  // eK Sport H81W/H82W и Toppo H82A: 3G83 атмо и интеркулер-турбо. Турбо
  // руководство запрещает 5W-30 — мотор по кузову не должен вести к записи,
  // где масло общее на оба исполнения. eK B11W и i HA1W — то же с 3B20.
  for (const body of ["H81W", "H82W", "H82A", "B11W", "HA1W"]) {
    assert.equal(JDM_BODY_ENGINE.some((row) => row.body === body), false, body);
  }
  // Сценарий ревью: eK Sport turbo H81W-0123456, 657 см³ — мотора по кузову нет.
  assert.equal(engineByJdmFrame({ frame: "H81W-0123456", make: "MITSUBISHI", engineDisplacementCc: 657 }), null);
  assert.equal(engineByJdmFrame({ frame: "H82A-0123456", make: "MITSUBISHI", engineDisplacementCc: 657 }), null);
});

test("японские коды Celica и Land Cruiser 100: ZZT230/ZZT231 и HDJ101", () => {
  assert.equal(engineByJdmFrame({ frame: "ZZT231-0012345", make: "TOYOTA", engineDisplacementCc: 1795 })?.engineCode, "2ZZ-GE");
  assert.equal(engineByJdmFrame({ frame: "ZZT230-0012345", make: "TOYOTA", engineDisplacementCc: 1794 })?.engineCode, "1ZZ-FE");
  assert.equal(engineByJdmFrame({ frame: "HDJ101-0012345", make: "TOYOTA", engineDisplacementCc: 4163 })?.engineCode, "1HD-FTE");
  // Опечатка toyota-club и не японский код больше не строки таблицы.
  for (const body of ["ZZE230", "ZZE231", "HDJ100"]) {
    assert.equal(JDM_BODY_ENGINE.some((row) => row.body === body), false, body);
  }
});

test("4A30 без заводского документа на кузов: мотор называется, масло — «подтвердить»", () => {
  // Pajero Mini H51A/H56A и Toppo BJ H41A/H46A: запись 4A30 собрана по
  // руководствам Kix H59A и Pajero Mini H53A/H58A.
  for (const frame of ["H56A-0123456", "H51A-0123456", "H41A-0123456", "H46A-0123456"]) {
    const result = engineByJdmFrame({ frame, make: "MITSUBISHI", engineDisplacementCc: 659 });
    assert.equal(result?.engineCode, "4A30", frame);
    assert.match(result?.oilUnconfirmed ?? "", /в справочнике нет/, frame);
  }
  // У H53A/H58A руководство Mitsubishi есть — пометки нет.
  assert.equal(engineByJdmFrame({ frame: "H58A-0123456", make: "MITSUBISHI", engineDisplacementCc: 659 })?.oilUnconfirmed, null);
  assert.equal(engineByJdmFrame({ frame: "H57A0029434", make: "MITSUBISHI", engineDisplacementCc: 1090 })?.oilUnconfirmed, null);
});

test("модели японского рынка: каталог США их не знает", () => {
  assert.equal(isJapanOnlyModel("MITSUBISHI", "PAJERO JR"), true);
  assert.equal(isJapanOnlyModel("MITSUBISHI MOTORS", "Pajero Junior 1.1"), true);
  assert.equal(isJapanOnlyModel("Mitsubishi", "TOPPO BJ WIDE"), true);
  assert.equal(isJapanOnlyModel("Mitsubishi", "eK Sport"), true);
  assert.equal(isJapanOnlyModel("Toyota", "ALPHARD HYBRID"), true);
  assert.equal(isJapanOnlyModel("Toyota", "Land Cruiser Prado"), true);
  // Имена, которые в США есть: RockAuto по ним спрашивается.
  assert.equal(isJapanOnlyModel("Honda", "CR-V"), false);
  assert.equal(isJapanOnlyModel("Toyota", "Camry"), false);
  assert.equal(isJapanOnlyModel("Toyota", "Land Cruiser"), false);
  assert.equal(isJapanOnlyModel("Mitsubishi", "Pajero"), false);
  assert.equal(isJapanOnlyModel("Nissan", "Cube"), false);
  // Чужая марка с тем же именем — не японская модель.
  assert.equal(isJapanOnlyModel("Peugeot", "Partner"), false);
  assert.equal(isJapanOnlyModel("", "Pajero JR"), false);
});

test("мотор по модели без номера кузова: только модели, покрытые таблицей целиком", () => {
  // Сценарий ревью: MITSUBISHI / PAJERO JR / 1996 / 1090 см³ — ручной подбор.
  const junior = engineByJdmModel({ make: "MITSUBISHI", model: "PAJERO JR", year: "1996", engineDisplacementCc: "1090" });
  assert.equal(junior?.engineCode, "4A31");
  assert.deepEqual(junior?.bodies, ["H57A"]);
  assert.equal(junior?.label, "Мотор по модели Pajero Junior: 4A31");
  assert.equal(junior?.oilUnconfirmed, null);
  assert.equal(engineByJdmModel({ make: "Mitsubishi", model: "Pajero Junior", year: 1997 })?.engineCode, "4A31");
  // Объём и год обязаны сойтись.
  assert.equal(engineByJdmModel({ make: "MITSUBISHI", model: "PAJERO JR", year: "1996", engineDisplacementCc: "1500" }), null);
  assert.equal(engineByJdmModel({ make: "MITSUBISHI", model: "PAJERO JR", year: "2005", engineDisplacementCc: "1090" }), null);
  // Toppo BJ Wide — два кузова, мотор один.
  const wide = engineByJdmModel({ make: "MITSUBISHI", model: "TOPPO BJ WIDE", year: "2000", engineDisplacementCc: "1094" });
  assert.equal(wide?.engineCode, "4A31");
  assert.deepEqual(wide?.bodies, ["H43A", "H48A"]);
  // Pajero Mini 1996 — первое поколение: масло 4A30 «подтвердить».
  const mini = engineByJdmModel({ make: "MITSUBISHI", model: "PAJERO MINI", year: "1996", engineDisplacementCc: "659" });
  assert.equal(mini?.engineCode, "4A30");
  assert.match(mini?.oilUnconfirmed ?? "", /H51A\/H56A/);
  // Pajero Mini 2005 — только H53A/H58A с руководством Mitsubishi.
  assert.equal(engineByJdmModel({ make: "MITSUBISHI", model: "PAJERO MINI", year: "2005", engineDisplacementCc: "659" })?.oilUnconfirmed, null);
  // Модели, которые таблица покрывает не целиком, по модели мотор не получают:
  // у Mark II JZX100 (1JZ-GE и 1JZ-GTE) в таблице нет, а JZX105 есть.
  assert.equal(engineByJdmModel({ make: "TOYOTA", model: "MARK II", year: "1998", engineDisplacementCc: "2491" }), null);
  assert.equal(engineByJdmModel({ make: "TOYOTA", model: "HARRIER", year: "2015", engineDisplacementCc: "1986" }), null);
  assert.equal(engineByJdmModel({ make: "MITSUBISHI", model: "TOPPO BJ", year: "2000", engineDisplacementCc: "659" }), null);
});

test("японские кей-кары и массовые кузова", () => {
  assert.equal(engineByJdmFrame({ frame: "H58A-0123456", make: "MITSUBISHI", engineDisplacementCc: 659 })?.engineCode, "4A30");
  assert.equal(engineByJdmFrame({ frame: "H56A0123456", make: "MITSUBISHI", engineDisplacementCc: 659 })?.engineCode, "4A30");
  assert.equal(engineByJdmFrame({ frame: "H43A-0123456", make: "MITSUBISHI", engineDisplacementCc: 1094 })?.engineCode, "4A31");
  assert.equal(engineByJdmFrame({ frame: "H42A-0123456", make: "MITSUBISHI", engineDisplacementCc: 657 })?.engineCode, "3G83");
  assert.equal(engineByJdmFrame({ frame: "GD1-1234567", make: "HONDA", engineDisplacementCc: 1339 })?.engineCode, "L13A");
  assert.equal(engineByJdmFrame({ frame: "JB23W-123456", make: "SUZUKI", engineDisplacementCc: 658 })?.engineCode, "K6A");
  assert.equal(engineByJdmFrame({ frame: "BZ11-123456", make: "NISSAN", engineDisplacementCc: 1386 })?.engineCode, "CR14DE");
  assert.equal(engineByJdmFrame({ frame: "ACV30-0123456", make: "TOYOTA", engineDisplacementCc: 2362 })?.engineCode, "2AZ-FE");
  assert.equal(engineByJdmFrame({ frame: "UA11003618", make: "HONDA", engineDisplacementCc: "2000" })?.engineCode, "G20A");
});

test("имя модели из подписи строки — для подбора без модели в документе", () => {
  assert.equal(jdmModelName("Pajero Junior 1995–1998"), "Pajero Junior");
  assert.equal(jdmModelName("Toppo BJ 1998–2002 (турбо), 2WD"), "Toppo BJ");
  assert.equal(jdmModelName("Mark II / Chaser / Cresta 1996–2001, 2WD"), "Mark II");
  assert.equal(jdmModelName("Probox/Succeed 2002–2014, 2WD"), "Probox");
  assert.equal(jdmModelName("Mark II 2000–2004; Verossa 2001–2004, 2WD"), "Mark II");
  assert.equal(jdmModelName("Land Cruiser 100 1998–2007, 4WD"), "Land Cruiser 100");
  assert.equal(jdmModelName("Pajero iO 1998–2007 (3 двери)"), "Pajero iO");
  // Каждая строка таблицы даёт непустое имя.
  for (const row of JDM_BODY_ENGINE) assert.ok(jdmModelName(row.models).length >= 1, row.body);
});

test("каждая строка таблицы с источником и объёмом", () => {
  for (const row of JDM_BODY_ENGINE) {
    assert.ok(row.source.length > 10, row.body);
    assert.ok(/^https:\/\//.test(row.sourceUrl), row.body);
    assert.ok(row.liters >= 0.5 && row.liters <= 6, row.body);
  }
  assert.equal(new Set(JDM_BODY_ENGINE.map((row) => row.body)).size, JDM_BODY_ENGINE.length);
});
