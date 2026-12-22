import type { CrmDatabase } from "@/lib/database";

/**
 * Резерв масла под незакрытые заказы старого клиентского потока.
 *
 * Заказ из `orders` (клиент сам грузил чек и получал QR) держит объём в бочке,
 * пока не закрыт механиком. Проблема в том, что закрыть его можно только живым
 * сервисным токеном, а тот живёт десять минут: клиент не доехал — заказ навсегда
 * остаётся в статусе «authorized», и масло из бочки навсегда вычитается из
 * доступного остатка. Роута отмены заказа в проекте нет, поэтому бочка тихо
 * «пустеет» при физически полном остатке, и приёмка начинает отвечать «нет
 * доступной бочки».
 *
 * Поэтому резерв держится только сутки: за это время машину либо обслужили,
 * либо заказ брошен. Само масло при этом не списывается — списание происходит
 * только при закрытии работы, так что ошибиться в минус остаток нельзя.
 */
export const ABANDONED_ORDER_HOURS = 24;

/**
 * Условие «этот заказ ещё держит масло» для подзапросов резерва.
 *
 * Дата сравнивается по-разному: в Postgres created_at — timestamptz, а в SQLite
 * текст вида «2026-08-27 17:36:12» через пробел, который побайтово меньше любой
 * ISO-строки с «T». Без приведения разделителя условие в SQLite всегда было бы
 * ложным.
 */
export function liveOrderReservation(db: CrmDatabase, alias = "o"): string {
  const cutoff = new Date(Date.now() - ABANDONED_ORDER_HOURS * 3_600_000).toISOString();
  const createdAt = db.dialect === "postgres" ? `${alias}.created_at` : `replace(${alias}.created_at, ' ', 'T')`;
  return `${alias}.status IN ('awaiting_payment','receipt_verified','authorized') AND ${createdAt} >= '${cutoff}'`;
}

/**
 * Сколько масла в бочке уже обещано открытым работам.
 *
 * Физический остаток и доступный — разные числа, и владелец до сих пор видел
 * только первый: бочка показывалась полной, а приёмка отвечала «нет доступной
 * бочки». Подзапрос возвращает миллилитры, зажатые незакрытыми работами и
 * заказами прошлого потока.
 */
export function containerReservationSql(db: CrmDatabase, alias = "c"): string {
  return `(COALESCE((
      SELECT SUM(ji.expected_volume_ml) FROM service_job_items ji
      JOIN service_jobs sj ON sj.id = ji.job_id
      WHERE ji.container_id = ${alias}.id AND sj.status IN ('ready','in_progress') AND ji.actual_volume_ml IS NULL
    ), 0) + COALESCE((
      SELECT SUM(o.expected_volume_ml) FROM orders o
      WHERE o.container_id = ${alias}.id AND ${liveOrderReservation(db)}
    ), 0))`;
}
