/**
 * Защита от опечатки в VIN, из-за которой у машины появляется вторая карточка.
 *
 * Менеджер набирает VIN руками и промахивается в одном знаке — O вместо 0, I
 * вместо 1. Система не узнаёт машину, заводит новую карточку с тем же
 * госномером и тем же владельцем, и дальше всё расходится: история замен и
 * пробег делятся пополам, наклейка-QR на стекле ведёт на старую карточку, а
 * проверка «по этой машине уже открыто задание» на новую не срабатывает — то
 * есть клиент может заплатить второй раз за ту же замену.
 *
 * Здесь два инструмента: проверка контрольного разряда настоящего VIN и поиск
 * близких по написанию номеров среди уже заведённых машин.
 */

const TRANSLITERATION: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

/** Похожие на вид знаки: именно на них строится большинство опечаток. */
const CONFUSABLE: Record<string, string> = {
  O: "0", Q: "0", D: "0", I: "1", L: "1", S: "5", B: "8", Z: "2", G: "6",
};

function canonical(value: string): string {
  return [...value.toUpperCase()].map((character) => CONFUSABLE[character] ?? character).join("");
}

/**
 * Настоящий ISO VIN — семнадцать знаков без I, O и Q. Всё остальное (japanese
 * frame, китайские и старые номера кузова) под правило не подпадает и
 * проверяться не должно.
 */
export function looksLikeIsoVin(value: string): boolean {
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(value.trim().toUpperCase());
}

/**
 * Контрольный разряд ISO 3779 (девятая позиция). У японского и корейского
 * внутреннего рынка он часто не считается, поэтому несовпадение — повод
 * переспросить, а не отказать.
 */
export function isoVinChecksumValid(value: string): boolean {
  const vin = value.trim().toUpperCase();
  if (!looksLikeIsoVin(vin)) return false;
  let sum = 0;
  for (let index = 0; index < 17; index += 1) {
    const character = vin[index];
    const digit = /\d/.test(character) ? Number(character) : TRANSLITERATION[character];
    if (digit === undefined) return false;
    sum += digit * WEIGHTS[index];
  }
  const remainder = sum % 11;
  const expected = remainder === 10 ? "X" : String(remainder);
  return vin[8] === expected;
}

/** Число правок, которыми одна строка превращается в другую. */
export function editDistance(left: string, right: string): number {
  if (left === right) return 0;
  const rows = left.length + 1;
  const columns = right.length + 1;
  let previous = Array.from({ length: columns }, (_, index) => index);
  for (let row = 1; row < rows; row += 1) {
    const current = [row];
    for (let column = 1; column < columns; column += 1) {
      const substitution = previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1);
      current[column] = Math.min(substitution, previous[column] + 1, current[column - 1] + 1);
    }
    previous = current;
  }
  return previous[columns - 1];
}

export type VinNeighbour = { id: number; vin: string; plate: string; distance: number; reason: "vin" | "plate" };

/**
 * Машины, которые могут оказаться той же самой. Совпадение госномера весомее
 * похожего VIN: номер менеджер видит на стекле и ошибается в нём реже.
 */
export function findVinNeighbours(
  candidate: { identifierKey: string; plate: string },
  existing: Array<{ id: number; identifierKey: string; plate: string }>,
): VinNeighbour[] {
  const key = candidate.identifierKey.toUpperCase();
  const plate = candidate.plate.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const canonicalKey = canonical(key);

  const neighbours: VinNeighbour[] = [];
  for (const row of existing) {
    const rowKey = row.identifierKey.toUpperCase();
    if (rowKey === key) continue;
    const rowPlate = row.plate.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (plate && rowPlate && plate === rowPlate) {
      neighbours.push({ id: row.id, vin: rowKey, plate: row.plate, distance: 0, reason: "plate" });
      continue;
    }
    // Сравниваем и как есть, и приведя похожие знаки к одному виду: «O» против
    // «0» на глаз не отличить, и такая пара — почти наверняка одна машина.
    // Полное совпадение после такого приведения — самый сильный сигнал, и
    // считать его нулевым расстоянием (то есть «это она и есть») нельзя:
    // сами номера всё-таки разные, и в базе это две разные записи.
    if (Math.abs(rowKey.length - key.length) > 2) continue;
    const canonicalDistance = editDistance(canonical(rowKey), canonicalKey);
    const distance = Math.min(editDistance(rowKey, key), canonicalDistance === 0 ? 1 : canonicalDistance);
    if (distance <= 2) {
      neighbours.push({ id: row.id, vin: rowKey, plate: row.plate, distance, reason: "vin" });
    }
  }
  return neighbours.sort((left, right) => left.distance - right.distance);
}
