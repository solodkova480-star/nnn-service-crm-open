/**
 * Чек-лист осмотра при замене масла.
 *
 * Машина стоит на подъёмнике с открытым капотом — самое время посмотреть то,
 * что клиент сам не увидит: колодки, подтёки, ремень, антифриз. Раньше механик
 * говорил об этом менеджеру на словах, и до клиента доходило через раз. Теперь
 * механик отмечает состояние по пунктам, менеджер видит рекомендации у стойки
 * и предлагает работу при выдаче, а клиент получает список в бланке.
 *
 * Три состояния: «в порядке», «скоро потребует внимания», «менять сейчас».
 * Пункт без отметки — не смотрели: это честнее, чем «всё ок» по умолчанию.
 * У пункта может быть связанная услуга из каталога — по ней менеджер добавляет
 * работу в заказ одним нажатием.
 *
 * Модуль без серверных зависимостей: справочник один на веб механика, мобилку,
 * стойку менеджера и текст клиенту.
 */

export type InspectionState = "ok" | "attention" | "critical";
export const INSPECTION_STATES: readonly InspectionState[] = ["ok", "attention", "critical"];

export type InspectionItemDefinition = {
  key: string;
  label: string;
  /** Что сказать клиенту, если пункт требует внимания. */
  advice: string;
  /** Услуга из каталога EXTRA_SERVICES, которой закрывается рекомендация. */
  serviceId?: string;
};

export const INSPECTION_ITEMS: readonly InspectionItemDefinition[] = [
  { key: "brake_pads", label: "Тормозные колодки", advice: "износ колодок — стоит заменить до следующего визита" },
  { key: "brake_fluid", label: "Тормозная жидкость", advice: "тормозная жидкость просится на замену", serviceId: "brake-fluid" },
  { key: "coolant", label: "Антифриз", advice: "антифриз — уровень или состояние требуют внимания", serviceId: "coolant" },
  { key: "air_filter", label: "Воздушный фильтр", advice: "воздушный фильтр загрязнён", serviceId: "air-filter" },
  { key: "cabin_filter", label: "Салонный фильтр", advice: "салонный фильтр пора менять", serviceId: "cabin-filter" },
  { key: "battery", label: "Аккумулятор и клеммы", advice: "аккумулятор или клеммы — проверить перед холодами" },
  { key: "leaks", label: "Подтёки масла и жидкостей", advice: "есть подтёки — нужна диагностика", serviceId: "diagnostics" },
  { key: "belts", label: "Ремни и натяжение", advice: "приводной ремень изношен" },
  { key: "tires", label: "Шины и давление", advice: "шины — износ или давление вне нормы" },
  { key: "lights", label: "Лампы и фары", advice: "не горит одна из ламп" },
  { key: "wipers", label: "Щётки стеклоочистителя", advice: "щётки стеклоочистителя изношены", serviceId: "wipers" },
  { key: "suspension", label: "Ходовая: пыльники, люфты", advice: "ходовая — есть люфты или порванные пыльники", serviceId: "diagnostics" },
];

export type InspectionEntry = { key: string; state: InspectionState; note: string };

export function inspectionItem(key: string): InspectionItemDefinition | null {
  return INSPECTION_ITEMS.find((item) => item.key === key) ?? null;
}

export const INSPECTION_STATE_LABEL: Record<InspectionState, string> = {
  ok: "В порядке",
  attention: "Скоро потребует внимания",
  critical: "Менять сейчас",
};

/** Оставляет только известные пункты и состояния; дубли — последний побеждает. */
export function normalizeInspection(entries: ReadonlyArray<{ key: string; state: string; note?: string | null }>): InspectionEntry[] {
  const byKey = new Map<string, InspectionEntry>();
  for (const entry of entries) {
    if (!inspectionItem(entry.key)) continue;
    if (!INSPECTION_STATES.includes(entry.state as InspectionState)) continue;
    byKey.set(entry.key, { key: entry.key, state: entry.state as InspectionState, note: String(entry.note ?? "").trim().slice(0, 300) });
  }
  return [...byKey.values()];
}

/** Только то, что требует действий, — критичное первым. */
export function inspectionRecommendations(entries: ReadonlyArray<InspectionEntry>): InspectionEntry[] {
  return entries
    .filter((entry) => entry.state !== "ok")
    .sort((left, right) => (left.state === right.state ? 0 : left.state === "critical" ? -1 : 1));
}

/** Строки для бланка клиенту: «⚠ Тормозные колодки — менять сейчас (осталось 2 мм)». */
export function describeRecommendations(entries: ReadonlyArray<InspectionEntry>): string[] {
  return inspectionRecommendations(entries).map((entry) => {
    const item = inspectionItem(entry.key);
    const marker = entry.state === "critical" ? "‼" : "⚠";
    const label = item?.label ?? entry.key;
    const detail = entry.note ? ` (${entry.note})` : "";
    return `${marker} ${label} — ${entry.state === "critical" ? "менять сейчас" : "скоро потребует внимания"}${detail}`;
  });
}
