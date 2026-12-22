import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTransactionId, parseTextReceipt, sha256, validateReceipt } from "../src/lib/receipt-verifier.ts";

const expectation = {
  amountTiyn: 1_800_000,
  recipient: "Руслан",
  earliestPaidAt: new Date("2026-08-08T09:00:00+05:00"),
  latestPaidAt: new Date("2026-08-08T10:00:00+05:00"),
};

test("нормализует идентификатор для уникального сравнения", () => {
  assert.equal(normalizeTransactionId(" kz 83-920.177 "), "KZ83-920177");
});

test("принимает совпадающий чек", () => {
  const result = validateReceipt(
    { transactionId: "KZ-83920177", amountTiyn: 1_800_000, recipient: "Руслан", paidAt: "2026-08-08T09:30:00+05:00" },
    expectation,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.reasons, []);
});

test("отклоняет неправильную сумму и получателя", () => {
  const result = validateReceipt(
    { transactionId: "KZ-83920178", amountTiyn: 1_700_000, recipient: "Другой получатель", paidAt: "2026-08-08T09:30:00+05:00" },
    expectation,
  );
  assert.equal(result.ok, false);
  assert.equal(result.reasons.length, 2);
});

test("читает структурированный тестовый чек", () => {
  const parsed = parseTextReceipt("ID: KZ-83920177\nAMOUNT: 18000 KZT\nRECIPIENT: Руслан\nDATE: 2026-08-08T09:30:00+05:00");
  assert.equal(parsed.transactionId, "KZ-83920177");
  assert.equal(parsed.amountTiyn, 1_800_000);
  assert.equal(parsed.recipient, "Руслан");
});

test("одинаковые файлы имеют одинаковый отпечаток", () => {
  assert.equal(sha256("receipt"), sha256("receipt"));
  assert.notEqual(sha256("receipt"), sha256("edited receipt"));
});
