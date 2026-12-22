import { isActiveMechanic } from "@/lib/employees.server";
import { z } from "zod";

import { audit, getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { JobServiceError, addServicesToJob, listJobServices, removeServiceFromJob, type JobServicePrices } from "@/lib/job-services.server";
import { loadExtraServicePrices } from "@/lib/extra-service-prices.server";
import { FLUID_VOLUME_HINT, FLUID_VOLUME_MAX_ML, FLUID_VOLUME_MIN_ML } from "@/lib/extra-services";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

const schema = z.object({
  jobId: z.number().int().positive(),
  serviceIds: z.array(z.string().trim().max(40)).min(1).max(12),
  /** Доплата, тенге. Ноль — услуга входит в уже принятую сумму. */
  amountKzt: z.number().int().min(0).max(100_000_000).default(0),
  paymentMethod: z.enum(["kaspi", "transfer", "cash", "card"]).default("cash"),
  reference: z.string().trim().max(120).default(""),
  /** Фильтр со склада под услугу: код услуги → позиция склада запчастей. */
  parts: z.record(z.string().trim().max(40), z.number().int().positive()).default({}),
  /** Цена работы для этого заказа, тенге, если менеджер поправил прайс. */
  servicePrices: z.record(z.string().trim().max(40), z.number().int().min(0).max(100_000_000)).default({}),
  /** Жидкость со склада под услугу: код услуги → товар и объём в мл. */
  fluids: z.record(z.string().trim().max(40), z.object({
    productId: z.number().int().positive(),
    volumeMl: z.number().int(FLUID_VOLUME_HINT).min(FLUID_VOLUME_MIN_ML, FLUID_VOLUME_HINT).max(FLUID_VOLUME_MAX_ML, FLUID_VOLUME_HINT),
  })).default({}),
});

const removeSchema = z.object({
  jobId: z.number().int().positive(),
  serviceId: z.string().trim().min(1).max(40),
});

function failure(error: unknown, fallback: string) {
  if (error instanceof JobServiceError) return Response.json({ error: error.message }, { status: 409 });
  console.error("[manager/job-services]", fallback, error);
  const database = describeDatabaseError(error);
  if (database || error instanceof DatabaseUnavailableError) {
    return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
  }
  return Response.json({ error: fallback }, { status: 500 });
}

/**
 * Клиент передумал уже после оплаты: «ещё и фильтр поменяйте». Менеджер
 * добавляет услугу к заказу и принимает доплату — и она тут же появляется
 * в задании механика и в истории клиента. Фильтр со склада списывается
 * той же операцией.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return Response.json({ error: issue?.path[0] === "fluids" ? `Жидкость под услугу: ${issue.message}` : "Выберите услуги из списка и проверьте сумму" }, { status: 400 });
  }
  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    // Цена работы фиксируется в строке заказа вместе с прайсом на этот момент:
    // владелец потом видит, продавали ли работу ниже прайса.
    const listPrices = await loadExtraServicePrices(db).catch(() => ({} as Record<string, number>));
    const prices: JobServicePrices = Object.fromEntries(parsed.data.serviceIds.map((id) => {
      const listTiyn = Number(listPrices[id] ?? 0);
      const laborTiyn = parsed.data.servicePrices[id] !== undefined ? Math.round(parsed.data.servicePrices[id] * 100) : listTiyn;
      return [id, { laborTiyn, listTiyn }];
    }));
    const result = await addServicesToJob(db, { ...parsed.data, prices }, `${actor.actorType}:${actor.actorId}`);
    // Журнал — после коммита: доплата уже в базе, и сбой записи в журнал не
    // должен превращаться в «услуга не добавлена» на экране менеджера.
    await audit(actor.actorType, actor.actorId, "service_job_services_added", "service_job", parsed.data.jobId, {
      jobCode: result.jobCode, added: result.added.map((service) => service.id),
      amountKzt: parsed.data.amountKzt, paymentId: result.paymentId, paymentMethod: parsed.data.paymentMethod,
      parts: parsed.data.parts, fluids: parsed.data.fluids,
      // Жидкость чужой категории или недостача по книге — приняты без отказа,
      // и в журнале это должно остаться рядом с доплатой.
      warnings: result.warnings,
    }).catch((cause) => console.error("[manager/job-services] журнал не записан", cause));
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error, "Услуга не добавлена — заказ не изменён, повторите");
  }
}

/**
 * Снять услугу с работы: отметили лишнее или клиент передумал. Деталь
 * возвращается на склад, доплата только под эту услугу возвращается строкой
 * возврата (сама, в той же транзакции), и менеджер видит, сколько отдать
 * клиенту. Отдельный «Возврат денег» после этого не нужен — касса уменьшилась бы дважды.
 */
export async function DELETE(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = removeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Не указана услуга" }, { status: 400 });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    const result = await removeServiceFromJob(db, parsed.data, `${actor.actorType}:${actor.actorId}`);
    await audit(actor.actorType, actor.actorId, "service_job_service_removed", "service_job", parsed.data.jobId, {
      jobCode: result.jobCode, serviceId: parsed.data.serviceId, partReturned: result.partReturned,
      partSku: result.removed.partSku, fluidReturnedMl: result.fluidReturnedMl, cancelledPaymentKzt: result.cancelledPaymentKzt,
      refundId: result.refundId,
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error, "Услуга не снята — заказ не изменён, повторите");
  }
}

/** Услуги одной работы — для карточки в очереди. */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner", "mechanic"]);
  if (!session) return staffUnauthorized();
  // Сессия живёт 12 часов: уволенный механик не должен читать заказы по старому токену.
  if (session.role === "mechanic" && !(await isActiveMechanic(session.employeeId))) {
    return Response.json({ error: "Учётная запись механика отключена" }, { status: 403 });
  }
  const jobId = Number(new URL(request.url).searchParams.get("jobId") ?? 0);
  if (!Number.isInteger(jobId) || jobId <= 0) return Response.json({ error: "Не указана работа" }, { status: 400 });
  try {
    const services = await listJobServices(getDb(), [jobId]);
    return Response.json({ services: services.get(jobId) ?? [] }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[manager/job-services] услуги не прочитались", error);
    return Response.json({ error: "Услуги сейчас не открываются — попробуйте ещё раз" }, { status: 500 });
  }
}
