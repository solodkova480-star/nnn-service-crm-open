import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { liveOrderReservation } from "@/lib/stock-reservation";
import { containerSalePrice } from "@/lib/oil-pricing";

/**
 * Списание масла из нескольких бочек одного продукта.
 *
 * Работа была намертво привязана к одной бочке: сколько назначили при
 * приёмке, из той и списывай. В цехе это выглядело так — в бочке осталось три
 * литра, машине нужно четыре, механик доливает из новой бочки, а закрыть
 * работу не может: «в назначенной бочке недостаточно масла». Донья при этом
 * копились мёртвым грузом, потому что ни один заказ на них не назначался.
 *
 * Здесь списание идёт по цепочке: сначала назначенная бочка, потом остальные
 * открытые того же продукта, потом запечатанные. Каждое списание — отдельная
 * строка в журнале, поэтому остаток по каждой бочке сходится сам собой.
 */
export type FluidDraw = {
  containerId: number;
  containerCode: string;
  volumeMl: number;
  balanceMl: number;
};

export class InsufficientFluidError extends Error {
  // Поле объявлено отдельно, а не параметром конструктора: сокращённая запись
  // не переживает запуск тестов напрямую через Node, и весь модуль вместе с
  // закрытием работы механиком оказывался непроверяемым.
  readonly availableMl: number;

  constructor(availableMl: number, message: string) {
    super(message);
    this.availableMl = availableMl;
    this.name = "InsufficientFluidError";
  }
}

type DrawInput = {
  productId: number;
  /** Бочка, назначенная при приёмке: с неё начинаем. */
  preferredContainerId: number;
  volumeMl: number;
  /** Позиция работы: её собственный резерв не должен мешать списанию. */
  itemId: number;
  /**
   * Масло уже в машине — закрытие работы не должно падать из-за склада.
   *
   * Без флага нехватка — отказ (так списывается жидкость под услугу при
   * оплате: там ещё можно поправить объём). С флагом списывается сколько
   * есть: сначала свободное, потом то, что числится обещанным другим работам
   * (физически масло взяли из той же бочки, и книга должна это видеть), и
   * только когда тара пуста физически — остаток не списывается вовсе. В минус
   * бочка не уходит; недостачу вызывающий видит как разницу между volumeMl и
   * суммой списаний и пишет её в журнал.
   */
  allowShortfall?: boolean;
  /**
   * С allowShortfall: добирать ли сверх свободного то, что обещано другим
   * работам и заказам. По умолчанию да — масло уже в машине, книга должна
   * видеть, откуда его взяли. Жидкость под услугу списывается при оплате, до
   * заливки: там чужой резерв не трогаем (иначе канистра, отложенная под
   * заказ клиента, «пустеет» по книге без продажи) — чего не хватило свободного,
   * вызывающий записывает недостачей.
   */
  shortfallFromReserved?: boolean;
};

/** Свободный остаток бочки: физический минус то, что обещано другим работам. */
/**
 * Сколько в ёмкости можно взять прямо сейчас: физический остаток минус то, что
 * уже обещано незакрытым работам. Общий и для заливки, и для продажи со
 * склада — иначе канистру продали бы из-под механика, который её ждёт.
 */
export function availableExpression(db: CrmDatabase) {
  return `c.remaining_ml - COALESCE((
      SELECT SUM(ji.expected_volume_ml) FROM service_job_items ji
      JOIN service_jobs sj ON sj.id = ji.job_id
      WHERE ji.container_id = c.id AND sj.status IN ('ready','in_progress')
        AND ji.actual_volume_ml IS NULL AND ji.id <> ?
    ), 0) - COALESCE((
      SELECT SUM(o.expected_volume_ml) FROM orders o
      WHERE o.container_id = c.id AND ${liveOrderReservation(db)}
    ), 0)`;
}

export async function drawFluid(tx: CrmDatabase, input: DrawInput): Promise<FluidDraw[]> {
  const { productId, preferredContainerId, volumeMl, itemId } = input;
  // Добираем только из тары того же вида, что назначенная: на посту льют из
  // бочек, канистры стоят на полке на продажу. Раньше вид не учитывался и
  // среди запечатанных первой шла самая маленькая по остатку — то есть
  // литровая розничная канистра вскрывалась раньше новой 200-литровой бочки,
  // и владелец видел «продана» канистру, которой никто не касался.
  const preferred = await tx.prepare("SELECT kind FROM containers WHERE id = ?").get<{ kind: string | null }>(preferredContainerId);
  const kind = preferred?.kind === "canister" ? "canister" : "drum";
  const pick = (sameKind: boolean) => tx.prepare(`SELECT c.id, c.code, c.remaining_ml AS remainingMl, c.status,
      ${availableExpression(tx)} AS availableMl
    FROM containers c
    WHERE c.product_id = ? AND c.status IN ('open','sealed') AND ${sameKind ? "COALESCE(c.kind, 'drum') = ?" : "COALESCE(c.kind, 'drum') <> ?"}
    ORDER BY CASE WHEN c.id = ? THEN 0 ELSE 1 END,
      CASE c.status WHEN 'open' THEN 0 ELSE 1 END,
      -- Открытые — сначала дочищаем початые (меньший остаток), запечатанные — по порядку прихода, а не по объёму.
      CASE c.status WHEN 'open' THEN c.remaining_ml ELSE c.id END, c.opened_at, c.id
    FOR UPDATE`)
    .all<{ id: number; code: string; remainingMl: number; status: string; availableMl: number }>(itemId, productId, kind, preferredContainerId);
  // Чужой вид тары — только когда своего не хватает вовсе: лучше долить из
  // канистры, чем не закрыть работу, но это идёт в конец очереди.
  const same = await pick(true);
  const sameAvailable = same.reduce((sum, row) => sum + Math.max(0, Number(row.availableMl)), 0);
  const candidates = sameAvailable >= volumeMl ? same : [...same, ...await pick(false)];

  const totalAvailable = candidates.reduce((sum, row) => sum + Math.max(0, Number(row.availableMl)), 0);
  if (totalAvailable < volumeMl && !input.allowShortfall) {
    throw new InsufficientFluidError(
      totalAvailable,
      // Механик не может отменять чужие заказы и не должен переписывать
      // фактический объём под остаток: масло уже в машине. Дальше — менеджер.
      `Свободного масла этого типа осталось ${(totalAvailable / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л — меньше, чем залито. Позовите менеджера: нужен пересчёт остатка или приход, работу закроют после.`,
    );
  }

  const draws: FluidDraw[] = [];
  let left = volumeMl;
  for (const candidate of candidates) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, Number(candidate.availableMl)));
    if (take <= 0) continue;
    const updated = await tx.prepare(`UPDATE containers
      SET remaining_ml = remaining_ml - ?,
        status = CASE WHEN remaining_ml - ? = 0 THEN 'empty' ELSE 'open' END,
        opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP)
      WHERE id = ? AND remaining_ml >= ?
      RETURNING remaining_ml AS balance`)
      .get<{ balance: number }>(take, take, candidate.id, take);
    // Между выборкой и списанием остаток мог увести параллельный заказ:
    // пропускаем бочку и добираем из следующей.
    if (!updated) continue;
    draws.push({ containerId: Number(candidate.id), containerCode: String(candidate.code), volumeMl: take, balanceMl: Number(updated.balance) });
    left -= take;
  }

  // Свободного не хватило, а масло уже залито: добираем из физического
  // остатка той же тары, даже если он числится за другими работами. Иначе
  // бочка по книге полнее, чем в цеху, и следующая машина приедет к пустой.
  // Минуса не будет: берём не больше, чем физически лежит в таре.
  if (left > 0 && input.allowShortfall && input.shortfallFromReserved !== false) {
    for (const candidate of candidates) {
      if (left <= 0) break;
      const drawn = draws.find((draw) => draw.containerId === Number(candidate.id));
      const physicalLeftMl = Number(candidate.remainingMl) - (drawn?.volumeMl ?? 0);
      const take = Math.min(left, Math.max(0, physicalLeftMl));
      if (take <= 0) continue;
      const updated = await tx.prepare(`UPDATE containers
        SET remaining_ml = remaining_ml - ?,
          status = CASE WHEN remaining_ml - ? = 0 THEN 'empty' ELSE 'open' END,
          opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND remaining_ml >= ?
        RETURNING remaining_ml AS balance`)
        .get<{ balance: number }>(take, take, candidate.id, take);
      if (!updated) continue;
      // Одна тара — одна строка в журнале: свободное и добранное сверх него
      // складываются, чтобы владелец не видел две строки на одну бочку.
      if (drawn) {
        drawn.volumeMl += take;
        drawn.balanceMl = Number(updated.balance);
      } else {
        draws.push({ containerId: Number(candidate.id), containerCode: String(candidate.code), volumeMl: take, balanceMl: Number(updated.balance) });
      }
      left -= take;
    }
  }

  if (left > 0 && !input.allowShortfall) {
    throw new InsufficientFluidError(
      volumeMl - left,
      "Свободное масло разобрали другие заказы, пока закрывалась работа. Обновите очередь и повторите.",
    );
  }
  return draws;
}

/**
 * Цена литра клиенту из конкретной тары на этот момент — та же формула, что в
 * приёмке и на складе: ценник тары → своя цена канистры/поста → наценка →
 * прайс каталога. Пишется в строку списания, чтобы маржа за прошлые периоды
 * не менялась от сегодняшней наценки.
 */
export async function containerClientPricePerLiter(
  tx: CrmDatabase,
  containerId: number,
  markups: { drum: number; canister: number; wholesale: number },
  /** Клиент от СТО-партнёра платит за масло как СТО — по опту (закупка, 0 % по умолчанию). */
  buyer: "client" | "workshop" = "client",
  workshopMarkupPercent: number | null = null,
): Promise<number> {
  const row = await tx.prepare(`SELECT c.kind, c.cost_per_liter_tiyn AS costPerLiterTiyn, c.sale_price_per_liter_tiyn AS containerManualPrice,
      p.price_per_liter_tiyn AS catalogPriceTiyn, p.markup_percent AS productMarkup,
      p.sale_price_per_liter_tiyn AS productManualPrice, p.canister_sale_price_per_liter_tiyn AS productCanisterManualPrice
    FROM containers c JOIN products p ON p.id = c.product_id WHERE c.id = ?`)
    .get<{ kind: string | null; costPerLiterTiyn: number; containerManualPrice: number | null; catalogPriceTiyn: number; productMarkup: number | null; productManualPrice: number | null; productCanisterManualPrice: number | null }>(containerId)
    // База без свежих колонок: цену не фиксируем, отчёт возьмёт сегодняшнюю.
    .catch(() => undefined);
  if (!row) return 0;
  return containerSalePrice({
    kind: row.kind === "canister" ? "canister" : "drum",
    costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
    productMarkupPercent: row.productMarkup,
    productManualPricePerLiterTiyn: row.productManualPrice,
    productCanisterManualPricePerLiterTiyn: row.productCanisterManualPrice,
    containerManualPricePerLiterTiyn: row.containerManualPrice,
    catalogPricePerLiterTiyn: Number(row.catalogPriceTiyn ?? 0),
    buyer,
    workshopMarkupPercent,
    markups,
  }).pricePerLiterTiyn;
}
