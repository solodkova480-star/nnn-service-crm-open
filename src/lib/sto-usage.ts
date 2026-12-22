/**
 * Масло для СТО «без цены»: сколько, какого и каким СТО залито.
 *
 * Обкаточное и прочее масло для СТО-партнёров менеджер выбивает мимо CRM —
 * в заказе масло идёт без цены и без долга, CRM его только списывает со
 * склада. Отчёт ниже собирает такие позиции заказов по СТО, по маслу и по
 * дням: владельцу видно, сколько литров ушло каждому СТО за день, неделю,
 * месяц, хоть цена и считается не здесь.
 *
 * Файл без server-only: чистый подсчёт, его гоняют тесты и рисует склад.
 */

/** Отметка в позиции заказа (selection_evidence.stoNoCharge). */
export type StoNoChargeMark = { workshopId: number; workshopName: string };

export type StoUsageRow = {
  itemId: number;
  jobId: number;
  jobCode: string;
  status: string;
  system: string;
  productId: number;
  productName: string;
  /** Залито по факту (закрытая работа) или заказано (ещё не залито). */
  volumeMl: number;
  done: boolean;
  breakIn: boolean;
  workshopId: number;
  workshopName: string;
  /** ISO: закрытие работы, а пока не закрыта — приёмка. */
  at: string;
  plate: string;
  car: string;
};

export type StoUsageGroup = { key: string; label: string; cars: number; volumeMl: number; breakInMl: number; pendingMl: number };

export type StoUsageReport = {
  from: string | null;
  to: string | null;
  total: { cars: number; volumeMl: number; breakInMl: number; pendingMl: number; workshops: number };
  byWorkshop: Array<StoUsageGroup & { oils: StoUsageGroup[] }>;
  byOil: StoUsageGroup[];
  byDay: StoUsageGroup[];
  rows: StoUsageRow[];
};

/** Отметку берём из selection_evidence позиции: {"stoNoCharge":{"workshopId":3,"workshopName":"СТО"},"breakIn":true}. */
export function readStoMark(evidence: unknown): { mark: StoNoChargeMark; breakIn: boolean } | null {
  let parsed: Record<string, unknown> = {};
  if (typeof evidence === "string") {
    try { parsed = JSON.parse(evidence || "{}") as Record<string, unknown>; } catch { return null; }
  } else if (evidence && typeof evidence === "object") parsed = evidence as Record<string, unknown>;
  const raw = parsed.stoNoCharge as { workshopId?: unknown; workshopName?: unknown } | undefined;
  const workshopId = Number(raw?.workshopId);
  if (!raw || !(workshopId > 0)) return null;
  return { mark: { workshopId, workshopName: String(raw.workshopName ?? "").trim() || `СТО #${workshopId}` }, breakIn: parsed.breakIn === true };
}

/** День по Алматы (UTC+5, без летнего времени) — «2026-10-03». */
export function almatyDay(iso: string): string {
  const time = new Date(String(iso).includes("T") || String(iso).endsWith("Z") ? iso : `${String(iso).replace(" ", "T")}Z`).getTime();
  if (!Number.isFinite(time)) return "";
  return new Date(time + 5 * 60 * 60_000).toISOString().slice(0, 10);
}

function group(rows: StoUsageRow[], keyOf: (row: StoUsageRow) => string, labelOf: (row: StoUsageRow) => string): StoUsageGroup[] {
  const map = new Map<string, { label: string; jobs: Set<number>; volumeMl: number; breakInMl: number; pendingMl: number }>();
  for (const row of rows) {
    const key = keyOf(row);
    const entry = map.get(key) ?? { label: labelOf(row), jobs: new Set<number>(), volumeMl: 0, breakInMl: 0, pendingMl: 0 };
    entry.jobs.add(row.jobId);
    if (row.done) entry.volumeMl += row.volumeMl; else entry.pendingMl += row.volumeMl;
    if (row.breakIn && row.done) entry.breakInMl += row.volumeMl;
    map.set(key, entry);
  }
  return [...map.entries()].map(([key, entry]) => ({ key, label: entry.label, cars: entry.jobs.size, volumeMl: entry.volumeMl, breakInMl: entry.breakInMl, pendingMl: entry.pendingMl }));
}

const byVolume = (left: StoUsageGroup, right: StoUsageGroup) => (right.volumeMl + right.pendingMl) - (left.volumeMl + left.pendingMl) || left.label.localeCompare(right.label, "ru");

export function buildStoUsageReport(rows: StoUsageRow[], period: { from: string | null; to: string | null } = { from: null, to: null }): StoUsageReport {
  const jobs = new Set(rows.map((row) => row.jobId));
  const done = rows.filter((row) => row.done);
  const byWorkshop = group(rows, (row) => String(row.workshopId), (row) => row.workshopName).sort(byVolume).map((workshop) => ({
    ...workshop,
    oils: group(rows.filter((row) => String(row.workshopId) === workshop.key), (row) => String(row.productId), (row) => row.productName).sort(byVolume),
  }));
  return {
    from: period.from,
    to: period.to,
    total: {
      cars: jobs.size,
      volumeMl: done.reduce((total, row) => total + row.volumeMl, 0),
      breakInMl: done.filter((row) => row.breakIn).reduce((total, row) => total + row.volumeMl, 0),
      pendingMl: rows.filter((row) => !row.done).reduce((total, row) => total + row.volumeMl, 0),
      workshops: new Set(rows.map((row) => row.workshopId)).size,
    },
    byWorkshop,
    byOil: group(rows, (row) => String(row.productId), (row) => row.productName).sort(byVolume),
    byDay: group(rows, (row) => almatyDay(row.at), (row) => almatyDay(row.at)).sort((left, right) => right.key.localeCompare(left.key)),
    rows: [...rows].sort((left, right) => String(right.at).localeCompare(String(left.at))).slice(0, 300),
  };
}
