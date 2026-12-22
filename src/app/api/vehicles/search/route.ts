import { getDb } from "@/lib/db";
import { lookupFilterFallbacks } from "@/lib/filter-fallbacks.server";
import { lookupOilWithFailover } from "@/lib/oil-providers.server";
import { publicOilLookup } from "@/lib/oil-provider-chain";
import { matchCatalogOils, type CatalogOilProduct } from "@/lib/oil-catalog-match";
import { enrichWithUnitedOil } from "@/lib/united-oil-datasheets";
import { adviseForSpecifications, highMileageSpecifications } from "@/lib/high-mileage-advisor";
import { detectEngineAspiration, aspirationReason } from "@/lib/engine-aspiration";
import { parseDetailFuel } from "@/lib/engine-detail-parse";
import { detectPowertrain, ELECTRIC_SERVICE_NOTE } from "@/lib/powertrain";
import { resolveBrand } from "@/lib/brand-registry";
import { simplifyVehicleModelName } from "@/lib/model-name";
import { enrichOilWithFallbacks } from "@/lib/oil-fallback-enrichment";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { reportRouteError } from "@/lib/error-monitor.server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { z } from "zod";

import { normalizeDisplacementCc } from "@/lib/engine-displacement";
import { orderFilters } from "@/lib/filter-order";
import { enrichTransmissionSpecifications, transmissionFilterNotes } from "@/lib/transmission-enrichment";
import { verifiedTransmissionNotes } from "@/lib/transmission-filter-verified.server";
import { withDeadline } from "@/lib/deadline";
import { engineByJdmModel } from "@/lib/jdm-body-engine";

/** Модели, у которых салонного фильтра нет с завода (пустая категория — конструкция). */
const NO_CABIN_FILTER_MODELS: Array<[RegExp, RegExp]> = [
  [/^CHERY$/i, /^(?:QQ|QQ3|S11|J1|SWEET)\b/i],
  [/^DAEWOO$/i, /^(?:MATIZ|TICO)\b/i],
  [/^LADA$/i, /^(?:2101|2104|2105|2106|2107|NIVA\b(?!\s*(?:TRAVEL|LEGEND))|4X4|SAMARA|2108|2109|21099)\b/i],
  [/^UZ-?DAEWOO$|^RAVON$/i, /^(?:MATIZ|TICO)\b/i],
];

export const runtime = "nodejs";
/** См. подбор по VIN: холодный обход каталогов не укладывается в тридцать секунд. */
export const maxDuration = 45;

/**
 * Общий срок подбора — как у подбора по VIN: десять с лишним секунд из 45
 * остаются на склад и ответ. Раньше срока не было вовсе: ступени (веер, два
 * повтора веера, второй заход за маслом с ИИ, расширенный поиск с ИИ)
 * складывались, и запасной подбор Pajero Junior после 504 сам падал в 504.
 */
const SEARCH_BUDGET_MS = 34_000;
/** Меньше этого остатка необязательный повтор веера не начинаем: он не успеет. */
const RETRY_MIN_LEFT_MS = 8_000;

/**
 * Подбор без VIN: клиент пришёл без техпаспорта или не знает VIN.
 * Марка/модель/год обязательны, остальное уточняет модификацию.
 * Прогоняются те же адаптеры фильтров и цепочка масла, что и при VIN-подборе.
 */
const schema = z.object({
  make: z.string().trim().min(2).max(60),
  model: z.string().trim().min(1).max(80),
  year: z.union([z.string().trim().regex(/^\d{4}$/), z.number().int().min(1950).max(2050)]),
  trim: z.string().trim().max(120).optional(),
  // Тот же приём объёма, что и в подборе по VIN: «2.4» и «1,5 л» переводятся
  // в кубические сантиметры, а не отвергаются как негодная форма.
  engineDisplacementCc: z.preprocess(
    (value) => normalizeDisplacementCc(value as string | number | null | undefined) ?? undefined,
    z.number().int().min(100).max(20_000).optional(),
  ),
  engineCode: z.string().trim().max(60).optional(),
  bodyCode: z.string().trim().max(60).optional(),
  enginePowerKw: z.union([z.string().trim().regex(/^\d{1,4}$/), z.number().int().min(1).max(2000)]).optional(),
  fuelType: z.preprocess(
    (value) => {
      if (typeof value !== "string" || !value.trim()) return undefined;
      if (/diesel|дизел|\bTDI\b|\bCRDI\b|\bHDI\b/i.test(value)) return "diesel";
      if (/gasoline|petrol|бензин|\bLPG\b|\bCNG\b/i.test(value)) return "gasoline";
      return value;
    },
    z.enum(["gasoline", "diesel"]).optional(),
  ),
  mileageKm: z.number().int().min(0).max(5_000_000).optional(),
});

/**
 * Порядок артикулов внутри каждой категории — тот же, что у подбора по VIN:
 * точные вперёд, внутри равных первым SCT. Без этого один и тот же фильтр
 * показывался по-разному в зависимости от того, пришла машина с техпаспортом
 * или её ввели руками.
 */
function orderServiceFilters<T extends Record<string, Array<{ source: string; confidence: string }>>>(filters: T): T {
  return Object.fromEntries(
    Object.entries(filters).map(([category, items]) => [category, orderFilters(items)]),
  ) as T;
}

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  // Единственные два платных маршрута сервиса: когда каталоги молчат, подбор
  // уходит в оплачиваемую модель, и ответ на несуществующую машину не
  // кэшируется — каждый такой запрос стоит денег. Сессия сотрудника одна на
  // точку и живёт двенадцать часов, поэтому цикл из браузера мог бы жечь
  // баланс без остановки. Потолок общий на оба маршрута и нарочно щедрый:
  // смена с приёмкой по нескольку подборов на машину в него не упирается, а
  // бесконечный цикл упирается сразу. Стоит после проверки сессии, чтобы
  // чужие неавторизованные запросы не съедали окно у своих.
  const throttled = rateLimitResponse(request, "vehicle-lookup", 120, 15 * 60_000);
  if (throttled) return throttled;
  const deadlineAt = Date.now() + SEARCH_BUDGET_MS;
  const left = () => deadlineAt - Date.now();
  try {
    const body = schema.safeParse(await request.json());
    if (!body.success) return Response.json({ error: body.error.issues[0]?.message ?? "Проверьте марку, модель и год" }, { status: 400 });
    const input = body.data;
    const brand = resolveBrand(input.make);
    const make = brand?.make ?? input.make;
    // «Mustang» или «Land Cruiser» в поле марки: марка разворачивается,
    // а название переезжает в модель, если модель не совпадает с ним.
    const model = brand?.impliedModel && !input.model.toUpperCase().includes(brand.impliedModel.toUpperCase())
      ? `${brand.impliedModel} ${input.model}`.trim()
      : input.model;
    const year = String(input.year);
    const engineDisplacementCc = input.engineDisplacementCc === undefined ? undefined : String(input.engineDisplacementCc);
    const enginePowerKw = input.enginePowerKw === undefined ? undefined : String(input.enginePowerKw);
    // Мотор по модели: японская модель, которую таблица кузовов покрывает
    // целиком (Pajero Junior — только H57A с 4A31), называет мотор и без номера
    // кузова. Иначе ручной подбор Pajero Junior оставался без моторного масла:
    // SCT свой 4A31 отбрасывает — у него 59 кВт, в техпаспорте 36. Год и объём
    // из формы обязаны сойтись с таблицей; код, названный менеджером, важнее.
    const modelEngine = input.engineCode ? null : engineByJdmModel({
      make, model, year: input.year, engineDisplacementCc: input.engineDisplacementCc,
    });
    const engineCodes = input.engineCode ? [input.engineCode] : modelEngine ? [modelEngine.engineCode] : [];
    // Кузов подставляется, только когда он один: у Toppo BJ Wide их два
    // (H43A 2WD, H48A 4WD), и строгий фильтр кузова отбросил бы второй.
    const modelBody = modelEngine?.bodyIsModelCode && modelEngine.bodies.length === 1 ? modelEngine.bodies[0] : undefined;
    const bodyCodes = input.bodyCode ? [input.bodyCode] : modelBody ? [modelBody] : [];
    // Запись справочника масел для этой модели не заводская (4A30 у Pajero
    // Mini H51A/H56A) — масло по ней подписывается «подтвердить».
    const unconfirmedEngineCodes = modelEngine?.oilUnconfirmed ? [modelEngine.engineCode] : [];
    // Топливо снимает главную неоднозначность справочников масла (Focus 1.5
    // Duratec-бензин vs 1.5 EcoBlue-дизель, оба 88 кВт) — когда клиент его
    // не передал, оно выводится из комплектации и кода двигателя.
    const fuelType = input.fuelType ?? parseDetailFuel(input.trim, input.engineCode) ?? modelEngine?.fuel ?? undefined;

    const filterQuery = {
      make, model, year,
      trim: input.trim,
      engineCodes, bodyCodes,
      engineDisplacementCc,
      enginePowerKw,
      fuelType,
    };
    const [filtersResult, oilResult] = await Promise.allSettled([
      withDeadline(lookupFilterFallbacks(filterQuery), left(), "Фильтры"),
      withDeadline(lookupOilWithFailover({
        vin: "",
        make, model,
        bodyCodes, engineCodes,
        ...(unconfirmedEngineCodes.length ? { unconfirmedEngineCodes } : {}),
        modelYear: year,
        engineDisplacementCc,
        enginePowerKw,
        trim: input.trim,
        fuelType,
        // ИИ — последняя ступень цепочки — получает только остаток общего срока.
      }, { deadlineAt }), left(), "Масла"),
    ]);
    let filters = filtersResult.status === "fulfilled"
      ? filtersResult.value
      : { filters: { oil: [], air: [], fuel: [], cabin: [], transmission: [] }, sources: [], serviceNotes: { oil: [], air: [], fuel: [], cabin: [], transmission: [] } };
    if (!Object.values(filters.filters).some((items) => items.length > 0) && left() >= RETRY_MIN_LEFT_MS) {
      // «JOLION SUV», «X70 Plus» и другие каталожные имена с суффиксами:
      // источники фильтров знают короткое имя — повтор с упрощённым.
      const simplifiedModel = simplifyVehicleModelName(model);
      if (simplifiedModel) {
        const retry = await withDeadline(lookupFilterFallbacks({ ...filterQuery, model: simplifiedModel }), left(), "Фильтры: упрощённое имя").catch(() => null);
        if (retry && Object.values(retry.filters).some((items) => items.length > 0)) filters = retry;
      }
    }
    if (!Object.values(filters.filters).some((items) => items.length > 0)
      && (filterQuery.engineDisplacementCc || filterQuery.enginePowerKw) && left() >= RETRY_MIN_LEFT_MS) {
      // Объём/мощность могли быть введены с ошибкой (у Camaro 2013 нет
      // мотора 5.7): лучше кандидаты по модели и году, чем пустой экран.
      // Каталожное имя с суффиксом + ошибочный объём: упрощённое имя
      // комбинируется со сбросом объёма, а не теряется между ступенями.
      const simplifiedForStage3 = simplifyVehicleModelName(model);
      let retry = await withDeadline(lookupFilterFallbacks({
        ...filterQuery,
        engineDisplacementCc: undefined,
        enginePowerKw: undefined,
      }), left(), "Фильтры без объёма").catch(() => null);
      if ((!retry || !Object.values(retry.filters).some((items) => items.length > 0)) && simplifiedForStage3 && left() >= RETRY_MIN_LEFT_MS) {
        retry = await withDeadline(lookupFilterFallbacks({
          ...filterQuery,
          model: simplifiedForStage3,
          engineDisplacementCc: undefined,
          enginePowerKw: undefined,
        }), left(), "Фильтры без объёма: упрощённое имя").catch(() => null);
      }
      if (retry && Object.values(retry.filters).some((items) => items.length > 0)) {
        filters = {
          ...retry,
          filters: Object.fromEntries(Object.entries(retry.filters).map(([category, items]) => [
            category,
            // Без подтверждённого двигателя точность заявлять нельзя.
            items.map((item) => ({ ...item, confidence: "catalog" as const })),
          ])) as typeof retry.filters,
        };
      }
    }
    let oil = oilResult.status === "fulfilled"
      ? oilResult.value
      : { specifications: [], activeProvider: null, providersUsed: [], configured: false, attempts: [] };

    // Фильтровые каталоги опознают модификацию точнее справочников масла и
    // пишут её прямо в ссылку на артикул («engType=2C-T», «2.0 TD (CT190_)»).
    // Если масло не нашлось, повторяем подбор уже со знанием мотора: именно
    // так закрываются машины вроде Toyota Caldina 2.0 TD, где фильтры есть,
    // а спецификации жидкости нет.
    //
    // Второй заход — под общим сроком и без ИИ: ИИ за подбор спрашивается не
    // больше одного раза, на первом заходе. Не уложился — остаётся первый заход.
    const firstPassOil = oil;
    const { oil: enrichedOil } = left() < 1_000 ? { oil: firstPassOil } : await withDeadline(enrichOilWithFallbacks({
      oil,
      filters: filters.filters,
      filterSources: filters.sources,
      make, model, year,
      engineCodes, bodyCodes,
      unconfirmedEngineCodes,
      engineDisplacementCc,
      enginePowerKw,
      trim: input.trim,
      fuelType,
      // Ручной ввод марки с моделью — тот же поток, что и приёмка по VIN, и
      // подбирать он обязан так же: код мотора, который каталог фильтров уже
      // назвал, должен доходить и сюда. Без этого весь ручной маршрут оставался
      // без справочника «двигатель → масло».
      catalogIdentity: filters.identity ?? null,
      lookupOil: (query) => lookupOilWithFailover(query, { ai: false }),
    }), left(), "Второй заход за маслом").catch(() => ({ oil: firstPassOil }));
    // Второй заход (справочник по коду мотора) приносит строки мимо цепочки
    // провайдеров — чистим весь результат: ни имени каталога масел, ни его
    // адресов и названий масел в ответе.
    oil = publicOilLookup(enrichedOil);

    // Салонные фильтры массово появились с середины 90-х: для классики
    // пустая категория — это конструкция машины, а не пробел данных.
    if (!filters.filters.cabin.length && Number(year) < 1995) {
      filters.serviceNotes.cabin = [
        ...(filters.serviceNotes.cabin ?? []),
        "Автомобили до середины 1990-х обычно не имеют салонного фильтра — категория пуста по конструкции",
      ];
    }
    // Бюджетные малолитражки без штатного салонного фильтра — тоже конструкция.
    const noCabinByDesign = NO_CABIN_FILTER_MODELS.find(([makePattern, modelPattern]) => makePattern.test(make) && modelPattern.test(model));
    if (!filters.filters.cabin.length && noCabinByDesign) {
      filters.serviceNotes.cabin = [
        ...(filters.serviceNotes.cabin ?? []),
        `${make} ${model}: салонный фильтр штатно не предусмотрен — категория пуста по конструкции`,
      ];
    }

    const aspirationBase = {
      engineCodes,
      make,
      model,
      fuelType,
      year,
      engineDisplacementCc,
      enginePowerKw: input.enginePowerKw,
    };
    let engineAspiration = detectEngineAspiration({ ...aspirationBase, trim: input.trim });
    if (engineAspiration.confidence !== "high" && oil.specifications.length) {
      // Подбор масла уже определил конкретную модификацию (например,
      // «G70 2.0 T-GDI» или «LS 460 4.6 (1UR-FSE)») — её имя выдаёт код
      // мотора и тип впуска надёжнее эвристик по эпохе.
      const enriched = detectEngineAspiration({
        ...aspirationBase,
        // Заметки справочника идут отдельным полем: из них берутся коды
        // моторов, но не маркетинговые признаки наддува — в чужой строке
        // заметки легко попадается «TD» от соседней модификации.
        catalogText: oil.specifications.slice(0, 3).map((item) => item.note).filter(Boolean).join(" "),
      });
      if (enriched.aspiration !== "unknown" && (engineAspiration.aspiration === "unknown" || enriched.confidence === "high")) {
        // Менеджер должен видеть, по какой модификации сделан вывод: у одной
        // модели бывают и атмо, и турбо-версии. Но именно модификацию, а не
        // заметку справочника целиком — она бывает в тысячу знаков, и строка
        // «Тип двигателя» превращалась в нечитаемую простыню на пол-экрана.
        engineAspiration = { ...enriched, reason: aspirationReason(enriched.reason, oil.specifications[0]?.note) };
      }
    }

    // Электромобиль: моторного масла и фильтров двигателя нет — масло не
    // подбирается, из фильтров остаётся только салонный, а пустые категории
    // помечаются «не предусмотрено конструкцией».
    const powertrain = detectPowertrain({
      make, model,
      trim: input.trim,
      fuelType,
      engineDisplacementCc,
      engineCode: input.engineCode,
    });
    if (powertrain.powertrain === "electric") {
      oil = { ...oil, specifications: [], activeProvider: null, attempts: [] };
      filters = {
        ...filters,
        filters: { oil: [], air: [], fuel: [], cabin: filters.filters.cabin, transmission: [] },
        serviceNotes: {
          ...filters.serviceNotes,
          oil: ["Электромобиль: моторного масла и масляного фильтра нет по конструкции"],
          air: ["Электромобиль: воздушного фильтра двигателя нет по конструкции"],
          transmission: ["Электромобиль: фильтра АКПП нет по конструкции; масло редуктора — по регламенту дилера"],
        },
      };
    }

    const foundFilters = Object.values(filters.filters).some((items) => items.length > 0);
    if (powertrain.powertrain === "electric" && !foundFilters) {
      // Салонный фильтр не нашёлся, но машина опознана как электромобиль —
      // это не «ничего не найдено», а известный тип с известным регламентом.
      return Response.json({
        query: { make, model, year, trim: input.trim ?? "", engineDisplacementCc: "", fuelType: "" },
        resolvedBrand: brand ? { make: brand.make, region: brand.region } : null,
        powertrain,
        engineAspiration,
        serviceFilters: orderServiceFilters(filters.filters),
        serviceFilterNotes: filters.serviceNotes,
        oilSpecifications: [],
        catalogMatches: [],
        highMileageAdvice: [],
        highMileageMatches: [],
        sources: { filters: filters.sources, oil: { ok: false, configured: oil.configured, provider: null, attempts: [], note: ELECTRIC_SERVICE_NOTE } },
      });
    }
    // Последняя попытка — без объёма двигателя.
    //
    // Chevrolet Monza: в техпаспорте 1490 см³, а каталоги знают эту машину
    // только как 1.0 турбо. Объём из документа отсекал всё подчистую, и
    // менеджер получал «ничего не найдено» там, где данные по модели есть.
    // Показать их с оговоркой честнее, чем не показать вовсе: механик сверит
    // объём заливки по капоту, а без подбора он остаётся вообще ни с чем.
    let displacementWidened = false;
    if (!foundFilters && oil.specifications.length === 0 && engineDisplacementCc && left() >= RETRY_MIN_LEFT_MS) {
      const [widerFilters, widerOil] = await Promise.allSettled([
        withDeadline(lookupFilterFallbacks({ ...filterQuery, engineDisplacementCc: undefined }), left(), "Фильтры без объёма"),
        // Без ИИ: по модели без объёма он всё равно не назвал бы заправку, а
        // первый заход его уже спросил.
        withDeadline(lookupOilWithFailover({
          vin: "",
          make, model,
          bodyCodes, engineCodes,
          ...(unconfirmedEngineCodes.length ? { unconfirmedEngineCodes } : {}),
          modelYear: year,
          engineDisplacementCc: undefined,
          enginePowerKw,
          trim: input.trim,
          fuelType,
        }, { ai: false }), left(), "Масла без объёма"),
      ]);
      const widerFiltersValue = widerFilters.status === "fulfilled" ? widerFilters.value : null;
      const widerOilValue = widerOil.status === "fulfilled" ? widerOil.value : null;
      const gotFilters = Boolean(widerFiltersValue && Object.values(widerFiltersValue.filters).some((items) => items.length > 0));
      const gotOil = Boolean(widerOilValue && widerOilValue.specifications.length > 0);
      if (gotFilters || gotOil) {
        displacementWidened = true;
        const notice = `В каталоге нет версии на ${engineDisplacementCc} см³ — показано по модели и году, сверьте объём заливки с руководством`;
        if (widerFiltersValue) {
          filters = {
            ...widerFiltersValue,
            serviceNotes: Object.fromEntries(Object.entries(widerFiltersValue.serviceNotes).map(([category, notes]) => [
              category,
              widerFiltersValue.filters[category as keyof typeof widerFiltersValue.filters].length ? [notice, ...notes] : notes,
            ])) as typeof widerFiltersValue.serviceNotes,
          };
        }
        if (widerOilValue) {
          oil = {
            ...widerOilValue,
            specifications: widerOilValue.specifications.map((specification) => ({
              ...specification,
              note: [notice, specification.note].filter(Boolean).join(" · "),
            })),
          };
        }
      }
    }

    const foundAfterWidening = Object.values(filters.filters).some((items) => items.length > 0);
    if (!foundAfterWidening && oil.specifications.length === 0) {
      return Response.json({
        query: { make, model, year },
        serviceFilters: orderServiceFilters(filters.filters),
        sources: { filters: filters.sources, oil: { ok: false, attempts: oil.attempts } },
        error: engineDisplacementCc
          ? `По «${make} ${model}» ${year} года с объёмом ${engineDisplacementCc} см³ ничего не найдено — проверьте объём или уберите его и выберите модификацию из каталога`
          : "По этой марке, модели и году ничего не найдено: уточните двигатель, кузов или год",
      }, { status: 404 });
    }

    // Склад и советник по пробегу вынесены в собственный обработчик — ровно
    // как в подборе по VIN. Иначе отказ своей базы на этом шаге превращал уже
    // готовый подбор фильтров и масла в ответ «не удалось выполнить подбор»:
    // менеджер повторял запрос, снова гонял внешние каталоги и снова получал
    // отказ, хотя всё нужное было найдено с первого раза.
    let products: ReturnType<typeof enrichWithUnitedOil>[] = [];
    let highMileageAdvice: ReturnType<typeof adviseForSpecifications> = [];
    let highMileageMatches: ReturnType<typeof matchCatalogOils> = [];
    let catalogWarning = "";
    try {
      // Склад ждём не дольше, чем осталось до потолка маршрута: подбор готов,
      // и залипшее соединение с базой не должно превратить его в 504.
      const warehouse = await withDeadline(getDb().prepare(`SELECT id, name, viscosity, approvals,
        price_per_liter_tiyn AS pricePerLiterTiyn FROM products ORDER BY name`).all() as Promise<CatalogOilProduct[]>,
      Math.max(1_500, Math.min(8_000, left() + 9_000)), "Склад");
      // Допуски в прайсе поставщика записаны кратко, а подбор сверяет именно их:
      // только допуск доказывает, что канистра со склада подходит машине, а не
      // просто совпала по вязкости. Дополняем тем, что публикует производитель,
      // и заодно прикладываем ссылку на технический паспорт.
      products = warehouse.map(enrichWithUnitedOil);
      highMileageAdvice = input.mileageKm === undefined ? [] : adviseForSpecifications(oil.specifications, {
        mileageKm: input.mileageKm,
        make,
        year,
        aspiration: engineAspiration.aspiration,
      });
      highMileageMatches = highMileageAdvice.length
        ? matchCatalogOils(highMileageSpecifications(oil.specifications, highMileageAdvice), products)
        : [];
    } catch (cause) {
      console.error("[подбор без VIN] каталог склада не прочитан", cause);
      catalogWarning = "Каталог склада сейчас не прочитался — масло выберите вручную. Машина и фильтры подобраны, повторять подбор незачем.";
    }

    // Коробка обслуживается одинаково, пришла машина с техпаспортом или без.
    // Подбор по VIN давно дописывает заводской допуск из своего справочника и
    // объясняет, какой у агрегата фильтр, а этот путь отдавал одно слово «ATF»
    // и молчал про фильтр вовсе: менеджер, оформлявший машину руками, не узнал
    // бы, что сетку положено промыть, а не менять.
    const transmissionYear = Number(year) || undefined;
    // Электромобилю коробка из справочника не дописывается. Иначе выходило
    // так: выше мы уже убрали у него моторные жидкости и фильтры и написали,
    // что их нет по конструкции, а здесь справочник добавлял строку «робот
    // DCT» и требование искать фильтр — два взаимоисключающих ответа в одном
    // экране.
    const isElectric = powertrain.powertrain === "electric";
    const specifications = isElectric
      ? oil.specifications
      : enrichTransmissionSpecifications(oil.specifications, { make, model, year: transmissionYear });
    const orderedFilters = orderServiceFilters(filters.filters);

    return Response.json({
      query: { make, model, year, trim: input.trim ?? "", engineDisplacementCc: engineDisplacementCc ?? "", fuelType: fuelType ?? "" },
      resolvedBrand: brand ? { make: brand.make, region: brand.region } : null,
      // Подбор пришлось делать без объёма из документа: версии на такой объём
      // в каталогах нет. Экран должен сказать об этом менеджеру прямо.
      displacementWidened,
      // Мотор по модели (таблица кузовов JDM): «Мотор по модели Pajero
      // Junior: 4A31» — в той же форме, что мотор по кузову у подбора по VIN.
      frameEngine: modelEngine
        ? {
          body: modelEngine.bodies.join("/"),
          engineCode: modelEngine.engineCode,
          make: modelEngine.make,
          model,
          models: modelEngine.models,
          label: modelEngine.label,
          source: modelEngine.source,
          sourceUrl: modelEngine.sourceUrl,
        }
        : null,
      powertrain,
      engineAspiration,
      serviceFilters: orderedFilters,
      serviceFilterNotes: {
        ...filters.serviceNotes,
        transmission: [
          ...filters.serviceNotes.transmission,
          ...(isElectric
            ? []
            : transmissionFilterNotes({ make, model, year: transmissionYear }, orderedFilters.transmission.length, oil.specifications)),
          // Проверенный справочник по коробке: агрегат, тип фильтра и оговорки
          // («у 2.0 Turbo другая коробка») — механику важнее артикула.
          ...(isElectric ? [] : verifiedTransmissionNotes({ make, model, year: transmissionYear, engineDisplacementCc })),
        ],
      },
      oilSpecifications: specifications,
      catalogMatches: products.length ? matchCatalogOils(specifications, products) : [],
      ...(catalogWarning ? { catalogWarning } : {}),
      highMileageAdvice,
      highMileageMatches,
      sources: {
        filters: filters.sources,
        oil: {
          ok: oil.specifications.length > 0,
          configured: oil.configured,
          provider: oil.activeProvider,
          attempts: oil.attempts,
          note: "Объем, вязкость и OEM-допуск должны подтверждаться сервисной документацией для точного двигателя.",
        },
      },
    });
  } catch (cause) {
    void reportRouteError("vehicle-search", request, cause);
    return Response.json({ error: "Не удалось выполнить подбор по марке и модели" }, { status: 502 });
  }
}
