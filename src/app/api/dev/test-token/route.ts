import { audit, getDb } from "@/lib/db";
import { sha256 } from "@/lib/receipt-verifier";
import { randomBytes, randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { publicRequestOrigin } from "@/lib/public-origin";
import { z } from "zod";

export const runtime = "nodejs";

const schema = z.object({ orderId: z.number().int().positive() });

export async function POST(request: Request) {
  const requestHost = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "").split(",")[0].trim().toLowerCase();
  const isLocalRequest = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(requestHost) || /^\[::1\](:\d+)?$/.test(requestHost);
  if (process.env.NODE_ENV !== "development" || !isLocalRequest) {
    return Response.json({ error: "Тестовый режим отключён" }, { status: 404 });
  }

  const parsed = schema.safeParse(await request.json());
  if (!parsed.success) return Response.json({ error: "Некорректный заказ" }, { status: 400 });

  const db = getDb();
  const order = await db.prepare(`SELECT id, amount_tiyn AS amountTiyn
    FROM orders WHERE id = ? AND status IN ('awaiting_payment', 'receipt_verified')`).get(parsed.data.orderId) as
    | { id: number; amountTiyn: number }
    | undefined;
  if (!order) return Response.json({ error: "Заказ не найден или уже закрыт" }, { status: 404 });

  const nonce = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

  await db.transaction(async (tx) => {
    const receipt = await tx.prepare(`INSERT INTO receipts
      (order_id, transaction_id, file_sha256, original_name, mime_type, amount_tiyn, recipient, paid_at, status, reasons)
      VALUES (?, ?, ?, 'dev-test-token.txt', 'text/plain', ?, 'DEV TEST', ?, 'verified', '["development-only"]')`)
      .run(order.id, `DEV-${nonce}`, sha256(`dev:${nonce}`), order.amountTiyn, new Date().toISOString());
    await tx.prepare(`INSERT INTO service_tokens (order_id, receipt_id, token_hash, expires_at)
      VALUES (?, ?, ?, ?)`).run(order.id, Number(receipt.lastInsertRowid), sha256(token), expiresAt);
    await tx.prepare(`UPDATE orders SET status = 'receipt_verified', payment_status = 'receipt_verified' WHERE id = ?`).run(order.id);
    await audit("customer", 1, "development_test_token_created", "order", order.id, { expiresAt }, tx);
  });

  const origin = publicRequestOrigin(request);
  const payload = `${origin}/mechanic?token=${encodeURIComponent(token)}`;
  const qrDataUrl = await QRCode.toDataURL(payload, {
    width: 320,
    margin: 2,
    errorCorrectionLevel: "M",
    color: { dark: "#10231b", light: "#ffffff" },
  });

  return Response.json({ status: "verified", token, expiresAt, qrDataUrl, testMode: true });
}
