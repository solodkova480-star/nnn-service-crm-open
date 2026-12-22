import { z } from "zod";

import { audit, getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import {
  DuplicateContainerCodeError,
  InventoryProductNotFoundError,
  parseInventoryReceipt,
  receiveInventoryBatch,
} from "@/lib/owner-inventory";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { StorageSaleError, setContainerKind } from "@/lib/storage.server";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Приход тары на склад — та же приёмка, что у владельца, но доступна и
 * менеджеру: бочки привозят днём, когда владельца может не быть на месте.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = parseInventoryReceipt(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error }, { status: 400 });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    const containers = await receiveInventoryBatch(db, parsed.data, (tx, containerId, details) =>
      audit(actor.actorType, actor.actorId, "inventory_container_received", "container", containerId, details, tx));
    return Response.json({ container: containers[0], containers, count: containers.length }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DuplicateContainerCodeError) return Response.json({ error: "Тара с таким кодом уже есть" }, { status: 409 });
    if (error instanceof InventoryProductNotFoundError) return Response.json({ error: "Такого масла нет в каталоге" }, { status: 404 });
    console.error("[storage/containers] приход не записан", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Приход не записан — повторите" }, { status: 500 });
  }
}

const kindSchema = z.object({
  containerId: z.number().int().positive(),
  kind: z.enum(["drum", "canister"]),
});

/** Тара определилась не так: бочку записали канистрой или наоборот. */
export async function PATCH(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = kindSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите тару и её тип" }, { status: 400 });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    await setContainerKind(db, parsed.data.containerId, parsed.data.kind);
    await audit(actor.actorType, actor.actorId, "container_kind_changed", "container", parsed.data.containerId, { kind: parsed.data.kind });
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof StorageSaleError) return Response.json({ error: error.message }, { status: 404 });
    console.error("[storage/containers] тип тары не изменён", error);
    return Response.json({ error: "Тип тары не изменён — повторите" }, { status: 500 });
  }
}
