/**
 * Порядок артикулов внутри одной категории фильтра.
 *
 * Правило сервиса: первым идёт SCT, следом аналоги — JS Asakashi, MANN, WIX и
 * остальные. Но точность важнее источника: артикул, найденный по самой
 * модификации, надёжнее подобранного по модели, каким бы каталогом он ни был
 * назван. Поэтому ключей сортировки два, и первый из них — точность.
 *
 * Зачем это в общем модуле, а не на экране. Менеджер называет клиенту артикул,
 * механик ставит деталь, а между ними лежит сохранённое задание. Пока порядок
 * выстраивал каждый экран по-своему, они могли показать разное: у менеджера
 * артикул выбирался поиском по списку, у механика бралась просто первая
 * позиция, а в задание уходил список в том порядке, в каком ответили каталоги.
 * Правило одно на всех, и живёт оно здесь.
 */

/**
 * Всё, что нужно для сортировки: откуда артикул и насколько точно он подошёл.
 *
 * Оба поля необязательные: тот же порядок применяется к спискам из
 * сохранённого задания, где данные могли записаться неполными.
 */
export type OrderableFilter = { source?: string; confidence?: string };

/** Предпочитаемый каталог: с ним сервис работает постоянно, его и называют первым. */
const PREFERRED_SOURCE = /SCT/i;

function rank(item: OrderableFilter): number {
  const byConfidence = item.confidence === "exact" ? 0 : 2;
  const bySource = PREFERRED_SOURCE.test(item.source ?? "") ? 0 : 1;
  return byConfidence + bySource;
}

/**
 * Отсортировать список: точные вперёд, внутри равных — SCT, дальше порядок
 * каталогов сохраняется. Исходный массив не меняется.
 */
export function orderFilters<T extends OrderableFilter>(filters: readonly T[] | undefined | null): T[] {
  return [...(filters ?? [])]
    .map((item, index) => ({ item, index }))
    .sort((left, right) => rank(left.item) - rank(right.item) || left.index - right.index)
    .map((entry) => entry.item);
}

/** Тот артикул, который сервис предлагает ставить. */
export function preferredFilter<T extends OrderableFilter>(filters: readonly T[] | undefined | null): T | undefined {
  return orderFilters(filters)[0];
}

/**
 * Разложить категорию на «этот ставим» и «вот аналоги».
 *
 * Раньше главный артикул искали по списку, а в аналоги отдавали хвост с первой
 * позиции. Стоило предпочитаемому каталогу оказаться не первым в ответе — и он
 * показывался дважды: крупно как выбранный и ещё раз в списке под ним.
 */
export function splitFilters<T extends OrderableFilter>(filters: readonly T[] | undefined | null): { primary?: T; alternatives: T[] } {
  const ordered = orderFilters(filters);
  return { primary: ordered[0], alternatives: ordered.slice(1) };
}
