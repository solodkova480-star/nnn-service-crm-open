import "server-only";

import { publicOilLookup, publicOilSpecifications, runOilProviderChain, type OilLookupQuery, type OilProvider, type OilSpecification } from "@/lib/oil-provider-chain";
import { CATALOG_SOURCE } from "@/lib/ravenol-card";
import { lookupLocalOemOil } from "@/lib/local-oem-oil.server";
import { normalizeOilSpecifications } from "@/lib/oil-specification-normalizer";
import { lookupOlyslagerOil } from "@/lib/olyslager-oil.server";
import { lookupRavenolOil } from "@/lib/ravenol-oil.server";
import { askOilByAiSearch } from "@/lib/ai-oil.server";
import { aiOilBudgetMs, aiOilCacheKey, aiOilCacheTtlSeconds, type AiOilOptions } from "@/lib/ai-oil-policy";
import { cacheGet, cacheSet } from "@/lib/cache.server";
import { withDeadline } from "@/lib/deadline";
import { simplifyVehicleModelName } from "@/lib/model-name";
import { engineReferenceSize, findEngineOilReference, referenceCapacityLitres, THIRD_PARTY_REFERENCE_LABEL, thirdPartyReferenceSource } from "@/lib/engine-oil-reference";

const REQUEST_TIMEOUT_MS = 8_000;
/**
 * Локальная база руководств — первая в цепочке и обычно отвечает за
 * миллисекунды. Но если соединение с базой залипло, цепочка масла ждала её до
 * двадцати секунд и весь подбор вставал. Не ответила быстро — идём дальше по
 * каталогам: это та же ситуация, что «источник не ответил».
 */
const LOCAL_OEM_TIMEOUT_MS = 4_000;

async function checkedJson(response: Response, provider: string) {
  if (!response.ok) throw new Error(`${provider}: HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) throw new Error(`${provider}: ожидался JSON`);
  return response.json() as Promise<unknown>;
}

function olyslagerProvider(): OilProvider {
  const url = process.env.OLYSLAGER_OIL_LOOKUP_URL;
  const apiKey = process.env.OLYSLAGER_API_KEY;
  return {
    id: "olyslager",
    label: "Olyslager (Motul Oil Advisor)",
    configured: true,
    async lookup(query) {
      // Лицензионный VIN-эндпоинт приоритетнее, когда он настроен; без него
      // работает публичный Olyslager-бэкенд подборщиков Motul/Castrol.
      if (!url || !apiKey) return lookupOlyslagerOil(query);
      const keyHeader = process.env.OLYSLAGER_API_KEY_HEADER || "X-API-Key";
      const response = await fetch(url, {
        method: "POST",
        headers: { "Accept": "application/json", "Content-Type": "application/json", [keyHeader]: apiKey },
        body: JSON.stringify({ vin: query.vin, countryCode: "KZ", languageCode: "ru" }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        cache: "no-store",
      });
      return normalizeOilSpecifications(await checkedJson(response, "Olyslager"), "Olyslager OEM API");
    },
  };
}

let tecRmiToken: { value: string; expiresAt: number } | null = null;

async function tecRmiAuthToken() {
  if (tecRmiToken && tecRmiToken.expiresAt > Date.now()) return tecRmiToken.value;
  const baseUrl = process.env.TECRMI_BASE_URL || "https://rmi-services.tecalliance.net";
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/auth/login`, {
    method: "POST",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Origin": process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
      "User-Agent": "NNN-SERVICE/0.1",
    },
    body: JSON.stringify({
      Company: process.env.TECRMI_COMPANY,
      Account: process.env.TECRMI_ACCOUNT,
      Password: process.env.TECRMI_PASSWORD,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`TecRMI auth: HTTP ${response.status}`);
  const token = response.headers.get("X-AuthToken");
  if (!token) throw new Error("TecRMI auth: отсутствует X-AuthToken");
  tecRmiToken = { value: token, expiresAt: Date.now() + 10 * 60_000 };
  return token;
}

function tecRmiProvider(): OilProvider {
  const lookupUrl = process.env.TECRMI_OIL_LOOKUP_URL;
  const configured = Boolean(lookupUrl && process.env.TECRMI_COMPANY && process.env.TECRMI_ACCOUNT && process.env.TECRMI_PASSWORD);
  return {
    id: "tecrmi",
    label: "TecAlliance TecRMI",
    configured,
    async lookup(query) {
      if (!lookupUrl) return [];
      const token = await tecRmiAuthToken();
      const response = await fetch(lookupUrl, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Authorization": `TecRMI ${token}`,
          "Content-Type": "application/json",
          "Origin": process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
          "User-Agent": "NNN-SERVICE/0.1",
        },
        body: JSON.stringify({
          Vin: query.vin,
          CountryCode: "KZ",
          LanguageCode: "ru",
          ConsumerId: process.env.TECRMI_CONSUMER_ID || "nnn-service",
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        cache: "no-store",
      });
      return normalizeOilSpecifications(await checkedJson(response, "TecRMI"), "TecAlliance TecRMI");
    },
  };
}

function localOemProvider(): OilProvider {
  return {
    id: "local_oem",
    label: "Локальная база официальных руководств",
    configured: true,
    lookup: (query) => withDeadline(lookupLocalOemOil(query), LOCAL_OEM_TIMEOUT_MS, "Локальная база руководств"),
  };
}

/**
 * Последний рубеж: справочник по коду двигателя. Модели может не быть ни в
 * одном мировом каталоге (JDM 90-х, часть USDM), но мотор известен — а масло
 * определяется мотором. Данные только из руководств производителя.
 */
function engineReferenceProvider(): OilProvider {
  return {
    id: "engine_reference",
    label: "Справочник по коду двигателя",
    configured: engineReferenceSize() > 0,
    lookup: async (query) => {
      // Марка нужна коротким семействам: запись Mazda «LF» иначе подхватит
      // Honda LFB1 и выдаст правильную вязкость чужого производителя.
      const match = findEngineOilReference(query.engineCodes ?? [], { make: query.make });
      if (!match) return [];
      if (match.fuelType && query.fuelType && match.fuelType !== query.fuelType) return [];
      // Запись без руководства производителя (Pajero Junior 4A31) подписывается
      // так, как есть: «по сторонним каталогам, подтвердить». Выдать её за
      // требование производителя — значит научить механика верить цифре,
      // которую никто не сверял с документом.
      const unconfirmedForCar = (query.unconfirmedEngineCodes ?? [])
        .some((code) => findEngineOilReference([code], { make: query.make })?.code === match.code);
      const thirdParty = match.verification === "third_party" || unconfirmedForCar;
      // Объём по кузову: у 4A31 Pajero Junior 3,5 л, Toppo BJ Wide — 3,2 л.
      const capacityLitres = referenceCapacityLitres(match, query.bodyCodes);
      return [{
        component: "Моторное масло",
        system: "engine" as const,
        viscosity: match.viscosity,
        approvals: match.approvals,
        capacity: capacityLitres ? `${capacityLitres} л с фильтром` : "",
        note: match.verification === "third_party"
          ? [`Подобрано по двигателю ${match.code} по сторонним каталогам — руководства производителя по этому мотору нет${match.note ? `: ${match.note}` : "."}`,
            "Перед заливкой подтвердите по сервисной книжке машины, литраж — по щупу."].join(" ")
          : unconfirmedForCar
            // Код мотора верный, но руководства у записи — от других моделей
            // с этим кодом, а у этой машины своё исполнение мотора.
            ? [`Подобрано по двигателю ${match.code} по руководствам других моделей с этим мотором — для этой машины заводского документа нет${match.note ? `: ${match.note}` : "."}`,
              "Перед заливкой подтвердите по сервисной книжке машины, литраж — по щупу."].join(" ")
            : [`Подобрано по двигателю ${match.code}${match.note ? `: ${match.note}` : ""}`,
              "Модель отсутствует в каталогах масла — данные взяты по коду мотора, сверьте с руководством."].join(" "),
        // В записях справочника источник — с дословной цитатой на сотни знаков;
        // в спецификацию идёт название документа (до цитаты), цитата остаётся
        // в справочнике. Позиция заказа хранит источник до 240 знаков.
        source: match.verification === "third_party"
          ? thirdPartyReferenceSource(match.source)
          : unconfirmedForCar
            ? `${THIRD_PARTY_REFERENCE_LABEL} · по мотору ${match.code}: ${shortReferenceSource(match.source)}`.slice(0, 230)
            : shortReferenceSource(match.source),
        sourceUrl: match.sourceUrl,
        referenceProducts: [],
        ...(thirdParty ? { verification: "third_party" as const } : {}),
      }];
    },
  };
}

/** Название документа без цитаты: «Руководство по эксплуатации Toyota Camry (2005), раздел…» до первого «: «». */
export function shortReferenceSource(source: string): string {
  const text = String(source ?? "").replace(/\s+/g, " ").trim();
  const cut = text.search(/[:—]\s*«/);
  const head = cut > 40 ? text.slice(0, cut) : text;
  return head.length > 200 ? `${head.slice(0, 197).trimEnd()}…` : head;
}

function ravenolProvider(): OilProvider {
  return {
    id: "ravenol",
    // Подпись попытки видна в ответе (sources.oil.attempts) — от имени сервиса.
    label: CATALOG_SOURCE,
    configured: true,
    lookup: lookupRavenolOil,
  };
}

/**
 * Ответ любого источника — сразу в том виде, в каком он уходит наружу: имя
 * каталога масел, его адреса и названия его масел встречаются не только у
 * самого каталога, но и в записях локальной базы и справочника по коду
 * двигателя («Honda Archive + RAVENOL legacy Oil Finder», ссылка на oilguide).
 */
function publicProvider(provider: OilProvider): OilProvider {
  return { ...provider, lookup: async (query) => publicOilSpecifications(await provider.lookup(query)) };
}

/**
 * Цепочка масла. options.ai = false — без последней ступени (ИИ): так зовут
 * второй заход за маслом и расширенный поиск — ИИ за подбор спрашивается не
 * больше одного раза. options.deadlineAt — общий срок подбора: ИИ получает
 * только его остаток.
 */
export async function lookupOilWithFailover(query: OilLookupQuery, options: AiOilOptions = {}) {
  return publicOilLookup(await lookupOilChains(query, options));
}

/**
 * ИИ с памятью: тот же вопрос (марка, модель, год, объём, коды мотора) второй
 * раз не задаётся. Нашлось — помним месяц, «не найдено» — три дня. Сбой сети
 * или таймаут не запоминаются. Память — общий кэш сервиса (Redis или память
 * процесса), не база: подбор не должен занимать очередь запросов к базе
 * ради ответа внешнего источника.
 */
async function aiOilWithMemory(query: OilLookupQuery, timeoutMs: number): Promise<OilSpecification[]> {
  const key = aiOilCacheKey(query);
  const remembered = await cacheGet<{ specifications: OilSpecification[] }>(key).catch(() => null);
  if (remembered && Array.isArray(remembered.specifications)) return remembered.specifications;
  const answer = await askOilByAiSearch(query, { timeoutMs }).catch(() => ({ answered: false, specifications: [] as OilSpecification[] }));
  if (answer.answered) {
    await cacheSet(key, { specifications: answer.specifications }, aiOilCacheTtlSeconds(answer.specifications)).catch(() => undefined);
  }
  return answer.specifications;
}

async function lookupOilChains(query: OilLookupQuery, options: AiOilOptions = {}) {
  // Локальная база руководств первой (наполняется вручную и точнее всего),
  // затем глобальный Olyslager, затем лицензионный TecRMI, RAVENOL добивает
  // недостающие системы.
  const providers = () => [localOemProvider(), olyslagerProvider(), tecRmiProvider(), ravenolProvider(), engineReferenceProvider()].map(publicProvider);
  // Каталог масел запрашивается сразу, параллельно с Olyslager: приоритет
  // прежний (его ответ берётся, только если до него дошла очередь), а семь
  // секунд последовательного ожидания у машины, которой нет ни там, ни там,
  // превращаются в четыре.
  const chainOptions = { complementMissingSystems: true, prefetch: ["ravenol" as const] };
  // Каталожное имя с кузовным суффиксом («XCEED Van», «E-CLASS T-Model»,
  // «PAJERO JR») в справочниках масла не находится — параллельно идёт та же
  // цепочка с упрощённым именем модели. Раньше повтор шёл после первой цепочки:
  // у машины, которой нет ни в Olyslager, ни у RAVENOL, каждая цепочка стоит
  // 14 секунд, и подбор старой машины упирался в потолок маршрута.
  const simplified = simplifyVehicleModelName(query.model ?? "");
  const retryPromise = simplified
    ? runOilProviderChain({ ...query, model: simplified }, providers(), chainOptions).catch(() => null)
    : Promise.resolve(null);
  const result = await runOilProviderChain(query, providers(), chainOptions);
  if (result.specifications.length) return result;
  const retry = await retryPromise;
  if (retry?.specifications.length) return { ...retry, attempts: [...result.attempts, ...retry.attempts] };
  // Exeed — премиум-линейка Chery с теми же двигателями (SQRF4J16/E4T15C),
  // но мировые справочники масла марку не знают. Рекомендация берётся по
  // донорской модели Chery с тем же мотором и явной пометкой в note.
  const donor = /^EXEED$/i.test((query.make ?? "").trim())
    ? CHERY_TWIN_MODELS[(query.model ?? "").trim().toUpperCase().split(/\s+/)[0] ?? ""]
    : undefined;
  if (donor) {
    const twin = await runOilProviderChain({ ...query, make: "Chery", model: donor }, providers(), chainOptions);
    if (twin.specifications.length) {
      return {
        ...twin,
        specifications: twin.specifications.map((specification) => ({
          ...specification,
          note: [
            specification.note,
            `Exeed ${query.model}: двигатель общий с Chery ${donor}, рекомендация по донорской записи — сверить с руководством автомобиля`,
          ].filter(Boolean).join(" · "),
        })),
        attempts: [...result.attempts, ...twin.attempts],
      };
    }
  }
  // Последний резерв: машины, которых не знает ни один каталог — коммерческие
  // Ford Transit и Ranger, JAC T6, свежие китайцы. Ступень включается только
  // когда всё остальное промолчало, и только при заданном ключе OpenRouter.
  // Её ответ проходит проверки (живая ссылка не на агрегатор, правдоподобный
  // объём, настоящий класс SAE) и помечается как требующий сверки.
  //
  // ИИ получает остаток общего срока подбора, а не свои двадцать секунд, и не
  // спрашивается вовсе, когда вызывающий это запретил (второй заход за маслом)
  // или времени почти не осталось: 18.09 два вопроса по двадцать секунд
  // подряд уронили подбор Pajero Junior в 504.
  const aiBudgetMs = aiOilBudgetMs(options);
  const aiStartedAt = Date.now();
  const aiSpecifications = aiBudgetMs === null ? [] : await aiOilWithMemory(query, aiBudgetMs).catch(() => []);
  if (aiSpecifications.length) {
    return {
      ...result,
      specifications: aiSpecifications,
      activeProvider: "ai_search" as const,
      providersUsed: [...result.providersUsed, "ai_search" as const],
      attempts: [...result.attempts, {
        provider: "ai_search" as const,
        label: "Поиск по руководствам (ИИ)",
        status: "success" as const,
        durationMs: Date.now() - aiStartedAt,
      }],
    };
  }
  return result;
}

const CHERY_TWIN_MODELS: Record<string, string> = {
  TXL: "Tiggo 8",
  TX: "Tiggo 8",
  VX: "Tiggo 8",
  LX: "Tiggo 7",
  RX: "Tiggo 7",
};
