/**
 * Одно масло — одна карточка каталога.
 *
 * Приход по накладной заводил новую карточку на каждую строку «новой
 * позиции»: канистры 4 л и 1 л одного масла, бочка и канистры Divinol ASN,
 * пары MOBIL SUPER — по две карточки на масло. Цену вбивали в одну, вторая
 * стояла на стойке с «цена не задана», остаток делился на две строки, а
 * стойка показывала одно масло дважды.
 *
 * Здесь — одно правило «это то же масло» для прихода (класть в существующую
 * карточку) и для склейки уже заведённых дублей. Правило осторожное: то же
 * название с точностью до регистра, пробелов и пустых скобок, та же вязкость
 * и тот же род жидкости. «LUBE GDI» и «LUBE GDI SN GF-5» — разные карточки:
 * по названию не скажешь, что это одно масло.
 *
 * Файл без server-only: его гоняют тесты и использует экран склада.
 */

export type OilIdentity = { name: string; viscosity: string; category?: string | null };

/** «LUBE GDI ( )» → «lube gdi»; «Divinol  ASN» → «divinol asn». */
export function normalizeOilName(name: string): string {
  return String(name ?? "")
    .toLocaleLowerCase("ru-RU")
    .replace(/\(\s*\)/g, " ")
    .replace(/[«»"']/g, "")
    .replace(/\s+/g, " ")
    .replace(/[\s.,;:\-–—]+$/g, "")
    .trim();
}

/** Вязкость без пробелов и с дефисом: «5w30», «5W 30» → «5W-30». */
export function normalizeOilViscosity(viscosity: string): string {
  const text = String(viscosity ?? "").toUpperCase().replace(/\s+/g, "");
  const grade = text.match(/^(\d{1,2})W-?(\d{1,2})$/);
  return grade ? `${grade[1]}W-${grade[2]}` : text;
}

/** Ключ «то же масло». Пустое название — без ключа: такое не склеиваем. */
export function oilDuplicateKey(product: OilIdentity): string {
  const name = normalizeOilName(product.name);
  if (name.length < 2) return "";
  return `${String(product.category ?? "oil").toLowerCase()}|${normalizeOilViscosity(product.viscosity)}|${name}`;
}

export type DuplicateCandidate = OilIdentity & {
  id: number;
  /** Позиция из встроенного каталога — убирать её нельзя (синхронизация воскресит). */
  isCatalog: boolean;
  /** Своя цена вбита руками (бочка или канистра). */
  hasManualPrice: boolean;
  liveDrums: number;
  liveCanisters: number;
  containers: number;
};

export type DuplicateGroup<T extends DuplicateCandidate> = { key: string; survivor: T; others: T[] };

/**
 * Кто остаётся карточкой масла: каталожная позиция; затем та, где вбита цена;
 * затем с живой бочкой; затем с большей тарой; затем старшая по номеру.
 */
export function pickSurvivor<T extends DuplicateCandidate>(group: T[]): T {
  return [...group].sort((left, right) =>
    Number(right.isCatalog) - Number(left.isCatalog)
    || Number(right.hasManualPrice) - Number(left.hasManualPrice)
    || Number(right.liveDrums > 0) - Number(left.liveDrums > 0)
    || right.containers - left.containers
    || left.id - right.id)[0];
}

/** Группы дублей: в каждой — выжившая карточка и те, что вольются в неё. */
export function groupOilDuplicates<T extends DuplicateCandidate>(products: T[]): Array<DuplicateGroup<T>> {
  const byKey = new Map<string, T[]>();
  for (const product of products) {
    const key = oilDuplicateKey(product);
    if (!key) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), product]);
  }
  const groups: Array<DuplicateGroup<T>> = [];
  for (const [key, list] of byKey) {
    if (list.length < 2) continue;
    // Две каталожные позиции не склеиваются: убрать каталожную нельзя.
    if (list.filter((item) => item.isCatalog).length > 1) continue;
    const survivor = pickSurvivor(list);
    groups.push({ key, survivor, others: list.filter((item) => item.id !== survivor.id) });
  }
  return groups.sort((left, right) => left.survivor.name.localeCompare(right.survivor.name, "ru"));
}

/** Существующая карточка того же масла для прихода, если есть. */
export function findSameOil<T extends OilIdentity & { id: number }>(products: T[], input: OilIdentity): T | null {
  const key = oilDuplicateKey(input);
  if (!key) return null;
  return products.filter((product) => oilDuplicateKey(product) === key).sort((left, right) => left.id - right.id)[0] ?? null;
}
