import { getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { ensureShiftSchema } from "@/lib/mechanic-shifts.server";
import { ensureBookingsSchema } from "@/lib/bookings.server";
import { describeDatabaseError } from "@/lib/database";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: сервер должен
// успеть ответить понятной ошибкой раньше, чем платформа оборвёт его молча.
export const maxDuration = 30;

/**
 * Пульс стойки: что изменилось, пока менеджер смотрел в экран.
 *
 * Кабинет открыт весь день, а данные за ним меняются без участия менеджера:
 * владелец завёл механика, механик закрыл работу, клиент записался из
 * приложения. Полный ответ приёмки тяжёлый — он тянет каталог масел и остатки
 * по бочкам, — поэтому опрашивать его каждые несколько секунд нельзя.
 *
 * Здесь только счётчики: четыре коротких запроса без единого JOIN. По ним
 * клиент понимает, что стоит перечитать полный ответ, и что именно сказать
 * менеджеру: «появился механик», «новая запись», «работа закрыта».
 */
export async function GET(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const db = getDb();
  // Таблицы смен и записей базовая схема не создаёт — их поднимают эти две
  // функции. Пульс их дёргает первым: на свежей базе (до первого захода в
  // «Записи» или приёмку) счётчик записей падал на несуществующей таблице,
  // и весь опрос уходил в 503 — панель переставала обновляться целиком.
  await Promise.all([
    ensureShiftSchema(db).catch(() => undefined),
    ensureBookingsSchema(db).catch(() => undefined),
  ]);

  // Раньше каждый счётчик при сбое подменялся нулём, и маршрут отвечал 200 с
  // «механиков 0, очередь 0, смен 0». Клиент сравнивает ответ с предыдущим и
  // читал это как события: «работа закрыта», «механику закрыли доступ»,
  // «смены изменились» — со звуком и полной перезагрузкой панели, хотя никто
  // ничего не делал. Когда база отвечала снова, всё повторялось в обратную
  // сторону. Пульс, который не смог посчитать, честно говорит об этом: панель
  // просто пропускает такой опрос и остаётся на прежних цифрах.
  const failures: unknown[] = [];
  const counter = (query: string) => db.prepare(query).get<{ total: number }>()
    .catch((error: unknown) => { failures.push(error); return null; });

  const [mechanics, queue, bookings, shifts, lastMechanic] = await Promise.all([
    // Все активные механики, а не только с входом: с 08.10.2026 назначать можно
    // любого, и bootstrap отдаёт стойке их всех. Счёт по входу врал — заданный
    // пароль выглядел как «появился механик», а отключённый механик без пароля
    // оставался в списке стойки до перезагрузки.
    counter("SELECT COUNT(*) AS total FROM employees WHERE role = 'mechanic' AND active = 1"),
    counter("SELECT COUNT(*) AS total FROM service_jobs WHERE status IN ('ready','in_progress')"),
    counter("SELECT COUNT(*) AS total FROM bookings WHERE status IN ('requested','confirmed')"),
    counter("SELECT COUNT(*) AS total FROM mechanic_shifts WHERE ended_at IS NULL"),
    // Имя нужно только для текста уведомления: без него пульс остаётся верным.
    db.prepare("SELECT name FROM employees WHERE role = 'mechanic' AND active = 1 ORDER BY id DESC LIMIT 1")
      .get<{ name: string }>().catch(() => null),
  ]);

  if (failures.length || !mechanics || !queue || !bookings || !shifts) {
    console.error("[manager/pulse] счётчики не посчитаны", failures[0]);
    return Response.json({
      stale: true,
      error: describeDatabaseError(failures[0]) ?? "Не удалось проверить изменения на стойке — данные на экране могут быть не последними",
    }, { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" } });
  }

  return Response.json({
    mechanics: Number(mechanics?.total ?? 0),
    // Имя последнего заведённого — чтобы сказать менеджеру, кто появился.
    lastMechanicName: lastMechanic?.name ?? "",
    queue: Number(queue?.total ?? 0),
    bookings: Number(bookings?.total ?? 0),
    shifts: Number(shifts?.total ?? 0),
  }, { headers: { "Cache-Control": "no-store" } });
}
