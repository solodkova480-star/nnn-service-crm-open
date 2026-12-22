import { randomUUID } from "node:crypto";
import { z } from "zod";

import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";
import { ensureCustomerMergeSchema } from "@/lib/customer-merge.server";
import { findLiveCustomerByPhone } from "@/lib/customer-lookup.server";
import { audit, getDb } from "@/lib/db";
import { latinizeDoubles, latinizePlate } from "@/lib/plate";
import { normalizePhone } from "@/lib/phone";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { normalizeVehicleIdentifier } from "@/lib/vehicle-identifier";
import { ARCHIVE_PHONE, ensureVehicleReleaseSchema } from "@/lib/vehicle-release.server";
import { findVinNeighbours, type VinNeighbour } from "@/lib/vin-similarity";
import {
  assertNotWorkshopPhone, createBreakInReminder, describeVehicleOwner,
  loadActiveWorkshop, setDocumentStatus, VehicleOwnedElsewhereError, workshopClientsSchemaReady,
} from "@/lib/workshop-clients.server";

export const runtime = "nodejs";
export const maxDuration = 30;

const text = (max: number) => z.string().trim().max(max).default("");

/**
 * Объём (см³, integer, на бою CHECK 1..30000) и мощность (кВт, numeric > 0)
 * приходят со стойки строкой из техпаспорта или распознавания. Раньше они
 * биндились как есть: «1.6» (литры вместо см³) давал 22P02 на integer,
 * 35 000 — нарушение CHECK, и запись клиента падала целиком с «Не удалось
 * записать клиента». Мотор в этой карточке — сведения второстепенные:
 * непонятное значение не пишем (NULL), а клиента заводим. Дробный объём не
 * округляем — «1.6» это не 2 см³, а другая единица.
 */
const numeric = (value: unknown) => Number(String(value ?? "").trim().replace(",", "."));
const engineDisplacementCc = z.union([z.number(), z.string()]).optional().transform((value) => {
  const parsed = numeric(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 30_000 ? parsed : null;
});
const enginePowerKw = z.union([z.number(), z.string()]).optional().transform((value) => {
  const parsed = numeric(value);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 2_000 ? parsed : null;
});

/**
 * Клиент и машина без заказа и оплаты.
 *
 * СТО-партнёр поставило клиенту контрактный мотор и залило наше обкаточное
 * масло — к нам он приедет через тысячу километров на первую замену. Чтобы
 * этот человек не потерялся и при приезде не оказался «VIN за другим
 * клиентом», карточку заводят сразу: на телефон самого клиента, с отметкой,
 * через какое СТО пришёл, с машиной по VIN или госномеру, техпаспортом (файл,
 * вручную с бумажного, со слов) и напоминанием об обкатке в WhatsApp.
 * Приглашение в кабинет выпишет первая приёмка — как у всех.
 */
const schema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(10).max(24),
  /** VIN/FRAME, а без техпаспорта — госномер (стойка шлёт `vin || plate`). */
  vin: z.string().trim().max(24).transform((value) => latinizeDoubles(value)).pipe(z.string().min(6).max(24).regex(/^[A-Z0-9 -]+$/, "только латиница, цифры, пробел и дефис — проверьте раскладку")),
  /** Пусто — машина без номера (транзит, из салона), как и на приёмке. */
  plate: z.string().trim().max(16).transform((value) => latinizePlate(value)).refine((value) => value.length === 0 || value.length >= 4, "Госномер — не короче 4 знаков, либо пусто"),
  /** Машина уже выбрана в карточке клиента — обкатку записываем на неё, а не ищем по ключу. */
  vehicleId: z.number().int().positive().nullable().optional(),
  make: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  year: z.number().int().min(1950).max(2100).nullable().optional(),
  color: text(60),
  engineDisplacementCc,
  enginePowerKw,
  engineCode: text(60),
  initialMileageKm: z.number().int().min(0).max(3_000_000),
  estimatedDailyKm: z.number().int().min(1).max(2000).default(40),
  workshopId: z.number().int().positive().nullable().optional(),
  /** Заливали обкаточное масло — напоминание о первой замене через 1 000 км / месяц. */
  breakIn: z.boolean().default(true),
  documentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().or(z.literal("")),
  originalName: text(180),
  parseConfidence: z.number().min(0).max(100).default(0),
  manualDocument: z.boolean().default(false),
  withoutDocument: z.boolean().default(false),
  confirmNewVehicle: z.boolean().default(false),
});

class DuplicateVehicleError extends Error {
  readonly neighbours: VinNeighbour[];
  constructor(message: string, neighbours: VinNeighbour[]) {
    super(message);
    this.name = "DuplicateVehicleError";
    this.neighbours = neighbours;
  }
}

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = String(issue?.path?.[0] ?? "");
    const label: Record<string, string> = { name: "ФИО", phone: "телефон", vin: "VIN или госномер", plate: "госномер", make: "марка", model: "модель", year: "год", initialMileageKm: "пробег", estimatedDailyKm: "км в день" };
    return Response.json({ error: field && label[field] ? `Поле «${label[field]}»: ${issue.message}` : "Заполните имя, телефон, VIN или госномер, марку, модель и пробег" }, { status: 400 });
  }
  // Кириллическая опечатка в госномере-ключе («А123ВС» латиницей и кириллицей)
  // давала бы два разных identifier_key — латинизируем и ключ, как госномер.
  const input = { ...parsed.data, vin: latinizePlate(parsed.data.vin) };
  const identifierKey = normalizeVehicleIdentifier(input.vin);
  if (identifierKey.length < 6) return Response.json({ error: "VIN/FRAME или госномер должен содержать минимум 6 букв или цифр" }, { status: 400 });
  const phone = normalizePhone(input.phone);
  if (!phone) return Response.json({ error: "Введите полный номер телефона" }, { status: 400 });
  if (phone === ARCHIVE_PHONE) return Response.json({ error: "Это служебный номер сервиса — укажите телефон клиента" }, { status: 400 });
  if (!input.documentSha256 && !input.manualDocument && !input.withoutDocument) {
    return Response.json({ error: "Отметьте, откуда данные машины: техпаспорт загружен, переписан вручную или со слов клиента" }, { status: 400 });
  }

  const db = getDb();
  await ensureVehicleReleaseSchema(db);
  await ensureCustomerMergeSchema(db).catch(() => undefined);
  // Без колонок клиентов СТО (миграция ещё не применена) запись возможна, но
  // без отметки СТО и без напоминания об обкатке — об этом говорится в ответе.
  const workshopSchema = await workshopClientsSchemaReady(db, 4_000);
  try {
    const result = await db.transaction(async (tx) => {
      const workshop = input.workshopId && workshopSchema ? await loadActiveWorkshop(tx, input.workshopId) : null;
      if (workshop) assertNotWorkshopPhone(workshop, phone);

      let customer = await findLiveCustomerByPhone(tx, phone, { forUpdate: true });
      let createdCustomer = false;
      if (!customer) {
        const inserted = workshopSchema
          ? await tx.prepare("INSERT INTO customers (phone, name, workshop_id) VALUES (?, ?, ?)").run(phone, input.name, workshop?.id ?? null)
          : await tx.prepare("INSERT INTO customers (phone, name) VALUES (?, ?)").run(phone, input.name);
        customer = { id: Number(inserted.lastInsertRowid), name: input.name, phone, viaMerged: false };
        createdCustomer = true;
      } else {
        // Наш клиент съездил на СТО за мотором — нашим и остаётся: отметку и
        // имя существующей карточке не переписываем, имя — только пустое.
        await tx.prepare("UPDATE customers SET name = ? WHERE id = ? AND (name IS NULL OR trim(name) = '')").run(input.name, customer.id);
      }

      // Отметка «через какое СТО» у существующего клиента — для текста напоминания и заметки пробега.
      const knownWorkshop = !workshop && !createdCustomer && workshopSchema
        ? await tx.prepare("SELECT w.id, w.name, w.phone FROM customers c JOIN wholesale_buyers w ON w.id = c.workshop_id WHERE c.id = ?")
          .get<{ id: number; name: string; phone: string }>(customer.id)
        : undefined;
      const viaWorkshop = workshop ?? (knownWorkshop ? { id: Number(knownWorkshop.id), name: String(knownWorkshop.name), phone: String(knownWorkshop.phone ?? "") } : null);

      let vehicle = input.vehicleId
        ? await tx.prepare(`SELECT id, customer_id AS customerId, mileage_km AS mileageKm, released_at AS releasedAt
            FROM vehicles WHERE id = ? FOR UPDATE`)
          .get<{ id: number; customerId: number; mileageKm: number; releasedAt: string | null }>(input.vehicleId)
        : await tx.prepare(`SELECT id, customer_id AS customerId, mileage_km AS mileageKm, released_at AS releasedAt
            FROM vehicles WHERE identifier_key = ? FOR UPDATE`)
          .get<{ id: number; customerId: number; mileageKm: number; releasedAt: string | null }>(identifierKey);
      if (input.vehicleId && !vehicle) throw new Error("Выбранная машина не найдена — обновите карточку клиента");
      if (vehicle && Number(vehicle.customerId) !== customer.id && vehicle.releasedAt) {
        // Прежний владелец отметил машину проданной — переоформляем на приехавшего.
        await tx.prepare("UPDATE vehicles SET customer_id = ?, released_at = NULL WHERE id = ?").run(customer.id, vehicle.id);
        await tx.prepare("DELETE FROM client_account_vehicles WHERE vehicle_id = ?").run(vehicle.id);
        await tx.prepare("UPDATE service_reminders SET status = 'cancelled' WHERE vehicle_id = ? AND status IN ('scheduled','ready')").run(vehicle.id);
        await audit("manager", 1, "vehicle_reclaimed", "vehicle", vehicle.id, { fromCustomerId: Number(vehicle.customerId), toCustomerId: customer.id, via: "vehicle-register" }, tx);
        vehicle = { ...vehicle, customerId: customer.id, releasedAt: null };
      }
      if (vehicle && Number(vehicle.customerId) !== customer.id) {
        throw new VehicleOwnedElsewhereError(await describeVehicleOwner(tx, { id: Number(vehicle.id), customerId: Number(vehicle.customerId) }, workshopSchema));
      }
      if (vehicle && input.initialMileageKm < Number(vehicle.mileageKm)) {
        throw new Error(`Пробег ниже последнего сохранённого: ${Number(vehicle.mileageKm).toLocaleString("ru-KZ")} км — сверьте одометр`);
      }

      const createdVehicle = !vehicle;
      if (!vehicle) {
        if (!input.confirmNewVehicle) {
          // Опечатка в знаке VIN или тот же госномер — вторая карточка той же
          // машины; спрашиваем, как и приёмка. Хвост ключа — через length():
          // substr(…, -6) на Postgres отдаёт всю строку.
          const nearby = await tx.prepare(`SELECT id, identifier_key AS identifierKey, plate FROM vehicles
            WHERE replace(replace(upper(plate), ' ', ''), '-', '') = ?
               OR substr(identifier_key, length(identifier_key) - 5) = ?
               OR length(identifier_key) BETWEEN ? AND ?
            LIMIT 400`)
            .all<{ id: number; identifierKey: string; plate: string }>(
              input.plate.toUpperCase().replace(/[^A-Z0-9]/g, ""), identifierKey.slice(-6),
              Math.max(0, identifierKey.length - 2), identifierKey.length + 2);
          const neighbours = findVinNeighbours({ identifierKey, plate: input.plate }, nearby);
          if (neighbours.length) {
            const shown = neighbours.slice(0, 3).map((row) => `${row.plate} · ${row.vin}`).join("; ");
            throw new DuplicateVehicleError(`Похоже, эта машина уже заведена: ${shown}. Если это она — найдите её по госномеру и выберите в карточке клиента; если новая — нажмите ещё раз.`, neighbours);
          }
        }
        const inserted = await tx.prepare(`INSERT INTO vehicles
          (customer_id, vin, identifier_key, plate, make, model, year, color, engine_displacement_cc, engine_power_kw, engine_code,
           mileage_km, estimated_daily_km, mileage_estimated_at, qr_public_id, client_access_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)`)
          .run(customer.id, input.vin, identifierKey, input.plate, input.make, input.model, input.year ?? null, input.color,
            input.engineDisplacementCc, input.enginePowerKw, input.engineCode,
            input.initialMileageKm, input.estimatedDailyKm, `car_${randomUUID()}`, `client_${randomUUID()}`);
        vehicle = { id: Number(inserted.lastInsertRowid), customerId: customer.id, mileageKm: input.initialMileageKm, releasedAt: null };
      } else {
        // Мотор другой — код и объём переписываются; пустое записанное не
        // затирает: госномер, марка и модель постоянной машины уже подтверждены
        // приёмкой, а повтор по FRAME без номера не должен их стереть.
        await tx.prepare(`UPDATE vehicles SET plate = COALESCE(NULLIF(?, ''), plate), make = COALESCE(NULLIF(?, ''), make), model = COALESCE(NULLIF(?, ''), model),
            year = COALESCE(?, year), color = COALESCE(NULLIF(?, ''), color),
            engine_displacement_cc = COALESCE(?, engine_displacement_cc), engine_power_kw = COALESCE(?, engine_power_kw),
            engine_code = COALESCE(NULLIF(?, ''), engine_code),
            mileage_km = ?, estimated_daily_km = ?, mileage_estimated_at = CURRENT_TIMESTAMP WHERE id = ?`)
          .run(input.plate, input.make, input.model, input.year ?? null, input.color, input.engineDisplacementCc, input.enginePowerKw,
            input.engineCode, input.initialMileageKm, input.estimatedDailyKm, vehicle.id);
      }

      const via = viaWorkshop ? `на СТО «${viaWorkshop.name}»` : "на стороннем сервисе";
      await tx.prepare(`INSERT INTO mileage_readings
        (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
        VALUES (?, ?, 'customer_reported', 'unverified', 'employee', 1, ?)`)
        .run(vehicle.id, input.initialMileageKm, input.breakIn ? `Пробег при заливке обкаточного масла ${via}` : `Пробег при заведении клиента ${via}`);

      let documentMode: "file" | "manual" | "none" = "none";
      if (input.documentSha256) {
        const duplicate = await tx.prepare("SELECT vehicle_id AS vehicleId FROM vehicle_document_checks WHERE file_sha256 = ?")
          .get<{ vehicleId: number }>(input.documentSha256);
        if (duplicate && Number(duplicate.vehicleId) !== vehicle.id) throw new Error("Этот техпаспорт уже использован для другого автомобиля");
        if (!duplicate) {
          await tx.prepare(`INSERT INTO vehicle_document_checks
            (customer_id, vehicle_id, file_sha256, original_name, parse_confidence, extracted_fields, status)
            VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(customer.id, vehicle.id, input.documentSha256, input.originalName || "manager-upload", input.parseConfidence,
              JSON.stringify({ ownerName: input.name, vin: input.vin, plate: input.plate, make: input.make, model: input.model, year: input.year, color: input.color, engineDisplacementCc: input.engineDisplacementCc, enginePowerKw: input.enginePowerKw }),
              input.parseConfidence >= 55 ? "confirmed" : "manual_review");
        }
        if (workshopSchema) await setDocumentStatus(tx, vehicle.id, "file");
        documentMode = "file";
      } else if (input.manualDocument) {
        if (workshopSchema) await setDocumentStatus(tx, vehicle.id, "manual");
        documentMode = "manual";
      }

      // Обкаточное напоминание живёт без записи о работе — пока NOT NULL не
      // снят миграцией, его не поставить; клиент всё равно записывается.
      const reminder = input.breakIn && workshopSchema
        ? await createBreakInReminder(tx, {
          customerId: customer.id, vehicleId: vehicle.id, customerName: input.name, make: input.make, model: input.model, plate: input.plate,
          mileageKm: input.initialMileageKm, estimatedDailyKm: input.estimatedDailyKm, workshopName: viaWorkshop?.name ?? null,
        })
        : null;

      await audit("manager", 1, "workshop_client_registered", "vehicle", vehicle.id, {
        customerId: customer.id, createdCustomer, createdVehicle, workshopId: workshop?.id ?? null, workshopName: workshop?.name ?? null,
        documentMode, breakIn: input.breakIn, targetMileageKm: reminder?.targetMileageKm ?? null, scheduledAt: reminder?.scheduledAt ?? null,
      }, tx);

      return { customerId: customer.id, vehicleId: vehicle.id, createdCustomer, createdVehicle, documentMode, workshopName: viaWorkshop?.name ?? null, reminder, schemaPending: !workshopSchema };
    });
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof DuplicateVehicleError) {
      return Response.json({ error: error.message, similarVehicles: error.neighbours, needsConfirmation: "confirmNewVehicle" }, { status: 409 });
    }
    if (error instanceof VehicleOwnedElsewhereError) {
      return Response.json({ error: error.message, needsConfirmation: "transferVehicle", conflictVehicle: error.conflict }, { status: 409 });
    }
    return managerRouteFailure("manager/vehicle-register", request, error, "Не удалось записать клиента");
  }
}
