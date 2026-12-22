import type { DayActorKind, DayEvent, DayPerson, DayReport } from "@/lib/day-report";

/**
 * Чистые функции экрана «День по операциям»: дата в адресе, подписи дней,
 * фильтр и сворачивание ленты. Вынесены из страницы, чтобы их проверяли
 * тесты без браузера и без сервера.
 */

/**
 * Алматы — ровно UTC+5, без летнего времени. Часовой пояс «Asia/Almaty» через
 * Intl не берём намеренно: Казахстан перевёл Алматы с +6 на +5 в 2024 году, и
 * в браузере со старой базой поясов «сегодня» сдвигалось бы на час в полночь.
 * Сервер отчёта считает день так же — фиксированным сдвигом.
 */
export const ALMATY_OFFSET_MS = 5 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Сегодняшняя дата по Алматы, YYYY-MM-DD. */
export function almatyToday(now: number = Date.now()): string {
  return new Date(now + ALMATY_OFFSET_MS).toISOString().slice(0, 10);
}

function dayToDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** Настоящая календарная дата: 2026-02-30 или 2026-13-01 из адреса не пройдут. */
export function isValidDay(value: unknown): value is string {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) return false;
  const date = dayToDate(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function shiftDay(day: string, delta: number): string {
  return new Date(dayToDate(day).getTime() + delta * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Первый день, который есть смысл открывать: CRM работает с конца августа
 * 2026. Нижняя граница нужна полю даты: пока владелец набирает год с
 * клавиатуры, браузер отдаёт промежуточные «0002-09-29», «0020-09-29» — это
 * настоящие даты, и без границы экран ходил бы за отчётом за второй год н. э.
 */
export const DAY_MIN = "2026-08-01";

/** День, который можно открыть: настоящая дата не раньше DAY_MIN и не позже сегодня. */
export function isOpenableDay(value: unknown, today: string): value is string {
  return isValidDay(value) && value >= DAY_MIN && value <= today;
}

/**
 * День из адреса. Нет даты, кривая дата, день до начала CRM или день, который
 * ещё не наступил, — показываем сегодня: будущий день всегда пуст, и
 * «операций нет» там только путало бы.
 */
export function resolveDay(param: string | null | undefined, today: string): string {
  return isOpenableDay(param, today) ? param : today;
}

const dayMonthFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", timeZone: "UTC" });
const weekdayFormat = new Intl.DateTimeFormat("ru-RU", { weekday: "long", timeZone: "UTC" });
const shortFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "UTC" });

/** «29 сентября, вторник»; год добавляется, только если он не текущий. */
export function formatDayTitle(day: string, today: string): string {
  const date = dayToDate(day);
  const year = day.slice(0, 4) === today.slice(0, 4) ? "" : ` ${day.slice(0, 4)}`;
  return `${dayMonthFormat.format(date)}${year}, ${weekdayFormat.format(date)}`;
}

/**
 * Подпись кнопки соседнего дня. «Вчера» на кнопке назад верно, только когда
 * открыт сегодняшний день; на 27-м числе та же кнопка ведёт на 26-е, и
 * надпись «Вчера» соврала бы. Поэтому относительное слово — только рядом с
 * сегодня, дальше — короткая дата.
 */
export function dayShortLabel(day: string, today: string): string {
  if (day === today) return "Сегодня";
  if (day === shiftDay(today, -1)) return "Вчера";
  if (day === shiftDay(today, 1)) return "Завтра";
  return shortFormat.format(dayToDate(day));
}

export function pluralRu(count: number, forms: readonly [string, string, string]): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
}

export function actionsLabel(count: number): string {
  return `${count} ${pluralRu(count, ["действие", "действия", "действий"])}`;
}

export const ACTOR_LABELS: Record<DayActorKind, string> = {
  manager: "Менеджер",
  mechanic: "Механик",
  owner: "Владелец",
  system: "Система",
};

/** «Механик Нурлан» — механиков бывает несколько, и в ленте важно, кто именно. */
export function actorLine(event: Pick<DayEvent, "actor" | "actorName">): string {
  const role = ACTOR_LABELS[event.actor] ?? "Сотрудник";
  return event.actorName ? `${role} ${event.actorName}` : role;
}

export type FeedFilter = "all" | DayActorKind;

export const FEED_FILTERS: ReadonlyArray<{ id: FeedFilter; label: string }> = [
  { id: "all", label: "Все" },
  { id: "manager", label: "Менеджер" },
  { id: "mechanic", label: "Механик" },
  { id: "owner", label: "Владелец" },
  { id: "system", label: "Система" },
];

export function feedCounts(feed: DayEvent[]): Record<FeedFilter, number> {
  const counts: Record<FeedFilter, number> = { all: feed.length, manager: 0, mechanic: 0, owner: 0, system: 0 };
  for (const event of feed) if (event.actor in counts) counts[event.actor] += 1;
  return counts;
}

export type FeedItem =
  | { kind: "event"; key: string; event: DayEvent }
  | {
    kind: "system-run";
    key: string;
    /** «12:45–20:45» — от первого до последнего события пачки. */
    time: string;
    events: DayEvent[];
    /** Сколько раз система срабатывала всего, с учётом свёрнутых сервером повторов. */
    total: number;
    preview: string;
  };

function timeBounds(time: string): [string, string] {
  const parts = time.split("–").map((part) => part.trim()).filter(Boolean);
  return [parts[0] ?? time, parts[parts.length - 1] ?? time];
}

function systemRun(entries: Array<{ key: string; event: DayEvent }>): FeedItem {
  const events = entries.map((entry) => entry.event);
  const starts = events.map((event) => timeBounds(event.time)[0]).sort();
  const ends = events.map((event) => timeBounds(event.time)[1]).sort();
  const from = starts[0] ?? "";
  const to = ends[ends.length - 1] ?? from;
  const titles = [...new Set(events.map((event) => event.title))];
  const rest = titles.length - 2;
  return {
    kind: "system-run",
    key: `run-${entries[0].key}`,
    time: from === to ? from : `${from}–${to}`,
    events,
    total: events.reduce((sum, event) => sum + Math.max(1, event.repeat?.count ?? 1), 0),
    preview: `${titles.slice(0, 2).join("; ")}${rest > 0 ? ` и ещё ${rest}` : ""}`,
  };
}

/** Фоновая рутина системы: её можно прятать, сбои и предупреждения — нет. */
function isRoutine(event: DayEvent) {
  return event.actor === "system" && event.tone === "system";
}

/**
 * Лента для показа.
 *
 * Системных событий за день бывает десятки (ночные задачи, очереди
 * напоминаний), и в общей ленте они заслоняют то, что сделали люди. Поэтому
 * во «Всех» идущая подряд системная рутина сворачивается в одну строку —
 * время и суть видны, подробности по кнопке. Сбой или предупреждение не
 * сворачиваются никогда: «WhatsApp клиенту не ушёл» рядом с закрытием заказа
 * и объясняет, что произошло, и требует действия — спрятать его в «свёрнуто
 * 2 события» значит спрятать сбой. Одиночная рутина тоже остаётся как есть:
 * сворачивать одну строку в одну строку незачем.
 */
export function feedItems(feed: DayEvent[], filter: FeedFilter, expandSystem: boolean): FeedItem[] {
  const keyed = feed.map((event, index) => ({ key: `${index}-${event.at}`, event }));
  if (filter !== "all") {
    return keyed.filter(({ event }) => event.actor === filter).map(({ key, event }) => ({ kind: "event", key, event }));
  }
  if (expandSystem) return keyed.map(({ key, event }) => ({ kind: "event", key, event }));
  const items: FeedItem[] = [];
  let run: typeof keyed = [];
  const flush = () => {
    if (run.length === 1) items.push({ kind: "event", key: run[0].key, event: run[0].event });
    else if (run.length > 1) items.push(systemRun(run));
    run = [];
  };
  for (const entry of keyed) {
    if (isRoutine(entry.event)) {
      run.push(entry);
      continue;
    }
    flush();
    items.push({ kind: "event", key: entry.key, event: entry.event });
  }
  flush();
  return items;
}

/** Сколько строк откроет «Развернуть системные»: только то, что сейчас спрятано в свёрнутых пачках. */
export function hiddenSystemCount(items: FeedItem[]): number {
  return items.reduce((sum, item) => sum + (item.kind === "system-run" ? item.events.length : 0), 0);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Ответ сервера приводится к контракту: отсутствующий список — пустой список,
 * а не падение всего экрана на .map. Отчёт пишется другим маршрутом, и пустая
 * полоса «операций нет» честнее белого экрана.
 */
export function normalizeReport(raw: unknown, day: string): DayReport | null {
  if (!raw || typeof raw !== "object") return null;
  const report = raw as Partial<DayReport>;
  return {
    day: isValidDay(report.day) ? report.day : day,
    summary: typeof report.summary === "string" ? report.summary : "",
    tiles: asArray(report.tiles),
    people: asArray<DayPerson>(report.people)
      .filter((person) => person && typeof person === "object")
      .map((person) => ({ ...person, events: asArray<DayEvent>(person.events) })),
    flags: asArray(report.flags),
    feed: asArray(report.feed),
    coverage: typeof report.coverage === "string" ? report.coverage : "",
    unreadable: asArray<unknown>(report.unreadable).filter((entry): entry is string => typeof entry === "string" && entry.trim() !== ""),
  };
}

export function isEmptyDay(report: DayReport): boolean {
  return report.feed.length === 0 && report.people.every((person) => person.events.length === 0);
}

/**
 * Часть дня не прочиталась (таймаут, сбой среза). Пустая лента тогда значит
 * «не знаем», а не «операций не было» — и экран обязан сказать именно это.
 */
export function isIncompleteDay(report: DayReport): boolean {
  return (report.unreadable?.length ?? 0) > 0;
}

/** Понятная причина отказа сервера: текст из ответа, если он есть, иначе — по коду. */
export function dayReportFailure(status: number, error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (status === 404) return "Отчёт за день ещё не выложен на сервер. Обновите страницу чуть позже.";
  if (status === 400) return "Сервер не принял дату. Выберите день в поле даты.";
  if (status >= 500) return `Сервер не собрал отчёт (ошибка ${status}). Повторите через минуту.`;
  return `Отчёт не загрузился: сервер ответил ${status}.`;
}
