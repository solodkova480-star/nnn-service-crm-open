import { getStaffSession } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 10;

/**
 * Кто сейчас в кабинете.
 *
 * Нужен оболочке рабочего пространства: меню одно на всех, и механик у
 * подъёмника видел в нём приёмку, кабинет владельца и финансы — разделы, куда
 * его всё равно не пустят. Роль отдаётся отдельным лёгким запросом, потому что
 * сессия лежит в куке, закрытой для скриптов.
 *
 * Ответ не кэшируется: сменился вход — сменилось и меню. Неизвестная роль —
 * не ошибка: на публичных страницах кабинета сессии просто нет.
 */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "mechanic", "owner"]);
  return Response.json(
    { role: session?.role ?? null, employeeId: session?.employeeId ?? null },
    { headers: { "Cache-Control": "no-store" } },
  );
}
