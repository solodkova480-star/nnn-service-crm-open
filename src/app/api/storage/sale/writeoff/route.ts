import { z } from "zod";

import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { prepareRequestKey, replayAfterRace, replayRequest, requestKeyFor, requestKeyHooks, RequestKeyTakenError } from "@/lib/request-keys.server";
import { StorageSaleError, writeOffSaleDebt, type OilSale } from "@/lib/storage.server";
import { requestOrigin } from "@/lib/request-origin";

export const runtime = "nodejs";
export const maxDuration = 30;

const schema = z.object({
  saleId: z.number().int().positive(),
  reason: z.string().trim().min(5).max(200),
  requestId: z.string().trim().min(8).max(100).optional().nullable(),
});

/**
 * Списать долг СТО по строке продажи — без возврата литров в тару.
 *
 * Только владелец: это решение «денег не будет», а не исправление опечатки.
 * Менеджер раньше закрывал такой долг «Возвратом» — литры появлялись в бочке,
 * которых там нет, а долг исчезал без следа причины.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) {
    return getStaffSession(request, ["manager"])
      ? Response.json({ error: "Списать долг может только владелец — попросите его или отметьте оплату, когда СТО заплатит." }, { status: 403 })
      : staffUnauthorized();
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите продажу и причину списания (не короче 5 символов)" }, { status: 400 });
  const { requestId, ...input } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  const respond = (sale: OilSale) => ({ status: 200, body: { writtenOff: true, sale } });
  try {
    const key = await prepareRequestKey(db, requestKeyFor("storage.sale.writeoff", requestId, input, `${actor.actorType}:${actor.actorId}`));
    const replay = await replayRequest(db, key);
    if (replay) return replay;
    try {
      const sale = await writeOffSaleDebt(db, { saleId: input.saleId, reason: input.reason, actor, origin: requestOrigin(request) }, requestKeyHooks(key, respond));
      const { status, body } = respond(sale);
      return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (error instanceof RequestKeyTakenError) return await replayAfterRace(db, key);
      throw error;
    }
  } catch (error) {
    if (error instanceof StorageSaleError) return Response.json({ error: error.message }, { status: 409 });
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    console.error("[storage/sale/writeoff]", error);
    return Response.json({ error: "Долг не списан — продажа не изменена, повторите" }, { status: 500 });
  }
}
