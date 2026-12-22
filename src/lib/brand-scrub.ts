/**
 * Страховка: имя внешнего каталога масел не должно попадать на экран.
 *
 * Подбор масла и машин берёт данные с чужих сайтов, но сотрудники и клиенты
 * видят только «каталог NNN Service». Сервер уже отдаёт нейтральные тексты,
 * а здесь чистится то, что могло проскочить: ответ ИИ (reason), пояснение
 * подборщика (notice), ошибка (error), источник из старого кэша или черновика.
 *
 * Модуль общий для браузера и сервера (без server-only). Правило падежей
 * простое и предсказуемое:
 *  - «подборщике/справочнике/каталоге RAVENOL» → «каталоге NNN Service»;
 *  - «Подбор RAVENOL» → «Подбор NNN Service»;
 *  - «у/в/на RAVENOL» → «в каталоге NNN Service», «по RAVENOL» → «по каталогу NNN Service»;
 *  - после слова («карточка RAVENOL») → «карточка NNN Service»;
 *  - в начале фразы или после знака («RAVENOL не ответил», «Источник: RAVENOL
 *    Oil Finder») → «Каталог NNN Service» / «каталог NNN Service»;
 *  - адреса *.ravenol.* (oilguide, podbor, ws) — так же, как имя;
 *  - «RAVENOL VMP SAE 5W-30» → «SAE 5W-30»: бренд и линейка товара уходят.
 */

export const CATALOG_BRAND = "NNN Service";
/** Как каталог называется в тексте посреди фразы. */
export const CATALOG_PHRASE = `каталог ${CATALOG_BRAND}`;

/**
 * Есть ли в тексте упоминание внешнего каталога. Без флага g — .test() не
 * хранит lastIndex, одну регулярку можно звать сколько угодно раз.
 */
export const BRAND_PATTERN = /ravenol|равенол|oil\s*finder/i;

const HOST = String.raw`(?:https?:\/\/)?(?:[a-z0-9-]+\.)*ravenol\.(?:de|ru|su|com|kz)(?::\d+)?(?:\/[^\s)\]»"'<>,;]*)?`;
const CORE = String.raw`(?:RAVENOL|Равенол[а-яё]*)(?:\s+legacy)?(?:\s+Oil\s*Finder)?|Oil\s*Finder`;
// Адрес — первым: иначе у «ravenol.de/…» имя съело бы «ravenol», а хвост «.de/…» остался.
const MENTION = String.raw`${HOST}|(?:${CORE})(?:\s*\(\s*${HOST}\s*\))?`;
/**
 * 1 — граница перед словом, 2 — слово перед упоминанием (если есть), 3 — само
 * упоминание. Само имя словом не считается: иначе у «RAVENOL Oil Finder»
 * «RAVENOL» стал бы словом перед «Oil Finder» и остался в тексте.
 */
const MENTION_RE = new RegExp(String.raw`(^|[^\p{L}\p{N}_])(?:(?!ravenol|равенол)(\p{L}+)[ \t ]+)?(${MENTION})`, "giu");

/** «RAVENOL VMP SAE 5W-30» → «SAE 5W-30»: название товара с вязкостью. */
const PRODUCT_WITH_SAE_RE = /(?:RAVENOL|Ravenol|ravenol)\s+(?!legacy\s|Oil\s*Finder|OIL\s*FINDER)(?:[A-Za-z0-9][\w+.\-/]*\s+){0,4}?(?=SAE\s)/g;
/** «RAVENOL DFE 0W-20», «RAVENOL ATF Type Z1» → без бренда: дальше латиница товара. */
const PRODUCT_RE = /(?:RAVENOL|Ravenol|ravenol)\s+(?!legacy\s|Oil\s*Finder|OIL\s*FINDER)(?=[A-Z0-9][A-Za-z0-9+\-]*)/g;

const NOUN_RE = /^(?:каталог|подборщик|справочник)(а|у|ом|е|и|ов|ам|ами|ах)?$/i;
const PODBOR_RE = /^подбор(?:а|у|ом|е)?$/i;
const PREPOSITION: Record<string, string> = {
  у: "в каталоге", в: "в каталоге", во: "в каталоге", на: "в каталоге",
  по: "по каталогу", к: "к каталогу", ко: "к каталогу",
  от: "от каталога", из: "из каталога", для: "для каталога", без: "без каталога",
  с: "с каталога", со: "с каталога",
};
const HOST_START_RE = new RegExp(`^${HOST}`, "i");

function withCaseOf(original: string, replacement: string): string {
  const first = original.charAt(0);
  return first && first !== first.toLowerCase() ? replacement.charAt(0).toUpperCase() + replacement.slice(1) : replacement;
}

/** Начало фразы: пусто или перед этим точка, «!», «?», перевод строки. */
function atSentenceStart(before: string): boolean {
  return /(?:^|[.!?…]|\n)[\s«"„(]*$/.test(before);
}

/**
 * Убирает имя внешнего каталога масел и его адреса из текста для экрана.
 * null/undefined → "". Текст без упоминаний возвращается как есть.
 */
export function scrubBrand(text: string | null | undefined): string {
  const source = String(text ?? "");
  if (!source || !BRAND_PATTERN.test(source)) return source;
  const withoutProducts = source.replace(PRODUCT_WITH_SAE_RE, "").replace(PRODUCT_RE, "");
  const replaced = withoutProducts.replace(MENTION_RE, (_match, boundary: string, word: string | undefined, mention: string, offset: number, whole: string) => {
    const before = whole.slice(0, offset) + boundary;
    if (word) {
      const noun = NOUN_RE.exec(word);
      if (noun) return `${boundary}${withCaseOf(word, `каталог${noun[1] ?? ""}`)} ${CATALOG_BRAND}`;
      if (PODBOR_RE.test(word)) return `${boundary}${word} ${CATALOG_BRAND}`;
      const preposition = PREPOSITION[word.toLowerCase()];
      if (preposition) return `${boundary}${withCaseOf(word, preposition)} ${CATALOG_BRAND}`;
      // После обычного слова имя стоит определением: «карточка NNN Service».
      // Адрес так не читается — «смотрите oilguide…» → «смотрите каталог NNN Service».
      return `${boundary}${word} ${HOST_START_RE.test(mention) ? CATALOG_PHRASE : CATALOG_BRAND}`;
    }
    return `${boundary}${atSentenceStart(before) ? "Каталог" : "каталог"} ${CATALOG_BRAND}`;
  });
  return replaced
    .replace(/(каталог[а-яё]*) каталог[а-яё]* NNN Service/gi, "$1 NNN Service")
    .replace(/NNN Service(?:\s+NNN Service)+/g, "NNN Service")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([,.;:!?)])/g, "$1")
    .trim();
}
