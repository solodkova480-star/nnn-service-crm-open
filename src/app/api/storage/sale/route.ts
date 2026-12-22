import { z } from "zod";

import { audit, getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { prepareRequestKey, replayAfterRace, replayRequest, requestKeyFor, requestKeyHooks, RequestKeyTakenError } from "@/lib/request-keys.server";
import { StorageDuplicateSaleError, StorageSaleError, sellOil, setSalePaid, type OilSale } from "@/lib/storage.server";
import { requestOrigin } from "@/lib/request-origin";

export const runtime = "nodejs";
export const maxDuration = 30;

const schema = z.object({
  containerId: z.number().int().positive(),
  volumeMl: z.number().int().min(100).max(1_000_000),
  buyerKind: z.enum(["walk_in", "client", "workshop"]),
  workshopId: z.number().int().positive().optional().nullable(),
  customerId: z.number().int().positive().optional().nullable(),
  jobId: z.number().int().positive().optional().nullable(),
  paymentMethod: z.enum(["cash", "kaspi", "card", "transfer"]).default("cash"),
  /** Опт берут под запись — тогда false, и долг закрывается в конце смены. */
  paid: z.boolean().default(true),
  note: z.string().trim().max(300).default(""),
  /** Названная вручную цена за литр, тенге. Пусто — считается по таре и покупателю. */
  pricePerLiterKzt: z.number().min(0).max(1_000_000).optional().nullable(),
  /** Ключ попытки: повтор с тем же ключом получает прежний ответ, а не вторую продажу. */
  requestId: z.string().trim().min(8).max(100).optional().nullable(),
  /** Подтверждено: такая же продажа 10 минут назад — это другая продажа. */
  confirmDuplicate: z.boolean().default(false),
});

/**
 * Продажа масла со склада: канистра с собой, литры из бочки покупателю с
 * улицы или опт соседнему СТО.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: parsed.error.issues[0]?.message ?? "Проверьте данные продажи" }, { status: 400 });
  }
  const { requestId, confirmDuplicate, ...input } = parsed.data;
  // Под запись отпускают только опт: покупатель с улицы платит сразу.
  const paid = input.buyerKind === "workshop" ? input.paid : true;
  const db = getDb();
  const actor = staffAuditIdentity(session);
  const respond = (sale: OilSale) => ({ status: 201, body: { sale } });
  try {
    const key = await prepareRequestKey(db, requestKeyFor("storage.sale", requestId, input, `${actor.actorType}:${actor.actorId}`));
    const replay = await replayRequest(db, key);
    if (replay) return replay;
    let sale: OilSale;
    try {
      sale = await sellOil(db, {
        containerId: input.containerId,
        volumeMl: input.volumeMl,
        buyerKind: input.buyerKind,
        workshopId: input.workshopId ?? null,
        customerId: input.customerId ?? null,
        jobId: input.jobId ?? null,
        paymentMethod: input.paymentMethod,
        paid,
        note: input.note,
        pricePerLiterTiyn: input.pricePerLiterKzt ? Math.round(input.pricePerLiterKzt * 100) : null,
        // Как у заказа-наряда: спрашиваем только вкладку, которая умеет подтвердить.
        checkDuplicates: Boolean(requestId) && !confirmDuplicate,
      }, `${actor.actorType}:${actor.actorId}`, requestKeyHooks(key, respond));
    } catch (error) {
      if (error instanceof RequestKeyTakenError) return await replayAfterRace(db, key);
      throw error;
    }
    await audit(actor.actorType, actor.actorId, "oil_sold", "oil_sale", sale.id, {
      containerId: sale.containerId, containerCode: sale.containerCode, productName: sale.productName,
      volumeMl: sale.volumeMl, amountTiyn: sale.amountTiyn, buyerKind: sale.buyerKind, buyerName: sale.buyerName,
      paid: sale.paid, paymentMethod: sale.paymentMethod,
    }).catch((cause) => console.error("[storage/sale] журнал не записан", cause)); // продажа уже в базе — экран не должен говорить «не записано»
    const { status, body } = respond(sale);
    return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof StorageDuplicateSaleError) {
      return Response.json({ error: error.message, confirmRequired: true, duplicate: error.duplicate }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    if (error instanceof StorageSaleError) return Response.json({ error: error.message }, { status: 409 });
    console.error("[storage/sale] продажа не прошла", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Продажа не записана — остаток не изменён, повторите" }, { status: 500 });
  }
}

/**
 * Исправить признак оплаты у продажи: СТО взяло масло под запись, а в форме
 * осталось «оплачено» — долг не появлялся и во вкладке «Опт» стояло
 * «рассчитано». Менеджер и владелец правят это по факту.
 */
const paidSchema = z.object({
  saleId: z.number().int().positive(),
  paid: z.boolean(),
  paymentMethod: z.enum(["cash", "kaspi", "card", "transfer"]).optional(),
});

export async function PATCH(request: Request) {
  // Только вход сотрудника. Раньше сюда пускал и ключ планировщика: его утечка
  // позволяла ставить «оплачено» по долгам СТО, а в журнале оставалось
  // безликое «system» (аудит 30.09, SEC-02).
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = paidSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите продажу и признак оплаты" }, { status: 400 });
  try {
    const sale = await setSalePaid(getDb(), { ...parsed.data, actor: staffAuditIdentity(session).actorType, origin: requestOrigin(request) });
    return Response.json({ sale });
  } catch (error) {
    if (error instanceof StorageSaleError) return Response.json({ error: error.message }, { status: 409 });
    if (error instanceof DatabaseUnavailableError) return Response.json({ error: describeDatabaseError(error) }, { status: 503 });
    return Response.json({ error: "Не удалось изменить признак оплаты" }, { status: 500 });
  }
}
