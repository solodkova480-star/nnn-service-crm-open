import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";
import { BREAK_IN_SERVICE_INTERVAL, estimateReminder } from "@/lib/mileage-reminders";
import { phoneSearchSuffix } from "@/lib/phone";

/**
 * Клиенты СТО-партнёров.
 *
 * Соседние СТО меняют клиентам контрактные моторы и заливают наше обкаточное
 * масло (по закупке, без маржи). Такой клиент — наш будущий клиент: через
 * тысячу километров он приедет на первую замену. Чтобы он не потерялся и не
 * задвоился, карточку заводят сразу — на телефон САМОГО клиента, с отметкой,
 * через какое СТО он пришёл, с машиной по VIN или госномеру и напоминанием об
 * обкатке. Ключи сущностей прежние: человек — телефон, машина — VIN/госномер.
 *
 * Схема: три послабления, все обратно совместимы —
 * customers.workshop_id (NULL — наш клиент), vehicles.document_status
 * ('none' | 'manual' | 'file'), service_reminders.service_record_id без NOT
 * NULL (обкаточное напоминание живёт без записи о работе). Миграция —
 * supabase/migrations/202609180001_workshop_clients.sql; здесь она повторена
 * на случай, когда код доехал раньше миграции. Локальная SQLite всё делает в
 * db.ts.
 */
const globalForWorkshopClients = globalThis as unknown as { workshopClientsReady?: Promise<void>; workshopClientsConfirmed?: boolean };

/**
 * Готова ли схема клиентов СТО — быстро и без ожидания DDL. Приёмка не должна
 * висеть на ALTER TABLE напоминаний (он ждёт блокировку, пока планировщик
 * держит строки): если схема ещё не подтверждена за отведённое время, приёмка
 * идёт старым путём — без отметки СТО и статуса техпаспорта, но заказ создаётся.
 */
export async function workshopClientsSchemaReady(db: CrmDatabase, waitMs = 2_500): Promise<boolean> {
  if (db.dialect !== "postgres") return true;
  if (globalForWorkshopClients.workshopClientsConfirmed) return true;
  const pending = ensureWorkshopClientsSchema(db).then(() => Boolean(globalForWorkshopClients.workshopClientsConfirmed), () => false);
  const timer = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), waitMs));
  return Promise.race([pending, timer]);
}

export async function ensureWorkshopClientsSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect !== "postgres") return;
  if (globalForWorkshopClients.workshopClientsReady) return globalForWorkshopClients.workshopClientsReady;

  // Никакого DDL на лету: ALTER TABLE на горячих таблицах (customers, vehicles,
  // service_reminders) на бою вставал в очередь за блокировками и тормозил всю
  // базу — приёмка, склад и каталог отвечали «база не ответила вовремя».
  // Здесь только проверка, есть ли колонки; добавляет их миграция
  // миграции из supabase/migrations, которую запускают руками.
  const run = async (): Promise<boolean> => {
    const columns = await db.prepare(`SELECT table_name AS tableName, column_name AS columnName, is_nullable AS nullable FROM ${PG_COLUMNS}
      WHERE table_schema = 'public' AND (
        (table_name = 'customers' AND column_name = 'workshop_id')
        OR (table_name = 'vehicles' AND column_name = 'document_status')
        OR (table_name = 'service_reminders' AND column_name = 'service_record_id'))`)
      .all<{ tableName: string; columnName: string; nullable: string }>();
    const has = (table: string, column: string) => columns.find((row) => row.tableName === table && row.columnName === column);
    const reminderColumn = has("service_reminders", "service_record_id");
    return Boolean(has("customers", "workshop_id") && has("vehicles", "document_status")
      && reminderColumn && String(reminderColumn.nullable).toUpperCase() === "YES");
  };

  const pending: Promise<void> = run().then((confirmed) => {
    if (confirmed) { globalForWorkshopClients.workshopClientsConfirmed = true; return; }
    if (globalForWorkshopClients.workshopClientsReady === pending) globalForWorkshopClients.workshopClientsReady = undefined;
    console.warn("[schema] workshop-clients: колонок ещё нет — примените миграции из supabase/migrations; приёмка работает без них");
  }).catch((error) => {
    if (globalForWorkshopClients.workshopClientsReady === pending) globalForWorkshopClients.workshopClientsReady = undefined;
    throw error;
  });
  globalForWorkshopClients.workshopClientsReady = pending;
  return pending;
}

export type Workshop = { id: number; name: string; phone: string };

/** СТО-партнёр по id — только действующий. */
export async function loadActiveWorkshop(db: CrmDatabase, workshopId: number): Promise<Workshop> {
  const row = await db.prepare("SELECT id, name, phone, active FROM wholesale_buyers WHERE id = ?")
    .get<{ id: number; name: string; phone: string; active: number }>(workshopId);
  if (!row || !Number(row.active)) throw new Error("СТО не найдено или отключено — проверьте список оптовиков на складе");
  return { id: Number(row.id), name: String(row.name ?? ""), phone: String(row.phone ?? "") };
}

/**
 * Карточка клиента СТО заводится только на телефон владельца машины. Одна
 * карточка «на СТО» на десятки машин ломает всё: напоминание уходит одно на
 * всех (доставка шлёт клиенту одно сообщение за прогон), приглашение в
 * кабинет достаётся мастеру, детектор дублей слепнет.
 */
export function assertNotWorkshopPhone(workshop: Workshop, phone: string): void {
  const workshopSuffix = phoneSearchSuffix(workshop.phone);
  const clientSuffix = phoneSearchSuffix(phone);
  if (workshopSuffix && clientSuffix && workshopSuffix === clientSuffix) {
    throw new Error(`Это телефон СТО «${workshop.name}» — укажите телефон владельца машины, на него уйдёт напоминание об обкатке`);
  }
}

export type VehicleOwnerConflict = {
  vehicleId: number;
  plate: string;
  vin: string;
  ownerCustomerId: number;
  ownerName: string;
  /** «+7 *** *** 12 34» — чужой номер целиком менеджеру не показывается. */
  ownerPhoneMasked: string;
  ownerWorkshopName: string | null;
};

/**
 * VIN уже за другой карточкой. Раньше это был тупиковый отказ «нужна проверка
 * владельца»; теперь стойка получает, чья это машина, и выбирает: тот же
 * человек с новым номером — обновить телефон, машина сменила владельца —
 * переоформить. Текст ошибки прежний, чтобы старый экран показал его как есть.
 */
export class VehicleOwnedElsewhereError extends Error {
  readonly conflict: VehicleOwnerConflict;
  constructor(conflict: VehicleOwnerConflict) {
    super("VIN/FRAME уже привязан к другому клиенту — нужна проверка владельца");
    this.name = "VehicleOwnedElsewhereError";
    this.conflict = conflict;
  }
}

/** Только хвост номера — код страны без справочника не отделить, а сверить менеджеру нужно последние цифры. */
export function maskPhone(phone: string): string {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length < 7) return "";
  return `··· ${digits.slice(-4, -2)} ${digits.slice(-2)}`;
}

export async function describeVehicleOwner(db: CrmDatabase, vehicle: { id: number; customerId: number }, schemaReady = true): Promise<VehicleOwnerConflict> {
  // Внутри транзакции Postgres упавший запрос ломает всю транзакцию — запасной
  // запрос выбирается заранее, по готовности схемы, а не через catch.
  const owner = schemaReady
    ? await db.prepare(`SELECT c.id, c.name, c.phone, w.name AS workshopName
        FROM customers c LEFT JOIN wholesale_buyers w ON w.id = c.workshop_id WHERE c.id = ?`)
      .get<{ id: number; name: string; phone: string; workshopName: string | null }>(vehicle.customerId)
    : await db.prepare("SELECT id, name, phone, NULL AS workshopName FROM customers WHERE id = ?")
      .get<{ id: number; name: string; phone: string; workshopName: string | null }>(vehicle.customerId);
  const car = await db.prepare("SELECT plate, vin FROM vehicles WHERE id = ?").get<{ plate: string; vin: string }>(vehicle.id);
  return {
    vehicleId: vehicle.id,
    plate: String(car?.plate ?? ""),
    vin: String(car?.vin ?? ""),
    ownerCustomerId: vehicle.customerId,
    ownerName: String(owner?.name ?? ""),
    ownerPhoneMasked: maskPhone(String(owner?.phone ?? "")),
    ownerWorkshopName: owner?.workshopName ? String(owner.workshopName) : null,
  };
}

/**
 * Напоминание об обкатке: строка service_reminders без записи о работе.
 * Прежние напоминания по двигателю этой машины гасятся — мотор другой.
 * Срок — не раньше чем через сутки: планировщик чистит «застоявшиеся» строки
 * старше 45 дней от scheduled_at, и напоминание с датой в прошлом пропало бы.
 */
export async function createBreakInReminder(db: CrmDatabase, input: {
  customerId: number;
  vehicleId: number;
  customerName: string;
  make: string;
  model: string;
  plate: string;
  mileageKm: number;
  estimatedDailyKm: number;
  workshopName: string | null;
  from?: Date;
}): Promise<{ scheduledAt: string; targetMileageKm: number }> {
  await db.prepare("UPDATE service_reminders SET status = 'cancelled' WHERE vehicle_id = ? AND system = 'engine' AND status IN ('scheduled','ready')").run(input.vehicleId);
  const dailyKm = Math.max(1, Math.round(input.estimatedDailyKm || 0));
  const from = input.from ?? new Date();
  const estimate = estimateReminder({ system: "engine", mileageKm: input.mileageKm, estimatedDailyKm: dailyKm, serviceInterval: BREAK_IN_SERVICE_INTERVAL, from });
  const earliest = new Date(from.getTime() + 24 * 3_600_000);
  const scheduledAt = (estimate.scheduledAt.getTime() < earliest.getTime() ? earliest : estimate.scheduledAt).toISOString();
  const message = buildBreakInMessage({ customerName: input.customerName, make: input.make, model: input.model, plate: input.plate, targetMileageKm: estimate.targetMileageKm, workshopName: input.workshopName });
  await db.prepare(`INSERT INTO service_reminders
      (service_record_id, customer_id, vehicle_id, system, channel, target_mileage_km, estimated_daily_km, scheduled_at, status, message)
    VALUES (NULL, ?, ?, 'engine', 'whatsapp', ?, ?, ?, 'scheduled', ?)`)
    .run(input.customerId, input.vehicleId, estimate.targetMileageKm, dailyKm, scheduledAt, message);
  return { scheduledAt, targetMileageKm: estimate.targetMileageKm };
}

/** Текст напоминания об обкатке — один и при создании, и при переезде к новому владельцу машины. */
export function buildBreakInMessage(input: { customerName: string; make: string; model: string; plate: string; targetMileageKm: number; workshopName: string | null }): string {
  const name = input.customerName.trim().split(/\s+/)[0] || "";
  const car = [input.make, input.model].filter(Boolean).join(" ") + (input.plate ? ` (${input.plate})` : "");
  const via = input.workshopName ? ` после замены мотора на СТО «${input.workshopName}»` : " после замены мотора";
  return `Здравствуйте${name ? `, ${name}` : ""}! Обкатка${via} на ${car} подходит к концу (~${input.targetMileageKm.toLocaleString("ru-KZ")} км). Пора на первую замену масла — ждём вас в NNN Service.`;
}

/**
 * Клиент от СТО-партнёра платит за масло по опту (закупка, 0 % по умолчанию,
 * либо договорная наценка этого СТО) — как само СТО. Правило владельца
 * 18.09.2026: «выбрали СТО — цена закупочная со всеми скидками, без маржи».
 * Клиент — по карточке (workshop_id) или по СТО, выбранному на приёмке для
 * новой карточки. Работы и фильтры — по обычному прайсу. Партнёр отключён
 * владельцем — его клиенты снова платят как наши.
 */
export type WorkshopPricing = { workshopId: number; workshopName: string; markupPercent: number | null };

export async function workshopPricingFor(db: CrmDatabase, input: { customerId?: number | null; workshopId?: number | null; schemaReady: boolean }): Promise<WorkshopPricing | null> {
  if (input.customerId && input.schemaReady) {
    const row = await db.prepare(`SELECT w.id, w.name, w.markup_percent AS markupPercent FROM customers c
        JOIN wholesale_buyers w ON w.id = c.workshop_id WHERE c.id = ? AND w.active = 1`)
      .get<{ id: number; name: string; markupPercent: number | null }>(input.customerId);
    if (row) return { workshopId: Number(row.id), workshopName: String(row.name), markupPercent: row.markupPercent === null ? null : Number(row.markupPercent) };
  }
  if (input.workshopId) {
    const row = await db.prepare("SELECT id, name, markup_percent AS markupPercent FROM wholesale_buyers WHERE id = ? AND active = 1")
      .get<{ id: number; name: string; markupPercent: number | null }>(input.workshopId);
    if (row) return { workshopId: Number(row.id), workshopName: String(row.name), markupPercent: row.markupPercent === null ? null : Number(row.markupPercent) };
  }
  return null;
}

export type DocumentStatus = "none" | "manual" | "file";

/** Отметка «откуда данные машины». Загруженный файл не понижается до «вручную». */
export async function setDocumentStatus(db: CrmDatabase, vehicleId: number, status: Exclude<DocumentStatus, "none">): Promise<void> {
  if (status === "file") {
    await db.prepare("UPDATE vehicles SET document_status = 'file' WHERE id = ?").run(vehicleId).catch(() => undefined);
  } else {
    await db.prepare("UPDATE vehicles SET document_status = 'manual' WHERE id = ? AND document_status <> 'file'").run(vehicleId).catch(() => undefined);
  }
}
