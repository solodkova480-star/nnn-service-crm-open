/**
 * Какие номера страниц показать в листалке (07.11.2026). Накладная на 319
 * фильтров — 22 страницы, и 22 кнопки разъезжались в два ряда, «Дальше»
 * уезжала под них. Теперь до 9 страниц — все номера, больше — первая,
 * последняя и по две вокруг открытой, разрывы — «…»: «1 … 4 5 6 7 8 … 22».
 */
export type PageSlot = number | "gap";

export function pageWindow(page: number, pages: number): PageSlot[] {
  if (pages <= 9) return Array.from({ length: pages }, (_, index) => index);
  const shown = [...new Set([0, pages - 1, page - 2, page - 1, page, page + 1, page + 2])]
    .filter((index) => index >= 0 && index < pages)
    .sort((left, right) => left - right);
  const slots: PageSlot[] = [];
  shown.forEach((index, position) => {
    if (position > 0 && index - shown[position - 1] > 1) slots.push("gap");
    slots.push(index);
  });
  return slots;
}
