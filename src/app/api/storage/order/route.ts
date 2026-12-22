import { z } from "zod";

import { audit, getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { prepareRequestKey, replayAfterRace, replayRequest, requestKeyFor, requestKeyHooks, RequestKeyTakenError } from "@/lib/request-keys.server";
import { sellStorageOrder, StorageDuplicateSaleError, StorageSaleError, type StorageOrder, type StorageOrderLine } from "@/lib/storage.server";

export const runtime = "nodejs";
export const maxDuration = 30;

const lineSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("container"),
    containerId: z.number().int().positive(),
    volumeMl: z.number().int().min(100).max(1_000_000),
    /** Названная вручную цена за литр, тенге. Пусто — по таре и покупателю. */
    pricePerLiterKzt: z.number().min(0).max(1_000_000).optional().nullable(),
  }),
  z.object({
    type: z.literal("part"),
    itemId: z.number().int().positive(),
    quantity: z.number().positive().max(10_000),
    /** Названная вручную цена за штуку, тенге. Пусто — цена клиенту со склада. */
    unitPriceKzt: z.number().min(0).max(100_000_000).optional().nullable(),
  }),
]);

const schema = z.object({
  lines: z.array(lineSchema).min(1).max(40),
  buyerKind: z.enum(["walk_in", "client", "workshop"]),
  workshopId: z.number().int().positive().optional().nullable(),
  customerId: z.number().int().positive().optional().nullable(),
  jobId: z.number().int().positive().optional().nullable(),
  paymentMethod: z.enum(["cash", "kaspi", "card", "transfer"]).default("cash"),
  paid: z.boolean().default(true),
  note: z.string().trim().max(300).default(""),
  /**
   * Ключ попытки: браузер придумывает его и повторяет при повторе того же
   * заказа — сервер отдаст прежний ответ, а не продаст второй раз.
   */
  requestId: z.string().trim().min(8).max(100).optional().nullable(),
  /** Менеджер подтвердил: такая же продажа 10 минут назад — это другая продажа. */
  confirmDuplicate: z.boolean().default(false),
});

/**
 * Заказ-наряд со склада: масло, антифриз и фильтры одному покупателю одной
 * оплатой. Строки масла — в oil_sales, детали — в storage_part_sales, все под
 * одним кодом; сбой любой строки откатывает заказ целиком.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return Response.json({ error: issue?.path[0] === "lines" ? "Проверьте строки заказа: тара с литрами или деталь со штуками" : "Проверьте данные продажи" }, { status: 400 });
  }
  const { requestId, confirmDuplicate, ...input } = parsed.data;
  const lines: StorageOrderLine[] = input.lines.map((line) => line.type === "container"
    ? { type: "container", containerId: line.containerId, volumeMl: line.volumeMl, pricePerLiterTiyn: line.pricePerLiterKzt ? Math.round(line.pricePerLiterKzt * 100) : null }
    : { type: "part", itemId: line.itemId, quantity: line.quantity, unitPriceTiyn: line.unitPriceKzt ? Math.round(line.unitPriceKzt * 100) : null });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  const respond = (order: StorageOrder) => ({ status: 201, body: { order } });
  try {
    // Повтор той же попытки (ответ не дошёл, нажали ещё раз) — прежний ответ.
    const key = await prepareRequestKey(db, requestKeyFor("storage.order", requestId, input, `${actor.actorType}:${actor.actorId}`));
    const replay = await replayRequest(db, key);
    if (replay) return replay;
    let order: StorageOrder;
    try {
      order = await sellStorageOrder(db, {
        lines, buyerKind: input.buyerKind, workshopId: input.workshopId ?? null, customerId: input.customerId ?? null, jobId: input.jobId ?? null,
        paymentMethod: input.paymentMethod, paid: input.buyerKind === "workshop" ? input.paid : true, note: input.note,
        // Мягкая проверка «такая же продажа только что» — для вкладок, которые
        // умеют её подтвердить (присылают ключ). Старая вкладка без ключа
        // подтвердить не смогла бы и застряла бы на отказе.
        checkDuplicates: Boolean(requestId) && !confirmDuplicate,
      }, `${actor.actorType}:${actor.actorId}`, requestKeyHooks(key, respond));
    } catch (error) {
      if (error instanceof RequestKeyTakenError) return await replayAfterRace(db, key);
      throw error;
    }
    await audit(actor.actorType, actor.actorId, "storage_order_sold", "storage_order", 0, {
      orderCode: order.orderCode, totalTiyn: order.totalTiyn, buyerKind: input.buyerKind, buyerName: order.buyerName, paid: order.paid, paymentMethod: order.paymentMethod,
      oil: order.sales.map((sale) => ({ id: sale.id, containerCode: sale.containerCode, productName: sale.productName, volumeMl: sale.volumeMl, amountTiyn: sale.amountTiyn })),
      parts: order.parts.map((part) => ({ id: part.id, sku: part.sku, quantity: part.quantity, amountTiyn: part.amountTiyn })),
      ...(confirmDuplicate ? { confirmedDuplicate: true } : {}),
    }).catch((cause) => console.error("[storage/order] журнал не записан", cause));
    const { status, body } = respond(order);
    return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof StorageDuplicateSaleError) {
      return Response.json({ error: error.message, confirmRequired: true, duplicate: error.duplicate }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    if (error instanceof StorageSaleError) return Response.json({ error: error.message }, { status: 409 });
    console.error("[storage/order] заказ не прошёл", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Заказ не записан — остатки не изменены, повторите" }, { status: 500 });
  }
}
