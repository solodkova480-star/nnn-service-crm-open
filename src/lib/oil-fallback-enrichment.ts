import { applyEngineCodeOverride } from "@/lib/engine-code-override";
import { displacementsClose } from "@/lib/engine-displacement";
import { guessEngineCodeByModel } from "@/lib/china-engine-map";
import { identifyVehicleFromFilters, type VehicleIdentityHint } from "@/lib/vehicle-identity-from-filters";
import type { OilLookupResult, OilSpecification } from "@/lib/oil-provider-chain";
import type { ServiceFilterRecommendations } from "@/lib/vehicle-lookup";

/**
 * Второй заход за моторным маслом, когда справочники его не дали.
 *
 * Общий для обоих сценариев приёмки: и когда менеджер сканирует техпаспорт и
 * машина определяется по VIN, и когда он вводит марку с моделью руками. Оба
 * пути должны подбирать одинаково — клиенту всё равно, как его машину нашли.
 *
 * Откуда берутся недостающие данные:
 *  - каталоги фильтров опознают модификацию точнее справочников масла и пишут
 *    код мотора прямо в ссылку на артикул («engType=2C-T», «2.0 TD (CT190_)»);
 *  - у китайских марок код мотора выводится из модели и объёма.
 */

export type OilEnrichmentInput = {
  oil: OilLookupResult;
  filters: ServiceFilterRecommendations;
  filterSources: Array<{ note?: string; label?: string }>;
  make: string;
  model: string;
  year?: string;
  engineCodes: string[];
  bodyCodes: string[];
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  trim?: string;
  fuelType?: "gasoline" | "diesel";
  /**
   * Модификация от каталога фильтров (MANN, SCT — данные TecDoc). Ссылка на
   * артикул есть не всегда, а вот выбранную модификацию каталог знает почти
   * всегда: у корейских и китайских машин внутреннего рынка это единственный
   * источник кода мотора, потому что справочники масла такой модели не знают.
   */
  catalogIdentity?: { engineCode?: string; engineVolumeCc?: number; powerKw?: number; fuelType?: "gasoline" | "diesel"; exact: boolean; source: string } | null;
  /**
   * Коды мотора, у которых запись справочника к этой машине заводским
   * документом не подтверждена (таблица кузовов JDM, поле oilUnconfirmed):
   * каталог масел они не перебивают, а во втором заходе подписываются
   * «по сторонним каталогам, подтвердить».
   */
  unconfirmedEngineCodes?: string[];
  lookupOil: (query: {
    vin: string;
    make: string;
    model: string;
    bodyCodes: string[];
    engineCodes: string[];
    unconfirmedEngineCodes?: string[];
    modelYear?: string;
    engineDisplacementCc?: string;
    enginePowerKw?: string;
    trim?: string;
    fuelType?: "gasoline" | "diesel";
  }) => Promise<OilLookupResult>;
};

export type OilEnrichmentResult = {
  oil: OilLookupResult;
  identityHint: VehicleIdentityHint | null;
};

/** Моторное масло считается найденным только с непустой вязкостью. */
export function hasEngineOil(specifications: OilSpecification[]): boolean {
  return specifications.some((specification) => specification.system === "engine"
    && String(specification.viscosity ?? "").trim().length > 0);
}

export async function enrichOilWithFallbacks(input: OilEnrichmentInput): Promise<OilEnrichmentResult> {
  const { oil, filters, filterSources, make, model, year, engineCodes, bodyCodes } = input;
  if (hasEngineOil(oil.specifications)) {
    // Масло нашлось по названию модели — но название живёт дольше машины.
    // «Duster» это и 2.0 F4R 2012 года с 5W-40, и 1.3 TCe 2021-го с 5W-30 RN17.
    // Если каталог фильтров опознал мотор и руководство знает этот код —
    // руководство важнее каталога.
    // Код берём только тот, за который есть чем поручиться: подтверждённый
    // человеком или VIN (engineCodes) либо каталог, уверенный в модификации.
    // Каталог, который сам пишет «модификация неоднозначна», предлагает
    // соседний мотор семейства — по нему подменять вязкость нельзя: так
    // Subaru Outback получал 5W-30 от снятого с производства EJ25 вместо
    // положенных 0W-20.
    const trustedCatalogCode = input.catalogIdentity?.exact ? input.catalogIdentity.engineCode : undefined;
    // Китайская карта моторов выводит код из модели, объёма и мощности — то
    // есть из тех же данных, что уже проверил каталог. Раньше она включалась
    // только при полном отсутствии масла, и две машины на одном моторе могли
    // получить разные рекомендации.
    const chinaCode = guessEngineCodeByModel({
      make, model, year,
      engineDisplacementCc: input.engineDisplacementCc,
      enginePowerKw: input.enginePowerKw,
    })?.engineCode;
    const override = applyEngineCodeOverride(oil.specifications, [...engineCodes, trustedCatalogCode, chinaCode], {
      // Топливо машины известно не всегда: менеджер вводит марку с моделью,
      // а тип топлива в форме не спрашивают. Каталог, опознавший
      // модификацию, знает его из имени — и это уберегает от подмены
      // бензиновой спецификации дизельной записью справочника.
      fuelType: input.fuelType ?? input.catalogIdentity?.fuelType,
      make,
      // Объём из техпаспорта: по нему отсеиваются коды чужих двигателей.
      engineDisplacementCc: input.engineDisplacementCc,
      codeSource: trustedCatalogCode ? input.catalogIdentity?.source : "подтверждённый код",
      bodyCodes,
      unconfirmedEngineCodes: input.unconfirmedEngineCodes,
    });
    if (!override.replaced) return { oil, identityHint: null };
    return { oil: { ...oil, specifications: override.specifications }, identityHint: null };
  }

  // Код мотора от каталога: сперва разбор ссылок на артикулы, затем прямой
  // ответ каталога о выбранной модификации.
  const identityHint = identifyVehicleFromFilters(filters, filterSources)
    ?? (input.catalogIdentity?.engineCode
      ? {
        engineCode: input.catalogIdentity.engineCode,
        engineVolumeCc: input.catalogIdentity.engineVolumeCc,
        powerKw: input.catalogIdentity.powerKw,
        source: input.catalogIdentity.source,
      }
      : null);
  const chinaGuess = guessEngineCodeByModel({
    make, model, year,
    engineDisplacementCc: input.engineDisplacementCc,
    enginePowerKw: input.enginePowerKw,
  });

  const extraEngineCodes = [identityHint?.engineCode, input.catalogIdentity?.engineCode, chinaGuess?.engineCode, ...engineCodes]
    .filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);
  const extraBodyCodes = [identityHint?.bodyCode, ...bodyCodes]
    .filter((value): value is string => Boolean(value));

  // Повторяем, только если появилось что-то новое, иначе это тот же запрос.
  // Объём каталога, отличающийся от документа на округление (1100 против
  // 1090 см³ у Pajero Junior), новым знанием не считается.
  const knowsMore = extraEngineCodes.length > engineCodes.length
    || extraBodyCodes.length > bodyCodes.length
    || Boolean(identityHint?.fuelType && identityHint.fuelType !== input.fuelType)
    || Boolean(identityHint?.engineVolumeCc && !displacementsClose(identityHint.engineVolumeCc, input.engineDisplacementCc));
  if (!knowsMore) return { oil, identityHint };

  const retry = await input.lookupOil({
    vin: "",
    make, model,
    bodyCodes: extraBodyCodes,
    engineCodes: extraEngineCodes,
    ...(input.unconfirmedEngineCodes?.length ? { unconfirmedEngineCodes: input.unconfirmedEngineCodes } : {}),
    modelYear: year,
    engineDisplacementCc: identityHint?.engineVolumeCc ? String(identityHint.engineVolumeCc) : input.engineDisplacementCc,
    enginePowerKw: identityHint?.powerKw ? String(identityHint.powerKw) : input.enginePowerKw,
    trim: input.trim,
    fuelType: identityHint?.fuelType ?? input.fuelType,
  }).catch(() => null);

  if (!retry || !hasEngineOil(retry.specifications)) return { oil, identityHint };

  const origin = identityHint?.source
    ? `Модификация опознана по каталогу фильтров (${identityHint.source})${identityHint.engineCode ? `: двигатель ${identityHint.engineCode}` : ""}`
    : chinaGuess
      ? `Двигатель определён по модели: ${chinaGuess.engineCode}`
      : "";

  return {
    identityHint,
    oil: {
      ...retry,
      attempts: [...oil.attempts, ...retry.attempts],
      // Найденная ранее трансмиссионная жидкость не теряется.
      specifications: [
        ...oil.specifications.filter((specification) => specification.system !== "engine"),
        ...retry.specifications,
      ].map((specification) => ({
        ...specification,
        note: [specification.note, origin ? `${origin} — сверьте с руководством.` : ""]
          .filter(Boolean).join(" "),
      })),
    },
  };
}
