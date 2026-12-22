import { audit, getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { DuplicateCatalogContainerCodeError, createCatalogOil, parseCatalogOil } from "@/lib/owner-catalog";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Масло, которого нет в каталоге: приехало от нового поставщика, без прайса
 * и без карточки. Вписывается руками — название, вязкость, допуски, тара,
 * закупка — и с этого момента живёт как любое другое: в поиске, в подборе по
 * вязкости и допускам, на складе. Доступно и менеджеру: масло принимают днём.
 */
export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = parseCatalogOil(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error }, { status: 400 });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    await ensureOilMarkupSchema(db);
    const product = await createCatalogOil(db, parsed.data, (tx, productId, action, details) =>
      audit(actor.actorType, actor.actorId, action, "product", productId, details, tx));
    return Response.json({ product }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DuplicateCatalogContainerCodeError) return Response.json({ error: "Тара с таким кодом уже есть на складе" }, { status: 409 });
    console.error("[storage/catalog] масло не добавлено", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Масло не добавлено — каталог не изменён, повторите" }, { status: 500 });
  }
}
