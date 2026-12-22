import { audit, getDb } from "@/lib/db";
import { findLiveCustomerByPhone } from "@/lib/customer-lookup.server";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { normalizePhone } from "@/lib/phone";
import { randomUUID } from "node:crypto";
import { normalizeVehicleIdentifier } from "@/lib/vehicle-identifier";
import { rateLimitResponse } from "@/lib/rate-limit";
import { reportRouteError } from "@/lib/error-monitor.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * Отказ, о котором клиенту надо рассказать словами: машина уже за другим
 * человеком, техпаспорт уже использован. Всё остальное, что может вылететь из
 * транзакции, — это авария сервера, и её текст наружу не уходит.
 */
class RegistrationConflictError extends Error {}

const registrationSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().min(10).max(24),
  vin: z.string().trim().toUpperCase().min(6).max(20).regex(/^[A-Z0-9-]+$/),
  plate: z.string().trim().toUpperCase().min(4).max(16),
  make: z.string().trim().min(2).max(60),
  model: z.string().trim().min(1).max(80),
  color: z.string().trim().min(1).max(60),
  year: z.number().int().min(1950).max(new Date().getFullYear() + 1).nullable(),
  // Объём и мощность прочитаны из техпаспорта ровно так же, как марка и год.
  // Без них карточка машины приезжает к менеджеру наполовину пустой, а подбор
  // масла и фильтров теряет два признака, по которым он и различает
  // модификации одной модели.
  // Ноль из формы — «не указано», а не объём: на бою CHECK требует объём ≥ 1 и мощность > 0.
  engineDisplacementCc: z.number().int().min(0).max(20_000).nullable().optional().transform((value) => (value ? value : null)),
  enginePowerKw: z.number().int().min(0).max(2_000).nullable().optional().transform((value) => (value ? value : null)),
  mileageKm: z.number().int().min(0).max(5_000_000),
  documentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  originalName: z.string().trim().min(1).max(180),
  parseConfidence: z.number().min(0).max(100),
});

export async function POST(request: Request) {
  // Машину заводит сотрудник. Страница /client/register и так закрыта входом
  // для сотрудников (matcher в proxy.ts), а сам роут проверял только переменную
  // окружения: пока она выключена — форма у менеджера отвечала «регистрирует
  // менеджер» и не работала вовсе, а стоило её включить — запись в CRM
  // открывалась всему интернету. Кто знает VIN (он есть в объявлениях и под
  // лобовым стеклом) и телефон владельца, тот переписывал данные машины,
  // ставил «подтверждённый» техпаспорт, сдвигал пробег и получал постоянную
  // ссылку на карточку — по ней машина привязывается к чужому приложению.
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const limited = rateLimitResponse(request, "client-register", 5, 15 * 60_000);
  if (limited) return limited;
  const parsed = registrationSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Проверьте данные автомобиля, телефон и пробег" }, { status: 400 });
  }

  const input = parsed.data;
  const identifierKey = normalizeVehicleIdentifier(input.vin);
  if (identifierKey.length < 6) {
    return Response.json({ error: "VIN/FRAME должен содержать минимум 6 букв или цифр" }, { status: 400 });
  }
  const phone = normalizePhone(input.phone);
  if (!phone) return Response.json({ error: "Введите полный номер телефона" }, { status: 400 });
  const db = getDb();

  try {
    const result = await db.transaction(async (tx) => {
      let customer: { id: number } | undefined = (await findLiveCustomerByPhone(tx, phone)) ?? undefined;
      if (!customer) {
        const created = await tx.prepare("INSERT INTO customers (phone, name) VALUES (?, ?)").run(phone, input.name);
        customer = { id: Number(created.lastInsertRowid) };
      } else {
        // Имя в существующей карточке не трогаем: роут публичный, и посторонний,
        // зная только телефон, переписывал бы имя настоящего клиента в CRM.
        // Имя правит менеджер на приёмке, когда человек стоит перед ним.
        await tx.prepare("UPDATE customers SET name = ? WHERE id = ? AND (name IS NULL OR trim(name) = '')")
          .run(input.name, customer.id);
      }

      const existingVehicle = await tx.prepare("SELECT id, customer_id AS customerId FROM vehicles WHERE identifier_key = ?").get(identifierKey) as
        | { id: number; customerId: number }
        | undefined;
      if (existingVehicle && existingVehicle.customerId !== customer.id) {
        throw new RegistrationConflictError("Этот VIN/FRAME уже привязан к другому клиенту. Нужна проверка сотрудника.");
      }

      let vehicleId = existingVehicle?.id;
      if (!vehicleId) {
        const created = await tx.prepare(`INSERT INTO vehicles
          (customer_id, vin, identifier_key, plate, make, model, year, color,
           engine_displacement_cc, engine_power_kw, mileage_km, qr_public_id, client_access_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(customer.id, input.vin, identifierKey, input.plate, input.make, input.model, input.year, input.color,
            input.engineDisplacementCc ?? null, input.enginePowerKw ?? null, input.mileageKm,
            `car_${randomUUID()}`, `client_${randomUUID()}`);
        vehicleId = Number(created.lastInsertRowid);
      } else {
        // Пустое значение не затирает записанное. Год приезжает пустым, когда
        // в документе он не пропечатался, и прежняя запись обнуляла его в
        // карточке — а по году идёт отбор модификаций, без него подбор
        // фильтров уходит по всем выпускам модели сразу.
        await tx.prepare(`UPDATE vehicles SET
            plate = ?, make = ?, model = ?,
            year = COALESCE(?, year),
            color = COALESCE(?, color),
            engine_displacement_cc = COALESCE(?, engine_displacement_cc),
            engine_power_kw = COALESCE(?, engine_power_kw)
          WHERE id = ?`)
          .run(input.plate, input.make, input.model, input.year, input.color || null,
            input.engineDisplacementCc ?? null, input.enginePowerKw ?? null, vehicleId);
      }

      const duplicateDocument = await tx.prepare("SELECT vehicle_id AS vehicleId FROM vehicle_document_checks WHERE file_sha256 = ?")
        .get(input.documentSha256) as { vehicleId: number } | undefined;
      if (duplicateDocument && duplicateDocument.vehicleId !== vehicleId) {
        throw new RegistrationConflictError("Этот техпаспорт уже использован для другого автомобиля.");
      }

      if (!duplicateDocument) {
        await tx.prepare(`INSERT INTO vehicle_document_checks
          (customer_id, vehicle_id, file_sha256, original_name, parse_confidence, extracted_fields, status)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(
            customer.id,
            vehicleId,
            input.documentSha256,
            input.originalName,
            input.parseConfidence,
            JSON.stringify({ ownerName: input.name, vin: input.vin, plate: input.plate, make: input.make, model: input.model, year: input.year, color: input.color }),
            input.parseConfidence >= 55 ? "confirmed" : "manual_review",
          );
      }

      await tx.prepare(`INSERT INTO mileage_readings
        (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
        VALUES (?, ?, 'customer_reported', 'unverified', 'customer', ?, 'Указан клиентом при регистрации')`)
        .run(vehicleId, input.mileageKm, customer.id);

      await audit("customer", customer.id, "vehicle_registered", "vehicle", vehicleId, {
        mileageKm: input.mileageKm,
        mileageStatus: "unverified",
        documentConfidence: input.parseConfidence,
      }, tx);

      const access = await tx.prepare("SELECT client_access_id AS vehicleAccessToken FROM vehicles WHERE id = ?")
        .get(vehicleId) as { vehicleAccessToken: string } | undefined;
      if (!access?.vehicleAccessToken) throw new Error("Не удалось создать защищённую ссылку автомобиля");
      return { customerId: customer.id, vehicleId, vehicleAccessToken: access.vehicleAccessToken };
    });

    return Response.json({ ...result, status: "registered" }, { status: 201 });
  } catch (error) {
    // Раньше отсюда наружу уходил текст любой ошибки драйвера базы — имена
    // таблиц, колонок и констрейнтов, — и всё это под видом «конфликта»: отказ
    // базы приезжал менеджеру как 409 и не попадал в «Ошибки системы», поэтому
    // владелец видел только «кнопка не работает».
    if (error instanceof RegistrationConflictError) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    const known = describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : null);
    if (known) return Response.json({ error: known }, { status: 503 });
    void reportRouteError("client-register", request, error);
    return Response.json({ error: "Не удалось сохранить автомобиль — повторите через минуту" }, { status: 500 });
  }
}
