import { after } from "next/server";
import { getDb } from "@/lib/db";
import { lookupFilterFallbacks } from "@/lib/filter-fallbacks.server";
import { filterFitmentCacheKey, saveFilterFitmentCache } from "@/lib/filter-fitment-cache.server";
import { matchCatalogOils, type CatalogOilProduct } from "@/lib/oil-catalog-match";
import { getRavenolSpecifications, getRavenolVehicleCard, resolveRavenolConsensus, searchRavenolCandidates } from "@/lib/ravenol-oil.server";
import { canAutoSelectRavenol, labelMatchesDisplacement, narrowRavenolCandidates } from "@/lib/ravenol-candidate-match";
import { CATALOG_SOURCE } from "@/lib/ravenol-card";
import { scrubBrand } from "@/lib/brand-scrub";
import { modelAliases } from "@/lib/model-aliases";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";
import { pickModificationByAi, type AiVehicleFacts } from "@/lib/ai-vehicle.server";

/**
 * Подбор масла по каталогу NNN Service: поиск модификации (search), масло и
 * фильтры по выбранной модификации (recommend), карточка машины (card).
 *
 * Прежний адрес /api/ravenol отдаёт этот же обработчик (re-export) — для
 * вкладок стойки, открытых до переезда. Всё, что уходит в ответ, — от имени
 * сервиса: источник «Каталог NNN Service», без ссылок на чужой сайт и без
 * названий чужих масел (спецификации и карточка чистятся в ravenol-oil.server).
 */

export const runtime = "nodejs";
export const maxDuration = 30;

const searchSchema = z.object({
  action: z.literal("search"),
  make: z.string().trim().min(2).max(60),
  model: z.string().trim().min(1).max(80),
  year: z.union([z.string().trim().max(4), z.number().int()]).optional(),
  bodyCodes: z.array(z.string().trim().max(40)).max(8).optional(),
  engineCodes: z.array(z.string().trim().max(40)).max(8).optional(),
  engineDisplacementCc: z.union([z.string().trim().max(8), z.number().nonnegative()]).optional(),
  enginePowerKw: z.union([z.string().trim().max(8), z.number().nonnegative()]).optional(),
  trim: z.string().trim().max(80).optional(),
  series: z.string().trim().max(80).optional(),
  driveType: z.string().trim().max(80).optional(),
  vin: z.string().trim().max(20).optional(),
  fuelType: z.enum(["gasoline", "diesel"]).optional(),
  market: z.enum(["eu", "rus", "usa", "mex", "asia"]).optional(),
  // Что источник с веб-поиском узнал по VIN: по этому выбирается одна строка,
  // когда каталог сузил список, но не до одной.
  aiVehicle: z.object({
    engineCode: z.string().max(40).optional(),
    engineName: z.string().max(120).optional(),
    bodyCode: z.string().max(40).optional(),
    market: z.string().max(40).optional(),
    confidence: z.string().max(10).optional(),
  }).passthrough().nullable().optional(),
});

const recommendationSchema = z.object({
  action: z.literal("recommend"),
  typeId: z.string().regex(/^[a-f0-9]{16}$/i),
  modificationLabel: z.string().trim().max(240).optional(),
  vin: z.string().trim().max(20).optional(),
  make: z.string().trim().max(60).optional(),
  model: z.string().trim().max(80).optional(),
  year: z.union([z.string().trim().max(4), z.number().int()]).optional(),
  bodyCodes: z.array(z.string().trim().max(40)).max(8).optional(),
  engineCodes: z.array(z.string().trim().max(40)).max(8).optional(),
  engineDisplacementCc: z.union([z.string().trim().max(8), z.number().nonnegative()]).optional(),
  enginePowerKw: z.union([z.string().trim().max(8), z.number().nonnegative()]).optional(),
  fuelType: z.enum(["gasoline", "diesel"]).optional(),
});

// Карточка машины отдельным лёгким запросом: стойка просит её, когда
// подбор пришёл с cardPending: true.
const cardSchema = z.object({
  action: z.literal("card"),
  typeId: z.string().regex(/^[a-f0-9]{16}$/i),
});

const schema = z.discriminatedUnion("action", [searchSchema, recommendationSchema, cardSchema]);

/**
 * Сколько ещё ждать карточку машины, когда подбор масла и фильтров уже готов.
 * Готовая карточка приходит из кэша (Redis отвечает за 300 мс или считается
 * недоступным), а свежая, посчитанная вместе с подбором, готова вместе с ним.
 * Не успела за это время — значит, ей нужен запрос к каталогу (2–4 с), а
 * подбор, скорее всего, пришёл из кэша мгновенно: ждать его незачем. Ответ
 * уходит с card: null и cardPending: true, карточка досчитывается после ответа
 * и ложится в кэш, стойка забирает её запросом action: "card".
 */
const CARD_GRACE_MS = 500;

/**
 * Досчитать после ответа. Без after() на Vercel недосчитанное обещание
 * замерзает вместе с функцией, и карточка так и не попадает в кэш.
 */
function finishAfterResponse(pending: Promise<unknown>) {
  try {
    after(() => pending.then(() => undefined, () => undefined));
  } catch {
    // Вне запроса Next (скрипт, тест) after() недоступен — обещание досчитается само.
  }
}

async function optionalWithin<T>(operation: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([operation.catch(() => null), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "mechanic", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json());
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Проверьте запрос" }, { status: 400 });
  try {
    if (parsed.data.action === "search") {
      const query = {
        ...parsed.data,
        year: parsed.data.year === undefined ? undefined : String(parsed.data.year),
      };
      let allCandidates = await searchRavenolCandidates(query);
      // Каталог знает машину под экспортным именем: Grandeur лежит как Azera,
      // Cerato — как Forte. Без второго захода менеджер видит пустой список и
      // решает, что машины в базе нет.
      let aliasUsed = "";
      if (!allCandidates.length) {
        for (const alias of modelAliases(query.make, query.model)) {
          const found = await searchRavenolCandidates({ ...query, model: alias });
          if (found.length) {
            allCandidates = found;
            aliasUsed = alias;
            break;
          }
        }
      }
      // Менеджер уже назвал год и объём — значит поколения, которые в этот год
      // не выпускались, и моторы другого объёма показывать незачем. Полный
      // список остаётся доступен кнопкой, но по умолчанию его никто не листает.
      const narrowing = narrowRavenolCandidates(allCandidates, query);
      const candidates = narrowing.candidates;
      // Когда точный авто-выбор невозможен (20i vs 28i, открытые годы у свежих
      // моделей), сервер сравнивает рекомендации близких кандидатов: если
      // вязкость совпадает, клиент может применить общую без ручного выбора.
      let consensus: { typeId: string; labels: string[]; capacityNote: string } | null = null;
      // Каталог сузил список, но не до одной строки — и раньше на этом всё
      // останавливалось: «выберите двигатель / поколение». Теперь одну строку
      // выбирает источник, который знает машину по VIN. Выбор проверен: строка
      // обязана быть из списка, мощность строки — сойтись с документом, и он
      // запоминается за VIN.
      //
      // Факты по VIN из приёмки необязательны: когда каталог фильтров сам
      // назвал код двигателя, приёмка их не ждёт и не присылает — но VIN и
      // мощность из документа источнику достаточно. Без VIN и без мощности
      // выбирать не из чего: между 8V и 16V одного объёма отличает только она.
      let aiPick: { typeId: string; reason: string } | null = null;
      const aiFacts = (parsed.data.aiVehicle ?? null) as AiVehicleFacts | null;
      const canAskAi = Boolean(query.vin || aiFacts || Number(query.enginePowerKw));
      if (candidates.length > 1 && candidates.length <= 40 && !canAutoSelectRavenol(candidates, query) && canAskAi) {
        aiPick = await pickModificationByAi(
          { vin: query.vin, make: query.make, model: query.model, year: query.year, engineDisplacementCc: query.engineDisplacementCc, enginePowerKw: query.enginePowerKw, engineCodes: query.engineCodes, facts: aiFacts },
          candidates.map((candidate) => ({ id: candidate.id, label: candidate.label ?? "" })),
        ).catch(() => null);
      }
      if (candidates.length && !aiPick && !canAutoSelectRavenol(candidates, query)) {
        const resolved = await resolveRavenolConsensus(candidates, Number(query.year) || 0).catch(() => null);
        if (resolved) {
          consensus = {
            typeId: resolved.matched[0].id,
            labels: resolved.matched.map((item) => (item.type || item.label).replace(/^Cars - /, "")),
            capacityNote: resolved.capacityNote,
          };
        }
      }
      // Диагностика для менеджера: если введённый год не совпадает НИ С ОДНИМ
      // выпуском модели (Dodge Charger «1991» при выпусках 1966-1978/1983-1987/
      // 2006-…), причина ручного выбора называется явно, с подсказкой, в каких
      // годах встречается введённый объём двигателя.
      let diagnostic: { type: "year_mismatch"; modelYears: string[]; displacementYears: string[] } | { type: "engine_not_in_catalog"; offeredDisplacements: string[] } | null = null;
      if (narrowing.noEngineMatch) {
        diagnostic = { type: "engine_not_in_catalog", offeredDisplacements: narrowing.offeredDisplacements };
      }
      const requestedYear = Number(query.year);
      if (!diagnostic && !consensus && candidates.length && requestedYear) {
        const dated = candidates.filter((item) => item.yearFrom && item.yearTo);
        const inYear = dated.filter((item) => requestedYear >= (item.yearFrom as number) - 1 && requestedYear <= (item.yearTo as number) + 1);
        if (dated.length && !inYear.length) {
          const mergeRanges = (items: typeof dated) => {
            const sorted = items
              .map((item) => [item.yearFrom as number, item.yearTo as number] as [number, number])
              .sort((left, right) => left[0] - right[0]);
            const merged: Array<[number, number]> = [];
            for (const [from, to] of sorted) {
              const last = merged[merged.length - 1];
              if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
              else merged.push([from, to]);
            }
            return merged.map(([from, to]) => (from === to ? String(from) : `${from}–${to}`));
          };
          const displacementMatches = dated.filter((item) => labelMatchesDisplacement(item.label, query.engineDisplacementCc));
          diagnostic = {
            type: "year_mismatch",
            modelYears: mergeRanges(dated),
            displacementYears: displacementMatches.length ? mergeRanges(displacementMatches) : [],
          };
        }
      }
      return Response.json({
        candidates,
        allCandidates,
        // Под каким именем машина нашлась в каталоге — менеджеру видно, что
        // это та же машина, а не чужая.
        aliasUsed: aliasUsed || null,
        narrowing: {
          narrowed: narrowing.narrowed,
          total: allCandidates.length,
          droppedByYear: narrowing.droppedByYear,
          droppedByDisplacement: narrowing.droppedByDisplacement,
        },
        consensus,
        // Объяснение ИИ идёт на экран — без имени внешнего каталога.
        aiPick: aiPick ? { ...aiPick, reason: scrubBrand(aiPick.reason) } : null,
        diagnostic,
        source: CATALOG_SOURCE,
      });
    }

    if (parsed.data.action === "card") {
      // Только карточка: подбор масла и фильтров стойка уже получила.
      const card = await getRavenolVehicleCard(parsed.data.typeId).catch(() => null);
      return Response.json({ card, source: CATALOG_SOURCE });
    }

    const filterQueryReady = Boolean(parsed.data.make && parsed.data.model && parsed.data.year);
    // Полная карточка машины (все узлы, объёмы, интервалы, картинка) — только
    // информация для менеджера. Её сбой ответ не роняет: card просто null.
    let cardSettled = false;
    const cardPending = getRavenolVehicleCard(parsed.data.typeId)
      .catch(() => null)
      .finally(() => { cardSettled = true; });
    finishAfterResponse(cardPending);
    const [oilSpecifications, filterResult] = await Promise.all([
      getRavenolSpecifications(parsed.data.typeId),
      filterQueryReady ? optionalWithin(lookupFilterFallbacks({
        vin: parsed.data.vin,
        make: parsed.data.make,
        model: parsed.data.model,
        year: String(parsed.data.year),
        trim: parsed.data.modificationLabel,
        modificationId: parsed.data.typeId,
        modificationLabel: parsed.data.modificationLabel,
        bodyCodes: parsed.data.bodyCodes,
        engineCodes: parsed.data.engineCodes,
        engineDisplacementCc: parsed.data.engineDisplacementCc === undefined ? undefined : String(parsed.data.engineDisplacementCc),
        enginePowerKw: parsed.data.enginePowerKw === undefined ? undefined : String(parsed.data.enginePowerKw),
        fuelType: parsed.data.fuelType,
      }), 15_000) : Promise.resolve(null),
    ]);
    if (!oilSpecifications.length) return Response.json({ error: "Для этой модификации в каталоге NNN Service нет данных" }, { status: 404 });
    if (filterResult) {
      const cacheKey = filterFitmentCacheKey({
        identifier: parsed.data.vin,
        make: parsed.data.make,
        model: parsed.data.model,
        year: parsed.data.year === undefined ? undefined : String(parsed.data.year),
        trim: parsed.data.modificationLabel,
        engineDisplacementCc: parsed.data.engineDisplacementCc === undefined ? undefined : String(parsed.data.engineDisplacementCc),
        enginePowerKw: parsed.data.enginePowerKw === undefined ? undefined : String(parsed.data.enginePowerKw),
        engineCodes: parsed.data.engineCodes,
        bodyCodes: parsed.data.bodyCodes,
        fuelType: parsed.data.fuelType,
        modificationId: parsed.data.typeId,
        modificationLabel: parsed.data.modificationLabel,
      });
      await saveFilterFitmentCache(cacheKey, filterResult.filters);
    }
    const products = await getDb().prepare(`SELECT id, name, viscosity, approvals,
      price_per_liter_tiyn AS pricePerLiterTiyn FROM products ORDER BY name`).all() as CatalogOilProduct[];
    const card = await optionalWithin(cardPending, CARD_GRACE_MS);
    return Response.json({
      oilSpecifications,
      catalogMatches: matchCatalogOils(oilSpecifications, products),
      source: CATALOG_SOURCE,
      // Ссылку на чужой сайт наружу не отдаём; поле оставлено для старых клиентов.
      sourceUrl: "",
      serviceFilters: filterResult?.filters,
      serviceFilterNotes: filterResult?.serviceNotes,
      filterSources: filterResult?.sources,
      card,
      // true — карточка ещё считается: взять её запросом { action: "card", typeId }.
      // false при card: null — у каталога карточки по этой модификации нет.
      cardPending: !card && !cardSettled,
      disclaimer: "Подбор справочный. Перед заливкой менеджер сверяет точную модификацию, код двигателя/коробки и руководство автомобиля.",
    });
  } catch {
    return Response.json({ error: "Каталог NNN Service временно недоступен" }, { status: 502 });
  }
}
