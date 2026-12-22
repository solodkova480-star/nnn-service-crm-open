import assert from "node:assert/strict";
import test from "node:test";
import { buildCompletionMessage } from "../src/lib/whatsapp-messages.ts";
import { resolveExtraServices, extraServiceLabel, EXTRA_SERVICES } from "../src/lib/extra-services.ts";

/**
 * Карточка, которая уходит клиенту после работы.
 *
 * Три вещи здесь легко сломать незаметно: срок замены коробки (он в разы
 * длиннее моторного, а раньше показывался общей цифрой по минимуму), пробег
 * (механик мог его не назвать — одометр не видно) и дополнительные услуги
 * (их подписи не должны приходить с чужого экрана).
 */

const base = {
  customerName: "Айдос",
  make: "Toyota",
  model: "Camry",
  plate: "777 ABC 02",
  items: [{ system: "engine" as const, productName: "Ravenol 5W-30", actualVolumeMl: 4200 }],
};

test("двигатель и коробка называют свои сроки, а не общий минимум", () => {
  const message = buildCompletionMessage({
    ...base,
    mileageKm: 120_000,
    nextServiceKm: 130_000,
    nextService: [
      { system: "engine", nextServiceKm: 130_000 },
      { system: "transmission", nextServiceKm: 180_000 },
    ],
    items: [
      base.items[0],
      { system: "transmission", productName: "Ravenol ATF", actualVolumeMl: 6000 },
    ],
  });
  assert.match(message, /Двигатель — около 130\s?000 км/, "срок мотора назван отдельно");
  assert.match(message, /Коробка — около 180\s?000 км/, "коробке нельзя подставлять моторный интервал");
});

test("пробег не назвали — карточка о нём молчит, а не пишет ноль", () => {
  const message = buildCompletionMessage({ ...base, mileageKm: null, nextServiceKm: null });
  assert.doesNotMatch(message, /Пробег/i, "выдуманная цифра в истории хуже её отсутствия");
  assert.doesNotMatch(message, /\b0 км/);
  assert.match(message, /работа по Toyota Camry \(777 ABC 02\) завершена/);
});

test("дополнительные услуги попадают в карточку", () => {
  const message = buildCompletionMessage({
    ...base,
    mileageKm: 90_000,
    nextServiceKm: 100_000,
    nextService: [{ system: "engine", nextServiceKm: 100_000 }],
    extraServices: ["Замена антифриза", "Замена фильтра кондиционера"],
  });
  assert.match(message, /Дополнительно:/);
  assert.match(message, /Замена антифриза/);
  assert.match(message, /Замена фильтра кондиционера/);
});

test("карточка заканчивается благодарностью", () => {
  const message = buildCompletionMessage({ ...base, mileageKm: 50_000, nextServiceKm: null });
  assert.match(message, /Спасибо, что пользуетесь услугами NNN SERVICE!$/);
});

test("подписи услуг берутся из справочника, чужой текст отбрасывается", () => {
  const resolved = resolveExtraServices(["coolant", "нет-такой-услуги", "cabin-filter", "coolant"]);
  assert.deepEqual(resolved.map((service) => service.id), ["coolant", "cabin-filter"], "неизвестный код и повтор не проходят");
  assert.equal(resolved[0].label, "Замена антифриза", "подпись ставит сервер, а не тот, кто прислал запрос");
  assert.equal(extraServiceLabel("<script>"), null);
});

test("у каждой услуги справочника свой код и непустая подпись", () => {
  const ids = EXTRA_SERVICES.map((service) => service.id);
  assert.equal(new Set(ids).size, ids.length, "одинаковые коды перезаписали бы друг друга в истории");
  for (const service of EXTRA_SERVICES) {
    assert.match(service.id, /^[a-z][a-z0-9-]{2,39}$/);
    assert.ok(service.label.length > 3);
  }
});
