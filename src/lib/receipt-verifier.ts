import { createHash } from "node:crypto";

export type ReceiptCandidate = {
  transactionId: string;
  amountTiyn: number;
  recipient: string;
  paidAt: string;
};

export type ReceiptExpectation = {
  amountTiyn: number;
  recipient: string;
  earliestPaidAt: Date;
  latestPaidAt: Date;
};

export function normalizeTransactionId(value: string) {
  return value.trim().toUpperCase().replace(/[^A-ZА-ЯЁ0-9-]/g, "");
}

export function normalizePerson(value: string) {
  return value.trim().toLocaleLowerCase("ru").replace(/\s+/g, " ");
}

export function sha256(buffer: Buffer | string) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function validateReceipt(
  candidate: ReceiptCandidate,
  expectation: ReceiptExpectation,
) {
  const reasons: string[] = [];
  const transactionId = normalizeTransactionId(candidate.transactionId);
  const paidAt = new Date(candidate.paidAt);

  if (transactionId.length < 6) reasons.push("Идентификатор операции слишком короткий");
  if (candidate.amountTiyn !== expectation.amountTiyn) reasons.push("Сумма не совпадает с заказом");
  if (!normalizePerson(candidate.recipient).includes(normalizePerson(expectation.recipient))) {
    reasons.push("Получатель не совпадает");
  }
  if (Number.isNaN(paidAt.getTime())) reasons.push("Некорректная дата платежа");
  if (paidAt < expectation.earliestPaidAt || paidAt > expectation.latestPaidAt) {
    reasons.push("Платеж вне допустимого временного интервала");
  }

  return { ok: reasons.length === 0, reasons, transactionId };
}

export function parseTextReceipt(text: string): Partial<ReceiptCandidate> {
  const lines = Object.fromEntries(
    text
      .split(/\r?\n/)
      .map((line) => line.split(/:(.*)/s).slice(0, 2).map((part) => part.trim()))
      .filter(([key, value]) => key && value)
      .map(([key, value]) => [key.toUpperCase(), value]),
  );
  const amount = lines.AMOUNT ? Number(lines.AMOUNT.replace(/[^0-9.,]/g, "").replace(",", ".")) : undefined;

  return {
    transactionId: lines.ID ?? lines.TRANSACTION_ID,
    amountTiyn: Number.isFinite(amount) ? Math.round((amount as number) * 100) : undefined,
    recipient: lines.RECIPIENT,
    paidAt: lines.DATE ?? lines.PAID_AT,
  };
}
