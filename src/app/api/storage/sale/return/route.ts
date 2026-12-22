import { z } from "zod";

import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { prepareRequestKey, replayAfterRace, replayRequest, requestKeyFor, requestKeyHooks, RequestKeyTakenError } from "@/lib/request-keys.server";
import { returnSale, StorageSaleError, type OilSale } from "@/lib/storage.server";
import { requestOrigin } from "@/lib/request-origin";

export const runtime = "nodejs";
export const maxDuration = 30;

const schema = z.object({
  saleId: z.number().int().positive(),
  reason: z.string().trim().min(5).max(300),
  /** Ключ попытки: повтор после обрыва получает прежний ответ, а не отказ «уже возвращена». */
  requestId: z.string().trim().min(8).max(100).optional().nullable(),
});

/** Возврат продажи со склада: масло обратно в тару, продажа помечена возвращённой. */
export async function POST(request: Request) {
  // Только вход сотрудника. Ключ планировщика сюда больше не пускает: возврат —
  // это деньги, и в журнале должен стоять человек, а не «system» (аудит 30.09, SEC-02).
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите продажу и причину возврата (не короче 5 символов)" }, { status: 400 });
  const { requestId, ...input } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  const respond = (sale: OilSale & { restoredMl: number }) => ({ status: 200, body: { returned: true, sale } });
  try {
    const key = await prepareRequestKey(db, requestKeyFor("storage.sale.return", requestId, input, `${actor.actorType}:${actor.actorId}`));
    const replay = await replayRequest(db, key);
    if (replay) return replay;
    try {
      const sale = await returnSale(db, { saleId: input.saleId, reason: input.reason, actor: `${actor.actorType}:${actor.actorId}`, origin: requestOrigin(request) }, requestKeyHooks(key, respond));
      const { status, body } = respond(sale);
      return Response.json(body, { status });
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
    console.error("[storage/sale/return]", error);
    return Response.json({ error: "Возврат не записан — остаток и продажа не изменены" }, { status: 500 });
  }
}
