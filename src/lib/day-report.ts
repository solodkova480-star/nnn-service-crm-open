/**
 * «День по операциям» — кто что сделал за день сервиса: менеджер, механики,
 * владелец, система. Сырые строки журнала и таблиц (заказы, платежи, продажи,
 * склад, смены) превращаются здесь в человеческую ленту, итоги дня и список
 * того, на что владельцу стоит посмотреть (сбои WhatsApp, долги СТО, отмены,
 * возвраты, ручные правки, подозрительные суммы).
 *
 * Файл без server-only: типы нужны экрану владельца, а сборка отчёта —
 * чистая функция, её проверяют тесты без базы.
 */

export type DayActorKind = "manager" | "mechanic" | "owner" | "system";

export type DayMoney = {
  amountTiyn: number;
  /** «22 000 ₸ Kaspi», «16 022,5 ₸ долг», «−5 000 ₸ возврат». */
  label: string;
  tone: "paid" | "debt" | "refund" | "neutral";
};

export type DayEvent = {
  /** ISO-время события (UTC). */
  at: string;
  /** «15:13» по Алматы; для свёрнутых повторов — «12:45–20:45». */
  time: string;
  actor: DayActorKind;
  /** Имя сотрудника, если известно («Нурлан»), иначе null. */
  actorName: string | null;
  /** Что сделано, по-русски: «Оформил заказ NNN-MUMIQFEP». */
  title: string;
  /** Подробности одной строкой: машина, госномер, клиент, масло, литры. */
  detail: string | null;
  money: DayMoney | null;
  tone: "normal" | "system" | "warning" | "error";
  /**
   * Одинаковые события подряд свёрнуты сервером в одну строку. Число повторов
   * уже написано в title/detail («— 5 раз за 8 секунд», «33 раза…»): поле —
   * для сортировок и подсчётов, экрану второй раз его рисовать не нужно.
   */
  repeat: { count: number } | null;
  ref: { jobCode?: string; orderCode?: string } | null;
};

export type DayFlag = { tone: "bad" | "warn" | "info"; title: string; text: string };

export type DayTile = { label: string; value: string; hint: string; tone: "normal" | "warn" | "bad" };

export type DayPerson = {
  kind: DayActorKind;
  /** «Менеджер», «Механик Нурлан», «Владелец», «Система». */
  name: string;
  events: DayEvent[];
};

export type DayReport = {
  /** YYYY-MM-DD по Алматы. */
  day: string;
  /** Одна-две фразы итога дня для шапки. */
  summary: string;
  tiles: DayTile[];
  people: DayPerson[];
  flags: DayFlag[];
  /** Вся лента по времени, системные повторы свёрнуты. */
  feed: DayEvent[];
  /** Что в отчёт попало полностью и чего может не хватать. */
  coverage: string;
  /**
   * Какие срезы дня не прочитались («журнал действий», «заказы»…). Пустая
   * лента при непустом списке — не «операций не было», а «не знаем»: экран
   * не должен уверенно писать владельцу, что день пуст.
   */
  unreadable?: string[];
};

/** GET /api/owner/day-report?date=YYYY-MM-DD → { report: DayReport } (только владелец). */
export const DAY_REPORT_API = "/api/owner/day-report";
