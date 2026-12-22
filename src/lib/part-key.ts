/**
 * Ключ артикула для сравнения подбора со складом.
 *
 * Каталог пишет «SM-106», приёмщик на складе — «SM106» или «sct sm 106».
 * Это одна деталь, и находиться она должна по любому написанию. Модуль без
 * серверных зависимостей: тем же ключом форма приёмки подсвечивает, что из
 * подобранного лежит на полке.
 */

/** Только буквы и цифры, верхний регистр — разделители и регистр не значат ничего. */
export function partKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9А-Я]/gu, "");
}

/** Каталог отдаёт несколько номеров через «/» или «,» — «A28846 / MFA-969» — сверяем каждый. */
export function splitPartNumbers(value: string): string[] {
  return value.split(/[/,;]/).map((part) => part.trim()).filter((part) => partKey(part).length >= 3);
}

/**
 * Артикул SCT → ключ той же детали под маркой поставщика на нашей полке.
 *
 * Каталог отвечает «SH 4025 P», а на складе тот же фильтр лежит как
 * «SPH-4025»: поставщик ведёт свою нумерацию — буква серии та же, перед ней
 * «P», у фильтров коробки — «T» (SG 1084 → STG-1084). Без этого правила
 * подобранное не находилось на полке ни разу: за ноябрь–декабрь 2026 в 160
 * заказах из 233 менеджер руками выбрал ровно этот «двойник».
 *
 * Номер сравнивается числом, без ведущих нулей и без хвостовой буквы SCT
 * («P» — бумажный, «C» — угольный): «SB 280» = «SPB-0280».
 */
export function shelfAliasKey(partNumber: string): string | null {
  const match = /^S(AK|[ABHMKG])0*(\d{1,5})[A-Z]{0,2}$/.exec(partKey(partNumber));
  if (!match) return null;
  return match[1] === "G" ? `STG${match[2]}` : `SP${match[1]}${match[2]}`;
}

/** SKU склада в том же виде, что отдаёт shelfAliasKey: «SPB-0280» → «SPB280». */
export function shelfSkuKey(sku: string): string | null {
  const match = /^(SP(?:AK|[ABHMK])|STG)0*(\d{1,5})$/.exec(partKey(sku));
  return match ? `${match[1]}${match[2]}` : null;
}

/**
 * Артикул SCT без хвостовой буквы исполнения: «SH 4814 P» → «SH4814».
 * В названии на полке аналог пишут коротко — «Фильтр масляный (SH4814)», — и
 * с буквой «P» он там не находился.
 */
export function sctBaseKey(partNumber: string): string | null {
  const match = /^(S(?:AK|[ABHMKG])\d{2,5})[A-Z]{1,2}$/.exec(partKey(partNumber));
  return match ? match[1] : null;
}
