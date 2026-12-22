/**
 * Китайские обозначения моторов Toyota ↔ глобальные.
 *
 * Toyota в Китае (GAC/FAW Toyota) печатает у того же двигателя другую букву в
 * коде: 2.0 Dynamic Force — M20A-FKS в мире и M20C/M20E-FKS в КНР, 2.5 —
 * A25A против A25C/A25D/A25G/A25H, 1.2 турбо — 8NR против 9NR. Каталоги
 * TecDoc знают только глобальный код, и строгое сравнение кодов выбрасывало
 * правильную модификацию: китайский Wildlander (RAV4) с M20C оставался без
 * фильтров, хотя объём и мощность совпадали.
 *
 * Здесь китайский код дополняется глобальным собратом — тем же двигателем на
 * другом рынке. Источники: Wikipedia EN «Toyota Dynamic Force engine»,
 * «Toyota NR engine», страницы моделей GAC/FAW Toyota (проверено 16.09.2026).
 * Список закрытый: только пары с одним семейством, объёмом и типом впрыска.
 */
const SIBLINGS: Record<string, string[]> = {
  // 2.0 Dynamic Force, бензин (Wildlander, Frontlander, Levin GT, Izoa, Venza, Allion)
  M20CFKS: ["M20A-FKS"],
  M20EFKS: ["M20A-FKS"],
  M20DFKS: ["M20A-FKS"],
  // 2.0 Dynamic Force, гибрид (Frontlander HEV, Izoa HEV, Corolla Cross HEV)
  M20FFXS: ["M20A-FXS"],
  M20BFXS: ["M20A-FXS"],
  M20GFXS: ["M20A-FXS"],
  // 2.5 Dynamic Force, бензин (Wildlander 2.5, Highlander China)
  A25CFKS: ["A25A-FKS"],
  A25GFKS: ["A25A-FKS"],
  // 2.5 Dynamic Force, гибрид (Wildlander HEV, Venza HEV, Highlander HEV, Crown Kluger)
  A25DFXS: ["A25A-FXS"],
  A25HFXS: ["A25A-FXS"],
  // 1.2 турбо (Levin 1.2T)
  "9NRFTS": ["8NR-FTS"],
  // 1.5 Dynamic Force трёхцилиндровый (Levin 1.5, Yaris Cross China)
  M15BFKS: ["M15A-FKS"],
  M15CFKS: ["M15A-FKS"],
  // 2.5 Dynamic Force гибрид сборки FAW (RAV4/Harrier/Crown Kluger/Avalon HEV)
  A25FFXS: ["A25A-FXS"],
  // Старые семейства: китайские каталоги печатают свой индекс у того же мотора.
  // 1.8 гибрид (Corolla/Levin 双擎) — глобально 2ZR-FXE; 2.5 (Camry XV50, RAV4 XA40) — 2AR-FE.
  "8ZRFXE": ["2ZR-FXE"],
  "5ARFE": ["2AR-FE"],
};

/**
 * Китайские таблицы параметров печатают код без суффикса впрыска: «M20C»,
 * «A25D», «M15B». Такой короткий код дополняется собратьями всех полных
 * форм с тем же началом (M20C → M20C-FKS → M20A-FKS); короче четырёх
 * знаков не расширяем — «M20» подошёл бы ко всему семейству.
 */
function siblingsForKey(key: string): string[] {
  const direct = SIBLINGS[key];
  if (direct) return direct;
  if (key.length < 4) return [];
  const result: string[] = [];
  for (const [known, siblings] of Object.entries(SIBLINGS)) {
    if (!known.startsWith(key)) continue;
    for (const sibling of siblings) if (!result.includes(sibling)) result.push(sibling);
  }
  return result;
}

const compact = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Код как есть плюс его глобальные собратья; без собратьев — только сам код. */
export function engineCodeSiblings(code: string): string[] {
  const key = compact(code);
  const siblings = siblingsForKey(key);
  return [code, ...siblings.filter((sibling) => compact(sibling) !== key)];
}

/** Расширить список кодов собратьями, без дублей и пустых. */
export function expandEngineCodes(codes: ReadonlyArray<string | undefined>): string[] {
  const result: string[] = [];
  for (const code of codes) {
    if (!code) continue;
    for (const candidate of engineCodeSiblings(code)) {
      if (!result.some((known) => compact(known) === compact(candidate))) result.push(candidate);
    }
  }
  return result;
}
