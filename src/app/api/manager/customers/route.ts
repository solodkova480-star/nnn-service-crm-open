import { getDb } from "@/lib/db";
import { customerCard, recentCustomerCards, searchCustomerCards } from "@/lib/customer-search.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

/** Больше двадцати карточек на экран всё равно не влезает — дальше уточняют запрос. */
const SEARCH_LIMIT = 20;

/**
 * Раздел «Клиенты» на стойке.
 *
 * Вопрос «кто это и что мы им делали» до сих пор решался через приёмку: найти
 * клиента в форме нового заказа и прочитать историю сбоку. Оформлять заказ при
 * этом было не нужно, а форма всё равно заполнялась — и заказы иногда
 * создавались по ошибке, просто потому что менеджер туда зашёл посмотреть.
 *
 * Два режима в одном маршруте:
 *   ?q=…  — кого нашли по строке (телефон, VIN, госномер, ФИО);
 *   ?id=… — карточка одного клиента с машинами и историей визитов.
 *
 * Разделены они не ради красоты: менеджер печатает по букве, и полная история
 * двадцати клиентов на каждое нажатие положила бы стойку.
 */
export async function GET(request: Request) {
  // Карточка клиента — это телефон, VIN и история визитов. Смотреть их может
  // только стойка и владелец; механику работу ставит менеджер, база ему не нужна.
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const params = new URL(request.url).searchParams;
  const rawId = params.get("id");
  const query = (params.get("q") ?? "").trim().slice(0, 64);
  const db = getDb();
  try {
    if (rawId) {
      const id = Number(rawId);
      if (!Number.isSafeInteger(id) || id <= 0) return Response.json({ error: "Клиент не найден" }, { status: 400 });
      const customer = await customerCard(db, id);
      if (!customer) return Response.json({ error: "Клиент не найден" }, { status: 404 });
      return Response.json({ customer });
    }
    // Пустая строка — не «ничего не найдено», а «покажи, кто был». Раздел
    // открывают именно за этим, и пустой экран читается как «клиентов нет».
    if (!query) {
      const customers = await recentCustomerCards(db, SEARCH_LIMIT);
      return Response.json({ customers, limit: SEARCH_LIMIT, query, recent: true });
    }
    // Одна буква совпадает с половиной базы — ждём, пока наберут хотя бы две.
    if (query.length < 2) return Response.json({ customers: [], limit: SEARCH_LIMIT, query });
    const customers = await searchCustomerCards(db, query, SEARCH_LIMIT);
    return Response.json({ customers, limit: SEARCH_LIMIT, query });
  } catch (error) {
    return managerRouteFailure("manager/customers", request, error, "Не удалось открыть клиентов");
  }
}
