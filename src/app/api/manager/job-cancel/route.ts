import { audit, getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { notifyCustomer } from "@/lib/client-notifications.server";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { getSettingNumber, SETTING_KEYS } from "@/lib/settings.server";
import { ensurePaymentRefundsSchema, listJobPayments, recordJobRefund, REFUND_METHOD_LABEL } from "@/lib/payment-refunds.server";
import { returnServiceFluid, listJobServices, type JobService } from "@/lib/job-services.server";
import { returnPickedCanisters } from "@/lib/canister-picks.server";
import { serviceOilMarkupPercent } from "@/lib/oil-catalog-pricing.server";
import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { ensureExtraServicesSchema } from "@/lib/extra-services.server";
import { adjustWarehouseStock, ensureWarehouseSchema, WarehouseItemNotFoundError } from "@/lib/warehouse";
import { accrueJobEarning, earningsForJob, ensureJobEarningsSchema } from "@/lib/job-earnings.server";
import { ensureShiftSchema, shiftForCompletedJob } from "@/lib/mechanic-shifts.server";

export const runtime = "nodejs";

/**
 * Отмена заказа менеджером.
 *
 * До этого отменить работу было нечем: клиент оплатил, уехал не дождавшись — и
 * заказ оставался открытым навсегда. Последствия копились: масло держалось в
 * резерве, деньги за несделанную работу попадали в выручку владельца, а машину
 * нельзя было принять заново — приёмка отвечала «по этой машине уже идёт
 * работа». Единственным выходом была правка базы руками.
 *
 * Отмена закрывает всё разом: QR умирает, масло возвращается в доступный
 * остаток (резерв считается только по открытым работам), машина снова
 * принимается. Деньги трогаем только по решению менеджера: вернули клиенту —
 * в кассе появляется строка возврата на всю невозвращённую сумму (платёж
 * остаётся принятым: деньги в тот день действительно приняли); оставили в
 * кассе — остаётся как есть и в сводке виден как «деньги отменённых заказов».
 */
const schema = z.object({
  jobId: z.number().int().positive(),
  // Причина обязательна: отмена оплаченной работы должна быть объяснима.
  reason: z.string().trim().min(5).max(300),
  /** Деньги вернули клиенту (иначе остаются в кассе как есть). */
  refund: z.boolean().default(false),
  /**
   * Сколько вернули, тенге. Пусто или 0 — весь невозвращённый остаток. Когда
   * механик успел сделать половину, менеджер возвращает только за несделанное.
   */
  refundAmountKzt: z.number().int().min(0).max(100_000_000).optional(),
});

/**
 * Что уже сделано по заказу и сколько это стоит — чтобы предложить сумму
 * возврата за несделанное, а не «всё или ничего».
 *
 * Стоимость сделанного: залитое масло по цене поста за фактический объём плюс
 * детали услуг (фильтр, поставленный вместе с первой позицией) и цена работ,
 * зафиксированная в строках заказа. Это предложение, менеджер его правит.
 */
async function doneValueTiyn(db: ReturnType<typeof getDb>, jobId: number, doneCount: number, services: JobService[]): Promise<number> {
  if (doneCount === 0) return 0;
  await ensureOilMarkupSchema(db).catch(() => undefined);
  const markup = await serviceOilMarkupPercent(db).catch(() => 30);
  const oil = await db.prepare(`SELECT COALESCE(ROUND(SUM(ji.actual_volume_ml * COALESCE(p.sale_price_per_liter_tiyn,
        CASE WHEN c.cost_per_liter_tiyn > 0
          THEN ROUND(ROUND(c.cost_per_liter_tiyn * (1 + COALESCE(p.markup_percent, ?) / 100.0)) / 100.0) * 100
          ELSE p.price_per_liter_tiyn END) / 1000.0)), 0) AS tiyn
    FROM service_job_items ji JOIN products p ON p.id = ji.product_id JOIN containers c ON c.id = ji.container_id
    WHERE ji.job_id = ? AND ji.actual_volume_ml IS NOT NULL`).get<{ tiyn: number }>(markup, jobId).catch(() => ({ tiyn: 0 }));
  const parts = services.reduce((sum, service) => sum + Number(service.partPriceTiyn ?? 0) + Number(service.laborPriceTiyn ?? 0) + Number(service.fluidPriceTiyn ?? 0), 0);
  return Number(oil?.tiyn ?? 0) + parts;
}

/** Предложение по возврату перед отменой: сколько принято, что сделано, сколько вернуть. */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const jobId = Number(new URL(request.url).searchParams.get("jobId"));
  if (!Number.isInteger(jobId) || jobId <= 0) return Response.json({ error: "Укажите заказ" }, { status: 400 });
  const db = getDb();
  try {
    await ensurePaymentRefundsSchema(db);
    await ensureExtraServicesSchema(db).catch(() => undefined);
    const job = await db.prepare(`SELECT j.code, j.status,
        (SELECT COUNT(*) FROM service_job_items ji WHERE ji.job_id = j.id) AS totalItems,
        (SELECT COUNT(*) FROM service_job_items ji WHERE ji.job_id = j.id AND ji.actual_volume_ml IS NOT NULL) AS doneItems
      FROM service_jobs j WHERE j.id = ?`).get<{ code: string; status: string; totalItems: number; doneItems: number }>(jobId);
    if (!job) return Response.json({ error: "Заказ не найден" }, { status: 404 });
    const payments = (await listJobPayments(db, jobId)).filter((payment) => payment.status === "confirmed");
    const paidTiyn = payments.reduce((sum, payment) => sum + payment.amountTiyn, 0);
    const availableTiyn = payments.reduce((sum, payment) => sum + payment.availableTiyn, 0);
    const services = (await listJobServices(db, [jobId]).catch(() => new Map<number, JobService[]>())).get(jobId) ?? [];
    const doneCount = Number(job.doneItems ?? 0);
    const doneTiyn = await doneValueTiyn(db, jobId, doneCount, services);
    // Предложение округляем до сотни тенге вниз по возврату — клиенту не отдают 3 712 ₸.
    const suggested = doneCount === 0 ? availableTiyn : Math.max(0, Math.floor((availableTiyn - doneTiyn) / 10_000) * 10_000);
    return Response.json({
      jobCode: job.code, jobStatus: job.status, paidTiyn, availableTiyn,
      totalItems: Number(job.totalItems ?? 0), doneItems: doneCount, doneValueTiyn: doneTiyn,
      suggestedRefundTiyn: Math.min(availableTiyn, suggested),
    });
  } catch (error) {
    return managerRouteFailure("manager/job-cancel", request, error, "Не удалось посчитать возврат");
  }
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Укажите заказ и причину отмены (не короче 5 символов)" }, { status: 400 });
  }
  const { jobId, reason, refund, refundAmountKzt } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  // Ставку спрашиваем до транзакции: при первом обращении настройки готовят
  // свою таблицу, а подготовка схемы внутри чужой транзакции встаёт намертво.
  // В соседнем маршруте, отмене позиции, это уже сделано именно так.
  const earningPerItemTiyn = await getSettingNumber(SETTING_KEYS.mechanicEarningPerItemTiyn, 300000, db);
  if (refund) await ensurePaymentRefundsSchema(db);
  // Доплаты и детали заказа — в таблице, которая заводится на лету: до транзакции.
  await ensureExtraServicesSchema(db).catch(() => undefined);
  await ensureJobEarningsSchema(db).catch(() => undefined);
  await ensureShiftSchema(db).catch(() => undefined);

  try {
    const result = await db.transaction(async (tx) => {
      const job = await tx.prepare(`SELECT j.id, j.code, j.status, j.customer_id AS customerId, j.vehicle_id AS vehicleId,
          j.payment_id AS paymentId, j.mechanic_id AS mechanicId, mp.amount_tiyn AS amountTiyn, v.make, v.model, v.plate,
          j.warranty_for_job_id AS warrantyForJobId,
          (SELECT o.mechanic_id FROM service_jobs o WHERE o.id = j.warranty_for_job_id) AS originalMechanicId
        FROM service_jobs j
        JOIN manager_payments mp ON mp.id = j.payment_id
        JOIN vehicles v ON v.id = j.vehicle_id
        WHERE j.id = ? FOR UPDATE`)
        .get<{ id: number; code: string; status: string; customerId: number; vehicleId: number; paymentId: number; mechanicId: number; amountTiyn: number; make: string; model: string; plate: string; warrantyForJobId: number | null; originalMechanicId: number | null }>(jobId);
      if (!job) throw new Error("Заказ не найден");
      if (!["ready", "in_progress"].includes(job.status)) throw new Error("Заказ уже завершён или отменён");

      // Сколько масла возвращается в доступный остаток. Физически из бочки
      // ничего не списывалось — оно лишь было забронировано под этот заказ.
      const reserved = await tx.prepare(`SELECT COALESCE(SUM(expected_volume_ml), 0) AS ml
        FROM service_job_items WHERE job_id = ? AND actual_volume_ml IS NULL`).get<{ ml: number }>(jobId);

      // Отмена не отменяет уже сделанного. Механик мог закрыть одну систему из
      // двух — масло из бочки ушло, машина обслужена, — а клиент передумал
      // доделывать вторую. Раньше отмена просто ставила статус «отменён», и
      // строки начисления не появлялось вовсе: работа сделана, а в ведомости
      // её нет. Соседний маршрут, отмена одной позиции, в такой же ситуации
      // ставку начисляет — два способа отменить одно и то же расходились в
      // деньгах механика.
      const doneItems = await tx.prepare(`SELECT COUNT(*) AS total FROM service_job_items
        WHERE job_id = ? AND actual_volume_ml IS NOT NULL`).get<{ total: number }>(jobId);
      const doneCount = Number(doneItems?.total ?? 0);
      // Переделка своего же брака по гарантии ставки не даёт — как и при
      // обычном закрытии такой работы: два пути к одному итогу платили разное.
      const sameMechanicRedo = Boolean(job.warrantyForJobId) && Number(job.originalMechanicId ?? 0) === Number(job.mechanicId ?? -1);
      if (doneCount > 0 && job.mechanicId) {
        // Ставка за сделанное теперь начисляется при частичном закрытии. Тут —
        // только работам, закрытым частично до этой правки (строки ещё нет).
        const accrued = await earningsForJob(tx, jobId);
        if (!accrued.length && !sameMechanicRedo) {
          await accrueJobEarning(tx, { jobId, employeeId: Number(job.mechanicId), amountTiyn: earningPerItemTiyn * doneCount });
        }
        // Сделанная часть — рабочий день механика: смена открывается по ней
        // так же, как по закрытой работе, иначе ставка есть, а в табеле пусто.
        await shiftForCompletedJob(tx, Number(job.mechanicId), new Date().toISOString());
      }

      const revoked = await tx.prepare("DELETE FROM service_job_tokens WHERE job_id = ?").run(jobId);
      const cancelled = await tx.prepare(`UPDATE service_jobs SET status = 'cancelled'
        WHERE id = ? AND status IN ('ready', 'in_progress')`).run(jobId);
      if (cancelled.changes !== 1) throw new Error("Заказ уже завершён или отменён");

      // Возврат — отдельная строка кассы в день выдачи денег, а не сторно
      // платежа: сторно задним числом худит тот день, когда деньги приняли, и
      // закрытая касса перестаёт сходиться. Платёж, по которому уже всё
      // вернули частями, отмену не останавливает — возвращать просто нечего.
      // Возврат — по ВСЕМ платежам заказа: основному и доплатам за услуги,
      // добавленным на посту. Раньше возвращался только основной, и доплата
      // оставалась «принятой» после того, как менеджер уже отдал за неё деньги.
      let refundedTiyn = 0;
      let refundMethod: string | null = null;
      let refundedPayments = 0;
      if (refund) {
        try {
          const recorded = await recordJobRefund(tx, {
            jobId, jobCode: job.code, customerId: Number(job.customerId), reason, actor, auditAction: "job_cancelled_refund",
            // Частичный возврат: механик сделал половину — возвращают за вторую.
            amountTiyn: refundAmountKzt && refundAmountKzt > 0 ? refundAmountKzt * 100 : undefined,
          });
          refundedTiyn = recorded.amountTiyn;
          refundMethod = recorded.method;
          refundedPayments = recorded.refunds.length;
        } catch (error) {
          // «Уже возвращено всё» отмену не останавливает — возвращать просто нечего.
          if (!(error instanceof Error && /возвращено всё/.test(error.message))) throw error;
        }
      }

      // Детали со склада, списанные под заказ: работу не делали — фильтр не
      // ставили, он возвращается на полку. Если механик уже закрыл часть
      // позиций, детали могли встать на машину — тогда оставляем списанными
      // и говорим об этом в ответе.
      let partsReturned = 0;
      let fluidReturnedMl = 0;
      const services: JobService[] = (await listJobServices(tx, [jobId]).catch(() => new Map<number, JobService[]>())).get(jobId) ?? [];
      const withParts = services.filter((service) => service.warehouseItemId);
      // Канистры, купленные на приёмке целиком, — назад на полку по каждой
      // незакрытой позиции: масло из них ещё не залито.
      const openItems = await tx.prepare("SELECT id FROM service_job_items WHERE job_id = ? AND actual_volume_ml IS NULL")
        .all<{ id: number }>(jobId);
      for (const item of openItems) {
        fluidReturnedMl += await returnPickedCanisters(tx, { jobId, itemId: Number(item.id), note: `Возврат на полку: заказ ${job.code} отменён, канистры не вскрывали` });
      }
      // Антифриз и прочие жидкости, списанные при оплате, — назад в тару, если
      // к работе не приступали. Начали — жидкость уже в машине.
      if (doneCount === 0) {
        for (const service of services.filter((entry) => entry.fluidVolumeMl > 0)) {
          fluidReturnedMl += await returnServiceFluid(tx, { jobId, serviceId: service.id, note: `Возврат в тару: заказ ${job.code} отменён, «${service.label}» не делали` });
        }
      }
      if (withParts.length && doneCount === 0) {
        await ensureWarehouseSchema(tx).catch(() => undefined);
        for (const service of withParts) {
          await adjustWarehouseStock(tx, Number(service.warehouseItemId), 1, job.code,
            `Возврат на склад: заказ ${job.code} отменён, «${service.label}» не ставили`,
            (warehouseTx, itemId, action, details) => audit(actor.actorType, actor.actorId, action, "warehouse_item", itemId, { ...details, jobCode: job.code, via: "job-cancel" }, warehouseTx))
            .then(() => { partsReturned += 1; })
            .catch((error) => { if (!(error instanceof WarehouseItemNotFoundError)) throw error; });
        }
      }

      await audit(actor.actorType, actor.actorId, "job_cancelled", "service_job", jobId, {
        jobCode: job.code, previousStatus: job.status, reason, refund, paidForItems: doneCount,
        amountTiyn: Number(job.amountTiyn), refundedTiyn, refundMethod, refundedPayments, partsReturned, fluidReturnedMl,
        partsKeptOnCar: doneCount > 0 ? withParts.length : 0,
        releasedMl: Number(reserved?.ml ?? 0), revokedTokens: revoked.changes,
      }, tx);

      // Клиент должен узнать об отмене из приложения, а не по факту приезда.
      await notifyCustomer({
        customerId: Number(job.customerId),
        vehicleId: Number(job.vehicleId),
        kind: "job_cancelled",
        title: `Заказ ${job.code} отменён`,
        body: `${job.make} ${job.model} (${job.plate}): ${reason}.${refundedTiyn > 0
          ? ` Оплата возвращена ${REFUND_METHOD_LABEL[refundMethod as keyof typeof REFUND_METHOD_LABEL] ?? ""}: ${Math.round(refundedTiyn / 100).toLocaleString("ru-KZ")} ₸.`
          : " По оплате свяжитесь с менеджером."}`,
      }, tx);

      return {
        jobCode: job.code,
        releasedMl: Number(reserved?.ml ?? 0),
        refundedTiyn,
        refundMethod,
        refundedPayments,
        partsReturned,
        partsKeptOnCar: doneCount > 0 ? withParts.length : 0,
      };
    });
    return Response.json({ cancelled: true, ...result });
  } catch (error) {
    return managerRouteFailure("manager/job-cancel", request, error, "Не удалось отменить заказ");
  }
}
