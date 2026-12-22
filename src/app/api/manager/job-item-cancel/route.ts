import { audit, getDb } from "@/lib/db";
import { notifyCustomer } from "@/lib/client-notifications.server";
import { issueFirstInvite } from "@/lib/client-invites.server";
import { clientInvitePath } from "@/lib/client-routes";
import { accrueJobEarning, earningsForJob, ensureJobEarningsSchema } from "@/lib/job-earnings.server";
import { publicRequestOrigin } from "@/lib/public-origin";
import { sendWhatsappMessage, wappiConfigured } from "@/lib/wappi.server";
import { buildCompletionMessage } from "@/lib/whatsapp-messages";
import { listJobServices, type JobService } from "@/lib/job-services.server";
import { inspectionsByJob } from "@/lib/job-inspections.server";
import { returnPickedCanisters } from "@/lib/canister-picks.server";
import { describeRecommendations } from "@/lib/inspection-checklist";
import { ratingLink } from "@/lib/job-ratings.server";
import { shiftForCompletedJob } from "@/lib/mechanic-shifts.server";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { getSettingNumber, SETTING_KEYS } from "@/lib/settings.server";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

/**
 * Отмена одной позиции работы.
 *
 * Заказ «двигатель и коробка», а по факту сделали только двигатель: жидкости в
 * коробку не хватило, клиент передумал, агрегат оказался не тот. Работа при
 * этом висит открытой, потому что закрыть её можно было только целиком.
 *
 * Здесь незакрытая позиция отменяется отдельно: масло возвращается в доступный
 * остаток, а если это была последняя незакрытая позиция — работа завершается
 * по факту сделанного и механику начисляется за то, что он действительно
 * сделал. Сумму к возврату клиенту решает менеджер отдельно: платёж
 * исправляется через «Исправить сумму».
 */
const schema = z.object({
  itemId: z.number().int().positive(),
  reason: z.string().trim().min(5).max(300),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Укажите позицию и причину отмены (не короче 5 символов)" }, { status: 400 });
  }
  const { itemId, reason } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  const earningPerItemTiyn = await getSettingNumber(SETTING_KEYS.mechanicEarningPerItemTiyn, 300000, db);
  await ensureJobEarningsSchema(db).catch(() => undefined);

  try {
    const result = await db.transaction(async (tx) => {
      const item = await tx.prepare(`SELECT ji.id, ji.job_id AS jobId, ji.system, ji.expected_volume_ml AS expectedVolumeMl,
          ji.actual_volume_ml AS actualVolumeMl, j.code, j.status, j.mechanic_id AS mechanicId, j.vehicle_id AS vehicleId,
          j.warranty_for_job_id AS warrantyForJobId,
          (SELECT o.mechanic_id FROM service_jobs o WHERE o.id = j.warranty_for_job_id) AS originalMechanicId
        FROM service_job_items ji JOIN service_jobs j ON j.id = ji.job_id
        WHERE ji.id = ? FOR UPDATE`)
        .get<{ id: number; jobId: number; system: string; expectedVolumeMl: number; actualVolumeMl: number | null; code: string; status: string; mechanicId: number; vehicleId: number; warrantyForJobId: number | null; originalMechanicId: number | null }>(itemId);
      // Переделка своего брака по гарантии ставки не даёт — как при обычном закрытии.
      const sameMechanicRedo = Boolean(item?.warrantyForJobId) && Number(item?.originalMechanicId ?? 0) === Number(item?.mechanicId ?? -1);
      if (!item) throw new Error("Позиция не найдена");
      if (item.actualVolumeMl !== null && item.actualVolumeMl !== undefined) {
        throw new Error("Эта позиция уже закрыта механиком — отменять нечего");
      }
      if (!["ready", "in_progress"].includes(item.status)) throw new Error("Работа уже завершена или отменена");

      // Позиция удаляется, а не помечается: резерв масла считается по строкам
      // с незаполненным фактическим объёмом, и «отменённая» строка продолжала
      // бы держать бочку.
      // Канистры этой позиции, купленные на приёмке целиком, — назад на полку:
      // позицию не делали, их не вскрывали.
      const canistersReturnedMl = await returnPickedCanisters(tx, { jobId: item.jobId, itemId, note: `Возврат на полку: позицию сняли с заказа ${item.code}` });
      await tx.prepare("DELETE FROM service_job_items WHERE id = ?").run(itemId);

      const rest = await tx.prepare(`SELECT id, actual_volume_ml AS actualVolumeMl FROM service_job_items WHERE job_id = ?`)
        .all<{ id: number; actualVolumeMl: number | null }>(item.jobId);
      const stillOpen = rest.filter((row) => row.actualVolumeMl === null || row.actualVolumeMl === undefined);
      const done = rest.filter((row) => row.actualVolumeMl !== null && row.actualVolumeMl !== undefined);

      let jobClosed = false;
      let jobCancelled = false;
      let closer = Number(item.mechanicId) || 0;
      if (!stillOpen.length && done.length) {
        // Всё, что оставалось сделать, сделано — работа завершается, а
        // механику идёт ставка за фактически закрытые позиции.
        //
        // После отзыва QR работа стоит в 'ready' без механика: раньше UPDATE
        // требовал 'in_progress', и она зависала в очереди с пустым списком
        // позиций — машину нельзя было принять повторно. Механика берём того,
        // кто реально закрыл сделанные позиции.
        const completedAt = new Date().toISOString();
        if (!closer) {
          const record = await tx.prepare("SELECT mechanic_id AS mechanicId FROM service_job_records WHERE job_id = ? ORDER BY id DESC LIMIT 1")
            .get<{ mechanicId: number | null }>(item.jobId);
          closer = Number(record?.mechanicId) || 0;
        }
        const completed = await tx.prepare("UPDATE service_jobs SET status='completed', completed_at=?, mechanic_id=COALESCE(mechanic_id, ?) WHERE id=? AND status IN ('ready','in_progress')")
          .run(completedAt, closer || null, item.jobId);
        jobClosed = completed.changes === 1;
        if (jobClosed) {
          // Работа закрылась, механику идёт ставка — значит день у него рабочий.
          // Закрытие через обычный путь смену при необходимости открывает само,
          // а этот путь про неё не знал: выработка оказывалась вне табеля, по
          // которому владелец платит.
          if (closer) await shiftForCompletedJob(tx, closer, completedAt);
          await tx.prepare("DELETE FROM service_job_tokens WHERE job_id = ?").run(item.jobId);
          // Без .catch: на Postgres упавшая команда отменяет транзакцию целиком,
          // так что заглушка ничего не спасала — она лишь прятала причину, а
          // работа закрывалась неоплаченной. Второй строки по тому же заданию
          // тут быть не может: job_id уникален, а работа переводится в
          // 'completed' ровно один раз (строка задания заблокирована выше).
          // Ставка за сделанное начислена при частичном закрытии; здесь — только
          // работам, закрытым частично до этой правки (строки ещё нет).
          const accrued = await earningsForJob(tx, item.jobId);
          if (!accrued.length && closer) {
            await accrueJobEarning(tx, { jobId: item.jobId, employeeId: closer, amountTiyn: sameMechanicRedo ? 0 : earningPerItemTiyn * done.length });
          }
        }
      }
      if (!rest.length) {
        // Ни одной позиции не осталось: заказывать было нечего, работа
        // закрывается как отменённая.
        const cancelled = await tx.prepare("UPDATE service_jobs SET status='cancelled' WHERE id=? AND status IN ('ready','in_progress')")
          .run(item.jobId);
        jobCancelled = cancelled.changes === 1;
        if (jobCancelled) {
          await tx.prepare("DELETE FROM service_job_tokens WHERE job_id = ?").run(item.jobId);
          // Отдельная строка журнала «заказ отменён»: сводка дня считает отмены
          // по ней, а снятие последней позиции — та же отмена, только другим путём.
          await audit(actor.actorType, actor.actorId, "job_item_cancelled_last", "service_job", item.jobId, { jobCode: item.code, via: "job-item-cancel", reason }, tx);
        }
      }

      await audit(actor.actorType, actor.actorId, "job_item_cancelled", "service_job", item.jobId, {
        jobCode: item.code, itemId, system: item.system, releasedMl: Number(item.expectedVolumeMl),
        reason, jobClosed, jobCancelled, doneItems: done.length,
        ...(canistersReturnedMl > 0 ? { canistersReturnedMl } : {}),
      }, tx);

      // Для бланка клиенту — что реально сделано по работе.
      const records = jobClosed
        ? await tx.prepare(`SELECT r.system, r.volume_ml AS volumeMl, r.mileage_km AS mileageKm, r.next_service_km AS nextServiceKm, p.name AS productName
            FROM service_job_records r LEFT JOIN products p ON p.id = r.product_id WHERE r.job_id = ? ORDER BY r.id`)
          .all<{ system: string; volumeMl: number; mileageKm: number; nextServiceKm: number; productName: string | null }>(item.jobId)
        : [];
      const vehicle = jobClosed
        ? await tx.prepare(`SELECT v.customer_id AS customerId, v.make, v.model, v.plate, c.name AS customerName, c.phone
            FROM vehicles v JOIN customers c ON c.id = v.customer_id WHERE v.id = ?`)
          .get<{ customerId: number; make: string; model: string; plate: string; customerName: string; phone: string }>(item.vehicleId)
        : undefined;

      return {
        jobId: item.jobId,
        vehicleId: Number(item.vehicleId),
        jobCode: item.code,
        system: item.system,
        releasedMl: Number(item.expectedVolumeMl),
        jobClosed,
        jobCancelled,
        doneItems: done.length,
        records,
        vehicle,
      };
    });
    // Работа закрыта по сделанному — клиенту уходит тот же бланк, что и при
    // обычном закрытии: раньше он не получал ничего, а в кабинете висело «в работе».
    let whatsapp: { sent: boolean; error?: string } | undefined;
    if (result.jobClosed && result.vehicle && result.records.length) {
      const { vehicle, records } = result;
      try {
        const nextService = [...new Map(records.map((record) => [record.system as "engine" | "transmission", { system: record.system as "engine" | "transmission", nextServiceKm: Number(record.nextServiceKm) }])).values()];
        const nextServiceKm = Math.min(...nextService.map((entry) => entry.nextServiceKm));
        const mileageKm = Number(records[records.length - 1]?.mileageKm) || null;
        await notifyCustomer({
          customerId: Number(vehicle.customerId), vehicleId: result.vehicleId, kind: "job_completed",
          title: "Замена выполнена",
          body: `${vehicle.make} ${vehicle.model} (${vehicle.plate}): ${mileageKm ? `пробег ${mileageKm.toLocaleString("ru-KZ")} км, ` : ""}следующая замена — ${nextService.map((entry) => `${entry.system === "engine" ? "двигатель" : "коробка"} — около ${entry.nextServiceKm.toLocaleString("ru-KZ")} км`).join(", ")}. Электронный бланк — в истории.`,
        });
        if (wappiConfigured() && vehicle.phone) {
          const origin = publicRequestOrigin(request);
          const invite = await issueFirstInvite({ customerId: Number(vehicle.customerId), vehicleId: result.vehicleId, createdBy: "manager" }, db).catch(() => ({ status: "no-link" as const }));
          // /invite, а не /client/invite: старые сборки приложения перехватывают
          // /client/* и не знают экрана приглашения (см. clientInvitePath).
          const clientAccessUrl = invite.status === "issued" ? `${origin}${clientInvitePath(invite.secret)}` : invite.status === "has-cabinet" ? `${origin}/client/login` : undefined;
          // Оплаченные услуги с артикулами, отметки осмотра и ссылка на оценку —
          // как в бланке обычного закрытия: клиент заплатил за фильтр, он должен
          // увидеть его в бланке.
          const stored: JobService[] = (await listJobServices(db, [result.jobId]).catch(() => new Map<number, JobService[]>())).get(result.jobId) ?? [];
          const extraServices = stored.map((service) => service.partSku
            ? `${service.label} (${service.partSku})`
            : service.fluidVolumeMl > 0 && service.fluidName ? `${service.label} — ${service.fluidName} · ${(service.fluidVolumeMl / 1000).toLocaleString("ru-KZ")} л` : service.label);
          const recommendations = describeRecommendations((await inspectionsByJob(db, [result.jobId]).catch(() => new Map())).get(result.jobId) ?? []);
          const message = buildCompletionMessage({
            customerName: vehicle.customerName, make: vehicle.make, model: vehicle.model, plate: vehicle.plate,
            mileageKm, nextServiceKm, nextService, extraServices, recommendations,
            items: records.map((record) => ({ system: record.system as "engine" | "transmission", actualVolumeMl: Number(record.volumeMl), productName: record.productName ?? "масло по подбору" })),
            clientAccessUrl,
            ratingUrl: (() => { try { return ratingLink(origin, result.jobId); } catch { return undefined; } })(),
          });
          const sendResult = await sendWhatsappMessage(vehicle.phone, message);
          whatsapp = sendResult.ok ? { sent: true } : { sent: false, error: sendResult.error };
          await audit(actor.actorType, actor.actorId, sendResult.ok ? "whatsapp_completion_sent" : "whatsapp_completion_failed", "service_job", result.jobId, sendResult.ok ? { via: "job-item-cancel" } : { via: "job-item-cancel", error: sendResult.error });
        }
      } catch (cause) {
        console.error("job-item-cancel: бланк клиенту не ушёл", cause);
        whatsapp = { sent: false, error: "Работа закрыта, но бланк клиенту не ушёл — отправьте его вручную из очереди" };
      }
    }
    const { records: _records, vehicle: _vehicle, ...publicResult } = result;
    return Response.json({ cancelled: true, ...publicResult, whatsapp });
  } catch (error) {
    return managerRouteFailure("manager/job-item-cancel", request, error, "Не удалось отменить позицию");
  }
}
