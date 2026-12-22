import { audit, getDb } from "@/lib/db";
import { parseTextReceipt, sha256, validateReceipt } from "@/lib/receipt-verifier";
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { publicRequestOrigin } from "@/lib/public-origin";
import { rateLimitResponse } from "@/lib/rate-limit";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

const MAX_FILE_BYTES = 5 * 1024 * 1024;

class ReceiptDuplicateError extends Error {}
class OrderStateChangedError extends Error {}

function isUniqueConstraint(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error
    && (error.code === "SQLITE_CONSTRAINT_UNIQUE" || error.code === "23505"));
}

export async function POST(request: Request) {
  const limited = rateLimitResponse(request, "receipts-verify", 10, 15 * 60_000);
  if (limited) return limited;
  if (process.env.NODE_ENV === "production" && process.env.ENABLE_LEGACY_CLIENT_RECEIPTS !== "true") {
    return NextResponse.json({ error: "Оплату подтверждает менеджер NNN SERVICE" }, { status: 403 });
  }
  const db = getDb();
  const form = await request.formData();
  const file = form.get("receipt");
  const orderId = Number(form.get("orderId"));
  if (!(file instanceof File) || !Number.isInteger(orderId)) {
    return NextResponse.json({ error: "Нужны заказ и файл чека" }, { status: 400 });
  }
  if (file.size === 0 || file.size > MAX_FILE_BYTES) {
    return NextResponse.json({ error: "Размер чека должен быть от 1 байта до 5 МБ" }, { status: 400 });
  }

  const order = await db.prepare(`SELECT id, amount_tiyn AS amountTiyn, created_at AS createdAt
    FROM orders WHERE id = ? AND status IN ('awaiting_payment', 'receipt_verified')`).get(orderId) as
    | { id: number; amountTiyn: number; createdAt: string }
    | undefined;
  if (!order) return NextResponse.json({ error: "Заказ не найден или уже закрыт" }, { status: 404 });

  const buffer = Buffer.from(await file.arrayBuffer());
  const fileHash = sha256(buffer);
  const textFields = file.type === "text/plain" ? parseTextReceipt(buffer.toString("utf8")) : {};
  const transactionId = String(textFields.transactionId ?? form.get("transactionId") ?? "");
  const amountKzt = Number(textFields.amountTiyn ? textFields.amountTiyn / 100 : form.get("amountKzt"));
  const recipient = String(textFields.recipient ?? form.get("recipient") ?? "");
  const paidAt = String(textFields.paidAt ?? form.get("paidAt") ?? "");
  const expectedRecipient = process.env.PAYMENT_RECIPIENT ?? "Тимур";

  const validation = validateReceipt(
    { transactionId, amountTiyn: Math.round(amountKzt * 100), recipient, paidAt },
    {
      amountTiyn: order.amountTiyn,
      recipient: expectedRecipient,
      earliestPaidAt: new Date(new Date(order.createdAt).getTime() - 15 * 60_000),
      latestPaidAt: new Date(Date.now() + 5 * 60_000),
    },
  );

  if (!validation.ok) {
    await audit("customer", 1, "receipt_rejected", "order", orderId, { reasons: validation.reasons, fileHash });
    return NextResponse.json({ status: "rejected", reasons: validation.reasons }, { status: 422 });
  }

  const token = randomBytes(32).toString("base64url");
  const tokenHash = sha256(token);
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

  let result: number;
  try {
    result = await db.transaction(async (tx) => {
      const lockedOrder = await tx.prepare(`SELECT id FROM orders
        WHERE id=? AND status IN ('awaiting_payment', 'receipt_verified') FOR UPDATE`).get(orderId);
      if (!lockedOrder) throw new OrderStateChangedError("Заказ уже открыт механиком, закрыт или отменён");

      const duplicate = await tx.prepare(`SELECT order_id AS orderId
        FROM receipts WHERE transaction_id = ? OR file_sha256 = ?`).get(validation.transactionId, fileHash) as
        | { orderId: number }
        | undefined;
      if (duplicate) throw new ReceiptDuplicateError(String(duplicate.orderId));

      const receipt = await tx.prepare(`INSERT INTO receipts
        (order_id, transaction_id, file_sha256, original_name, mime_type, amount_tiyn, recipient, paid_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'verified')`).run(
        orderId,
        validation.transactionId,
        fileHash,
        file.name,
        file.type || "application/octet-stream",
        Math.round(amountKzt * 100),
        recipient,
        paidAt,
      );
      const receiptId = Number(receipt.lastInsertRowid);
      await tx.prepare(`INSERT INTO service_tokens (order_id, receipt_id, token_hash, expires_at)
        VALUES (?, ?, ?, ?)`).run(orderId, receiptId, tokenHash, expiresAt);
      const changed = await tx.prepare(`UPDATE orders SET status = 'receipt_verified', payment_status = 'receipt_verified'
        WHERE id = ? AND status IN ('awaiting_payment', 'receipt_verified')`).run(orderId);
      if (changed.changes !== 1) throw new OrderStateChangedError("Состояние заказа изменилось во время проверки чека");
      await audit("customer", 1, "receipt_verified", "order", orderId, { receiptId, expiresAt }, tx);
      return receiptId;
    });
  } catch (error) {
    if (error instanceof ReceiptDuplicateError || isUniqueConstraint(error)) {
      await audit("customer", 1, "receipt_duplicate", "order", orderId, {
        duplicateOrderId: error instanceof ReceiptDuplicateError ? Number(error.message) || undefined : undefined,
      });
      return NextResponse.json(
        { status: "duplicate", error: "Этот чек или идентификатор операции уже использован" },
        { status: 409 },
      );
    }
    if (error instanceof OrderStateChangedError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }

  const payload = `${publicRequestOrigin(request)}/mechanic?token=${encodeURIComponent(token)}`;
  const qrDataUrl = await QRCode.toDataURL(payload, {
    width: 320,
    margin: 2,
    errorCorrectionLevel: "M",
    color: { dark: "#10231b", light: "#ffffff" },
  });

  return NextResponse.json({
    status: "verified",
    receiptId: result,
    expiresAt,
    token,
    qrDataUrl,
  });
}
