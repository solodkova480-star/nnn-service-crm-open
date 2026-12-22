import { audit, getDb } from "@/lib/db";
import { displaySpecification } from "@/lib/display-source";
import type { lookupVehicle } from "@/lib/vehicle-lookup";
import { lookupVehicleCached } from "@/lib/vehicle-lookup-cache.server";
import { assertStaffAssignment, getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: сервер должен
// успеть ответить понятной ошибкой раньше, чем платформа оборвёт его молча.
export const maxDuration = 30;

const schema = z.object({ token: z.string().trim().min(8).max(200) });

type VehicleLookup = Awaited<ReturnType<typeof lookupVehicle>>;

/**
 * Подбор, который не может уронить карточку.
 *
 * Из всего ответа карточке нужны четыре поля; если каталог не ответил, они
 * приходят пустыми — механик видит машину, историю и бочки, просто без
 * подсказки по фильтрам. Раньше сбой внешнего источника отдавал 500, и
 * человек у машины получал «QR отклонён».
 */
async function lookupVehicleSafely(
  vin: string,
  hints: Parameters<typeof lookupVehicle>[1],
): Promise<Pick<VehicleLookup, "applications" | "oilFilters" | "serviceFilters" | "serviceFilterNotes" | "oilSpecifications">> {
  try {
    return await lookupVehicleCached(vin, hints);
  } catch (error) {
    console.error("[mechanic/vehicle] подбор по VIN не удался", error);
    return {
      applications: [], oilFilters: [],
      serviceFilters: { oil: [], air: [], fuel: [], cabin: [], transmission: [] },
      serviceFilterNotes: { oil: [], air: [], fuel: [], cabin: [], transmission: [] },
      oilSpecifications: [],
    };
  }
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["mechanic", "manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Некорректный постоянный токен" }, { status: 400 });

  const publicId = parsed.data.token.replace(/^NNN:VEHICLE:/i, "").trim();
  const db = getDb();
  if (session.role === "mechanic" && !await db.prepare("SELECT 1 FROM employees WHERE id=? AND role='mechanic' AND active=1").get(session.employeeId)) {
    return Response.json({ error: "Учётная запись механика отключена" }, { status: 403 });
  }
  const vehicle = await db.prepare(`SELECT v.id, v.vin, v.plate, v.make, v.model, v.year, v.color,
      v.engine_displacement_cc AS engineDisplacementCc, v.engine_power_kw AS enginePowerKw,
      v.engine_code AS engineCode, v.body_code AS bodyCode, v.trim, v.series,
      v.drive_type AS driveType, v.fuel_type AS fuelType,
      COALESCE(mr.mileage_km, v.mileage_km) AS mileageKm, v.qr_public_id AS qrPublicId, c.name AS customerName,
      mr.verification_status AS mileageStatus, mr.source AS mileageSource
    FROM vehicles v
    JOIN customers c ON c.id = v.customer_id
    LEFT JOIN mileage_readings mr ON mr.id = (
      SELECT id FROM mileage_readings WHERE vehicle_id = v.id AND corrected_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1
    )
    WHERE v.qr_public_id = ?`).get(publicId) as Record<string, unknown> | undefined;

  if (!vehicle) return Response.json({ error: "Автомобиль по этому токену не найден" }, { status: 404 });

  const assignments = await db.prepare(`SELECT mechanic_id AS mechanicId FROM service_jobs
      WHERE vehicle_id=? AND status IN ('ready','in_progress')
    UNION
    SELECT mechanic_id AS mechanicId FROM orders
      WHERE vehicle_id=? AND status IN ('receipt_verified','authorized')`).all(Number(vehicle.id), Number(vehicle.id)) as Array<{ mechanicId: number }>;
  if (session.role === "mechanic") {
    if (assignments.length > 1) {
      return Response.json({ error: "У автомобиля несколько активных назначений. Менеджер должен закрыть конфликт." }, { status: 409 });
    }
    if (assignments.length === 1) {
      try {
        // Пустой механик — это невзятая работа, а не чужая: наклейку на стекле
        // механик сканирует как раз затем, чтобы посмотреть машину перед тем,
        // как браться. Отбивать его здесь не за что.
        const assigned = assignments[0].mechanicId;
        assertStaffAssignment(session, assigned === null || assigned === undefined ? null : Number(assigned));
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : "Автомобиль назначен другому механику" }, { status: 403 });
      }
    }
  }

  const latestOrder = await db.prepare(`SELECT code, status, payment_status AS paymentStatus, service_name AS serviceName
    FROM orders WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1`).get(Number(vehicle.id));
  const catalogProducts = await db.prepare(`SELECT id, name, viscosity, approvals, price_per_liter_tiyn AS pricePerLiterTiyn
    FROM products ORDER BY name`).all();
  const storedFuel = String(vehicle.fuelType ?? "");
  const fuelType = /diesel|дизел/i.test(storedFuel) ? "diesel" as const
    : /gasoline|petrol|бензин/i.test(storedFuel) ? "gasoline" as const : undefined;
  // Подбор фильтров — украшение карточки, а не условие её открытия: данные
  // машины лежат в нашей базе. Раньше сбой внешнего каталога улетал наружу, и
  // механик у машины получал «QR отклонён» вместо карточки.
  const lookup = await lookupVehicleSafely(String(vehicle.vin), {
    make: String(vehicle.make ?? ""),
    model: String(vehicle.model ?? ""),
    year: String(vehicle.year ?? ""),
    engineDisplacementCc: String(vehicle.engineDisplacementCc ?? ""),
    enginePowerKw: String(vehicle.enginePowerKw ?? ""),
    engineCode: String(vehicle.engineCode ?? ""),
    bodyCode: String(vehicle.bodyCode ?? ""),
    trim: String(vehicle.trim ?? ""),
    series: String(vehicle.series ?? ""),
    driveType: String(vehicle.driveType ?? ""),
    fuelType,
  });
  const primaryApplication = lookup.applications[0] ?? null;
  const actor = staffAuditIdentity(session);
  await audit(actor.actorType, actor.actorId, "vehicle_opened_by_permanent_token", "vehicle", Number(vehicle.id), {
    assignedMechanicIds: assignments.map((assignment) => Number(assignment.mechanicId)),
    readOnly: assignments.length === 0,
    assignmentOverride: session.role !== "mechanic" && assignments.length > 0,
  });

  return Response.json({
    status: "vehicle_opened",
    vehicle,
    latestOrder: latestOrder ?? null,
    catalogProducts,
    fitment: primaryApplication ? {
      engineCode: primaryApplication.engineCode,
      bodyCode: primaryApplication.bodyCode,
      engine: primaryApplication.engineVolumeCc ? `${primaryApplication.engineVolumeCc} см³` : "",
    } : null,
    oilFilters: lookup.oilFilters,
    serviceFilters: lookup.serviceFilters,
    // Вид фильтра коробки едет вместе с артикулами: механик у наклейки должен
    // знать, что сетку положено промыть, а не искать деталь.
    serviceFilterNotes: lookup.serviceFilterNotes,
    // Подбор мог прийти из кэша, записанного до переименования: подпись
    // источника и ссылка на сайт чужого каталога механику не уходят.
    fluidSpecifications: lookup.oilSpecifications.map(displaySpecification),
  });
}
