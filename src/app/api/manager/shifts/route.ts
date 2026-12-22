import { shiftStartedAt, closeShift, ensureShiftSchema, openShift, ShiftError, startOfServiceDay, statsForMechanics } from "@/lib/mechanic-shifts.server";
import { getDb } from "@/lib/db";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: сервер должен
// успеть ответить понятной ошибкой раньше, чем платформа оборвёт его молча.
export const maxDuration = 30;

/**
 * Смены механиков глазами менеджера: кто сейчас на смене и сколько сделал.
 * Смену ставит менеджер — механик у стойки не должен помнить про кнопку.
 */
async function handleGet(request: Request) {
  if (!getStaffSession(request, ["manager", "owner"])) return staffUnauthorized();
  // Замер по этапам. Первое обращение к новому инстансу иногда не укладывается
  // в отведённое функции время, и без разметки непонятно, что именно тянется:
  // подключение к базе, проверка схемы или сам подсчёт. Лог пишется только для
  // медленных ответов, чтобы не засорять журнал обычной работой.
  const startedAt = Date.now();
  const marks: string[] = [];
  const mark = (step: string) => marks.push(`${step}:${Date.now() - startedAt}мс`);

  const db = getDb();
  mark("база");
  await ensureShiftSchema(db);
  mark("схема");
  // Запасной запрос остаётся для старой базы без колонки active, но роль
  // фильтрует в любом случае. Раньше он возвращал ВСЕХ сотрудников, и любой
  // отказ базы — таймаут, блокировка, обрыв — превращался в табель, где рядом с
  // механиками стоят владелец и менеджер: «Открыть смену» отвечало им 409, а
  // почему человек в списке есть, а смену ему не открыть, видно не было.
  const mechanics = await db.prepare(`SELECT id, name FROM employees WHERE role = 'mechanic' AND active = 1 ORDER BY name`)
    .all<{ id: number; name: string }>()
    .catch((error: unknown) => {
      if (describeDatabaseError(error) || error instanceof DatabaseUnavailableError) throw error;
      return db.prepare("SELECT id, name FROM employees WHERE role = 'mechanic' ORDER BY name").all<{ id: number; name: string }>();
    });

  mark("механики");
  const now = new Date();
  const nowIso = now.toISOString();
  const startOfDay = startOfServiceDay(now);

  // Открытые смены — одной выборкой на всех. Раньше на каждого механика уходил
  // отдельный запрос, и табель не укладывался в отведённое функции время.
  //
  // Берём все открытые, а не только по активным механикам: человека могли
  // отключить посреди смены. Тогда он пропадал из табеля вместе с кнопкой
  // «Закрыть смену», а смена оставалась открытой навсегда и копила часы.
  const openShifts = await db.prepare(`SELECT mechanic_id AS mechanicId, MAX(id) AS id, MAX(started_at) AS startedAt
      FROM mechanic_shifts WHERE ended_at IS NULL GROUP BY mechanic_id`)
      .all<{ mechanicId: number; id: number; startedAt: string }>();
  const openByMechanic = new Map(openShifts.map((row) => [Number(row.mechanicId), row]));

  const listed = new Set(mechanics.map((mechanic) => mechanic.id));
  const strayIds = [...openByMechanic.keys()].filter((id) => !listed.has(id));
  if (strayIds.length) {
    // Роль всё равно проверяем: в табеле механики, а не все, кому когда-то открыли смену.
    const stray = await db.prepare(`SELECT id, name FROM employees WHERE role = 'mechanic' AND id IN (${strayIds.map(() => "?").join(",")})`)
      .all<{ id: number; name: string }>(...strayIds);
    for (const row of stray) mechanics.push(row);
    mechanics.sort((left, right) => left.name.localeCompare(right.name, "ru"));
  }

  const [shiftStats, todayStats] = await Promise.all([
    // Момент начала смены приходит из Postgres объектом даты, а из SQLite
    // текстом: приводим к одному виду, иначе граница окна выработки уезжает.
    statsForMechanics(db, openShifts.map((row) => ({ mechanicId: Number(row.mechanicId), fromIso: shiftStartedAt(row.startedAt) })), nowIso),
    statsForMechanics(db, mechanics.map((mechanic) => ({ mechanicId: mechanic.id, fromIso: startOfDay.toISOString() })), nowIso),
  ]);

  const rows = mechanics.map((mechanic) => {
    const open = openByMechanic.get(mechanic.id);
    return {
      mechanicId: mechanic.id,
      name: mechanic.name,
      shiftId: open ? Number(open.id) : null,
      startedAt: open ? String(open.startedAt) : null,
      onShift: Boolean(open),
      shift: open ? shiftStats.get(mechanic.id) ?? null : null,
      today: todayStats.get(mechanic.id) ?? { jobs: 0, vehicles: 0, engineChanges: 0, transmissionChanges: 0, filtersOnly: 0, litres: 0, earningsTiyn: 0 },
    };
  });
  mark("табель");
  const totalMs = Date.now() - startedAt;
  if (totalMs > 3_000) console.log(`[manager/shifts] медленно: ${totalMs}мс — ${marks.join(" ")}`);
  return Response.json({ mechanics: rows });
}

const schema = z.object({ mechanicId: z.number().int().positive(), action: z.enum(["open", "close"]) });

/** Менеджер открывает и закрывает смену механику. */
async function handlePost(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите механика и действие" }, { status: 400 });
  if (parsed.data.action === "open") {
    return Response.json({ shift: await openShift(parsed.data.mechanicId) });
  }
  const closed = await closeShift(parsed.data.mechanicId);
  if (!closed) return Response.json({ error: "У этого механика нет открытой смены" }, { status: 409 });
  return Response.json({ shift: closed });
}

/**
 * Сбой базы — ответ словами, а не 500. Менеджер жмёт «Открыть смену» и должен
 * понимать, что произошло и стоит ли нажать ещё раз.
 */
function unavailable(error: unknown) {
  // Отказ по делу («механик отключён») — это 409 и текст, а не авария сервера.
  if (error instanceof ShiftError) return Response.json({ error: error.message }, { status: 409 });
  console.error("[manager/shifts] запрос не удался", error);
  return Response.json({
    error: describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : "Сервер временно недоступен — попробуйте через несколько секунд"),
  }, { status: 503 });
}

export async function GET(request: Request) {
  try { return await handleGet(request); } catch (error) { return unavailable(error); }
}

export async function POST(request: Request) {
  try { return await handlePost(request); } catch (error) { return unavailable(error); }
}
