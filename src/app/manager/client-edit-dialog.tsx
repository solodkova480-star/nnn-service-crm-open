"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type InputHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AlertTriangle, ArrowRightLeft, CarFront, CircleCheck, Gauge, Info, LoaderCircle, RefreshCw, Save, Undo2, UserRound, UserRoundPen, UserRoundSearch, X } from "lucide-react";
import { useDialogA11y } from "@/components/use-dialog-a11y";
import { describeRequestError, fetchForScreen, fetchWithTimeout } from "@/lib/http-timeout";
import { normalizePhone } from "@/lib/phone";
import { latinizeDoubles } from "@/lib/plate";
import { dailyKmForServer, displacementForServer, powerForServer } from "@/lib/intake-readiness";
import {
  CUSTOMER_EDIT_API, VEHICLE_EDIT_API, VEHICLE_LIMITS, vinFormatWarnings,
  type CustomerEditCard, type CustomerEditInput, type EditConflict, type EditedCustomer, type EditedVehicle,
  type EditResult, type EditWorkshopOption, type VehicleEditInput,
} from "@/lib/customer-edit";
import "./client-edit.css";

/**
 * Окно правки клиента и его машин из раздела «Клиенты».
 *
 * Раньше поправить карточку можно было только из приёмки и только телефон с
 * именем — двумя окнами-вопросами подряд. Опечатку в VIN, неверный год или
 * «не тот» объём мотора менеджер исправить не мог вовсе: заводил машину
 * заново, и у клиента появлялись две записи одной машины с разной историей.
 *
 * Каждая секция (клиент, каждая машина) сохраняется своим запросом: ошибка в
 * одной машине не должна откатывать уже исправленный телефон, и сервер пишет
 * в журнал ровно то, что менялось, — «было → стало» по одной сущности.
 * Пробег здесь не правится: у него своё исправление с причиной и пересчётом
 * напоминаний, окно только зовёт его.
 */

/** Что окно получает от раздела «Клиенты»: хватает на заголовок, пока грузится полная карточка. */
export type ClientEditCustomer = { id: number; name: string; phone: string; workshopId?: number | null; workshopName?: string | null };
export type ClientEditVehicle = { id: number; plate?: string; vin?: string; make?: string; model?: string; year?: number | null; mileageKm?: number };
export type ClientEditWorkshop = { id: number; name: string; active?: boolean | number };
/** Что сохранилось. reload — перенос поменял состав машин: карточку надо перечитать. */
export type ClientEditSaved = { customer?: EditedCustomer; vehicle?: EditedVehicle; reload?: boolean };

export type ClientEditDialogProps = {
  open: boolean;
  onClose: () => void;
  customer: ClientEditCustomer;
  vehicles?: ClientEditVehicle[];
  workshops?: ClientEditWorkshop[];
  onSaved?: (saved: ClientEditSaved) => void;
  /** Окно исправления пробега; после него окно перечитывает пробег машины. */
  onOpenMileageCorrection?: (vehicleId: number) => void | Promise<unknown>;
  /** Открыть другую карточку — ту, у которой уже этот телефон. Без колбэка кнопки нет. */
  onOpenCustomer?: (customerId: number) => void;
  /** Открыть сразу на машине — карандаш у машины в карточке клиента. */
  initialVehicleId?: number | null;
  /**
   * Кто сейчас открыт в «Новом заказе» на той же странице. Приёмка при
   * оформлении перезаписывает ФИО клиента и марку с моделью машины данными
   * своей формы — после правки здесь окно предупреждает, что форму надо
   * обновить, иначе исправленное молча вернётся.
   */
  intakeCustomerId?: number | null;
  intakeVehicleId?: number | null;
};

// Слияния карточек здесь нет: /api/owner/duplicates оставляет номер на влитой
// карточке, и «объединить и сохранить номер» не сохраняло бы его никогда.
// Окно отправляет к владельцу («Дубли») и объясняет, какую карточку оставлять.

// Правки уходят POST, как и соседние правки карточки (customer-contact, vehicle-transfer).
const EDIT_METHOD = "POST";
const TRANSFER_API = "/api/manager/vehicle-transfer";
const MIN_YEAR = 1950;
const JSON_HEADERS = { "Content-Type": "application/json" };

type Tab = "customer" | "vehicles";
type CustomerDraft = { name: string; phone: string; workshopId: string };
type VehicleDraft = {
  plate: string; vin: string; make: string; model: string; year: string; color: string;
  engineDisplacementCc: string; enginePowerKw: string; engineCode: string; estimatedDailyKm: string;
};
type CustomerSection = { base: EditedCustomer; draft: CustomerDraft };
type VehicleSection = { base: EditedVehicle; draft: VehicleDraft };
type Patch<Draft, Input> = { input: Input; errors: Partial<Record<keyof Draft, string>>; changed: string[]; keys: Set<keyof Draft> };
type CustomerPatch = Patch<CustomerDraft, Omit<CustomerEditInput, "customerId">>;
type VehiclePatch = Patch<VehicleDraft, Omit<VehicleEditInput, "vehicleId">>;
type Feedback = { tone: "ok" | "error"; text: string; warnings?: string[]; conflict?: EditConflict };
type Leave = { labels: string[]; then?: () => void };

const collapse = (value: string) => String(value ?? "").replace(/\s+/g, " ").trim();
const maxYear = () => new Date().getFullYear() + 1;

/** Число из базы — в текст поля; ноль и «не знаем» — пустое поле, а не «0». */
function numberText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? String(number) : "";
}

function customerDraftOf(customer: EditedCustomer): CustomerDraft {
  return { name: customer.name ?? "", phone: customer.phone ?? "", workshopId: Number(customer.workshopId) > 0 ? String(Number(customer.workshopId)) : "" };
}

function vehicleDraftOf(vehicle: EditedVehicle): VehicleDraft {
  // «не указан» — заглушка приёмки для пустого цвета. В поле её не показываем:
  // менеджер стирал бы её руками, а сохранялась бы она как «правка цвета».
  const color = collapse(vehicle.color ?? "");
  return {
    plate: vehicle.plate ?? "", vin: vehicle.vin ?? "", make: vehicle.make ?? "", model: vehicle.model ?? "",
    year: numberText(vehicle.year), color: color.toLowerCase() === "не указан" ? "" : color,
    engineDisplacementCc: numberText(vehicle.engineDisplacementCc), enginePowerKw: numberText(vehicle.enginePowerKw),
    engineCode: vehicle.engineCode ?? "", estimatedDailyKm: numberText(vehicle.estimatedDailyKm),
  };
}

function sameDraft<T extends Record<string, string>>(left: T, right: T): boolean {
  return Object.keys(left).every((key) => left[key] === right[key]);
}

function vehicleTitle(vehicle: EditedVehicle): string {
  return [vehicle.make, vehicle.model].map((part) => collapse(part ?? "")).filter(Boolean).join(" ") || "Машина";
}

/**
 * Что изменилось в секции клиента. Телефон сравнивается нормализованным:
 * «8 777…» вместо «+7 777…» — тот же номер, сохранять и писать в журнал нечего.
 */
function customerPatch(draft: CustomerDraft, base: EditedCustomer, workshopEditable: boolean): CustomerPatch {
  const input: CustomerPatch["input"] = {};
  const errors: CustomerPatch["errors"] = {};
  const changed: string[] = [];
  const keys = new Set<keyof CustomerDraft>();

  const name = collapse(draft.name);
  if (name !== collapse(base.name ?? "")) {
    changed.push("ФИО"); keys.add("name");
    if (name.length < 2) errors.name = "ФИО — хотя бы две буквы";
    else if (name.length > 120) errors.name = "ФИО — не длиннее 120 знаков";
    else input.name = name;
  }

  const phoneText = draft.phone.trim();
  if (phoneText !== (base.phone ?? "").trim()) {
    const phone = normalizePhone(phoneText);
    if (!phone) {
      changed.push("телефон"); keys.add("phone");
      errors.phone = "Номер целиком: +7 777 123 45 67 или 8 777 123 45 67";
    } else if (phone !== normalizePhone(base.phone ?? "")) {
      changed.push("телефон"); keys.add("phone");
      input.phone = phone;
    }
  }

  if (workshopEditable) {
    const next = Number(draft.workshopId) > 0 ? Number(draft.workshopId) : null;
    const was = Number(base.workshopId) > 0 ? Number(base.workshopId) : null;
    if (next !== was) { changed.push("СТО"); keys.add("workshopId"); input.workshopId = next; }
  }
  return { input, errors, changed, keys };
}

/**
 * Что изменилось в машине. Сравниваем с тем же разбором, что и у исходных
 * данных: «1.6» против 1598 см³ — правка, «1598» против 1598 — нет.
 * undefined у разбора числа — «не разобрали», это ошибка поля, а не null.
 * Нетронутое поле не проверяется вовсе: значение, записанное другим путём
 * (год 2028 из записи клиента СТО), иначе с порога числилось бы «изменённым
 * и ошибочным», запирало кнопку сохранения и спрашивало при выходе.
 */
function vehiclePatch(draft: VehicleDraft, base: EditedVehicle): VehiclePatch {
  const baseDraft = vehicleDraftOf(base);
  const input: Record<string, unknown> = {};
  const errors: VehiclePatch["errors"] = {};
  const changed: string[] = [];
  const keys = new Set<keyof VehicleDraft>();

  const text = (key: keyof VehicleDraft, label: string, normalize: (value: string) => string, problem?: (value: string) => string) => {
    const next = normalize(draft[key]);
    if (next === normalize(baseDraft[key])) return;
    changed.push(label); keys.add(key);
    const issue = problem?.(next);
    if (issue) errors[key] = issue;
    else input[key] = next;
  };
  const number = (key: keyof VehicleDraft, label: string, parse: (value: string) => number | undefined, problem: string) => {
    const nextText = draft[key].trim();
    if (nextText === baseDraft[key].trim()) return;
    const was = baseDraft[key].trim() ? parse(baseDraft[key].trim()) ?? null : null;
    if (!nextText) {
      if (was !== null) { changed.push(label); keys.add(key); input[key] = null; }
      return;
    }
    const next = parse(nextText);
    if (next === undefined) { changed.push(label); keys.add(key); errors[key] = problem; return; }
    if (next !== was) { changed.push(label); keys.add(key); input[key] = next; }
  };

  // Пределы — приёмки (VEHICLE_LIMITS): она подставит эти поля в свою форму.
  const L = VEHICLE_LIMITS;
  text("plate", "госномер", (value) => collapse(value).toUpperCase(), (value) => value.length > L.plateMax ? `Госномер — не длиннее ${L.plateMax} знаков` : "");
  text("vin", "VIN", (value) => value.replace(/\s+/g, "").toUpperCase(), (value) => latinizeDoubles(value).length > L.vinMax ? `VIN — не длиннее ${L.vinMax} знаков` : "");
  text("make", "марка", collapse, (value) => !value ? "Марку пустой не оставляйте"
    : value.length < L.makeMin ? `Марка — не короче ${L.makeMin} букв` : value.length > L.makeMax ? `Марка — не длиннее ${L.makeMax} знаков` : "");
  text("model", "модель", collapse, (value) => !value ? "Модель пустой не оставляйте" : value.length > L.modelMax ? `Модель — не длиннее ${L.modelMax} знаков` : "");
  number("year", "год", (value) => /^\d{4}$/.test(value) && Number(value) >= MIN_YEAR && Number(value) <= maxYear() ? Number(value) : undefined,
    `Год — четыре цифры, от ${MIN_YEAR} до ${maxYear()}`);
  text("color", "цвет", collapse, (value) => value.length > L.colorMax ? `Цвет — не длиннее ${L.colorMax} знаков` : "");
  number("engineDisplacementCc", "объём", (value) => Number(displacementForServer(value)) || undefined, "Объём — в см³ (1598) или литрах (1.6)");
  number("enginePowerKw", "мощность", (value) => Number(powerForServer(value)) || undefined, "Мощность — число в кВт, например 110");
  text("engineCode", "код мотора", (value) => collapse(value).toUpperCase(), (value) => value.length > L.engineCodeMax ? `Код мотора — не длиннее ${L.engineCodeMax} знаков` : "");
  number("estimatedDailyKm", "км в день", (value) => dailyKmForServer(value) ?? undefined, "Км в день — целое число от 1 до 2000");

  // Машину находят по VIN или госномеру: без обоих она потеряется в поиске.
  if (!draft.vin.trim() && !draft.plate.trim() && (keys.has("vin") || keys.has("plate"))) {
    errors.plate = "Нужен госномер или VIN — по ним машину находят";
  }
  return { input: input as VehiclePatch["input"], errors, changed, keys };
}

/**
 * Мягкая проверка VIN до сохранения — та же, что сервер вернёт в ответе:
 * только подсказка, сохранять она не мешает. Японские номера кузова короче
 * 17 знаков и законны, запрет на них вернул бы менеджера к заведению второй
 * машины. Русские буквы-двойники (А, В, Е…) сервер сам переведёт в латиницу,
 * а прочие (Д, Ы — набрали на русской раскладке) он отклонит — говорим сразу.
 */
function vinHint(vin: string): string {
  if (!vin) return "";
  if (/[^A-Z0-9 -]/.test(latinizeDoubles(vin))) return "В VIN есть знаки, которых в нём не бывает, — проверьте раскладку: только латиница и цифры.";
  return vinFormatWarnings(vin).join(". ");
}

/**
 * Enter («Готово» на клавиатуре телефона) — к следующему полю, а не
 * «Сохранить». Неявная отправка формы сохраняла машину посреди правки:
 * менеджер стирал VIN, чтобы вписать заново, жал «Готово», чтобы убрать
 * клавиатуру, — и машина уезжала на ключ по госномеру. Проверка submitter
 * не помогла бы: при неявной отправке браузер сам «нажимает» кнопку формы.
 */
function enterMovesOn(event: ReactKeyboardEvent<HTMLFormElement>) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  event.preventDefault();
  const fields = [...event.currentTarget.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input:not(:disabled), select:not(:disabled)")];
  const next = fields[fields.indexOf(target) + 1];
  if (next) next.focus();
  else target.blur();
}

function withoutKey<T>(record: Record<number, T>, key: number): Record<number, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** Текст отказа для человека: код ответа словами, если сервер не объяснил сам. */
function errorText(status: number, payload: unknown, fallback: string): string {
  if (status === 401) return "Вход истёк — войдите заново и повторите.";
  if (status === 403) return "На это действие не хватает прав.";
  const message = payload && typeof payload === "object" ? (payload as { error?: unknown }).error : undefined;
  if (typeof message === "string" && message.trim()) return message;
  if (status >= 500) return `${fallback}: сбой на стороне сервиса, повторите через минуту.`;
  if (status === 404) return `${fallback}: сервис не нашёл, куда сохранять — обновите страницу.`;
  return fallback;
}

function isCard(value: unknown): value is Extract<CustomerEditCard, { ok: true }> {
  if (!value || typeof value !== "object") return false;
  const card = value as Record<string, unknown>;
  return card.ok === true && Boolean(card.customer) && typeof card.customer === "object" && Array.isArray(card.vehicles);
}

function isConflict(value: unknown): value is EditConflict {
  if (!value || typeof value !== "object") return false;
  const conflict = value as Record<string, unknown>;
  return (conflict.kind === "phone" || conflict.kind === "vin" || conflict.kind === "plate") && typeof conflict.label === "string";
}

async function postEdit(url: string, body: CustomerEditInput | VehicleEditInput): Promise<EditResult> {
  const response = await fetchWithTimeout(url, { method: EDIT_METHOD, headers: JSON_HEADERS, body: JSON.stringify(body) });
  const payload: unknown = await response.json().catch(() => null);
  const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  if (response.ok && record?.ok === true) {
    const warnings = Array.isArray(record.warnings) ? record.warnings.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
    return {
      ok: true, changed: record.changed !== false, warnings,
      customer: record.customer && typeof record.customer === "object" ? record.customer as EditedCustomer : undefined,
      vehicle: record.vehicle && typeof record.vehicle === "object" ? record.vehicle as EditedVehicle : undefined,
    };
  }
  const conflict = record?.conflict;
  return { ok: false, error: errorText(response.status, payload, "Не сохранилось"), conflict: isConflict(conflict) ? conflict : undefined };
}

export function ClientEditDialog(props: ClientEditDialogProps) {
  // Закрытое окно не держит состояние: при следующем открытии карточка
  // читается заново, а не показывает правки, брошенные в прошлый раз.
  return props.open ? <ClientEditContent {...props} /> : null;
}

function ClientEditContent({
  open, onClose, customer, vehicles, workshops, onSaved, onOpenMileageCorrection, onOpenCustomer,
  initialVehicleId = null, intakeCustomerId = null, intakeVehicleId = null,
}: ClientEditDialogProps) {
  const { dialogRef } = useDialogA11y(open);
  const uid = useId();
  const alive = useRef(true);
  const closing = useRef(false);
  const loadSequence = useRef(0);
  const busyRef = useRef<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const stayRef = useRef<HTMLButtonElement>(null);
  const vehicleRefs = useRef(new Map<number, HTMLElement>());
  const scrolledToVehicle = useRef(false);

  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [loadError, setLoadError] = useState("");
  const [refreshNote, setRefreshNote] = useState("");
  const [customerSection, setCustomerSection] = useState<CustomerSection | null>(null);
  const [vehicleSections, setVehicleSections] = useState<VehicleSection[]>([]);
  const [cardWorkshops, setCardWorkshops] = useState<EditWorkshopOption[]>([]);
  const [workshopEditable, setWorkshopEditable] = useState(false);
  const [tab, setTab] = useState<Tab>(initialVehicleId ? "vehicles" : "customer");
  const [busy, setBusy] = useState<string | null>(null);
  const [customerFeedback, setCustomerFeedback] = useState<Feedback | null>(null);
  const [vehicleFeedback, setVehicleFeedback] = useState<Record<number, Feedback>>({});
  const [transferFor, setTransferFor] = useState<number | null>(null);
  /** Машина, у которой стирают VIN, — ждёт подтверждения внутри окна. */
  const [vinClearFor, setVinClearFor] = useState<number | null>(null);
  const [leave, setLeave] = useState<Leave | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const customerId = customer.id;
  /**
   * Полная карточка для правки. refresh — после пробега или
   * переноса: базу берём свежую, а начатые и не сохранённые правки в других
   * секциях оставляем — иначе исправление пробега стирало бы набранный VIN.
   */
  const load = useCallback(async (mode: "initial" | "refresh"): Promise<boolean> => {
    const sequence = ++loadSequence.current;
    try {
      const response = await fetchForScreen(`${CUSTOMER_EDIT_API}?customerId=${customerId}`, { cache: "no-store" });
      const payload: unknown = await response.json().catch(() => null);
      if (!alive.current || sequence !== loadSequence.current) return false;
      if (!response.ok || !isCard(payload)) throw new Error(errorText(response.status, payload, "Карточка для правки не открылась"));
      const card = payload;
      setCustomerSection((current) => {
        const keep = mode === "refresh" && current && !sameDraft(current.draft, customerDraftOf(current.base));
        return { base: card.customer, draft: keep ? current.draft : customerDraftOf(card.customer) };
      });
      setVehicleSections((current) => card.vehicles.map((vehicle) => {
        const previous = mode === "refresh" ? current.find((section) => section.base.id === vehicle.id) : undefined;
        const keep = previous && !sameDraft(previous.draft, vehicleDraftOf(previous.base));
        return { base: vehicle, draft: keep ? previous.draft : vehicleDraftOf(vehicle) };
      }));
      setCardWorkshops(Array.isArray(card.workshops) ? card.workshops : []);
      setWorkshopEditable(card.workshopEditable === true);
      setRefreshNote("");
      setPhase("ready");
      return true;
    } catch (cause) {
      if (!alive.current || sequence !== loadSequence.current) return false;
      const text = describeRequestError(cause, "Карточка для правки не открылась — проверьте связь и повторите.");
      if (mode === "initial") { setLoadError(text); setPhase("failed"); }
      else setRefreshNote(`Карточка не перечиталась: ${text}`);
      return false;
    }
  }, [customerId]);

  useEffect(() => { void load("initial"); }, [load]);

  // Карандаш у конкретной машины — сразу к ней, а не к первой в списке.
  useEffect(() => {
    if (phase !== "ready" || scrolledToVehicle.current || !initialVehicleId) return;
    scrolledToVehicle.current = true;
    vehicleRefs.current.get(initialVehicleId)?.scrollIntoView({ block: "start" });
  }, [phase, initialVehicleId]);

  useEffect(() => {
    if (leave) stayRef.current?.focus({ preventScroll: true });
  }, [leave]);

  /**
   * Список СТО: из карточки, а если сервер его не отдал — тот, что уже есть на
   * стойке. СТО, к которому клиент привязан, держим в списке даже неактивным:
   * иначе отметка молча «пропала бы» при любом сохранении.
   */
  const workshopOptions = useMemo(() => {
    const fromCard = cardWorkshops.map((option) => ({ id: Number(option.id), name: String(option.name ?? ""), active: Boolean(option.active) }));
    const fromPage = (workshops ?? []).map((option) => ({ id: Number(option.id), name: String(option.name ?? ""), active: option.active === undefined ? true : Boolean(Number(option.active)) }))
      .filter((option) => option.active);
    const list = fromCard.length ? fromCard : fromPage;
    const linkedId = Number(customerSection?.base.workshopId) || 0;
    if (linkedId && !list.some((option) => option.id === linkedId)) {
      list.push({ id: linkedId, name: customerSection?.base.workshopName || `СТО #${linkedId}`, active: false });
    }
    return list.filter((option) => option.id > 0);
  }, [cardWorkshops, workshops, customerSection?.base.workshopId, customerSection?.base.workshopName]);

  const customerPatchNow = customerSection ? customerPatch(customerSection.draft, customerSection.base, workshopEditable) : null;
  const vehiclePatches = new Map(vehicleSections.map((section) => [section.base.id, vehiclePatch(section.draft, section.base)] as const));
  const customerDirty = Boolean(customerPatchNow?.changed.length);
  const vehiclesDirty = [...vehiclePatches.values()].some((patch) => patch.changed.length > 0);

  /** Что пропадёт при выходе. ignorePhone — уходим как раз из-за занятого телефона. */
  function unsavedLabels(ignorePhone = false): string[] {
    const labels: string[] = [];
    if (customerSection) {
      const patch = customerPatch(customerSection.draft, customerSection.base, workshopEditable);
      const changed = ignorePhone ? patch.changed.filter((label) => label !== "телефон") : patch.changed;
      if (changed.length) labels.push(`клиент (${changed.join(", ")})`);
    }
    for (const section of vehicleSections) {
      const patch = vehiclePatch(section.draft, section.base);
      if (patch.changed.length) labels.push(`${vehicleTitle(section.base)}${section.base.plate ? ` ${section.base.plate}` : ""} (${patch.changed.join(", ")})`);
    }
    return labels;
  }

  function finish(then?: () => void) {
    closing.current = true;
    setLeave(null);
    onClose();
    then?.();
  }

  function requestClose(then?: () => void, ignorePhone = false) {
    const labels = unsavedLabels(ignorePhone);
    if (labels.length) { setLeave({ labels, then }); return; }
    finish(then);
  }

  function stay() {
    setLeave(null);
    requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
  }

  /** Esc снимает самый верхний вопрос, а окно закрывает последним. */
  function handleEscape() {
    if (leave) { stay(); return; }
    if (vinClearFor !== null) { setVinClearFor(null); return; }
    if (transferFor !== null) { setTransferFor(null); return; }
    requestClose();
  }

  async function withBusy(key: string, task: () => Promise<void>) {
    // Ref, а не состояние: двойной тап успевает раньше перерисовки.
    if (busyRef.current) return;
    busyRef.current = key;
    setBusy(key);
    try {
      await task();
    } finally {
      busyRef.current = null;
      if (alive.current) setBusy(null);
    }
  }

  async function persistCustomer(section: CustomerSection): Promise<{ feedback: Feedback; saved?: EditedCustomer; changed: boolean }> {
    const patch = customerPatch(section.draft, section.base, workshopEditable);
    const result = await postEdit(CUSTOMER_EDIT_API, { customerId: section.base.id, ...patch.input });
    if (!result.ok) return { feedback: { tone: "error", text: result.error, conflict: result.conflict }, changed: false };
    const workshopName = patch.input.workshopId === undefined
      ? section.base.workshopName
      : workshopOptions.find((option) => option.id === patch.input.workshopId)?.name ?? null;
    const saved: EditedCustomer = result.customer ?? { ...section.base, ...patch.input, workshopName };
    if (alive.current) setCustomerSection({ base: saved, draft: customerDraftOf(saved) });
    const warnings = [...result.warnings];
    // Приёмка при оформлении молча перепишет ФИО из своей формы и будет искать
    // клиента по старому телефону — если он сейчас открыт там, форму надо обновить.
    if (result.changed && intakeCustomerId === saved.id && (patch.input.name !== undefined || patch.input.phone !== undefined)) {
      warnings.push("В «Новом заказе» открыт этот клиент с прежними ФИО и телефоном — перед оформлением найдите его там заново по телефону, иначе приёмка вернёт старое ФИО.");
    }
    return {
      feedback: { tone: "ok", text: result.changed ? "Клиент сохранён." : "Сохранять нечего — в карточке уже так.", warnings },
      saved, changed: result.changed,
    };
  }

  function saveCustomer(event?: FormEvent) {
    event?.preventDefault();
    const section = customerSection;
    const patch = section ? customerPatch(section.draft, section.base, workshopEditable) : null;
    if (!section || !patch?.changed.length || Object.keys(patch.errors).length) return;
    void withBusy("customer", async () => {
      setCustomerFeedback(null);
      try {
        const outcome = await persistCustomer(section);
        if (outcome.changed && outcome.saved) onSaved?.({ customer: outcome.saved });
        if (alive.current) setCustomerFeedback(outcome.feedback);
      } catch (cause) {
        if (alive.current) setCustomerFeedback({ tone: "error", text: describeRequestError(cause, "Клиент не сохранён — проверьте связь и повторите.") });
      }
    });
  }

  /**
   * Сохранение машины. Стереть VIN у машины с VIN — значит перевести её на
   * ключ по госномеру: это переспрашиваем внутри окна, а не узнаём из
   * предупреждения уже после сохранения.
   */
  function saveVehicle(event: FormEvent | null, vehicleId: number, vinClearConfirmed = false) {
    event?.preventDefault();
    const section = vehicleSections.find((item) => item.base.id === vehicleId);
    const patch = section ? vehiclePatch(section.draft, section.base) : null;
    if (!section || !patch?.changed.length || Object.keys(patch.errors).length) return;
    if (patch.input.vin === "" && section.base.vin && !vinClearConfirmed) {
      setTransferFor(null);
      setVinClearFor(vehicleId);
      return;
    }
    setVinClearFor(null);
    void withBusy(`vehicle:${vehicleId}`, async () => {
      setVehicleFeedback((current) => withoutKey(current, vehicleId));
      setTransferFor(null);
      try {
        const result = await postEdit(VEHICLE_EDIT_API, { vehicleId, ...patch.input });
        if (!result.ok) {
          if (alive.current) setVehicleFeedback((current) => ({ ...current, [vehicleId]: { tone: "error", text: result.error, conflict: result.conflict } }));
          return;
        }
        const saved: EditedVehicle = result.vehicle ?? { ...section.base, ...patch.input };
        // Раздел «Клиенты» узнаёт о правке, даже если окно уже закрыли, пока шёл запрос.
        if (result.changed) onSaved?.({ vehicle: saved });
        if (!alive.current) return;
        const warnings = [...result.warnings];
        // Приёмка перезаписывает марку, модель и год данными своей формы: если
        // эта машина сейчас выбрана там, исправленное вернулось бы обратно.
        if (result.changed && intakeVehicleId === vehicleId) {
          warnings.push("В «Новом заказе» выбрана эта машина с прежними данными — перед оформлением найдите клиента там заново по телефону, иначе приёмка перезапишет марку и модель данными из формы.");
        }
        setVehicleSections((current) => current.map((item) => item.base.id === vehicleId ? { base: saved, draft: vehicleDraftOf(saved) } : item));
        setVehicleFeedback((current) => ({ ...current, [vehicleId]: {
          tone: "ok", text: result.changed ? "Машина сохранена." : "Сохранять нечего — в карточке уже так.", warnings,
        } }));
      } catch (cause) {
        if (alive.current) setVehicleFeedback((current) => ({ ...current, [vehicleId]: { tone: "error", text: describeRequestError(cause, "Машина не сохранена — проверьте связь и повторите.") } }));
      }
    });
  }

  /**
   * VIN уже у записи машины в другой карточке — это та же машина, заведённая
   * дважды. Если она перешла к этому клиенту — ту запись переоформляем сюда
   * тем же переносом, что и в приёмке: история замен остаётся у неё, у
   * прежнего владельца снимаются ссылка, приложение и напоминания.
   *
   * Эта запись при этом никуда не девается: объединять записи машин система
   * не умеет, и у клиента становится две записи одной машины. Об этом окно
   * говорит до переноса, а после — возвращает этой записи прежние данные
   * (VIN теперь у перенесённой) и называет, на какую оформлять заказы.
   */
  function transferHere(vehicleId: number, conflict: EditConflict) {
    const owner = customerSection?.base;
    const otherVehicleId = conflict.otherVehicleId;
    if (!owner || !otherVehicleId) return;
    void withBusy(`transfer:${vehicleId}`, async () => {
      try {
        const response = await fetchWithTimeout(TRANSFER_API, {
          method: "POST", headers: JSON_HEADERS,
          // Приглашение в кабинет здесь не выписываем: окно его не показывает,
          // а выписанное и не отправленное мешает следующему из приёмки.
          body: JSON.stringify({ vehicleId: otherVehicleId, phone: owner.phone, name: owner.name, issueInvite: false }),
        });
        const payload: unknown = await response.json().catch(() => null);
        if (!alive.current) return;
        if (!response.ok) {
          setVehicleFeedback((current) => ({ ...current, [vehicleId]: { tone: "error", text: errorText(response.status, payload, "Машина не перенесена"), conflict } }));
          return;
        }
        setTransferFor(null);
        // Набранный VIN принадлежит перенесённой записи — здесь он снова упёрся
        // бы в конфликт. Эта запись остаётся с прежними данными.
        setVehicleSections((current) => current.map((item) => item.base.id === vehicleId ? { ...item, draft: vehicleDraftOf(item.base) } : item));
        await load("refresh");
        onSaved?.({ reload: true });
        if (!alive.current) return;
        setVehicleFeedback((current) => ({ ...current, [vehicleId]: {
          tone: "ok",
          text: "Та машина перенесена в эту карточку вместе с историей замен. Эта запись осталась с прежними данными — теперь у клиента две записи одной машины: заказы оформляйте на перенесённую (приёмка находит её по VIN), а эту не используйте. Объединять записи машин система пока не умеет.",
        } }));
      } catch (cause) {
        if (alive.current) setVehicleFeedback((current) => ({ ...current, [vehicleId]: { tone: "error", text: describeRequestError(cause, "Машина не перенесена — проверьте связь и повторите."), conflict } }));
      }
    });
  }

  async function correctMileage(vehicleId: number) {
    if (!onOpenMileageCorrection || busyRef.current) return;
    try {
      await onOpenMileageCorrection(vehicleId);
    } catch {
      // Окно пробега само показывает свои ошибки; нам остаётся перечитать пробег.
    }
    if (alive.current) await load("refresh");
  }

  function updateCustomer(key: keyof CustomerDraft, value: string) {
    setCustomerSection((current) => current ? { ...current, draft: { ...current.draft, [key]: value } } : current);
  }

  function updateVehicle(vehicleId: number, key: keyof VehicleDraft, value: string) {
    setVehicleSections((current) => current.map((section) => section.base.id === vehicleId ? { ...section, draft: { ...section.draft, [key]: value } } : section));
  }

  function resetCustomer() {
    setCustomerSection((current) => current ? { ...current, draft: customerDraftOf(current.base) } : current);
    setCustomerFeedback(null);
  }

  function resetVehicle(vehicleId: number) {
    setVehicleSections((current) => current.map((section) => section.base.id === vehicleId ? { ...section, draft: vehicleDraftOf(section.base) } : section));
    setVehicleFeedback((current) => withoutKey(current, vehicleId));
    if (transferFor === vehicleId) setTransferFor(null);
    if (vinClearFor === vehicleId) setVinClearFor(null);
  }

  function switchTab(next: Tab, focus = false) {
    setTab(next);
    if (focus) requestAnimationFrame(() => document.getElementById(`${uid}-tab-${next}`)?.focus());
  }

  function onTabKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const next: Tab = event.key === "Home" ? "customer" : event.key === "End" ? "vehicles" : tab === "customer" ? "vehicles" : "customer";
    switchTab(next, true);
  }

  const title = collapse(customerSection?.base.name ?? "") || collapse(customer.name) || "Клиент";
  const phoneLine = customerSection?.base.phone || customer.phone;
  const vehicleCount = phase === "ready" ? vehicleSections.length : (vehicles?.length ?? 0);
  const anyBusy = busy !== null;

  const customerPanel = customerSection && customerPatchNow && (() => {
    const { draft, base } = customerSection;
    const patch = customerPatchNow;
    const hasErrors = Object.keys(patch.errors).length > 0;
    const saving = busy === "customer";
    const conflict = customerFeedback?.conflict;
    const otherId = conflict?.kind === "phone" ? conflict.otherCustomerId : undefined;
    const status = saving ? "Сохраняем…" : hasErrors ? "Исправьте отмеченные поля" : patch.changed.length ? `Изменено: ${patch.changed.join(", ")}` : "Изменений нет";
    const baseWorkshop = Number(base.workshopId) > 0
      ? workshopOptions.find((option) => option.id === Number(base.workshopId))?.name ?? base.workshopName ?? `СТО #${base.workshopId}`
      : "наш клиент";
    return <form className="ce-panel" role="tabpanel" id={`${uid}-panel-customer`} aria-labelledby={`${uid}-tab-customer`}
      hidden={tab !== "customer"} noValidate onSubmit={saveCustomer} onKeyDown={enterMovesOn}>
      <fieldset className="ce-fieldset" disabled={saving}>
        <legend className="ce-sr">Данные клиента</legend>
        <div className="ce-grid">
          <Field label="ФИО" value={draft.name} onChange={(value) => updateCustomer("name", value)}
            was={patch.keys.has("name") ? base.name : undefined} error={patch.errors.name}
            inputProps={{ autoComplete: "off", autoCapitalize: "words", maxLength: 120, enterKeyHint: "next" }} />
          <Field label="Телефон" value={draft.phone} onChange={(value) => updateCustomer("phone", value)}
            was={patch.keys.has("phone") ? base.phone : undefined} error={patch.errors.phone}
            hint="На этот номер уходят напоминания и сообщения в WhatsApp."
            inputProps={{ type: "tel", inputMode: "tel", autoComplete: "off", maxLength: 24, enterKeyHint: "done" }} />
          {workshopEditable
            ? <label className={`ce-field is-wide${patch.keys.has("workshopId") ? " is-changed" : ""}`}>
              <span>Клиент от СТО</span>
              <select value={draft.workshopId} onChange={(event) => updateCustomer("workshopId", event.target.value)}>
                <option value="">Наш клиент — не от СТО</option>
                {workshopOptions.map((option) => <option key={option.id} value={String(option.id)}>{option.name}{option.active ? "" : " (неактивно)"}</option>)}
              </select>
              {patch.keys.has("workshopId") && <small className="ce-was">было: {baseWorkshop}</small>}
              <small>{workshopOptions.length
                ? "От отметки зависит цена масла в приёмке: клиенту СТО — цена для партнёра."
                : "СТО-партнёров в списке пока нет."}</small>
            </label>
            : <p className="ce-muted is-wide"><Info size={14} aria-hidden="true" /> Отметка «клиент от СТО» появится здесь после обновления базы.</p>}
        </div>
      </fieldset>

      {customerFeedback && <FeedbackBox feedback={customerFeedback} />}
      {conflict?.kind === "phone" && <div className="ce-conflict">
        <p>Один номер — одна карточка: иначе напоминания и приложение путаются между двумя клиентами.
          {otherId
            ? " Если это тот же человек — карточки объединяет владелец (кабинет владельца → «Дубли»), и оставлять надо ту карточку, где уже этот номер: номер влитой карточки не переходит. Или верните прежний номер."
            : " Верните прежний номер или проверьте, не ошиблись ли цифрой."}</p>
        <div className="ce-conflict-actions">
          {onOpenCustomer && otherId && <button type="button" className="ce-btn" disabled={anyBusy}
            onClick={() => requestClose(() => onOpenCustomer(otherId), true)}><UserRoundSearch size={16} aria-hidden="true" /> Открыть ту карточку</button>}
          <button type="button" className="ce-btn" disabled={anyBusy} onClick={() => { updateCustomer("phone", base.phone); setCustomerFeedback(null); }}>
            <Undo2 size={16} aria-hidden="true" /> Вернуть прежний номер</button>
        </div>
      </div>}

      <div className="ce-actions">
        <p className="ce-status" aria-live="polite">{status}</p>
        <button type="button" className="ce-btn" disabled={!patch.changed.length || anyBusy} onClick={resetCustomer}>
          <Undo2 size={16} aria-hidden="true" /> Вернуть как было</button>
        <button type="submit" className="ce-btn ce-btn-primary" disabled={!patch.changed.length || hasErrors || anyBusy}>
          {busy === "customer" ? <LoaderCircle size={16} className="ce-spin" aria-hidden="true" /> : <Save size={16} aria-hidden="true" />}
          {busy === "customer" ? "Сохраняем…" : "Сохранить клиента"}
        </button>
      </div>
    </form>;
  })();

  const renderVehicle = (section: VehicleSection) => {
    const { base, draft } = section;
    const id = base.id;
    const patch = vehiclePatches.get(id) ?? vehiclePatch(draft, base);
    const baseDraft = vehicleDraftOf(base);
    const hasErrors = Object.keys(patch.errors).length > 0;
    const saving = busy === `vehicle:${id}` || busy === `transfer:${id}`;
    const feedback = vehicleFeedback[id];
    const conflict = feedback?.conflict && feedback.conflict.kind !== "phone" ? feedback.conflict : undefined;
    // Сервер называет и машину, и её владельца: запись этой же карточки
    // переносить некуда, а чужую — можно сюда, но только при совпадении VIN
    // (сервер тогда и присылает otherVehicleId): госномер переставляют с
    // машины на машину, и «та» по номеру — не обязательно эта.
    const ownerId = conflict?.otherCustomerId;
    const sameOwner = Boolean(ownerId && ownerId === customerSection?.base.id);
    const canTransfer = conflict?.kind === "vin" && Boolean(conflict.otherVehicleId) && !sameOwner;
    const status = saving ? "Сохраняем…" : hasErrors ? "Исправьте отмеченные поля" : patch.changed.length ? `Изменено: ${patch.changed.join(", ")}` : "Изменений нет";
    const was = (key: keyof VehicleDraft) => patch.keys.has(key) ? baseDraft[key] : undefined;
    const field = (key: keyof VehicleDraft, label: string, inputProps: FieldInputProps, extra: { hint?: string; warn?: string; wide?: boolean } = {}) => (
      <Field label={label} value={draft[key]} onChange={(value) => updateVehicle(id, key, value)} was={was(key)} error={patch.errors[key]}
        hint={extra.hint} warn={extra.warn} wide={extra.wide} inputProps={{ autoComplete: "off", enterKeyHint: "next", ...inputProps }} />
    );
    const vinWarn = patch.keys.has("vin") ? vinHint(draft.vin.replace(/\s+/g, "").toUpperCase()) : "";
    const headingId = `${uid}-vehicle-${id}`;
    const L = VEHICLE_LIMITS;
    return <form key={id} className="ce-vehicle" noValidate aria-labelledby={headingId} onSubmit={(event) => saveVehicle(event, id)} onKeyDown={enterMovesOn}
      ref={(element) => { if (element) vehicleRefs.current.set(id, element); else vehicleRefs.current.delete(id); }}>
      <div className="ce-vehicle-head">
        <div className="ce-vehicle-name">
          <strong id={headingId}>{vehicleTitle(base)}{base.year ? ` · ${base.year}` : ""}</strong>
          <span className="ce-plate">{base.plate || "без госномера"}</span>
        </div>
        <div className="ce-mileage">
          <span><Gauge size={14} aria-hidden="true" /> {Number(base.mileageKm ?? 0).toLocaleString("ru-KZ")} км</span>
          {onOpenMileageCorrection && <button type="button" className="ce-btn ce-btn-quiet" disabled={anyBusy} onClick={() => void correctMileage(id)}
            title="Пробег исправляется отдельно — с причиной для журнала и пересчётом напоминаний">Исправить пробег</button>}
        </div>
      </div>
      <fieldset className="ce-fieldset" disabled={saving}>
        <legend className="ce-sr">Данные машины {vehicleTitle(base)}</legend>
        <div className="ce-grid ce-grid-vehicle">
          {field("plate", "Госномер", { autoCapitalize: "characters", spellCheck: false, maxLength: L.plateMax })}
          {field("vin", "VIN / номер кузова", { autoCapitalize: "characters", spellCheck: false, maxLength: L.vinInputMax }, {
            wide: true, warn: vinWarn,
            hint: base.vin ? undefined : "Пусто — машина записана по госномеру.",
          })}
          {field("make", "Марка", { autoCapitalize: "words", maxLength: L.makeMax })}
          {field("model", "Модель", { autoCapitalize: "words", maxLength: L.modelMax })}
          {field("year", "Год выпуска", { inputMode: "numeric", maxLength: 4, placeholder: "2018" })}
          {field("color", "Цвет", { maxLength: L.colorMax, placeholder: "белый" })}
          {field("engineDisplacementCc", "Объём, см³", { inputMode: "decimal", maxLength: 8, placeholder: "1598 или 1.6" })}
          {field("enginePowerKw", "Мощность, кВт", { inputMode: "decimal", maxLength: 6, placeholder: "90" })}
          {field("engineCode", "Код мотора", { autoCapitalize: "characters", spellCheck: false, maxLength: L.engineCodeMax, placeholder: "G4FC" })}
          {field("estimatedDailyKm", "Км в день", { inputMode: "numeric", maxLength: 4, placeholder: "40", enterKeyHint: "done" }, { hint: "По нему считаем, когда напомнить о замене." })}
        </div>
      </fieldset>

      {vinClearFor === id && <div className="ce-confirm" role="group" aria-label="Подтверждение: стереть VIN">
        <p>VIN будет стёрт — приёмка будет узнавать машину только по госномеру {draft.plate.trim() || base.plate}. Если VIN просто набирается заново — вернитесь и впишите его.</p>
        <div className="ce-conflict-actions">
          <button type="button" className="ce-btn" disabled={anyBusy} onClick={() => setVinClearFor(null)}>Вернуться к правке</button>
          <button type="button" className="ce-btn ce-btn-danger" disabled={anyBusy} onClick={() => saveVehicle(null, id, true)}>
            <Save size={16} aria-hidden="true" /> Стереть VIN и сохранить</button>
        </div>
      </div>}
      {feedback && <FeedbackBox feedback={feedback} />}
      {conflict && <div className="ce-conflict">
        <p>{conflict.kind === "plate"
          ? "У машины без VIN госномер — ключ, по которому её узнаёт приёмка, поэтому он не может совпадать с номером другой машины, пока у одной из них нет VIN. Что сделать — написано выше; если ошиблись знаком — исправьте поле."
          : sameOwner
            ? "Один VIN — одна машина, а та запись уже в этой же карточке: машину завели дважды. Верните здесь прежние данные и оформляйте заказы на ту запись."
            : canTransfer
              ? "Один VIN — одна машина. Если ошиблись знаком — исправьте поле. Если машина перешла к этому клиенту — перенесите ту запись сюда: история замен переедет вместе с ней. Эта запись при этом останется второй записью той же машины — объединять записи машин система пока не умеет."
              : "Один VIN — одна машина. Если ошиблись знаком — исправьте поле; если машина перешла к этому клиенту — переоформите её в приёмке."}</p>
        <div className="ce-conflict-actions">
          <button type="button" className="ce-btn" disabled={anyBusy} onClick={() => resetVehicle(id)}><Undo2 size={16} aria-hidden="true" /> Вернуть как было</button>
          {onOpenCustomer && ownerId && !sameOwner && <button type="button" className="ce-btn" disabled={anyBusy}
            onClick={() => requestClose(() => onOpenCustomer(ownerId))}><UserRoundSearch size={16} aria-hidden="true" /> Карточка владельца</button>}
          {canTransfer && transferFor !== id && <button type="button" className="ce-btn ce-btn-primary" disabled={anyBusy}
            onClick={() => setTransferFor(id)}><ArrowRightLeft size={16} aria-hidden="true" /> Перенести ту машину сюда…</button>}
        </div>
        {canTransfer && transferFor === id && <div className="ce-confirm" role="group" aria-label="Подтверждение переноса машины">
          <p>Машина уйдёт от прежнего владельца к клиенту «{customerSection?.base.name}»: у прежнего отключатся личная ссылка и приложение на эту машину, напоминания снимутся. История замен останется у машины.
            {" "}После переноса у клиента будет две записи одной машины — перенесённая и эта. Эта останется с прежними данными; заказы оформляйте на перенесённую, приёмка найдёт её по VIN.</p>
          <div className="ce-conflict-actions">
            <button type="button" className="ce-btn" disabled={anyBusy} onClick={() => setTransferFor(null)}>Отмена</button>
            <button type="button" className="ce-btn ce-btn-danger" disabled={anyBusy} onClick={() => transferHere(id, conflict)}>
              {busy === `transfer:${id}` ? <LoaderCircle size={16} className="ce-spin" aria-hidden="true" /> : <ArrowRightLeft size={16} aria-hidden="true" />}
              {busy === `transfer:${id}` ? "Переносим…" : "Перенести к этому клиенту"}
            </button>
          </div>
        </div>}
      </div>}

      <div className="ce-actions">
        <p className="ce-status" aria-live="polite">{status}</p>
        <button type="button" className="ce-btn" disabled={!patch.changed.length || anyBusy} onClick={() => resetVehicle(id)}>
          <Undo2 size={16} aria-hidden="true" /> Вернуть как было</button>
        <button type="submit" className="ce-btn ce-btn-primary" disabled={!patch.changed.length || hasErrors || anyBusy}>
          {busy === `vehicle:${id}` ? <LoaderCircle size={16} className="ce-spin" aria-hidden="true" /> : <Save size={16} aria-hidden="true" />}
          {busy === `vehicle:${id}` ? "Сохраняем…" : "Сохранить машину"}
        </button>
      </div>
    </form>;
  };

  return (
    <dialog ref={dialogRef} className="ce-overlay" aria-labelledby={leave ? `${uid}-leave-title` : `${uid}-title`} aria-modal="true"
      // Esc перехватываем на keydown: отменённое нажатие браузер не превращает
      // в закрытие окна, и несохранённые правки не пропадают молча.
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        handleEscape();
      }}
      // Жест «назад» на Android приходит сразу отменой, без keydown.
      onCancel={(event) => { event.preventDefault(); handleEscape(); }}
      // Если браузер всё же закрыл окно сам (повторный «назад» он отменить не
      // даёт) — при несохранённых правках открываем его обратно с вопросом.
      // Открытое окно здесь — запоздалое событие от повторного монтирования.
      onClose={(event) => {
        const element = event.currentTarget;
        if (closing.current || element.open) return;
        const labels = unsavedLabels();
        if (!labels.length) { finish(); return; }
        if (element.isConnected) element.showModal();
        setLeave({ labels });
      }}
      onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
      <div className="ce-sheet">
        {leave && <section className="ce-leave" role="alertdialog" aria-labelledby={`${uid}-leave-title`} aria-describedby={`${uid}-leave-text`}>
          <span className="ce-leave-icon" aria-hidden="true"><AlertTriangle size={24} /></span>
          <h2 id={`${uid}-leave-title`}>Выйти без сохранения?</h2>
          <p id={`${uid}-leave-text`}>Не сохранено: {leave.labels.join("; ")}. Если выйти, эти правки пропадут.</p>
          <div className="ce-leave-actions">
            <button ref={stayRef} type="button" className="ce-btn ce-btn-primary" onClick={stay}>Вернуться к правкам</button>
            <button type="button" className="ce-btn ce-btn-danger" onClick={() => finish(leave.then)}>Выйти без сохранения</button>
          </div>
        </section>}

        <div className="ce-main" hidden={Boolean(leave)}>
          <header className="ce-head">
            <span className="ce-head-icon" aria-hidden="true"><UserRoundPen size={22} /></span>
            <div className="ce-head-text">
              <span className="ce-kicker">Правка карточки · #{customer.id}</span>
              <h2 id={`${uid}-title`}>{title}</h2>
              <p>{phoneLine}</p>
            </div>
            <button ref={closeRef} type="button" className="ce-close" aria-label="Закрыть окно правки" title="Закрыть · Esc" onClick={() => requestClose()}>
              <X size={20} aria-hidden="true" /></button>
          </header>

          <div className="ce-tabs" role="tablist" aria-label="Что правим" onKeyDown={onTabKey}>
            <button type="button" role="tab" id={`${uid}-tab-customer`} aria-selected={tab === "customer"} aria-controls={`${uid}-panel-customer`}
              tabIndex={tab === "customer" ? 0 : -1} className="ce-tab" onClick={() => switchTab("customer")}>
              <UserRound size={16} aria-hidden="true" /> Клиент
              {customerDirty && <><span className="ce-dot" aria-hidden="true" /><span className="ce-sr"> — есть несохранённые правки</span></>}
            </button>
            <button type="button" role="tab" id={`${uid}-tab-vehicles`} aria-selected={tab === "vehicles"} aria-controls={`${uid}-panel-vehicles`}
              tabIndex={tab === "vehicles" ? 0 : -1} className="ce-tab" onClick={() => switchTab("vehicles")}>
              <CarFront size={16} aria-hidden="true" /> Машины{vehicleCount ? ` · ${vehicleCount}` : ""}
              {vehiclesDirty && <><span className="ce-dot" aria-hidden="true" /><span className="ce-sr"> — есть несохранённые правки</span></>}
            </button>
          </div>

          <div className="ce-body">
            {phase === "loading" && <div className="ce-state" role="status"><LoaderCircle size={22} className="ce-spin" aria-hidden="true" /> Открываем карточку…</div>}
            {phase === "failed" && <div className="ce-state is-failed" role="alert">
              <AlertTriangle size={22} aria-hidden="true" />
              <p>{loadError}</p>
              <button type="button" className="ce-btn" onClick={() => { setPhase("loading"); setLoadError(""); void load("initial"); }}>
                <RefreshCw size={16} aria-hidden="true" /> Повторить</button>
            </div>}
            {phase === "ready" && <>
              {customerPanel}
              <div className="ce-panel" role="tabpanel" id={`${uid}-panel-vehicles`} aria-labelledby={`${uid}-tab-vehicles`} hidden={tab !== "vehicles"}>
                {refreshNote && <div className="ce-note is-error" role="alert"><AlertTriangle size={16} aria-hidden="true" /><div><p>{refreshNote}</p></div></div>}
                <p className="ce-muted"><Gauge size={14} aria-hidden="true" /> Пробег правится кнопкой «Исправить пробег» — с причиной для журнала и пересчётом напоминаний.</p>
                {vehicleSections.length === 0
                  ? <p className="ce-empty">Машин в карточке нет — их заводят в «Новом заказе».</p>
                  : vehicleSections.map(renderVehicle)}
              </div>
            </>}
          </div>
        </div>
      </div>
    </dialog>
  );
}

type FieldInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className">;

/**
 * Поле с подписью. Изменённое поле подсвечено и показывает, что было:
 * менеджер видит правку до сохранения, как её потом увидит журнал.
 */
function Field({ label, value, onChange, was, error, hint, warn, wide, inputProps }: {
  label: string; value: string; onChange: (value: string) => void;
  was?: string; error?: string; hint?: string; warn?: string; wide?: boolean; inputProps?: FieldInputProps;
}) {
  const id = useId();
  const note = error || warn || hint;
  const describedBy = [was !== undefined ? `${id}-was` : "", note ? `${id}-note` : ""].filter(Boolean).join(" ") || undefined;
  return <label className={`ce-field${wide ? " is-wide" : ""}${was !== undefined ? " is-changed" : ""}${error ? " is-invalid" : ""}`}>
    <span>{label}</span>
    <input {...inputProps} value={value} onChange={(event) => onChange(event.target.value)}
      aria-invalid={error ? true : undefined} aria-describedby={describedBy} />
    {was !== undefined && <small id={`${id}-was`} className="ce-was">было: {was || "пусто"}</small>}
    {note && <small id={`${id}-note`} className={error ? "is-error" : warn ? "is-warn" : undefined}>{note}</small>}
  </label>;
}

function FeedbackBox({ feedback }: { feedback: Feedback }) {
  const ok = feedback.tone === "ok";
  return <>
    <div className={`ce-note ${ok ? "is-ok" : "is-error"}`} role={ok ? "status" : "alert"}>
      {ok ? <CircleCheck size={16} aria-hidden="true" /> : <AlertTriangle size={16} aria-hidden="true" />}
      <div>
        <p>{feedback.text}</p>
        {feedback.conflict?.label && feedback.conflict.label !== feedback.text && <p className="ce-note-strong">{feedback.conflict.label}</p>}
      </div>
    </div>
    {Boolean(feedback.warnings?.length) && <div className="ce-note is-warn" role="status">
      <Info size={16} aria-hidden="true" />
      <div>
        <p className="ce-note-strong">Сохранено, но проверьте:</p>
        <ul>{feedback.warnings!.map((warning) => <li key={warning}>{warning}</li>)}</ul>
      </div>
    </div>}
  </>;
}
