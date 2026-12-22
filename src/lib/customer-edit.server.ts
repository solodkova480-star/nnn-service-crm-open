import "server-only";

import { z } from "zod";

import {
  VEHICLE_LIMITS, vinFormatWarnings,
  type CustomerEditCard, type CustomerEditInput, type EditConflict, type EditedCustomer, type EditedVehicle,
  type EditResult, type EditWorkshopOption, type VehicleEditInput,
} from "@/lib/customer-edit";
import { phoneTakenByAnotherCustomer } from "@/lib/customer-lookup.server";
import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";
import { audit } from "@/lib/db";
import { estimatedMileage } from "@/lib/mileage-reminders";
import { ensureMobileSchema } from "@/lib/mobile-auth.server";
import { parseDbDate } from "@/lib/mobile-dates";
import { normalizePhone } from "@/lib/phone";
import { cyrillicPlate, latinizeDoubles, latinizePlate, normalizePlate } from "@/lib/plate";
import { normalizeVehicleIdentifier } from "@/lib/vehicle-identifier";
import { ARCHIVE_PHONE } from "@/lib/vehicle-release.server";
import { findVinNeighbours } from "@/lib/vin-similarity";
import { ensureWhatsappOutboxSchema } from "@/lib/whatsapp-outbox.server";
import { assertNotWorkshopPhone, maskPhone } from "@/lib/workshop-clients.server";

/**
 * Правка карточки клиента и его машин из раздела «Клиенты».
 *
 * До этого исправить можно было только телефон с именем (customer-contact,
 * им пользуется приёмка — его контракт не трогаем), перенос машины и пробег.
 * Опечатка в госномере, VIN, марке или объёме мотора жила в карточке вечно:
 * подбор масла и фильтров шёл по неверному мотору, а приёмка не узнавала
 * машину по настоящему номеру и заводила вторую карточку.
 *
 * Правила те же, что у приёмки и записи клиента СТО:
 * - человек — это телефон: номер другого живого клиента не занимаем, а
 *   предлагаем объединить карточки;
 * - машина — это ключ identifier_key: VIN/FRAME, а без техпаспорта —
 *   госномер. Сменили VIN или (у машины без VIN) госномер — ключ пересчитан
 *   так же, как при регистрации. VIN другой машины — отказ со ссылкой на
 *   «Передать машину», а не вторая карточка той же машины. Госномер — не
 *   ключ, если у обеих машин есть VIN: именной номер переставляют на новую
 *   машину, и такая правка сохраняется с предупреждением, как и в приёмке;
 * - служебная карточка «Бывшие владельцы» и объединённые дубли не правятся;
 * - всё пишется в журнал «было → стало» — видно в «Дне по операциям».
 *
 * DDL здесь нет: customers и vehicles на бою горячие, ALTER на них вставал в
 * очередь за блокировками. Колонки проверяются чтением каталога, а если
 * колонки СТО ещё нет — поле СТО просто не правится.
 */

export type EditActor = { actorType: string; actorId: string | number };
export type EditOutcome<T = EditResult> = { status: number; body: T };

type FieldChange = { field: string; label: string; from: string | number | null; to: string | number | null };

/** Осмысленный отказ: текст для человека, код ответа и, если есть, с кем конфликт. */
class EditRefusal extends Error {
  readonly status: number;
  readonly conflict?: EditConflict;
  constructor(message: string, status = 409, conflict?: EditConflict) {
    super(message);
    this.name = "EditRefusal";
    this.status = status;
    this.conflict = conflict;
  }
}

function refused(status: number, error: string, conflict?: EditConflict): EditOutcome {
  return { status, body: conflict ? { ok: false, error, conflict } : { ok: false, error } };
}

/**
 * Уникальный индекс не пустил запись: номер или VIN заняли между нашей
 * проверкой и UPDATE (второй менеджер, приёмка новой машины). Проверка чужую
 * строку не блокирует — её ещё нет, — поэтому гонку ловит только индекс, и
 * без этого разбора менеджер видел аварию 500, а владельцу шёл отчёт об ошибке.
 */
export function isUniqueViolation(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  return code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE";
}

/**
 * Окно проверяет `ok`, а общие ответы (401, 503 «база не ответила», 500) его
 * не несут. Дописываем, сохраняя код и заголовки (Retry-After у 503).
 */
export async function withOkFalse(response: Response): Promise<Response> {
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  const retryAfter = response.headers.get("Retry-After");
  return Response.json({ ...body, ok: false, error: String(body.error ?? "Не удалось сохранить") }, {
    status: response.status,
    headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
  });
}

// ─── Схема без DDL ───────────────────────────────────────────────────────────

export type CustomerEditSchema = { merged: boolean; workshop: boolean; documentStatus: boolean };
const globalForEdit = globalThis as unknown as { customerEditSchema?: CustomerEditSchema };

/**
 * Есть ли на бою колонки объединения, СТО и отметки техпаспорта. Локальная
 * SQLite заводит все в db.ts. На Postgres — только чтение каталога; «всё
 * есть» кэшируем на инстанс, неполную схему перепроверяем: миграцию
 * применяют руками, без перезапуска.
 */
export async function customerEditSchema(db: CrmDatabase): Promise<CustomerEditSchema> {
  if (db.dialect !== "postgres") return { merged: true, workshop: true, documentStatus: true };
  if (globalForEdit.customerEditSchema) return globalForEdit.customerEditSchema;
  const rows = await db.prepare(`SELECT table_name AS tableName, column_name AS columnName FROM ${PG_COLUMNS}
    WHERE table_schema = 'public' AND (
      (table_name = 'customers' AND column_name IN ('merged_into_id', 'workshop_id'))
      OR (table_name = 'vehicles' AND column_name = 'document_status'))`)
    .all<{ tableName: string; columnName: string }>();
  const names = new Set(rows.map((row) => `${String(row.tableName)}.${String(row.columnName)}`));
  const schema = {
    merged: names.has("customers.merged_into_id"),
    workshop: names.has("customers.workshop_id"),
    documentStatus: names.has("vehicles.document_status"),
  };
  if (schema.merged && schema.workshop && schema.documentStatus) globalForEdit.customerEditSchema = schema;
  return schema;
}

// ─── Чтение ──────────────────────────────────────────────────────────────────

type CustomerRow = { id: number; name: string; phone: string; mergedIntoId: number | null; workshopId: number | null };

async function selectCustomer(db: CrmDatabase, customerId: number, schema: CustomerEditSchema, lock: boolean): Promise<CustomerRow | null> {
  // Запрос выбирается заранее по схеме, а не через catch: на Postgres упавший
  // запрос внутри транзакции отменил бы её целиком.
  const merged = schema.merged ? "merged_into_id" : "NULL";
  const workshop = schema.workshop ? "workshop_id" : "NULL";
  const row = await db.prepare(`SELECT id, name, phone, ${merged} AS mergedIntoId, ${workshop} AS workshopId
    FROM customers WHERE id = ?${lock ? " FOR UPDATE" : ""}`)
    .get<CustomerRow>(customerId);
  if (!row) return null;
  return {
    id: Number(row.id),
    name: String(row.name ?? ""),
    phone: String(row.phone ?? ""),
    mergedIntoId: row.mergedIntoId === null || row.mergedIntoId === undefined ? null : Number(row.mergedIntoId),
    workshopId: row.workshopId === null || row.workshopId === undefined ? null : Number(row.workshopId),
  };
}

/** Почему карточку править нельзя; null — можно. */
async function customerBlockReason(db: CrmDatabase, customer: CustomerRow, subject: "customer" | "vehicle"): Promise<string | null> {
  if (customer.phone === ARCHIVE_PHONE) {
    return subject === "customer"
      ? "Это служебная карточка «Бывшие владельцы» — её не правят. Машину с неё оформляют на нового владельца приёмкой или «Передать машину»"
      : "Машина числится за служебной карточкой «Бывшие владельцы» — сначала оформите её на нового владельца (приёмка или «Передать машину»)";
  }
  if (customer.mergedIntoId) {
    const survivor = await db.prepare("SELECT name FROM customers WHERE id = ?").get<{ name: string }>(customer.mergedIntoId);
    const target = survivor ? `«${String(survivor.name)}» (#${customer.mergedIntoId})` : `#${customer.mergedIntoId}`;
    return `Карточка объединена с клиентом ${target} — правьте выжившую карточку. Если объединили не тех, владелец может отменить объединение`;
  }
  return null;
}

type Workshop = { id: number; name: string; phone: string; active: boolean };

async function loadWorkshop(db: CrmDatabase, workshopId: number): Promise<Workshop | null> {
  const row = await db.prepare("SELECT id, name, phone, active FROM wholesale_buyers WHERE id = ?")
    .get<{ id: number; name: string; phone: string; active: number }>(workshopId);
  return row ? { id: Number(row.id), name: String(row.name ?? ""), phone: String(row.phone ?? ""), active: Boolean(Number(row.active)) } : null;
}

type VehicleRow = {
  id: number; customerId: number; vin: string; identifierKey: string; plate: string; make: string; model: string;
  year: number | null; color: string; engineDisplacementCc: number | null; enginePowerKw: number | null; engineCode: string;
  /** 0 — не знаем, сколько ездит (так машину заводят без приёмки). */
  estimatedDailyKm: number; mileageKm: number; mileageEstimatedAt: unknown;
};

const VEHICLE_COLUMNS = `id, customer_id AS customerId, vin, identifier_key AS identifierKey, plate, make, model, year, color,
  engine_displacement_cc AS engineDisplacementCc, engine_power_kw AS enginePowerKw, engine_code AS engineCode,
  estimated_daily_km AS estimatedDailyKm, mileage_km AS mileageKm, mileage_estimated_at AS mileageEstimatedAt`;

const nullableNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

function vehicleFromRow(row: VehicleRow): VehicleRow {
  return {
    id: Number(row.id),
    customerId: Number(row.customerId),
    vin: String(row.vin ?? ""),
    identifierKey: String(row.identifierKey ?? ""),
    plate: String(row.plate ?? ""),
    make: String(row.make ?? ""),
    model: String(row.model ?? ""),
    year: nullableNumber(row.year),
    color: String(row.color ?? ""),
    engineDisplacementCc: nullableNumber(row.engineDisplacementCc),
    enginePowerKw: nullableNumber(row.enginePowerKw),
    engineCode: String(row.engineCode ?? ""),
    estimatedDailyKm: Number(row.estimatedDailyKm) || 0,
    mileageKm: Number(row.mileageKm) || 0,
    mileageEstimatedAt: row.mileageEstimatedAt,
  };
}

/**
 * Машина заведена без техпаспорта: её «VIN» — это госномер (так пишут
 * приёмка и запись клиента СТО), и ключ идёт за номером. Сравнение — как у
 * приёмки, которая дописывает настоящий VIN в такую карточку.
 */
function keyedByPlate(row: { vin: string; identifierKey: string; plate: string }): boolean {
  const plateKey = normalizePlate(row.plate);
  if (!plateKey) return false;
  return normalizeVehicleIdentifier(latinizePlate(row.vin)) === plateKey || row.identifierKey.toUpperCase() === plateKey;
}

function editedVehicle(row: VehicleRow): EditedVehicle {
  return {
    id: row.id,
    customerId: row.customerId,
    plate: row.plate,
    vin: keyedByPlate(row) ? "" : row.vin,
    make: row.make,
    model: row.model,
    year: row.year,
    color: row.color,
    engineDisplacementCc: row.engineDisplacementCc,
    enginePowerKw: row.enginePowerKw,
    engineCode: row.engineCode,
    estimatedDailyKm: row.estimatedDailyKm > 0 ? row.estimatedDailyKm : null,
    mileageKm: row.mileageKm,
  };
}

function editedCustomer(row: CustomerRow, workshopName: string | null): EditedCustomer {
  return { id: row.id, name: row.name, phone: row.phone, workshopId: row.workshopId, workshopName };
}

/** Всё для открытия окна: карточка, её машины и список СТО. */
export async function loadCustomerEditCard(db: CrmDatabase, customerId: number): Promise<EditOutcome<CustomerEditCard>> {
  const schema = await customerEditSchema(db);
  const customer = await selectCustomer(db, customerId, schema, false);
  if (!customer) return { status: 404, body: { ok: false, error: "Клиент не найден" } };
  const blocked = await customerBlockReason(db, customer, "customer");
  if (blocked) return { status: 409, body: { ok: false, error: blocked } };
  const vehicles = await db.prepare(`SELECT ${VEHICLE_COLUMNS} FROM vehicles WHERE customer_id = ? ORDER BY id`).all<VehicleRow>(customerId);
  // Отключённое СТО показываем, только если клиент уже к нему привязан —
  // иначе окно молча сбросило бы отметку при сохранении.
  const workshops = schema.workshop
    ? (await db.prepare("SELECT id, name, active FROM wholesale_buyers WHERE active = 1 OR id = ? ORDER BY name, id")
      .all<{ id: number; name: string; active: number }>(customer.workshopId ?? 0))
      .map((row): EditWorkshopOption => ({ id: Number(row.id), name: String(row.name ?? ""), active: Boolean(Number(row.active)) }))
    : [];
  const workshopName = customer.workshopId ? workshops.find((row) => row.id === customer.workshopId)?.name ?? null : null;
  return {
    status: 200,
    body: {
      ok: true,
      customer: editedCustomer(customer, workshopName),
      vehicles: vehicles.map((row) => editedVehicle(vehicleFromRow(row))),
      workshops,
      workshopEditable: schema.workshop,
    },
  };
}

// ─── Разбор входа ────────────────────────────────────────────────────────────

const RUSSIAN = /[А-Яа-яЁё]/;

function issueMessage(error: z.ZodError, labels: Record<string, string>, fallback: string): string {
  const issue = error.issues[0];
  if (!issue) return fallback;
  const label = labels[String(issue.path[0] ?? "")];
  if (!label) return fallback;
  let text = "неверное значение";
  if (RUSSIAN.test(issue.message)) text = issue.message;
  else if (issue.code === "too_small") text = `не меньше ${String(issue.minimum)}`;
  else if (issue.code === "too_big") text = `не больше ${String(issue.maximum)}`;
  return `Поле «${label}»: ${text}`;
}

const customerSchema = z.object({
  customerId: z.number().int().positive(),
  name: z.string().trim().min(2, "не короче 2 букв").max(120, "не длиннее 120 знаков").optional(),
  phone: z.string().trim().min(10, "введите полный номер").max(24, "слишком длинный номер").optional(),
  workshopId: z.number().int().positive().nullable().optional(),
});

const CUSTOMER_LABELS: Record<string, string> = { customerId: "клиент", name: "ФИО", phone: "телефон", workshopId: "клиент от СТО" };

export function parseCustomerEdit(raw: unknown): { ok: true; input: CustomerEditInput } | { ok: false; error: string } {
  const parsed = customerSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: issueMessage(parsed.error, CUSTOMER_LABELS, "Проверьте данные клиента") };
  const input = parsed.data;
  if (input.name === undefined && input.phone === undefined && input.workshopId === undefined) {
    return { ok: false, error: "Нечего сохранять — измените ФИО, телефон или отметку СТО" };
  }
  return { ok: true, input };
}

const maxYear = new Date().getFullYear() + 1;
const L = VEHICLE_LIMITS;
// Пределы — как у приёмки (VEHICLE_LIMITS): она подставляет эти поля из
// карточки в форму и отказала бы при следующем заказе на эту машину.
const vehicleSchema = z.object({
  vehicleId: z.number().int().positive(),
  plate: z.string().trim().max(L.plateMax, `не длиннее ${L.plateMax} знаков`).optional(),
  vin: z.string().trim().max(L.vinInputMax, `не длиннее ${L.vinMax} знаков`).optional(),
  make: z.string().trim().min(L.makeMin, `не короче ${L.makeMin} букв`).max(L.makeMax, `не длиннее ${L.makeMax} знаков`).optional(),
  model: z.string().trim().min(1, "заполните").max(L.modelMax, `не длиннее ${L.modelMax} знаков`).optional(),
  year: z.number().int("целый год").min(1950, "не раньше 1950").max(maxYear, `не позже ${maxYear}`).nullable().optional(),
  color: z.string().trim().max(L.colorMax, `не длиннее ${L.colorMax} знаков`).optional(),
  // На бою CHECK 1..30000 см³: «1.6» — это литры, а не 2 см³.
  engineDisplacementCc: z.number().int("в см³ целым числом — 1600, а не 1.6").min(1, "в см³ — 1600, а не 1.6").max(30_000, "не больше 30 000 см³").nullable().optional(),
  enginePowerKw: z.number().positive("больше нуля").max(2_000, "не больше 2 000 кВт").nullable().optional(),
  engineCode: z.string().trim().max(L.engineCodeMax, `не длиннее ${L.engineCodeMax} знаков`).optional(),
  // На бою CHECK 0..5000; больше 2 000 км в день — опечатка.
  estimatedDailyKm: z.number().int("целым числом").min(1, "не меньше 1").max(2_000, "не больше 2 000").nullable().optional(),
});

const VEHICLE_LABELS: Record<string, string> = {
  vehicleId: "машина", plate: "госномер", vin: "VIN", make: "марка", model: "модель", year: "год", color: "цвет",
  engineDisplacementCc: "объём, см³", enginePowerKw: "мощность, кВт", engineCode: "код мотора", estimatedDailyKm: "км в день",
};

export function parseVehicleEdit(raw: unknown): { ok: true; input: VehicleEditInput } | { ok: false; error: string } {
  const parsed = vehicleSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: issueMessage(parsed.error, VEHICLE_LABELS, "Проверьте данные машины") };
  const fields = Object.entries(parsed.data).filter(([key]) => key !== "vehicleId");
  if (fields.every(([, value]) => value === undefined)) return { ok: false, error: "Нечего сохранять — измените хотя бы одно поле машины" };
  return { ok: true, input: parsed.data };
}

// ─── Клиент ──────────────────────────────────────────────────────────────────

const PHONE_DIGITS_SQL = "replace(replace(replace(replace(replace(phone, '+', ''), ' ', ''), '-', ''), '(', ''), ')', '')";

/** Имя в приветствии напоминания: полное (после замены) или первое слово (обкатка). */
const firstWord = (name: string) => name.trim().split(/\s+/)[0] ?? "";

/**
 * Приветствие в ещё не ушедших напоминаниях: текст собирается при замене, и
 * исправленная опечатка в имени иначе ушла бы клиенту в WhatsApp.
 */
async function renameInPendingReminders(db: CrmDatabase, customerId: number, from: string, to: string): Promise<void> {
  const pairs: Array<[string, string]> = [[from.trim(), to.trim()]];
  if (firstWord(from) !== firstWord(to)) pairs.push([firstWord(from), firstWord(to)]);
  for (const [oldName, newName] of pairs) {
    if (!oldName || !newName || oldName === newName) continue;
    await db.prepare(`UPDATE service_reminders SET message = replace(message, ?, ?)
      WHERE customer_id = ? AND status IN ('scheduled', 'ready')`)
      .run(`Здравствуйте, ${oldName}!`, `Здравствуйте, ${newName}!`, customerId);
  }
}

export async function editCustomer(db: CrmDatabase, input: CustomerEditInput, actor: EditActor): Promise<EditOutcome> {
  let phone: string | undefined;
  if (input.phone !== undefined) {
    const normalized = normalizePhone(input.phone);
    if (!normalized) return refused(400, "Введите полный номер телефона");
    // На этом номере живёт служебная карточка «Бывшие владельцы».
    if (normalized === ARCHIVE_PHONE) return refused(409, "Этот номер занят служебной записью сервиса «Бывшие владельцы»");
    phone = normalized;
  }
  const schema = await customerEditSchema(db);
  if (input.workshopId && !schema.workshop) {
    return refused(409, "Отметку «клиент от СТО» можно будет ставить после обновления базы — остальное сохраните без неё");
  }
  // Имя и телефон правят и аккаунт приложения, а client_accounts базовая
  // схема не создаёт; телефон — ещё и очередь WhatsApp. Поднимаем обе до
  // транзакции: на Postgres ошибка внутри транзакции отменила бы и саму правку.
  if (phone || input.name !== undefined) await ensureMobileSchema(db);
  if (phone) await ensureWhatsappOutboxSchema(db);

  try {
    return await db.transaction(async (tx): Promise<EditOutcome> => {
      const customer = await selectCustomer(tx, input.customerId, schema, true);
      if (!customer) throw new EditRefusal("Клиент не найден", 404);
      const blocked = await customerBlockReason(tx, customer, "customer");
      if (blocked) throw new EditRefusal(blocked);

      const nextName = input.name ?? customer.name;
      const nextPhone = phone ?? customer.phone;
      const nextWorkshopId = input.workshopId === undefined || !schema.workshop ? customer.workshopId : input.workshopId;
      const nameChanged = nextName !== customer.name;
      const phoneChanged = nextPhone !== customer.phone;
      const workshopChanged = nextWorkshopId !== customer.workshopId;

      if (phoneChanged) {
        // Второй живой клиент с тем же номером — это будущие дубли и чужие
        // машины в одном аккаунте приложения. Один человек с двумя карточками
        // сводится объединением, а не сменой телефона.
        const taken = await phoneTakenByAnotherCustomer(tx, nextPhone, customer.id);
        if (taken) {
          // Слияние («Дубли») не переносит номер влитой карточки на выжившую —
          // поэтому оставлять надо ту карточку, где этот номер уже записан.
          const label = `Этот номер уже у клиента «${taken.name}» (#${taken.id}). Если это один человек — объедините карточки у владельца («Дубли»), оставив ту, где уже этот номер: номер влитой карточки не переходит. Если номер перешёл к другому человеку — сначала смените номер той карточке`;
          throw new EditRefusal(label, 409, { kind: "phone", otherCustomerId: taken.id, label });
        }
        // Объединённый дубль живым не считается, но номер за ним остаётся: на
        // бою телефон уникален по цифрам (phone_key) во всей таблице, и UPDATE
        // упал бы непонятной ошибкой базы. Говорим об этом по-человечески.
        const twin = await tx.prepare(db.dialect === "postgres"
          ? "SELECT id, name FROM customers WHERE id <> ? AND phone_key = ? LIMIT 1"
          : `SELECT id, name FROM customers WHERE id <> ? AND ${PHONE_DIGITS_SQL} = ? LIMIT 1`)
          .get<{ id: number; name: string }>(customer.id, nextPhone.replace(/\D/g, ""));
        if (twin) {
          throw new EditRefusal(`Этот номер уже записан на карточку «${String(twin.name)}» (#${Number(twin.id)}), объединённую с другой, — два одинаковых номера база не хранит. Оставьте прежний номер или попросите владельца разобраться с дублями`);
        }
      }

      const fromWorkshop = customer.workshopId ? await loadWorkshop(tx, customer.workshopId) : null;
      const toWorkshop = nextWorkshopId === customer.workshopId ? fromWorkshop : nextWorkshopId ? await loadWorkshop(tx, nextWorkshopId) : null;
      if (workshopChanged && nextWorkshopId && (!toWorkshop || !toWorkshop.active)) {
        throw new EditRefusal("СТО не найдено или отключено — проверьте список оптовиков на складе");
      }
      if (toWorkshop && (phoneChanged || workshopChanged)) {
        // Телефон самого СТО на карточке клиента — одно напоминание на
        // десятки машин и кабинет у мастера; отказ тот же, что при записи.
        try {
          assertNotWorkshopPhone(toWorkshop, nextPhone);
        } catch (error) {
          throw new EditRefusal(error instanceof Error ? error.message : "Это телефон СТО — укажите телефон владельца машины");
        }
      }

      const changes: FieldChange[] = [];
      if (nameChanged) changes.push({ field: "name", label: "ФИО", from: customer.name, to: nextName });
      if (phoneChanged) changes.push({ field: "phone", label: "Телефон", from: customer.phone, to: nextPhone });
      const workshopChange: FieldChange | null = workshopChanged
        ? { field: "workshopId", label: "Клиент от СТО", from: fromWorkshop?.name ?? "наш клиент", to: toWorkshop?.name ?? "наш клиент" }
        : null;
      const result: CustomerRow = { ...customer, name: nextName, phone: nextPhone, workshopId: nextWorkshopId };
      if (!changes.length && !workshopChange) {
        return { status: 200, body: { ok: true, changed: false, warnings: [], customer: editedCustomer(result, toWorkshop?.name ?? null) } };
      }

      if (nameChanged || phoneChanged) {
        await tx.prepare("UPDATE customers SET name = ?, phone = ? WHERE id = ?").run(nextName, nextPhone, customer.id);
      }
      if (workshopChanged) {
        await tx.prepare("UPDATE customers SET workshop_id = ? WHERE id = ?").run(nextWorkshopId, customer.id);
      }
      let outboxRerouted = 0;
      if (phoneChanged) {
        // Телефон в аккаунте приложения свой — иначе восстановление пароля
        // ушло бы на старый номер. Только у подтверждённой связки:
        // неподтверждённый аккаунт заводили сами на номер (бывает, что
        // посторонний), карточку он не видит — получи он новый номер
        // клиента, код сброса пароля ушёл бы по нему (pickAccountForPhone
        // берёт единственную строку номера).
        await tx.prepare("UPDATE client_accounts SET phone = ? WHERE customer_id = ? AND customer_link_status = 'confirmed'")
          .run(nextPhone, customer.id);
        // Недоставленное в очереди WhatsApp отправляется на номер из своей
        // строки, а не из карточки: исправленная опечатка в номере не спасла
        // бы подтверждение приёмки с ключом приглашения в кабинет — оно ушло
        // бы постороннему, и кнопка wa.me в «Недоставленных» вела бы туда же.
        // Очередь рассылки (outreach_queue) не трогаем: она берёт телефон при отправке.
        outboxRerouted = Number((await tx.prepare(`UPDATE whatsapp_outbox SET phone = ?
          WHERE customer_id = ? AND status IN ('pending', 'failed', 'expired', 'unconfirmed')`)
          .run(nextPhone, customer.id)).changes ?? 0);
      }
      if (nameChanged) {
        await renameInPendingReminders(tx, customer.id, customer.name, nextName);
        // Имя в профиле приложения — копия карточки из приглашения, и опечатка
        // жила бы там дальше. Правим, только если оно копией и было: имя,
        // которое клиент указал сам при регистрации, не перетираем.
        await tx.prepare("UPDATE client_accounts SET name = ? WHERE customer_id = ? AND customer_link_status = 'confirmed' AND name = ?")
          .run(nextName, customer.id, customer.name);
      }

      if (changes.length) {
        await audit(actor.actorType, actor.actorId, "customer_updated", "customer", customer.id, {
          name: nextName, changes, ...(outboxRerouted ? { outboxRerouted } : {}),
        }, tx);
      }

      const warnings: string[] = [];
      if (outboxRerouted) warnings.push(`Неотправленные сообщения WhatsApp этому клиенту (${outboxRerouted}) теперь уйдут на новый номер`);
      if (workshopChange) {
        // Отметка СТО меняет цену масла (клиенту СТО — по закупке, без маржи)
        // и задним числом перекрашивает историю клиента в сводке владельца.
        // Поэтому она пишется отдельным действием с пометкой-предупреждением:
        // в «Дне по операциям» её видно среди обычных правок карточек.
        const openJob = await tx.prepare("SELECT code FROM service_jobs WHERE customer_id = ? AND status IN ('ready', 'in_progress') ORDER BY id DESC LIMIT 1")
          .get<{ code: string }>(customer.id);
        await audit(actor.actorType, actor.actorId, "customer_workshop_changed", "customer", customer.id, {
          name: nextName, changes: [workshopChange], workshopFromId: customer.workshopId, workshopToId: nextWorkshopId,
          ...(openJob ? { openJobCode: String(openJob.code) } : {}),
        }, tx);
        warnings.push(toWorkshop
          ? `Клиент отмечен как пришедший от СТО «${toWorkshop.name}» — масло ему теперь считается по цене этого СТО, а в сводке владельца вся его история числится за этим СТО`
          : "Отметка СТО снята — масло клиенту теперь по обычному прайсу");
        if (openJob) warnings.push(`У клиента открыт заказ ${String(openJob.code)} — его цена посчитана по прежней отметке и сама не пересчитается`);
      }

      return { status: 200, body: { ok: true, changed: true, warnings, customer: editedCustomer(result, toWorkshop?.name ?? null) } };
    });
  } catch (error) {
    if (error instanceof EditRefusal) return refused(error.status, error.message, error.conflict);
    if (isUniqueViolation(error)) {
      return refused(409, "Этот номер только что записали на другую карточку — закройте окно, откройте карточку заново и проверьте номер");
    }
    throw error;
  }
}

// ─── Машина ──────────────────────────────────────────────────────────────────

type OtherVehicle = {
  id: number; customerId: number; plate: string; vin: string; identifierKey: string; make: string; model: string;
  ownerName: string; ownerPhone: string;
};

const OTHER_VEHICLE_COLUMNS = `v.id, v.customer_id AS customerId, v.plate, v.vin, v.identifier_key AS identifierKey, v.make, v.model,
  c.name AS ownerName, c.phone AS ownerPhone
  FROM vehicles v JOIN customers c ON c.id = v.customer_id`;

function otherFromRow(row: OtherVehicle): OtherVehicle {
  return {
    id: Number(row.id), customerId: Number(row.customerId), plate: String(row.plate ?? ""), vin: String(row.vin ?? ""),
    identifierKey: String(row.identifierKey ?? ""), make: String(row.make ?? ""), model: String(row.model ?? ""),
    ownerName: String(row.ownerName ?? ""), ownerPhone: String(row.ownerPhone ?? ""),
  };
}

const carName = (other: OtherVehicle) => [other.make, other.model].map((part) => part.trim()).filter(Boolean).join(" ") || `машина #${other.id}`;

/** Чья та машина — для текста: «этого же клиента», «клиента «Имя» (+7 777 ***)», проданная. */
function whose(other: OtherVehicle, ownerId: number): { text: string; same: boolean; archived: boolean } {
  if (other.customerId === ownerId) return { text: " этого же клиента", same: true, archived: false };
  if (other.ownerPhone === ARCHIVE_PHONE) return { text: " — проданной, на «Бывших владельцах»", same: false, archived: true };
  const phone = maskPhone(other.ownerPhone);
  return { text: ` клиента «${other.ownerName}»${phone ? ` (${phone})` : ""}`, same: false, archived: false };
}

function conflictOf(kind: "vin" | "plate", other: OtherVehicle, ownerId: number, label: string, offerTransfer: boolean): EditRefusal {
  const owner = whose(other, ownerId);
  return new EditRefusal(label, 409, {
    kind, label,
    // Карточку «Бывших владельцев» открывать незачем: она не правится.
    ...(owner.archived ? {} : { otherCustomerId: other.customerId }),
    ...(offerTransfer && !owner.same ? { otherVehicleId: other.id } : {}),
  });
}

/**
 * VIN другой машины. Одинаковый VIN — это одна физическая машина, заведённая
 * дважды, поэтому только здесь окно предлагает перенос той записи сюда.
 */
function vinConflict(other: OtherVehicle, ownerId: number): EditRefusal {
  const car = [other.plate || "без номера", carName(other)].join(" · ");
  const owner = whose(other, ownerId);
  const label = owner.same
    ? `Этот VIN уже у другой машины этого же клиента (${car}) — одна машина заведена дважды. Оформляйте заказы на ту запись, а здесь верните прежние данные`
    : owner.archived
      ? `Этот VIN у машины ${car}, которую прежний владелец отметил проданной, — это она и есть. Оформите её на этого клиента («Передать машину» или приёмкой): история замен останется при ней`
      : `Этот VIN уже у машины ${car}${owner.text} — это одна и та же машина. Если она перешла к этому клиенту — перенесите ту запись сюда через «Передать машину»`;
  return conflictOf("vin", other, ownerId, label, true);
}

/**
 * Госномер — ключ другой машины: она записана без VIN, и приёмка по этому
 * номеру находит её. Перенос не предлагаем: номер переставляют с машины на
 * машину, и «та» запись вовсе не обязательно эта машина.
 */
function plateKeyConflict(other: OtherVehicle, ownerId: number, plate: string, thisHasVin: boolean): EditRefusal {
  const owner = whose(other, ownerId);
  const lead = `Госномер ${plate} — ключ машины ${carName(other)}${owner.text}: она записана без VIN, и приёмка по этому номеру находит её.`;
  const label = owner.archived
    ? `${lead} Если номер переставили на эту машину — впишите этой машине VIN из техпаспорта, тогда номер сохранится. Если это та же машина — оформите её приёмкой по этому номеру`
    : owner.same
      ? `${lead} Если номер переставили со старой машины — сначала впишите старой её VIN или новый номер${thisHasVin ? "" : ", а этой — VIN"}. Если это одна машина, заведённая дважды, — оформляйте заказы на ту запись`
      : `${lead} Если номер переставили с неё — сначала впишите той машине VIN или новый номер (карточка её владельца)${thisHasVin ? "" : ", а этой — VIN"}. Если это одна машина — оформляйте заказы на ту запись`;
  return conflictOf("plate", other, ownerId, label, false);
}

/**
 * Эта машина записана без VIN (узнаётся по номеру), а номер уже у машины с
 * VIN: две записи с одним номером приёмке не отличить — возможно, это одна
 * машина. Выход есть всегда: вписать этой машине VIN.
 */
function plateOnlyConflict(other: OtherVehicle, ownerId: number, plate: string): EditRefusal {
  const owner = whose(other, ownerId);
  const label = `Госномер ${plate} уже записан у машины ${carName(other)} (VIN ${other.vin})${owner.text}. Эта машина записана без VIN, и приёмка узнаёт её только по номеру — две записи с одним номером не отличить. Если номер переставили на эту машину — впишите ей VIN из техпаспорта, тогда номер сохранится. Если это та же машина — оформляйте заказы на ту запись`;
  return conflictOf("plate", other, ownerId, label, false);
}

/**
 * Номер записан и у другой машины, но у обеих свои VIN (или та продана и
 * править её нельзя) — это не конфликт ключа, а переставленный именной
 * номер. Приёмка такое сохраняет молча; мы — с подсказкой.
 */
function sharedPlateWarning(other: OtherVehicle, ownerId: number, plate: string, otherByPlate: boolean): string {
  const owner = whose(other, ownerId);
  const vin = otherByPlate ? "без VIN" : `VIN ${other.vin}`;
  if (owner.archived) {
    return `Госномер ${plate} записан и у проданной машины ${carName(other)} (${vin}) на «Бывших владельцах» — номер, видимо, переставили.${otherByPlate ? " Та записана без VIN: приёмка без VIN по этому номеру найдёт её, поэтому эту машину оформляйте по VIN." : ""}`;
  }
  return `Госномер ${plate} записан и у машины ${carName(other)} (${vin})${owner.text} — если номер переставили с неё, уберите его там (карандаш у той машины), иначе поиск по номеру покажет обе`;
}

/**
 * Дата напоминания считалась по прежнему «км в день». Ездит больше — зовём
 * раньше; ездит меньше — дату не отодвигаем: исходная могла стоять по
 * календарю (масло стареет и в гараже), а отдельно эта граница не хранится.
 * Так же поступает пересчёт по пробегу из приложения.
 */
async function pullRemindersEarlier(db: CrmDatabase, vehicle: VehicleRow, dailyKm: number): Promise<number> {
  const estimatedAt = parseDbDate(vehicle.mileageEstimatedAt) ?? new Date();
  const currentKm = estimatedMileage({ mileageKm: vehicle.mileageKm, estimatedDailyKm: dailyKm, estimatedAt });
  const active = await db.prepare(`SELECT id, target_mileage_km AS targetMileageKm, scheduled_at AS scheduledAt
    FROM service_reminders WHERE vehicle_id = ? AND status = 'scheduled'`)
    .all<{ id: number; targetMileageKm: number; scheduledAt: unknown }>(vehicle.id);
  let moved = 0;
  for (const reminder of active) {
    const remainingKm = Math.max(0, Number(reminder.targetMileageKm) - currentKm);
    // Не раньше чем через сутки: правка карточки не должна тут же отправлять
    // клиенту WhatsApp, а планировщик чистит строки с датой в прошлом.
    const dueAt = new Date(Date.now() + Math.max(1, Math.ceil(remainingKm / dailyKm)) * 86_400_000);
    const planned = parseDbDate(reminder.scheduledAt);
    if (planned && planned.getTime() <= dueAt.getTime()) continue;
    await db.prepare("UPDATE service_reminders SET scheduled_at = ?, estimated_daily_km = ? WHERE id = ? AND status = 'scheduled'")
      .run(dueAt.toISOString(), dailyKm, reminder.id);
    moved += 1;
  }
  return moved;
}

const same = (left: unknown, right: unknown) => (left ?? null) === (right ?? null);

export async function editVehicle(db: CrmDatabase, input: VehicleEditInput, actor: EditActor): Promise<EditOutcome> {
  const schema = await customerEditSchema(db);
  try {
    return await db.transaction(async (tx): Promise<EditOutcome> => {
      const row = await tx.prepare(`SELECT ${VEHICLE_COLUMNS} FROM vehicles WHERE id = ? FOR UPDATE`).get<VehicleRow>(input.vehicleId);
      if (!row) throw new EditRefusal("Машина не найдена — обновите карточку клиента", 404);
      const vehicle = vehicleFromRow(row);
      const owner = await selectCustomer(tx, vehicle.customerId, schema, false);
      if (!owner) throw new EditRefusal("Владелец машины не найден — обновите карточку клиента", 404);
      const blocked = await customerBlockReason(tx, owner, "vehicle");
      if (blocked) throw new EditRefusal(blocked);

      const warnings: string[] = [];
      const wasKeyedByPlate = keyedByPlate(vehicle);

      // Госномер: кириллические двойники — в латиницу, как у приёмки. Прочую
      // кириллицу не вырезаем молча («777 ВДЫ 02» — набрали на русской
      // раскладке), а отказываем: иначе номер тихо стал бы другим.
      let nextPlate = vehicle.plate;
      if (input.plate !== undefined) {
        const typed = latinizeDoubles(input.plate);
        if (typed !== latinizeDoubles(vehicle.plate)) {
          if (!/^[A-Z0-9 -]*$/.test(typed)) throw new EditRefusal("Госномер: только латинские буквы и цифры — проверьте раскладку", 400);
          nextPlate = latinizePlate(typed);
          if (nextPlate.length > 0 && nextPlate.length < 4) throw new EditRefusal("Госномер — не короче 4 знаков, либо пусто (машина без номера)", 400);
        }
      }
      const plateChanged = nextPlate !== vehicle.plate;

      // VIN. Окно показывает пустое поле у машины без VIN (её «VIN» — госномер).
      const shownVin = wasKeyedByPlate ? "" : vehicle.vin;
      let nextVin = vehicle.vin;
      let nextKey = vehicle.identifierKey;
      let byPlate = wasKeyedByPlate;
      let vinTyped = false;
      if (input.vin !== undefined) {
        const typed = latinizeDoubles(input.vin);
        if (typed !== latinizeDoubles(shownVin)) {
          if (!typed) {
            byPlate = true;
          } else {
            if (!/^[A-Z0-9 -]+$/.test(typed)) throw new EditRefusal("VIN: только латинские буквы и цифры — проверьте раскладку", 400);
            // Предел приёмки: длиннее она не примет VIN из карточки в свою форму.
            if (typed.length > VEHICLE_LIMITS.vinMax) throw new EditRefusal(`VIN — не длиннее ${VEHICLE_LIMITS.vinMax} знаков`, 400);
            nextVin = latinizePlate(typed);
            nextKey = normalizeVehicleIdentifier(nextVin);
            if (nextKey.length < 6) throw new EditRefusal("VIN/FRAME — минимум 6 букв или цифр", 400);
            byPlate = false;
            vinTyped = true;
          }
        }
      }
      // Машина без VIN узнаётся по госномеру: сменили номер — ключ идёт за
      // ним, как если бы её заново записали с этим номером.
      if (byPlate && (plateChanged || !wasKeyedByPlate)) {
        if (!nextPlate) {
          throw new EditRefusal(wasKeyedByPlate
            ? "Машина записана без VIN — госномер у неё и есть ключ. Убрать номер можно, только вписав VIN"
            : "Нужен VIN или госномер — по ним приёмка узнаёт машину", 400);
        }
        nextVin = nextPlate;
        nextKey = normalizeVehicleIdentifier(nextPlate);
        if (nextKey.length < 6) throw new EditRefusal("По госномеру короче 6 знаков машину не узнать — впишите VIN", 400);
        if (!wasKeyedByPlate) warnings.push(`VIN стёрт — теперь приёмка узнаёт машину по госномеру ${nextPlate}`);
      }
      const keyChanged = nextKey !== vehicle.identifierKey || nextVin !== vehicle.vin;
      const nextRow: VehicleRow = { ...vehicle, vin: nextVin, identifierKey: nextKey, plate: nextPlate };
      const nextShownVin = keyedByPlate(nextRow) ? "" : nextVin;
      /** После правки машину узнают по госномеру: VIN у неё нет. */
      const nextByPlate = !nextShownVin;

      if (keyChanged) {
        // vin = ? — для локальной SQLite, где уникален сам текст VIN.
        const found = await tx.prepare(`SELECT ${OTHER_VEHICLE_COLUMNS} WHERE v.id <> ? AND (v.identifier_key = ? OR v.vin = ?) LIMIT 1`)
          .get<OtherVehicle>(vehicle.id, nextKey, nextVin);
        if (found) {
          const other = otherFromRow(found);
          throw nextByPlate ? plateKeyConflict(other, owner.id, nextPlate, false) : vinConflict(other, owner.id);
        }
      }
      // Тот же номер у другой машины. Конфликт это, только когда номер —
      // чей-то ключ: этой машины после правки (у неё нет VIN) или той (у неё
      // нет VIN, и приёмка по номеру находит её). Если VIN есть у обеих — это
      // переставленный именной номер: приёмка такое сохраняет, сохраняем и
      // мы, с подсказкой. Проданную машину на «Бывших владельцах» править
      // нельзя, поэтому её номер-ключ не мешает машине с VIN — только
      // предупреждение.
      if (nextPlate && (plateChanged || (nextByPlate && !wasKeyedByPlate))) {
        // Старые записи хранят номер кириллицей — сверяем оба написания.
        const others = (await tx.prepare(`SELECT ${OTHER_VEHICLE_COLUMNS}
          WHERE v.id <> ? AND replace(replace(upper(v.plate), ' ', ''), '-', '') IN (?, ?) ORDER BY v.id LIMIT 5`)
          .all<OtherVehicle>(vehicle.id, normalizePlate(nextPlate), cyrillicPlate(nextPlate))).map(otherFromRow);
        for (const other of others) {
          const otherByPlate = keyedByPlate(other);
          if (nextByPlate) throw otherByPlate ? plateKeyConflict(other, owner.id, nextPlate, false) : plateOnlyConflict(other, owner.id, nextPlate);
          if (otherByPlate && other.ownerPhone !== ARCHIVE_PHONE) throw plateKeyConflict(other, owner.id, nextPlate, true);
        }
        for (const other of others) warnings.push(sharedPlateWarning(other, owner.id, nextPlate, keyedByPlate(other)));
      }

      const next: VehicleRow = {
        ...nextRow,
        make: input.make ?? vehicle.make,
        model: input.model ?? vehicle.model,
        year: input.year !== undefined ? input.year : vehicle.year,
        color: input.color ?? vehicle.color,
        engineDisplacementCc: input.engineDisplacementCc !== undefined ? input.engineDisplacementCc : vehicle.engineDisplacementCc,
        enginePowerKw: input.enginePowerKw !== undefined ? input.enginePowerKw : vehicle.enginePowerKw,
        engineCode: input.engineCode !== undefined ? input.engineCode.replace(/\s+/g, " ") : vehicle.engineCode,
        // Пусто — «не знаем», в карточке это 0 (так машину заводят без приёмки).
        estimatedDailyKm: input.estimatedDailyKm !== undefined ? input.estimatedDailyKm ?? 0 : vehicle.estimatedDailyKm,
      };

      const changes: FieldChange[] = [];
      const track = (field: keyof VehicleRow, label: string, from: string | number | null, to: string | number | null) => {
        if (!same(from, to)) changes.push({ field, label, from, to });
      };
      track("plate", "Госномер", vehicle.plate, next.plate);
      track("vin", "VIN", shownVin, nextShownVin);
      track("make", "Марка", vehicle.make, next.make);
      track("model", "Модель", vehicle.model, next.model);
      track("year", "Год", vehicle.year, next.year);
      track("color", "Цвет", vehicle.color, next.color);
      track("engineDisplacementCc", "Объём, см³", vehicle.engineDisplacementCc, next.engineDisplacementCc);
      track("enginePowerKw", "Мощность, кВт", vehicle.enginePowerKw, next.enginePowerKw);
      track("engineCode", "Код мотора", vehicle.engineCode, next.engineCode);
      track("estimatedDailyKm", "Км в день", vehicle.estimatedDailyKm || null, next.estimatedDailyKm || null);

      if (!changes.length && !keyChanged) {
        return { status: 200, body: { ok: true, changed: false, warnings: [], vehicle: editedVehicle(vehicle) } };
      }

      await tx.prepare(`UPDATE vehicles SET vin = ?, identifier_key = ?, plate = ?, make = ?, model = ?, year = ?, color = ?,
          engine_displacement_cc = ?, engine_power_kw = ?, engine_code = ?, estimated_daily_km = ?
        WHERE id = ?`)
        .run(next.vin, next.identifierKey, next.plate, next.make, next.model, next.year, next.color,
          next.engineDisplacementCc, next.enginePowerKw, next.engineCode, next.estimatedDailyKm, vehicle.id);

      // Машина и госномер вписаны в текст ещё не ушедших напоминаний
      // («Toyota Camry (111 AAA 02)») — иначе клиенту ушёл бы старый номер.
      const oldCar = `${vehicle.make} ${vehicle.model}`.trim();
      const newCar = `${next.make} ${next.model}`.trim();
      if (oldCar !== newCar && oldCar.length >= 3) {
        await tx.prepare("UPDATE service_reminders SET message = replace(message, ?, ?) WHERE vehicle_id = ? AND status IN ('scheduled', 'ready')")
          .run(`${oldCar} (`, `${newCar} (`, vehicle.id);
      }
      if (plateChanged && vehicle.plate.trim().length >= 4) {
        await tx.prepare("UPDATE service_reminders SET message = replace(message, ?, ?) WHERE vehicle_id = ? AND status IN ('scheduled', 'ready')")
          .run(` (${vehicle.plate})`, next.plate ? ` (${next.plate})` : "", vehicle.id);
      }
      if (next.estimatedDailyKm > 0 && next.estimatedDailyKm !== vehicle.estimatedDailyKm) {
        const moved = await pullRemindersEarlier(tx, vehicle, next.estimatedDailyKm);
        if (moved) warnings.push(`Ездит больше — напоминание о замене передвинуто раньше (${moved})`);
      }

      if (vinTyped && nextShownVin && nextShownVin !== shownVin) {
        warnings.push(...vinFormatWarnings(nextVin));
        // Опечатка в одном знаке — это, скорее всего, соседняя карточка той же
        // машины. Не отказ (VIN мог быть исправлен как раз на верный), а повод
        // сверить с техпаспортом.
        // Кандидаты — по последним или первым шести знакам: одна опечатка
        // оставляет целой хотя бы одну из половин. substr с отрицательным
        // началом («последние шесть») есть только в SQLite — на Postgres он
        // отдаёт всю строку, поэтому конец берём от длины. «Похожая длина»
        // вместо этого подходила почти любому VIN, и LIMIT брал случайные
        // строки: на бою похожий VIN находился только случайно.
        const nearby = await tx.prepare(`SELECT id, identifier_key AS identifierKey, plate FROM vehicles
          WHERE id <> ? AND (substr(identifier_key, length(identifier_key) - 5) = ? OR substr(identifier_key, 1, 6) = ?)
          ORDER BY id DESC LIMIT 400`)
          .all<{ id: number; identifierKey: string; plate: string }>(vehicle.id, nextKey.slice(-6), nextKey.slice(0, 6));
        for (const neighbour of findVinNeighbours({ identifierKey: nextKey, plate: "" }, nearby).slice(0, 2)) {
          warnings.push(`Похожий VIN у машины ${neighbour.plate || "без номера"} (${neighbour.vin}) — сверьте с техпаспортом: если это одна машина, история разойдётся по двум карточкам`);
        }
      }

      // Мотор поменяли посреди открытой работы: масло и объём в заказе уже
      // подобраны по прежним данным — сами они не пересчитаются.
      const engineTouched = changes.some((change) => ["make", "model", "year", "engineDisplacementCc", "enginePowerKw", "engineCode"].includes(change.field));
      if (engineTouched) {
        const active = await tx.prepare("SELECT code FROM service_jobs WHERE vehicle_id = ? AND status IN ('ready', 'in_progress') ORDER BY id DESC LIMIT 1")
          .get<{ code: string }>(vehicle.id);
        if (active) warnings.push(`По машине открыт заказ ${String(active.code)} — масло и объём в нём подобраны по прежним данным, сверьте`);
      }

      // Данные машины исправлены руками, а в карточке лежит скан техпаспорта.
      // Отметку document_status не понижаем: 'file' значит «скан в карточке»
      // (приёмка не просит загрузить его снова), а не «данные сверены», и
      // setDocumentStatus намеренно никогда не понижает 'file'. Расхождение со
      // сканом остаётся видно в журнале — владелец знает, что правили поверх
      // документа.
      const identityTouched = engineTouched || changes.some((change) => change.field === "vin");
      let overDocument = false;
      if (identityTouched && schema.documentStatus) {
        const scan = await tx.prepare("SELECT document_status AS documentStatus FROM vehicles WHERE id = ?").get<{ documentStatus: string }>(vehicle.id);
        overDocument = String(scan?.documentStatus ?? "") === "file";
      }

      await audit(actor.actorType, actor.actorId, "vehicle_updated", "vehicle", vehicle.id, {
        plate: next.plate || vehicle.plate, customerId: vehicle.customerId, changes,
        ...(keyChanged ? { identifierKeyFrom: vehicle.identifierKey, identifierKeyTo: next.identifierKey } : {}),
        ...(overDocument ? { overDocument: true } : {}),
      }, tx);

      return { status: 200, body: { ok: true, changed: true, warnings, vehicle: editedVehicle(next) } };
    });
  } catch (error) {
    if (error instanceof EditRefusal) return refused(error.status, error.message, error.conflict);
    if (isUniqueViolation(error)) {
      return refused(409, "Этот VIN или госномер только что записали другой машине — закройте окно, откройте карточку заново и проверьте");
    }
    throw error;
  }
}
