import { z } from "zod";

import { audit, getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { normalizeMarkupPercent } from "@/lib/oil-pricing";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { deleteWholesaleBuyer, listWholesaleBuyers, settleWorkshop, StorageSaleError, upsertWholesaleBuyer } from "@/lib/storage.server";
import { requestOrigin } from "@/lib/request-origin";

export const runtime = "nodejs";
export const maxDuration = 30;

const upsertSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(24).default(""),
  /** Своя наценка СТО. Пусто — общая оптовая. */
  markupPercent: z.union([z.number(), z.string(), z.null()]).optional(),
  note: z.string().trim().max(300).default(""),
  active: z.boolean().default(true),
});

const settleSchema = z.object({
  workshopId: z.number().int().positive(),
  paymentMethod: z.enum(["cash", "kaspi", "card", "transfer"]).default("cash"),
});

/** Список СТО-партнёров — для селекта «Клиент от СТО» на приёмке. */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  try {
    const buyers = await listWholesaleBuyers(getDb());
    return Response.json({ buyers });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) return Response.json({ error: describeDatabaseError(error) }, { status: 503 });
    return Response.json({ error: "Не удалось прочитать список СТО" }, { status: 500 });
  }
}

/** Соседние СТО, которые берут масло по опту: завести, поправить, отключить. */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = upsertSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите название СТО (от двух символов)" }, { status: 400 });
  const input = parsed.data;
  const markup = input.markupPercent === null || input.markupPercent === undefined || input.markupPercent === ""
    ? null
    : normalizeMarkupPercent(input.markupPercent);
  if (input.markupPercent !== null && input.markupPercent !== undefined && input.markupPercent !== "" && markup === null) {
    return Response.json({ error: "Наценка СТО — число от 0 до 500 процентов" }, { status: 400 });
  }
  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    const id = await upsertWholesaleBuyer(db, {
      id: input.id, name: input.name, phone: input.phone, markupPercent: markup, note: input.note, active: input.active,
    });
    await audit(actor.actorType, actor.actorId, input.id ? "wholesale_buyer_updated" : "wholesale_buyer_created", "wholesale_buyer", id, {
      name: input.name, markupPercent: markup, active: input.active,
    });
    return Response.json({ buyers: await listWholesaleBuyers(db) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[storage/buyers] СТО не сохранено", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "СТО не сохранено — повторите" }, { status: 500 });
  }
}

/** СТО расплатилось за всё, что брало под запись. */
export async function PATCH(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = settleSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите СТО и способ оплаты" }, { status: 400 });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    const result = await settleWorkshop(db, parsed.data.workshopId, parsed.data.paymentMethod);
    await audit(actor.actorType, actor.actorId, "wholesale_settled", "wholesale_buyer", parsed.data.workshopId, {
      settledTiyn: result.settledTiyn, sales: result.sales, paymentMethod: parsed.data.paymentMethod,
    });
    return Response.json({ ...result, buyers: await listWholesaleBuyers(db) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[storage/buyers] расчёт с СТО не прошёл", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Расчёт не записан — повторите" }, { status: 500 });
  }
}

/**
 * Убрать СТО, заведённое по ошибке. Только владелец: менеджер отключает
 * партнёра, а вычёркивать из списка — решение владельца. Ключ планировщика
 * сюда больше не пускает — удаление по утёкшему ключу не оставляло в журнале
 * никого (аудит 30.09, SEC-02). СТО с живыми отпусками и долгом не удаляется:
 * сначала возврат или расчёт.
 */
export async function DELETE(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  const url = new URL(request.url);
  const body = await request.json().catch(() => null) as { workshopId?: number } | null;
  const workshopId = Number(body?.workshopId ?? url.searchParams.get("workshopId") ?? 0);
  if (!Number.isSafeInteger(workshopId) || workshopId <= 0) return Response.json({ error: "Укажите СТО" }, { status: 400 });
  const db = getDb();
  try {
    const removed = await deleteWholesaleBuyer(db, workshopId, requestOrigin(request));
    return Response.json({ removed, buyers: await listWholesaleBuyers(db) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof StorageSaleError) return Response.json({ error: error.message }, { status: 409 });
    console.error("[storage/buyers] СТО не удалено", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "СТО не удалено — повторите" }, { status: 500 });
  }
}
