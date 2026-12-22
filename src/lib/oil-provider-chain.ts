import { BRAND_PATTERN, scrubBrand } from "./brand-scrub.ts";
import { CATALOG_SOURCE, catalogImageSrc, catalogProductName, publicStandards } from "./ravenol-card.ts";

export type OilSpecification = {
  component: string;
  system?: "engine" | "transmission";
  variantCode?: string;
  transmissionType?: "manual" | "automatic";
  viscosity: string;
  approvals: string[];
  capacity: string;
  note: string;
  /** Подпись источника для людей. Решения по ней не принимаются — для этого есть provider. */
  source: string;
  sourceUrl?: string;
  /**
   * Какой источник дал строку — внутренний код, не текст для экрана. У каталога
   * масел это "ravenol": по коду, а не по строке source, решается, как его
   * подписать («Каталог NNN Service») и что из ответа не отдавать наружу.
   */
  provider?: OilProvider["id"];
  /**
   * «third_party» — строка не из руководства производителя, а из сторонних
   * каталогов (справочник по коду мотора, где заводского документа нет, как у
   * Pajero Junior 4A31). Экран подписывает её «по сторонним каталогам,
   * подтвердить» и не называет требованием производителя.
   */
  verification?: "third_party";
  serviceInterval?: string;
  referenceProducts?: Array<{
    code: string;
    name: string;
    viscosity: string;
    standards: string[];
    sourceUrl?: string;
  }>;
};

export type OilLookupQuery = {
  vin: string;
  make?: string;
  model?: string;
  bodyCodes?: string[];
  engineCodes?: string[];
  modelYear?: string;
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  trim?: string;
  series?: string;
  driveType?: string;
  fuelType?: "gasoline" | "diesel";
  market?: "eu" | "rus" | "usa" | "mex" | "asia";
  /**
   * Коды мотора, для которых запись справочника «код → масло» к этой машине
   * заводским документом не подтверждена: код назван верно (по кузову), но
   * руководства у записи от других моделей, а исполнение мотора у машины своё
   * (4A30 DOHC 20V турбо у Pajero Mini H51A/H56A). Справочник отдаёт такую
   * строку с пометкой «по сторонним каталогам, подтвердить».
   */
  unconfirmedEngineCodes?: string[];
  /** Китайская сборка: завод, китайское имя модели, семейство мотора — подсказки поиску по документам. */
  assembly?: string;
  modelCn?: string;
  engineFamily?: string;
};

export type OilProvider = {
  /**
   * «ai_search» — резервная ступень: поиск заводских данных языковой моделью,
   * когда все каталоги промолчали. Её ответ помечается в интерфейсе как
   * требующий сверки, см. src/lib/ai-oil.server.ts.
   */
  id: "local_oem" | "ravenol" | "olyslager" | "tecrmi" | "engine_reference" | "ai_search";
  label: string;
  configured: boolean;
  lookup(query: OilLookupQuery): Promise<OilSpecification[]>;
};

export type OilProviderAttempt = {
  provider: OilProvider["id"];
  label: string;
  status: "success" | "not_found" | "failed" | "not_configured" | "circuit_open";
  durationMs: number;
};

export type OilLookupResult = {
  specifications: OilSpecification[];
  activeProvider: OilProvider["id"] | null;
  providersUsed: OilProvider["id"][];
  configured: boolean;
  attempts: OilProviderAttempt[];
};

export type OilProviderChainOptions = {
  /**
   * Keep asking later providers only for systems that are still missing.
   * Earlier sources remain authoritative for a system they already resolved.
   */
  complementMissingSystems?: boolean;
  /**
   * Источники, которые запрашиваются сразу, параллельно с первыми по списку.
   * Порядок доверия не меняется: ответ такого источника берётся, только когда
   * до него дошла очередь, и только если он всё ещё нужен. Экономит время
   * медленной пары «Olyslager → каталог масел», которые раньше шли друг за
   * другом: у машины, которой нет ни там, ни там, это семь секунд подряд.
   */
  prefetch?: Array<OilProvider["id"]>;
};

type CircuitState = { failures: number; openUntil: number; retriedWhileOpen?: boolean };

const circuits = new Map<OilProvider["id"], CircuitState>();
const FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;

function elapsed(startedAt: number) {
  return Math.max(0, Date.now() - startedAt);
}

function specificationSystem(specification: OilSpecification): "engine" | "transmission" | null {
  if (specification.system) return specification.system;
  const value = `${specification.component} ${specification.viscosity}`;
  if (/engine|motor|двигател|мотор/i.test(value)) return "engine";
  if (/transmission|gear|axle|atf|cvt|dct|короб|трансмисс|редуктор/i.test(value)) return "transmission";
  return null;
}

/**
 * Полезной считается спецификация с указанной вязкостью: без неё менеджеру
 * нечего заливать, а система при этом выглядит закрытой и следующий источник
 * (в том числе справочник по коду двигателя) уже не спрашивают.
 */
function hasUsableViscosity(specification: OilSpecification): boolean {
  // Трансмиссионные жидкости обозначаются словом («ATF», «CVT», «GL-4»),
  // поэтому формат SAE не требуется — важно лишь, что поле не пустое.
  return String(specification.viscosity ?? "").trim().length > 0;
}

function mergeMissingSystems(current: OilSpecification[], incoming: OilSpecification[]) {
  const occupied = new Set(current.filter(hasUsableViscosity).map(specificationSystem).filter(Boolean));
  const incomingSystems = new Set(incoming.map(specificationSystem).filter(Boolean));
  const missingSystems = new Set([...incomingSystems].filter((system) => !occupied.has(system)));
  const additions = incoming.filter((specification) => {
    const system = specificationSystem(specification);
    return system ? missingSystems.has(system) : current.length === 0;
  });
  const seen = new Set(current.map((specification) => [
    specificationSystem(specification),
    specification.component,
    specification.variantCode ?? "",
    specification.viscosity,
    specification.capacity,
  ].join("|")));
  return [...current, ...additions.filter((specification) => {
    const key = [
      specificationSystem(specification),
      specification.component,
      specification.variantCode ?? "",
      specification.viscosity,
      specification.capacity,
    ].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  })];
}

/**
 * Убирает из ответа то, что менеджеру показывать нечего.
 *
 * Разные источники отдают одну и ту же жидкость, и в списке появлялись
 * дубликаты: у Changan CS55 Plus выходили две одинаковые строки коробки и две
 * строки двигателя, причём у половины из них вязкость пустая — только объём.
 * Пустая строка бесполезна («что заливать?») и вдобавок загораживает полезную,
 * пришедшую из руководства.
 */
function tidySpecifications(specifications: OilSpecification[]): OilSpecification[] {
  const withViscosity = new Set(specifications.filter(hasUsableViscosity).map(specificationSystem).filter(Boolean));
  const seen = new Set<string>();
  return specifications.filter((specification) => {
    const system = specificationSystem(specification);
    // Без вязкости строка остаётся, только если по этой системе больше ничего нет.
    if (!hasUsableViscosity(specification) && system && withViscosity.has(system)) return false;
    const key = [system, specification.component, specification.variantCode ?? "", specification.viscosity, specification.capacity].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hasBothServiceSystems(specifications: OilSpecification[]) {
  const systems = new Set(specifications.filter(hasUsableViscosity).map(specificationSystem).filter(Boolean));
  return systems.has("engine") && systems.has("transmission");
}

export async function runOilProviderChain(
  query: string | OilLookupQuery,
  providers: OilProvider[],
  options: OilProviderChainOptions = {},
): Promise<OilLookupResult> {
  const normalizedQuery = typeof query === "string" ? { vin: query } : query;
  const attempts: OilProviderAttempt[] = [];
  let collected: OilSpecification[] = [];
  const providersUsed: OilProvider["id"][] = [];
  // Заранее запрошенные источники: стартуют сейчас, а читаются в свою очередь.
  // Отключённый предохранителем источник заранее не спрашивается — его
  // единственную «пробу при пустом двигателе» решает цикл ниже, как и раньше.
  const prefetched = new Map<OilProvider["id"], { startedAt: number; result: Promise<OilSpecification[]> }>();
  for (const provider of providers) {
    if (!options.prefetch?.includes(provider.id) || !provider.configured || prefetched.has(provider.id)) continue;
    const circuit = circuits.get(provider.id);
    if (circuit && circuit.openUntil > Date.now()) continue;
    const result = Promise.resolve().then(() => provider.lookup(normalizedQuery));
    // Ответ может так и не понадобиться: отказ такого запроса не должен всплыть необработанным.
    result.catch(() => undefined);
    prefetched.set(provider.id, { startedAt: Date.now(), result });
  }

  for (const provider of providers) {
    const early = prefetched.get(provider.id);
    const startedAt = early?.startedAt ?? Date.now();
    if (!provider.configured) {
      attempts.push({ provider: provider.id, label: provider.label, status: "not_configured", durationMs: 0 });
      continue;
    }

    const circuit = circuits.get(provider.id);
    if (!early && provider.id !== "local_oem" && circuit && circuit.openUntil > Date.now()) {
      // Предохранитель бережёт внешний источник от шквала запросов. Но если
      // моторного масла нет ни у кого, машина у стойки важнее экономии:
      // отключённый провайдер пробуется один раз, счётчик сбоев не сбрасывая.
      const nothingForEngine = !collected.some((specification) => specificationSystem(specification) === "engine");
      if (!nothingForEngine || circuit.retriedWhileOpen) {
        attempts.push({ provider: provider.id, label: provider.label, status: "circuit_open", durationMs: 0 });
        continue;
      }
      circuits.set(provider.id, { ...circuit, retriedWhileOpen: true });
    }

    try {
      const specifications = await (early ? early.result : provider.lookup(normalizedQuery));
      circuits.delete(provider.id);
      if (specifications.length === 0) {
        attempts.push({ provider: provider.id, label: provider.label, status: "not_found", durationMs: elapsed(startedAt) });
        continue;
      }

      attempts.push({ provider: provider.id, label: provider.label, status: "success", durationMs: elapsed(startedAt) });
      if (!options.complementMissingSystems) {
        return {
          specifications: tidySpecifications(specifications),
          activeProvider: provider.id,
          providersUsed: [provider.id],
          configured: providers.some((item) => item.configured),
          attempts,
        };
      }

      const merged = mergeMissingSystems(collected, specifications);
      if (merged.length > collected.length) providersUsed.push(provider.id);
      collected = merged;
      if (hasBothServiceSystems(collected)) break;
    } catch {
      if (provider.id !== "local_oem") {
        const failures = (circuit?.failures ?? 0) + 1;
        circuits.set(provider.id, {
          failures,
          openUntil: failures >= FAILURE_THRESHOLD ? Date.now() + CIRCUIT_COOLDOWN_MS : 0,
        });
      }
      attempts.push({ provider: provider.id, label: provider.label, status: "failed", durationMs: elapsed(startedAt) });
    }
  }

  return {
    specifications: tidySpecifications(collected),
    activeProvider: providersUsed[0] ?? null,
    providersUsed,
    configured: providers.some((provider) => provider.configured),
    attempts,
  };
}

export function resetOilProviderCircuits() {
  circuits.clear();
}

// ───────────── Что из подбора масла уходит наружу ─────────────
//
// Данные каталога масел показываются от имени сервиса: «Каталог NNN Service»,
// без ссылок на чужой сайт и без названий чужих масел. Чистка идёт на выходе —
// так чистыми выходят и ответы из старого кэша (Redis, память подбора по VIN).
// Остальные источники (Olyslager, TecRMI, руководства) — как есть.

/** Ссылка для экрана: адреса каталога масел (и прежние наши /api/ravenol…) → "". */
export function publicSourceUrl(url: string | null | undefined): string {
  const value = String(url ?? "").trim();
  return !value || BRAND_PATTERN.test(value) ? "" : value;
}

type ReferenceProduct = NonNullable<OilSpecification["referenceProducts"]>[number];

function publicReferenceProduct(product: ReferenceProduct, system: OilSpecification["system"]): ReferenceProduct {
  const standards = publicStandards(product.standards);
  const branded = BRAND_PATTERN.test(`${product.name ?? ""} ${product.code ?? ""} ${product.sourceUrl ?? ""}`);
  if (!branded) return { ...product, standards };
  // Продукт каталога масел: остаются вязкость и спецификации, без названия, артикула и ссылки.
  return {
    code: "",
    name: catalogProductName({ name: product.name, viscosity: product.viscosity }, system === "transmission" ? "transmission" : system === "engine" ? "engine" : null),
    viscosity: scrubBrand(product.viscosity),
    standards,
  };
}

/** Одна спецификация для экрана и для записи в заказ. Повторный вызов ничего не меняет. */
export function publicOilSpecification(specification: OilSpecification): OilSpecification {
  const result: OilSpecification = {
    ...specification,
    component: scrubBrand(specification.component),
    viscosity: scrubBrand(specification.viscosity),
    approvals: (specification.approvals ?? []).map((item) => scrubBrand(item)).filter(Boolean),
    capacity: scrubBrand(specification.capacity),
    note: scrubBrand(specification.note),
    source: specification.provider === "ravenol" ? CATALOG_SOURCE : scrubBrand(specification.source),
  };
  if (specification.variantCode !== undefined) result.variantCode = scrubBrand(specification.variantCode);
  if (specification.sourceUrl !== undefined) result.sourceUrl = publicSourceUrl(specification.sourceUrl);
  if (specification.serviceInterval !== undefined) result.serviceInterval = scrubBrand(specification.serviceInterval);
  if (specification.referenceProducts) {
    result.referenceProducts = specification.referenceProducts.map((product) => publicReferenceProduct(product, specification.system));
  }
  return result;
}

export function publicOilSpecifications(specifications: OilSpecification[] | null | undefined): OilSpecification[] {
  return (specifications ?? []).map(publicOilSpecification);
}

/** Подпись попытки источника: каталог масел — «Каталог NNN Service» по коду провайдера. */
export function publicOilAttempts(attempts: OilProviderAttempt[] | null | undefined): OilProviderAttempt[] {
  return (attempts ?? []).map((attempt) => ({
    ...attempt,
    label: attempt.provider === "ravenol" ? CATALOG_SOURCE : scrubBrand(attempt.label),
  }));
}

/** Результат цепочки для экрана: спецификации и подписи попыток — без имени каталога масел. */
export function publicOilLookup<T extends Pick<OilLookupResult, "specifications" | "attempts">>(result: T): T {
  return { ...result, specifications: publicOilSpecifications(result.specifications), attempts: publicOilAttempts(result.attempts) };
}

/**
 * Внутренние коды, которые чистка текста не трогает: по ним экран и сервер
 * принимают решения («ravenol» у провайдера — код, а не надпись).
 */
const INTERNAL_KEYS = new Set(["provider", "providersUsed", "activeProvider", "id", "typeId", "path", "slug"]);

/**
 * Глубокая чистка текста для экрана: все строки — через scrubBrand, ссылки
 * (url, sourceUrl) на каталог масел — в "". Коды из INTERNAL_KEYS не трогаются.
 * Не для складских товаров: там марка — настоящее название товара.
 */
export function scrubBrandDeep<T>(value: T, key = ""): T {
  if (INTERNAL_KEYS.has(key)) return value;
  if (typeof value === "string") {
    // Картинки — через наш прокси (старый префикс переписывается на новый).
    if (/^(?:imageUrl|logoUrl|brandLogoUrl|imageDataUrl)$/.test(key)) return (value ? catalogImageSrc(value) ?? "" : value) as T;
    if (/url$/i.test(key)) return publicSourceUrl(value) as T;
    return scrubBrand(value) as T;
  }
  if (Array.isArray(value)) return value.map((item) => scrubBrandDeep(item, key)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrubBrandDeep(item, name)])) as T;
  }
  return value;
}
