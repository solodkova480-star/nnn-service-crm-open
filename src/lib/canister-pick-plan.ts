/**
 * Набор канистр под литраж — для приёмки (11.10.2026). Клиент покупает
 * канистры целиком, поэтому стойка сама предлагает самый дешёвый набор, в
 * который литраж влезает: 4,4 л → «4 л + 1 л», а не «4 л + 4 л». Менеджер
 * правит счётчиками; это только подсказка по умолчанию.
 *
 * Файл без серверных зависимостей: его гоняют node-тесты и стойка.
 */

export type CanisterPackOption = {
  nominalMl: number;
  /** Сколько целых канистр этого объёма на полке. */
  count: number;
  /** Цена одной канистры клиенту, тиын. */
  priceTiyn: number;
};

export type CanisterSet = Record<number, number>;

/** Литры и сумма набора. */
export function canisterSetTotals(set: CanisterSet, packs: readonly CanisterPackOption[]): { volumeMl: number; priceTiyn: number; canisters: number } {
  let volumeMl = 0, priceTiyn = 0, canisters = 0;
  for (const pack of packs) {
    const count = Math.max(0, Math.min(pack.count, Math.floor(set[pack.nominalMl] ?? 0)));
    volumeMl += count * pack.nominalMl;
    priceTiyn += count * pack.priceTiyn;
    canisters += count;
  }
  return { volumeMl, priceTiyn, canisters };
}

/**
 * Самый дешёвый набор, которого хватает на литраж. При равной цене — меньше
 * лишних литров, потом меньше канистр. Не хватает всего, что на полке, —
 * берётся всё (стойка покажет, сколько не хватает). Перебор честный: фасовок
 * у масла две-три, и канистр под один мотор — единицы.
 */
export function cheapestCanisterSet(packs: readonly CanisterPackOption[], volumeMl: number): CanisterSet {
  const usable = packs.filter((pack) => pack.nominalMl > 0 && pack.count > 0).slice(0, 5);
  if (volumeMl <= 0 || usable.length === 0) return {};
  let best: { set: CanisterSet; priceTiyn: number; volumeMl: number; canisters: number } | null = null;
  const counts = new Array<number>(usable.length).fill(0);
  const visit = (index: number) => {
    if (index === usable.length) {
      const set: CanisterSet = {};
      usable.forEach((pack, position) => { if (counts[position] > 0) set[pack.nominalMl] = counts[position]; });
      const totals = canisterSetTotals(set, usable);
      if (totals.volumeMl < volumeMl) return;
      if (!best || totals.priceTiyn < best.priceTiyn
        || (totals.priceTiyn === best.priceTiyn && (totals.volumeMl < best.volumeMl
          || (totals.volumeMl === best.volumeMl && totals.canisters < best.canisters)))) {
        best = { set, ...totals };
      }
      return;
    }
    const pack = usable[index];
    // Больше, чем нужно на литраж с одной лишней канистрой, брать не бывает выгодно.
    const limit = Math.min(pack.count, Math.ceil(volumeMl / pack.nominalMl));
    for (let count = 0; count <= limit; count += 1) {
      counts[index] = count;
      visit(index + 1);
    }
    counts[index] = 0;
  };
  visit(0);
  if (best) return (best as { set: CanisterSet }).set;
  // На полке меньше, чем лить: всё, что есть.
  return Object.fromEntries(usable.map((pack) => [pack.nominalMl, pack.count]));
}
