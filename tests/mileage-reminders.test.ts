import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PLAUSIBLE_DAILY_KM, dailyKmBetween, estimateReminder, estimatedMileage, parseServiceInterval, plausibleDailyKmBetween } from "../src/lib/mileage-reminders.ts";

test("двигатель планируется через 5000 км по среднему пробегу", () => {
  const result = estimateReminder({ system: "engine", mileageKm: 100_000, estimatedDailyKm: 50, from: new Date("2026-01-01T00:00:00Z") });
  assert.equal(result.targetMileageKm, 105_000);
  assert.equal(result.daysUntilDue, 100);
  assert.equal(result.scheduledAt.toISOString(), "2026-04-11T00:00:00.000Z");
});

test("коробка планируется через 20000 км", () => {
  const result = estimateReminder({ system: "transmission", mileageKm: 40_000, estimatedDailyKm: 100, from: new Date("2026-01-01T00:00:00Z") });
  assert.equal(result.targetMileageKm, 60_000);
  assert.equal(result.daysUntilDue, 200);
});

test("оценочный пробег растёт по дням", () => {
  assert.equal(estimatedMileage({ mileageKm: 10_000, estimatedDailyKm: 40, estimatedAt: new Date("2026-01-01T00:00:00Z"), now: new Date("2026-01-11T00:00:00Z") }), 10_400);
});

test("заводской интервал из справочника важнее константы", () => {
  assert.deepEqual(parseServiceInterval("Change 10000 km/ 6 months"), { intervalKm: 10_000, intervalMonths: 6 });
  assert.deepEqual(parseServiceInterval("15 000 км / 12 месяцев"), { intervalKm: 15_000, intervalMonths: 12 });
  assert.deepEqual(parseServiceInterval("every 10,000 km"), { intervalKm: 10_000, intervalMonths: null });
  assert.deepEqual(parseServiceInterval("1 year"), { intervalKm: null, intervalMonths: 12 });
  assert.deepEqual(parseServiceInterval(""), { intervalKm: null, intervalMonths: null });

  // 80 км в день: 10 000 км набегают за 125 дней — раньше заводских 6 месяцев.
  const result = estimateReminder({
    system: "engine", mileageKm: 120_000, estimatedDailyKm: 80,
    serviceInterval: "Change 10000 km/ 6 months", from: new Date("2026-01-01T00:00:00Z"),
  });
  assert.equal(result.targetMileageKm, 130_000);
  assert.equal(result.dueBy, "mileage");
  assert.equal(result.daysUntilDue, 125);

  // Те же 10 000 км при 50 км в день — это 200 дней, и тогда раньше наступает
  // заводской срок в полгода.
  const byCalendar = estimateReminder({
    system: "engine", mileageKm: 120_000, estimatedDailyKm: 50,
    serviceInterval: "Change 10000 km/ 6 months", from: new Date("2026-01-01T00:00:00Z"),
  });
  assert.equal(byCalendar.dueBy, "calendar");
  assert.equal(byCalendar.scheduledAt.toISOString(), "2026-07-01T00:00:00.000Z");
});

test("малоезжая машина приезжает по календарю, а не через четыре года", () => {
  // Дача, 3 км в день: по километрам замена уехала бы на 2031 год.
  const result = estimateReminder({
    system: "engine", mileageKm: 80_000, estimatedDailyKm: 3, from: new Date("2026-01-01T00:00:00Z"),
  });
  assert.equal(result.dueBy, "calendar");
  assert.equal(result.scheduledAt.toISOString(), "2027-01-01T00:00:00.000Z");

  const factory = estimateReminder({
    system: "engine", mileageKm: 80_000, estimatedDailyKm: 3,
    serviceInterval: "Change 10000 km/ 6 months", from: new Date("2026-01-01T00:00:00Z"),
  });
  assert.equal(factory.scheduledAt.toISOString(), "2026-07-01T00:00:00.000Z");
});

test("прогноз не накручивает дальше цели следующей замены", () => {
  // Машина полгода стояла: без потолка приложение показало бы +9 000 км и «просрочено».
  const projected = estimatedMileage({
    mileageKm: 145_000, estimatedDailyKm: 50, capKm: 150_000,
    estimatedAt: new Date("2026-01-01T00:00:00Z"), now: new Date("2026-07-01T00:00:00Z"),
  });
  assert.equal(projected, 150_000);
});

test("темп считается по двум отметкам одометра", () => {
  assert.equal(dailyKmBetween(
    { mileageKm: 100_000, at: new Date("2026-01-01T00:00:00Z") },
    { mileageKm: 101_000, at: new Date("2026-01-21T00:00:00Z") },
  ), 50);
  // Машина стояла — темп честно нулевой, но не отрицательный и не меньше 1.
  assert.equal(dailyKmBetween(
    { mileageKm: 100_000, at: new Date("2026-01-01T00:00:00Z") },
    { mileageKm: 100_000, at: new Date("2026-07-01T00:00:00Z") },
  ), 1);
  // Слишком близкие или обратные отметки темп не дают.
  assert.equal(dailyKmBetween(
    { mileageKm: 100_000, at: new Date("2026-01-01T00:00:00Z") },
    { mileageKm: 100_100, at: new Date("2026-01-01T06:00:00Z") },
  ), null);
  assert.equal(dailyKmBetween(
    { mileageKm: 100_000, at: new Date("2026-01-01T00:00:00Z") },
    { mileageKm: 99_000, at: new Date("2026-02-01T00:00:00Z") },
  ), null);
});

test("неправдоподобный темп по двум отметкам не идёт в прогноз", () => {
  // Вчера 100 000 на приёмке, сегодня клиент вводит 149 000 (скачок ≤ 50 000
  // пропускается): 49 000 км/день — опечатка, а не темп. На бою такой темп
  // ещё и не проходит CHECK на estimated_daily_km (≤ 5000).
  const earlier = { mileageKm: 100_000, at: new Date("2026-01-01T00:00:00Z") };
  assert.equal(dailyKmBetween(earlier, { mileageKm: 149_000, at: new Date("2026-01-02T00:00:00Z") }), 49_000, "сырой замер остаётся сырым");
  assert.equal(plausibleDailyKmBetween(earlier, { mileageKm: 149_000, at: new Date("2026-01-02T00:00:00Z") }), null);
  // Граница коридора — как у пересчёта при закрытии работы: 500 ещё темп, 501 — уже нет.
  assert.equal(MAX_PLAUSIBLE_DAILY_KM, 500);
  assert.equal(plausibleDailyKmBetween(earlier, { mileageKm: 100_500, at: new Date("2026-01-02T00:00:00Z") }), 500);
  assert.equal(plausibleDailyKmBetween(earlier, { mileageKm: 100_501, at: new Date("2026-01-02T00:00:00Z") }), null);
  // Обычный темп проходит как есть; близкие и обратные отметки — по-прежнему null.
  assert.equal(plausibleDailyKmBetween(earlier, { mileageKm: 101_000, at: new Date("2026-01-21T00:00:00Z") }), 50);
  assert.equal(plausibleDailyKmBetween(earlier, { mileageKm: 99_000, at: new Date("2026-02-01T00:00:00Z") }), null);
});
