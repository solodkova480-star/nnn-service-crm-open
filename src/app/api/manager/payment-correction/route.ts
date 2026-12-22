import { audit, getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { ensurePaymentRefundsSchema, refundedTiynForPayment } from "@/lib/payment-refunds.server";

export const runtime = "nodejs";

/**
 * Исправление суммы платежа.
 *
 * Менеджер ошибся разрядом или пробил не ту услугу — до сих пор поправить это
 * было нечем: платёж создавался при приёмке и больше не менялся. После
 * закрытия работы деньги в отчёте владельца оставались неверными навсегда, а
 * единственным выходом была правка базы руками.
 *
 * Правим не суммой поверх старой записи, а сторнирующей парой: исходный
 * платёж отменяется, рядом встаёт новый с верной суммой и обязательной
 * причиной. В журнале видно, что было, что стало и кто поправил, — а выручка
 * считает только подтверждённые платежи и сходится сама собой.
 */
const schema = z.object({
  jobId: z.number().int().positive(),
  amountKzt: z.number().int().min(0).max(100_000_000),
  reason: z.string().trim().min(5).max(300),
  paymentMethod: z.enum(["kaspi", "transfer", "cash", "card", "other"]).optional(),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Укажите заказ, верную сумму и причину (не короче 5 символов)" }, { status: 400 });
  }
  const { jobId, amountKzt, reason, paymentMethod } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  // Схему возвратов готовим до транзакции: DDL внутри чужой транзакции встаёт намертво.
  await ensurePaymentRefundsSchema(db).catch(() => undefined);

  try {
    const result = await db.transaction(async (tx) => {
      const job = await tx.prepare(`SELECT j.id, j.code, j.status AS jobStatus, j.customer_id AS customerId, j.payment_id AS paymentId,
          mp.amount_tiyn AS amountTiyn, mp.payment_method AS paymentMethod, mp.status, mp.reference,
          mp.created_at AS createdAt
        FROM service_jobs j JOIN manager_payments mp ON mp.id = j.payment_id
        WHERE j.id = ? FOR UPDATE`)
        .get<{ id: number; code: string; jobStatus: string; customerId: number; paymentId: number; amountTiyn: number; paymentMethod: string; status: string; reference: string; createdAt: string | Date }>(jobId);
      if (!job) throw new Error("Заказ не найден");
      if (job.status !== "confirmed") throw new Error("Платёж по этому заказу уже отменён");
      // Сторно платежа, по которому уже выдавали деньги, оставило бы возврат
      // висеть на отменённой строке, а новый платёж встал бы в кассу целиком —
      // приход задвоился бы. Разницу оформляют ещё одним возвратом или доплатой.
      const refunded = await refundedTiynForPayment(tx, job.paymentId).catch(() => 0);
      if (refunded > 0) {
        throw new Error(`По этому платежу уже был возврат ${Math.round(refunded / 100).toLocaleString("ru-KZ")} ₸ — сумму не исправить. Оформите ещё один возврат или доплату отдельной услугой`);
      }
      // По отменённому заказу «исправить сумму» уводило деньги из кассы дня без
      // строки возврата: платёж сторнировался, а куда делись деньги — никто не
      // записал. «Удержали за диагностику» оформляется возвратом остатка —
      // тогда и удержанное, и возвращённое видны в кассе.
      if (job.jobStatus === "cancelled") throw new Error("Заказ отменён — сумму не исправить. Удержанное остаётся в кассе как «деньги отменённых», остальное оформите через «Возврат»");
      const nextAmountTiyn = amountKzt * 100;
      if (nextAmountTiyn === Number(job.amountTiyn)) throw new Error("Сумма та же — исправлять нечего");

      const method = paymentMethod ?? job.paymentMethod;
      // Старый платёж не переписываем: он остаётся в журнале как было.
      await tx.prepare("UPDATE manager_payments SET status = 'cancelled' WHERE id = ?").run(job.paymentId);
      // Дата новой строки — дата исходного платежа, а не сегодняшняя. Выручка
      // считается по created_at, и правка вчерашнего заказа сегодня вычитала
      // всю сумму из вчерашнего дня и добавляла новую в сегодняшний: закрытый
      // день переставал сходиться, а свести кассу за прошлый период было
      // нечем. Деньги остаются в том дне, когда их приняли.
      const correctedId = Number((await tx.prepare(`INSERT INTO manager_payments
        (customer_id, manager_id, amount_tiyn, method, payment_method, status, reference, created_at)
        VALUES (?, 1, ?, ?, ?, 'confirmed', ?, ?)`)
        .run(job.customerId, nextAmountTiyn, method, method, `Исправление платежа #${job.paymentId}`, job.createdAt)).lastInsertRowid);
      await tx.prepare("UPDATE service_jobs SET payment_id = ? WHERE id = ?").run(correctedId, jobId);

      await audit(actor.actorType, actor.actorId, "payment_corrected", "service_job", jobId, {
        jobCode: job.code, fromTiyn: Number(job.amountTiyn), toTiyn: nextAmountTiyn,
        fromPaymentId: job.paymentId, toPaymentId: correctedId, method, reason,
      }, tx);

      return {
        jobCode: job.code, fromTiyn: Number(job.amountTiyn), toTiyn: nextAmountTiyn,
        paymentId: correctedId, method,
      };
    });
    return Response.json({ corrected: true, ...result });
  } catch (error) {
    return managerRouteFailure("manager/payment-correction", request, error, "Не удалось исправить платёж");
  }
}
