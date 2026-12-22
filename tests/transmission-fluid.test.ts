import assert from "node:assert/strict";
import test from "node:test";

import { TRANSMISSION_FLUID_REFERENCE, findTransmissionFluids } from "../src/lib/transmission-fluid-reference.ts";
import { enrichTransmissionSpecifications, transmissionFilterNotes } from "../src/lib/transmission-enrichment.ts";
import type { OilSpecification } from "../src/lib/oil-provider-chain.ts";

const catalogue = (over: Partial<OilSpecification> = {}): OilSpecification => ({
  component: "Коробка передач",
  system: "transmission",
  viscosity: "ATF",
  approvals: [],
  capacity: "",
  note: "",
  source: "Каталог",
  ...over,
});

test("год выпуска решает, какая жидкость в коробке Toyota", () => {
  const modern = findTransmissionFluids({ make: "Toyota", model: "Camry", year: 2018, kind: "automatic" });
  assert.equal(modern[0]?.fluid, "ATF WS");
  const old = findTransmissionFluids({ make: "Toyota", model: "Camry", year: 2004, kind: "automatic" });
  assert.equal(old[0]?.fluid, "ATF T-IV");
});

test("вариаторной жидкости не место в машине с обычным автоматом", () => {
  // «Camry» не должна совпасть с записью «Camry Hybrid»: у гибрида
  // планетарный трансэксл и ATF WS, а у обычной Camry — восьмиступенчатый
  // автомат. Вариаторной жидкости здесь нет ни в одном исполнении.
  const camry = findTransmissionFluids({ make: "Toyota", model: "Camry", year: 2018 });
  assert.equal(camry.some((entry) => entry.kind === "cvt"), false);

  const corolla = findTransmissionFluids({ make: "Toyota", model: "Corolla", year: 2015 });
  assert.equal(corolla.some((entry) => entry.kind === "cvt"), true);
});

test("гибридный трансэксл заправляется ATF, а не CVT-жидкостью", () => {
  const prius = findTransmissionFluids({ make: "Toyota", model: "Prius", year: 2016, kind: "cvt" });
  assert.match(prius[0]?.fluid ?? "", /ATF WS/);
  assert.equal(prius[0]?.filter, "integrated");
});

test("вариатор Nissan получает жидкость своего поколения", () => {
  const modern = findTransmissionFluids({ make: "Nissan", model: "Qashqai", year: 2018, kind: "cvt" });
  assert.equal(modern[0]?.fluid, "CVT NS-3");
  const old = findTransmissionFluids({ make: "Nissan", model: "Qashqai", year: 2011, kind: "cvt" });
  assert.equal(old[0]?.fluid, "CVT NS-2");
  assert.match(modern[0]?.warning ?? "", /NS-2/);
});

test("сухой и мокрый робот VW не смешиваются", () => {
  const robots = findTransmissionFluids({ make: "Volkswagen", model: "Polo", year: 2019, kind: "dct" });
  const codes = robots.map((entry) => entry.gearboxCode);
  // Оба агрегата показываются менеджеру: выбирает тот, у кого машина перед глазами.
  assert.deepEqual([...codes].sort(), ["DQ200", "DQ250"]);

  // Каталог назвал агрегат прямо — берётся жидкость именно этого агрегата.
  const enriched = enrichTransmissionSpecifications(
    [catalogue({ variantCode: "DSG 0AM (DQ200) 7/1", viscosity: "ATF" })],
    { make: "Volkswagen", model: "Polo", year: 2019 },
  );
  const dry = enriched.find((item) => item.variantCode === "DSG 0AM (DQ200) 7/1");
  assert.equal(dry?.viscosity, "DSG G 052 512");
  assert.deepEqual(dry?.approvals, ["VW G 052 512 A2"]);
});

test("голое «ATF» из каталога дополняется заводским допуском", () => {
  const enriched = enrichTransmissionSpecifications(
    [catalogue({ variantCode: "A6GF1 6/1" })],
    { make: "Hyundai", model: "Elantra", year: 2017 },
  );
  const automatic = enriched.find((item) => item.variantCode === "A6GF1 6/1");
  assert.equal(automatic?.viscosity, "ATF SP-IV");
  assert.ok(automatic?.approvals.includes("Hyundai/Kia ATF SP-IV"));
  assert.match(automatic?.note ?? "", /SP-III и SP-IV не взаимозаменяемы/);
});

test("позиция коробки без вязкости и допусков не показывается", () => {
  const enriched = enrichTransmissionSpecifications(
    [catalogue({ viscosity: "", approvals: [], component: "" })],
    { make: "Kia", model: "K5", year: 2021 },
  );
  assert.equal(enriched.some((item) => !item.viscosity.trim() && !item.approvals.length), false);
  // Взамен пустышки менеджер получает содержательную запись из справочника.
  assert.ok(enriched.some((item) => item.viscosity === "ATF SP-IV"));
});

test("одна и та же коробка из двух каталожных строк схлопывается", () => {
  const enriched = enrichTransmissionSpecifications(
    [catalogue({ variantCode: "A6GF1 6/1" }), catalogue({ variantCode: "A6GF1 6/1 (EU)" })],
    { make: "Kia", model: "Sorento", year: 2020 },
  );
  const automatics = enriched.filter((item) => item.viscosity === "ATF SP-IV");
  assert.equal(automatics.length, 1);
});

test("про фильтр коробки говорится по-разному в зависимости от конструкции", () => {
  const dry = transmissionFilterNotes({ make: "Volkswagen", model: "Polo", year: 2019 }, 0);
  assert.ok(dry.some((note) => /DQ200.*нет по конструкции/.test(note)));

  const integrated = transmissionFilterNotes({ make: "Hyundai", model: "Elantra", year: 2017 }, 0);
  assert.ok(integrated.some((note) => /несъёмный/.test(note)));

  const replaceable = transmissionFilterNotes({ make: "Subaru", model: "Forester", year: 2017 }, 0);
  assert.ok(replaceable.some((note) => /артикул.*не подобрался/.test(note)));

  // Артикул нашёлся — про сменный фильтр напоминать не нужно.
  const found = transmissionFilterNotes({ make: "Subaru", model: "Forester", year: 2017 }, 3);
  assert.equal(found.some((note) => /не подобрался/.test(note)), false);
});

test("незнакомая марка не получает выдуманных допусков", () => {
  assert.deepEqual(findTransmissionFluids({ make: "Tesla", model: "Model 3", year: 2022 }), []);
  const untouched = enrichTransmissionSpecifications([catalogue()], { make: "Tesla", model: "Model 3", year: 2022 });
  assert.equal(untouched[0]?.viscosity, "ATF");

  // Молчать нельзя: карточка фильтра коробки теперь на экране, и пустая
  // карточка читается как «фильтра нет». Но и придумывать нечего — говорим
  // ровно то, что есть: заводских данных по этой коробке у CRM нет.
  const notes = transmissionFilterNotes({ make: "Tesla", model: "Model 3", year: 2022 }, 0);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /нет заводских данных/i);
  assert.ok(
    !/ATF|CVT|SP-IV|WS\b/i.test(notes[0]!),
    `в заметке не должно быть названий жидкостей: ${notes[0]}`,
  );

  // Когда артикулы всё же нашлись, карточка понятна и без этой оговорки.
  assert.deepEqual(transmissionFilterNotes({ make: "Tesla", model: "Model 3", year: 2022 }, 2), []);
});

test("моторное масло обогащение коробки не трогает", () => {
  const engine: OilSpecification = {
    component: "Моторное масло", system: "engine", viscosity: "5W-30",
    approvals: ["API SN"], capacity: "4,5 л", note: "", source: "Каталог",
  };
  const enriched = enrichTransmissionSpecifications([engine], { make: "Toyota", model: "Camry", year: 2018 });
  const untouched = enriched.find((item) => item.system === "engine");
  assert.deepEqual(untouched, engine);
});

test("сменный фильтр коробки назван сменным, даже когда артикул нашёлся", () => {
  // Карточка «Фильтр коробки» вернулась на экран приёмки, и одного артикула в
  // ней мало: у соседних машин той же марки фильтр бывает несъёмным. Механик,
  // привыкший промывать сетку, должен видеть, что здесь другой случай —
  // деталь заказывается и ставится новая.
  const found = transmissionFilterNotes({ make: "Subaru", model: "Forester", year: 2017 }, 2);

  assert.ok(
    found.some((note) => /фильтр сменный/i.test(note)),
    `нет пометки про сменный фильтр: ${found.join(" | ")}`,
  );
  assert.ok(
    !found.some((note) => /не подобрался/i.test(note)),
    "артикул найден — жаловаться не на что",
  );
});

test("несъёмный фильтр остаётся несъёмным независимо от найденных артикулов", () => {
  // Промывается сетка или меняется поддон в сборе — отдельной детали нет, и
  // случайный артикул из каталога этого не отменяет.
  const withParts = transmissionFilterNotes({ make: "Hyundai", model: "Elantra", year: 2017 }, 3);

  assert.ok(withParts.some((note) => /несъёмный/i.test(note)));
  assert.ok(!withParts.some((note) => /фильтр сменный/i.test(note)));
});

test("заметка говорит про тот агрегат, который подобран, а не про все сразу", () => {
  // У Corolla в справочнике и автомат, и вариатор. Пока карточка фильтра
  // коробки была скрыта, это никого не трогало; теперь обе строки легли бы
  // рядом на экран приёмки, и менеджеру пришлось бы гадать, какая из них про
  // машину перед ним.
  const cvt = transmissionFilterNotes({ make: "Toyota", model: "Corolla", year: 2015 }, 2, [{
    component: "Вариатор CVT", system: "transmission", viscosity: "CVT Fluid FE",
    approvals: [], capacity: "", note: "", source: "Каталог",
  }]);
  assert.equal(cvt.length, 1, cvt.join(" | "));
  assert.match(cvt[0]!, /Вариатор/);

  // Агрегат не определён — показываем всё, что знаем: лишняя строка лучше
  // молчания про несъёмный фильтр.
  const unknown = transmissionFilterNotes({ make: "Toyota", model: "Corolla", year: 2015 }, 2, []);
  assert.ok(unknown.length > 1, unknown.join(" | "));
});

test("код агрегата в спецификации сильнее его типа", () => {
  // У Polo сухой робот DQ200 и мокрый DQ250 — оба «робот DCT», но фильтр есть
  // только у второго. Ошибиться здесь значит отправить механика искать деталь,
  // которой в коробке нет.
  const dry = transmissionFilterNotes({ make: "Volkswagen", model: "Polo", year: 2019 }, 2, [{
    component: "Робот DCT DQ200", system: "transmission", viscosity: "DSG DQ200",
    approvals: [], capacity: "", note: "", source: "Каталог",
  }]);

  assert.equal(dry.length, 1, dry.join(" | "));
  assert.match(dry[0]!, /DQ200/);
  assert.match(dry[0]!, /нет по конструкции/);
});

test("машина только с механикой получает честный ответ, а не пустую карточку", () => {
  // Сплошной прогон по каталогу показал два десятка машин, по которым CRM
  // молчала вовсе: старые Lada с одной лишь механикой. Заметки по механике
  // намеренно пропускаются — у машины с автоматом строка про неё лишняя, —
  // но когда других агрегатов нет, молчание читается как «фильтр не нашли».
  const manual = transmissionFilterNotes({ make: "Lada", model: "Kalina", year: 2012 }, 0);

  assert.equal(manual.length, 1, manual.join(" | "));
  assert.match(manual[0]!, /МКПП/);
  assert.match(manual[0]!, /нет по конструкции/);
});

test("у машины с автоматом строка про механику не появляется", () => {
  // Обратная сторона: сервис меняет жидкость в автомате, и «в механике фильтра
  // не бывает» там только мешает.
  const automatic = transmissionFilterNotes({ make: "Toyota", model: "Camry", year: 2018 }, 0);

  assert.ok(automatic.length > 0);
  assert.ok(!automatic.some((note) => /МКПП/.test(note)), automatic.join(" | "));
});

test("новые записи не расползаются на соседние машины", () => {
  // Сравнение моделей в справочнике идёт по вхождению строки: «S5» совпадает и
  // с «JS5», а это другая машина другого года и с другой коробкой. Границы лет
  // держат записи на своих местах — без них механик JS5 получил бы наряд на
  // механику, которой у него нет.
  assert.equal(findTransmissionFluids({ make: "JAC", model: "JS5", year: 2022 }).length, 0);
  assert.equal(findTransmissionFluids({ make: "JAC", model: "S3", year: 2019 }).length, 0);

  const s5 = findTransmissionFluids({ make: "JAC", model: "S5", year: 2018 });
  assert.equal(s5.length, 2, "у S5 две механики с разным объёмом заливки");
  assert.deepEqual([...s5.map((entry) => entry.drainRefillLitres)].sort(), [2.1, 3]);

  // Infiniti QX50 до 2019 года — совсем другая машина, с автоматом. Записи по
  // нему нет, и вариаторную выдавать ему нельзя.
  assert.equal(findTransmissionFluids({ make: "Infiniti", model: "QX50", year: 2015 }).length, 0);
  const qx50 = findTransmissionFluids({ make: "Infiniti", model: "QX50", year: 2021 });
  assert.equal(qx50[0]?.fluid, "CVT NS-3");
  assert.equal(qx50[0]?.filter, "replaceable");
});

test("полный объём коробки доезжает до менеджера, а не теряется по дороге", async () => {
  // Camry 3.5: частичная замена 3,5 л, полная заправка 7,5 л. Сервис, который
  // сливает всё, по одной первой цифре зальёт вдвое меньше нужного.
  const { enrichTransmissionSpecifications } = await import("../src/lib/transmission-enrichment.ts");

  const fromScratch = enrichTransmissionSpecifications([], { make: "Toyota", model: "Camry", year: 2007 });
  const automatic = fromScratch.find((spec) => spec.transmissionType === "automatic");
  assert.ok(automatic, "для Camry должна найтись запись автомата");
  assert.match(automatic!.capacity, /3[.,]5 л при частичной замене/);
  assert.match(automatic!.capacity, /7[.,]5 л полный объём/);

  // Тот же полный объём должен уцелеть и когда запись обогащает уже найденную
  // каталогом спецификацию — раньше на этом пути он терялся.
  const enriched = enrichTransmissionSpecifications([{
    component: "Автоматическая коробка", system: "transmission", transmissionType: "automatic",
    viscosity: "ATF WS", approvals: ["Toyota ATF WS"], capacity: "", note: "", source: "каталог",
  }], { make: "Toyota", model: "Camry", year: 2007 });
  const enrichedAutomatic = enriched.find((spec) => spec.transmissionType === "automatic");
  assert.ok(enrichedAutomatic);
  assert.match(enrichedAutomatic!.capacity, /7[.,]5 л полный объём/);
});

test("версии N получают свою жидкость, а не масло сухого DCT", () => {
  // У i30 N, Kona N, Veloster N и Elantra N стоит мокрый 8DCT с двумя
  // контурами. Обычный DCTF 70W API GL-4 от гражданских i30 туда заливать
  // нельзя — коробка этого не переживёт.
  const gt = findTransmissionFluids({ make: "Hyundai", model: "i30", year: 2021 })
    .find((entry) => entry.kind === "dct");
  const n = findTransmissionFluids({ make: "Hyundai", model: "i30 N", year: 2021 })
    .find((entry) => entry.kind === "dct");

  assert.ok(gt && n, "обе записи должны находиться");
  assert.notEqual(gt!.fluid, n!.fluid, "жидкости у гражданской версии и у N разные");
  assert.match(n!.fluid, /Wet DCT/i);
  assert.ok((n!.totalLitres ?? 0) > (gt!.totalLitres ?? 0), "у мокрого 8DCT объём заметно больше");
});

test("у Ford под именем PowerShift две разные коробки", () => {
  const dry = findTransmissionFluids({ make: "Ford", model: "Focus", year: 2014 })
    .find((entry) => entry.kind === "dct");
  const wet = findTransmissionFluids({ make: "Ford", model: "Mondeo", year: 2014 })
    .find((entry) => entry.kind === "dct");

  assert.ok(dry && wet);
  assert.equal(dry!.totalLitres, 1.8, "сухой 6DCT250 — вся заправка 1,8 л");
  assert.equal(wet!.totalLitres, 7.3, "мокрый 6DCT450 — 7,3 л");
  assert.notEqual(dry!.fluid, wet!.fluid, "жидкости разные, перепутать нельзя");
});

test("машины без вариатора его жидкости не получают", () => {
  // У Aveo, Cobalt, Logan и Sandero вариатора не было вовсе: механика и
  // обычный автомат. Раньше справочник предлагал им жидкость агрегата,
  // которого на машине нет.
  for (const [make, model] of [["Chevrolet", "Aveo"], ["Chevrolet", "Cobalt"],
    ["Renault", "Logan"], ["Renault", "Sandero"]] as const) {
    const cvt = findTransmissionFluids({ make, model, year: 2018 }).find((entry) => entry.kind === "cvt");
    assert.equal(cvt, undefined, `${make} ${model}: вариатора у этой машины нет`);
  }
});

test("у сухих коробок полная замена не бывает вдвое больше частичной", () => {
  // Обратная сторона Camry: там 3,5 против 7,5, а у сухих агрегатов слив
  // забирает почти всё, и «полный» объём равен сливу. Выдумывать разницу
  // нельзя — зальют лишнее.
  for (const [make, code] of [["Volkswagen", "DQ200"], ["Skoda", "DQ200"]] as const) {
    const entry = TRANSMISSION_FLUID_REFERENCE.find((row) => row.make === make && row.gearboxCode === code);
    assert.ok(entry, `${make} ${code} должен быть в справочнике`);
    assert.equal(entry!.totalLitres, entry!.drainRefillLitres,
      `${make} ${code}: вся заправка сливается целиком`);
  }
});
