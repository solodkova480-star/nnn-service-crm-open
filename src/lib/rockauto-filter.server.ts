import "server-only";

import type { OilFilterRecommendation, ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
import type { FilterLookupQuery } from "./filter-fallbacks.server.ts";
import { resolveBrand } from "./brand-registry.ts";
import { simplifyVehicleModelName } from "./model-name.ts";

/**
 * RockAuto — американский каталог запчастей: в нём есть каждая машина, которая
 * официально продавалась в США (Infiniti, Acura, Dodge, USDM Toyota/Honda…),
 * поэтому он закрывает бреши европейского TecDoc по американо-японским рынкам.
 * JSON API нет — стабильный HTML с предсказуемыми URL:
 *   /en/catalog/{make},{year},{model}                       → двигатели (carcode)
 *   /en/catalog/{…},{engine},{carcode},engine,oil+filter,5340 → артикулы
 * Анти-бот триггерится на частые запросы, поэтому обращения строго серийные
 * с паузой, с кэшем страниц и мгновенной остановкой при странице капчи.
 */

const BASE_URL = "https://www.rockauto.com";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const SOURCE_LABEL = "RockAuto USA Catalog";
const REQUEST_GAP_MS = 1_100;
const REQUEST_TIMEOUT_MS = 9_000;
const PAGE_TTL_MS = 7 * 24 * 60 * 60_000;

/** Категории каталога: только те фильтры, которые CRM реально подбирает. */
const CATEGORY_PATHS: Array<{ category: keyof ServiceFilterRecommendations; path: string }> = [
  { category: "oil", path: "engine,oil+filter,5340" },
  { category: "air", path: "fuel+%26+air,air+filter,6192" },
  { category: "cabin", path: "heat+%26+air+conditioning,cabin+air+filter,6832" },
  { category: "transmission", path: "transmission-automatic,filter,8600" },
];

const PREFERRED_BRANDS = [
  "WIX", "MANN-FILTER", "MANN", "BOSCH", "MAHLE", "DENSO", "FRAM", "PUROLATOR",
  "ACDELCO", "MOTORCRAFT", "HASTINGS / BALDWIN", "BECK/ARNLEY", "PRONTO", "PTC",
];
const EXCLUDED_BRANDS = new Set(["VARIOUS MFR"]);

const EMPTY_FILTERS = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });

export type RockautoLookupResult = {
  filters: ServiceFilterRecommendations;
  source: { id: "rockauto"; label: typeof SOURCE_LABEL; url: string; ok: boolean; note: string };
};

const pageCache = new Map<string, { expiresAt: number; value: string }>();
let requestChain: Promise<unknown> = Promise.resolve();
let captchaUntil = 0;
let unreachableUntil = 0;
const UNREACHABLE_COOLDOWN_MS = 15 * 60_000;

function emptyResult(note: string): RockautoLookupResult {
  return { filters: EMPTY_FILTERS(), source: { id: "rockauto", label: SOURCE_LABEL, url: `${BASE_URL}/en/catalog/`, ok: false, note } };
}

function slug(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, "+");
}

async function fetchPage(path: string): Promise<string> {
  const hit = pageCache.get(path);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  if (captchaUntil > Date.now()) throw new Error("rockauto-captcha");
  // Серийная очередь с паузой: параллельные и частые запросы приводят к капче.
  const run = requestChain.then(async () => {
    // Гейт повторяется внутри очереди: запросы, поставленные до бана, не
    // должны бить капча-страницу и продлевать блокировку.
    if (captchaUntil > Date.now()) throw new Error("rockauto-captcha");
    await new Promise((resolve) => setTimeout(resolve, REQUEST_GAP_MS));
    // Опциональный прокси (n8n-вебхук на чистом IP): датацентровые адреса
    // Vercel капчатся чаще — env ROCKAUTO_PROXY_URL/ROCKAUTO_PROXY_KEY
    // перенаправляют запрос через него.
    const proxyUrl = process.env.ROCKAUTO_PROXY_URL;
    const target = proxyUrl
      ? `${proxyUrl}?key=${encodeURIComponent(process.env.ROCKAUTO_PROXY_KEY ?? "")}&url=${encodeURIComponent(`${BASE_URL}${path}`)}`
      : `${BASE_URL}${path}`;
    if (unreachableUntil > Date.now()) throw new Error("rockauto-unreachable");
    // Резерв: если прокси (домашний IP) не достучался до RockAuto — пробуем
    // напрямую с адреса сервера (Vercel, США): блокировки привязаны к IP.
    const directTarget = `${BASE_URL}${path}`;
    const targets = proxyUrl && target !== directTarget ? [target, directTarget] : [target];
    let resolved: { response: Response; text: string } | null = null;
    let lastCause: unknown = null;
    for (const candidate of targets) {
      try {
        const response = await fetch(candidate, {
          headers: { "User-Agent": USER_AGENT, Accept: "text/html", "Accept-Language": "en-US,en;q=0.8" },
          signal: AbortSignal.timeout(candidate === directTarget ? REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS + 8_000),
          cache: "no-store",
          redirect: "follow",
        });
        const text = await response.text();
        // Прокси не отработал — пробуем следующий путь. Не только «proxy-error»
        // самого n8n: умерший туннель Cloudflare отвечает 530, выключенный
        // сервер — 502/503/504, и раньше RockAuto из-за этого выпадал целиком,
        // хотя напрямую с сервера каталог мог открыться.
        if (candidate !== directTarget && response.status >= 500) { lastCause = new Error(`proxy ${response.status}: ${text.slice(0, 120)}`); continue; }
        resolved = { response, text };
        break;
      } catch (cause) {
        lastCause = cause;
      }
    }
    if (!resolved) {
      // Соединение не установилось ни через прокси, ни напрямую: RockAuto
      // режет IP на уровне TCP — повторы бесполезны, четверть часа источник
      // пропускаем.
      unreachableUntil = Date.now() + UNREACHABLE_COOLDOWN_MS;
      throw new Error("rockauto-unreachable", { cause: lastCause });
    }
    const { response, text } = resolved;
    if (response.url.includes("/captcha/") || /id="captcha|Verify you are a human/i.test(text)) {
      // Полчаса не трогаем источник: повторные попытки только продлевают бан.
      captchaUntil = Date.now() + 30 * 60_000;
      throw new Error("rockauto-captcha");
    }
    if (!response.ok) throw new Error(`RockAuto HTTP ${response.status}`);
    if (pageCache.size > 300) pageCache.delete(pageCache.keys().next().value as string);
    pageCache.set(path, { expiresAt: Date.now() + PAGE_TTL_MS, value: text });
    return text;
  });
  requestChain = run.catch(() => undefined);
  return run as Promise<string>;
}

type RockautoEngine = { engineSlug: string; carcode: string; displacementCc: number | null; diesel: boolean };

function parseEngines(html: string, year: string): RockautoEngine[] {
  const pattern = new RegExp(`catalog\\/[^",]+,${year},[^",]+,([^",]+),(\\d{5,9})`, "g");
  const engines = new Map<string, RockautoEngine>();
  for (const match of html.matchAll(pattern)) {
    const engineSlug = match[1];
    if (engines.has(match[2])) continue;
    const litres = engineSlug.match(/(\d+(?:\.\d+)?)l/);
    engines.set(match[2], {
      engineSlug,
      carcode: match[2],
      displacementCc: litres ? Math.round(Number(litres[1]) * 1000) : null,
      diesel: /diesel/i.test(engineSlug),
    });
  }
  return [...engines.values()];
}

function chooseEngine(engines: RockautoEngine[], query: FilterLookupQuery): RockautoEngine | null {
  let pool = engines;
  if (query.fuelType) {
    pool = pool.filter((engine) => engine.diesel === (query.fuelType === "diesel"));
    // Запрошенного типа топлива в каталоге нет — гадать мотором другого
    // топлива нельзя (сработает только моторонезависимый салонный фолбэк).
    if (!pool.length) return null;
  }
  if (pool.length === 1) return pool[0];
  const expectedCc = Number(query.engineDisplacementCc);
  if (expectedCc >= 500) {
    const scored = pool
      .filter((engine) => engine.displacementCc !== null)
      .map((engine) => ({ engine, diff: Math.abs((engine.displacementCc ?? 0) - expectedCc) }))
      .sort((left, right) => left.diff - right.diff);
    // Литраж с одним знаком: погрешность округления до 50 см³; соседний мотор — от 100.
    if (scored.length && scored[0].diff <= 60 && (scored.length === 1 || scored[1].diff - scored[0].diff >= 100 || scored[1].engine.displacementCc === scored[0].engine.displacementCc)) {
      return scored[0].engine;
    }
  }
  // Несколько разных моторов без объёма для сверки: гадать нельзя.
  return null;
}

function parseParts(html: string): Array<{ brand: string; partNumber: string }> {
  const parts: Array<{ brand: string; partNumber: string }> = [];
  const blocks = html.split(/<tbody[^>]*id="listingcontainer\[\d+\]"/);
  for (const block of blocks.slice(1)) {
    const brand = block.match(/listing-final-manufacturer\s*"[^>]*>([^<]+)</)?.[1]?.trim();
    const partNumber = block.match(/listing-final-partnumber[^>]*>([^<]+)</)?.[1]?.trim();
    if (brand && partNumber && !EXCLUDED_BRANDS.has(brand.toUpperCase())) parts.push({ brand, partNumber });
  }
  const rank = (brand: string) => {
    const index = PREFERRED_BRANDS.findIndex((item) => brand.toUpperCase().startsWith(item));
    return index === -1 ? PREFERRED_BRANDS.length : index;
  };
  return parts
    .sort((left, right) => rank(left.brand) - rank(right.brand))
    .filter((item, index, all) => all.findIndex((other) => other.partNumber === item.partNumber) === index)
    .slice(0, 4);
}

export async function lookupRockautoFilterResult(query: FilterLookupQuery): Promise<RockautoLookupResult> {
  const make = resolveBrand(query.make ?? "")?.make ?? (query.make ?? "");
  const region = resolveBrand(query.make ?? "")?.region;
  if (!make || !query.model || !/^\d{4}$/.test(query.year ?? "")) {
    return emptyResult("Недостаточно данных: нужны марка, модель и год");
  }
  // Каталог США силён там, где TecDoc слаб: американские и азиатские марки.
  if (region && !["usa", "japan", "korea"].includes(region)) {
    return emptyResult("Каталог США подключается для американских и азиатских марок");
  }
  const baseYear = Number(query.year);
  try {
    // RAM с 2011 модельного года — отдельная марка каталога США (не Dodge).
    let effectiveMake = make;
    let effectiveModel = query.model;
    if (/^DODGE$/i.test(make) && /^RAM\b/i.test(query.model.trim()) && baseYear >= 2010) {
      effectiveMake = "RAM";
      effectiveModel = query.model.trim().replace(/^RAM\s*/i, "") || query.model;
    }
    // Модельный год США может отличаться от мирового на ±1 (Infiniti M37:
    // мировой Y51 с 2010, в США дебют — 2011 модельный год).
    const modelCandidates = [effectiveModel, simplifyVehicleModelName(effectiveModel)].filter(Boolean) as string[];
    let modelSlug = slug(query.model);
    let year = String(baseYear);
    let engines: RockautoEngine[] = [];
    outer: for (const candidateModel of modelCandidates) {
      for (const candidateYear of [baseYear, baseYear + 1, baseYear - 1]) {
        const listing = await fetchPage(`/en/catalog/${slug(effectiveMake)},${candidateYear},${slug(candidateModel)}`);
        const parsed = parseEngines(listing, String(candidateYear));
        if (parsed.length) {
          modelSlug = slug(candidateModel);
          year = String(candidateYear);
          engines = parsed;
          break outer;
        }
      }
    }
    if (!engines.length) return emptyResult("Модель этого года не найдена в каталоге США");
    const engine = chooseEngine(engines, query);
    if (!engine) {
      // Мотор не подтверждён — но салонный фильтр от мотора не зависит:
      // отдаётся кандидатом от первой модификации, остальное требует объёма.
      const fallback = engines[0];
      const cabinPath = `/en/catalog/${slug(effectiveMake)},${year},${modelSlug},${fallback.engineSlug},${fallback.carcode},${CATEGORY_PATHS.find((item) => item.category === "cabin")?.path}`;
      const cabinHtml = await fetchPage(cabinPath).catch(() => "");
      const filters = EMPTY_FILTERS();
      filters.cabin = parseParts(cabinHtml).map(({ brand, partNumber }) => ({
        partNumber,
        url: `${BASE_URL}${cabinPath}`,
        source: `${SOURCE_LABEL} · ${brand}`,
        confidence: "catalog",
      }));
      return {
        filters,
        source: {
          id: "rockauto",
          label: SOURCE_LABEL,
          url: `${BASE_URL}/en/catalog/${slug(effectiveMake)},${year},${modelSlug}`,
          ok: filters.cabin.length > 0,
          note: `Найдено моторов: ${engines.length} — для масляного и воздушного укажите точный объём двигателя`,
        },
      };
    }

    const filters = EMPTY_FILTERS();
    const basePath = `/en/catalog/${slug(effectiveMake)},${year},${modelSlug},${engine.engineSlug},${engine.carcode}`;
    for (const { category, path } of CATEGORY_PATHS) {
      // Капчу не глотаем: остальные категории всё равно упрутся в неё же,
      // а источник должен честно сообщить об ограничении доступа.
      const html = await fetchPage(`${basePath},${path}`).catch((cause) => {
        if (cause instanceof Error && (cause.message === "rockauto-captcha" || cause.message === "rockauto-unreachable")) throw cause;
        return "";
      });
      const url = `${BASE_URL}${basePath},${path}`;
      filters[category] = parseParts(html).map(({ brand, partNumber }) => ({
        partNumber,
        url,
        source: `${SOURCE_LABEL} · ${brand}`,
        // Машина здесь выбрана по двигателю: в адресе каталога стоят код
        // мотора и идентификатор конфигурации, а коробка отдельным измерением
        // не задаётся. Для фильтров двигателя этого достаточно, а вот для
        // коробки — нет: с одним и тем же мотором машина идёт и с автоматом, и
        // с вариатором, и фильтры у них разные. Отмечать такую позицию точной
        // значит поставить её впереди артикула, подобранного по самой коробке.
        confidence: category === "transmission" ? "catalog" : "exact",
      } satisfies OilFilterRecommendation));
    }
    const found = Object.values(filters).some((items) => items.length > 0);
    return {
      filters,
      source: {
        id: "rockauto",
        label: SOURCE_LABEL,
        url: `${BASE_URL}${basePath}`,
        ok: found,
        note: found
          ? `Двигатель ${engine.engineSlug.replace(/\+/g, " ")} подтверждён по каталогу США`
          : "Категории фильтров для этой модификации пусты",
      },
    };
  } catch (cause) {
    const captcha = cause instanceof Error && cause.message === "rockauto-captcha";
    const unreachable = cause instanceof Error && cause.message === "rockauto-unreachable";
    return emptyResult(
      captcha
        ? "Источник временно ограничил автоматический доступ"
        : unreachable
          ? "RockAuto не принимает соединения с этого сервера — источник пропущен на 15 минут"
          : "Источник временно недоступен",
    );
  }
}
