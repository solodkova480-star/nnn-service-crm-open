/**
 * Госномер: одна запись для поиска и хранения.
 *
 * Менеджер набирает «777 АВС 02» кириллицей, поставщик техпаспорта отдаёт
 * латиницу, поиск сравнивал латиницу — и машина с кириллическим номером не
 * находилась ни латиницей, ни кириллицей. Хранится теперь латинский вид с
 * привычными пробелами («777 ABC 02»), а поиск сравнивает оба написания.
 */
const CYRILLIC_TO_LATIN: Record<string, string> = {
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", У: "Y", Х: "X",
};

/** Без пробелов и дефисов, кириллические двойники — латиницей. Ключ для сравнения. */
export function normalizePlate(value: string): string {
  return [...value.toUpperCase()].map((character) => CYRILLIC_TO_LATIN[character] ?? character).join("").replace(/[^A-Z0-9]/g, "");
}

/** Как ввели, но без кириллических двойников и с одиночными пробелами — для хранения. */
export function latinizePlate(value: string): string {
  return [...value.toUpperCase()].map((character) => CYRILLIC_TO_LATIN[character] ?? character).join("")
    .replace(/[^A-Z0-9 \-]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Только двойники → латиница, остальное как есть (верхний регистр, одиночные
 * пробелы). Для ключа машины перед проверкой формата: «777 АВС 02» пройдёт,
 * а «777 ВДЫ 02» (набрали DLS на русской раскладке) упрётся в регэксп и даст
 * понятный отказ — latinizePlate вырезала бы Д и Ы, и машина тихо заводилась
 * бы под ключом 777B02.
 */
export function latinizeDoubles(value: string): string {
  return [...value.toUpperCase()].map((character) => CYRILLIC_TO_LATIN[character] ?? character).join("").replace(/\s+/g, " ").trim();
}

/** Без пробелов и дефисов, как ввели (кириллица остаётся) — для старых записей в базе. */
export function compactPlate(value: string): string {
  return value.toUpperCase().replace(/[\s\-_]/g, "");
}

const LATIN_TO_CYRILLIC: Record<string, string> = Object.fromEntries(Object.entries(CYRILLIC_TO_LATIN).map(([cyr, lat]) => [lat, cyr]));

/** Без пробелов, латинские двойники — кириллицей: для старых записей, набранных кириллицей. */
export function cyrillicPlate(value: string): string {
  return [...normalizePlate(value)].map((character) => LATIN_TO_CYRILLIC[character] ?? character).join("");
}
