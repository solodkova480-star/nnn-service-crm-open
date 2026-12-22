import "server-only";
import type { CrmDatabase } from "@/lib/database";
import { containerClientPricePerLiter } from "@/lib/fluid-draw.server";
import { containerReservationSql } from "@/lib/stock-reservation";
import { storageMarkups } from "@/lib/storage.server";

/**
 * Масло канистрами штуками (11.10.2026, просьба менеджера: «отметил 4 и 1 литр —
 * вышло 5»). Клиент покупает канистры целиком: платит цену канистр, а не
 * «литры × цена литра», и забирает остаток из открытой канистры.
 *
 * Поэтому отмеченные канистры списываются со склада сразу при оплате — как
 * антифриз под услугу: они проданы. Закрытие работы их второй раз не трогает
 * (доливает со склада только то, что залили сверх купленного), отмена заказа
 * или снятие позиции возвращает их на полку. Строки журнала склада помечены
 * тегом позиции — по нему находится, что вернуть.
 */

export type CanisterPick = { nominalMl: number; count: number };
export type PickedCanister = { id: number; code: string; nominalMl: number; pricePerLiterTiyn: number };

/** Метка строк журнала склада для канистр одной позиции работы. */
export const canisterPickTag = (itemId: number) => `[канистры позиции ${itemId}]`;

export class CanisterPickError extends Error {}

/** Сумма литров отмеченных канистр. */
export const pickedVolumeMl = (picks: readonly CanisterPick[]) => picks.reduce((sum, pick) => sum + pick.nominalMl * pick.count, 0);

/**
 * Выбрать целые свободные канистры под отметку менеджера — в том же порядке,
 * что выдаёт склад (початая полная, потом запечатанные по приходу). Целая —
 * остаток равен объёму и ничего не обещано другим работам: продаём канистру,
 * а не её часть. Не хватает канистр нужного объёма — отказ с числом на полке.
 */
export async function pickCanisters(tx: CrmDatabase, productId: number, picks: readonly CanisterPick[], productName: string): Promise<PickedCanister[]> {
  const chosen: PickedCanister[] = [];
  const markups = await canisterMarkups(tx);
  for (const pick of picks) {
    const rows = await tx.prepare(`SELECT c.id, c.code, c.nominal_ml AS nominalMl FROM containers c
        WHERE c.product_id = ? AND c.kind = 'canister' AND c.nominal_ml = ? AND c.status IN ('open', 'sealed')
          AND c.remaining_ml >= c.nominal_ml AND c.remaining_ml - ${containerReservationSql(tx)} >= c.nominal_ml
        ORDER BY CASE c.status WHEN 'open' THEN 0 ELSE 1 END, c.opened_at, c.id
        LIMIT ? FOR UPDATE`)
      .all<{ id: number; code: string; nominalMl: number }>(productId, pick.nominalMl, pick.count);
    if (rows.length < pick.count) {
      const liters = (pick.nominalMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 });
      throw new CanisterPickError(`«${productName}»: целых канистр по ${liters} л на складе ${rows.length}, а отмечено ${pick.count} — уберите лишние или выберите другой объём`);
    }
    for (const row of rows) {
      chosen.push({
        id: Number(row.id), code: String(row.code), nominalMl: Number(row.nominalMl),
        pricePerLiterTiyn: await containerClientPricePerLiter(tx, Number(row.id), markups),
      });
    }
  }
  return chosen;
}

/** Списать выбранные канистры целиком — продажа клиенту в момент оплаты. */
export async function drawPickedCanisters(tx: CrmDatabase, input: { jobId: number; itemId: number; canisters: readonly PickedCanister[]; jobCode: string }): Promise<void> {
  for (const canister of input.canisters) {
    const updated = await tx.prepare(`UPDATE containers SET remaining_ml = 0, status = 'empty', opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND remaining_ml >= ? RETURNING remaining_ml AS balance`)
      .get<{ balance: number }>(canister.id, canister.nominalMl);
    // Между выбором и списанием канистру увёл параллельный заказ — отказ целиком:
    // деньги посчитаны за неё, полканистры клиенту не продать.
    if (!updated) throw new CanisterPickError(`Канистру ${canister.code} только что забрал другой заказ — оформите приёмку ещё раз`);
    await tx.prepare(`INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn)
        VALUES (?, ?, 'service', ?, 0, ?, ?)`)
      .run(canister.id, input.jobId, -canister.nominalMl,
        `${canisterPickTag(input.itemId)} Канистра продана целиком с заказом ${input.jobCode}`.slice(0, 300),
        canister.pricePerLiterTiyn > 0 ? canister.pricePerLiterTiyn : null);
  }
}

/**
 * Вернуть канистры позиции на полку: заказ отменили или позицию сняли до
 * заливки. Долг считается по журналу — списано под меткой минус уже
 * возвращено, — поэтому второй вызов ничего не задвоит. Полностью вернувшаяся
 * канистра снова «запечатана»: её не открывали. Возвращает миллилитры.
 */
export async function returnPickedCanisters(tx: CrmDatabase, input: { jobId: number; itemId: number; note: string }): Promise<number> {
  const balances = await tx.prepare(`SELECT container_id AS containerId,
        SUM(CASE WHEN type = 'service' AND delta_ml < 0 THEN -delta_ml ELSE 0 END) AS drawnMl,
        SUM(CASE WHEN type = 'adjustment' AND delta_ml > 0 THEN delta_ml ELSE 0 END) AS returnedMl,
        MAX(CASE WHEN type = 'service' THEN sale_price_per_liter_tiyn END) AS pricePerLiterTiyn
      FROM stock_movements WHERE job_id = ? AND type IN ('service', 'adjustment') AND note LIKE ?
      GROUP BY container_id ORDER BY MIN(id)`)
    .all<{ containerId: number; drawnMl: number; returnedMl: number; pricePerLiterTiyn: number | null }>(input.jobId, `${canisterPickTag(input.itemId)}%`)
    .catch(() => []);
  let returnedMl = 0;
  for (const balance of balances) {
    const owedMl = Number(balance.drawnMl ?? 0) - Number(balance.returnedMl ?? 0);
    if (owedMl <= 0) continue;
    const updated = await tx.prepare(`UPDATE containers
        SET remaining_ml = remaining_ml + ?,
          status = CASE WHEN remaining_ml + ? >= nominal_ml THEN 'sealed' ELSE 'open' END
        WHERE id = ? AND remaining_ml + ? <= nominal_ml RETURNING remaining_ml AS balance`)
      .get<{ balance: number }>(owedMl, owedMl, Number(balance.containerId), owedMl);
    if (!updated) continue;
    await tx.prepare(`INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn)
        VALUES (?, ?, 'adjustment', ?, ?, ?, ?)`)
      .run(Number(balance.containerId), input.jobId, owedMl, Number(updated.balance), `${canisterPickTag(input.itemId)} ${input.note}`.slice(0, 300),
        balance.pricePerLiterTiyn === null || balance.pricePerLiterTiyn === undefined ? null : Number(balance.pricePerLiterTiyn));
    returnedMl += owedMl;
  }
  return returnedMl;
}

/** Канистры позиции, отмеченные на приёмке (из selection_evidence), — для закрытия работы. */
export function evidencePickedVolumeMl(evidence: Record<string, unknown>): number {
  const picked = evidence.canisterPicks as { totalMl?: unknown } | undefined;
  const total = Number(picked?.totalMl ?? 0);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function canisterMarkups(tx: CrmDatabase) {
  return storageMarkups(tx).catch(() => ({ drum: 30, canister: 40, wholesale: 0 }));
}
