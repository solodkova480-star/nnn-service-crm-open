import assert from "node:assert/strict";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { allocate, cashByDay, cashSummary, paymentLines, stockBalances } from "../src/lib/accounting.ts";
import { buildXlsx, columnLetter, crc32, excelSerial } from "../src/lib/xlsx.ts";

/** Бухгалтерия: раскладка оплаты по строкам, касса по способам и по дням, остатки, сборка xlsx. */

test("allocate делит без потерь тиынов и по весам", () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.equal(allocate(1_000_001, [3.5, 1.2]).reduce((a, b) => a + b, 0), 1_000_001);
  assert.deepEqual(allocate(10, [0, 0]), [5, 5], "нулевые веса — поровну");
  assert.deepEqual(allocate(0, [2, 3]), [0, 0]);
});

test("строки заказа: работы по своей цене, масло — остаток, сумма = оплате", () => {
  const lines = paymentLines({
    amountTiyn: 2_000_000,
    oil: [{ system: "engine", productName: "5W-40", volumeMl: 4_000, done: true }, { system: "transmission", productName: "ATF", volumeMl: 2_000, done: false }],
    extras: [{ paymentId: null, label: "Замена масляного фильтра", partName: "Фильтр", partSku: "W712", partPriceTiyn: 300_000, laborPriceTiyn: 100_000, fluidVolumeMl: 0, fluidPriceTiyn: 0 }],
  });
  assert.equal(lines.reduce((sum, line) => sum + line.amountTiyn, 0), 2_000_000);
  const oil = lines.filter((line) => line.unit === "л");
  assert.deepEqual(oil.map((line) => line.amountTiyn), [1_066_667, 533_333], "1,6 млн тиын по литрам 4:2");
  assert.match(oil[1].note, /ещё не залито/);
  assert.deepEqual(lines.filter((line) => line.unit !== "л").map((line) => [line.itemKind, line.amountTiyn]), [["товар", 300_000], ["услуга", 100_000]]);
});

test("скидка ниже прайса услуг: оплата разносится по их ценам, масло 0", () => {
  const lines = paymentLines({
    amountTiyn: 300_000,
    oil: [{ system: "engine", productName: "5W-30", volumeMl: 4_000, done: true }],
    extras: [{ paymentId: null, label: "Промывка", partPriceTiyn: 0, laborPriceTiyn: 400_000, fluidVolumeMl: 0, fluidPriceTiyn: 0 }],
  });
  assert.equal(lines.reduce((sum, line) => sum + line.amountTiyn, 0), 300_000);
  assert.equal(lines.find((line) => line.unit === "л")?.amountTiyn, 0);
  assert.match(lines.find((line) => line.itemKind === "услуга")!.note, /ниже прайса/);
});

test("жидкость под услугой — товар в литрах; заказ без строк — одна строка услуги", () => {
  const coolant = paymentLines({ amountTiyn: 900_000, oil: [], extras: [{ paymentId: null, label: "Замена антифриза", fluidName: "G12+", fluidVolumeMl: 5_000, fluidPriceTiyn: 600_000, partPriceTiyn: 0, laborPriceTiyn: 300_000 }] });
  assert.deepEqual(coolant.map((line) => [line.item, line.unit, line.quantity, line.amountTiyn]), [["G12+", "л", 5, 600_000], ["Замена антифриза", "усл", 1, 300_000]]);
  assert.deepEqual(paymentLines({ amountTiyn: 5_000, oil: [], extras: [] }).map((line) => line.amountTiyn), [5_000]);
});

test("касса по способам: порядок наличные → Kaspi → карта, возвраты вычитаются", () => {
  const summary = cashSummary([
    { method: "kaspi", jobsTiyn: 500, oilSalesTiyn: 0, partSalesTiyn: 0, shelfTiyn: 0, refundsTiyn: 0 },
    { method: "cash", jobsTiyn: 1_000, oilSalesTiyn: 200, partSalesTiyn: 0, shelfTiyn: 0, refundsTiyn: 0 },
    { method: "cash", jobsTiyn: 0, oilSalesTiyn: 0, partSalesTiyn: 0, shelfTiyn: 0, refundsTiyn: 300 },
  ]);
  assert.deepEqual(summary.rows.map((row) => [row.label, row.inTiyn, row.netTiyn]), [["Наличные", 1_200, 900], ["Kaspi", 500, 500]]);
  assert.equal(summary.total.netTiyn, 1_400);
});

test("касса по дням — по Алматы: 20:30 UTC уже следующий день", () => {
  const days = cashByDay([
    { at: "2026-10-02T20:30:00.000Z", method: "cash", amountTiyn: 100, refund: false },
    { at: "2026-10-03 05:00:00", method: "kaspi", amountTiyn: 50, refund: false },
    { at: "2026-10-03T06:00:00Z", method: "cash", amountTiyn: 30, refund: true },
  ]);
  assert.deepEqual(days.map((day) => [day.day, day.inTiyn, day.refundsTiyn, day.netTiyn]), [["2026-10-03", 150, 30, 120]]);
});

test("остатки считаются от текущего склада назад", () => {
  const balances = stockBalances({ name: "5W-40", category: "масло", unit: "л", current: 150, after: -10, flow: { receipt: 208, service: -40, sale: -5, loss: 0, adjustment: 0 }, unitCostTiyn: 200_000 });
  assert.equal(balances.closing, 160, "после периода ушло ещё 10 л");
  assert.equal(balances.opening, 160 - 163);
  assert.equal(balances.outService, 40);
});

test("xlsx: буквы колонок, CRC32, даты Excel по Алматы, книга открывается как ZIP", () => {
  assert.deepEqual([0, 25, 26, 701].map(columnLetter), ["A", "Z", "AA", "ZZ"]);
  assert.equal(crc32(Buffer.from("123456789")), 0xCBF43926);
  assert.equal(Math.floor(excelSerial("2026-10-02T19:30:00Z")!), Math.floor(excelSerial("2026-10-03 00:00:00+05:00")!), "00:30 по Алматы — тот же день");
  const book = buildXlsx([{ name: "Касса", title: ["Тест"], columns: [{ header: "Способ" }, { header: "Сумма", kind: "money" }], rows: [["Наличные <&>", 1234.5]], totals: ["Итого", 1234.5] }]);
  assert.equal(book.subarray(0, 2).toString(), "PK");
  const text = inflateAll(book);
  assert.match(text, /Наличные &lt;&amp;&gt;/);
  assert.match(text, /<v>1234\.5<\/v>/);
  assert.match(text, /name="Касса"/);
});

/** Все сжатые части ZIP подряд — для проверки содержимого. */
function inflateAll(zip: Buffer): string {
  const out: string[] = [];
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034B50) {
    const size = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extra = zip.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extra;
    out.push(inflateRawSync(zip.subarray(start, start + size)).toString("utf8"));
    offset = start + size;
  }
  return out.join("\n");
}
