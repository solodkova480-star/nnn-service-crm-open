import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { containerReservationSql } from "./stock-reservation.ts";
import { timestampExpression } from "./reporting-period.ts";

/**
 * Прогноз «на сколько дней хватит масла».
 *
 * Алерт «остаток ниже 20 %» говорит о доле бочки, а не о времени: у ходового
 * 5W-30 пятая часть двухсотлитровой бочки уходит за неделю, у редкого 0W-20
 * та же пятая часть лежит квартал. Владельцу для закупки нужен срок, а не
 * процент: заказ едет 3–5 дней, и заказывать надо, когда до дна осталось
 * больше этого срока.
 *
 * Расход считается по журналу движений склада за две недели (списания на
 * работы и продажи со склада), в день — среднее по окну. Доступный остаток —
 * физический минус резерв открытых работ. Без расхода за окно прогноза нет:
 * «хватит навсегда» — ложь, честнее сказать «за две недели не тратили».
 */

export const FORECAST_WINDOW_DAYS = 14;
/** Заказ у поставщика едет столько; меньше — уже пора заказывать. */
export const REORDER_LEAD_DAYS = 5;

export type ProductStockForecast = {
  productId: number;
  productName: string;
  viscosity: string;
  availableMl: number;
  /** Средний расход в день за окно, мл. 0 — за окно не тратили. */
  dailyMl: number;
  /** Сколько дней хватит при среднем расходе; null — расхода не было. */
  daysLeft: number | null;
  /** Ожидаемая дата, когда масло кончится (ISO), null — расхода не было. */
  runsOutAt: string | null;
  /** Пора заказывать: осталось меньше срока поставки или уже нечем заливать. */
  reorder: boolean;
  containers: number;
};

/** Меньше трёх дней истории — не статистика: делить на один день нельзя. */
export const MIN_HISTORY_DAYS = 3;

/**
 * Дневной расход по истории: не среднее за жёсткие 14 дней, а по фактической
 * длине истории (от первого движения по маслу в окне, не меньше трёх дней) и
 * без самого большого дня, когда дней достаточно, — одна оптовая продажа 60 л
 * не должна ни выключать сигнал закупки (растянув среднее), ни включать его
 * ложно. У масла с историей в 3 дня расход делился на 14 — «хватит на 116
 * дней» вместо 25, и заказ опаздывал.
 */
export function robustDailyMl(dailyUsage: readonly number[], historyDays: number): number {
  const days = Math.max(MIN_HISTORY_DAYS, Math.min(FORECAST_WINDOW_DAYS, Math.ceil(historyDays)));
  const values = dailyUsage.map((value) => Math.max(0, value)).filter((value) => value > 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return 0;
  // Выброс — день втрое больше медианы дневных расходов (оптовая продажа
  // 60 л при обычных 4–8): его убираем вместе с его днём. Ровный расход
  // остаётся как есть — иначе оценка занижалась бы на каждом масле.
  if (days >= 5 && values.length >= 3) {
    const sorted = [...values].sort((left, right) => left - right);
    const median = sorted[Math.floor(sorted.length / 2)];
    const peak = sorted[sorted.length - 1];
    if (peak > median * 3) return (total - peak) / (days - 1);
  }
  return total / days;
}

export async function forecastProductStock(db: CrmDatabase, now = new Date()): Promise<ProductStockForecast[]> {
  const since = new Date(now.getTime() - FORECAST_WINDOW_DAYS * 24 * 60 * 60_000).toISOString();
  const usable = "c.status IN ('open','sealed')";
  const rows = await db.prepare(`SELECT p.id AS productId, p.name AS productName, p.viscosity,
      COALESCE(SUM(CASE WHEN ${usable} THEN c.remaining_ml - ${containerReservationSql(db, "c")} ELSE 0 END), 0) AS availableMl,
      SUM(CASE WHEN ${usable} THEN 1 ELSE 0 END) AS containers,
      (SELECT MIN(${timestampExpression(db, "m.created_at")}) FROM stock_movements m JOIN containers mc ON mc.id = m.container_id
        WHERE mc.product_id = p.id AND ${timestampExpression(db, "m.created_at")} >= ?) AS firstMovementAt
    FROM containers c JOIN products p ON p.id = c.product_id
    WHERE COALESCE(p.archived, 0) = 0
    GROUP BY p.id, p.name, p.viscosity
    ORDER BY p.name, p.viscosity`).all<{ productId: number; productName: string; viscosity: string; availableMl: number; containers: number; firstMovementAt: string | Date | null }>(since)
    // База без колонки archived — считаем по всем маслам, как раньше.
    .catch(() => db.prepare(`SELECT p.id AS productId, p.name AS productName, p.viscosity,
        COALESCE(SUM(CASE WHEN ${usable} THEN c.remaining_ml - ${containerReservationSql(db, "c")} ELSE 0 END), 0) AS availableMl,
        SUM(CASE WHEN ${usable} THEN 1 ELSE 0 END) AS containers,
        (SELECT MIN(${timestampExpression(db, "m.created_at")}) FROM stock_movements m JOIN containers mc ON mc.id = m.container_id
          WHERE mc.product_id = p.id AND ${timestampExpression(db, "m.created_at")} >= ?) AS firstMovementAt
      FROM containers c JOIN products p ON p.id = c.product_id
      GROUP BY p.id, p.name, p.viscosity
      ORDER BY p.name, p.viscosity`).all<{ productId: number; productName: string; viscosity: string; availableMl: number; containers: number; firstMovementAt: string | Date | null }>(since));
  // Расход по дням: одним запросом на все масла, дальше — в памяти.
  const dayKey = db.dialect === "postgres" ? "to_char(m.created_at, 'YYYY-MM-DD')" : "substr(replace(m.created_at, ' ', 'T'), 1, 10)";
  const usage = await db.prepare(`SELECT mc.product_id AS productId, ${dayKey} AS day, SUM(-m.delta_ml) AS usedMl
      FROM stock_movements m JOIN containers mc ON mc.id = m.container_id
      WHERE m.type IN ('service','retail') AND m.delta_ml < 0 AND ${timestampExpression(db, "m.created_at")} >= ?
      GROUP BY mc.product_id, ${dayKey}`).all<{ productId: number; day: string; usedMl: number }>(since).catch(() => []);
  const usageByProduct = new Map<number, number[]>();
  for (const row of usage) {
    const list = usageByProduct.get(Number(row.productId)) ?? [];
    list.push(Number(row.usedMl));
    usageByProduct.set(Number(row.productId), list);
  }

  return rows.map((row) => {
    const availableMl = Math.max(0, Number(row.availableMl));
    const firstAt = row.firstMovementAt ? new Date(row.firstMovementAt instanceof Date ? row.firstMovementAt : String(row.firstMovementAt)) : null;
    const historyDays = firstAt && Number.isFinite(firstAt.getTime()) ? (now.getTime() - firstAt.getTime()) / (24 * 60 * 60_000) : FORECAST_WINDOW_DAYS;
    const dailyMl = robustDailyMl(usageByProduct.get(Number(row.productId)) ?? [], historyDays);
    const daysLeft = dailyMl > 0 ? Math.floor(availableMl / dailyMl) : null;
    return {
      productId: Number(row.productId),
      productName: row.productName,
      viscosity: row.viscosity,
      availableMl,
      dailyMl: Math.round(dailyMl),
      daysLeft,
      runsOutAt: daysLeft === null ? null : new Date(now.getTime() + daysLeft * 24 * 60 * 60_000).toISOString(),
      reorder: availableMl <= 0 || (daysLeft !== null && daysLeft <= REORDER_LEAD_DAYS),
      containers: Number(row.containers),
    };
  });
}

/** Подпись прогноза словами — одинаковая на складе и в сводке владельцу. */
export function describeForecast(forecast: Pick<ProductStockForecast, "availableMl" | "daysLeft" | "dailyMl">): string {
  if (forecast.availableMl <= 0) return "закончилось";
  if (forecast.daysLeft === null) return `расхода за ${FORECAST_WINDOW_DAYS} дн. не было`;
  if (forecast.daysLeft === 0) return "хватит меньше чем на день";
  const litresPerDay = (forecast.dailyMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 });
  return `хватит на ~${forecast.daysLeft} ${pluralDays(forecast.daysLeft)} (${litresPerDay} л/день)`;
}

export function pluralDays(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return "день";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return "дня";
  return "дней";
}
