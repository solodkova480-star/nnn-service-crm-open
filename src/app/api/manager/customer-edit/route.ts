import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { editCustomer, loadCustomerEditCard, parseCustomerEdit, withOkFalse } from "@/lib/customer-edit.server";
import { getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";

/**
 * Правка карточки клиента из раздела «Клиенты»: ФИО, телефон, отметка
 * «клиент от СТО». Контракт — src/lib/customer-edit.ts, правила —
 * src/lib/customer-edit.server.ts. Старый /api/manager/customer-contact
 * остаётся как есть: им пользуется приёмка.
 *
 * GET ?customerId=N — карточка, машины и список СТО для открытия окна.
 * POST CustomerEditInput — сохранить; 409 с conflict — номер у другого клиента.
 */
export async function GET(request: Request) {
  if (!getStaffSession(request, ["manager", "owner"])) return withOkFalse(staffUnauthorized());
  const customerId = Number(new URL(request.url).searchParams.get("customerId"));
  if (!Number.isSafeInteger(customerId) || customerId <= 0) {
    return Response.json({ ok: false, error: "Не указан клиент" }, { status: 400 });
  }
  try {
    const { status, body } = await loadCustomerEditCard(getDb(), customerId);
    return Response.json(body, { status });
  } catch (error) {
    return withOkFalse(managerRouteFailure("manager/customer-edit", request, error, "Не удалось открыть карточку клиента"));
  }
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return withOkFalse(staffUnauthorized());
  const parsed = parseCustomerEdit(await request.json().catch(() => null));
  if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: 400 });
  try {
    const { status, body } = await editCustomer(getDb(), parsed.input, staffAuditIdentity(session));
    return Response.json(body, { status });
  } catch (error) {
    return withOkFalse(managerRouteFailure("manager/customer-edit", request, error, "Не удалось сохранить клиента"));
  }
}
