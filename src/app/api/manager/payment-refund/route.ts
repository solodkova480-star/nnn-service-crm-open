import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { ensurePaymentRefundsSchema, listJobPayments, listJobRefunds, refundJobPayment, type RefundJobPaymentResult } from "@/lib/payment-refunds.server";
import { ensureExtraServicesSchema } from "@/lib/extra-services.server";
import { prepareRequestKey, replayAfterRace, replayRequest, requestKeyFor, requestKeyHooks, RequestKeyTakenError } from "@/lib/request-keys.server";

export const runtime = "nodejs";

/**
 * Возврат денег клиенту по заказу — частичный или полный, без отмены работы.
 *
 * Пока Kaspi Pay API не подключён, сам перевод менеджер делает руками (в
 * приложении Kaspi или наличными из кассы), а здесь фиксирует факт: сколько,
 * каким способом, почему. Платёж при этом остаётся принятым — он и был принят;
 * касса за день считает приход и возвраты по своим датам.
 */
const schema = z.object({
  jobId: z.number().int().positive(),
  /** 0 — вернуть весь невозвращённый остаток платежа. */
  amountKzt: z.number().int().min(0).max(100_000_000).default(0),
  method: z.enum(["kaspi", "transfer", "cash", "card", "other"]).optional(),
  reason: z.string().trim().min(5).max(300),
  /**
   * Ключ попытки: браузер повторяет его при повторе того же возврата. Ответ
   * не дошёл, менеджер нажал ещё раз — сервер отдаёт прежний ответ, и касса
   * не уменьшается второй раз. Без ключа (старая вкладка) — как раньше.
   */
  requestId: z.string().trim().min(8).max(100).optional().nullable(),
  /**
   * Возврат за снятую услугу уже записан самим снятием, а человек сознательно
   * возвращает ещё столько же. Без флага такой возврат в течение получаса
   * отклоняется с объяснением (BP-06): стойка пока пишет «верните клиенту», и
   * по этому тексту касса уменьшалась дважды.
   */
  confirmAfterAutoRefund: z.boolean().optional(),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Укажите заказ, сумму возврата и причину (не короче 5 символов)" }, { status: 400 });
  }
  const { requestId, confirmAfterAutoRefund, ...input } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  const respond = (result: RefundJobPaymentResult) => ({ status: 200, body: { refunded: true, ...result } });
  try {
    const key = await prepareRequestKey(db, requestKeyFor("manager.payment-refund", requestId, input, `${actor.actorType}:${actor.actorId}`));
    const replay = await replayRequest(db, key);
    if (replay) return replay;
    try {
      // Владелец решает сам: ему повторный возврат той же суммы не запрещается.
      const result = await refundJobPayment(db, { ...input, actor, confirmAfterAutoRefund: Boolean(confirmAfterAutoRefund) || session.role === "owner" }, requestKeyHooks(key, respond));
      const { status, body } = respond(result);
      return Response.json(body, { status });
    } catch (error) {
      if (error instanceof RequestKeyTakenError) return await replayAfterRace(db, key);
      throw error;
    }
  } catch (error) {
    return managerRouteFailure("manager/payment-refund", request, error, "Не удалось записать возврат");
  }
}

/** Что уже возвращали по заказу и сколько ещё можно вернуть. */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const jobId = Number(new URL(request.url).searchParams.get("jobId"));
  if (!Number.isInteger(jobId) || jobId <= 0) return Response.json({ error: "Укажите заказ" }, { status: 400 });
  const db = getDb();
  try {
    await ensurePaymentRefundsSchema(db);
    await ensureExtraServicesSchema(db).catch(() => undefined);
    const job = await db.prepare(`SELECT j.code, j.status, j.payment_id AS paymentId, mp.payment_method AS paymentMethod, mp.status AS paymentStatus
        FROM service_jobs j JOIN manager_payments mp ON mp.id = j.payment_id WHERE j.id = ?`)
      .get<{ code: string; status: string; paymentId: number; paymentMethod: string; paymentStatus: string }>(jobId);
    if (!job) return Response.json({ error: "Заказ не найден" }, { status: 404 });
    // Все платежи заказа — основной и доплаты за услуги: возвращать можно по любому.
    const payments = await listJobPayments(db, jobId);
    const confirmed = payments.filter((payment) => payment.status === "confirmed");
    return Response.json({
      jobCode: job.code, jobStatus: job.status, paymentMethod: job.paymentMethod, paymentStatus: job.paymentStatus,
      paidTiyn: confirmed.reduce((sum, payment) => sum + payment.amountTiyn, 0),
      refundedTiyn: confirmed.reduce((sum, payment) => sum + payment.refundedTiyn, 0),
      availableTiyn: confirmed.reduce((sum, payment) => sum + payment.availableTiyn, 0),
      payments,
      refunds: await listJobRefunds(db, jobId),
    });
  } catch (error) {
    return managerRouteFailure("manager/payment-refund", request, error, "Не удалось прочитать возвраты");
  }
}
