import "server-only";

import { getDb } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";
import { containerReservationSql } from "./stock-reservation.ts";
import { getSettingNumber, SETTING_KEYS } from "./settings.server.ts";

/**
 * Списки низких остатков масла — только для экранов CRM, без WhatsApp.
 *
 * Раньше отсюда же планировщик каждые 15 минут слал владельцу в WhatsApp
 * «пора заказывать масло». Владелец попросил (30.09.2026) это убрать совсем:
 * остатки он смотрит на складе, а сообщение приходило вперемешку с рабочими и
 * при лежащем канале сыпало сбоями «масло заканчивается» в журнал дня. Функция
 * отправки удалена целиком, а не выключена флагом: нечему случайно включиться
 * обратно, и в журнале больше не появляются low_stock_alert_sent/_failed.
 *
 * Остаток считается по продукту, а не по отдельной бочке: открыли вторую
 * двадцатилитровую — первая, с двумя литрами на дне, не должна считаться
 * «заканчивающимся» маслом, которого на складе полно. Из остатка вычитается
 * то, что обещано открытым работам: доступно — это то, чем сервис реально
 * может залить следующую машину.
 */

type LowContainer = { id: number; code: string; remainingMl: number; nominalMl: number; status: string; productName: string; viscosity: string };

export type LowStockProduct = {
  productId: number;
  productName: string;
  viscosity: string;
  availableMl: number;
  nominalMl: number;
  containers: number;
};

export async function findLowStockProducts(db: CrmDatabase = getDb(), thresholdPercent?: number): Promise<LowStockProduct[]> {
  const threshold = thresholdPercent ?? await getSettingNumber(SETTING_KEYS.lowStockThresholdPercent, 20, db);
  // Считаем по бочкам, которыми можно залить машину (open и sealed), но в
  // выборку берём все бочки продукта. Раньше условие стояло в WHERE, и продукт,
  // у которого последняя бочка стала пустой, из отчёта пропадал: список
  // «заканчивается» молчал ровно в тот момент, когда масло кончилось совсем,
  // и владелец узнавал об этом от менеджера у стойки.
  const usable = "c.status IN ('open','sealed')";
  const rows = await db.prepare(`SELECT p.id AS productId, p.name AS productName, p.viscosity,
      COALESCE(SUM(CASE WHEN ${usable} THEN c.remaining_ml - ${containerReservationSql(db, "c")} ELSE 0 END), 0) AS availableMl,
      COALESCE(SUM(CASE WHEN ${usable} THEN c.nominal_ml ELSE 0 END), 0) AS nominalMl,
      SUM(CASE WHEN ${usable} THEN 1 ELSE 0 END) AS containers
    FROM containers c JOIN products p ON p.id = c.product_id
    WHERE COALESCE(p.archived, 0) = 0
    GROUP BY p.id, p.name, p.viscosity
    ORDER BY availableMl`).all<LowStockProduct>()
    // База без колонки archived — как раньше, по всем маслам.
    .catch(() => db.prepare(`SELECT p.id AS productId, p.name AS productName, p.viscosity,
        COALESCE(SUM(CASE WHEN ${usable} THEN c.remaining_ml - ${containerReservationSql(db, "c")} ELSE 0 END), 0) AS availableMl,
        COALESCE(SUM(CASE WHEN ${usable} THEN c.nominal_ml ELSE 0 END), 0) AS nominalMl,
        SUM(CASE WHEN ${usable} THEN 1 ELSE 0 END) AS containers
      FROM containers c JOIN products p ON p.id = c.product_id
      GROUP BY p.id, p.name, p.viscosity
      ORDER BY availableMl`).all<LowStockProduct>());
  // Нечем заливать — тревожнее любого процента, поэтому такой продукт проходит
  // всегда. Продукты, которых на складе не было никогда, сюда не попадают: у
  // них нет ни одной бочки, и JOIN их не берёт.
  return rows.filter((row) => Number(row.availableMl) <= 0
    || (Number(row.nominalMl) > 0 && (Number(row.availableMl) / Number(row.nominalMl)) * 100 <= threshold));
}

/** Осталось меньше одной средней заливки — такую бочку пора списывать, а не заказывать под неё масло. */
export const DEAD_STOCK_ML = 3_000;

export async function findDeadStockContainers(db: CrmDatabase = getDb()): Promise<LowContainer[]> {
  return db.prepare(`SELECT c.id, c.code, c.remaining_ml AS remainingMl, c.nominal_ml AS nominalMl, c.status,
      p.name AS productName, p.viscosity
    FROM containers c JOIN products p ON p.id = c.product_id
    WHERE c.status = 'open' AND c.remaining_ml > 0 AND c.remaining_ml < ?
    ORDER BY c.remaining_ml`).all<LowContainer>(DEAD_STOCK_ML);
}
