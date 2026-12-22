import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { specificationFromAnswer, isTrustedSourceUrl, isPlausibleCapacity, isManufacturerSite } = await import("../src/lib/ai-oil.server.ts");

/**
 * Резервная ступень спрашивает языковую модель о машинах, которых нет ни в
 * одном каталоге. Модель отвечает уверенно даже когда не знает, а с веб-поиском
 * приносит первый подходящий сайт: на живой проверке по Ford Transit она выдала
 * 8,8 литра со ссылки на агрегатор при заводских 7,3 — полтора лишних литра в
 * картере. Проверки ниже — единственное, что стоит между этой заявкой и
 * механиком с канистрой.
 */

const query = { vin: "", make: "Ford", model: "Transit", bodyCodes: [], engineCodes: [], engineDisplacementCc: "2198" };

const goodAnswer = {
  found: true,
  viscosity: "5W-30",
  allowedViscosities: ["0W-30"],
  approvals: ["Ford WSS-M2C913-D"],
  capacityLitres: 7.3,
  quote: "Use SAE 5W-30 engine oil that meets Ford specification WSS-M2C913-D",
  sourceName: "Ford Transit Owner's Manual 2018",
  sourceUrl: "https://www.ford.co.uk/owner/resources-and-support/owner-manuals",
};

test("полная заявка с цитатой и официальной ссылкой проходит", () => {
  const [specification] = specificationFromAnswer(goodAnswer, query);
  assert.equal(specification?.viscosity, "5W-30");
  assert.equal(specification?.capacity, "7.3 л с фильтром");
  assert.match(specification?.note ?? "", /сверьте с руководством/i);
  assert.match(specification?.note ?? "", /Цитата/);
  assert.equal(specification?.system, "engine");
});

test("ссылка на агрегатор не принимается", () => {
  // Именно так модель и ошиблась вживую: данные с horovisor вместо руководства.
  const fromAggregator = { ...goodAnswer, capacityLitres: 8.8, sourceUrl: "https://horovisor.com/cars/ford-transit-oil-capacity/" };
  assert.deepEqual(specificationFromAnswer(fromAggregator, query), []);
  for (const url of ["https://www.drive2.ru/l/123", "https://oilclub.ru/topic/1", "https://forum.example.com/t/5"]) {
    assert.equal(isTrustedSourceUrl(url), false, `${url} — перепечатка, доверять нельзя`);
  }
  assert.equal(isTrustedSourceUrl("https://www.ford.co.uk/owner/resources"), true);
  assert.equal(isTrustedSourceUrl("ford.co.uk"), false, "без схемы ссылка непроверяема");
  assert.equal(isTrustedSourceUrl(undefined), false);
});

test("неправдоподобный объём отбрасывается, а вязкость остаётся", () => {
  // 8,8 л на 2,2 литра рабочего объёма — это объём системы, а не замены.
  const overfilled = { ...goodAnswer, capacityLitres: 8.8 };
  const [specification] = specificationFromAnswer(overfilled, query);
  assert.equal(specification?.viscosity, "5W-30");
  assert.equal(specification?.capacity, "", "лишний литр в картере опаснее пустой графы");
  assert.match(specification?.note ?? "", /по щупу/i);
});

test("правдоподобие объёма считается от рабочего объёма мотора", () => {
  assert.equal(isPlausibleCapacity(7.3, 2198), true);
  assert.equal(isPlausibleCapacity(8.8, 2198), false);
  assert.equal(isPlausibleCapacity(4.4, 3497), true);
  assert.equal(isPlausibleCapacity(0.4, 1598), false);
  assert.equal(isPlausibleCapacity(undefined, 1598), false);
  // Рабочий объём неизвестен — остаётся грубый диапазон здравого смысла.
  assert.equal(isPlausibleCapacity(5, undefined), true);
  assert.equal(isPlausibleCapacity(40, undefined), false);
});

test("ответ без цитаты, без класса SAE или с признанием незнания отклоняется", () => {
  assert.deepEqual(specificationFromAnswer({ ...goodAnswer, quote: "" }, query), [], "без цитаты это память модели");
  assert.deepEqual(specificationFromAnswer({ ...goodAnswer, viscosity: "как в мануале" }, query), []);
  assert.deepEqual(specificationFromAnswer({ ...goodAnswer, found: false }, query), []);
  assert.deepEqual(specificationFromAnswer(null, query), []);
});

test("допустимые классы перечисляются отдельно, мусор среди них отсеивается", () => {
  const [specification] = specificationFromAnswer(
    { ...goodAnswer, allowedViscosities: ["0W-30", "5W-30", "любое синтетическое"] },
    query,
  );
  assert.match(specification?.note ?? "", /Допускается также 0W-30/);
  assert.doesNotMatch(specification?.note ?? "", /любое синтетическое/);
});

/**
 * Модель приносит верные цифры и с чужих сайтов — скан руководства на
 * carmanualsonline, таблица на сайте автосалона. Проверить их там нечем:
 * владелец сайта перепечатает таблицу с ошибкой, и мы этого не заметим.
 */
test("с неофициального сайта берётся вязкость, но не объём", () => {
  const fromScan = { ...goodAnswer, sourceUrl: "https://www.carmanualsonline.info/honda-fit-2015-owners-manual/44" };
  const [specification] = specificationFromAnswer(fromScan, { ...query, make: "Honda" });
  assert.equal(specification?.viscosity, "5W-30");
  assert.equal(specification?.capacity, "");
  assert.match(specification?.note ?? "", /не сайт производителя/i);
});

test("сайт производителя узнаётся по имени марки и по сервисному домену", () => {
  assert.equal(isManufacturerSite("https://www.ford.co.uk/owner/manuals", "Ford"), true);
  assert.equal(isManufacturerSite("https://meu.chevrolet.com.br/manuals/tracker.pdf", "Chevrolet"), true);
  assert.equal(isManufacturerSite("https://assets.mbvans.com/manual.pdf", "Mercedes-Benz"), true);
  assert.equal(isManufacturerSite("https://www.fordservicecontent.com/Content", "Ford"), true);
  assert.equal(isManufacturerSite("https://zatonevkredit.ru/repair_manuals/raw", "Toyota"), false);
  assert.equal(isManufacturerSite("https://www.carmanualsonline.info/honda-fit", "Honda"), false);
});
