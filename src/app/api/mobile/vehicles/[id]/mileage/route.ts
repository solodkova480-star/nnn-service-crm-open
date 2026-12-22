import { audit, getDb } from "@/lib/db";
import { accountVehicleIds, getClientAccount, mobileUnauthorized } from "@/lib/mobile-auth.server";
import { plausibleDailyKmBetween } from "@/lib/mileage-reminders";
import { mobileUnavailable } from "@/lib/mobile-route";
import { parseDbDate } from "@/lib/mobile-dates";
import { rateLimitResponse } from "@/lib/rate-limit";
import { accountRateLimit } from "@/lib/mobile-rate-limit";
import { z } from "zod";

export const runtime = "nodejs";

const schema = z.object({ mileageKm: z.number().int().min(0).max(5_000_000) });

/**
 * Клиент сообщает текущий пробег: прогноз следующей замены и напоминания
 * становятся точнее. Ниже последнего сверенного механиком — не принимается.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try { return await handlePost(request, context); } catch (error) { return mobileUnavailable("mobile-mileage", request, error); }
}

async function handlePost(request: Request, context: { params: Promise<{ id: string }> }) {
  const account = await getClientAccount(request);
  if (!account) return mobileUnauthorized();
  // Лимит после проверки сессии и по аккаунту: за одним внешним адресом
  // оператора сидит полгорода, и общий бюджет расходовали чужие люди.
  const limited = accountRateLimit("mobile-mileage", account.id, 30, 60 * 60_000)
    ?? rateLimitResponse(request, "mobile-mileage-ip", 120, 60 * 60_000);
  if (limited) return limited;
  const { id } = await context.params;
  const vehicleId = Number(id);
  const db = getDb();
  if (!(await accountVehicleIds(account, db)).includes(vehicleId)) return Response.json({ error: "Автомобиль не привязан к аккаунту" }, { status: 404 });
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Введите пробег" }, { status: 400 });
  const vehicle = await db.prepare("SELECT mileage_km AS mileageKm FROM vehicles WHERE id = ?").get<{ mileageKm: number }>(vehicleId);
  if (!vehicle) return Response.json({ error: "Автомобиль не найден" }, { status: 404 });
  // Опора для проверки скачка должна быть такой, которую клиент сам изменить не
  // может, иначе получается храповик: +50 000 км за запрос, и через несколько
  // запросов машина «проехала» миллион, после чего менеджер не может её принять
  // (приёмка не пускает пробег ниже сохранённого).
  //
  // Берём последнюю отметку, сделанную сотрудником — механиком при сверке или
  // менеджером на приёмке. Если сотрудник машину ещё не видел (клиент завёл её
  // сам), опираемся на самую первую заявленную им цифру: она тоже неизменна.
  const staffReading = await db.prepare(`SELECT mileage_km AS mileageKm FROM mileage_readings
    WHERE vehicle_id = ? AND recorded_by_type = 'employee' AND corrected_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get<{ mileageKm: number }>(vehicleId);
  const firstReading = await db.prepare(`SELECT mileage_km AS mileageKm FROM mileage_readings
    WHERE vehicle_id = ? AND corrected_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 1`)
    .get<{ mileageKm: number }>(vehicleId);
  const verified = await db.prepare("SELECT mileage_km AS mileageKm FROM mileage_readings WHERE vehicle_id = ? AND verification_status = 'verified' AND corrected_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1").get<{ mileageKm: number }>(vehicleId);
  const floor = Math.max(Number(verified?.mileageKm ?? 0), Number(staffReading?.mileageKm ?? 0), 0);
  if (parsed.data.mileageKm < floor) return Response.json({ error: `Пробег не может быть меньше отметки сервиса: ${floor.toLocaleString("ru-KZ")} км` }, { status: 409 });
  const baseline = staffReading || verified
    ? Math.max(Number(verified?.mileageKm ?? 0), Number(staffReading?.mileageKm ?? 0))
    : Number(firstReading?.mileageKm ?? vehicle.mileageKm);
  const jump = parsed.data.mileageKm - baseline;
  if (jump > 50_000) return Response.json({ error: "Слишком большой скачок пробега с последней сверки — проверьте цифры или сообщите менеджеру" }, { status: 409 });

  // Отметка, машина и напоминания — одной транзакцией. Раньше INSERT в историю
  // шёл сам по себе, и когда следующий UPDATE падал (на бою — CHECK на
  // estimated_daily_km), клиент видел «сервис недоступен», отметка в истории
  // уже лежала, а mileage_km в карточке так и не обновился.
  const measuredDailyKm = await db.transaction(async (tx) => {
    const inserted = await tx.prepare(`INSERT INTO mileage_readings (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
      VALUES (?, ?, 'customer_reported', 'unverified', 'customer', ?, 'Введён клиентом в приложении')`).run(vehicleId, parsed.data.mileageKm, account.id);

    // Дата свежести обновляется при любом принятом ответе, включая «столько же».
    // Раньше она двигалась только вверх по цифре, и машина, полгода простоявшая
    // в гараже, всё равно «накручивала» километры в прогнозе: клиент честно
    // подтверждал тот же пробег, а приложение рисовало ему «просрочено».
    //
    // Заодно уточняем темп: сколько машина реально проезжает в день, видно по
    // двум последним отметкам, а не по цифре, которую менеджер назвал на глаз.
    // Неправдоподобный темп (опечатка в цифре) прогноз не трогает — см.
    // MAX_PLAUSIBLE_DAILY_KM.
    const previous = await tx.prepare(`SELECT mileage_km AS mileageKm, created_at AS createdAt FROM mileage_readings
      WHERE vehicle_id = ? AND corrected_at IS NULL AND id <> ?
      ORDER BY created_at DESC, id DESC LIMIT 1`).get<{ mileageKm: number; createdAt: string }>(vehicleId, Number(inserted.lastInsertRowid));
    const dailyKm = previous
      ? plausibleDailyKmBetween(
          { mileageKm: Number(previous.mileageKm), at: parseDbDate(previous.createdAt) ?? new Date() },
          { mileageKm: parsed.data.mileageKm, at: new Date() },
        )
      : null;

    const nextMileageKm = Math.max(parsed.data.mileageKm, Number(vehicle.mileageKm));
    if (dailyKm) {
      await tx.prepare("UPDATE vehicles SET mileage_km = ?, estimated_daily_km = ?, mileage_estimated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(nextMileageKm, dailyKm, vehicleId);
      // Дата напоминания считалась один раз — по цифре «сколько ездит в день»,
      // которую менеджер назвал на глаз при закрытии работы, и больше не
      // менялась никогда. Клиент, который ездит вдвое больше, получал звонок
      // сильно позже, чем проезжал интервал: измеренный темп ложился в машину,
      // а напоминание оставалось на прежней дате.
      //
      // Двигаем дату только в сторону «раньше». Исходная могла быть поставлена
      // по календарю (масло стареет и в гараже), а отдельно эта граница нигде
      // не хранится — значит откладывать напоминание дальше неё нельзя.
      const active = await tx.prepare(`SELECT id, target_mileage_km AS targetMileageKm, scheduled_at AS scheduledAt
        FROM service_reminders WHERE vehicle_id = ? AND status IN ('scheduled','ready')`)
        .all<{ id: number; targetMileageKm: number; scheduledAt: string }>(vehicleId);
      for (const reminder of active) {
        const remainingKm = Math.max(0, Number(reminder.targetMileageKm) - parsed.data.mileageKm);
        const dueAt = new Date(Date.now() + Math.max(1, Math.ceil(remainingKm / dailyKm)) * 86_400_000);
        const planned = parseDbDate(reminder.scheduledAt);
        if (planned && planned.getTime() <= dueAt.getTime()) continue;
        await tx.prepare(`UPDATE service_reminders SET scheduled_at = ?, estimated_daily_km = ?
          WHERE id = ? AND status IN ('scheduled','ready')`)
          .run(dueAt.toISOString(), dailyKm, reminder.id);
      }
    } else {
      await tx.prepare("UPDATE vehicles SET mileage_km = ?, mileage_estimated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(nextMileageKm, vehicleId);
    }
    return dailyKm;
  });
  await audit("client", account.id, "client_mileage_reported", "vehicle", vehicleId, {
    mileageKm: parsed.data.mileageKm, measuredDailyKm,
  });
  return Response.json({ mileageKm: parsed.data.mileageKm, estimatedDailyKm: measuredDailyKm ?? undefined });
}
