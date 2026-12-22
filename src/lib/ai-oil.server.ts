import "server-only";

import type { OilLookupQuery, OilSpecification } from "@/lib/oil-provider-chain";
// Относительный путь с расширением: модуль грузят тесты без псевдонима «@/».
import { reportOpenRouterStatus } from "./ai-openrouter.server.ts";

/**
 * Последний резерв подбора: поиск заводских данных языковой моделью.
 *
 * Пять машин из полутора сотен не знает ни один открытый каталог — коммерческие
 * Ford Transit и Ranger, JAC T6, свежие китайцы. Для них подбор молчит, и
 * приёмщик остаётся без ответа. Эта ступень включается ПОСЛЕ всех каталогов и
 * собственного справочника: если они ответили, модель не спрашивается вовсе.
 *
 * Почему ей нельзя доверять напрямую. Модель без поиска отвечает по памяти —
 * уверенно и иногда неверно. Модель с поиском приносит первый подходящий сайт:
 * на живой проверке по Ford Transit она выдала 8,8 литра со ссылки на
 * агрегатор, при заводских 7,3 — полтора лишних литра в картере. Поэтому
 * ответ здесь не рекомендация, а заявка, которая проходит три проверки:
 *
 *  1. Ссылка обязательна, и домен не должен быть свалкой-агрегатором.
 *  2. Объём обязан быть правдоподобным для рабочего объёма мотора.
 *  3. Класс вязкости обязан быть настоящим классом SAE.
 *
 * Что не прошло — отбрасывается молча. Что прошло — помечается в ответе как
 * найденное поиском и требующее сверки: менеджер видит источник и ссылку.
 */

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
// Поиск идёт последним в цепочке масла и раньше мог съесть весь бюджет подбора
// (45 с при потолке маршрута 45 с). Двадцати секунд ответу с веб-поиском хватает.
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Модель выбирается переменной окружения. По умолчанию — с веб-поиском: без
 * него модель отвечает по памяти, а память проверить нечем.
 */
const MODEL = process.env.OPENROUTER_OIL_MODEL || "perplexity/sonar-pro";

/** Сайты, которые перепечатывают данные друг у друга и ошибаются вместе с первоисточником. */
const AGGREGATOR_DOMAINS = [
  "horovisor", "oilclub", "masloteka", "autodoc", "exist", "emex", "zzap", "drive2",
  "drom.ru", "auto.ru", "forum", "club", "wikipedia", "pikabu", "youtube", "aliexpress",
  "ozon", "wildberries", "avito", "olx", "kolesa", "mail.ru", "dzen", "blog",
];

/** Правдоподобный объём масла: литры на кубический сантиметр рабочего объёма. */
const OIL_PER_CC_MIN = 0.0011;
const OIL_PER_CC_MAX = 0.0036;

const SAE_GRADE = /^\d{1,2}W-\d{2}$/;

type AiAnswer = {
  found?: boolean;
  viscosity?: string;
  allowedViscosities?: string[];
  approvals?: string[];
  capacityLitres?: number;
  engineCode?: string;
  quote?: string;
  sourceName?: string;
  sourceUrl?: string;
};

function buildPrompt(query: OilLookupQuery): string {
  const parts = [
    query.make, query.model,
    query.modelYear ? `${query.modelYear} года` : "",
    query.engineDisplacementCc ? `${query.engineDisplacementCc} см³` : "",
    query.enginePowerKw ? `${query.enginePowerKw} кВт` : "",
    query.fuelType === "diesel" ? "дизель" : query.fuelType === "gasoline" ? "бензин" : "",
    query.trim ? `комплектация ${query.trim}` : "",
    (query.engineCodes ?? []).length ? `код двигателя ${(query.engineCodes ?? []).join(", ")}` : "",
    query.engineFamily ? `семейство мотора ${query.engineFamily}` : "",
    query.assembly ? `сборка ${query.assembly}` : "",
    query.modelCn ? `китайское имя модели ${query.modelCn}` : "",
  ].filter(Boolean).join(", ");
  const chinaHint = query.assembly
    ? `
- Машина китайской сборки: её руководство ищи на сайте производителя в Китае (kia.cn, beijing-hyundai.com.cn, toyota.com.cn и т.п.) по китайскому имени модели. Официальным считается и руководство того же производителя с другого рынка, где стоит ТОТ ЖЕ мотор (тот же код двигателя — например Kia India для Smartstream G4FL): вязкость и допуски масла задаёт мотор, а не страна сборки. Укажи в quote, из какого руководства взято.`
    : "";

  return `Ты помогаешь сервису замены масла в Казахстане. Нужны ЗАВОДСКИЕ данные по моторному маслу.

МАШИНА: ${parts}.

Правила:
- Только официальные источники: руководство по эксплуатации, сервисный мануал, сайт производителя.${chinaHint}
- Форумы, интернет-магазины, агрегаторы данных и справочники вроде oilclub, drive2, autodoc источником НЕ считаются.
- Если официальных данных нет — верни found: false. Выдумывать нельзя: по этим данным механик заливает масло в чужой мотор.
- Заправочный объём — при замене с масляным фильтром, в литрах.
- Если объём зависит от исполнения (2WD/AWD, с масляным радиатором), верни меньшее значение и опиши разницу в quote.

Ответь ТОЛЬКО валидным JSON без пояснений и без markdown:
{"found": true, "viscosity": "5W-30", "allowedViscosities": ["0W-30"], "approvals": ["ACEA C3"], "capacityLitres": 5.4, "engineCode": "", "quote": "дословная цитата из документа", "sourceName": "название документа", "sourceUrl": "https://..."}`;
}

function parseAnswer(text: string): AiAnswer | null {
  const cleaned = text.trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/, "")
    .trim();
  // Модель иногда добавляет фразу до или после JSON — берём тело объекта.
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as AiAnswer;
  } catch {
    return null;
  }
}

/** Домен источника не должен быть перепечаткой: у агрегаторов ошибка расходится тиражом. */
export function isTrustedSourceUrl(url: string | undefined): boolean {
  const value = String(url ?? "").trim().toLowerCase();
  if (!/^https?:\/\//.test(value)) return false;
  return !AGGREGATOR_DOMAINS.some((domain) => value.includes(domain));
}

/**
 * Сайт самого производителя или кого-то другого.
 *
 * На проверке модель принесла верные данные по Honda Fit со сканом руководства
 * на carmanualsonline.info и по Alphard — вообще с сайта автосалона. Цифры
 * совпали, но проверить их там нечем: завтра владелец сайта перепечатает
 * таблицу с ошибкой, и мы этого не заметим. С такого источника берём вязкость,
 * но не заправочный объём: перелив стоит дороже, чем лишняя строчка «по щупу».
 */
export function isManufacturerSite(url: string | undefined, make: string | undefined): boolean {
  const host = String(url ?? "").toLowerCase().replace(/^https?:\/\//, "").split("/")[0] ?? "";
  if (!host) return false;
  const brand = String(make ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (brand.length >= 3 && host.includes(brand)) return true;
  // Производители публикуют руководства и на отдельных сервисных доменах.
  return /(?:^|\.)(?:mbvans|fordservicecontent|owners?\.|service\.|vw|audi|seat|skoda|opel|vauxhall|lada|avtovaz|gm|stellantis|psa|renault|nissan|mitsubishi-motors|subaru|mazda|suzuki|isuzu|byd|chery|haval|gwm|geely|changan|jac|kia|hyundai|genesis|toyota|lexus|honda|acura|infiniti|bmw|mercedes|porsche|volvocars|landrover|jaguar)\./.test(host);
}

/** Объём правдоподобен, когда укладывается в разумные литры на кубический сантиметр. */
export function isPlausibleCapacity(litres: number | undefined, displacementCc: number | undefined): boolean {
  const volume = Number(litres);
  const cc = Number(displacementCc);
  if (!Number.isFinite(volume) || volume <= 0) return false;
  if (!Number.isFinite(cc) || cc < 500) return volume >= 2 && volume <= 12;
  return volume >= cc * OIL_PER_CC_MIN && volume <= cc * OIL_PER_CC_MAX;
}

/**
 * Ответ модели → спецификация подбора, либо null, если заявка не прошла проверки.
 * Вынесено отдельно, чтобы проверять правила тестами без обращения к сети.
 */
export function specificationFromAnswer(answer: AiAnswer | null, query: OilLookupQuery): OilSpecification[] {
  if (!answer || answer.found === false) return [];
  const viscosity = String(answer.viscosity ?? "").trim().toUpperCase();
  if (!SAE_GRADE.test(viscosity)) return [];
  if (!isTrustedSourceUrl(answer.sourceUrl)) return [];
  const quote = String(answer.quote ?? "").trim();
  // Без цитаты проверить нечего: это снова память модели, а не документ.
  if (quote.length < 12) return [];

  // Объём берём только с сайта производителя: на чужом сайте цифру никто не
  // сверяет, а ошибка в ней стоит дороже всего.
  const official = isManufacturerSite(answer.sourceUrl, query.make);
  const capacity = official && isPlausibleCapacity(answer.capacityLitres, Number(query.engineDisplacementCc))
    ? `${answer.capacityLitres} л с фильтром`
    : "";
  const allowed = (answer.allowedViscosities ?? [])
    .map((item) => String(item).trim().toUpperCase())
    .filter((item) => SAE_GRADE.test(item) && item !== viscosity);

  return [{
    component: "Двигатель",
    system: "engine",
    viscosity,
    approvals: (answer.approvals ?? []).map((item) => String(item).trim()).filter(Boolean).slice(0, 8),
    capacity,
    note: [
      `Найдено поиском по руководствам${answer.engineCode ? `, мотор ${answer.engineCode}` : ""}.`,
      official ? "" : "Источник — не сайт производителя, поэтому взята только вязкость.",
      quote ? `Цитата: «${quote}»` : "",
      allowed.length ? `Допускается также ${allowed.join(", ")}.` : "",
      capacity ? "" : "Заправочный объём подтвердить не удалось — заливать по щупу.",
      "Эти данные не из каталога: сверьте с руководством машины перед заливкой.",
    ].filter(Boolean).join(" "),
    source: answer.sourceName ? `Поиск по руководствам: ${answer.sourceName}` : "Поиск по руководствам производителя",
    sourceUrl: answer.sourceUrl,
  }];
}

/**
 * Спрашивает модель и возвращает спецификацию, если заявка прошла проверки.
 * Без ключа OPENROUTER_API_KEY ступень молчит — подбор работает как прежде.
 */
export async function lookupOilByAiSearch(query: OilLookupQuery, options: { timeoutMs?: number } = {}): Promise<OilSpecification[]> {
  return (await askOilByAiSearch(query, options)).specifications;
}

/**
 * То же, но с признаком «модель ответила». Сбой (сеть, таймаут, ошибка
 * источника) и ответ «не найдено» для подбора выглядят одинаково — пустым
 * списком, — а для памяти это разные вещи: сбой запоминать нельзя, следующий
 * подбор должен спросить снова; «не найдено» — можно и нужно.
 */
export async function askOilByAiSearch(query: OilLookupQuery, options: { timeoutMs?: number } = {}): Promise<{ answered: boolean; specifications: OilSpecification[] }> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { answered: false, specifications: [] };
  if (!query.make || !query.model) return { answered: false, specifications: [] };
  // Срок задаёт вызывающий из остатка общего бюджета подбора; дольше своих
  // двадцати секунд ступень не ждёт никогда.
  const timeoutMs = Math.max(1_000, Math.min(REQUEST_TIMEOUT_MS, options.timeoutMs ?? REQUEST_TIMEOUT_MS));

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      // OpenRouter просит представиться — по этим заголовкам он показывает
      // расход в личном кабинете владельца.
      "HTTP-Referer": "https://nnn-service-crm.vercel.app",
      "X-Title": "NNN Service CRM",
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "user", content: buildPrompt(query) }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  }).catch(() => null);

  if (!response) return { answered: false, specifications: [] };
  if (!response.ok) {
    // Раньше статус терялся: 402 (кончился баланс) выглядел как «масло не
    // найдено». Теперь он в журнале, а 401/402/429 — ещё и тревога владельцу
    // (аудит 30.09, F06). В память сбой не попадает: answered=false.
    void reportOpenRouterStatus(response.status, "ии-масло");
    return { answered: false, specifications: [] };
  }
  const payload = await response.json().catch(() => null) as {
    choices?: Array<{ message?: { content?: string } }>;
  } | null;
  const text = payload?.choices?.[0]?.message?.content ?? "";
  if (!text) return { answered: false, specifications: [] };
  return { answered: true, specifications: specificationFromAnswer(parseAnswer(text), query) };
}
