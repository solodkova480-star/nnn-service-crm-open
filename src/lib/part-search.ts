/**
 * Поиск детали на складе запчастей (05.11.2026): после накладных на 400
 * фильтров список «SPA-1284 · Фильтр салонный · 2 шт» без поиска не листается.
 * Артикул ищется без пробелов и дефисов («spa1284» = «SPA-1284»), русские
 * буквы, похожие на латинские, равны им («АС0340» = «AC0340»), каждое слово
 * запроса должно найтись — «салон changan» сужает, а не расширяет.
 *
 * Без серверных зависимостей: этим пользуются и стойка, и склад.
 */

export type SearchablePart = { sku: string; name: string; category?: string };
export type FilterKind = "oil" | "air" | "cabin" | "transmission";

const LOOKALIKE: Record<string, string> = { а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x" };
const fold = (text: string) => text.toLowerCase().replace(/ё/g, "е").replace(/[авекмнорстух]/g, (letter) => LOOKALIKE[letter] ?? letter);
const compact = (text: string) => text.replace(/[\s\-./()·,_]+/g, "");

export function partMatchesQuery(part: SearchablePart, query: string): boolean {
  const tokens = fold(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const text = fold(`${part.sku} ${part.name} ${part.category ?? ""}`);
  const packed = compact(text);
  return tokens.every((token) => text.includes(token) || (compact(token) !== "" && packed.includes(compact(token))));
}

/** Вид фильтра по категории и названию: «Фильтр коробки», «Фильтр АКПП (SG 1084)», «Прокладка фильтра АКПП». */
const KIND_TEXT: Record<FilterKind, RegExp> = {
  oil: /масл/i, air: /воздуш/i, cabin: /салон|угольн/i, transmission: /коробк|акпп|кпп|вариатор|cvt|transmission/i,
};
export const FILTER_KIND_LABEL: Record<FilterKind, string> = { oil: "масляные", air: "воздушные", cabin: "салонные", transmission: "коробки" };

export function partOfKind(part: SearchablePart, kind: FilterKind): boolean {
  return KIND_TEXT[kind].test(`${part.category ?? ""} ${part.name}`);
}
