import assert from "node:assert/strict";
import test from "node:test";
import { almatyDay, buildStoUsageReport, readStoMark, type StoUsageRow } from "../src/lib/sto-usage.ts";

/** Отчёт «СТО»: масло без цены — литры по СТО, маслу и дням; незалитое — отдельно. */
const row = (patch: Partial<StoUsageRow>): StoUsageRow => ({
  itemId: 1, jobId: 1, jobCode: "NNN-1", status: "completed", system: "engine", productId: 10, productName: "United 10W-40",
  volumeMl: 4000, done: true, breakIn: false, workshopId: 3, workshopName: "СТО Мотор", at: "2026-10-03T06:00:00.000Z",
  plate: "", car: "", ...patch,
});

test("отметка читается из selection_evidence; без неё — null", () => {
  assert.deepEqual(readStoMark('{"stoNoCharge":{"workshopId":3,"workshopName":"СТО"},"breakIn":true}'), { mark: { workshopId: 3, workshopName: "СТО" }, breakIn: true });
  assert.equal(readStoMark('{"workshopDebt":{"workshopId":3}}'), null);
  assert.equal(readStoMark("не json"), null);
  assert.equal(readStoMark({ stoNoCharge: { workshopId: 0 } }), null);
});

test("день по Алматы: 20:30 UTC — уже следующий день", () => {
  assert.equal(almatyDay("2026-10-02T20:30:00.000Z"), "2026-10-03");
  assert.equal(almatyDay("2026-10-03 05:00:00"), "2026-10-03");
});

test("итоги: машины, залито, обкаточное, ждёт заливки; группы по СТО и маслу", () => {
  const report = buildStoUsageReport([
    row({ itemId: 1, jobId: 1, volumeMl: 4000, breakIn: true }),
    row({ itemId: 2, jobId: 1, system: "transmission", productId: 20, productName: "ATF", volumeMl: 3000 }),
    row({ itemId: 3, jobId: 2, workshopId: 5, workshopName: "СТО Восток", volumeMl: 5000, at: "2026-10-02T06:00:00.000Z" }),
    row({ itemId: 4, jobId: 3, volumeMl: 4500, done: false }),
  ]);
  assert.equal(report.total.cars, 3);
  assert.equal(report.total.volumeMl, 12000);
  assert.equal(report.total.breakInMl, 4000);
  assert.equal(report.total.pendingMl, 4500);
  assert.equal(report.total.workshops, 2);
  const motor = report.byWorkshop.find((group) => group.key === "3")!;
  assert.equal(motor.cars, 2);
  assert.equal(motor.volumeMl, 7000);
  assert.equal(motor.pendingMl, 4500);
  assert.deepEqual(motor.oils.map((oil) => oil.label), ["United 10W-40", "ATF"]);
  assert.deepEqual(report.byDay.map((day) => day.key), ["2026-10-03", "2026-10-02"], "свежий день первым");
});
