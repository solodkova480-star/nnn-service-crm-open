import { audit, getDb } from "@/lib/db";
import { ensureMileageCorrectionSchema } from "@/lib/mileage-corrections.server";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { BREAK_IN_INTERVAL_KM, SERVICE_INTERVAL_KM } from "@/lib/mileage-reminders";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

/**
 * Исправление пробега машины.
 *
 * Механик набирает пробег на замасленном экране и промахивается разрядом:
 * 1 250 000 вместо 125 000. Подтверждение скачка — одна кнопка, и она же
 * выскакивает на честных случаях (такси, машина из-за границы), поэтому её
 * нажимают не глядя.
 *
 * Дальше машина выпадала из сервиса навсегда: сверенная отметка становится
 * непробиваемым полом, и приёмка отвечает «пробег ниже последнего
 * сохранённого». Принять машину можно было, только вписав ещё большую
 * неправду, а исправить — только руками в базе. Напоминания при этом считаются
 * от миллиона километров и не приходят никогда.
 *
 * Коррекция не переписывает историю: старая отметка помечается ошибочной, а
 * рядом встаёт новая — с причиной и автором. Так в журнале видно, что было и
 * кто поправил.
 */
const schema = z.object({
  vehicleId: z.number().int().positive(),
  mileageKm: z.number().int().min(0).max(5_000_000),
  reason: z.string().trim().min(5).max(300),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Укажите машину, верный пробег и причину (не короче 5 символов)" }, { status: 400 });
  }
  const { vehicleId, mileageKm, reason } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();
  await ensureMileageCorrectionSchema(db);

  try {
    const result = await db.transaction(async (tx) => {
      const vehicle = await tx.prepare(`SELECT id, plate, make, model, mileage_km AS mileageKm
        FROM vehicles WHERE id = ? FOR UPDATE`)
        .get<{ id: number; plate: string; make: string; model: string; mileageKm: number }>(vehicleId);
      if (!vehicle) throw new Error("Автомобиль не найден");

      // Пока по машине идёт работа, менять пробег нельзя: механик как раз его и
      // вводит, и правка из-под руки разошлась бы с бланком.
      const active = await tx.prepare(`SELECT code FROM service_jobs
        WHERE vehicle_id = ? AND status IN ('ready', 'in_progress') LIMIT 1`).get<{ code: string }>(vehicleId);
      if (active) throw new Error(`По машине идёт работа ${active.code} — исправьте пробег после её закрытия`);

      const wrong = await tx.prepare(`SELECT id, mileage_km AS mileageKm FROM mileage_readings
        WHERE vehicle_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
        .get<{ id: number; mileageKm: number }>(vehicleId);

      // Ошибочные отметки помечаем, а не удаляем: история должна остаться, но
      // из расчёта текущего пробега такие строки выпадают.
      const marked = await tx.prepare(`UPDATE mileage_readings SET corrected_at = ?
        WHERE vehicle_id = ? AND corrected_at IS NULL AND mileage_km > ?`)
        .run(new Date().toISOString(), vehicleId, mileageKm);

      await tx.prepare(`INSERT INTO mileage_readings
        (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
        VALUES (?, ?, 'mechanic_verified', 'verified', 'employee', 1, ?)`)
        .run(vehicleId, mileageKm, `Исправлено вручную: ${reason}`.slice(0, 200));

      await tx.prepare("UPDATE vehicles SET mileage_km = ?, mileage_estimated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(mileageKm, vehicleId);

      // Напоминания считались от неверной цифры. Отменять их нельзя: следующее
      // ставит только следующая замена, а клиента ради неё и зовут — машина
      // выпадала из напоминаний навсегда. Поэтому цель пересчитывается от
      // исправленного пробега тем же интервалом, каким её посчитали при замене.
      const stale = await tx.prepare(`SELECT r.id, r.target_mileage_km AS targetMileageKm,
          r.estimated_daily_km AS estimatedDailyKm, r.scheduled_at AS scheduledAt, r.message, r.system,
          rec.mileage_km AS recordMileageKm
        FROM service_reminders r LEFT JOIN service_job_records rec ON rec.id = r.service_record_id
        WHERE r.vehicle_id = ? AND r.status IN ('scheduled', 'ready')`)
        .all<{ id: number; targetMileageKm: number; estimatedDailyKm: number; scheduledAt: string; message: string; system: string; recordMileageKm: number | null }>(vehicleId);
      for (const reminder of stale) {
        // Обкаточное напоминание живёт без записи о работе: интервал у него —
        // обкатки, а не «цель минус ноль».
        const hasRecord = reminder.recordMileageKm !== null && reminder.recordMileageKm !== undefined;
        const recorded = hasRecord ? Number(reminder.recordMileageKm) : NaN;
        const span = Number(reminder.targetMileageKm) - recorded;
        // Интервал восстанавливаем из самой строки: у заводского регламента он
        // не 5 000 км, и подменять его общей константой значит звать клиента
        // раньше, чем написано в мануале. Справочное значение — только запасное.
        const intervalKm = !hasRecord
          ? BREAK_IN_INTERVAL_KM
          : Number.isFinite(span) && span > 0
            ? span
            : SERVICE_INTERVAL_KM[reminder.system === "transmission" ? "transmission" : "engine"];
        const target = mileageKm + intervalKm;
        const dailyKm = Math.max(1, Number(reminder.estimatedDailyKm) || 1);
        const byMileage = new Date(Date.now() + Math.ceil(intervalKm / dailyKm) * 86_400_000);
        const previous = new Date(String(reminder.scheduledAt));
        // Календарный срок правка пробега не отменяет: масло стареет и в
        // гараже, поэтому берём то, что наступит раньше.
        const scheduledAt = Number.isFinite(previous.getTime()) && previous.getTime() < byMileage.getTime() ? previous : byMileage;
        const message = String(reminder.message)
          .replace(Number(reminder.targetMileageKm).toLocaleString("ru-KZ"), target.toLocaleString("ru-KZ"));
        await tx.prepare(`UPDATE service_reminders SET target_mileage_km = ?, scheduled_at = ?, message = ? WHERE id = ?`)
          .run(target, scheduledAt.toISOString(), message, reminder.id);
      }

      await audit(actor.actorType, actor.actorId, "mileage_corrected", "vehicle", vehicleId, {
        plate: vehicle.plate, from: Number(wrong?.mileageKm ?? vehicle.mileageKm), to: mileageKm,
        reason, rescheduledReminders: stale.length, markedReadings: marked.changes,
      }, tx);

      return {
        plate: vehicle.plate,
        vehicle: `${vehicle.make} ${vehicle.model}`,
        was: Number(wrong?.mileageKm ?? vehicle.mileageKm),
        now: mileageKm,
        rescheduledReminders: stale.length,
        markedReadings: marked.changes,
      };
    });
    return Response.json({ corrected: true, ...result });
  } catch (error) {
    return managerRouteFailure("manager/mileage-correction", request, error, "Не удалось исправить пробег");
  }
}
