// Форматтеры — один раз на модуль: new Intl.NumberFormat на каждый вызов
// заметно дорог, а стойка форматирует цену и остаток каждого масла каталога.
const moneyFormat = new Intl.NumberFormat("ru-KZ", { maximumFractionDigits: 0 });
const litersFormat = new Intl.NumberFormat("ru-KZ", { maximumFractionDigits: 2 });

export function formatMoney(tiyn: number) {
  return moneyFormat.format(tiyn / 100) + " ₸";
}

export function formatLiters(ml: number) {
  return litersFormat.format(ml / 1000) + " л";
}

export function formatDate(value: string) {
  return new Intl.DateTimeFormat("ru-KZ", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

/**
 * Дата без времени — для того, у чего времени нет: дня заказа поставщику, дня
 * накладной. formatDate такую строку разбирает как полночь UTC и дорисовывает
 * час по местному поясу, из-за чего «14 сентября» на экране становится
 * «14 сент., 05:00» — время, которого в документе не было.
 */
export function formatDay(value: string) {
  const [year, month, day] = value.slice(0, 10).split("-");
  if (!year || !month || !day) return value;
  return `${day}.${month}.${year}`;
}
