import { audit, getDb } from "@/lib/db";
import { httpUrlOrEmpty } from "@/lib/oil-specification-normalizer";
import { publicSourceUrl } from "@/lib/oil-provider-chain";
import { CATALOG_SOURCE } from "@/lib/ravenol-card";
import { scrubBrand } from "@/lib/brand-scrub";
import { containerReservationSql, liveOrderReservation } from "@/lib/stock-reservation";
import { detectPowertrain } from "@/lib/powertrain";
import { matchCatalogOils } from "@/lib/oil-catalog-match";
import { normalizePhone, phoneSearchSuffix } from "@/lib/phone";
import { sha256 } from "@/lib/receipt-verifier";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { publicRequestOrigin } from "@/lib/public-origin";
import { verifyServiceVolume } from "@/lib/service-volume-verification";
import { ensureJobVolumeReferenceSchema } from "@/lib/job-volume-reference.server";
import {
  ensureJobFiltersSchema,
  serializeJobFilters,
  type FilterCategory,
  type JobFilterNotes,
  type JobServiceFilters,
} from "@/lib/job-filters.server";
import { orderFilters } from "@/lib/filter-order";
import { ARCHIVE_PHONE, ensureVehicleReleaseSchema } from "@/lib/vehicle-release.server";
import { ensureWarrantyJobSchema } from "@/lib/warranty-job.server";
import { ensureJobWithoutMechanicSchema } from "@/lib/job-without-mechanic.server";
import { BREAK_IN_SERVICE_INTERVAL } from "@/lib/mileage-reminders";
import { assertNotWorkshopPhone, describeVehicleOwner, loadActiveWorkshop, setDocumentStatus, VehicleOwnedElsewhereError, workshopClientsSchemaReady, workshopPricingFor } from "@/lib/workshop-clients.server";
import { findLiveCustomerByPhone } from "@/lib/customer-lookup.server";
import { containerSalePrice } from "@/lib/oil-pricing";
import { storageMarkups } from "@/lib/storage.server";
import { ensureExtraServicesSchema } from "@/lib/extra-services.server";
import { FLUID_VOLUME_HINT, FLUID_VOLUME_MAX_ML, FLUID_VOLUME_MIN_ML } from "@/lib/extra-services";
import { DEFAULT_DAILY_KM } from "@/lib/intake-readiness";
import { assignJobServices } from "@/lib/job-services.server";
import { loadExtraServicePrices } from "@/lib/extra-service-prices.server";
import { ensureBookingsSchema, findActiveBooking, updateBookingStatus } from "@/lib/bookings.server";
import type { lookupVehicle } from "@/lib/vehicle-lookup";
import { lookupVehicleCached } from "@/lib/vehicle-lookup-cache.server";
import { normalizeVehicleIdentifier } from "@/lib/vehicle-identifier";
import { latinizeDoubles, latinizePlate } from "@/lib/plate";
import { findVinNeighbours, isoVinChecksumValid, looksLikeIsoVin } from "@/lib/vin-similarity";
import { randomBytes, randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { z } from "zod";

import { dispatchClientWhatsapp, type ClientWhatsappOutcome } from "@/lib/whatsapp-outbox.server";
import { buildIntakeMessage } from "@/lib/whatsapp-messages";
import { notifyCustomer } from "@/lib/client-notifications.server";
import { ensureCustomerMergeSchema } from "@/lib/customer-merge.server";
import { recordSystemError, reportRouteError } from "@/lib/error-monitor.server";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

import { issueFirstInvite } from "@/lib/client-invites.server";
import { clientInvitePath } from "@/lib/client-routes";
// QR механика живёт двое суток: заказ, принятый вечером, спокойно
// открывается утром следующей смены.
const MECHANIC_TOKEN_TTL_MS = 48 * 60 * 60_000;
/** Этой строкой стойка шлёт пустое поле цвета (colorForServer) и её же пишет новой машине. */
const COLOR_NOT_STATED = "не указан";

import { canisterPacksByProduct, canisterPriceByProduct, loadPricedOilCatalog } from "@/lib/oil-catalog-pricing.server";
import { drawPickedCanisters, pickCanisters, pickedVolumeMl, type CanisterPick } from "@/lib/canister-picks.server";

export const runtime = "nodejs";
/**
 * Приёмка ждёт серверную перепроверку автомобиля по внешним источникам —
 * на неё внутри отведено 24 секунды. Без явного лимита платформа обрывала бы
 * запрос раньше этого срока, и менеджер получал бы ошибку на ровном месте.
 *
 * Сорок пять секунд, а не шестьдесят: столько же держит браузерный страж, и
 * при совпадении обе стороны обрывались одновременно. Менеджер читал «действие
 * не выполнено» в момент, когда транзакция как раз закоммитилась, и оформлял
 * приёмку второй раз. Теперь сервер успевает ответить словами первым.
 */
// Запас на случай, когда база отвечает медленно: сама приёмка укладывается в
// секунды, потому что сверка по каталогам ограничена своим бюджетом.
export const maxDuration = 90;
/**
 * Сколько ждём перепроверку машины по внешним каталогам. Не успела — заказ
 * оформляется по выбору менеджера, а в предупреждениях остаётся след.
 */
const VERIFICATION_BUDGET_MS = 15_000;

/**
 * Служебный текст из декодера VIN или каталога — подпись источника, серия,
 * комплектация. Менеджер его не набирает и поправить не может: у Kia декодер
 * отдаёт в «серии» все комплектации разом, и на 121-м символе приёмка
 * отказывала «Too big» — клиента было не завести. Такое обрезаем, не отказываем.
 */
const evidenceText = (max: number) => z.string().trim().default("").transform((value) => value.slice(0, max));

const itemSchema = z.object({
  system: z.enum(["engine", "transmission"]),
  productId: z.number().int().positive(),
  /**
   * Литраж выбирает сервис: долив в сотню миллилитров, мотор грузовика на
   * 30 л. Раньше граница была 0,1–20 л, и живые машины на стойку не
   * заводились. Теперь отсекается только мусор — см. FLUID_VOLUME_*.
   */
  expectedVolumeMl: z.number().int(FLUID_VOLUME_HINT).min(FLUID_VOLUME_MIN_ML, FLUID_VOLUME_HINT).max(FLUID_VOLUME_MAX_ML, FLUID_VOLUME_HINT),
  variantCode: evidenceText(80),
  selectionSource: evidenceText(120),
  /** Не адрес — не причина отказать в заказе: перед записью остаётся только http(s), иначе пусто. */
  selectionSourceUrl: z.string().trim().max(2000).optional().default(""),
  selectionConfidence: z.enum(["confirmed", "manual"]).default("manual"),
  manualVolumeOverride: z.boolean().default(false),
  /** Из бочки на посту или из канистры: у канистры своя закупка и своя цена. */
  containerKind: z.enum(["drum", "canister"]).optional(),
  /**
   * Канистры штуками (11.10.2026): «4 л × 1 + 1 л × 1». Клиент платит цену
   * канистр целиком и забирает остаток; канистры списываются при оплате.
   * Только вместе с containerKind «canister».
   */
  canisterPicks: z.array(z.object({
    nominalMl: z.number().int().min(100).max(30_000),
    count: z.number().int().min(1).max(20),
  })).max(8).optional(),
  /**
   * Причина, по которой менеджер сознательно отступает от сверенной по
   * справочнику ёмкости. Необязательна: расхождение со справочником — только
   * предупреждение, а причина, если её написали, едет с ним в журнал.
   */
  volumeOverrideReason: z.string().trim().max(300).default(""),
  selectionEvidence: z.record(z.string(), z.unknown()).default({}),
});
/** Подписи полей приёмки для сообщений об ошибке — менеджер должен понять, что править. */
const INTAKE_FIELD_LABELS: Record<string, string> = {
  name: "Имя клиента", phone: "Телефон", vin: "VIN / номер кузова", plate: "Госномер", make: "Марка", model: "Модель",
  year: "Год выпуска", color: "Цвет", initialMileageKm: "Пробег", estimatedDailyKm: "Пробег в день", amountKzt: "Сумма",
  paymentMethod: "Способ оплаты", paymentReference: "Номер/примечание к оплате", warrantyForJobCode: "Код исходной работы",
  priceOverrideReason: "Причина скидки", items: "Позиции масла", extraServices: "Услуги", extraParts: "Детали под услуги",
  extraFluids: "Жидкость под услугу", extraServicePrices: "Цены работ", serviceScope: "Вид работ", engineDisplacementCc: "Объём двигателя",
  enginePowerKw: "Мощность", documentSha256: "Техпаспорт",
};

/**
 * Ошибка разбора запроса — по-русски и с именем поля. Zod пишет «Too big:
 * expected string to have <=120 characters», и менеджер у стойки не понимает,
 * какое из тридцати полей править. Свои сообщения (границы литров, госномер)
 * приходят уже готовыми — их отдаём как есть.
 */
function describeIntakeIssue(issue: { code: string; path: PropertyKey[]; message: string; maximum?: unknown; minimum?: unknown; origin?: string } | undefined): string {
  if (!issue) return "Проверьте данные приёма";
  const key = String(issue.path[0] ?? "");
  const label = INTAKE_FIELD_LABELS[key] ?? (key ? `Поле «${key}»` : "Данные приёма");
  const isText = issue.origin === "string";
  // Своё сообщение (не стандартное английское zod) — уже по-русски: границы литров, госномер.
  if (issue.code === "custom" || !/^(Too |Invalid |Expected |Unrecognized |Input )/.test(issue.message)) {
    return issue.message.startsWith(label) || key === "plate" ? issue.message : `${label}: ${issue.message}`;
  }
  if (issue.code === "too_big") {
    return isText
      ? `${label}: слишком длинно — не больше ${String(issue.maximum)} символов`
      : `${label}: не больше ${String(issue.maximum)}`;
  }
  if (issue.code === "too_small") {
    return isText
      ? `${label}: слишком коротко — не меньше ${String(issue.minimum)} символов`
      : `${label}: не меньше ${String(issue.minimum)}`;
  }
  if (issue.code === "invalid_type") return `${label}: заполните поле`;
  if (issue.code === "invalid_format") return `${label}: неверный формат`;
  if (issue.code === "invalid_value" || issue.code === "invalid_enum_value") return `${label}: недопустимое значение`;
  return `${label}: ${issue.message}`;
}

const schema = z.object({
  customerId: z.number().int().positive().nullable().optional(),
  vehicleId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(10).max(24),
  // Ключом машины без техпаспорта служит госномер — с пробелами («777 ABC 02»); identifier_key их снимает.
  // Госномер набирают и кириллицей («777 АВС 02»): двойники приводятся к
  // латинице до проверки, иначе клиент без техпаспорта получал «неверный формат VIN».
  vin: z.string().trim().max(24).transform((value) => latinizeDoubles(value)).pipe(z.string().min(6).max(20).regex(/^[A-Z0-9 -]+$/)),
  /**
   * Госномер. Пусто — машина без номера (транзит, новая из салона): раньше
   * поле было обязательным, менеджер писал «БЕЗ НОМЕРА», и вторая такая
   * машина упиралась в дубль. Кириллические двойники букв уходят в латиницу.
   */
  plate: z.string().trim().max(16).transform((value) => latinizePlate(value)).refine((value) => value.length === 0 || value.length >= 4, "Госномер — не короче 4 знаков, либо пусто"),
  make: z.string().trim().min(2).max(60),
  model: z.string().trim().min(1).max(80),
  year: z.number().int().min(1950).max(new Date().getFullYear() + 1).nullable(),
  /**
   * Пусто или «не указан» — цвет не назвали. Новой машине пишется «не указан»,
   * у известной остаётся сохранённый: стойка шлёт пустое поле этой строкой, и
   * раньше она затирала настоящий цвет из карточки.
   */
  color: z.string().trim().max(60).default(""),
  engineDisplacementCc: z.string().trim().regex(/^\d*$/).max(5).default(""),
  enginePowerKw: z.string().trim().regex(/^\d*(?:\.\d+)?$/).max(8).default(""),
  engineCode: evidenceText(60),
  bodyCode: evidenceText(60),
  trim: evidenceText(120),
  series: evidenceText(120),
  driveType: evidenceText(80),
  fuelType: z.enum(["gasoline", "diesel"]).or(z.literal("")).default(""),
  /**
   * 0 или нет поля — пробег не назвали (стойка шлёт пустое поле нулём). У
   * новой машины так и пишется 0; у известной остаётся последний сохранённый
   * — без отказа «пробег ниже последнего»: одометр никто не скручивал, его
   * просто не спросили.
   */
  initialMileageKm: z.number().int().min(0).max(5_000_000).nullish().transform((value) => value ?? 0),
  /** Нет поля или 40 (так стойка шлёт пустое) — у известной машины остаётся сохранённое. */
  estimatedDailyKm: z.number().int().min(1).max(2000).nullish().transform((value) => value ?? null),
  documentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().or(z.literal("")),
  /**
   * Клиент приехал без техпаспорта, машину собрали автоподбором и со слов.
   * Так бывает каждый день — документ дома, в другой машине, потерян при
   * переоформлении. Раньше такой визит было нечем оформить: приёмка требовала
   * скан и отказывала наглухо, то есть сервис терял живого клиента ради
   * бумажки. Теперь отказ снимается осознанной отметкой менеджера, а сам факт
   * уходит в журнал: по нему видно, у каких машин данные не подтверждены
   * документом.
   */
  withoutDocument: z.boolean().default(false),
  /**
   * Техпаспорт на руках, но не сканом: поля переписаны с бумажного вручную.
   * Данные считаются подтверждёнными документом, файла при этом нет.
   */
  manualDocument: z.boolean().default(false),
  /**
   * Клиент пришёл через СТО-партнёра (контрактный мотор с нашим обкаточным
   * маслом). Отметка ставится только новой карточке — «наш» клиент, который
   * съездил на СТО за мотором, нашим и остаётся.
   */
  workshopId: z.number().int().positive().nullable().optional(),
  /** Заливаем обкаточное масло после замены мотора: первая замена через 1 000 км / месяц. */
  breakIn: z.boolean().default(false),
  /**
   * Масло за счёт СТО-партнёра: в сумму клиента оно не входит, а после
   * заливки ложится в долг этого СТО (вкладка «Опт» на складе). Так работает
   * обкаточное масло и всё, что СТО берёт у нас под запись.
   */
  oilOnWorkshopAccount: z.boolean().default(false),
  /**
   * Масло для СТО «без цены»: обкаточное и прочее масло СТО-партнёров менеджер
   * выбивает мимо CRM. В сумму заказа масло не входит, долг не пишется — CRM
   * только списывает его со склада и помечает позицию этим СТО (отчёт
   * «СТО» на складе: сколько и какого масла ушло каждому СТО).
   */
  stoNoCharge: z.object({ workshopId: z.number().int().positive() }).nullable().optional(),
  originalName: evidenceText(180),
  parseConfidence: z.number().min(0).max(100).default(0),
  /**
   * Кто делает машину. С 08.10.2026 механика выбирает менеджер на приёмке
   * (блок «Кто делает»), QR задания ему не показывают. Поле необязательное:
   * без него заказ оформляется без механика, и назначают его уже в очереди.
   */
  mechanicId: z.number().int().positive().optional(),
  // «filters» — только фильтры без масла (электромобиль, клиент с своим маслом).
  serviceScope: z.enum(["engine", "transmission", "both", "filters"]),
  /**
   * Переделка по гарантии: код работы, которую переделываем. Деньги с клиента
   * при этом обычно не берут, а расход масла ложится на сервис.
   */
  warrantyForJobCode: z.string().trim().max(40).default(""),
  /**
   * Причина, по которой заказ принят дешевле прайса на масло: акция,
   * корпоративный тариф, договорённость с постоянным клиентом. Ниже закупки
   * не пропустит и она.
   */
  priceOverrideReason: z.string().trim().max(300).default(""),
  /** Фильтры и работы сверх замены масла, которые клиент оплатил у стойки. */
  extraServices: z.array(z.string().trim().max(40)).max(12).default([]),
  /** Фильтр со склада под услугу: код услуги → позиция склада запчастей. */
  extraParts: z.record(z.string().trim().max(40), z.number().int().positive()).default({}),
  /**
   * Цена работы для этого заказа, тенге: прайс владельца или поправленная
   * менеджером. Пишется в строку услуги вместе с прайсом на этот момент —
   * иначе владелец не видит, продавали ли работу ниже прайса.
   */
  extraServicePrices: z.record(z.string().trim().max(40), z.number().int().min(0).max(100_000_000)).default({}),
  /** Жидкость со склада под услугу («замена антифриза»): код услуги → товар и объём в мл. */
  extraFluids: z.record(z.string().trim().max(40), z.object({
    productId: z.number().int().positive(),
    volumeMl: z.number().int(FLUID_VOLUME_HINT).min(FLUID_VOLUME_MIN_ML, FLUID_VOLUME_HINT).max(FLUID_VOLUME_MAX_ML, FLUID_VOLUME_HINT),
  })).default({}),
  /**
   * Менеджер посмотрел на похожие машины и подтвердил, что это всё-таки новая.
   * Без подтверждения приёмка не заводит вторую карточку той же машины.
   */
  confirmNewVehicle: z.boolean().default(false),
  amountKzt: z.number().int().min(0).max(100_000_000),
  paymentMethod: z.enum(["kaspi", "transfer", "cash", "card", "other"]),
  paymentReference: z.string().trim().max(100).default(""),
  items: z.array(itemSchema).min(0).max(2),
  /**
   * Артикулы фильтров, которые менеджер видел на экране, — тем же видом, что
   * serviceFilters в доказательстве позиции масла. Нужны заказу «только
   * фильтры»: позиций масла у него нет, и показанное клиенту раньше терялось
   * по дороге к механику. Форма — справочная, поэтому разбирается вручную и
   * мягко (readShownFilters): кривой список не причина отказать в заказе.
   */
  shownFilters: z.unknown().optional(),
});

/**
 * Боевой Postgres создан миграцией без 'filters' в CHECK service_scope; пока
 * `supabase db push` не выполнен, constraint обновляется здесь идемпотентно.
 */
/** Похожая машина уже заведена: менеджер должен сверить VIN, прежде чем плодить вторую карточку. */
type VehicleNeighbour = { id: number; vin: string; plate: string; distance: number; reason: string };

class DuplicateVehicleError extends Error {
  // Поле объявлено отдельно, а не параметром конструктора: сокращённая запись
  // не переживает запуск тестов напрямую через Node, и приёмка — главный
  // маршрут сервиса — оставалась непроверяемой.
  readonly neighbours: VehicleNeighbour[];

  constructor(message: string, neighbours: VehicleNeighbour[]) {
    super(message);
    this.neighbours = neighbours;
    this.name = "DuplicateVehicleError";
  }
}

const globalForScope = globalThis as unknown as { filtersScopeReady?: Promise<void> };
async function ensureFiltersScope(db: ReturnType<typeof getDb>) {
  if (db.dialect !== "postgres") return;
  if (globalForScope.filtersScopeReady) return globalForScope.filtersScopeReady;
  globalForScope.filtersScopeReady = (async () => {
    const constraint = await db.prepare("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'service_jobs_service_scope_check'").get<{ definition: string }>();
    if (constraint?.definition?.includes("filters")) return;
    await db.prepare("ALTER TABLE service_jobs DROP CONSTRAINT IF EXISTS service_jobs_service_scope_check").run();
    await db.prepare("ALTER TABLE service_jobs ADD CONSTRAINT service_jobs_service_scope_check CHECK (service_scope IN ('engine','transmission','both','filters'))").run();
  })().catch((error) => {
    globalForScope.filtersScopeReady = undefined;
    throw error;
  });
  return globalForScope.filtersScopeReady;
}

const FILTER_CATEGORIES: FilterCategory[] = ["oil", "air", "fuel", "cabin", "transmission"];

/**
 * Артикулы, которые менеджер видел на экране, — из доказательства выбора.
 *
 * Браузер присылает их вместе с позицией масла или отдельным полем
 * shownFilters (заказ «только фильтры» — позиций нет), и слепо верить им
 * нельзя: маршрут приёмки затем и перепроверяет машину собственным подбором.
 * Но и выбрасывать не годится — читаем строго по форме и берём только то, что
 * похоже на артикул.
 *
 * Источники читаются по порядку, первый встреченный артикул остаётся, повтор
 * отбрасывается: стойка может прислать одни и те же фильтры и в позиции, и
 * отдельным полем, а механику нужен один список, а не два одинаковых.
 */
const SHOWN_FILTERS_PER_CATEGORY = 30;

function readShownFilters(sources: unknown[]): JobServiceFilters {
  const shown: JobServiceFilters = {};
  const seen = new Map<FilterCategory, Set<string>>();
  for (const raw of sources) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    for (const category of FILTER_CATEGORIES) {
      const list = (raw as Record<string, unknown>)[category];
      if (!Array.isArray(list)) continue;
      const known = seen.get(category) ?? new Set<string>();
      seen.set(category, known);
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const partNumber = String(record.partNumber ?? "").trim().slice(0, 40);
        // «OC 90», «OC-90» и «oc90» — один артикул в разной записи.
        const key = partNumber.toUpperCase().replace(/[^0-9A-ZА-ЯЁ]/g, "");
        if (key.length < 2 || known.has(key)) continue;
        // Мусорный список не раздувает задание: столько аналогов механик не читает.
        if ((shown[category]?.length ?? 0) >= SHOWN_FILTERS_PER_CATEGORY) break;
        known.add(key);
        shown[category] = [...(shown[category] ?? []), {
          partNumber,
          // Ссылка уходит механику кнопкой — только http(s), иначе пусто.
          url: httpUrlOrEmpty(record.url),
          source: typeof record.source === "string" ? record.source.slice(0, 120) : "",
          confidence: record.confidence === "exact" ? "exact" : "catalog",
        }];
      }
    }
  }
  return shown;
}

/** Серверный подбор главнее; показанное добирает категории, по которым он промолчал. */
function mergeShownFilters(verified: JobServiceFilters | undefined, shown: JobServiceFilters): JobServiceFilters {
  const merged: JobServiceFilters = {};
  for (const category of FILTER_CATEGORIES) {
    const fromServer = verified?.[category] ?? [];
    merged[category] = orderFilters(fromServer.length ? fromServer : shown[category] ?? []);
  }
  return merged;
}

/** Отметить категории, где артикул пришёл с экрана и сервером не подтверждён. */
function filterNotesWithSource(notes: JobFilterNotes | undefined, shownOnly: FilterCategory[]): JobFilterNotes {
  if (!shownOnly.length) return notes ?? {};
  const result: JobFilterNotes = { ...(notes ?? {}) };
  for (const category of shownOnly) {
    result[category] = [
      ...(result[category] ?? []),
      "Артикул показан на приёмке, повторная проверка по VIN его не подтвердила — сверьте перед установкой.",
    ];
  }
  return result;
}

/**
 * Отказ приёмки — не сбой сервера, но менеджеру от этого не легче: заказ не
 * создаётся, а почему — видно только ему на экране. Пишем причину в «Ошибки
 * системы», чтобы владелец и разработчик видели, на чём стойка встала, и
 * чинили по факту, а не по пересказу. Персональные данные сюда не попадают:
 * только текст отказа и цифры.
 */
async function denyIntake(request: Request, body: Record<string, unknown>, status: number): Promise<Response> {
  await recordSystemError({
    scope: "manager/intake.rejected",
    message: String(body.error ?? "отказ приёмки").slice(0, 400),
    path: "/api/manager/intake",
    method: "POST",
    details: { status, needsConfirmation: body.needsConfirmation ?? null, volumeConflicts: body.volumeConflicts ?? null },
  }).catch(() => undefined);
  return Response.json(body, { status });
}

export async function POST(request: Request) {
  // Всё тело обработчика — под защитой. Раньше подготовка заказа (разбор входа,
  // чтение каталога, доведение схемы) шла до основного try, и отказ базы уходил
  // наружу необработанным: платформа отвечала пустым 500, менеджер читал
  // «Не удалось создать работу» без единого слова о причине, а в журнале
  // владельца не оставалось ничего. Теперь причина доезжает и до экрана, и до
  // журнала.
  try {
    return await handleIntake(request);
  } catch (error) {
    return managerRouteFailure("manager/intake", request, error, "Не удалось создать заказ");
  }
}

async function handleIntake(request: Request): Promise<Response> {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  // Битое тело — это «проверьте данные», а не авария сервера: без .catch
  // разбор бросал исключение и приёмка отвечала 500.
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return denyIntake(request, { error: describeIntakeIssue(parsed.error.issues[0]) }, 400);
  const input = parsed.data;
  // Что менеджер действительно назвал. Пустые поля стойка шлёт значениями по
  // умолчанию (пробег 0, цвет «не указан», км в день — null): новой машине они и
  // запишутся, а у известной затёрли бы настоящие цифры из карточки — поэтому
  // для неё такие значения считаются «не указано».
  const statedMileageKm = input.initialMileageKm > 0 ? input.initialMileageKm : null;
  const statedColor = input.color && input.color.toLowerCase() !== COLOR_NOT_STATED ? input.color : "";
  // «Км в день» стойка шлёт null, когда поле пустое, поэтому названные 40 —
  // это 40, а не «не указано»: иначе клиенту с 60 в карточке их не записать.
  const statedDailyKm = input.estimatedDailyKm;
  const identifierKey = normalizeVehicleIdentifier(input.vin);
  if (identifierKey.length < 6) {
    return denyIntake(request, { error: "VIN/FRAME должен содержать минимум 6 букв или цифр" }, 400);
  }
  const normalizedPhone = normalizePhone(input.phone);
  if (!normalizedPhone) return denyIntake(request, { error: "Введите полный номер телефона" }, 400);
  // На этом номере живёт служебная карточка «Бывшие владельцы»: заказ на неё
  // означал бы подтверждение в никуда и историю чужих машин в одной куче.
  if (normalizedPhone === ARCHIVE_PHONE) {
    return denyIntake(request, { error: "Это служебный номер сервиса — укажите телефон клиента, который приехал" }, 400);
  }
  const phoneSuffix = phoneSearchSuffix(normalizedPhone);
  // Семнадцатизначный VIN проверяется контрольным разрядом: он не пропускает
  // большинство опечаток. Для японских и корейских номеров кузова разряд не
  // считается, поэтому несовпадение — повод переспросить, а не отказать.
  const vinChecksumWarning = looksLikeIsoVin(identifierKey) && !isoVinChecksumValid(identifierKey)
    ? "VIN не сходится по контрольному разряду — сверьте с техпаспортом, обычно это опечатка"
    : "";
  const requiredSystems = input.serviceScope === "both" ? ["engine", "transmission"] : input.serviceScope === "filters" ? [] : [input.serviceScope];
  if (requiredSystems.some((system) => !input.items.some((item) => item.system === system))) {
    return denyIntake(request, { error: "Для выбранной услуги не заполнено масло или объём" }, 400);
  }
  if (input.serviceScope === "filters" && input.items.length) {
    return denyIntake(request, { error: "Услуга «только фильтры» оформляется без позиций масла" }, 400);
  }
  const db = getDb();
  if (input.serviceScope === "filters") await ensureFiltersScope(db);
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + MECHANIC_TOKEN_TTL_MS).toISOString();
  const savedVehicle = await db.prepare(`SELECT engine_displacement_cc AS engineDisplacementCc, engine_power_kw AS enginePowerKw,
      engine_code AS engineCode, body_code AS bodyCode, trim, series, drive_type AS driveType, fuel_type AS fuelType
    FROM vehicles WHERE identifier_key=?`).get(identifierKey) as {
      engineDisplacementCc: number | null;
      enginePowerKw: number | null;
      engineCode: string | null;
      bodyCode: string | null;
      trim: string | null;
      series: string | null;
      driveType: string | null;
      fuelType: "gasoline" | "diesel" | null;
    } | undefined;
  const verifiedSignals = {
    engineDisplacementCc: input.engineDisplacementCc || String(savedVehicle?.engineDisplacementCc ?? ""),
    enginePowerKw: input.enginePowerKw || String(savedVehicle?.enginePowerKw ?? ""),
    engineCode: input.engineCode || savedVehicle?.engineCode || "",
    bodyCode: input.bodyCode || savedVehicle?.bodyCode || "",
    trim: input.trim || savedVehicle?.trim || "",
    series: input.series || savedVehicle?.series || "",
    driveType: input.driveType || savedVehicle?.driveType || "",
    fuelType: input.fuelType || savedVehicle?.fuelType || undefined,
  };
  // Каталог приезжает с ценой сервиса: закупка плюс наценка владельца. По ней
  // же считается стоимость залитого масла ниже — иначе подсказка у менеджера и
  // проверка на сервере разошлись бы в цифрах.
  const products = await loadPricedOilCatalog(db).catch(async (error: unknown) => {
    // Наценка — удобство, а не условие приёмки. Если ценовой слой не отвечает
    // (не доехала миграция, подвисла настройка), заказ всё равно оформляется:
    // каталог читается по прайсу, а владелец видит запись в журнале.
    console.error("[manager/intake] цены каталога недоступны, работаем по прайсу", error);
    void reportRouteError("manager/intake:pricing", request, error);
    const rows = await db.prepare(`SELECT id, name, viscosity, approvals,
      price_per_liter_tiyn AS pricePerLiterTiyn FROM products ORDER BY name`).all<{
        id: number; name: string; viscosity: string; approvals: string; pricePerLiterTiyn: number;
      }>();
    return rows.map((row) => ({ ...row, salePricePerLiterTiyn: Number(row.pricePerLiterTiyn ?? 0) }));
  });
  let verificationTimer: ReturnType<typeof setTimeout> | null = null;
  let verifiedLookup: Awaited<ReturnType<typeof lookupVehicle>> | null = null;
  let verificationTimedOut = false;
  try {
    // Перепроверка машины по внешним каталогам — сверка, а не условие приёмки:
    // менеджер уже видел подбор на экране и выбрал масло руками. Ждать её без
    // ограничения нельзя — при холодном кэше обход каталогов занимает дольше,
    // чем платформа держит функцию, и тогда обрывалась вся приёмка: клиент у
    // стойки, деньги не приняты, а на экране «Не удалось создать работу» без
    // единого слова о причине.
    const budget = new Promise<null>((resolve) => {
      verificationTimer = setTimeout(() => { verificationTimedOut = true; resolve(null); }, VERIFICATION_BUDGET_MS);
    });
    verifiedLookup = await Promise.race([
      lookupVehicleCached(input.vin, {
        make: input.make,
        model: input.model,
        year: input.year ? String(input.year) : undefined,
        ...verifiedSignals,
      }),
      budget,
    ]);
  } catch {
    // A manager may still make an explicit manual selection while a public source is down.
  } finally {
    if (verificationTimer) clearTimeout(verificationTimer);
  }
  // Электромобилю моторного масла и фильтров двигателя не бывает. Маршрут
  // подбора это учитывает и убирает их из ответа, а приёмка звала подбор сама и
  // сохраняла всё как есть: в задание механику и в карточку клиента уезжали
  // масляный и воздушный фильтр машины, у которой нет двигателя.
  if (verifiedLookup) {
    const powertrain = detectPowertrain({
      make: verifiedLookup.vehicle?.make || input.make,
      model: verifiedLookup.vehicle?.model || input.model,
      trim: verifiedLookup.vehicle?.trim,
      fuelType: verifiedLookup.vehicle?.fuelType,
      engineDisplacementCc: verifiedLookup.vehicle?.engineDisplacementCc,
    });
    if (powertrain.powertrain === "electric") {
      verifiedLookup = {
        ...verifiedLookup,
        oilSpecifications: [],
        oilFilters: [],
        serviceFilters: { oil: [], air: [], fuel: [], cabin: verifiedLookup.serviceFilters.cabin, transmission: [] },
        serviceFilterNotes: {
          ...verifiedLookup.serviceFilterNotes,
          oil: ["Электромобиль: моторного масла и масляного фильтра нет по конструкции"],
          air: ["Электромобиль: воздушного фильтра двигателя нет по конструкции"],
          transmission: ["Электромобиль: фильтра АКПП нет по конструкции; масло редуктора — по регламенту дилера"],
        },
      };
    }
  }
  // Что менеджер показал клиенту на экране. Приёмка перепроверяет машину
  // собственным подбором — это защита, и отменять её нельзя: иначе в задание
  // уедет всё, что прислал браузер. Но когда сервер по категории промолчал, а
  // на экране артикул был, клиент уже услышал номер, и терять его нельзя:
  // такое бывает после подбора по марке и модели или после выбора модификации
  // в справочнике — путей, которых перепроверка по VIN не повторяет.
  // Сначала — из позиций масла (как было), потом — отдельное поле: у заказа
  // «только фильтры» позиций нет, и без него показанное терялось.
  const shownFilters = readShownFilters([
    ...input.items.map((item) => item.selectionEvidence?.serviceFilters),
    input.shownFilters,
  ]);
  const mergedFilters = mergeShownFilters(verifiedLookup?.serviceFilters, shownFilters);
  const shownOnly = (Object.keys(mergedFilters) as FilterCategory[])
    .filter((category) => (mergedFilters[category]?.length ?? 0) > 0
      && (verifiedLookup?.serviceFilters?.[category]?.length ?? 0) === 0);

  const serverMatches = matchCatalogOils(verifiedLookup?.oilSpecifications ?? [], products);
  const verificationWarnings: string[] = [];
  // Замечание по самому файлу документа: заполняется внутри транзакции, а
  // читается после неё — вместе с остальными предупреждениями приёмки.
  let documentWarning = "";
  if (vinChecksumWarning) verificationWarnings.push(vinChecksumWarning);
  const volumeConflicts: string[] = [];
  const volumeConflictDetails: Array<{ system: "engine" | "transmission"; expectedVolumeMl: number; referenceVolumeMl: number | null; referenceRangeMl: [number, number] | null }> = [];
  if (!verifiedLookup) {
    verificationWarnings.push(verificationTimedOut
      ? "Перепроверка по каталогам не уложилась в отведённое время; масла и объёмы сохранены как ручной выбор"
      : "Серверная перепроверка автомобиля недоступна; масла и объёмы сохранены как ручной выбор");
  }
  // Варианты коробки по справочнику (U760E, U660E, МКПП…). Какой обслуживаем,
  // выбирает менеджер; не выбрал — это больше не отказ.
  const transmissionVariants = verifiedLookup?.oilSpecifications.filter((candidate) => candidate.system === "transmission") ?? [];
  const verifiedItems = input.items.map((item) => {
    const systemLabel = item.system === "engine" ? "Двигатель" : "Коробка";
    const itemWarnings: string[] = [];
    // Коробка: берём вариант, выбранный менеджером. Не выбран, а вариант в
    // справочнике один — он и есть. Не выбран при нескольких — сверять не с
    // чем: масло и объём записываются как ручной выбор менеджера. Раньше
    // здесь был отказ «выберите вариант коробки», и машина не заводилась на
    // стойку, хотя менеджер уже видел коробку своими глазами.
    const specification = item.system === "engine"
      ? verifiedLookup?.oilSpecifications.find((candidate) => candidate.system === "engine")
      : item.variantCode
        ? transmissionVariants.find((candidate) => candidate.variantCode === item.variantCode)
        : transmissionVariants.length === 1 ? transmissionVariants[0] : undefined;
    if (item.system === "transmission" && !item.variantCode && transmissionVariants.length > 1) {
      const codes = transmissionVariants.map((candidate) => candidate.variantCode || candidate.component).filter(Boolean).slice(0, 6).join(", ");
      const count = transmissionVariants.length;
      const noun = count % 10 === 1 && count % 100 !== 11 ? "вариант"
        : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 12 || count % 100 > 14) ? "варианта" : "вариантов";
      itemWarnings.push(`в справочнике ${count} ${noun} коробки${codes ? ` (${codes})` : ""}, вариант не выбран — масло и объём записаны как выбор менеджера`);
    }
    const match = serverMatches.find((candidate) => candidate.id === item.productId
      && candidate.component === specification?.component && candidate.variantCode === specification?.variantCode);
    // Строка справочника по сторонним каталогам (4A31 Pajero Junior): сверять
    // с ней можно, а подтверждать ею — нет. Совпадение масла и литража с такой
    // строкой не делает выбор «подтверждённым сервером»: у Toppo BJ Wide тот же
    // источник даёт другой объём, и «подтверждён» означал бы перелив.
    const thirdPartySpecification = specification?.verification === "third_party";
    const confirmed = match?.confidence === "confirmed" && !thirdPartySpecification;
    if (!specification) itemWarnings.push("точная серверная спецификация жидкости не найдена");
    if (thirdPartySpecification) itemWarnings.push("масло и объём по сторонним каталогам — подтвердить по сервисной книжке, литраж по щупу");
    else if (!confirmed) itemWarnings.push(item.selectionConfidence === "confirmed"
      ? "заявленное подтверждение масла не прошло серверную перепроверку"
      : "совместимость выбранного масла не подтверждена сервером");
    // Масло выбирает сервис: чужая вязкость или допуск — не отказ, а строка
    // в предупреждениях и в доказательстве выбора, чтобы через месяц было
    // видно, что залили не по справочнику сознательно.
    const chosenProduct = products.find((candidate) => candidate.id === item.productId);
    const viscosityKey = (value: string | undefined) => String(value ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
    const requiredViscosity = viscosityKey(specification?.viscosity);
    const chosenViscosity = viscosityKey(chosenProduct?.viscosity);
    const viscosityDiffers = Boolean(requiredViscosity && chosenViscosity && !requiredViscosity.includes(chosenViscosity));
    if (viscosityDiffers) {
      itemWarnings.push(`вязкость выбранного масла ${chosenProduct?.viscosity} не совпадает с рекомендованной ${specification?.viscosity} — залито по решению сервиса`);
    }
    const serverVolumeCheck = verifyServiceVolume(item.expectedVolumeMl, specification?.capacity);
    // Объём из сторонних каталогов сервер не подтверждает: механик увидит
    // «Объём требует ручной сверки», а не «подтверждён сервером».
    const volumeCheck = thirdPartySpecification ? { ...serverVolumeCheck, volumeVerified: false } : serverVolumeCheck;
    const differsFromServerCapacity = volumeCheck.serverCapacityMl !== null && item.expectedVolumeMl !== volumeCheck.serverCapacityMl;
    const manualVolumeOverride = item.manualVolumeOverride || differsFromServerCapacity || !volumeCheck.volumeVerified;
    if (volumeCheck.warning) itemWarnings.push(volumeCheck.warning);
    else if (item.manualVolumeOverride) itemWarnings.push("объём помечен менеджером как ручная корректировка");
    const volumeOverrideReason = item.volumeOverrideReason.trim();
    // Объём решает сервис: менеджер видит мотор, а справочник — усреднённый.
    // Раньше промах в три раза и больше («похоже на опечатку в разряде») был
    // отказом 409, пока менеджер не напишет причину, — а грузовик на 30 л
    // или долив в полтора литра выглядели для справочника именно так, и
    // стойка вставала. Теперь любое расхождение — предупреждение: заказ
    // создаётся, цифры едут в ответ (стойка может предложить справочный объём
    // одной кнопкой) и в доказательство выбора, откуда их видно владельцу.
    const reference = volumeCheck.serverCapacityMl
      ?? (volumeCheck.serverCapacityRangeMl ? Math.round((volumeCheck.serverCapacityRangeMl[0] + volumeCheck.serverCapacityRangeMl[1]) / 2) : null);
    const wildlyOff = reference !== null
      && (item.expectedVolumeMl >= reference * 3 || item.expectedVolumeMl * 3 <= reference);
    if (volumeCheck.capacityConflict) {
      const referenceText = volumeCheck.serverCapacityMl !== null
        ? `${(volumeCheck.serverCapacityMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л`
        : `${(Number(volumeCheck.serverCapacityRangeMl?.[0]) / 1000).toLocaleString("ru-KZ")}–${(Number(volumeCheck.serverCapacityRangeMl?.[1]) / 1000).toLocaleString("ru-KZ")} л`;
      itemWarnings.push(`объём ${(item.expectedVolumeMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л введён вручную, справочник указывает ${referenceText}${wildlyOff ? " — расхождение в разы, проверьте, не опечатка ли" : ""}${volumeOverrideReason ? ` — ${volumeOverrideReason}` : ""}`);
      if (wildlyOff) {
        volumeConflicts.push(`${systemLabel}: введено ${item.expectedVolumeMl} мл, справочник указывает ${referenceText}`);
        // Те же цифры отдельными полями: стойке нужно подставить справочный
        // объём одной кнопкой, а не заставлять менеджера набирать его руками.
        volumeConflictDetails.push({
          system: item.system,
          expectedVolumeMl: item.expectedVolumeMl,
          referenceVolumeMl: volumeCheck.serverCapacityMl,
          referenceRangeMl: volumeCheck.serverCapacityRangeMl ?? null,
        });
      }
    }
    verificationWarnings.push(...itemWarnings.map((warning) => `${systemLabel}: ${warning}`));
    const referenceVolumeMl = volumeCheck.capacityConflict || volumeCheck.serverCapacityMl === null
      ? item.expectedVolumeMl
      : volumeCheck.serverCapacityMl;
    return {
      ...item,
      referenceVolumeMl,
      volumeOverrideReason,
      capacityConflict: volumeCheck.capacityConflict,
      // Postgres хранит источник до 240 знаков (CHECK): длинный источник из
      // справочника обрезается, а не валит весь заказ. Источник и ссылка
      // пишутся в заказ навсегда — от имени сервиса: каталог масел подписан
      // «Каталог NNN Service» (по коду provider), ссылок на его сайт нет — ни
      // из подбора, ни присланных браузером из старого черновика.
      selectionSource: (specification?.provider === "ravenol"
        ? CATALOG_SOURCE
        : scrubBrand(String(specification?.source ?? "Ручной выбор менеджера")) || "Ручной выбор менеджера").slice(0, 240),
      selectionSourceUrl: publicSourceUrl(httpUrlOrEmpty(specification?.sourceUrl)) || publicSourceUrl(httpUrlOrEmpty(item.selectionSourceUrl)),
      selectionConfidence: confirmed ? "confirmed" as const : "manual" as const,
      volumeVerified: volumeCheck.volumeVerified,
      manualVolumeOverride,
      verificationWarnings: itemWarnings,
      selectionEvidence: {
        component: specification?.component,
        variantCode: specification?.variantCode,
        viscosity: specification?.viscosity,
        approvals: specification?.approvals,
        capacity: specification?.capacity,
        serviceInterval: specification?.serviceInterval,
        // «third_party» — требование взято из сторонних каталогов, не из руководства.
        ...(thirdPartySpecification ? { specificationVerification: "third_party" as const } : {}),
        matchReason: match?.reason,
        // Требование справочника — информация, а не условие: здесь видно, что
        // залили другое масло сознательно, а не по ошибке подбора.
        productViscosity: chosenProduct?.viscosity,
        viscosityDiffers,
        oilFilters: item.system === "engine" ? verifiedLookup?.oilFilters ?? [] : [],
        serviceFilters: mergedFilters,
        // Пояснения по категориям едут вместе с артикулами: механику важно
        // знать, что фильтр коробки несъёмный, ещё до того, как он снял поддон.
        serviceFilterNotes: filterNotesWithSource(verifiedLookup?.serviceFilterNotes, shownOnly),
        verifiedServerSide: Boolean(verifiedLookup),
        expectedVolumeMl: item.expectedVolumeMl,
        referenceVolumeMl,
        volumeOverrideReason,
        serverCapacityMl: volumeCheck.serverCapacityMl,
        serverCapacityRangeMl: volumeCheck.serverCapacityRangeMl,
        volumeVerified: volumeCheck.volumeVerified,
        manualVolumeOverride,
        verificationWarnings: itemWarnings,
      },
    };
  });

  // Клиент от СТО-партнёра: масло по опту (закупка автобочки, 0 % по умолчанию
  // или договорная наценка СТО) — как для самого СТО. Наш клиент — по цене
  // сервиса. Работы и фильтры — по прайсу в обоих случаях.
  const workshopSchemaForPricing = await workshopClientsSchemaReady(db);
  const knownCustomer = await findLiveCustomerByPhone(db, normalizedPhone).catch(() => null);
  const workshopPricing = await workshopPricingFor(db, { customerId: knownCustomer?.id ?? null, workshopId: input.workshopId ?? null, schemaReady: workshopSchemaForPricing }).catch(() => null);
  // СТО, которому идёт масло «без цены»: только живое СТО-партнёр со склада.
  const stoTarget = input.stoNoCharge?.workshopId
    ? await db.prepare("SELECT id, name FROM wholesale_buyers WHERE id = ? AND COALESCE(active, 1) = 1").get<{ id: number; name: string }>(input.stoNoCharge.workshopId).catch(() => null)
    : null;
  if (input.stoNoCharge?.workshopId && !stoTarget) {
    return denyIntake(request, { error: "Это СТО не найдено или отключено — выберите СТО из списка ещё раз" }, 400);
  }
  const itemProductIdsForPricing = [...new Set(verifiedItems.map((item) => item.productId))];
  const canisterPrices = await canisterPriceByProduct(db, itemProductIdsForPricing, workshopPricing ? "workshop" : "client", workshopPricing?.markupPercent ?? null);
  const wholesaleMarkups = workshopPricing ? await storageMarkups(db).catch(() => ({ drum: 30, canister: 40, wholesale: 0 })) : null;
  // Канистры штуками: клиент платит цену канистр целиком (canister-picks).
  // Клиенту СТО, «без цены» и по гарантии — по-старому, литрами: там масло
  // идёт долгом СТО или не продаётся вовсе, и продавать канистры некому.
  const picksAllowed = !workshopPricing && !stoTarget && !input.warrantyForJobCode;
  const picksOf = (item: { containerKind?: "drum" | "canister"; canisterPicks?: CanisterPick[] }): CanisterPick[] | null => {
    if (!picksAllowed || item.containerKind !== "canister" || !item.canisterPicks?.length) return null;
    const merged = new Map<number, number>();
    for (const pick of item.canisterPicks) merged.set(pick.nominalMl, (merged.get(pick.nominalMl) ?? 0) + pick.count);
    return [...merged].map(([nominalMl, count]) => ({ nominalMl, count })).sort((left, right) => right.nominalMl - left.nominalMl);
  };
  for (const item of verifiedItems) {
    const picks = picksOf(item);
    if (picks && pickedVolumeMl(picks) < item.expectedVolumeMl) {
      const liters = (ml: number) => (ml / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 });
      return denyIntake(request, { error: `${item.system === "engine" ? "Двигатель" : "Коробка"}: канистр отмечено на ${liters(pickedVolumeMl(picks))} л, а лить ${liters(item.expectedVolumeMl)} л — добавьте канистру` }, 400);
    }
  }
  const canisterPacks = verifiedItems.some((item) => picksOf(item)) ? await canisterPacksByProduct(db).catch(() => new Map()) : new Map();
  /** Цена отмеченных канистр — фасовка по цене той, что выдаст склад первой (как в списке на стойке). */
  const picksPriceTiyn = (productId: number, picks: CanisterPick[]) => picks.reduce((total, pick) => {
    const pack = (canisterPacks.get(productId) as Array<{ nominalMl: number; pricePerLiterTiyn: number }> | undefined)?.find((candidate) => candidate.nominalMl === pick.nominalMl);
    const perLiterTiyn = Number(pack?.pricePerLiterTiyn ?? canisterPrices.get(productId) ?? 0);
    return total + pick.count * Math.round(perLiterTiyn * pick.nominalMl / 1000);
  }, 0);
  const drumCostRows = workshopPricing && itemProductIdsForPricing.length
    ? await db.prepare(`SELECT product_id AS productId, MIN(cost_per_liter_tiyn) AS costPerLiterTiyn FROM containers
        WHERE product_id IN (${itemProductIdsForPricing.map(() => "?").join(",")}) AND status IN ('open','sealed') AND COALESCE(kind, 'drum') = 'drum' AND cost_per_liter_tiyn > 0 GROUP BY product_id`)
      .all<{ productId: number; costPerLiterTiyn: number }>(...itemProductIdsForPricing).catch(() => [])
    : [];
  const drumCostByProduct = new Map(drumCostRows.map((row) => [Number(row.productId), Number(row.costPerLiterTiyn)]));
  // Стоимость залитого масла по цене сервиса (или опта для клиента СТО) — ориентир для менеджера, не порог.
  const oilCostTiyn = verifiedItems.reduce((total, item) => {
    const picks = picksOf(item);
    if (picks) return total + picksPriceTiyn(item.productId, picks);
    const product = products.find((candidate) => candidate.id === item.productId);
    const canister = item.containerKind === "canister" ? canisterPrices.get(item.productId) : undefined;
    let pricePerLiterTiyn = Number(canister ?? product?.salePricePerLiterTiyn ?? product?.pricePerLiterTiyn ?? 0);
    if (workshopPricing && wholesaleMarkups && item.containerKind !== "canister") {
      const cost = drumCostByProduct.get(item.productId) ?? 0;
      pricePerLiterTiyn = cost > 0
        ? containerSalePrice({ kind: "drum", costPerLiterTiyn: cost, catalogPricePerLiterTiyn: Number(product?.pricePerLiterTiyn ?? 0), buyer: "workshop", workshopMarkupPercent: workshopPricing.markupPercent, markups: wholesaleMarkups }).pricePerLiterTiyn
        : pricePerLiterTiyn;
    }
    return total + Math.round((item.expectedVolumeMl / 1000) * pricePerLiterTiyn);
  }, 0);
  // Масло за счёт СТО: с клиента его не берём, оно ляжет в долг партнёра при
  // заливке. Без известного СТО флаг ничего не значит — долг писать некому.
  // Масло «без цены» для СТО — не долг: отметки взаимоисключающие, побеждает «без цены».
  const oilOnWorkshopAccount = Boolean(input.oilOnWorkshopAccount && workshopPricing && !stoTarget);
  // Цену масла CRM не считает: ни долгом, ни суммой клиента — проверки цены ниже молчат.
  const oilNotCharged = oilOnWorkshopAccount || Boolean(stoTarget);
  if (stoTarget) {
    verificationWarnings.push(`Масло для СТО «${stoTarget.name}» без цены: цену выбиваете сами, в CRM масло только спишется со склада и попадёт в отчёт «СТО».`);
  }
  if (workshopPricing) {
    verificationWarnings.push(oilOnWorkshopAccount
      ? `Масло за счёт СТО «${workshopPricing.workshopName}»: ${Math.round(oilCostTiyn / 100).toLocaleString("ru-KZ")} ₸ по опту${workshopPricing.markupPercent === null ? "" : ` (наценка ${workshopPricing.markupPercent} %)`} уйдут в долг СТО после заливки — с клиента берём только работы и детали.`
      : `Клиент СТО «${workshopPricing.workshopName}»: масло по опту${workshopPricing.markupPercent === null ? "" : ` (наценка СТО ${workshopPricing.markupPercent} %)`} — ${Math.round(oilCostTiyn / 100).toLocaleString("ru-KZ")} ₸.`);
  }
  // Порогом была та же розничная цена, названная себестоимостью: заказ со
  // скидкой приёмка не принимала вовсе — менеджер либо завышал сумму, либо
  // оформлял фиктивную гарантию, и касса расходилась с реальностью. Ниже
  // закупки продавать по-прежнему нельзя, но сравнивать надо именно с
  // закупкой — она лежит в бочках, а не в прайсе.
  const itemProductIds = [...new Set(verifiedItems.map((item) => item.productId))];
  const costRows = itemProductIds.length
    ? await db.prepare(`SELECT product_id AS productId, MIN(cost_per_liter_tiyn) AS costPerLiterTiyn
        FROM containers WHERE product_id IN (${itemProductIds.map(() => "?").join(",")})
          AND status IN ('open','sealed') AND cost_per_liter_tiyn > 0 GROUP BY product_id`)
        .all<{ productId: number; costPerLiterTiyn: number }>(...itemProductIds)
    : [];
  const costByProduct = new Map(costRows.map((row) => [Number(row.productId), Number(row.costPerLiterTiyn)]));
  const unpricedProducts: string[] = [];
  const oilPurchaseTiyn = verifiedItems.reduce((total, item) => {
    const costPerLiterTiyn = costByProduct.get(item.productId) ?? 0;
    // Закупку заводят не всегда: нулём она не «бесплатная», а неизвестная —
    // молча пропускать такой заказ нельзя, но и блокировать по нулю тоже.
    if (costPerLiterTiyn <= 0) {
      const product = products.find((candidate) => candidate.id === item.productId);
      if (product && !unpricedProducts.includes(product.name)) unpricedProducts.push(product.name);
      return total;
    }
    // Канистры продаются целиком — и закупка за весь их объём.
    const picks = picksOf(item);
    return total + Math.round(((picks ? pickedVolumeMl(picks) : item.expectedVolumeMl) / 1000) * costPerLiterTiyn);
  }, 0);
  // Сравнение в целых тенге: стойка подставляет round(тиыны / 100), и при
  // дробных тиынах (4,3 л × 3 308 ₸) сумма «не дотягивала» на 40 тиын.
  const oilPurchaseKzt = Math.round(oilPurchaseTiyn / 100);
  const oilCostKzt = Math.round(oilCostTiyn / 100);
  if (oilPurchaseTiyn > 0 && input.amountKzt < oilPurchaseKzt && !input.warrantyForJobCode && !oilNotCharged) {
    return denyIntake(request, {
      error: `Сумма ${input.amountKzt.toLocaleString("ru-KZ")} ₸ ниже закупочной стоимости масла (${Math.round(oilPurchaseTiyn / 100).toLocaleString("ru-KZ")} ₸) — сервис уйдёт в минус. Проверьте цену или оформите как переделку по гарантии.`,
      oilCostTiyn, oilPurchaseTiyn,
    }, 409);
  }
  // Ниже прайса, но выше закупки — это скидка, а не ошибка. Отказ снимается
  // так же, как отступление от справочной ёмкости: менеджер пишет причину, и
  // она уходит в журнал. Раньше выхода не было вовсе, и заказ по акции
  // оформляли завышенной суммой или фиктивной гарантией.
  const priceOverrideReason = input.priceOverrideReason.trim();
  // Клиент СТО с индивидуальной наценкой владельца: стойка считает её сама,
  // но если её цифры разошлись с серверными (другая бочка, старый bootstrap) —
  // отвечаем ожидаемой ценой масла, и стойка подставляет сумму заново. Молча
  // принимать меньшее нельзя: наценка владельца терялась бы на каждом заказе.
  if (workshopPricing && (workshopPricing.markupPercent ?? 0) > 0 && oilPurchaseTiyn > 0 && oilCostTiyn > 0
    && input.amountKzt < oilCostKzt && !input.warrantyForJobCode && priceOverrideReason.length < 5 && !oilNotCharged) {
    return denyIntake(request, {
      error: `СТО «${workshopPricing.workshopName}» берёт масло с наценкой ${workshopPricing.markupPercent} %: масло по заказу — ${oilCostKzt.toLocaleString("ru-KZ")} ₸, а в сумме ${input.amountKzt.toLocaleString("ru-KZ")} ₸. Сумма пересчитана — проверьте и оформите ещё раз.`,
      oilCostTiyn, oilPurchaseTiyn, oilCostKzt, workshopMarkupPercent: workshopPricing.markupPercent,
      needsConfirmation: "workshopMarkup",
    }, 409);
  }
  if (oilCostTiyn > 0 && input.amountKzt < oilCostKzt && !input.warrantyForJobCode && priceOverrideReason.length < 5 && !oilNotCharged) {
    return denyIntake(request, {
      error: `Сумма ${input.amountKzt.toLocaleString("ru-KZ")} ₸ ниже нашей цены на масло (${Math.round(oilCostTiyn / 100).toLocaleString("ru-KZ")} ₸). Проверьте цену — или укажите причину скидки, и заказ пройдёт.`,
      oilCostTiyn, oilPurchaseTiyn,
      needsConfirmation: "priceOverrideReason",
    }, 409);
  }
  if (oilCostTiyn > 0 && input.amountKzt < oilCostKzt && !oilNotCharged) {
    if (priceOverrideReason) {
      verificationWarnings.push(`Сумма ниже нашей цены на масло (${Math.round(oilCostTiyn / 100).toLocaleString("ru-KZ")} ₸): ${priceOverrideReason}`);
    }
    // Про непроставленную закупку говорим именно здесь: это тот случай, когда
    // проверка «не ниже закупки» промолчала не потому, что всё в порядке, а
    // потому, что сравнивать было не с чем.
    if (unpricedProducts.length) {
      verificationWarnings.push(`Закупочная цена не проставлена: ${unpricedProducts.join(", ")} — владелец указывает её при приёме бочки, до этого скидка ничем не проверяется`);
    }
  }

  // Расхождение объёма со справочником и невыбранный вариант коробки больше
  // не отказы: оба ушли в предупреждения выше (verifiedItems), заказ
  // создаётся по выбору сервиса.

  // Приёмка читает merged_into_id, а на Postgres чтение несуществующей колонки
  // внутри транзакции отменяет её целиком — то есть весь визит.
  await ensureCustomerMergeSchema(db);
  await ensureJobVolumeReferenceSchema(db);
  await ensureJobFiltersSchema(db);
  await ensureVehicleReleaseSchema(db);
  await ensureWarrantyJobSchema(db);
  // Задание заводится без механика — колонка должна это допускать. На бою
  // ограничение снимает миграция; здесь страховка на случай, когда код доехал
  // раньше неё, иначе первая приёмка упала бы с клиентом у стойки.
  await ensureJobWithoutMechanicSchema(db);
  await ensureExtraServicesSchema(db);
  await ensureBookingsSchema(db);
  // Схема клиентов СТО дополняется на лету, но приёмка её не ждёт дольше пары
  // секунд: клиент у стойки важнее отметки «от СТО». Не готова — заказ идёт
  // без неё (отметка и статус техпаспорта появятся после миграции).
  const workshopSchema = await workshopClientsSchemaReady(db);
  // Прайс работ на этот момент — в строки услуг заказа (снимок цены).
  const listServicePrices = await loadExtraServicePrices(db).catch(() => ({} as Record<string, number>));
  try {
    const result = await db.transaction(async (tx) => {
      // Механика выбирает менеджер на приёмке (с 08.10.2026, вместо QR):
      // задание сразу у него, закрывает работу менеджер у стойки. Телефон и
      // логин механику для этого не нужны — достаточно, что он активен.
      // Без выбора заказ оформляется без механика, назначить можно в очереди.
      let mechanic: { id: number; name: string } | undefined;
      if (input.mechanicId) {
        mechanic = await tx.prepare("SELECT id, name FROM employees WHERE id = ? AND role = 'mechanic' AND active = 1")
          .get(input.mechanicId) as { id: number; name: string } | undefined;
        if (!mechanic) throw new Error("Механик не найден или отключён");
      }

      const phone = normalizedPhone;
      // Клиент от СТО-партнёра: карточка — только на телефон самого клиента.
      const workshop = input.workshopId && workshopSchema ? await loadActiveWorkshop(tx, input.workshopId) : null;
      if (workshop) assertNotWorkshopPhone(workshop, phone);
      // Слияние дублей не удаляет карточку и не трогает её телефон — оно
      // только ставит указатель на выжившую. Приёмка этого не смотрела и
      // садилась на архивную карточку: машина клиента уже переехала на
      // выжившую, поэтому визит упирался в «VIN привязан к другому клиенту»,
      // а вторая машина того же клиента тихо уезжала в архив вместе с деньгами
      // и пропадала из поиска. Поэтому идём по указателю до живой карточки.
      const found = await tx.prepare(`SELECT id, merged_into_id AS mergedIntoId FROM customers WHERE phone = ? OR
          replace(replace(replace(replace(replace(phone, '+', ''), ' ', ''), '-', ''), '(', ''), ')', '') LIKE ?
        ORDER BY id LIMIT 1 FOR UPDATE`).get<{ id: number; mergedIntoId: number | null }>(phone, `%${phoneSuffix}`);
      let customer: { id: number } | undefined;
      if (found) {
        let node = found;
        // Цепочка A→B→C возможна: слить уже слитую карточку нельзя, а слить
        // дальше саму выжившую — можно. Ограничитель обязателен: указатель
        // могли закольцевать правкой в базе, и без него транзакция зависла бы.
        for (let hop = 0; node.mergedIntoId && hop < 8; hop += 1) {
          const next = await tx.prepare("SELECT id, merged_into_id AS mergedIntoId FROM customers WHERE id = ? FOR UPDATE")
            .get<{ id: number; mergedIntoId: number | null }>(node.mergedIntoId);
          if (!next) break;
          node = next;
        }
        if (node.mergedIntoId) throw new Error("Карточка клиента в цепочке объединений — попросите владельца проверить дубли");
        customer = { id: Number(node.id) };
      }
      if (!customer) {
        customer = { id: Number((workshopSchema
          ? await tx.prepare("INSERT INTO customers (phone, name, workshop_id) VALUES (?, ?, ?)").run(phone, input.name, workshop?.id ?? null)
          : await tx.prepare("INSERT INTO customers (phone, name) VALUES (?, ?)").run(phone, input.name)).lastInsertRowid) };
      } else await tx.prepare("UPDATE customers SET name = ? WHERE id = ?").run(input.name, customer.id);

      let vehicle = await tx.prepare(`SELECT id, customer_id AS customerId, mileage_km AS mileageKm,
          client_access_id AS clientAccessToken, released_at AS releasedAt FROM vehicles WHERE identifier_key = ? FOR UPDATE`).get(identifierKey) as
        | { id: number; customerId: number; mileageKm: number; clientAccessToken: string; releasedAt: string | null }
        | undefined;

      // Машина, заведённая без техпаспорта, живёт под ключом-госномером. Когда
      // клиент приезжает с документом и менеджер выбирает ЭТУ машину в карточке
      // и вписывает настоящий VIN, — VIN дописывается в неё, а не заводится
      // вторая карточка с тем же госномером (история и пробег раздваивались,
      // напоминания жили порознь, а подсказка на экране обещала обратное).
      // Машину не выбрали в списке, но у этого клиента есть машина под ключом-
      // госномером с тем же номером: VIN дописывается в неё, а не заводит
      // вторую карточку (частый случай — клиент СТО, записанный без техпаспорта).
      const plateKeyOf = (value: string) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      let chosenId = input.vehicleId ?? null;
      if (!vehicle && !chosenId && found && input.plate && identifierKey.length >= 11) {
        const samePlate = await tx.prepare(`SELECT id, vin, plate, identifier_key AS identifierKey FROM vehicles WHERE customer_id = ? AND released_at IS NULL`)
          .all<{ id: number; vin: string; plate: string; identifierKey: string }>(customer.id);
        const match = samePlate.find((row) => plateKeyOf(row.plate) === plateKeyOf(input.plate)
          && (normalizeVehicleIdentifier(String(row.vin ?? "")) === normalizeVehicleIdentifier(String(row.plate ?? "")) || String(row.identifierKey ?? "").toUpperCase() === plateKeyOf(row.plate)));
        if (match) chosenId = Number(match.id);
      }
      if (!vehicle && chosenId) {
        const chosen = await tx.prepare(`SELECT id, customer_id AS customerId, vin, identifier_key AS identifierKey, plate, mileage_km AS mileageKm,
            client_access_id AS clientAccessToken, released_at AS releasedAt FROM vehicles WHERE id = ? FOR UPDATE`)
          .get<{ id: number; customerId: number; vin: string; identifierKey: string; plate: string; mileageKm: number; clientAccessToken: string; releasedAt: string | null }>(chosenId);
        if (chosen && Number(chosen.customerId) === customer.id) {
          const plateKey = String(chosen.plate ?? "").toUpperCase().replace(/[^A-Z0-9А-Я]/g, "");
          const keyedByPlate = normalizeVehicleIdentifier(String(chosen.vin ?? "")) === normalizeVehicleIdentifier(String(chosen.plate ?? ""))
            || String(chosen.identifierKey ?? "").toUpperCase() === plateKey;
          if (keyedByPlate && identifierKey.length >= 11) {
            await tx.prepare("UPDATE vehicles SET vin = ?, identifier_key = ? WHERE id = ?").run(input.vin, identifierKey, chosen.id);
            await audit("manager", 1, "vehicle_vin_attached", "vehicle", chosen.id, {
              fromVin: chosen.vin, toVin: input.vin, plate: chosen.plate,
            }, tx);
            vehicle = { id: Number(chosen.id), customerId: Number(chosen.customerId), mileageKm: Number(chosen.mileageKm), clientAccessToken: chosen.clientAccessToken, releasedAt: chosen.releasedAt };
          } else if (String(chosen.identifierKey) !== identifierKey) {
            throw new Error(`У выбранной машины уже записан VIN ${chosen.vin} — новый ${input.vin} с ним не совпадает. Проверьте техпаспорт или оформите как другую машину.`);
          }
        }
      }
      // Машину, которую прежний владелец отметил проданной, переоформляем на
      // того, кто приехал: история замен остаётся у машины, напоминания и
      // привязки к чужому приложению снимаются.
      if (vehicle && vehicle.customerId !== customer.id && vehicle.releasedAt) {
        await tx.prepare("UPDATE vehicles SET customer_id = ?, released_at = NULL WHERE id = ?").run(customer.id, vehicle.id);
        await tx.prepare("DELETE FROM client_account_vehicles WHERE vehicle_id = ?").run(vehicle.id);
        // Напоминания прежнего владельца гаснут; обкаточное (без записи о
        // работе) едет к тому, кто приехал: мотор новый, обкатка — его.
        await tx.prepare("UPDATE service_reminders SET status = 'cancelled' WHERE vehicle_id = ? AND status IN ('scheduled','ready') AND service_record_id IS NOT NULL").run(vehicle.id);
        await tx.prepare("UPDATE service_reminders SET customer_id = ? WHERE vehicle_id = ? AND service_record_id IS NULL AND status IN ('scheduled','ready')").run(customer.id, vehicle.id);
        await audit("manager", 1, "vehicle_reclaimed", "vehicle", vehicle.id, {
          fromCustomerId: Number(vehicle.customerId), toCustomerId: customer.id,
        }, tx);
        vehicle = { ...vehicle, customerId: customer.id, releasedAt: null };
      }
      // Машина за другой карточкой — не тупик: стойка узнаёт, чья она, и
      // либо обновляет телефон тому же человеку, либо переоформляет.
      if (vehicle && vehicle.customerId !== customer.id) {
        // Машина сейчас в работе у другого клиента: это не спор о владельце, а
        // опечатка в телефоне или второй визит — предлагать «переоформить»
        // нельзя, иначе задание останется на прежнем, а карточка уедет новому.
        const busy = await tx.prepare(`SELECT code FROM service_jobs WHERE vehicle_id = ? AND status IN ('ready', 'in_progress') ORDER BY id DESC LIMIT 1`)
          .get<{ code: string }>(vehicle.id);
        if (busy) throw new Error(`По этой машине уже открыто задание ${busy.code} на другого клиента. Проверьте телефон: если это тот же человек — найдите его по госномеру; переоформить машину можно после закрытия работы.`);
        throw new VehicleOwnedElsewhereError(await describeVehicleOwner(tx, { id: vehicle.id, customerId: vehicle.customerId }, workshopSchema));
      }
      // Пробег не назвали — сравнивать нечего: ноль с пустого поля не «ниже
      // последнего», и разворачивать из-за него клиента у стойки нельзя.
      if (vehicle && statedMileageKm !== null && statedMileageKm < Number(vehicle.mileageKm)) {
        throw new Error(`Пробег ниже последнего сохранённого: ${Number(vehicle.mileageKm).toLocaleString("ru-KZ")} км`);
      }
      if (!vehicle && !input.documentSha256 && !input.withoutDocument && !input.manualDocument) {
        throw new Error("Для нового автомобиля приложите техпаспорт, отметьте «техпаспорт на руках — ввожу вручную» или «клиент без техпаспорта», и данные запишутся с его слов");
      }
      const isNewVehicle = !vehicle;
      // Машина заведена со слов: отметка живёт вместе с карточкой, а не только
      // в тексте ошибки, которой больше нет.
      const documentMissing = isNewVehicle && !input.documentSha256 && !input.manualDocument;
      if (!vehicle) {
        const clientAccessToken = `client_${randomUUID()}`;
        vehicle = { id: Number((await tx.prepare(`INSERT INTO vehicles
          (customer_id, vin, identifier_key, plate, make, model, year, color, engine_displacement_cc, engine_power_kw, engine_code, body_code, trim, series, drive_type, fuel_type,
           mileage_km, estimated_daily_km, mileage_estimated_at, qr_public_id, client_access_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)`)
          .run(customer.id, input.vin, identifierKey, input.plate, input.make, input.model, input.year, statedColor || COLOR_NOT_STATED,
            Number(input.engineDisplacementCc) || null, Number(input.enginePowerKw) || null, input.engineCode, input.bodyCode, input.trim, input.series, input.driveType, input.fuelType,
            input.initialMileageKm, input.estimatedDailyKm ?? DEFAULT_DAILY_KM, `car_${randomUUID()}`, clientAccessToken)).lastInsertRowid),
          customerId: customer.id, mileageKm: input.initialMileageKm, clientAccessToken, releasedAt: null };
      } else {
        // Пустой госномер в форме («без номера») не стирает записанный у постоянной машины.
        // Так же пустой цвет, пробег и «км в день»: не названное менеджером
        // остаётся из карточки. Отметку «пробег на дату» двигаем только вместе
        // с самим пробегом — иначе оценка текущего пробега откатилась бы назад.
        // «Км в день»: названное — пишем; нет — сохранённое, а если его не было
        // (старая карточка с нулём) — те же 40, что у новой машины.
        const mileageClause = statedMileageKm !== null ? ", mileage_km=?, mileage_estimated_at=CURRENT_TIMESTAMP" : "";
        await tx.prepare(`UPDATE vehicles SET plate=COALESCE(NULLIF(?, ''), plate), make=?, model=?, year=COALESCE(?, year), color=COALESCE(NULLIF(?, ''), color),
          engine_displacement_cc=COALESCE(?, engine_displacement_cc), engine_power_kw=COALESCE(?, engine_power_kw),
          engine_code=COALESCE(NULLIF(?, ''), engine_code), body_code=COALESCE(NULLIF(?, ''), body_code),
          trim=COALESCE(NULLIF(?, ''), trim), series=COALESCE(NULLIF(?, ''), series),
          drive_type=COALESCE(NULLIF(?, ''), drive_type), fuel_type=COALESCE(NULLIF(?, ''), fuel_type),
          estimated_daily_km=COALESCE(?, NULLIF(estimated_daily_km, 0), ?)${mileageClause} WHERE id=?`)
          .run(input.plate, input.make, input.model, input.year, statedColor, Number(input.engineDisplacementCc) || null, Number(input.enginePowerKw) || null,
            input.engineCode, input.bodyCode, input.trim, input.series, input.driveType, input.fuelType, statedDailyKm, DEFAULT_DAILY_KM,
            ...(statedMileageKm !== null ? [statedMileageKm] : []), vehicle.id);
      }
      // Пробег этого визита: названный — он; не названный у известной машины —
      // последний сохранённый (тот же, что стойка подставляет из карточки), а
      // не ноль: от него механик сверяет одометр при закрытии и по нему видна
      // история визитов.
      const intakeMileageKm = statedMileageKm ?? (isNewVehicle ? input.initialMileageKm : Number(vehicle.mileageKm) || 0);
      if (!isNewVehicle && statedMileageKm === null) {
        verificationWarnings.push(`Пробег не указан — оставлен последний сохранённый: ${intakeMileageKm.toLocaleString("ru-KZ")} км. Механик впишет его с одометра при закрытии работы.`);
      }

      // Опечатка в одном знаке VIN заводила вторую карточку той же машины:
      // история и пробег делились пополам, наклейка на стекле вела на старую
      // карточку, а защита «по этой машине уже открыто задание» не срабатывала
      // — и клиент мог заплатить второй раз за ту же замену.
      if (isNewVehicle && !input.confirmNewVehicle) {
        // Хвост ключа — через length(): substr(…, -6) на Postgres отдаёт всю
        // строку, и сосед по последним знакам VIN на бою не находился.
        const nearby = await tx.prepare(`SELECT id, identifier_key AS identifierKey, plate FROM vehicles
          WHERE replace(replace(upper(plate), ' ', ''), '-', '') = ?
             OR substr(identifier_key, length(identifier_key) - 5) = ?
             OR length(identifier_key) BETWEEN ? AND ?
          LIMIT 400`)
          .all<{ id: number; identifierKey: string; plate: string }>(
            input.plate.toUpperCase().replace(/[^A-Z0-9]/g, ""),
            identifierKey.slice(-6),
            Math.max(0, identifierKey.length - 2),
            identifierKey.length + 2,
          );
        const neighbours = findVinNeighbours({ identifierKey, plate: input.plate }, nearby);
        if (neighbours.length) {
          const shown = neighbours.slice(0, 3).map((row) => `${row.plate} · ${row.vin}`).join("; ");
          throw new DuplicateVehicleError(
            `Похоже, эта машина уже заведена: ${shown}. Сверьте VIN по техпаспорту — при опечатке история и пробег разойдутся по двум карточкам.`,
            neighbours,
          );
        }
      }

      // Одна машина — одно открытое задание. Если ответ не дошёл до стойки
      // (обрыв связи, таймаут) и менеджер оформил приёмку повторно, без этой
      // проверки появлялась вторая работа и второй платёж, а при выборе другого
      // механика машина вообще вставала: постоянный QR отвечал «несколько
      // активных назначений», и закрыть конфликт было нечем.
      const activeJob = await tx.prepare(`SELECT id, code, status FROM service_jobs
        WHERE vehicle_id = ? AND status IN ('ready', 'in_progress') ORDER BY id DESC LIMIT 1`)
        .get(vehicle.id) as { id: number; code: string; status: string } | undefined;
      if (activeJob) {
        throw new Error(activeJob.status === "in_progress"
          ? `По этой машине уже идёт работа ${activeJob.code}. Она в очереди — когда доделают, закройте её кнопкой «Готово». Повторно оплачивать не нужно.`
          : `По этой машине уже открыто задание ${activeJob.code} и оплата принята. Найдите его в очереди — механика можно выбрать или сменить прямо там, второй раз платить не нужно.`);
      }

      // Отметку пробега пишем, только когда его назвали (или машина новая —
      // как раньше): ноль с пустого поля в истории известной машины выглядел
      // бы скруткой одометра.
      if (isNewVehicle || statedMileageKm !== null) {
        await tx.prepare(`INSERT INTO mileage_readings
          (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
          VALUES (?, ?, 'customer_reported', 'unverified', 'employee', 1, 'Зафиксирован менеджером при приёмке')`)
          .run(vehicle.id, intakeMileageKm);
      }

      if (input.documentSha256) {
        const duplicate = await tx.prepare(`SELECT d.vehicle_id AS vehicleId, v.plate, v.vin
          FROM vehicle_document_checks d LEFT JOIN vehicles v ON v.id = d.vehicle_id
          WHERE d.file_sha256 = ?`).get(input.documentSha256) as { vehicleId: number; plate: string | null; vin: string | null } | undefined;
        // Тот же файл на другой машине — повод присмотреться, но не повод
        // разворачивать клиента от стойки. Так и вышло: менеджер оформлял
        // Camry, отпечаток совпал с документом прошлой машины, и приёмка
        // отказала целиком — притом что VIN, марка и год были другие, то есть
        // документ читали правильно, а совпал сам файл.
        //
        // Настоящая ошибка выглядит иначе: тот же файл И тот же VIN, что уже
        // записан за другой машиной, — тогда менеджер действительно подсунул
        // чужой скан. Это по-прежнему отказ.
        if (duplicate && duplicate.vehicleId !== vehicle.id) {
          // Сравниваем по тому же ключу, по которому машины и различаются:
          // пробелы и дефисы в VIN пишут кто как.
          const sameVin = Boolean(duplicate.vin && normalizeVehicleIdentifier(String(duplicate.vin)) === identifierKey);
          if (sameVin) throw new Error("Этот техпаспорт уже заведён на другую карточку с тем же VIN — попросите владельца объединить дубли");
          documentWarning = `Этот файл техпаспорта уже загружали для ${duplicate.plate || "другой машины"}. Проверьте, что открыли документ именно этой машины — данные в заказе сохранены как есть.`;
        }
        if (!duplicate) await tx.prepare(`INSERT INTO vehicle_document_checks
          (customer_id, vehicle_id, file_sha256, original_name, parse_confidence, extracted_fields, status)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(customer.id, vehicle.id, input.documentSha256, input.originalName || "manager-upload", input.parseConfidence,
            JSON.stringify({ ownerName: input.name, vin: input.vin, plate: input.plate, make: input.make, model: input.model, year: input.year, color: input.color,
              engineDisplacementCc: input.engineDisplacementCc, enginePowerKw: input.enginePowerKw, engineCode: input.engineCode, bodyCode: input.bodyCode }),
            input.parseConfidence >= 55 ? "confirmed" : "manual_review");
      }
      if (workshopSchema) {
        if (input.documentSha256) await setDocumentStatus(tx, vehicle.id, "file");
        else if (input.manualDocument) await setDocumentStatus(tx, vehicle.id, "manual");
      }

      // Способ оплаты пишем в обе колонки. Раньше в `method` уходила константа
      // 'transfer', и наличные в отчётах владельца выглядели переводом —
      // кассу за смену свести было невозможно.
      const paymentId = Number((await tx.prepare(`INSERT INTO manager_payments
        (customer_id, manager_id, amount_tiyn, method, payment_method, status, reference) VALUES (?, 1, ?, ?, ?, 'confirmed', ?)`)
        .run(customer.id, input.amountKzt * 100, input.paymentMethod, input.paymentMethod, input.paymentReference)).lastInsertRowid);
      const jobCode = `NNN-${Date.now().toString(36).toUpperCase()}`;
      // Переделка по гарантии ссылается на исходную работу: по этой ссылке
      // масло спишется как потеря сервиса, а не как проданное, и механик не
      // получит вторую ставку за собственный брак.
      let warrantyForJobId: number | null = null;
      if (input.warrantyForJobCode) {
        if (!/^NNN-[A-Z0-9]+$/i.test(input.warrantyForJobCode)) {
          throw new Error(`«${input.warrantyForJobCode}» — не код работы. Код начинается с NNN- (есть на бланке прошлой замены); VIN в это поле вписывать не нужно — очистите его и оформите заказ`);
        }
        const original = await tx.prepare(`SELECT id, vehicle_id AS vehicleId, status FROM service_jobs WHERE code = ?`)
          .get<{ id: number; vehicleId: number; status: string }>(input.warrantyForJobCode.toUpperCase());
        if (!original) throw new Error(`Работа ${input.warrantyForJobCode} не найдена`);
        if (Number(original.vehicleId) !== vehicle.id) throw new Error(`Работа ${input.warrantyForJobCode} была по другой машине`);
        if (original.status !== "completed") throw new Error("Переделывать можно только закрытую работу");
        warrantyForJobId = Number(original.id);
      }

      // Артикулы фильтров кладём на саму работу: у заказа «только фильтры»
      // позиций масла нет, и иначе механик открывает пустое задание.
      const jobId = Number((await tx.prepare(`INSERT INTO service_jobs
        (code, customer_id, vehicle_id, mechanic_id, manager_id, payment_id, service_scope, status, initial_mileage_km, service_filters, warranty_for_job_id)
        VALUES (?, ?, ?, ?, 1, ?, ?, 'ready', ?, ?, ?)`)
        .run(jobCode, customer.id, vehicle.id, mechanic?.id ?? null, paymentId, input.serviceScope, intakeMileageKm,
          serializeJobFilters(mergedFilters, filterNotesWithSource(verifiedLookup?.serviceFilterNotes, shownOnly)), warrantyForJobId)).lastInsertRowid);
      // Услуги от кассы — в задание механика сразу, той же транзакцией:
      // оплаченный фильтр не должен потеряться между двумя записями.
      // Жидкость под услугу чужой категории или больше свободного остатка —
      // не отказ (раньше JobServiceError валил всю приёмку вместе с маслом, 409),
      // а предупреждение стойке и строка в журнале заказа.
      const serviceWarnings: string[] = [];
      const assignedServices = await assignJobServices(tx, {
        jobId, vehicleId: vehicle.id, serviceIds: input.extraServices, paymentId, addedBy: "manager",
        parts: input.extraParts, jobCode, fluids: input.extraFluids, warnings: serviceWarnings,
        prices: Object.fromEntries(input.extraServices.map((id) => {
          const listTiyn = Number(listServicePrices[id] ?? 0);
          const laborTiyn = input.extraServicePrices[id] !== undefined ? Math.round(input.extraServicePrices[id] * 100) : listTiyn;
          return [id, { laborTiyn, listTiyn }];
        })),
      });
      verificationWarnings.push(...serviceWarnings);

      const assignedItems: Array<(typeof verifiedItems)[number] & {
        containerId: number;
        containerCode: string;
        remainingMl: number;
        productName: string;
        viscosity: string;
      }> = [];
      for (const item of verifiedItems) {
        // Канистры штуками: берём ровно отмеченные целые канистры и списываем
        // их сразу — клиент их купил. Позиция работы привязана к первой из
        // них; закрытие работы второй раз их не спишет (selection_evidence).
        const picks = picksOf(item);
        if (picks) {
          const product = products.find((candidate) => candidate.id === item.productId);
          const productName = product?.name ?? `масло #${item.productId}`;
          const canisters = await pickCanisters(tx, item.productId, picks, productName);
          const totalMl = pickedVolumeMl(picks);
          const evidence: Record<string, unknown> = {
            ...item.selectionEvidence,
            ...(input.breakIn && item.system === "engine" ? { serviceInterval: BREAK_IN_SERVICE_INTERVAL, breakIn: true } : {}),
            canisterPicks: { totalMl, priceTiyn: picksPriceTiyn(item.productId, picks), canisters: canisters.map(({ id, code, nominalMl }) => ({ id, code, nominalMl })) },
          };
          const itemId = Number((await tx.prepare(`INSERT INTO service_job_items
            (job_id, system, variant_code, product_id, container_id, expected_volume_ml, reference_volume_ml,
             selection_source, selection_source_url, selection_confidence, selection_evidence)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(jobId, item.system, item.variantCode, item.productId, canisters[0].id, item.expectedVolumeMl, item.referenceVolumeMl,
              item.selectionSource, item.selectionSourceUrl || "", item.selectionConfidence, JSON.stringify(evidence))).lastInsertRowid);
          await drawPickedCanisters(tx, { jobId, itemId, canisters, jobCode });
          const leftMl = totalMl - item.expectedVolumeMl;
          if (leftMl > 0) {
            const liters = (ml: number) => (ml / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 });
            verificationWarnings.push(`${item.system === "engine" ? "Двигатель" : "Коробка"}: канистры на ${liters(totalMl)} л, лить ${liters(item.expectedVolumeMl)} л — остаток ${liters(leftMl)} л отдайте клиенту, он за него заплатил`);
          }
          assignedItems.push({ ...item, containerId: canisters[0].id, containerCode: canisters.map((canister) => canister.code).join(", "), remainingMl: 0, productName, viscosity: product?.viscosity ?? "" });
          continue;
        }
        // Менеджер выбрал, откуда лить: бочка на посту или канистра. Без
        // выбора — как раньше, любая тара этого масла.
        const kindClause = item.containerKind ? ` AND c.kind = '${item.containerKind}'` : "";
        type Candidate = { id: number; code: string; remainingMl: number; productName: string; viscosity: string; availableMl: number };
        const select = `SELECT c.id, c.code, c.remaining_ml AS remainingMl, p.name AS productName, p.viscosity,
            c.remaining_ml - ${containerReservationSql(tx)} AS availableMl
          FROM containers c JOIN products p ON p.id=c.product_id`;
        // Самая полная открытая тара этого вида. Если в ней хватает на заказ —
        // она и назначается, как раньше.
        //
        // Если не хватает, но масло на складе есть — назначается ВСЁ РАВНО она:
        // механик дольёт из следующей (drawFluid идёт по цепочке бочек), и
        // донышко уйдёт. Раньше приёмка искала тару, где хватит целиком,
        // назначала запечатанную, а 3 л в открытой висели книжным остатком
        // навсегда — «донья не дочищаются».
        const openBest = await tx.prepare(`${select}
          WHERE c.product_id=? AND c.status = 'open'${kindClause}
            AND c.remaining_ml - ${containerReservationSql(tx)} > 0
          ORDER BY c.remaining_ml - ${containerReservationSql(tx)} DESC, c.opened_at, c.id LIMIT 1 FOR UPDATE`)
          .get<Candidate>(item.productId);
        // Запечатанная (или любая), где хватит целиком: когда открытых нет.
        const whole = openBest && Number(openBest.availableMl) >= item.expectedVolumeMl ? openBest : await tx.prepare(`${select}
          WHERE c.product_id=? AND c.status IN ('open','sealed')${kindClause}
            AND c.remaining_ml - ${containerReservationSql(tx)} >= ?
          ORDER BY CASE c.status WHEN 'open' THEN 0 ELSE 1 END, c.opened_at, c.id
          LIMIT 1 FOR UPDATE SKIP LOCKED`)
          .get<Candidate>(item.productId, item.expectedVolumeMl);
        // Ни одна тара не вмещает заказ целиком (или вмещает только
        // запечатанная при открытом донышке): проверяем, что суммарно масла
        // хватает. Минус по одной бочке не съедает свободное в соседних —
        // каждая зажимается по нулю (GREATEST в SQLite нет).
        const needsTotal = !whole || (openBest && whole.id !== openBest.id);
        const totalRemaining = needsTotal ? await tx.prepare(`SELECT COALESCE(SUM(
            CASE WHEN c.remaining_ml - ${containerReservationSql(tx)} > 0
              THEN c.remaining_ml - ${containerReservationSql(tx)} ELSE 0 END), 0) AS total
          FROM containers c WHERE c.product_id = ? AND c.status IN ('open','sealed') AND c.remaining_ml > 0${kindClause}`)
          .get<{ total: number }>(item.productId) : null;
        const enough = Number(totalRemaining?.total ?? 0) >= item.expectedVolumeMl;
        // Самая полная любая — когда целиком не вмещает никто.
        const fullest = !whole && !openBest && enough ? await tx.prepare(`${select}
          WHERE c.product_id=? AND c.status IN ('open','sealed')${kindClause}
            AND c.remaining_ml - ${containerReservationSql(tx)} > 0
          ORDER BY c.remaining_ml - ${containerReservationSql(tx)} DESC, c.id LIMIT 1 FOR UPDATE`)
          .get<Candidate>(item.productId) : null;
        let assigned: Candidate | null = openBest && Number(openBest.availableMl) >= item.expectedVolumeMl
          ? openBest
          : openBest && enough ? openBest
          : whole ?? fullest ?? null;
        const systemLabel = item.system === "engine" ? "Двигатель" : "Коробка";
        const liters = (ml: number) => (Math.max(0, ml) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 });
        // Масла по книге меньше, чем литраж, — это больше не отказ. Раньше
        // приёмка отвечала «нет доступной бочки или недостаточный остаток», и
        // клиента с оплатой в руках разворачивали из-за цифры в складской
        // книге, которая часто просто отстала от прихода. Теперь назначается
        // тара, где масло есть физически (сначала початая, потом самая полная,
        // потом — если менеджер выбрал вид тары, а его нет — любая), а
        // менеджер видит предупреждение. Закрытие работы спишет, сколько есть,
        // и запишет недостачу в журнал (drawFluid с allowShortfall).
        let kindFallbackNote = "";
        if (!assigned) {
          const anyWithOil = (clause: string) => tx.prepare(`${select}
            WHERE c.product_id=? AND c.status IN ('open','sealed')${clause} AND c.remaining_ml > 0
            ORDER BY CASE c.status WHEN 'open' THEN 0 ELSE 1 END, c.remaining_ml - ${containerReservationSql(tx)} DESC, c.remaining_ml DESC, c.id
            LIMIT 1 FOR UPDATE`).get<Candidate>(item.productId);
          assigned = openBest ?? await anyWithOil(kindClause) ?? null;
          if (!assigned && kindClause) {
            assigned = await anyWithOil("") ?? null;
            if (assigned) {
              kindFallbackNote = `${systemLabel}: ${item.containerKind === "canister" ? "канистр" : "бочек"} этого масла на складе нет — назначена ${assigned.code}; масло в сумме посчитано по цене ${item.containerKind === "canister" ? "канистры" : "бочки"}, проверьте сумму`;
            }
          }
        }
        // Отказ остаётся один: тары этого масла нет вообще — списывать не из
        // чего, и позицию работы не к чему привязать.
        if (!assigned) {
          const productName = products.find((candidate) => candidate.id === item.productId)?.name ?? `масла #${item.productId}`;
          throw new Error(`${systemLabel}: «${productName}» нет на складе — ни одной бочки или канистры с остатком, списывать не из чего. Примите тару во вкладке «Склад» или выберите другое масло.`);
        }
        if (kindFallbackNote) verificationWarnings.push(kindFallbackNote);
        if (Number(assigned.availableMl) < item.expectedVolumeMl) {
          const totalFree = await tx.prepare(`SELECT COALESCE(SUM(
              CASE WHEN c.remaining_ml - ${containerReservationSql(tx)} > 0
                THEN c.remaining_ml - ${containerReservationSql(tx)} ELSE 0 END), 0) AS total
            FROM containers c WHERE c.product_id = ? AND c.status IN ('open','sealed') AND c.remaining_ml > 0${kindFallbackNote ? "" : kindClause}`)
            .get<{ total: number }>(item.productId);
          const totalFreeMl = Number(totalFree?.total ?? 0);
          verificationWarnings.push(totalFreeMl >= item.expectedVolumeMl
            ? `${systemLabel}: в ${assigned.code} свободно ${liters(Number(assigned.availableMl))} л — механик дольёт из следующей бочки того же масла, донышко уйдёт.`
            : `${systemLabel}: в таре этого масла осталось ${liters(totalFreeMl)} л, списано будет ${liters(item.expectedVolumeMl)} л — проверьте остаток. Заказ оформлен; чего не хватит, закрытие работы запишет недостачей в журнал.`);
        }
        // Обкаточное масло после замены мотора: интервал до первой замены —
        // 1 000 км / месяц вместо заводского. Закрытие работы читает
        // serviceInterval из этих же данных и ставит напоминание по нему.
        let evidence: Record<string, unknown> = input.breakIn && item.system === "engine"
          ? { ...item.selectionEvidence, serviceInterval: BREAK_IN_SERVICE_INTERVAL, breakIn: true }
          : { ...item.selectionEvidence };
        // Кому выставить счёт за это масло. Закрытие работы прочитает отметку
        // и запишет долг СТО по фактически залитому объёму — до заливки долга
        // нет, заказ могут и отменить.
        if (oilOnWorkshopAccount && workshopPricing) {
          evidence = { ...evidence, workshopDebt: { workshopId: workshopPricing.workshopId, workshopName: workshopPricing.workshopName } };
        }
        // Масло для СТО без цены: по этой отметке его считает отчёт «СТО»,
        // а закрытие работы подписывает списание. Обкаточное — отдельно, флагом breakIn.
        if (stoTarget) {
          evidence = { ...evidence, stoNoCharge: { workshopId: Number(stoTarget.id), workshopName: String(stoTarget.name) }, ...(input.breakIn ? { breakIn: true } : {}) };
        }
        await tx.prepare(`INSERT INTO service_job_items
          (job_id, system, variant_code, product_id, container_id, expected_volume_ml, reference_volume_ml,
           selection_source, selection_source_url, selection_confidence, selection_evidence)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(jobId, item.system, item.variantCode, item.productId, assigned.id, item.expectedVolumeMl, item.referenceVolumeMl,
            item.selectionSource, item.selectionSourceUrl || "", item.selectionConfidence, JSON.stringify(evidence));
        assignedItems.push({ ...item, containerId: assigned.id, containerCode: assigned.code, remainingMl: assigned.remainingMl, productName: assigned.productName, viscosity: assigned.viscosity });
      }
      await tx.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at) VALUES (?, ?, ?)").run(jobId, sha256(token), expiresAt);
      await audit("manager", 1, "service_job_created", "service_job", jobId, {
        documentMissing,
        documentMode: input.documentSha256 ? "file" : input.manualDocument ? "manual" : "none",
        workshopId: workshop?.id ?? null,
        workshopPricing: workshopPricing ? { workshopId: workshopPricing.workshopId, markupPercent: workshopPricing.markupPercent, oilCostTiyn, oilOnWorkshopAccount } : null,
        stoNoCharge: stoTarget ? { workshopId: Number(stoTarget.id), workshopName: String(stoTarget.name) } : null,
        breakIn: input.breakIn,
        mechanicId: mechanic?.id ?? null,
        paymentId,
        paymentMethod: input.paymentMethod,
        priceOverrideReason,
        estimatedDailyKm: input.estimatedDailyKm,
        // Пробег не назвали у известной машины — в журнале видно, откуда
        // в работе взялась цифра: из карточки, а не с одометра.
        mileageNotStated: !isNewVehicle && statedMileageKm === null,
        intakeMileageKm,
        assignedItems,
        extraServices: assignedServices.map((service) => service.id),
        // Что приёмка приняла по выбору сервиса вопреки складу и справочнику:
        // разбирать спорные случаи — по журналу, а не держать клиента у стойки.
        extraServiceWarnings: serviceWarnings,
      }, tx);
      return { jobId, jobCode, mechanicName: mechanic?.name ?? "", assignedItems, extraServices: assignedServices, clientAccessToken: vehicle.clientAccessToken, customerId: customer.id, vehicleId: vehicle.id };
    });

    // Дальше идёт всё, что делается ПОСЛЕ коммита: работа, платёж, резерв
    // масла и токен уже в базе. Раньше осечка на любой мелочи — картинка QR,
    // запись в журнал, отправка WhatsApp — уходила в общий catch и отвечала
    // 409: менеджер читал отказ и оформлял приёмку заново, а в базе появлялись
    // вторая работа, второй платёж и второй резерв на ту же машину. Теперь
    // заказ подтверждается всегда, а недоделки уходят предупреждениями.
    const payload = `${publicRequestOrigin(request)}/mechanic?token=${encodeURIComponent(token)}`;
    // Клиент получает ОДНУ ссылку за всё время — приглашение, по которому он
    // придумывает себе логин и пароль. Раньше сюда шёл постоянный код машины
    // (/client?token=…): он не истекал, не требовал входа, и пересланное в чат
    // сообщение открывало постороннему VIN, госномер и всю историю. Тот же код
    // остался кодом привязки машины в кабинете, но ключом от карточки быть
    // перестал.
    const invite = await issueFirstInvite({ customerId: result.customerId, vehicleId: result.vehicleId, createdBy: "manager" }, db)
      .catch(() => ({ status: "no-link" as const }));
    const cabinetOrigin = publicRequestOrigin(request);
    const clientAccessUrl = invite.status === "issued"
      // /invite, а не /client/invite: старые сборки приложения перехватывают
      // /client/* и не знают экрана приглашения (см. clientInvitePath).
      ? `${cabinetOrigin}${clientInvitePath(invite.secret)}`
      : `${cabinetOrigin}/client/login`;
    const cabinetIsInvite = invite.status === "issued";
    // Клиенту сразу уходит подтверждение приёма с личной ссылкой. Пока
    // Wappi не подключён — менеджер отправляет тот же текст кнопкой wa.me.
    const clientMessage = buildIntakeMessage({
      customerName: input.name, make: input.make, model: input.model, plate: input.plate,
      jobCode: result.jobCode, mechanicName: result.mechanicName, clientAccessUrl, cabinetIsInvite,
      items: result.assignedItems.map((item) => ({ system: item.system, productName: item.productName, viscosity: item.viscosity, expectedVolumeMl: item.expectedVolumeMl })),
    });
    let qrDataUrl = "";
    let whatsapp: ClientWhatsappOutcome = { channel: "manual", sent: false };
    try {
      // Клиент приехал — запись сделала своё дело. Иначе она висит «ожидает»
      // на машине, которая уже на подъёмнике, и путает и менеджера, и клиента.
      const activeBookingId = await findActiveBooking({ customerId: result.customerId, vehicleId: result.vehicleId }, db).catch(() => null);
      if (activeBookingId) {
        await updateBookingStatus(activeBookingId, "done", { type: "manager", id: 1 }, db).catch(() => undefined);
      }
      // QR веб-стойка больше не показывает (механика выбирает менеджер), но
      // старое мобильное приложение ещё рисует его — картинку отдаём молча.
      qrDataUrl = await QRCode.toDataURL(payload, { width: 320, margin: 2, errorCorrectionLevel: "M", color: { dark: "#10231b", light: "#ffffff" } })
        .catch(() => "");
      // Механика на приёмке могли не выбрать — назначат в очереди. Тогда и не
      // называем: пустое имя в уведомлении читается как сбой.
      await notifyCustomer({ customerId: result.customerId, vehicleId: result.vehicleId, kind: "job_created", title: `Заказ ${result.jobCode} принят`, body: `${input.make} ${input.model} (${input.plate}) в работе${result.mechanicName ? `, механик — ${result.mechanicName}` : ""}. Бланк появится в истории после завершения.` });
      // Wappi больше не держит стойку (SPD-02): сообщение ложится в очередь,
      // ответ уходит сразу, отправка — после ответа. Канал только что
      // отказал — сразу ручная отправка, а сообщение дошлёт планировщик.
      whatsapp = await dispatchClientWhatsapp({
        db, kind: "intake", jobId: result.jobId, customerId: result.customerId,
        phone: normalizedPhone, message: clientMessage, actor: { actorType: "manager", actorId: 1 },
      });
    } catch (sideEffect) {
      console.error("[manager/intake] заказ создан, но побочное действие не прошло", sideEffect);
      verificationWarnings.push("Заказ создан, но подтверждение клиенту не ушло — отправьте сообщение кнопкой WhatsApp");
    }
    // Замечание про файл документа — последним: оно не мешает работе, но
    // менеджер должен его увидеть, пока клиент ещё у стойки.
    if (documentWarning) {
      verificationWarnings.push(documentWarning);
    }
    // Расхождения объёма в разы — не отказ, но цифры отдаём отдельно: стойка
    // может показать справочный объём рядом с введённым.
    return Response.json({ status: "ready", ...result, clientAccessUrl, token, expiresAt, qrDataUrl, mechanicUrl: payload, verificationWarnings, volumeConflicts, volumeConflictDetails, customerPhone: normalizedPhone, clientMessage, whatsapp }, { status: 201 });
  } catch (error) {
    if (error instanceof DuplicateVehicleError) {
      return denyIntake(request, {
        error: error.message,
        similarVehicles: error.neighbours,
        // Менеджер сверил VIN и уверен, что машина новая — повторяет запрос
        // с этим флагом.
        needsConfirmation: "confirmNewVehicle",
      }, 409);
    }
    if (error instanceof VehicleOwnedElsewhereError) {
      // Чья машина — стойке видно; дальше «тот же человек — обновить телефон»
      // или «сменил владельца — переоформить», и приёмка повторяется.
      return denyIntake(request, { error: error.message, needsConfirmation: "transferVehicle", conflictVehicle: error.conflict }, 409);
    }
    return managerRouteFailure("manager/intake", request, error, "Не удалось создать заказ");
  }
}
