/**
 * Производитель масла из названия продукта каталога: названия хранятся одной
 * строкой («United Oil XTG PLUS 10W-40», «Kroon-Oil Emperol 5W-40»), а
 * дашборд бочек и картотека выбора масла группируют их по брендам.
 */

const TWO_WORD_BRANDS: Array<[RegExp, string]> = [
  [/^UNITED\b/, "United Oil"],
  [/^KROON[\s-]?OIL\b/, "Kroon-Oil"],
  [/^EURO[\s-]?GULF\b/, "Euro Gulf"],
  [/^LIQUI[\s-]?MOLY\b/, "Liqui Moly"],
  [/^SHELL\b/, "Shell"],
  [/^MOBIL\b/, "Mobil"],
  [/^CASTROL\b/, "Castrol"],
  [/^MOTUL\b/, "Motul"],
  [/^RAVENOL\b/, "RAVENOL"],
  [/^DIVINOL\b/, "Divinol"],
  [/^TOTAL\b/, "TotalEnergies"],
];

export function productBrand(name: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "Прочее";
  const upper = trimmed.toUpperCase();
  for (const [pattern, brand] of TWO_WORD_BRANDS) {
    if (pattern.test(upper)) return brand;
  }
  return trimmed.split(/\s+/)[0];
}

/** Имя продукта без префикса бренда — для компактных карточек. */
export function productNameWithoutBrand(name: string, brand: string): string {
  const trimmed = (name ?? "").trim();
  const compact = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "");
  const words = trimmed.split(/\s+/);
  let cut = 0;
  let consumed = "";
  for (const word of words) {
    const next = consumed + compact(word);
    if (compact(brand).startsWith(next) && next.length <= compact(brand).length) {
      consumed = next;
      cut += 1;
      if (consumed === compact(brand)) break;
    } else break;
  }
  const rest = words.slice(consumed === compact(brand) ? cut : 0).join(" ").trim();
  return rest || trimmed;
}
