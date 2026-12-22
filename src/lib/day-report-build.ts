/**
 * Сборка отчёта «День по операциям» из сырых строк дня (loadDayLog).
 *
 * Чистая функция: без базы и без server-only — её гоняют тесты на данных,
 * снятых с боевого дня, а экран владельца получает уже готовый DayReport.
 *
 * Главное, что здесь решается:
 * - журнал (audit_events) пишет коды вроде storage_order_sold — владельцу нужны
 *   фразы «Продажа СТО: …, 6,5 л» с деньгами и машиной;
 * - одно и то же событие видно в двух местах (продажа — и в журнале, и в
 *   oil_sales; заказ — и в журнале, и в service_jobs). В ленту оно попадает
 *   один раз: деньги и машина берутся из таблицы, кто сделал — из журнала;
 * - планировщик пишет одинаковые строки каждые 15 минут. Они сворачиваются в
 *   одну строку «12:45–20:45, 33 раза», иначе лента дня — это 33 одинаковых сбоя;
 * - «На что посмотреть» строится только по фактам этого дня, без догадок.
 */
import type { DayActorKind, DayEvent, DayFlag, DayMoney, DayPerson, DayReport, DayTile } from "@/lib/day-report";
import type {
  DayAuditRow, DayJobItemRow, DayJobRow, DayLogRaw, DayOilSaleRow, DayPartSaleRow, DayRefundRow, DayShiftRow, DaySlice,
} from "@/lib/day-log.server";

const ALMATY_OFFSET_MS = 5 * 60 * 60_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ─── Время, деньги, слова ────────────────────────────────────────────────────

/**
 * Время из базы — к ISO UTC. Postgres отдаёт Date, SQLite — строку
 * CURRENT_TIMESTAMP «2026-09-29 10:13:22» без пояса (это UTC). Без явного «Z»
 * такую строку Date разобрал бы как местное время сервера.
 */
export function isoTime(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2} \d/.test(text)) text = text.replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text += "Z";
  else if (/[+-]\d{2}$/.test(text)) text += ":00";
  const parsed = new Date(text);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function msOf(value: unknown): number | null {
  const iso = isoTime(value);
  return iso ? Date.parse(iso) : null;
}

/** «15:13» по Алматы. */
export function almatyClock(value: unknown): string {
  const ms = msOf(value);
  return ms === null ? "" : new Date(ms + ALMATY_OFFSET_MS).toISOString().slice(11, 16);
}

function almatyDate(value: unknown): string {
  const ms = msOf(value);
  if (ms === null) return "";
  const iso = new Date(ms + ALMATY_OFFSET_MS).toISOString();
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
}

function almatyDay(ms: number) {
  return new Date(ms + ALMATY_OFFSET_MS).toISOString().slice(0, 10);
}

// Копейки видны: «16 022,5 ₸» — долг СТО считают до тиына, округлять его нельзя.
const tengeFormat = new Intl.NumberFormat("ru-KZ", { maximumFractionDigits: 2 });
const litersFormat = new Intl.NumberFormat("ru-KZ", { maximumFractionDigits: 2 });

function tenge(tiyn: number) {
  return tengeFormat.format(Math.abs(tiyn) / 100);
}

function moneyText(tiyn: number) {
  return `${tiyn < 0 ? "−" : ""}${tenge(tiyn)} ₸`;
}

function liters(ml: number) {
  return `${litersFormat.format(ml / 1000)} л`;
}

export function plural(count: number, one: string, few: string, many: string) {
  const tens = Math.abs(count) % 100;
  const units = tens % 10;
  if (tens > 10 && tens < 20) return many;
  if (units > 1 && units < 5) return few;
  if (units === 1) return one;
  return many;
}

const times = (count: number) => `${count} ${plural(count, "раз", "раза", "раз")}`;

const WORDS_MASCULINE = ["ноль", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять", "десять"];
const WORDS_FEMININE = ["ноль", "одна", "две", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять", "десять"];

function countWord(count: number, feminine = false) {
  const words = feminine ? WORDS_FEMININE : WORDS_MASCULINE;
  return count >= 0 && count < words.length ? words[count] : String(count);
}

function capitalize(text: string) {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/** «8 секунд», «12 минут», «3 ч 20 мин». */
export function spanText(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} ${plural(seconds, "секунду", "секунды", "секунд")}`;
  // Вниз, а не к ближайшему: 3 ч 20 мин 33 с — это «3 ч 20 мин», как на часах.
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${plural(minutes, "минуту", "минуты", "минут")}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} ч ${rest} мин` : `${hours} ч`;
}

/** «пробег 181 000 км» — механик пишет его при закрытии заказа. */
function mileageText(value: unknown) {
  const km = Number(value);
  return Number.isFinite(km) && km > 0 ? `пробег ${km.toLocaleString("ru-KZ")} км` : null;
}

const METHOD_LABEL: Record<string, string> = { kaspi: "Kaspi", cash: "наличные", card: "карта", transfer: "перевод", other: "другое" };
const methodLabel = (method: unknown) => METHOD_LABEL[String(method ?? "")] ?? (method ? String(method) : "");

const SCOPE_LABEL: Record<string, string> = {
  engine: "замена масла двигателя",
  transmission: "замена масла коробки",
  both: "двигатель и коробка",
  filters: "только фильтры",
};

const SYSTEM_LABEL: Record<string, string> = { engine: "двигатель", transmission: "коробку" };

/** «ИВАНОВА АННА» → «Иванова Анна»: капс из техпаспорта кричит. */
function tidyName(value: unknown) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!text || text !== text.toUpperCase() || text === text.toLowerCase()) return text;
  return text.toLowerCase().split(" ").map((word) => word.split("-").map(capitalize).join("-")).join(" ");
}

/** «TOYOTA» → «Toyota», но «BMW» и «RAV4» остаются как есть. */
function tidyMake(value: unknown) {
  const text = String(value ?? "").trim();
  return text.length > 3 && /^[A-Z -]+$/.test(text) ? tidyName(text) : text;
}

/** Название масла без хвоста после «;» и без лишней длины. */
function shortProduct(value: unknown) {
  const text = String(value ?? "").split(";")[0].trim().replace(/\s+/g, " ");
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

const str = (value: unknown) => (value === null || value === undefined ? "" : String(value));
const num = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const optionalNumber = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number.isFinite(Number(value)) ? Number(value) : null);
const truthy = (value: unknown) => value === true || value === 1 || value === "1" || value === "true" || value === "t";

function rowsOf<T>(slice: DaySlice<T> | undefined): T[] {
  return Array.isArray(slice) ? slice : [];
}

function detailsOf(row: DayAuditRow): Record<string, unknown> {
  return row.details && typeof row.details === "object" && !Array.isArray(row.details) ? row.details as Record<string, unknown> : {};
}

function joinParts(parts: Array<string | null | undefined | false>, separator = " · ") {
  const text = parts.filter((part): part is string => Boolean(part && String(part).trim())).join(separator);
  return text || null;
}

function shortError(value: unknown) {
  const text = str(value).replace(/\s+/g, " ").trim();
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

// ─── Кто сделал ──────────────────────────────────────────────────────────────

type Actor = { kind: DayActorKind; name: string | null };

const actorKey = (actor: Actor) => `${actor.kind}:${actor.name ?? ""}`;
const SYSTEM: Actor = { kind: "system", name: null };
const KIND_RANK: Record<DayActorKind, number> = { manager: 0, mechanic: 1, owner: 2, system: 3 };
const KIND_LABEL: Record<DayActorKind, string> = { manager: "Менеджер", mechanic: "Механик", owner: "Владелец", system: "Система" };

function personName(actor: Actor) {
  return actor.name ? `${KIND_LABEL[actor.kind]} ${actor.name}` : KIND_LABEL[actor.kind];
}

type People = {
  managers: Map<string, string>;
  employees: Map<string, { name: string; role: string }>;
};

function resolveActor(people: People, type: unknown, id: unknown): Actor {
  const kind = str(type).trim().toLowerCase();
  const key = str(id).trim();
  if (kind === "manager") {
    const name = people.managers.get(key) ?? null;
    // «Менеджер Менеджер точки» — не имя: у стойки часто одна общая учётка.
    return { kind: "manager", name: name && !/^(менеджер|manager)(\s|$)/i.test(name.trim()) ? name.trim() : null };
  }
  if (kind === "owner") return { kind: "owner", name: null };
  if (kind === "employee" || kind === "mechanic") {
    const employee = people.employees.get(key);
    if (employee?.role === "owner") return { kind: "owner", name: null };
    return { kind: "mechanic", name: employee?.name?.trim() || null };
  }
  // Склад пишет «storage» с продавцом вида «owner:owner» / «employee:13».
  if (kind === "storage") return actorFromSoldBy(people, key) ?? SYSTEM;
  return SYSTEM;
}

/** Кто продал: «owner:owner», «manager:manager», «employee:13», «механик», «долг записан владельцем…». */
function actorFromSoldBy(people: People, soldBy: unknown): Actor | null {
  const text = str(soldBy).trim();
  if (!text) return null;
  const tagged = text.match(/^(owner|manager|employee|mechanic)(?::(.*))?$/i);
  if (tagged) return resolveActor(people, tagged[1], tagged[2] ?? tagged[1]);
  if (/^менеджер/i.test(text)) return { kind: "manager", name: null };
  if (/^механик/i.test(text)) return { kind: "mechanic", name: null };
  if (/владел/i.test(text)) return { kind: "owner", name: null };
  return null;
}

const isClientActor = (type: unknown) => ["customer", "client"].includes(str(type).toLowerCase());

// ─── Словарь действий журнала ────────────────────────────────────────────────

type AuditContext = {
  row: DayAuditRow;
  d: Record<string, unknown>;
  job: DayJobRow | null;
  /** «RAV4 (NNN-MUMIQFEP)» или код/номер из журнала. */
  jobRef: string;
  actor: Actor;
  buyerName: (id: unknown) => string;
  employeeName: (id: unknown) => string;
};

type Tone = DayEvent["tone"];

export type DayActionSpec = {
  /** Фраза для ленты. Функция — когда в неё входит машина, сумма, имя. */
  title: string | ((ctx: AuditContext) => string);
  /** Кто это делает, если по actor_type понять нельзя. */
  role: DayActorKind;
  tone?: Tone;
  /** Всегда «Система»: отправку WhatsApp делает сервис, а не человек. */
  systemActor?: boolean;
  detail?: (ctx: AuditContext) => string | null;
  money?: (ctx: AuditContext) => DayMoney | null;
  /** Счётчик WhatsApp: ушло или сбой, и как назвать сообщение во флаге. */
  whatsapp?: { outcome: "sent" | "failed"; label: string };
  /** Служебная запись, человеку не нужна (кэш подбора фильтров). */
  hidden?: boolean;
};

const refundMoney = (amountTiyn: number, method?: unknown): DayMoney => ({
  amountTiyn: -Math.abs(amountTiyn),
  label: joinParts([`${moneyText(-Math.abs(amountTiyn))} возврат`, methodLabel(method)], " ") ?? "",
  tone: "refund",
});

const paidMoney = (amountTiyn: number, suffix: string): DayMoney => ({
  amountTiyn, label: joinParts([moneyText(amountTiyn), suffix], " ") ?? moneyText(amountTiyn), tone: "paid",
});

const debtMoney = (amountTiyn: number): DayMoney => ({ amountTiyn, label: `${moneyText(amountTiyn)} долг`, tone: "debt" });

const reasonDetail = (ctx: AuditContext) => joinParts([str(ctx.d.reason) && `причина: ${str(ctx.d.reason)}`]);

/**
 * «ФИО: Иван → Иван Петров; Телефон: … → …» — правка карточки клиента или
 * машины. Владелец видит, что именно поменяли, а не только «изменил».
 */
function changesDetail(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const shown = (part: unknown) => str(part).trim() || "—";
  const parts = value.slice(0, 5).map((change) => {
    const row = (change ?? {}) as Record<string, unknown>;
    return str(row.label) ? `${str(row.label)}: ${shown(row.from)} → ${shown(row.to)}` : null;
  });
  if (value.length > 5) parts.push(`и ещё ${value.length - 5}`);
  return joinParts(parts, "; ");
}
const errorDetail = (ctx: AuditContext) => (str(ctx.d.error) ? `ошибка: ${shortError(ctx.d.error)}` : null);
const containerDetail = (ctx: AuditContext) => joinParts([
  str(ctx.d.code) && `тара ${str(ctx.d.code)}`,
  str(ctx.d.product) && shortProduct(ctx.d.product),
  ctx.d.fromMl !== undefined && ctx.d.toMl !== undefined && `${liters(num(ctx.d.fromMl))} → ${liters(num(ctx.d.toMl))}`,
  str(ctx.d.reason) && `причина: ${str(ctx.d.reason)}`,
]);

/** Код заказа у складской записи: jobCode, orderCode или reference («job:45» — заказ по id). */
function warehouseRef(c: AuditContext) {
  if (c.job) return c.job.code;
  const text = str(c.d.jobCode || c.d.orderCode || c.d.reference).trim();
  const byId = /^job:(\d+)$/.exec(text);
  return byId ? `№${byId[1]}` : text;
}

function whatsappPair(label: string, sentTitle: string, failedTitle: string, extra: Partial<DayActionSpec> = {}): Record<"sent" | "failed", DayActionSpec> {
  return {
    sent: { title: sentTitle, role: "system", tone: "system", systemActor: true, whatsapp: { outcome: "sent", label }, ...extra },
    failed: { title: failedTitle, role: "system", tone: "error", systemActor: true, whatsapp: { outcome: "failed", label }, detail: errorDetail, ...extra },
  };
}

const intakeWa = whatsappPair("сообщение клиенту о приёмке", "WhatsApp клиенту о приёмке — ушло", "WhatsApp клиенту о приёмке — не ушло");
const completionWa = whatsappPair("сообщение клиенту о готовности машины", "WhatsApp клиенту «машина готова» — ушло", "WhatsApp клиенту «машина готова» — не ушло");
const digestWa = whatsappPair("вечерняя сводка владельцу", "Вечерняя сводка владельцу — ушла", "Вечерняя сводка владельцу — не ушла");
const lowStockWa = whatsappPair("предупреждение о заканчивающемся масле",
  "Предупреждение «масло заканчивается» в WhatsApp — ушло", "Предупреждение «масло заканчивается» в WhatsApp — не ушло");
const lowRatingWa = whatsappPair("владельцу о низкой оценке клиента", "Владельцу о низкой оценке клиента — ушло", "Владельцу о низкой оценке клиента — не ушло");
const reminderWa = whatsappPair("напоминание клиенту о замене", "Напоминание клиенту о замене масла — ушло", "Напоминание клиенту о замене масла — не ушло");
const testWa = whatsappPair("проверочное сообщение", "Проверил WhatsApp: сообщение ушло", "Проверил WhatsApp: сообщение не ушло",
  { systemActor: false, role: "owner" });

/**
 * Все действия, которые код пишет в журнал (функцией audit и прямой вставкой в audit_events).
 * Тест сверяет словарь с исходниками: новое действие без фразы здесь — красный тест.
 */
export const DAY_ACTIONS: Record<string, DayActionSpec> = {
  // Заказы и QR
  service_job_created: { title: (c) => `Принял машину и оформил заказ ${c.job?.code ?? c.jobRef}`, role: "manager" },
  manager_job_completed: { title: (c) => `Закрыл заказ ${c.jobRef}`, role: "mechanic" },
  manager_job_partially_completed: { title: (c) => `Закрыл часть работ по заказу ${c.jobRef}`, role: "mechanic",
    detail: (c) => (Array.isArray(c.d.pendingItems) && c.d.pendingItems.length ? `осталось позиций: ${c.d.pendingItems.length}` : null) },
  service_completed: { title: (c) => `Закрыл заказ №${c.row.entityId} (старый поток)`, role: "mechanic" },
  manager_job_token_consumed: { title: (c) => `Взял заказ ${c.jobRef} по QR-коду`, role: "mechanic" },
  manager_job_token_resumed: { title: (c) => `Вернулся к заказу ${c.jobRef} по QR-коду`, role: "mechanic" },
  service_token_consumed: { title: (c) => `Отсканировал QR заказа №${c.row.entityId}`, role: "mechanic" },
  service_token_resumed: { title: (c) => `Вернулся к заказу №${c.row.entityId} по QR-коду`, role: "mechanic" },
  job_token_reissued: { title: (c) => `Перевыпустил QR-код заказа ${c.jobRef}`, role: "manager" },
  job_token_revoked: { title: (c) => `Отозвал QR-код заказа ${c.jobRef}`, role: "manager",
    detail: (c) => (truthy(c.d.returnedToQueue) ? "заказ вернулся в очередь" : null) },
  job_mechanic_assigned: {
    title: (c) => `Поставил на заказ ${c.jobRef} механика${c.employeeName(c.d.toMechanicId) ? ` ${c.employeeName(c.d.toMechanicId)}` : ""}`, role: "manager",
    detail: (c) => joinParts([
      optionalNumber(c.d.fromMechanicId) !== null && `был ${c.employeeName(c.d.fromMechanicId) || "другой механик"}`,
      str(c.d.reason) && `комментарий: ${str(c.d.reason)}`,
    ]),
  },
  vehicle_opened_by_permanent_token: { title: "Открыл карточку машины по постоянному QR", role: "mechanic" },
  job_cancelled: { title: (c) => `Отменил заказ ${c.jobRef}`, role: "manager", tone: "warning", detail: reasonDetail },
  job_cancelled_refund: { title: (c) => `Вернул деньги при отмене заказа ${c.jobRef}`, role: "manager", tone: "warning",
    detail: reasonDetail, money: (c) => refundMoney(num(c.d.amountTiyn), c.d.method) },
  payment_refunded: { title: (c) => `Вернул деньги клиенту по заказу ${c.jobRef}`, role: "manager", tone: "warning",
    detail: reasonDetail, money: (c) => refundMoney(num(c.d.amountTiyn), c.d.method) },
  payment_corrected: {
    title: (c) => `Исправил оплату заказа ${c.jobRef}`, role: "manager", tone: "warning",
    detail: (c) => joinParts([`${moneyText(num(c.d.fromTiyn))} → ${moneyText(num(c.d.toTiyn))}`, methodLabel(c.d.method), str(c.d.reason) && `причина: ${str(c.d.reason)}`]),
    // Уменьшили сумму — клиенту вернули разницу; увеличили — доплата, не возврат.
    money: (c) => ({
      amountTiyn: num(c.d.toTiyn) - num(c.d.fromTiyn),
      label: `${moneyText(num(c.d.toTiyn))} вместо ${moneyText(num(c.d.fromTiyn))}`,
      tone: num(c.d.toTiyn) < num(c.d.fromTiyn) ? "refund" : "paid",
    }),
  },
  job_item_cancelled: { title: (c) => `Снял из заказа ${c.jobRef} ${SYSTEM_LABEL[str(c.d.system)] ?? "позицию"}`, role: "manager", tone: "warning", detail: reasonDetail },
  job_item_cancelled_last: { title: (c) => `Заказ ${c.jobRef} закрыт после снятия последней позиции`, role: "manager" },
  service_job_services_added: { title: (c) => `Добавил услуги в заказ ${c.jobRef}`, role: "manager" },
  service_job_service_removed: { title: (c) => `Убрал услугу из заказа ${c.jobRef}`, role: "manager" },
  job_inspection_saved: { title: (c) => `Записал осмотр машины по заказу ${c.jobRef}`, role: "mechanic" },
  inspection_recommendation_handled: { title: (c) => `Отметил рекомендацию по осмотру (${c.jobRef})`, role: "manager" },
  job_rating_submitted: { title: (c) => `Клиент оценил заказ ${c.jobRef}`, role: "system",
    detail: (c) => joinParts([c.d.score !== undefined && `оценка ${num(c.d.score)} из 5`, str(c.d.comment) && `«${shortError(c.d.comment)}»`]) },
  job_rating_updated: { title: (c) => `Клиент изменил оценку заказа ${c.jobRef}`, role: "system",
    detail: (c) => joinParts([c.d.previousScore !== undefined && c.d.previousScore !== null && `было ${num(c.d.previousScore)}`, c.d.score !== undefined && `стало ${num(c.d.score)} из 5`]) },
  workshop_oil_debt_backfilled: { title: (c) => `Записал долг СТО за масло по заказу ${c.jobRef}`, role: "owner",
    detail: (c) => joinParts([str(c.d.workshopName) && `СТО «${str(c.d.workshopName)}»`, c.d.volumeMl !== undefined && liters(num(c.d.volumeMl))]),
    money: (c) => debtMoney(num(c.d.amountTiyn)) },
  development_test_token_created: { title: "Создан тестовый QR (разработка)", role: "system" },

  // WhatsApp и уведомления
  whatsapp_intake_sent: intakeWa.sent,
  whatsapp_intake_failed: intakeWa.failed,
  whatsapp_completion_sent: completionWa.sent,
  whatsapp_completion_failed: completionWa.failed,
  daily_digest_sent: digestWa.sent,
  daily_digest_failed: digestWa.failed,
  low_stock_alert_sent: lowStockWa.sent,
  low_stock_alert_failed: lowStockWa.failed,
  low_rating_alert_sent: lowRatingWa.sent,
  low_rating_alert_failed: lowRatingWa.failed,
  whatsapp_reminder_sent: reminderWa.sent,
  whatsapp_reminder_failed: reminderWa.failed,
  whatsapp_reminder_unconfirmed: { ...reminderWa.failed, title: "Напоминание клиенту о замене — доставка не подтверждена" },
  whatsapp_reminder_unsendable: { ...reminderWa.failed, title: "Напоминание клиенту о замене — номер не принимает WhatsApp" },
  whatsapp_test_sent: testWa.sent,
  whatsapp_test_failed: testWa.failed,
  whatsapp_reminders_ready: { title: "Напоминания о замене поставлены в очередь", role: "system", tone: "system",
    detail: (c) => (c.d.count !== undefined ? `${num(c.d.count)} шт.` : null) },
  whatsapp_reminders_cancelled: { title: "Устаревшие напоминания сняты", role: "system", tone: "system" },
  customer_outreach_queued: { title: "Поставил рассылку клиентам в очередь", role: "owner",
    detail: (c) => (str(c.d.segment) ? `сегмент: ${str(c.d.segment)}` : null) },
  customer_outreach_sent: { title: "Рассылка клиентам", role: "owner",
    detail: (c) => joinParts([`ушло ${num(c.d.sent)}`, num(c.d.failed) > 0 && `не ушло ${num(c.d.failed)}`, num(c.d.skipped) > 0 && `пропущено ${num(c.d.skipped)}`]) },
  "client.invite": { title: "Отправил клиенту приглашение в приложение", role: "manager" },

  // Смены
  shift_opened: { title: "Открыл смену", role: "mechanic" },
  shift_closed: { title: "Закрыл смену", role: "mechanic" },
  shift_closed_overnight: { title: "Закрыта смена, провисевшая с прошлого дня", role: "mechanic", tone: "warning" },
  shift_closed_auto: { title: (c) => `Смена механика${c.employeeName(c.d.mechanicId) ? ` ${c.employeeName(c.d.mechanicId)}` : ""} закрыта автоматически`, role: "system", tone: "system" },
  shift_backfilled: { title: (c) => `Смена механика${c.employeeName(c.d.mechanicId) ? ` ${c.employeeName(c.d.mechanicId)}` : ""} записана задним числом`, role: "system", tone: "system" },

  // Склад и продажи
  storage_order_sold: { title: "Продажа со склада", role: "manager" },
  oil_sold: { title: "Продажа масла", role: "manager" },
  oil_sale_returned: { title: "Принял возврат масла", role: "manager", tone: "warning",
    detail: (c) => joinParts([c.d.volumeMl !== undefined && liters(num(c.d.volumeMl)), str(c.d.reason) && `причина: ${str(c.d.reason)}`]),
    money: (c) => refundMoney(num(c.d.amountTiyn)) },
  oil_sale_marked_paid: { title: "Отметил продажу оплаченной", role: "manager",
    detail: (c) => (c.d.workshopId ? `СТО «${c.buyerName(c.d.workshopId)}»` : null),
    money: (c) => paidMoney(num(c.d.amountTiyn), "оплачено") },
  oil_sale_marked_unpaid: { title: "Снял отметку об оплате продажи", role: "manager", tone: "warning",
    detail: (c) => (c.d.workshopId ? `СТО «${c.buyerName(c.d.workshopId)}»` : null) },
  // Списание долга СТО (storage.server writeOffSaleDebt): денег не было — сумма
  // только в подписи, в деньги дня она не идёт; литры в тару не возвращались.
  oil_sale_debt_written_off: { title: "Списал долг СТО за масло", role: "owner", tone: "warning",
    detail: (c) => joinParts([
      c.d.workshopId ? `СТО «${c.buyerName(c.d.workshopId)}»` : null,
      c.d.volumeMl !== undefined && liters(num(c.d.volumeMl)),
      c.d.amountTiyn !== undefined && `долг ${moneyText(num(c.d.amountTiyn))} без оплаты`,
      str(c.d.reason) && `причина: ${str(c.d.reason)}`,
    ]) },
  // settleWorkshop отдаёт в журнал число погашенных продаж, а не их список.
  wholesale_settled: { title: (c) => `СТО «${c.buyerName(c.row.entityId)}» рассчиталось по долгу`, role: "owner",
    detail: (c) => {
      const sales = Array.isArray(c.d.sales) ? c.d.sales.length : num(c.d.sales);
      return joinParts([sales > 0 && `продаж: ${sales}`, methodLabel(c.d.paymentMethod)]);
    },
    money: (c) => paidMoney(num(c.d.settledTiyn), "получено") },
  wholesale_buyer_created: { title: (c) => `Добавил покупателя-СТО «${str(c.d.name)}»`, role: "owner",
    detail: (c) => (c.d.markupPercent !== undefined && c.d.markupPercent !== null ? `наценка ${num(c.d.markupPercent)} %` : null) },
  wholesale_buyer_updated: { title: (c) => `Изменил покупателя-СТО «${str(c.d.name)}»`, role: "owner",
    detail: (c) => (c.d.markupPercent !== undefined && c.d.markupPercent !== null ? `наценка ${num(c.d.markupPercent)} %` : null) },
  wholesale_buyer_deleted: { title: (c) => `Удалил покупателя-СТО «${str(c.d.name)}»`, role: "owner", tone: "warning" },
  warehouse_item_created: { title: "Завёл позицию на складе запчастей", role: "manager",
    detail: (c) => joinParts([str(c.d.name), str(c.d.sku)]) },
  warehouse_item_deleted: { title: "Удалил позицию со склада запчастей", role: "owner", tone: "warning",
    detail: (c) => joinParts([str(c.d.name), str(c.d.sku), num(c.d.quantity) ? `остаток был ${num(c.d.quantity)}` : ""]) },
  // Склад запчастей пишет в журнал sku, reference и note — имени детали там
  // нет, а код заказа лежит в reference (или «job:45» у услуг заказа).
  warehouse_stock_received: { title: "Приход запчастей на склад", role: "manager",
    detail: (c) => joinParts([str(c.d.name), str(c.d.sku), c.d.quantity !== undefined && `${num(c.d.quantity)} шт.`, warehouseRef(c) && `основание: ${warehouseRef(c)}`]) },
  warehouse_stock_sold: { title: (c) => (warehouseRef(c) ? `Деталь со склада списана под заказ ${warehouseRef(c)}` : "Списание запчасти со склада"), role: "manager",
    detail: (c) => joinParts([str(c.d.name), str(c.d.sku), c.d.quantity !== undefined && `${num(c.d.quantity)} шт.`]) },
  warehouse_stock_adjusted: { title: "Поправил остаток запчасти", role: "owner", tone: "warning",
    detail: (c) => joinParts([str(c.d.name), str(c.d.sku),
      c.d.deltaQuantity !== undefined && `${num(c.d.deltaQuantity) > 0 ? "+" : ""}${litersFormat.format(num(c.d.deltaQuantity))} шт.`, str(c.d.note)]) },
  warehouse_item_priced: { title: "Поставил цену запчасти", role: "owner", detail: (c) => joinParts([str(c.d.name), str(c.d.sku)]) },
  warehouse_item_availability_changed: { title: "Изменил доступность запчасти", role: "owner", detail: (c) => joinParts([str(c.d.name), str(c.d.sku)]) },
  warehouse_item_cost_repriced: { title: "Пересчитал закупочную цену запчасти", role: "owner",
    detail: (c) => (c.d.fromTiyn !== undefined && c.d.toTiyn !== undefined ? `${moneyText(num(c.d.fromTiyn))} → ${moneyText(num(c.d.toTiyn))}` : null) },
  inventory_container_received: { title: "Принял тару на склад", role: "manager",
    detail: (c) => joinParts([str(c.d.code), shortProduct(c.d.productName ?? c.d.product), str(c.d.invoice) && `накладная ${str(c.d.invoice)}`]) },
  invoice_accepted: { title: "Принял накладную", role: "manager",
    detail: (c) => joinParts([str(c.d.supplier), str(c.d.documentNumber) && `№${str(c.d.documentNumber)}`, c.d.accepted !== undefined && `позиций: ${num(c.d.accepted)}`, num(c.d.failed) > 0 && `не принято: ${num(c.d.failed)}`]) },
  invoice_repriced: { title: "Пересчитал цены по накладной", role: "owner" },
  invoice_document_saved: { title: "Сохранил скан накладной", role: "manager",
    detail: (c) => joinParts([str(c.d.supplier), str(c.d.documentNumber) && `№${str(c.d.documentNumber)}`, c.d.source === "manual" && "прикреплена вручную"]) },
  invoice_document_topped_up: { title: "Дописал приход к скану накладной", role: "manager",
    detail: (c) => joinParts([str(c.d.supplier), str(c.d.documentNumber) && `№${str(c.d.documentNumber)}`]) },
  invoice_document_deleted: { title: "Удалил скан накладной", role: "owner", tone: "warning" },
  container_loss: { title: "Списал потерю масла из тары", role: "owner", tone: "warning", detail: containerDetail },
  container_adjustment: { title: "Поправил остаток тары", role: "owner", tone: "warning", detail: containerDetail },
  container_retail: { title: "Продал масло из тары в розницу", role: "owner", detail: containerDetail },
  container_status_changed: { title: "Изменил статус тары", role: "owner",
    detail: (c) => joinParts([str(c.d.code) && `тара ${str(c.d.code)}`, str(c.d.from) && str(c.d.to) && `${str(c.d.from)} → ${str(c.d.to)}`,
      num(c.d.writtenOffMl) > 0 && `списано ${liters(num(c.d.writtenOffMl))}`, str(c.d.reason) && `причина: ${str(c.d.reason)}`]) },
  container_deleted: { title: "Удалил тару", role: "owner", tone: "warning", detail: containerDetail },
  container_price_set: { title: "Поставил цену тары", role: "owner",
    detail: (c) => joinParts([str(c.d.code) && `тара ${str(c.d.code)}`, c.d.salePricePerLiterTiyn !== undefined && c.d.salePricePerLiterTiyn !== null && `${moneyText(num(c.d.salePricePerLiterTiyn))} за литр`]) },
  container_kind_changed: { title: "Изменил тип тары", role: "owner", detail: (c) => (str(c.d.kind) === "canister" ? "теперь канистра" : str(c.d.kind) === "drum" ? "теперь бочка" : null) },
  container_cost_repriced: { title: "Пересчитал закупочную цену тары", role: "owner" },
  supply_reconciled: { title: "Сверка прихода масла", role: "system", tone: "system" },
  catalog_oil_created: { title: "Добавил масло в каталог", role: "owner", detail: (c) => joinParts([shortProduct(c.d.name), str(c.d.viscosity)]) },
  oil_price_changed: { title: "Изменил цену масла", role: "owner", detail: (c) => joinParts([shortProduct(c.d.name), str(c.d.viscosity)]) },
  oil_catalog_synced: { title: "Обновил каталог масел", role: "owner" },
  catalog_products_merged: { title: "Объединил позиции каталога", role: "owner" },

  // Сотрудники и настройки
  mechanic_created: { title: (c) => `Добавил механика «${str(c.d.name)}»`, role: "owner" },
  mechanic_updated: { title: (c) => `Изменил данные механика${c.employeeName(c.row.entityId) ? ` «${c.employeeName(c.row.entityId)}»` : ""}`, role: "owner" },
  mechanic_deleted: { title: (c) => `Удалил механика${str(c.d.name) ? ` «${str(c.d.name)}»` : ""}`, role: "owner", tone: "warning",
    detail: (c) => `сотрудник №${c.row.entityId}` },
  payroll_paid: { title: (c) => `Выплатил зарплату${str(c.d.employeeName) ? ` «${str(c.d.employeeName)}»` : ""}`, role: "owner",
    detail: (c) => (c.d.jobs !== undefined ? `работ: ${num(c.d.jobs)}` : null),
    money: (c) => ({ amountTiyn: -num(c.d.amountTiyn), label: `${moneyText(num(c.d.amountTiyn))} зарплата`, tone: "neutral" }) },
  settings_updated: { title: "Изменил настройки", role: "owner" },
  extra_service_prices_updated: { title: "Изменил цены дополнительных услуг", role: "owner" },
  "maintenance.cleanup": { title: "Чистка базы", role: "system", tone: "system", detail: (c) => (c.d.removed !== undefined ? `удалено записей: ${num(c.d.removed)}` : null) },
  abandoned_orders_cancelled: { title: "Брошенные заказы старого потока закрыты", role: "system", tone: "system" },

  // Клиенты и машины
  customer_contact_updated: { title: "Изменил контакт клиента", role: "manager" },
  customer_updated: { title: (c) => `Изменил карточку клиента${str(c.d.name) ? ` «${str(c.d.name)}»` : ""}`, role: "manager",
    detail: (c) => changesDetail(c.d.changes) },
  // Отметка СТО меняет цену масла клиенту (по закупке, без маржи) и задним
  // числом — его историю в сводке владельца: среди обычных правок её не пропустить.
  customer_workshop_changed: { title: (c) => `Изменил отметку «клиент от СТО»${str(c.d.name) ? ` у «${str(c.d.name)}»` : ""}`, role: "manager", tone: "warning",
    detail: (c) => joinParts([changesDetail(c.d.changes), str(c.d.openJobCode) && `открыт заказ ${str(c.d.openJobCode)} — цена в нём по прежней отметке`]) },
  vehicle_updated: { title: (c) => `Изменил данные машины${str(c.d.plate) ? ` ${str(c.d.plate)}` : ""}`, role: "manager",
    detail: (c) => joinParts([changesDetail(c.d.changes), c.d.overDocument === true && "вручную поверх скана техпаспорта"]) },
  customers_merged: { title: "Объединил карточки клиентов", role: "owner",
    detail: (c) => joinParts([str(c.d.mergedName) && str(c.d.keepName) && `«${str(c.d.mergedName)}» → «${str(c.d.keepName)}»`]) },
  customers_merge_undone: { title: "Отменил объединение карточек клиентов", role: "owner", detail: (c) => (str(c.d.name) ? `«${str(c.d.name)}»` : null) },
  customer_deleted: { title: "Удалил клиента", role: "owner", tone: "warning" },
  client_link_reissued: { title: "Перевыпустил клиенту ссылку на приложение", role: "manager" },
  client_password_reset: { title: "Сбросил пароль клиенту", role: "manager" },
  client_login_changed: { title: (c) => `Сменил логин клиенту${str(c.d.to) ? ` на «${str(c.d.to)}»` : ""}`, role: "manager",
    detail: (c) => (str(c.d.from) ? `был «${str(c.d.from)}»` : null) },
  client_account_registered: { title: "Клиент зарегистрировался в приложении", role: "system" },
  client_sessions_revoked: { title: "Клиент вышел из приложения", role: "system" },
  client_vehicle_attached: { title: "Клиент добавил машину в приложении", role: "system" },
  client_vehicle_released: { title: "Клиент убрал машину из приложения", role: "system" },
  client_mileage_reported: { title: "Клиент сообщил пробег", role: "system",
    detail: (c) => (c.d.mileageKm !== undefined ? `${num(c.d.mileageKm).toLocaleString("ru-KZ")} км` : null) },
  password_reset_requested: { title: "Клиент запросил сброс пароля", role: "system" },
  password_reset_completed: { title: "Клиент сменил пароль", role: "system" },
  // Старому кабинету без логина его придумали: сам клиент после входа по коду
  // или менеджер при сбросе пароля.
  client_login_set: { title: (c) => `Кабинету клиента задан логин${str(c.d.login) ? ` «${str(c.d.login)}»` : ""}`, role: "system" },
  vehicle_vin_attached: { title: "Дописал VIN машине", role: "manager", detail: (c) => joinParts([str(c.d.plate), str(c.d.toVin)]) },
  vehicle_reclaimed: { title: "Переоформил машину на другого клиента", role: "manager" },
  vehicle_transferred: { title: "Передал машину другому владельцу", role: "manager" },
  vehicle_registered: { title: "Клиент зарегистрировал машину", role: "system" },
  workshop_client_registered: { title: "Записал клиента СТО", role: "manager" },
  mileage_corrected: {
    title: (c) => `Исправил пробег${str(c.d.plate) ? ` ${str(c.d.plate)}` : ""}`, role: "manager", tone: "warning",
    detail: (c) => joinParts([`${num(c.d.from).toLocaleString("ru-KZ")} → ${num(c.d.to).toLocaleString("ru-KZ")} км`, str(c.d.reason) && `причина: ${str(c.d.reason)}`]),
  },
  booking_created: { title: "Запись на сервис", role: "manager" },
  booking_requested: { title: "Запись ждёт подтверждения", role: "manager" },
  booking_confirmed: { title: "Подтвердил запись на сервис", role: "manager" },
  booking_cancelled: { title: "Отменил запись на сервис", role: "manager" },
  booking_done: { title: "Запись на сервис выполнена", role: "manager" },
  receipt_verified: { title: "Клиент прислал чек — проверен", role: "system" },
  receipt_rejected: { title: "Чек клиента отклонён", role: "system", tone: "warning" },
  receipt_duplicate: { title: "Клиент прислал уже проверенный чек", role: "system", tone: "warning" },

  // Служебное
  cache_filter_fitment: { title: "Кэш подбора фильтров", role: "system", hidden: true },
};

// ─── Черновики событий ───────────────────────────────────────────────────────

type Draft = {
  ms: number;
  seq: number;
  actor: Actor;
  title: string;
  detail: string | null;
  money: DayMoney | null;
  tone: Tone;
  ref: DayEvent["ref"];
  action: string;
  jobId: number | null;
  entity: string;
  /** Как сворачивать повторы: системные — по коду за часы, людские — очередью за минуты. */
  collapse: { key: string; windowMs: number; mode: "system" | "burst" } | null;
  whatsapp?: { outcome: "sent" | "failed"; label: string; error: string };
  /** Детали из журнала: имена, суммы — для флагов. */
  details?: Record<string, unknown>;
};

const SYSTEM_COLLAPSE_GAP = 2 * HOUR;
const BURST_COLLAPSE_GAP = 2 * MINUTE;

/**
 * Системные события сворачиваются только в пределах одной сущности: «WhatsApp
 * о приёмке не ушёл» по двум разным заказам — два разных клиента без
 * сообщения, и в одной строке второй потерялся бы вместе со своей ошибкой.
 * Исключение — пачки планировщика: напоминания уходят десятками за один
 * проход, и строка на каждое заслонила бы день. У них подробности всех
 * повторов собираются в одну строку (разные ошибки видны все).
 */
const BULK_SYSTEM_ACTIONS = new Set([
  "whatsapp_reminder_sent", "whatsapp_reminder_failed", "whatsapp_reminder_unconfirmed", "whatsapp_reminder_unsendable",
]);

/** Разные подробности свёрнутых повторов: «ошибки: нет связи; Not authorized». */
function mergeDetails(details: string[]) {
  const shown = details.slice(0, 3);
  const more = details.length > shown.length ? ` и ещё ${details.length - shown.length}` : "";
  if (details.every((detail) => detail.startsWith("ошибка: "))) {
    return `ошибки: ${shown.map((detail) => detail.slice("ошибка: ".length)).join("; ")}${more}`;
  }
  return `${shown.join("; ")}${more}`;
}

/** «, примерно каждые 15 минут», «, примерно раз в час». */
function everyText(medianMs: number) {
  const minutes = Math.round(medianMs / MINUTE);
  if (minutes < 1) return "";
  if (minutes === 1) return ", примерно каждую минуту";
  if (minutes < 60) return `, примерно каждые ${minutes} ${plural(minutes, "минуту", "минуты", "минут")}`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? ", примерно раз в час" : `, примерно раз в ${hours} ${plural(hours, "час", "часа", "часов")}`;
}

// Долг СТО за масло в работе (recordWorkshopOilDebt) всегда создаётся
// неоплаченным: так видно, каким он был в день записи, даже без журнала.
const WORKSHOP_DEBT_NOTE = /^Залито в работе/i;
// Сторнирующая пара исправления оплаты: у нового платежа в reference — id старого.
const CORRECTION_REFERENCE = /Исправление платежа #(\d+)/;

function carLabel(job: DayJobRow | null | undefined) {
  if (!job) return "";
  return [tidyMake(job.make), str(job.model).trim()].filter(Boolean).join(" ");
}

function shortCar(job: DayJobRow | null | undefined) {
  if (!job) return "";
  return str(job.model).trim() || tidyMake(job.make);
}

function jobRefOf(job: DayJobRow | null | undefined, fallback: string) {
  if (!job) return fallback;
  const car = shortCar(job);
  return car ? `${car} (${job.code})` : job.code;
}

// ─── Сборка ──────────────────────────────────────────────────────────────────

export function buildDayReport(raw: DayLogRaw): DayReport {
  const fromMs = msOf(raw.from) ?? 0;
  const toMs = msOf(raw.to) ?? fromMs + 24 * HOUR;
  const nowMs = msOf(raw.generatedAt) ?? toMs;
  const inDay = (ms: number | null): ms is number => ms !== null && ms >= fromMs && ms < toMs;
  // Нет лимита у среза (смены читаются целиком) — значит, и обрезать нечего.
  const limitOf = (key: string) => {
    const limit = raw.limits?.[key];
    return typeof limit === "number" && limit > 0 ? limit : Number.POSITIVE_INFINITY;
  };
  const isToday = almatyDay(nowMs) === raw.day;

  const people: People = {
    managers: new Map(rowsOf(raw.people?.managers).map((row) => [str(row.id), str(row.name)])),
    employees: new Map(rowsOf(raw.people?.employees).map((row) => [str(row.id), { name: str(row.name), role: str(row.role) }])),
  };
  const buyers = new Map(rowsOf(raw.buyers).map((row) => [str(row.id), str(row.name).trim()]));
  const buyerName = (id: unknown) => buyers.get(str(id)) || (id ? `№${str(id)}` : "");
  const employeeName = (id: unknown) => people.employees.get(str(id))?.name?.trim() ?? "";

  const audits = rowsOf(raw.audits).slice().sort((a, b) => num(a.id) - num(b.id));
  const jobs = rowsOf(raw.jobs);
  const jobsById = new Map(jobs.map((job) => [num(job.id), job]));
  const jobsByCode = new Map(jobs.map((job) => [str(job.code), job]));
  const itemsByJob = new Map<number, DayJobItemRow[]>();
  for (const item of rowsOf(raw.jobItems)) {
    const list = itemsByJob.get(num(item.jobId)) ?? [];
    list.push(item);
    itemsByJob.set(num(item.jobId), list);
  }
  const payments = rowsOf(raw.payments);
  const paymentsById = new Map(payments.map((payment) => [num(payment.id), payment]));
  const newCustomerIds = new Set(rowsOf(raw.customers).map((customer) => num(customer.id)));
  const shifts = rowsOf(raw.shifts);

  const drafts: Draft[] = [];
  let tableSeq = 1_000_000_000;
  const push = (draft: Omit<Draft, "seq"> & { seq?: number }) => {
    drafts.push({ ...draft, seq: draft.seq ?? (tableSeq += 1) });
  };

  // ── Факты из таблиц, к которым журнал добавляет «кто» ──
  type WithAudit<T> = { row: T; audit: DayAuditRow | null };
  const jobCreated = new Map<number, WithAudit<DayJobRow>>();
  const jobCompleted = new Map<number, WithAudit<DayJobRow>>();
  for (const job of jobs) {
    if (inDay(msOf(job.createdAt))) jobCreated.set(num(job.id), { row: job, audit: null });
    if (inDay(msOf(job.completedAt))) jobCompleted.set(num(job.id), { row: job, audit: null });
  }

  // audit — запись о самой продаже (кто и оплачено ли в момент продажи);
  // backfill — «долг СТО записан задним числом» за старый заказ.
  type SaleGroup = { key: string; oil: DayOilSaleRow[]; parts: DayPartSaleRow[]; audit: DayAuditRow | null; backfill: DayAuditRow | null };
  const saleGroups = new Map<string, SaleGroup>();
  const groupOfOilSale = new Map<number, SaleGroup>();
  const groupOfDebtJob = new Map<number, SaleGroup>();
  const saleReturns = new Map<string, { kind: "oil" | "part"; row: DayOilSaleRow | DayPartSaleRow; audit: DayAuditRow | null }>();
  for (const sale of rowsOf(raw.oilSales)) {
    if (inDay(msOf(sale.createdAt))) {
      const key = str(sale.orderCode).trim() || `oil:${sale.id}`;
      const group = saleGroups.get(key) ?? { key, oil: [], parts: [], audit: null, backfill: null };
      group.oil.push(sale);
      saleGroups.set(key, group);
      groupOfOilSale.set(num(sale.id), group);
      if (optionalNumber(sale.jobId) !== null && WORKSHOP_DEBT_NOTE.test(str(sale.note))) groupOfDebtJob.set(num(sale.jobId), group);
    }
    if (inDay(msOf(sale.returnedAt))) saleReturns.set(`oil:${sale.id}`, { kind: "oil", row: sale, audit: null });
  }
  for (const sale of rowsOf(raw.partSales)) {
    if (inDay(msOf(sale.createdAt))) {
      const key = str(sale.orderCode).trim() || `part:${sale.id}`;
      const group = saleGroups.get(key) ?? { key, oil: [], parts: [], audit: null, backfill: null };
      group.parts.push(sale);
      saleGroups.set(key, group);
    }
    if (inDay(msOf(sale.returnedAt))) saleReturns.set(`part:${sale.id}`, { kind: "part", row: sale, audit: null });
  }
  // Отметки «оплачено / не оплачено» и расчёты СТО за день: по ним строится
  // состояние продажи на конец дня, а не на момент открытия отчёта.
  const saleEvents: Array<{ ms: number; seq: number; kind: "paid" | "unpaid" | "settle"; id: number }> = [];

  const shiftOpened = new Map<number, WithAudit<DayShiftRow>>();
  const shiftClosed = new Map<number, WithAudit<DayShiftRow>>();
  for (const shift of shifts) {
    if (inDay(msOf(shift.startedAt))) shiftOpened.set(num(shift.id), { row: shift, audit: null });
    const endedMs = msOf(shift.endedAt);
    if (inDay(endedMs) && endedMs <= nowMs) shiftClosed.set(num(shift.id), { row: shift, audit: null });
  }

  const refunds = new Map<number, WithAudit<DayRefundRow>>();
  for (const refund of rowsOf(raw.refunds)) {
    if (inDay(msOf(refund.createdAt))) refunds.set(num(refund.id), { row: refund, audit: null });
  }
  const consumedPayments = new Set<number>();
  // Исправление оплаты — сторнирующая пара: старый платёж отменён, новый
  // получил дату старого. Старый — не «оплата отменена» в момент приёмки, а
  // часть исправления: в ленту отдельной строкой он не идёт.
  const correctedFrom = new Map<number, number>();
  for (const payment of payments) {
    const match = CORRECTION_REFERENCE.exec(str(payment.reference));
    if (!match) continue;
    correctedFrom.set(num(payment.id), Number(match[1]));
    consumedPayments.add(Number(match[1]));
  }
  let hiddenCount = 0;
  const unknownActions = new Map<string, number>();

  // ── Журнал ──
  for (const row of audits) {
    const ms = msOf(row.createdAt);
    if (!inDay(ms)) continue;
    const action = str(row.action);
    const d = detailsOf(row);
    const spec = DAY_ACTIONS[action];
    if (spec?.hidden) { hiddenCount += 1; continue; }

    const entityJob = row.entityType === "service_job" ? jobsById.get(num(row.entityId)) ?? null : null;
    // Склад запчастей пишет заказ в reference: код заказа или «job:45».
    const reference = str(d.reference).trim();
    const referenceById = /^job:(\d+)$/.exec(reference);
    const referenceJob = referenceById ? jobsById.get(Number(referenceById[1])) ?? null : reference ? jobsByCode.get(reference) ?? null : null;
    const job = entityJob ?? (str(d.jobCode) ? jobsByCode.get(str(d.jobCode)) ?? null : null) ?? referenceJob;

    // Слияние с таблицами: событие уже есть там, журнал добавляет исполнителя.
    if (action === "service_job_created" && entityJob && jobCreated.has(num(entityJob.id))) {
      jobCreated.get(num(entityJob.id))!.audit = row;
      continue;
    }
    if (action === "manager_job_completed" && entityJob && jobCompleted.has(num(entityJob.id))) {
      jobCompleted.get(num(entityJob.id))!.audit = row;
      continue;
    }
    if (action === "storage_order_sold" && str(d.orderCode) && saleGroups.has(str(d.orderCode))) {
      saleGroups.get(str(d.orderCode))!.audit = row;
      continue;
    }
    if (action === "oil_sold" && groupOfOilSale.has(num(row.entityId))) {
      const group = groupOfOilSale.get(num(row.entityId))!;
      group.audit = group.audit ?? row;
      continue;
    }
    if (action === "oil_sale_returned" && saleReturns.has(`oil:${row.entityId}`)) {
      saleReturns.get(`oil:${row.entityId}`)!.audit = row;
      continue;
    }
    if (action === "shift_opened" && shiftOpened.has(num(row.entityId))) {
      shiftOpened.get(num(row.entityId))!.audit = row;
      continue;
    }
    if (["shift_closed", "shift_closed_auto", "shift_closed_overnight"].includes(action) && shiftClosed.has(num(row.entityId))) {
      shiftClosed.get(num(row.entityId))!.audit = row;
      continue;
    }
    if ((action === "payment_refunded" || action === "job_cancelled_refund") && refunds.has(num(d.refundId))) {
      refunds.get(num(d.refundId))!.audit = row;
      continue;
    }
    // Проданную со склада деталь показывает сама продажа (storage_part_sales).
    // Склад пишет код заказа-наряда в reference, а не в orderCode.
    const saleCode = str(d.orderCode || d.reference).trim();
    if (action === "warehouse_stock_sold" && saleCode && saleGroups.has(saleCode)) continue;
    // Долг СТО задним числом: строку oil_sales с деньгами пишет та же
    // транзакция. В ленте это одно событие — деньги из таблицы, кто — отсюда.
    if (action === "workshop_oil_debt_backfilled" && groupOfDebtJob.has(num(row.entityId))) {
      const group = groupOfDebtJob.get(num(row.entityId))!;
      group.backfill = group.backfill ?? row;
      continue;
    }
    if (action === "payment_corrected") {
      if (d.toPaymentId !== undefined) consumedPayments.add(num(d.toPaymentId));
      if (d.fromPaymentId !== undefined) consumedPayments.add(num(d.fromPaymentId));
    }
    if (action === "oil_sale_marked_paid" || action === "oil_sale_marked_unpaid") {
      saleEvents.push({ ms, seq: num(row.id), kind: action === "oil_sale_marked_paid" ? "paid" : "unpaid", id: num(row.entityId) });
    }
    if (action === "wholesale_settled") saleEvents.push({ ms, seq: num(row.id), kind: "settle", id: num(row.entityId) });

    const clientActor = isClientActor(row.actorType);
    let actor = spec?.systemActor || clientActor ? SYSTEM : resolveActor(people, row.actorType, row.actorId);
    // Код actor_type, который словарь не знает, — берём роль по умолчанию.
    if (!spec?.systemActor && !clientActor && actor.kind === "system" && spec && spec.role !== "system"
      && !["system", "cron", "scheduler"].includes(str(row.actorType).toLowerCase())) {
      actor = { kind: spec.role, name: null };
    }
    const ctx: AuditContext = {
      row, d, job, actor, buyerName, employeeName,
      jobRef: jobRefOf(job, str(d.jobCode) || (row.entityType === "service_job" ? `№${row.entityId}` : "")),
    };
    if (!spec) unknownActions.set(action, (unknownActions.get(action) ?? 0) + 1);
    let title = spec ? (typeof spec.title === "function" ? spec.title(ctx) : spec.title) : `Действие: ${action}`;
    let detail = spec?.detail ? spec.detail(ctx) : null;
    let money = spec?.money ? spec.money(ctx) : null;
    if (money && !money.amountTiyn && money.tone !== "refund") money = null;
    let tone: Tone = spec?.tone ?? (actor.kind === "system" ? "system" : "normal");
    // Код для флагов: автоматический возврат детали и сошедшаяся сверка — не ручные правки.
    let kind = action;

    // Заказ из журнала без строки таблицы (срез заказов не прочитался).
    if (action === "service_job_created" || action === "manager_job_completed") {
      detail = joinParts([carLabel(job), job?.plate, action === "manager_job_completed" && mileageText(d.mileageKm), detail]);
    }
    // Отметка об оплате продажи этого же дня: деньги уже в строке продажи
    // («оплачено в 17:00»). Вторая денежная строка задвоила бы их в ленте.
    if ((action === "oil_sale_marked_paid" || action === "oil_sale_marked_unpaid") && groupOfOilSale.has(num(row.entityId))) {
      const sale = groupOfOilSale.get(num(row.entityId))!.oil.find((entry) => num(entry.id) === num(row.entityId));
      money = null;
      detail = joinParts([`продажа ${str(sale?.orderCode) || `№${row.entityId}`} от ${almatyClock(sale?.createdAt)}`, detail]);
    }
    // Отмена заказа и снятие услуги возвращают деталь на склад сами — это не
    // ручная правка остатка, и во флаг «ручные правки» она не идёт.
    if (action === "warehouse_stock_adjusted" && (str(d.via) === "job-cancel" || /^Возврат на склад/i.test(str(d.note)))) {
      const code = warehouseRef(ctx);
      title = str(d.via) === "job-cancel"
        ? `Деталь вернулась на склад: заказ${code ? ` ${code}` : ""} отменён`
        : `Деталь вернулась на склад: услугу сняли с заказа${code ? ` ${code}` : ""}`;
      detail = joinParts([str(d.sku), d.deltaQuantity !== undefined && `+${litersFormat.format(Math.abs(num(d.deltaQuantity)))} шт.`]);
      tone = "normal";
      kind = "warehouse_stock_returned";
    }
    // Пересчёт тары сошёлся с учётом: остаток не менялся, править было нечего.
    if (action === "container_adjustment" && (truthy(d.matched) || (d.deltaMl !== undefined && num(d.deltaMl) === 0))) {
      title = "Сверка тары: сошлось";
      detail = joinParts([str(d.code) && `тара ${str(d.code)}`, str(d.product) && shortProduct(d.product), d.toMl !== undefined && `остаток ${liters(num(d.toMl))}`]);
      tone = "normal";
      kind = "container_adjustment_matched";
    }
    if (action === "storage_order_sold" || action === "oil_sold") {
      // Продажа из журнала без строки oil_sales: берём, что записано в деталях.
      const total = num(d.totalTiyn ?? d.amountTiyn);
      const paid = d.paid === undefined ? true : truthy(d.paid);
      detail = joinParts([str(d.orderCode), str(d.productName) && shortProduct(d.productName), d.volumeMl !== undefined && liters(num(d.volumeMl)), str(d.buyerName)]);
      money = total ? (paid ? paidMoney(total, "оплачено") : debtMoney(total)) : null;
    }

    const system = actor.kind === "system";
    const entityId = str(row.entityId).trim();
    const sameEntity = entityId && entityId !== "0" && !BULK_SYSTEM_ACTIONS.has(action) ? `|${row.entityType}:${entityId}` : "";
    push({
      ms, seq: num(row.id), actor, title, detail, money, tone,
      ref: job ? { jobCode: job.code } : str(d.jobCode) ? { jobCode: str(d.jobCode) } : str(d.orderCode) ? { orderCode: str(d.orderCode) } : null,
      action: kind,
      jobId: job ? num(job.id) : row.entityType === "service_job" ? num(row.entityId) : null,
      entity: `${row.entityType}:${row.entityId}`,
      collapse: system
        ? { key: `${action}|${title}${sameEntity}`, windowMs: SYSTEM_COLLAPSE_GAP, mode: "system" }
        // Людские повторы сворачиваются, только если это то же самое действие:
        // у продаж со склада entity_id всегда 0, поэтому в ключе и подробности.
        : { key: `${actorKey(actor)}|${action}|${row.entityType}:${row.entityId}|${title}|${detail ?? ""}|${money?.label ?? ""}`, windowMs: BURST_COLLAPSE_GAP, mode: "burst" },
      whatsapp: spec?.whatsapp ? { ...spec.whatsapp, error: shortError(d.error) } : undefined,
      details: d,
    });
  }

  // ── Заказы ──
  const mechanicActor = (mechanicId: unknown): Actor => {
    const id = optionalNumber(mechanicId);
    if (id === null) return { kind: "mechanic", name: null };
    return resolveActor(people, "employee", id);
  };
  const jobAmount = (job: DayJobRow) => {
    const payment = job.paymentId !== null && job.paymentId !== undefined ? paymentsById.get(num(job.paymentId)) : undefined;
    const amountTiyn = optionalNumber(job.amountTiyn) ?? (payment ? num(payment.amountTiyn) : null);
    const method = job.paymentMethod ?? payment?.paymentMethod ?? null;
    const status = job.paymentStatus ?? payment?.status ?? null;
    return { amountTiyn, method, status };
  };
  const intakeDetails = new Map<number, Record<string, unknown>>();
  for (const { row, audit } of jobCreated.values()) if (audit) intakeDetails.set(num(row.id), detailsOf(audit));
  const onWorkshopAccount = (job: DayJobRow) => {
    const intake = intakeDetails.get(num(job.id));
    const pricing = intake?.workshopPricing as Record<string, unknown> | null | undefined;
    return Boolean(optionalNumber(job.workshopId) || optionalNumber(intake?.workshopId) || truthy(pricing?.oilOnWorkshopAccount));
  };

  for (const { row: job, audit } of jobCreated.values()) {
    const ms = msOf(job.createdAt)!;
    const actor = audit ? resolveActor(people, audit.actorType, audit.actorId) : { kind: "manager" as const, name: null };
    const isNew = newCustomerIds.has(num(job.customerId)) || inDay(msOf(job.customerCreatedAt));
    const workshopId = optionalNumber(job.workshopId) ?? optionalNumber(intakeDetails.get(num(job.id))?.workshopId);
    const customer = joinParts([
      str(job.customerName) && `клиент ${tidyName(job.customerName)}`,
      joinParts([str(job.phone), isNew && "новый"], ", ") && `(${joinParts([str(job.phone), isNew && "новый"], ", ")})`,
    ], " ");
    const { amountTiyn, method, status } = jobAmount(job);
    if (job.paymentId !== null && job.paymentId !== undefined) consumedPayments.add(num(job.paymentId));
    // Сумму исправляли (хоть сегодня, хоть позже): цепочка сторно ведёт к
    // исходному платежу, и владелец видит, что было и что стало.
    let originalId: number | null = null;
    for (let id = num(job.paymentId), step = 0; correctedFrom.has(id) && step < 20; step += 1) {
      id = correctedFrom.get(id)!;
      originalId = id;
    }
    const original = originalId !== null ? paymentsById.get(originalId) : undefined;
    const corrected = original && amountTiyn !== null ? `сумма исправлена: ${moneyText(num(original.amountTiyn))} → ${moneyText(amountTiyn)}` : null;
    const money: DayMoney | null = amountTiyn === null ? null : status === "cancelled"
      ? { amountTiyn: 0, label: `${moneyText(amountTiyn)} ${methodLabel(method)} — оплата отменена`.trim(), tone: "neutral" }
      : paidMoney(amountTiyn, methodLabel(method));
    push({
      ms, seq: audit ? num(audit.id) : undefined, actor,
      title: `Принял машину и оформил заказ ${job.code}`,
      detail: joinParts([
        carLabel(job), str(job.plate), customer,
        SCOPE_LABEL[str(job.serviceScope)] ?? str(job.serviceScope),
        workshopId !== null && `клиент СТО «${buyerName(workshopId)}»`,
        optionalNumber(job.warrantyForJobId) !== null && "переделка по гарантии",
        corrected,
      ]),
      money, tone: "normal", ref: { jobCode: job.code }, action: "job_created", jobId: num(job.id), entity: `service_job:${job.id}`, collapse: null,
    });
  }

  for (const { row: job, audit } of jobCompleted.values()) {
    const ms = msOf(job.completedAt)!;
    const d = audit ? detailsOf(audit) : {};
    const actor = audit ? resolveActor(people, audit.actorType, audit.actorId) : mechanicActor(job.mechanicId);
    const standIn = truthy(d.standIn) || (audit ? actor.kind !== "mechanic" && truthy(d.assignmentOverride) : false);
    const createdMs = msOf(job.createdAt);
    const items = (itemsByJob.get(num(job.id)) ?? [])
      .map((item) => {
        const ml = optionalNumber(item.actualVolumeMl) ?? optionalNumber(item.expectedVolumeMl);
        return joinParts([shortProduct(item.productName), ml !== null && liters(ml)], " ");
      })
      .filter(Boolean);
    const assigned = standIn ? employeeName(d.assignedMechanicId ?? job.mechanicId) : "";
    push({
      ms, seq: audit ? num(audit.id) : undefined, actor,
      // С 08.10.2026 закрытие у стойки — обычный путь (механика выбирает
      // менеджер, QR нет): подпись без «за механика» и «без QR».
      title: standIn
        ? `Закрыл заказ ${jobRefOf(job, job.code)}${assigned ? ` — механик ${assigned}` : ""}`
        : `Закрыл заказ ${jobRefOf(job, job.code)}`,
      detail: joinParts([
        standIn && optionalNumber(d.reassignedFrom) !== null && `механика сменили при закрытии (был ${employeeName(d.reassignedFrom)})`,
        standIn && str(d.standInReason) && `комментарий: ${str(d.standInReason)}`,
        str(job.plate),
        mileageText(d.mileageKm),
        items.length ? `залито: ${items.join(", ")}` : null,
        createdMs !== null && createdMs <= ms && `через ${spanText(ms - createdMs)} после приёмки`,
      ]),
      money: null, tone: "normal", ref: { jobCode: job.code }, action: "job_completed", jobId: num(job.id), entity: `service_job:${job.id}`, collapse: null,
    });
  }

  // ── Продажи со склада ──
  const sellerOf = (group: SaleGroup): Actor => {
    if (group.audit) return resolveActor(people, group.audit.actorType, group.audit.actorId);
    if (group.backfill) return resolveActor(people, group.backfill.actorType, group.backfill.actorId);
    const soldBy = group.oil[0]?.soldBy ?? group.parts[0]?.soldBy;
    const fromSoldBy = actorFromSoldBy(people, soldBy);
    if (fromSoldBy?.kind === "mechanic" && !fromSoldBy.name) {
      // «механик» без имени: масло залито в работе — механик этой работы.
      const job = jobsById.get(num(group.oil[0]?.jobId)) ?? jobsByCode.get(str(group.oil[0]?.orderCode));
      if (job) return mechanicActor(job.mechanicId);
    }
    return fromSoldBy ?? { kind: "manager", name: null };
  };
  /**
   * Оплачена ли продажа — на тот день, а не на момент открытия отчёта.
   *
   * Расчёт СТО и отметка «оплачено» переписывают paid и способ оплаты в самой
   * строке продажи. Если верить строке, вчерашний долг СТО, погашенный
   * сегодня, задним числом становился «оплачено вчера»: флаг долга пропадал,
   * а итог прошлого дня менялся. Поэтому состояние в момент продажи берётся
   * из журнала (storage_order_sold и oil_sold пишут paid), а изменения за день
   * — из отметок и расчётов этого же дня, по порядку.
   */
  type SaleRowState = {
    kind: "oil" | "part"; row: DayOilSaleRow | DayPartSaleRow; group: SaleGroup; createdMs: number;
    /** Возвращена в этот же день — в деньгах дня её нет. */
    returnedMs: number | null;
    paidAtSale: boolean;
    paid: boolean;
    via: "sale" | "mark" | "settle" | null;
    paidMs: number | null;
  };
  let paidFromCurrentState = 0;
  const saleStates: SaleRowState[] = [];
  const statesByGroup = new Map<SaleGroup, SaleRowState[]>();
  for (const group of saleGroups.values()) {
    const first = group.oil[0] ?? group.parts[0];
    const journal = group.audit ? detailsOf(group.audit) : null;
    // Розница оплачивается сразу (продажа в долг — только СТО), долг СТО за
    // масло в работе всегда пишется неоплаченным. Остальное без журнала —
    // только по текущему состоянию строки, и отчёт об этом говорит.
    const known = journal && journal.paid !== undefined ? truthy(journal.paid)
      : str(first.buyerKind) !== "workshop" ? true
        : group.oil.length > 0 && group.parts.length === 0 && group.oil.every((row) => WORKSHOP_DEBT_NOTE.test(str(row.note))) ? false
          : null;
    if (known === null) paidFromCurrentState += 1;
    const list: SaleRowState[] = [
      ...group.oil.map((row) => ({ kind: "oil" as const, row })),
      ...group.parts.map((row) => ({ kind: "part" as const, row })),
    ].map(({ kind, row }) => {
      const paidAtSale = known ?? truthy(row.paid);
      const returnedMs = msOf(row.returnedAt);
      return {
        kind, row, group, createdMs: msOf(row.createdAt) ?? fromMs, returnedMs: inDay(returnedMs) ? returnedMs : null,
        paidAtSale, paid: paidAtSale, via: paidAtSale ? "sale" : null, paidMs: null,
      };
    });
    statesByGroup.set(group, list);
    saleStates.push(...list);
  }
  const oilStates = new Map(saleStates.filter((state) => state.kind === "oil").map((state) => [num(state.row.id), state]));
  for (const event of saleEvents.slice().sort((a, b) => a.ms - b.ms || a.seq - b.seq)) {
    if (event.kind === "settle") {
      // Расчёт гасит все неоплаченные невозвращённые продажи этого СТО на тот момент.
      for (const state of saleStates) {
        if (optionalNumber(state.row.workshopId) !== event.id || state.paid || state.createdMs > event.ms) continue;
        if (state.returnedMs !== null && state.returnedMs <= event.ms) continue;
        Object.assign(state, { paid: true, via: "settle", paidMs: event.ms });
      }
      continue;
    }
    const state = oilStates.get(event.id);
    if (!state) continue;
    if (event.kind === "paid" && !state.paid) Object.assign(state, { paid: true, via: "mark", paidMs: event.ms });
    if (event.kind === "unpaid") Object.assign(state, { paid: false, via: null, paidMs: null });
  }

  type SaleFacts = { group: SaleGroup; ms: number; totalTiyn: number; paidAtSale: boolean; buyerKind: string; workshopId: number | null; jobLinked: DayJobRow | null };
  const saleFacts: SaleFacts[] = [];
  for (const group of saleGroups.values()) {
    const first = group.oil[0] ?? group.parts[0];
    const states = statesByGroup.get(group) ?? [];
    const ms = Math.min(...[...group.oil, ...group.parts].map((row) => msOf(row.createdAt) ?? Number.POSITIVE_INFINITY));
    const totalTiyn = [...group.oil, ...group.parts].reduce((sum, row) => sum + num(row.amountTiyn), 0);
    const paidAtSale = states.every((state) => state.paidAtSale);
    const buyerKind = str(first.buyerKind);
    const workshopId = optionalNumber(first.workshopId);
    const jobLinked = jobsByCode.get(str(first.orderCode)) ?? (group.oil[0]?.jobId ? jobsById.get(num(group.oil[0].jobId)) ?? null : null) ?? null;
    saleFacts.push({ group, ms, totalTiyn, paidAtSale, buyerKind, workshopId, jobLinked });

    const lines = [
      ...group.oil.map((row) => `${shortProduct(row.productName) || "масло"}, ${liters(num(row.volumeMl))}`),
      ...group.parts.map((row) => `${shortProduct(row.name || row.sku) || "деталь"} × ${litersFormat.format(num(row.quantity))}`),
    ];
    const itemsText = lines.length > 3 ? `${lines.slice(0, 3).join("; ")} и ещё ${lines.length - 3}` : lines.join("; ");
    const buyer = workshopId !== null ? buyerName(workshopId) : "";
    const buyerTitle = buyerKind === "workshop"
      ? (/^сто$/i.test(buyer) || !buyer ? "СТО" : `СТО «${buyer}»`)
      : buyerKind === "client" ? "клиенту" : "с полки";
    const orderCode = str(first.orderCode);
    const title = group.backfill && !jobLinked
      ? `Записал долг ${buyerTitle} задним числом за заказ ${orderCode || `№${group.backfill.entityId}`}: ${itemsText}`
      : jobLinked
        ? `Масло за счёт ${buyerTitle === "клиенту" ? "клиента" : buyerTitle} в заказе ${jobLinked.code}: ${itemsText}`
        : `Продажа ${buyerTitle}: ${itemsText}`;

    // Долг, погашенный в тот же день: отметка «оплачено» — деньги в этой же
    // строке («оплачено в 17:00»), расчёт СТО — деньги в строке расчёта, а
    // здесь только пометка, иначе одна сумма прозвучала бы в ленте дважды.
    const lastClock = (list: SaleRowState[]) => almatyClock(new Date(Math.max(...list.map((state) => state.paidMs ?? 0))).toISOString());
    const marked = states.filter((state) => state.via === "mark");
    const settled = states.filter((state) => state.via === "settle");
    const unpaid = states.filter((state) => !state.paid);
    const sumOf = (list: SaleRowState[]) => list.reduce((sum, state) => sum + num(state.row.amountTiyn), 0);
    const paidLaterInFull = !paidAtSale && marked.length > 0 && !settled.length && !unpaid.length;
    const method = str(group.audit ? detailsOf(group.audit).paymentMethod : "") || first.paymentMethod;
    let money: DayMoney | null;
    if (paidAtSale) money = totalTiyn ? paidMoney(totalTiyn, "оплачено") : null;
    else if (paidLaterInFull) money = paidMoney(totalTiyn, `оплачено в ${lastClock(marked)}`);
    else money = debtMoney(totalTiyn);
    push({
      ms, seq: group.audit ? num(group.audit.id) : group.backfill ? num(group.backfill.id) : undefined, actor: sellerOf(group), title,
      detail: joinParts([
        !jobLinked && !group.backfill && orderCode && orderCode,
        paidAtSale ? methodLabel(method) : paidLaterInFull ? "взято в долг" : buyerKind === "workshop" ? (unpaid.length ? "в долг, не оплачено" : "в долг") : "не оплачено",
        !paidAtSale && !paidLaterInFull && marked.length > 0 && `оплачено в ${lastClock(marked)}: ${moneyText(sumOf(marked))}`,
        settled.length > 0 && `погашено расчётом СТО в ${lastClock(settled)}`,
        str(first.note) && !WORKSHOP_DEBT_NOTE.test(str(first.note)) && str(first.note),
      ]),
      money,
      tone: "normal",
      ref: jobLinked ? { jobCode: jobLinked.code, orderCode: orderCode || undefined } : group.backfill && orderCode ? { jobCode: orderCode } : orderCode ? { orderCode } : null,
      action: "storage_sale", jobId: jobLinked ? num(jobLinked.id) : null, entity: `sale:${group.key}`, collapse: null,
    });
  }

  for (const { kind, row, audit } of saleReturns.values()) {
    const ms = msOf(row.returnedAt)!;
    const actor = audit ? resolveActor(people, audit.actorType, audit.actorId) : { kind: "manager" as const, name: null };
    const name = kind === "oil" ? shortProduct((row as DayOilSaleRow).productName) : shortProduct((row as DayPartSaleRow).name);
    const amount = kind === "oil" ? liters(num((row as DayOilSaleRow).volumeMl)) : `${num((row as DayPartSaleRow).quantity)} шт.`;
    push({
      ms, seq: audit ? num(audit.id) : undefined, actor,
      title: `Принял возврат ${kind === "oil" ? "масла" : "детали"}: ${joinParts([name, amount], ", ")}`,
      detail: joinParts([str(row.orderCode), str(row.returnReason) && `причина: ${str(row.returnReason)}`]),
      money: truthy(row.paid) ? refundMoney(num(row.amountTiyn)) : { amountTiyn: 0, label: `долг ${moneyText(num(row.amountTiyn))} снят`, tone: "neutral" },
      tone: "warning", ref: str(row.orderCode) ? { orderCode: str(row.orderCode) } : null,
      action: "sale_returned", jobId: null, entity: `${kind}_sale:${row.id}`, collapse: null,
    });
  }

  // ── Смены ──
  const jobsClosedBy = (mechanicId: number, sinceMs: number, untilMs: number) =>
    jobs.filter((job) => optionalNumber(job.mechanicId) === mechanicId && (msOf(job.completedAt) ?? -1) >= sinceMs && (msOf(job.completedAt) ?? Infinity) <= untilMs).length;
  for (const { row: shift, audit } of shiftOpened.values()) {
    const ms = msOf(shift.startedAt)!;
    const endedMs = msOf(shift.endedAt);
    const stillOpen = endedMs === null || endedMs > nowMs;
    push({
      ms, seq: audit ? num(audit.id) : undefined, actor: mechanicActor(shift.mechanicId),
      title: "Открыл смену",
      detail: joinParts([str(shift.note), stillOpen && (isToday ? "смена ещё идёт" : "смена не закрыта")]),
      money: null, tone: "normal", ref: null, action: "shift_opened", jobId: null, entity: `mechanic_shift:${shift.id}`, collapse: null,
    });
  }
  for (const { row: shift, audit } of shiftClosed.values()) {
    const ms = msOf(shift.endedAt)!;
    const action = audit ? str(audit.action) : almatyClock(shift.endedAt) === "23:00" ? "shift_closed_auto" : "shift_closed";
    const auto = action === "shift_closed_auto";
    const name = employeeName(shift.mechanicId);
    const closedJobs = optionalNumber(shift.closedJobs) ?? jobsClosedBy(num(shift.mechanicId), msOf(shift.startedAt) ?? fromMs, ms);
    push({
      ms, seq: audit ? num(audit.id) : undefined,
      actor: auto ? SYSTEM : mechanicActor(shift.mechanicId),
      title: auto ? `Смена механика${name ? ` ${name}` : ""} закрыта автоматически` : action === "shift_closed_overnight" ? "Закрыта смена, провисевшая с прошлого дня" : "Закрыл смену",
      detail: joinParts([`с ${almatyClock(shift.startedAt)}`, `закрыто работ: ${closedJobs}`]),
      money: null, tone: auto ? "system" : "normal", ref: null, action, jobId: null, entity: `mechanic_shift:${shift.id}`, collapse: null,
    });
  }

  // ── Возвраты оплат ──
  for (const { row: refund, audit } of refunds.values()) {
    const ms = msOf(refund.createdAt)!;
    const job = refund.jobId !== null && refund.jobId !== undefined ? jobsById.get(num(refund.jobId)) ?? null : null;
    const action = audit ? str(audit.action) : "payment_refunded";
    const actor = audit ? resolveActor(people, audit.actorType, audit.actorId) : resolveActor(people, refund.actorType, refund.actorId);
    const ref = jobRefOf(job, str(audit ? detailsOf(audit).jobCode : "") || (refund.jobId ? `№${refund.jobId}` : ""));
    push({
      ms, seq: audit ? num(audit.id) : undefined, actor: actor.kind === "system" ? { kind: "manager", name: null } : actor,
      title: action === "job_cancelled_refund" ? `Вернул деньги при отмене заказа ${ref}` : ref ? `Вернул деньги клиенту по заказу ${ref}` : "Вернул деньги клиенту",
      detail: joinParts([str(refund.reason) && `причина: ${str(refund.reason)}`]),
      money: refundMoney(num(refund.amountTiyn), refund.method),
      tone: "warning", ref: job ? { jobCode: job.code } : null, action, jobId: job ? num(job.id) : optionalNumber(refund.jobId), entity: `refund:${refund.id}`, collapse: null,
    });
  }

  // ── Оплаты, не привязанные к заказу дня ──
  for (const payment of payments) {
    const ms = msOf(payment.createdAt);
    if (!inDay(ms) || consumedPayments.has(num(payment.id))) continue;
    const cancelled = str(payment.status) === "cancelled";
    push({
      ms, actor: { kind: "manager", name: null },
      title: cancelled ? "Оплата отменена" : "Приняли оплату",
      detail: `платёж №${payment.id}`,
      money: cancelled ? { amountTiyn: 0, label: `${moneyText(num(payment.amountTiyn))} отменено`, tone: "neutral" } : paidMoney(num(payment.amountTiyn), methodLabel(payment.paymentMethod)),
      tone: cancelled ? "warning" : "normal", ref: null, action: "payment", jobId: null, entity: `payment:${payment.id}`, collapse: null,
    });
  }

  // У отмены с возвратом деньги показывает сам возврат, иначе сумма задвоится.
  const refundedJobs = new Set(drafts.filter((draft) => (draft.action === "payment_refunded" || draft.action === "job_cancelled_refund") && draft.jobId !== null).map((draft) => draft.jobId));
  for (const draft of drafts) {
    if (draft.action !== "job_cancelled") continue;
    const d = draft.details ?? {};
    if (num(d.refundedTiyn) > 0 && !refundedJobs.has(draft.jobId)) draft.money = refundMoney(num(d.refundedTiyn), d.refundMethod);
  }

  drafts.sort((a, b) => a.ms - b.ms || a.seq - b.seq);

  // ── «Взял по QR» сразу перед «Закрыл» — одна строка ──
  const removed = new Set<Draft>();
  for (const completion of drafts.filter((draft) => draft.action === "job_completed")) {
    const takes = drafts.filter((draft) => (draft.action === "manager_job_token_consumed" || draft.action === "manager_job_token_resumed")
      && draft.jobId === completion.jobId && actorKey(draft.actor) === actorKey(completion.actor) && draft.ms <= completion.ms);
    if (!takes.length) continue;
    const last = takes[takes.length - 1];
    const reissue = drafts.filter((draft) => draft.action === "job_token_reissued" && draft.jobId === completion.jobId
      && draft.ms <= last.ms && last.ms - draft.ms <= 2 * MINUTE);
    const note = reissue.length
      ? `по QR-коду, сразу после перевыпуска кода`
      : "по QR-коду";
    completion.detail = joinParts([note, completion.detail]);
    if (completion.ms - last.ms <= 5 * MINUTE) removed.add(last);
  }
  const events = drafts.filter((draft) => !removed.has(draft));

  // ── Свёртка повторов ──
  type Group = { head: Draft; members: Draft[] };
  const open = new Map<string, Group>();
  const groups: Group[] = [];
  for (const draft of events) {
    if (!draft.collapse) { groups.push({ head: draft, members: [draft] }); continue; }
    const current = open.get(draft.collapse.key);
    const last = current?.members[current.members.length - 1];
    if (current && last && draft.ms - last.ms <= draft.collapse.windowMs) {
      current.members.push(draft);
      continue;
    }
    const group = { head: draft, members: [draft] };
    open.set(draft.collapse.key, group);
    groups.push(group);
  }
  const feed: DayEvent[] = groups.map(({ head, members }) => {
    const first = members[0];
    const last = members[members.length - 1];
    const count = members.length;
    const startClock = almatyClock(new Date(first.ms).toISOString());
    const endClock = almatyClock(new Date(last.ms).toISOString());
    let title = head.title;
    let detail = head.detail;
    if (count > 1 && head.collapse?.mode === "burst") {
      const span = last.ms - first.ms;
      title = `${title} — ${times(count)} ${span < 1000 ? "подряд" : `за ${spanText(span)}`}`;
    } else if (count > 1) {
      const gaps = members.slice(1).map((member, index) => member.ms - members[index].ms).sort((a, b) => a - b);
      const median = gaps[Math.floor(gaps.length / 2)] ?? 0;
      const distinct = [...new Set(members.map((member) => member.detail).filter((text): text is string => Boolean(text)))];
      detail = joinParts([distinct.length > 1 ? mergeDetails(distinct) : detail, `${times(count)}${everyText(median)}`]);
    }
    return {
      at: new Date(first.ms).toISOString(),
      time: count > 1 && startClock !== endClock ? `${startClock}–${endClock}` : startClock,
      actor: head.actor.kind,
      actorName: head.actor.name,
      title,
      detail,
      money: head.money,
      tone: head.tone,
      repeat: count > 1 ? { count } : null,
      ref: head.ref,
    };
  });
  const feedActors = groups.map(({ head }) => head.actor);

  // ── По людям ──
  const personMap = new Map<string, { actor: Actor; events: DayEvent[] }>();
  feed.forEach((event, index) => {
    const actor = feedActors[index];
    const key = actorKey(actor);
    const person = personMap.get(key) ?? { actor, events: [] };
    person.events.push(event);
    personMap.set(key, person);
  });
  const peopleList: DayPerson[] = [...personMap.values()]
    .sort((a, b) => KIND_RANK[a.actor.kind] - KIND_RANK[b.actor.kind] || str(a.actor.name).localeCompare(str(b.actor.name), "ru"))
    .map(({ actor, events: list }) => ({ kind: actor.kind, name: personName(actor), events: list }));

  // ── Факты для плиток и флагов ──
  const waDrafts = drafts.filter((draft) => draft.whatsapp);
  let waSent = waDrafts.filter((draft) => draft.whatsapp!.outcome === "sent").length;
  let waFailed = waDrafts.filter((draft) => draft.whatsapp!.outcome === "failed").length;
  for (const row of audits) {
    if (str(row.action) !== "customer_outreach_sent" || !inDay(msOf(row.createdAt))) continue;
    waSent += num(detailsOf(row).sent);
    waFailed += num(detailsOf(row).failed);
  }
  const auditsTruncated = rowsOf(raw.audits).length >= limitOf("audits");

  const createdJobs = [...jobCreated.values()].map(({ row }) => row).sort((a, b) => (msOf(a.createdAt) ?? 0) - (msOf(b.createdAt) ?? 0));
  const completedJobs = [...jobCompleted.values()].map(({ row }) => row);
  const cancelledJobs = drafts.filter((draft) => draft.action === "job_cancelled");
  const orderPaid = payments.filter((payment) => inDay(msOf(payment.createdAt)) && str(payment.status) !== "cancelled")
    .reduce((sum, payment) => sum + num(payment.amountTiyn), 0);
  // Деньги дня — те, что реально пришли в этот день: продажи, оплаченные
  // сразу или отмеченные оплаченными сегодня, и расчёты СТО за сегодня.
  // Возвращённое сегодня же в деньги дня не входит; возврат позже итог этого
  // дня не переписывает.
  const liveStates = saleStates.filter((state) => state.returnedMs === null);
  const shelfPaid = liveStates.filter((state) => state.paid && (state.via === "sale" || state.via === "mark"))
    .reduce((sum, state) => sum + num(state.row.amountTiyn), 0);
  const settledToday = drafts.filter((draft) => draft.action === "wholesale_settled").reduce((sum, draft) => sum + (draft.money?.amountTiyn ?? 0), 0);
  // Отметка «оплачено» у продажи прошлых дней — долг, погашенный сегодня.
  const lateMarks = drafts.filter((draft) => draft.action === "oil_sale_marked_paid" && draft.money)
    .reduce((sum, draft) => sum + (draft.money?.amountTiyn ?? 0), 0);
  const debtsPaid = settledToday + lateMarks;
  const debtStates = liveStates.filter((state) => !state.paid && str(state.row.buyerKind) === "workshop");
  const debtTiyn = debtStates.reduce((sum, state) => sum + num(state.row.amountTiyn), 0);
  const debtMl = debtStates.filter((state) => state.kind === "oil").reduce((sum, state) => sum + num((state.row as DayOilSaleRow).volumeMl), 0);
  const debtParts = debtStates.filter((state) => state.kind === "part").reduce((sum, state) => sum + num((state.row as DayPartSaleRow).quantity), 0);
  // Исправление оплаты — не возврат: у него своя строка во флагах и плитке.
  const refundDrafts = drafts.filter((draft) => draft.money?.tone === "refund" && draft.money.amountTiyn < 0 && draft.action !== "payment_corrected");
  const refundTiyn = refundDrafts.reduce((sum, draft) => sum - (draft.money?.amountTiyn ?? 0), 0);
  const corrections = drafts.filter((draft) => draft.action === "payment_corrected");
  const itemCancels = drafts.filter((draft) => draft.action === "job_item_cancelled");

  // ── Плитки ──
  const tiles: DayTile[] = [];
  {
    const single = createdJobs.length === 1 ? createdJobs[0] : null;
    const closedSingle = single && jobCompleted.has(num(single.id)) ? single : null;
    const hint = single
      ? joinParts([`создан ${almatyClock(single.createdAt)}`, closedSingle ? `закрыт ${almatyClock(closedSingle.completedAt)}` : "ещё не закрыт",
        completedJobs.length > (closedSingle ? 1 : 0) && `закрыто ещё ${completedJobs.length - (closedSingle ? 1 : 0)}`, cancelledJobs.length > 0 && `отменено ${cancelledJobs.length}`])
      : joinParts([`создано ${createdJobs.length}`, `закрыто ${completedJobs.length}`, cancelledJobs.length > 0 && `отменено ${cancelledJobs.length}`]);
    tiles.push({ label: "Заказов", value: String(createdJobs.length), hint: hint ?? "", tone: "normal" });
  }
  tiles.push({
    label: "Оплачено сегодня",
    value: moneyText(orderPaid + shelfPaid + debtsPaid),
    hint: joinParts([`заказы ${tenge(orderPaid)}`, `полка ${tenge(shelfPaid)}`, debtsPaid > 0 && `долги СТО ${tenge(debtsPaid)}`]) ?? "",
    tone: "normal",
  });
  tiles.push({
    label: "В долг СТО",
    value: moneyText(debtTiyn),
    hint: debtTiyn > 0
      ? joinParts([debtMl > 0 && `${liters(debtMl)} масла`, debtParts > 0 && `деталей ${litersFormat.format(debtParts)} шт.`, "не оплачено"], ", ") ?? ""
      : "долгов за день нет",
    tone: debtTiyn > 0 ? "warn" : "normal",
  });
  tiles.push({
    label: "WhatsApp",
    value: `${waSent} ушло`,
    hint: waFailed > 0
      ? `${waFailed}${auditsTruncated ? "+" : ""} ${plural(waFailed, "неудачная попытка", "неудачные попытки", "неудачных попыток")}`
      : waSent > 0 ? "сбоев нет" : "сообщений не было",
    tone: waFailed > 0 && waSent === 0 ? "bad" : waFailed > 0 ? "warn" : "normal",
  });
  const trouble = cancelledJobs.length + refundDrafts.length + corrections.length + itemCancels.length;
  if (trouble > 0) {
    tiles.push({
      label: "Отмены и возвраты",
      value: refundTiyn > 0 ? moneyText(-refundTiyn) : String(trouble),
      hint: joinParts([
        cancelledJobs.length > 0 && `отменено заказов ${cancelledJobs.length}`,
        refundDrafts.length > 0 && `возвратов ${refundDrafts.length}`,
        corrections.length > 0 && `исправлений оплаты ${corrections.length}`,
        itemCancels.length > 0 && `снято позиций ${itemCancels.length}`,
      ]) ?? "",
      tone: "warn",
    });
  }

  // ── На что посмотреть ──
  const flags: DayFlag[] = [];

  if (waFailed > 0) {
    const byLabel = new Map<string, Draft[]>();
    for (const draft of waDrafts.filter((entry) => entry.whatsapp!.outcome === "failed")) {
      const list = byLabel.get(draft.whatsapp!.label) ?? [];
      list.push(draft);
      byLabel.set(draft.whatsapp!.label, list);
    }
    const parts = [...byLabel.entries()].map(([label, list]) => {
      const first = almatyClock(new Date(list[0].ms).toISOString());
      const last = almatyClock(new Date(list[list.length - 1].ms).toISOString());
      return list.length === 1 ? `${label} (${first})` : `${label} — ${times(list.length)} с ${first} до ${last}`;
    });
    const errors = new Map<string, number>();
    for (const draft of waDrafts) if (draft.whatsapp?.error) errors.set(draft.whatsapp.error, (errors.get(draft.whatsapp.error) ?? 0) + 1);
    const topError = [...errors.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const title = waSent === 0 && waFailed >= 3 ? "WhatsApp не работает весь день"
      : waSent === 0 ? "Сообщения WhatsApp не ушли"
        : "Часть сообщений WhatsApp не ушла";
    flags.push({
      tone: waSent === 0 ? "bad" : "warn",
      title,
      text: joinParts([
        parts.length ? `Не ушли: ${parts.join("; ")}.` : `Не ушло сообщений: ${waFailed}.`,
        waSent > 0 ? `Ушло за день: ${waSent}.` : null,
        topError ? `Ответ сервиса: «${topError}».` : null,
        "Проверьте подключение и оплату Wappi в настройках — без него клиенты не получают ни подтверждений, ни напоминаний о замене.",
      ], " ") ?? "",
    });
  }

  {
    // Долг на конец дня: взятое без оплаты минус погашенное в тот же день.
    const byBuyer = new Map<string, Map<SaleGroup, SaleRowState[]>>();
    for (const state of debtStates) {
      const key = str(optionalNumber(state.row.workshopId) ?? "");
      const groups = byBuyer.get(key) ?? new Map<SaleGroup, SaleRowState[]>();
      groups.set(state.group, [...(groups.get(state.group) ?? []), state]);
      byBuyer.set(key, groups);
    }
    for (const [workshopId, groups] of byBuyer) {
      const list = [...groups.values()];
      const total = list.flat().reduce((sum, state) => sum + num(state.row.amountTiyn), 0);
      if (total <= 0) continue;
      const name = buyerName(workshopId);
      const who = !name || /^сто$/i.test(name) ? "СТО" : `СТО «${name}»`;
      const volumes = list
        .map((states) => states.filter((state) => state.kind === "oil").reduce((sum, state) => sum + num((state.row as DayOilSaleRow).volumeMl), 0))
        .filter((ml) => ml > 0)
        .map((ml) => liters(ml));
      flags.push({
        tone: "warn",
        title: `${who} набрало ${moneyText(total)} долга за день`,
        text: joinParts([
          `${capitalize(countWord(list.length, true))} ${plural(list.length, "продажа", "продажи", "продаж")} без оплаты${volumes.length ? `: ${volumes.join(" + ")}` : ""}.`,
          `Если ${who} заплатило — отметьте продажи оплаченными на складе, иначе долг так и висит.`,
        ], " ") ?? "",
      });
    }
  }

  {
    const byJob = new Map<string, Draft[]>();
    for (const draft of drafts.filter((entry) => entry.action === "job_token_reissued")) {
      const list = byJob.get(draft.entity) ?? [];
      list.push(draft);
      byJob.set(draft.entity, list);
    }
    for (const list of byJob.values()) {
      let best: Draft[] = [];
      for (let start = 0; start < list.length; start += 1) {
        const window = list.filter((entry) => entry.ms >= list[start].ms && entry.ms - list[start].ms <= MINUTE);
        if (window.length > best.length) best = window;
      }
      if (best.length < 3) continue;
      const job = best[0].jobId !== null ? jobsById.get(best[0].jobId) ?? null : null;
      const lastMs = best[best.length - 1].ms;
      const closedAfter = drafts.some((draft) => draft.jobId === best[0].jobId && (draft.action === "job_completed" || draft.action === "manager_job_token_consumed")
        && draft.ms >= lastMs && draft.ms - lastMs <= 5 * MINUTE);
      flags.push({
        tone: "warn",
        title: `QR заказа перевыпускали ${times(best.length)} подряд`,
        text: `В ${almatyClock(new Date(best[0].ms).toISOString())} код заказа ${jobRefOf(job, best[0].entity.replace(/^service_job:/, "№"))} выпустили ${times(best.length)} за ${spanText(lastMs - best[0].ms)}${closedAfter ? ", и только потом механик взял заказ" : ""}. Похоже, код не сканировался или экран не обновлялся — стоит спросить механика, что было.`,
      });
    }
  }

  for (const shift of shifts) {
    const startedMs = msOf(shift.startedAt);
    const endedMs = msOf(shift.endedAt);
    if (startedMs === null || startedMs >= toMs || (endedMs !== null && endedMs <= nowMs)) continue;
    const name = employeeName(shift.mechanicId);
    const closed = jobsClosedBy(num(shift.mechanicId), startedMs, nowMs);
    const who = name ? `Механик ${name}` : "Механик";
    flags.push(isToday
      ? {
        tone: "info",
        title: "Смена механика ещё открыта",
        text: `${who}: смена открыта в ${almatyClock(shift.startedAt)}, закрыто работ: ${closed}. Если механик ушёл — смена закроется автоматически в 23:00 и попадёт в табель за ${almatyDate(shift.startedAt)}.`,
      }
      : {
        tone: "warn",
        title: "Смена механика не закрыта",
        text: `${who}: смена открыта ${almatyDate(shift.startedAt)} в ${almatyClock(shift.startedAt)} и до сих пор не закрыта — проверьте табель за этот день.`,
      });
  }

  const listText = (list: Draft[]) => list.map((draft) => `${almatyClock(new Date(draft.ms).toISOString())} — ${joinParts([draft.title, draft.detail, draft.money?.label], ", ")}`).join("; ");
  if (cancelledJobs.length) {
    flags.push({ tone: "warn", title: cancelledJobs.length === 1 ? "Заказ отменён" : `Отменено заказов: ${cancelledJobs.length}`, text: `${listText(cancelledJobs)}. Проверьте, что деньги возвращены и масло вернулось на склад.` });
  }
  const refundsOnly = refundDrafts.filter((draft) => draft.action !== "payment_corrected");
  if (refundsOnly.length) {
    flags.push({ tone: "warn", title: `Возвраты денег: ${moneyText(refundsOnly.reduce((sum, draft) => sum - (draft.money?.amountTiyn ?? 0), 0))}`, text: `${listText(refundsOnly)}.` });
  }
  if (corrections.length) {
    flags.push({ tone: "warn", title: corrections.length === 1 ? "Исправлена оплата заказа" : `Исправлений оплаты: ${corrections.length}`, text: `${listText(corrections)}. Сверьте с выпиской Kaspi или кассой.` });
  }
  if (itemCancels.length) {
    flags.push({ tone: "info", title: `Из заказов сняты позиции: ${itemCancels.length}`, text: `${listText(itemCancels)}.` });
  }

  const deletionTitle = (draft: Draft) => {
    const d = draft.details ?? {};
    if (draft.action === "mechanic_deleted") return `Удалён механик${str(d.name) ? ` «${str(d.name)}»` : ""}`;
    if (draft.action === "container_deleted") return `Удалена тара${str(d.code) ? ` ${str(d.code)}` : ""}`;
    if (draft.action === "wholesale_buyer_deleted") return `Удалён покупатель-СТО${str(d.name) ? ` «${str(d.name)}»` : ""}`;
    return "Удалён клиент";
  };
  const deletions = drafts.filter((draft) => ["mechanic_deleted", "wholesale_buyer_deleted", "container_deleted", "customer_deleted"].includes(draft.action));
  for (const draft of deletions) {
    const when = almatyClock(new Date(draft.ms).toISOString());
    const who = personName(draft.actor).toLowerCase();
    const text = draft.action === "mechanic_deleted"
      ? `В ${when} ${who} удалил механика (${draft.detail ?? "сотрудник"}). Удалить можно только карточку без работ и смен — обычно это заведённый по ошибке. Если удалили не того — заведите заново в «Сотрудниках».`
      : draft.action === "container_deleted"
        ? `В ${when} ${who}: ${joinParts([draft.title.toLowerCase(), draft.detail], ", ")}. Проверьте, что остаток масла из неё не потерялся.`
        : `В ${when} ${who}: ${joinParts([draft.title.toLowerCase(), draft.detail], ", ")}.`;
    flags.push({ tone: draft.actor.kind === "owner" ? "info" : "warn", title: deletionTitle(draft), text });
  }

  for (const job of createdJobs) {
    const { amountTiyn, method, status } = jobAmount(job);
    if (amountTiyn === null || amountTiyn >= 10_000 || status === "cancelled") continue;
    if (optionalNumber(job.warrantyForJobId) !== null || onWorkshopAccount(job)) continue;
    flags.push({
      tone: "warn",
      title: `Заказ на ${moneyText(amountTiyn)}`,
      text: `${joinParts([carLabel(job), job.plate && `(${job.plate})`], " ") ?? "Машина"}, заказ ${job.code} оплачен${method ? ` ${methodLabel(method)}` : ""} на ${moneyText(amountTiyn)}. Возможно, опечатка в сумме — проверьте оплату.`,
    });
  }

  {
    const below: string[] = [];
    for (const fact of saleFacts) {
      for (const row of fact.group.oil) {
        const price = optionalNumber(row.pricePerLiterTiyn);
        const cost = optionalNumber(row.costPerLiterTiyn);
        if (price !== null && cost !== null && cost > 0 && price < cost) {
          below.push(`${shortProduct(row.productName)} ${liters(num(row.volumeMl))}: ${moneyText(price)} за литр при закупке ${moneyText(cost)}${row.orderCode ? ` (${row.orderCode})` : ""}`);
        }
      }
      for (const row of fact.group.parts) {
        const price = optionalNumber(row.unitPriceTiyn);
        const cost = optionalNumber(row.costTiyn);
        if (price !== null && cost !== null && cost > 0 && price < cost) {
          below.push(`${shortProduct(row.name || row.sku)}: ${moneyText(price)} за штуку при закупке ${moneyText(cost)}${row.orderCode ? ` (${row.orderCode})` : ""}`);
        }
      }
    }
    if (below.length) flags.push({ tone: "warn", title: "Продажа ниже закупки", text: `${below.join("; ")}. Проверьте цену тары или скидку покупателю.` });
  }

  const mileage = drafts.filter((draft) => draft.action === "mileage_corrected");
  if (mileage.length) {
    flags.push({ tone: "info", title: mileage.length === 1 ? "Пробег исправлен вручную" : `Пробег исправляли вручную: ${mileage.length}`, text: `${listText(mileage)}. Напоминания о замене пересчитаны по новому пробегу.` });
  }

  const stockEdits = drafts.filter((draft) => ["container_loss", "container_adjustment", "warehouse_stock_adjusted"].includes(draft.action));
  if (stockEdits.length) {
    flags.push({ tone: "info", title: `Ручные правки остатков: ${stockEdits.length}`, text: `${listText(stockEdits)}.` });
  }

  for (const job of completedJobs) {
    const createdMs = msOf(job.createdAt);
    const doneMs = msOf(job.completedAt);
    if (createdMs === null || doneMs === null || doneMs - createdMs <= 3 * HOUR) continue;
    const sameDay = almatyDay(createdMs) === raw.day;
    flags.push({
      tone: "info",
      title: `Долгая работа: ${shortCar(job) || job.code} — ${spanText(doneMs - createdMs)}`,
      text: `Заказ ${job.code}${carLabel(job) ? ` (${joinParts([carLabel(job), job.plate], ", ")})` : ""} принят ${sameDay ? "" : `${almatyDate(job.createdAt)} `}в ${almatyClock(job.createdAt)}, закрыт в ${almatyClock(job.completedAt)} — ${spanText(doneMs - createdMs)} от приёмки до закрытия.`,
    });
  }

  const flagRank = { bad: 0, warn: 1, info: 2 } as const;
  flags.sort((a, b) => flagRank[a.tone] - flagRank[b.tone]);

  // ── Итог дня ──
  const sentences: string[] = [];
  {
    let work: string;
    if (!createdJobs.length && !completedJobs.length) work = "Заказов за день не было";
    else if (createdJobs.length === 1) {
      const job = createdJobs[0];
      const { amountTiyn, method } = jobAmount(job);
      work = `Один заказ за день (${joinParts([carLabel(job) || job.code, amountTiyn !== null && joinParts([methodLabel(method), moneyText(amountTiyn)], " ")], ", ")})`;
    } else if (createdJobs.length > 1) {
      const sum = createdJobs.reduce((total, job) => total + (jobAmount(job).amountTiyn ?? 0), 0);
      work = `${capitalize(countWord(createdJobs.length))} ${plural(createdJobs.length, "заказ", "заказа", "заказов")} за день на ${moneyText(sum)}`;
    } else work = `Новых заказов не было, закрыто ${completedJobs.length}`;
    if (createdJobs.length && completedJobs.length !== createdJobs.length) work += `, закрыто ${completedJobs.length}`;
    const shelfSales = saleFacts.filter((fact) => !fact.jobLinked);
    if (shelfSales.length) {
      const inDebt = shelfSales.filter((fact) => !fact.paidAtSale && fact.buyerKind === "workshop").length;
      work += `, ${countWord(shelfSales.length, true)} ${plural(shelfSales.length, "продажа", "продажи", "продаж")} со склада`;
      if (inDebt) work += ` — ${inDebt === shelfSales.length ? (inDebt === 1 ? "в долг СТО" : "все в долг СТО") : `${countWord(inDebt, true)} из них в долг СТО`}`;
    }
    sentences.push(`${work}.`);
  }
  {
    const opened = [...shiftOpened.values()].map(({ row }) => row);
    if (opened.length === 1) {
      const name = employeeName(opened[0].mechanicId);
      sentences.push(`Механик${name ? ` ${name}` : ""} вышел на смену в ${almatyClock(opened[0].startedAt)}.`);
    } else if (opened.length > 1) {
      sentences.push(`На смену выходили: ${opened.map((shift) => `${employeeName(shift.mechanicId) || "механик"} (${almatyClock(shift.startedAt)})`).join(", ")}.`);
    }
  }
  if (waFailed > 0 && waSent === 0) {
    sentences.push(waFailed >= 3 ? "WhatsApp весь день не работал: ни одно сообщение клиентам и владельцу не ушло." : "Сообщения WhatsApp за день не ушли.");
  } else if (waFailed > 0) {
    sentences.push(`Не ушло ${waFailed} ${plural(waFailed, "сообщение", "сообщения", "сообщений")} WhatsApp из ${waFailed + waSent}.`);
  }
  if (trouble > 0) sentences.push("Были отмены или возвраты — подробности ниже.");

  // ── Полнота ──
  const SLICE_NAMES: Array<[keyof DayLogRaw, string]> = [
    ["jobs", "заказы"], ["payments", "оплаты"], ["refunds", "возвраты оплат"], ["oilSales", "продажи масла"], ["partSales", "продажи деталей"],
    ["movements", "движения склада"], ["shifts", "смены"], ["customers", "новые клиенты"],
  ];
  const full: string[] = [];
  const cut: string[] = [];
  const failed: string[] = [];
  for (const [key, label] of SLICE_NAMES) {
    const slice = raw[key] as DaySlice<unknown> | undefined;
    if (!Array.isArray(slice)) { failed.push(label); continue; }
    const limit = limitOf(key as string);
    if (slice.length >= limit) cut.push(`${label} (${limit})`);
    else full.push(label);
  }
  const dayLabel = `${raw.day.slice(8, 10)}.${raw.day.slice(5, 7)}`;
  const coverage: string[] = [];
  if (full.length) coverage.push(`${capitalize(full.join(", "))} за ${dayLabel} — полностью.`);
  if (!Array.isArray(raw.audits)) coverage.push("Журнал действий не прочитался — в ленте только то, что видно по таблицам заказов, продаж и смен.");
  else if (auditsTruncated) {
    const lastRow = rowsOf(raw.audits)[rowsOf(raw.audits).length - 1];
    coverage.push(`Журнал действий обрезан на ${raw.limits.audits} записях: события после ${almatyClock(lastRow?.createdAt)} могли не попасть.`);
  } else coverage.push(`Журнал действий — ${rowsOf(raw.audits).length} ${plural(rowsOf(raw.audits).length, "запись", "записи", "записей")} за весь день с 00:00.`);
  if (cut.length) coverage.push(`Упёрлись в лимит чтения: ${cut.join(", ")} — часть строк могла не попасть.`);
  if (failed.length) coverage.push(`Не прочиталось: ${failed.join(", ")} — этих данных в отчёте нет.`);
  if (hiddenCount) coverage.push(`Служебные записи кэша подбора фильтров (${hiddenCount}) не показаны.`);
  if (unknownActions.size) coverage.push(`Действия без описания показаны кодом: ${[...unknownActions.keys()].join(", ")}.`);
  if (paidFromCurrentState) {
    coverage.push(`${capitalize(countWord(paidFromCurrentState, true))} ${plural(paidFromCurrentState, "продажа", "продажи", "продаж")} СТО без записи в журнале — оплата показана по состоянию на сейчас, а не на тот день.`);
  }
  const receipts = rowsOf(raw.movements).filter((move) => str(move.type) === "receipt").length
    + drafts.filter((draft) => draft.action === "inventory_container_received").length;
  if (!receipts && Array.isArray(raw.movements)) coverage.push("Прихода масла на склад за день не было.");

  return {
    day: raw.day,
    summary: sentences.join(" "),
    tiles,
    people: peopleList,
    flags,
    feed,
    coverage: coverage.join(" "),
    unreadable: [...(Array.isArray(raw.audits) ? [] : ["журнал действий"]), ...failed],
  };
}
