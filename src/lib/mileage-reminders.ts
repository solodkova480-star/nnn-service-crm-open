export const SERVICE_INTERVAL_KM = {
  engine: 5_000,
  transmission: 20_000,
} as const;

/**
 * Календарный срок годности масла, если завод его не назвал. Масло стареет и
 * без пробега: у машины, которая стоит в гараже или ездит по три километра в
 * день, оно умирает по времени, а не по километражу.
 */
export const SERVICE_INTERVAL_MONTHS = {
  engine: 12,
  transmission: 36,
} as const;

export type ServiceSystem = keyof typeof SERVICE_INTERVAL_KM;

export type ParsedServiceInterval = {
  intervalKm: number | null;
  intervalMonths: number | null;
};

/**
 * Заводской интервал из справочника: «Change 10000 km/ 6 months»,
 * «15 000 км / 12 месяцев», «every 10,000 km».
 *
 * До сих пор эта строка скачивалась, показывалась менеджеру — и выбрасывалась:
 * в бланк, в напоминание и в WhatsApp уходили жёсткие 5 000 км. Клиент с
 * заводскими 10 000 км видел на своём же бланке расхождение с мануалом.
 */
/**
 * Обкатка контрактного мотора: первая замена масла раньше заводского
 * интервала — 1 000 км или месяц, что наступит раньше (дефолт владельца,
 * 18.09.2026). Строка в формате заводского интервала, чтобы идти тем же
 * путём через estimateReminder и selection_evidence.serviceInterval.
 */
export const BREAK_IN_INTERVAL_KM = 1000;
export const BREAK_IN_INTERVAL_MONTHS = 1;
export const BREAK_IN_SERVICE_INTERVAL = `${BREAK_IN_INTERVAL_KM} km / ${BREAK_IN_INTERVAL_MONTHS} months`;

export function parseServiceInterval(text: string | undefined | null): ParsedServiceInterval {
  if (!text || typeof text !== "string") return { intervalKm: null, intervalMonths: null };
  const normalized = text.replace(/ /g, " ").replace(/(\d)[\s.,](?=\d{3}\b)/g, "$1");
  const kilometres = normalized.match(/(\d{3,7})\s*(?:km|км|kilomet(?:er|re)s?|килом)/i);
  const months = normalized.match(/(\d{1,3})\s*(?:months?|mon\b|мес(?:яц(?:а|ев)?)?)/i);
  const years = normalized.match(/(\d{1,2})\s*(?:years?|год(?:а|ов)?|лет)\b/i);
  const monthsValue = months ? Number(months[1]) : years ? Number(years[1]) * 12 : null;
  return {
    intervalKm: kilometres && Number(kilometres[1]) >= 1000 ? Number(kilometres[1]) : null,
    intervalMonths: monthsValue && monthsValue >= 1 && monthsValue <= 120 ? monthsValue : null,
  };
}

export function estimateReminder(input: {
  system: ServiceSystem;
  mileageKm: number;
  estimatedDailyKm: number;
  /** Заводской интервал по справочнику, если он известен. */
  serviceInterval?: string | null;
  from?: Date;
}) {
  const factory = parseServiceInterval(input.serviceInterval);
  const intervalKm = factory.intervalKm ?? SERVICE_INTERVAL_KM[input.system];
  const intervalMonths = factory.intervalMonths ?? SERVICE_INTERVAL_MONTHS[input.system];
  const dailyKm = Math.max(1, Math.round(input.estimatedDailyKm));
  const daysByMileage = Math.max(1, Math.ceil(intervalKm / dailyKm));

  const from = new Date(input.from ?? new Date());
  const byCalendar = new Date(from);
  byCalendar.setUTCMonth(byCalendar.getUTCMonth() + intervalMonths);
  const byMileage = new Date(from);
  byMileage.setUTCDate(byMileage.getUTCDate() + daysByMileage);

  // Приходит то, что наступит раньше: у малоезжей машины — календарь, у
  // такси — километры. Раньше считались только километры, и напоминание для
  // дачной машины уезжало на несколько лет вперёд.
  const dueByCalendar = byCalendar.getTime() < byMileage.getTime();
  const scheduledAt = dueByCalendar ? byCalendar : byMileage;
  const daysUntilDue = Math.max(1, Math.ceil((scheduledAt.getTime() - from.getTime()) / 86_400_000));

  return {
    intervalKm,
    intervalMonths,
    targetMileageKm: input.mileageKm + intervalKm,
    daysUntilDue,
    scheduledAt,
    /** По какой границе сработает напоминание — по сроку или по пробегу. */
    dueBy: dueByCalendar ? "calendar" as const : "mileage" as const,
    factoryInterval: factory,
  };
}

export function estimatedMileage(input: {
  mileageKm: number;
  estimatedDailyKm: number;
  estimatedAt: Date;
  now?: Date;
  /** Дальше цели следующей замены прогноз не накручиваем. */
  capKm?: number;
}) {
  const now = input.now ?? new Date();
  const days = Math.max(0, Math.floor((now.getTime() - input.estimatedAt.getTime()) / 86_400_000));
  const projected = input.mileageKm + days * Math.max(0, input.estimatedDailyKm);
  return input.capKm && input.capKm > input.mileageKm ? Math.min(projected, input.capKm) : projected;
}

/**
 * Средний темп по двум отметкам одометра. Число, которое менеджер вводит на
 * глаз при приёмке, годится только как первая догадка: дальше машина сама
 * рассказывает, сколько ездит.
 */
export function dailyKmBetween(earlier: { mileageKm: number; at: Date }, later: { mileageKm: number; at: Date }) {
  const days = (later.at.getTime() - earlier.at.getTime()) / 86_400_000;
  if (!Number.isFinite(days) || days < 1) return null;
  const distance = later.mileageKm - earlier.mileageKm;
  if (distance < 0) return null;
  return Math.max(1, Math.round(distance / days));
}

/**
 * Верхняя граница темпа, которому можно верить. Больше 500 км в день по двум
 * отметкам — это не машина так ездит, а опечатка в цифре: вчера 100 000 на
 * приёмке, сегодня клиент вводит 149 000 (скачок до 50 000 пропускается) —
 * 49 000 км/день. Такой темп сдвинул бы напоминание на «завтра», а на бою
 * колонки estimated_daily_km ещё и под CHECK (vehicles 0..5000,
 * service_reminders 1..5000) — запись падала целиком. Тот же коридор у
 * пересчёта при закрытии работы (5–500 км/день).
 */
export const MAX_PLAUSIBLE_DAILY_KM = 500;

/** Темп по двум отметкам, которому можно верить; null — прогноз не трогаем. */
export function plausibleDailyKmBetween(earlier: { mileageKm: number; at: Date }, later: { mileageKm: number; at: Date }) {
  const measured = dailyKmBetween(earlier, later);
  return measured !== null && measured <= MAX_PLAUSIBLE_DAILY_KM ? measured : null;
}
