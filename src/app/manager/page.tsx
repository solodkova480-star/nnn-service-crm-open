"use client";

import { parseTechPassport } from "@/lib/tech-passport-parser";
import {
  PASSPORT_FIELD_LABEL, PASSPORT_FIELD_NAMES, PASSPORT_ORIGIN_LABEL, PASSPORT_REVIEW_THRESHOLD,
  assessPassportFields, passportSourceContext, passportValues,
  type PassportFieldName, type PassportFieldReport,
} from "@/lib/tech-passport-quality";
import { useActionDialog } from "@/components/action-dialog";
import { inspectionItem, INSPECTION_STATE_LABEL } from "@/lib/inspection-checklist";
import { formatLiters, formatMoney } from "@/lib/format";
import { SUPPORTED_BRANDS } from "@/lib/brand-registry";
import {
  podborFilledCc, podborFormPatch, podborLookupYear, podborOwnsDisplacement, podborPickFields, podborPickLabel, podborVehicleKey,
  podborYearsPlaceholder, samePodborVehicle, yearFitsPodborYears,
} from "@/lib/intake-podbor-pick";
import { inferVehicleProfile } from "@/lib/vehicle-profile";
import { canAutoSelectRavenol } from "@/lib/ravenol-candidate-match";
import { matchCatalogOils } from "@/lib/oil-catalog-match";
import { adviseForSpecifications, highMileageComponent, highMileageSpecifications } from "@/lib/high-mileage-advisor";
import {
  cardServiceFillMl, cardUnitFor, formatVolumeInput, gearboxKind, oilRequirement, rankOilChoices,
  volumeInputToMl, volumePresets, type IntakeOilSystem, type OilChoice, type VolumePreset,
} from "@/lib/intake-oil-choices";
import { colorForServer, dailyKmForServer, displacementForServer, intakeBlockers as readinessBlockers, mileageForServer, powerForServer, vehicleKeyProblem } from "@/lib/intake-readiness";
import type { RavenolUnitKind, RavenolVehicleCard } from "@/lib/ravenol-card";
import type { OilComparison } from "@/lib/catalog-compare";
import {
  IntakeSection, IntakeTotalsBar, JobChips, LitresInput, OilChoiceList, RavenolCardPanel, SegmentedChoice, type OilChoiceItem, type OilChoiceProduct,
  ravenolModelLine, type JobChipItem, type LitresPreset, type SegmentedOption,
} from "@/components/intake";
import { fluidTypeLabels } from "@/components/intake/intake-format";
import { inviteLifetimeWords, whatsappDeepLink } from "@/lib/whatsapp-messages";
import { readIntakeDraft, writeIntakeDraft, clearIntakeDraft } from "@/lib/intake-draft";
import { fetchForScreen, fetchWithTimeout, describeRequestError } from "@/lib/http-timeout";
import { playError, playOrderCreated, setSoundEnabled, soundEnabled } from "@/lib/notification-sound";
import { parseFluidVolumeMl } from "@/lib/fluid-volume";
import { humanModificationLabel } from "@/lib/modification-label";
import { scrubBrand } from "@/lib/brand-scrub";
import { displaySource, displaySourceUrl } from "@/lib/display-source";
import { CATALOG_OIL_API } from "@/lib/ravenol-podbor";
import { AlertTriangle, ArrowLeft, ArrowRight, ArrowRightLeft, Ban, Banknote, CalendarClock, CarFront, Check, ChevronDown, CircleCheck, ClipboardCheck, Clock3, Copy, Droplets, Factory, FileScan, Gauge, Info, KeyRound, ListFilter, ListPlus, LoaderCircle, PackageSearch, Pencil, Phone, RefreshCw, RotateCcw, Search, Send, TimerReset, UserRound, UserRoundSearch, Users, Volume2, VolumeX, Wind, Wrench, X, Zap } from "lucide-react";
import { aspirationText, type Aspiration } from "@/components/aspiration-badge";
import { OilPickerModal } from "@/components/oil-picker-modal";
import Link from "next/link";
import { EXTRA_SERVICES } from "@/lib/extra-services";
import { partKey, splitPartNumbers } from "@/lib/part-key";
import { oilApprovalWarning } from "@/lib/oil-approvals";
import { readViewCache, writeViewCache } from "@/lib/view-cache";
import { latinizeDoubles, normalizePlate } from "@/lib/plate";
import { containerSalePrice } from "@/lib/oil-pricing";
import { canisterSetTotals, cheapestCanisterSet, type CanisterPackOption, type CanisterSet } from "@/lib/canister-pick-plan";
// Наценки склада (бочка/канистра/опт) приходят из bootstrap — тип как у storage.server, без импорта серверного модуля.
type StorageMarkups = { drum: number; canister: number; wholesale: number };
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import type { RavenolVehiclePick } from "@/components/intake/ravenol-vehicle-picker";
import { VehicleChipPicture, VehiclePicture } from "@/components/intake/vehicle-picture";
import { useVehicleImage } from "@/components/intake/use-vehicle-image";
import { LookupDetails, type AiOpinion, type AiOpinionFilter, type FilterSource, type HighMileageAdviceEntry } from "./intake-lookup-details";
import { FilterGrid } from "./intake-filter-grid";
import { FluidServicePick, fluidLiters, fluidPickIssue, fluidsForRequest, type FluidOption, type FluidPick } from "./service-fluids";
import { PartPicker } from "./part-picker";
import { ClientEditDialog, type ClientEditSaved } from "./client-edit-dialog";
import { WhatsappStatusBanner } from "@/components/whatsapp-status-banner";
import { attemptRequestId } from "@/lib/request-id";
import "./manager-clients.css";
// Новый экран приёмки: вид компонентов src/components/intake и раскладка стойки.
import "../intake.css";
import "./intake-page.css";

/**
 * Подборщик RAVENOL (~1000 строк TSX и 600 строк своих стилей) грузится
 * отдельным куском: окно рисуется только по нажатию, а стойкой часто
 * работают с постоянными клиентами, которым он не нужен. Чтобы первое
 * открытие было мгновенным, кусок подтягивается заранее — в простое страницы
 * и при наведении на кнопку (preloadPodborPicker).
 */
const loadPodborPicker = () => import("@/components/intake/ravenol-vehicle-picker").then((module) => module.RavenolVehiclePicker);
const RavenolVehiclePicker = dynamic(loadPodborPicker, { ssr: false });
const preloadPodborPicker = () => { void loadPodborPicker().catch(() => undefined); };

type Mechanic = { id: number; name: string; activeJobs: number; onShift?: boolean };
/** Табель механика глазами менеджера: смена открывается со стойки. */
type ShiftRow = {
  mechanicId: number; name: string; shiftId: number | null; startedAt: string | null; onShift: boolean;
  shift: { jobs: number; vehicles: number; litres: number; earningsTiyn: number } | null;
  today: { jobs: number; vehicles: number; litres: number; earningsTiyn: number };
};
type QueueJob = {
  id: number; code: string; status: string; serviceScope: string; createdAt: string;
  /** Основной платёж заказа с приёмки — услуги приёмки висят на нём, его снятие услуги не отменяет. */
  paymentId?: number | null;
  mechanicName: string; make: string; model: string; plate: string; customerName: string;
  /** Кому отдано задание; null — механика ещё не назначили. */
  mechanicId?: number | null;
  /** Позиции, которые механик ещё не закрыл: двигатель сделан, коробка ждёт. */
  pendingItems?: Array<{ id: number; system: string; expectedVolumeMl?: number; productName?: string }>;
  /** Сколько позиций механик уже закрыл — после половины оставшуюся можно снять со стойки. */
  doneItems?: number;
  /** Фильтры и работы, которые клиент оплатил сверх масла. */
  extraServices?: Array<{ id: string; label: string; group: "filter" | "service"; partSku?: string; partPriceTiyn?: number; paymentId?: number | null; fluidName?: string; fluidVolumeMl?: number; fluidPriceTiyn?: number }>;
};
/** Сегмент клиента по сроку следующей замены. */
type CustomerSegment = "due_soon" | "overdue" | "lost";
type SegmentEntry = {
  customerId: number; name: string; phone: string; vehicleId: number; make: string; model: string; plate: string;
  lastVisitAt: string; dueAt: string; daysOverdue: number; segment: CustomerSegment; lastOutreachAt: string | null; hasCabinet: boolean; message: string;
};
type SegmentsReport = { generatedAt: string; counts: Record<CustomerSegment, number> & { active: number }; entries: SegmentEntry[]; whatsappConnected: boolean; queue?: { queued: number; sentToday: number; failedToday: number; lastSentAt: string | null } };
const SEGMENT_LABEL: Record<CustomerSegment, string> = { due_soon: "Скоро замена", overdue: "Опаздывают", lost: "Потеряны" };
const SEGMENT_HINT: Record<CustomerSegment, string> = {
  due_soon: "Срок замены в ближайшие 14 дней — напомнить и записать.",
  overdue: "Срок прошёл меньше 60 дней назад — одно сообщение возвращает большинство.",
  lost: "Просрочка больше 60 дней и визитов не было — позвать обратно.",
};
/** Рекомендация механика по закрытой работе — из чек-листа осмотра. */
type Recommendation = {
  jobId: number; jobCode: string; completedAt: string; customerId: number; customerName: string; phone: string;
  vehicleId: number; make: string; model: string; plate: string; mechanicName: string;
  items: Array<{ key: string; state: "ok" | "attention" | "critical"; note: string }>;
};
/** Позиция склада запчастей, которой закрывается услуга «замена фильтра». */
type WarehousePartOption = { id: number; sku: string; name: string; category: string; quantity: number; salePriceTiyn: number };
/** Ответ сверки подобранных артикулов со складом. */
type PartMatches = { matches: Record<string, WarehousePartOption[]>; catalog: WarehousePartOption[] };
/** Услуга группы «фильтр» → категория фильтра в подборе. */
const FILTER_SERVICE_CATEGORY: Record<string, "oil" | "air" | "cabin" | "transmission"> = {
  "oil-filter": "oil", "air-filter": "air", "cabin-filter": "cabin", "transmission-filter": "transmission",
};
/** Короткие подписи услуг для чипов «Что делаем»: полное название — во всплывающей подсказке. */
const SERVICE_CHIP_LABEL: Record<string, string> = {
  "oil-filter": "Масляный фильтр", "air-filter": "Воздушный фильтр", "cabin-filter": "Салонный фильтр", "transmission-filter": "Фильтр коробки",
  coolant: "Антифриз", "brake-fluid": "Тормозная жидкость", "power-steering": "Жидкость ГУР", "engine-flush": "Промывка двигателя",
  "ac-service": "Кондиционер", wipers: "Щётки", "spark-plugs": "Свечи", diagnostics: "Диагностика ходовой",
};
type Product = { id: number; name: string; viscosity: string; approvals: string; pricePerLiterTiyn: number; containerId: number | null; containerCode: string | null; remainingMl: number | null;
  /** Автобочка открыта или запечатана; сколько ещё тары этого масла лежит на складе. */
  containerStatus?: "open" | "sealed" | null; openDrums?: number; sealedDrums?: number; canisters?: number;
  /** Цена клиенту за литр: закупка плюс наценка, которую задал владелец. */
  salePricePerLiterTiyn?: number; costPerLiterTiyn?: number; priceBasis?: "manual" | "markup" | "catalog"; appliedMarkupPercent?: number | null;
  /** Цена литра из канистры, если канистры этого масла есть на складе. */
  canisterPricePerLiterTiyn?: number | null; drumContainerPricePerLiterTiyn?: number | null;
  /** Цена литра для клиента СТО-партнёра — по опту (закупка автобочки / канистры, 0 % по умолчанию). */
  workshopPricePerLiterTiyn?: number | null; workshopCanisterPricePerLiterTiyn?: number | null;
  /** Канистры по фасовкам: объём, сколько штук и цена литра — в списке масел цена канистры целиком. */
  canisterPacks?: Array<{ nominalMl: number; count: number; pricePerLiterTiyn: number }> };
type Vehicle = { id: number; vin: string; plate: string; make: string; model: string; year: number | null; color: string; mileageKm: number; estimatedDailyKm: number; engineDisplacementCc?: string | number; enginePowerKw?: string | number; engineCode?: string; bodyCode?: string; trim?: string; series?: string; driveType?: string; fuelType?: "gasoline" | "diesel" | ""; lastVisit?: LastVisit | null; /** Откуда данные машины: техпаспорт файлом, вручную с бумажного, со слов. */ documentStatus?: "none" | "manual" | "file" };
/** СТО-партнёр: клиенты с контрактными моторами и нашим обкаточным маслом. */
type WorkshopBuyer = { id: number; name: string; active: boolean | number; markupPercent?: number | null };
/** Машина за другой карточкой — стойке показывают, чья, и дают два выхода. */
type ConflictVehicle = { vehicleId: number; plate: string; vin: string; ownerCustomerId: number; ownerName: string; ownerPhoneMasked: string; ownerWorkshopName: string | null };
/** Откуда данные машины: файл техпаспорта, переписано вручную с бумажного, со слов клиента. */
type DocumentMode = "file" | "manual" | "none";
type LastVisitItem = { system: "engine" | "transmission"; productId: number; productName: string; viscosity: string; volumeMl: number; variantCode: string };
type LastVisit = { jobCode: string; completedAt: string; mileageKm: number; mechanicName: string; serviceScope: "engine" | "transmission" | "both" | "filters"; nextServiceKm: number | null; items: LastVisitItem[] };
type Booking = { id: number; customerId: number; vehicleId: number | null; scheduledAt: string; note: string; status: string; customerName?: string; phone?: string; make?: string; model?: string; plate?: string };
/** Раздел «Клиенты»: строка результата поиска и раскрытая карточка. */
type ClientHit = { id: number; name: string; phone: string; plates: string[]; vehicles: number; lastVisitAt: string | null };
type ClientVisit = {
  id: string; code: string; status: string; date: string | null; scope: string; scopeLabel: string;
  mileageKm: number; mechanicName: string; amountTiyn: number | null;
  /** Номер работы и сколько по ней уже вернули — для кнопки «Возврат» в карточке. */
  jobId?: number; refundedTiyn?: number;
  /** Рекомендации механика из чек-листа осмотра. */
  recommendations?: Array<{ key: string; state: "ok" | "attention" | "critical"; note: string }>;
  recommendationOutcome?: "offered" | "declined" | "booked" | null;
  items: Array<{ system: "engine" | "transmission"; systemLabel: string; productId?: number | null; productName: string; viscosity: string; volumeMl: number; nextServiceKm: number | null }>;
  filters: Array<{ category: string; partNumber: string }>;
  extras: string[];
};
type ClientVehicleCard = { id: number; vin: string; plate: string; make: string; model: string; year: number | null; color: string; mileageKm: number; visits: ClientVisit[] };
type ClientCard = { id: number; name: string; phone: string; hasCabinet: boolean; cabinetLogin: string; iinTail: string; vehicles: ClientVehicleCard[] };
type FluidSpec = { system?: "engine" | "transmission"; component: string; variantCode?: string; transmissionType?: "manual" | "automatic"; viscosity: string; approvals: string[]; capacity: string; source?: string; sourceUrl?: string; serviceInterval?: string; note?: string; referenceProducts?: Array<{ name: string; standards: string[] }>;
  /** «third_party» — не руководство производителя, а сторонние каталоги: подпись «по сторонним каталогам, подтвердить». */
  verification?: "third_party" };
type CatalogMatch = { id: number; name?: string; component: string; variantCode?: string; confidence: "confirmed" | "viscosity_only"; meetsRequirement?: boolean; reason?: string };
type OilFilter = { partNumber: string; url: string; source: string; confidence: "exact" | "catalog"; evidence?: { by: string; at: string; fits: string; basis: string; note?: string } };
type ServiceFilters = Record<"oil" | "air" | "fuel" | "cabin" | "transmission", OilFilter[]>;
type ServiceFilterNotes = Record<keyof ServiceFilters, string[]>;
type DecodedVehicleSignals = { trim?: string; series?: string; driveType?: string; fuelType?: "gasoline" | "diesel" };
type PowertrainInfo = { powertrain: "electric" | "hybrid" | "ice" | "unknown"; reason: string };
type ChinaEngineOption = { key: string; code: string; cc: number; kw: number; fuel: string; fuelLabel: string; family: string; years: string; model: string; modelCn: string; modelYears: string; globalSibling: string; chinaOnly: boolean; selected: boolean };
type Lookup = { applications: Array<{ make: string; model: string; engineCode: string; bodyCode: string; filters: ServiceFilters }>; applicationSelection?: { confidence: "exact" | "catalog" | "insufficient"; reason: string; considered: number }; identitySignals?: { engineCodes: string[]; bodyCodes: string[]; confidence: "exact" | "insufficient" }; vehicle: null | { make: string; model: string; modelYear: string; trim: string; series: string; driveType: string; fuelType: string; engineDisplacementCc: string; enginePowerKw: string }; assembly?: null | { country: string; plant: string; wmi: string; make: string | null; note: string }; chinaModel?: null | { status: "selected" | "choose" | "none"; note: string; options: ChinaEngineOption[] }; aiOpinion?: AiOpinion | null; oilFilters: OilFilter[]; serviceFilters: ServiceFilters; serviceFilterNotes?: ServiceFilterNotes; oilSpecifications: FluidSpec[]; catalogMatches: CatalogMatch[]; sources?: { filters?: FilterSource[] } };
/**
 * Мотор по японскому номеру кузова (таблица jdm-body-engine на сервере):
 * «Мотор по кузову H57A: 4A31». Приходит в ответе подбора по VIN/FRAME, когда
 * каталог модификаций машину не знает, а кузов однозначно называет мотор.
 */
type FrameEngine = { body: string; engineCode: string; make: string; model: string; models: string; label: string; source: string; sourceUrl: string };
type LookupWithFrame = Lookup & { frameEngine?: FrameEngine | null };
type RavenolCandidate = { id: string; label: string; make: string; model: string; type: string; yearFrom: number | null; yearTo: number | null; score: number };
type RavenolSelectionContext = {
  vin: string;
  make: string;
  model: string;
  year: string;
  bodyCodes: string[];
  engineCodes: string[];
  engineDisplacementCc: string;
  enginePowerKw: string;
  fuelType?: "gasoline" | "diesel";
};
type ManagerForm = { customerId: number | null; vehicleId: number | null; name: string; phone: string; vin: string; plate: string; make: string; model: string; year: string; color: string; engineDisplacementCc: string; enginePowerKw: string; initialMileageKm: string; estimatedDailyKm: string };
type IntakeAssignedItem = {
  productName: string;
  containerCode: string;
  expectedVolumeMl: number;
  selectionConfidence: "confirmed" | "manual";
  volumeVerified: boolean;
  manualVolumeOverride: boolean;
  verificationWarnings: string[];
};
type IntakeResult = {
  jobCode: string;
  mechanicName: string;
  token: string;
  qrDataUrl: string;
  clientAccessUrl: string;
  assignedItems: IntakeAssignedItem[];
  verificationWarnings: string[];
  customerPhone?: string;
  clientMessage?: string;
  whatsapp?: { channel: "wappi" | "manual"; sent: boolean; error?: string; queued?: boolean; outboxId?: number };
};
type PassportFields = Record<PassportFieldName, string>;
type PassportFieldReports = Record<PassportFieldName, PassportFieldReport>;
/**
 * Что известно о качестве разбора. Раньше на экран уходило одно число, и оно
 * было выдумкой: «есть VIN — 99». Менеджер видел 99 % и не проверял ничего,
 * хотя VIN мог быть собран из кириллических двойников. Теперь по каждому полю
 * известно, насколько ему верят и откуда оно взялось, а сомнительные поля
 * прямо просят на себя посмотреть.
 */
type PassportReview = {
  fields: PassportFieldReports | null;
  needsReview: PassportFieldName[];
  warnings: string[];
  /** Поля, которые правила не дочитали и за которые ответил ИИ. */
  aiFilled: PassportFieldName[];
};
type ServerPdfPassportResult = {
  hash: string;
  parsed: PassportFields;
  confidence: number;
  fieldsFound: boolean;
  pageCount: number;
  source: string;
  fields?: PassportFieldReports;
  needsReview?: PassportFieldName[];
  warnings?: string[];
  ai?: { available: boolean; used: boolean; filled: PassportFieldName[] };
};
/** Разбор техпаспорта, запомненный по хэшу файла: тот же файл не гоняем через OCR дважды. */
type PassportParse = { parsed: PassportFields; confidence: number; name: string; status: string; review?: PassportReview };
type RavenolNarrowing = { narrowed: boolean; total: number; droppedByYear: number; droppedByDisplacement: number };
/** По каким данным машины идёт поиск RAVENOL: марка, модель, год и класс объёма (сотни см³). */
type RavenolTarget = { make: string; model: string; year: string; ccClass: string };
/** Масло каталога со сравнением против требования машины — строка нового списка выбора. */
export type ProductOilChoice = OilChoice<Product>;
/**
 * Что менеджер выбрал сам — это сильнее любого автоподбора.
 *
 * Подбор по VIN и RAVENOL отвечают порознь и не по разу: первый ответ ставил
 * масло, второй молча ставил своё поверх того, что менеджер уже выбрал руками,
 * смена коробки сбрасывала вписанный литраж. Флаги снимаются только сменой
 * машины или клиента — правка года или модели выбор не трогает.
 */
type ManualChoice = {
  engineProduct: boolean;
  engineVolume: boolean;
  transmissionProduct: boolean;
  transmissionVolume: boolean;
  /** Выбранная руками коробка — узнаётся в новом списке спецификаций по компоненту и коду. */
  transmissionSpec: { component: string; variantCode: string; index: number } | null;
  /**
   * Менеджер нажал «Другая / не знаю». Без отдельного признака это было то же
   * самое, что «не выбирали»: следующий ответ подбора или RAVENOL снова ставил
   * единственную коробку из справочника, и в заказ уезжали её код и литраж.
   */
  transmissionOther: boolean;
};
const NO_MANUAL_CHOICE: ManualChoice = { engineProduct: false, engineVolume: false, transmissionProduct: false, transmissionVolume: false, transmissionSpec: null, transmissionOther: false };
/** Ответ RAVENOL recommend: жидкости, фильтры и карточка машины. */
type RavenolRecommendation = Pick<Lookup, "oilSpecifications" | "catalogMatches"> & {
  serviceFilters?: Partial<ServiceFilters>;
  serviceFilterNotes?: ServiceFilterNotes;
  filterSources?: FilterSource[];
};
/**
 * Что кладётся в черновик рядом с формой.
 *
 * Раньше черновик хранил только поля формы. Менеджер уходил к владельцу за
 * остатками, возвращался — и видел пустую плашку «Загрузить техпаспорт»:
 * отметки о документе в черновике не было, а без неё сервер отказывал в
 * приёмке. Подбор, выбранное масло и сумма пропадали там же, и кнопка оплаты
 * оставалась серой. Сам файл сюда положить нельзя — File не сериализуется, —
 * поэтому хранится результат разбора и контрольный хэш: этого хватает, чтобы
 * заново PDF не грузить.
 */
type IntakeExtras = {
  document: { hash: string; name: string; confidence: number; confirmation?: number } | null;
  withoutDocument: boolean;
  documentMode?: DocumentMode;
  workshopId?: string;
  breakIn?: boolean;
  oilOnWorkshopAccount?: boolean;
  /** Масло для СТО без цены: id СТО (пусто — отметка снята). */
  stoNoChargeWorkshopId?: string;
  passportStatus: string;
  passportFileName: string;
  passportCache: Record<string, PassportParse>;
  lookup: Lookup | null;
  decodedVehicleSignals: DecodedVehicleSignals;
  powertrain: PowertrainInfo | null;
  engineAspiration: Aspiration | null;
  highMileageAdvice: HighMileageAdviceEntry[];
  highMileageMatches: Array<CatalogMatch & { viscosity?: string; pricePerLiterTiyn?: number }>;
  ravenolTypeId: string;
  ravenolCandidates: RavenolCandidate[];
  ravenolAllCandidates: RavenolCandidate[];
  ravenolNarrowing: RavenolNarrowing | null;
  transmissionVariant: string;
  /** Позиция выбранной коробки в списке спецификаций: коды модификаций повторяются. */
  transmissionSpecIndex?: number;
  engineProductId: number;
  transmissionProductId: number;
  engineVolumeMl: number;
  transmissionVolumeMl: number;
  /**
   * Что менеджер выбрал руками: масло, литраж, коробку. Без этого после
   * возврата со склада второй проход RAVENOL снова затирал выбор подбором.
   * Старые черновики несли здесь «редактируемость» поля и уверенность
   * подбора — теперь поле литража открыто всегда, а уверенность считается
   * на лету, поэтому те поля просто не читаются.
   */
  manualChoice?: ManualChoice;
  /** Карточка RAVENOL без картинки машины: картинка тяжёлая, а черновик пишется на каждое нажатие. */
  ravenolCard?: RavenolVehicleCard | null;
  volumeOverrideReason: string;
  priceOverrideReason?: string;
  warrantyForJobCode: string;
  /**
   * Назначенный механик. Единственная потеря, которую менеджер не видел
   * глазами: после возврата с чужой страницы выбор обнулялся, стойка молча
   * подставляла первого в списке, и задание уезжало не тому человеку.
   */
  amountKzt: number;
  paymentMethod: "kaspi" | "transfer" | "cash" | "card" | "other";
  paymentReference: string;
  /**
   * Услуги сверх масла, фильтры под них, правки цен работ и вид тары. Без
   * них восстановленный черновик открывался с суммой «за фильтр», но без
   * фильтра в задании — деталь не списывалась, механик её не видел.
   */
  extraServiceIds?: string[];
  extraParts?: Record<string, number>;
  extraFluids?: Record<string, FluidPick>;
  extraServicePriceOverride?: Record<string, number>;
  engineContainerKind?: "drum" | "canister";
  transmissionContainerKind?: "drum" | "canister";
  amountEditedByHand?: boolean;
  /**
   * Выбор в подборщике RAVENOL. Без него после F5 карточка из подборщика
   * возвращалась обычной карточкой автоподбора: пропадала пометка, первое же
   * нажатие в поле «Год» снимало карточку, а «Подобрать заново» давало Oil
   * Finder молча поставить свою модификацию.
   */
  podbor?: PodborPickState | null;
  /**
   * Код мотора, коды кузова и топливо из каталога (подборщик, справочник КНР):
   * без них подбор фильтров после F5 шёл без кода 2AR-FE.
   */
  catalogCodes?: { engineCode: string; bodyCodes: string[]; fuelType?: "gasoline" | "diesel" };
};

/**
 * Что выбрано в подборщике RAVENOL: модификация (по ней узнаём, что карточка
 * справа всё ещё та самая), годы её выпуска — подсказка к пустому полю «Год»,
 * подпись для заметки, ключ «марка|модель» — по нему техпаспорт и VIN
 * проверяются на «та же машина», и объём, который подборщик сам вписал в
 * поле, — его можно заменить при смене модификации или снять при смене модели.
 */
type PodborPickState = { typeId: string; years: string; label: string; vehicleKey: string | null; filledCc: string };

/**
 * Чем сервис принимает деньги: Kaspi QR, наличные и POS-терминал.
 *
 * Раньше в списке висели ещё «перевод на карту» и «другое» — менеджер выбирал
 * наугад, а у владельца выручка размазывалась по способам, которых в сервисе
 * нет. Старые значения остаются в разборе: по ним уже есть записи в истории.
 */
export const paymentMethodLabels: Record<string, string> = {
  kaspi: "Kaspi QR",
  cash: "Наличные",
  card: "POS-терминал",
  transfer: "Перевод (архив)",
  other: "Другое (архив)",
};
/** Способы оплаты в полосе итога — только те, что есть в сервисе; архивные остаются в истории. */
const PAYMENT_CHOICES = (["kaspi", "cash", "card"] as const).map((key) => ({ key, label: paymentMethodLabels[key] }));

const emptyForm: ManagerForm = { customerId: null, vehicleId: null, name: "", phone: "", vin: "", plate: "", make: "", model: "", year: "", color: "", engineDisplacementCc: "", enginePowerKw: "", initialMileageKm: "", estimatedDailyKm: "" };

/**
 * Сколько браузер ждёт подбор и оформление заказа.
 *
 * Обычная ступень — 35 секунд, но у этих трёх маршрутов собственный потолок
 * 45 секунд. Браузер обязан ждать дольше сервера: иначе вместо понятного
 * ответа «каталоги не успели» менеджер получает обрыв связи на ровном месте.
 */
// Браузер ждёт дольше, чем работает сервер: у разбора документа свой срок в
// 42 секунды, у подбора — 34, и оба обязаны успеть ответить раньше, чем экран
// бросит ждать. Прежде сроки совпадали, и тяжёлое фото доходило до конца ровно
// тогда, когда ответ уже некому было принять.
const HEAVY_REQUEST_TIMEOUT_MS = 55_000;

/**
 * Пауза между последним нажатием клавиши и записью черновика.
 *
 * В черновик уходит вся приёмка целиком — подбор по каталогам, сотни
 * модификаций RAVENOL, распознанные техпаспорта, — а sessionStorage.setItem
 * держит главный поток. Запись на каждый символ в VIN или телефоне тормозила
 * ввод на стойке сразу после успешного подбора.
 */
const DRAFT_WRITE_DELAY_MS = 600;

/**
 * Экран созданного заказа — QR механику, код задания и личная ссылка клиента —
 * жил только в памяти страницы, а черновик приёмки к этому моменту уже стёрт.
 * Менеджер уходил к владельцу посмотреть остаток бочки, возвращался — и экрана
 * нет: ни QR, ни ссылки, ни кода. Достать их заново можно было только
 * перевыпуском токена, а он убивает QR, который клиенту уже показали.
 * Поэтому последний оформленный заказ короткое время лежит в хранилище вкладки.
 */
const LAST_RESULT_KEY = "nnn-manager-last-result";
const LAST_RESULT_MAX_AGE_MS = 60 * 60_000;

function readLastResult(): IntakeResult | null {
  try {
    const raw = window.sessionStorage.getItem(LAST_RESULT_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as { savedAt?: number; result?: IntakeResult };
    if (!saved?.result || Date.now() - Number(saved.savedAt) > LAST_RESULT_MAX_AGE_MS) {
      window.sessionStorage.removeItem(LAST_RESULT_KEY);
      return null;
    }
    return saved.result;
  } catch {
    return null;
  }
}

function writeLastResult(result: IntakeResult | null): void {
  try {
    if (!result) { window.sessionStorage.removeItem(LAST_RESULT_KEY); return; }
    window.sessionStorage.setItem(LAST_RESULT_KEY, JSON.stringify({ savedAt: Date.now(), result }));
  } catch {
    // Приватный режим или переполненное хранилище: заказ уже создан и виден в
    // очереди, экран просто не переживёт перехода на другую страницу.
  }
}

/** VIN в том виде, в каком его сравнивают между собой: без дефисов и пробелов, заглавными. */
const normalizedVin = (value: string) => value.replace(/[^A-Z0-9]/gi, "").toUpperCase();

function countLabel(value: number, one: string, few: string, many: string) {
  const lastTwo = Math.abs(value) % 100;
  const last = lastTwo % 10;
  return lastTwo >= 11 && lastTwo <= 14 ? many : last === 1 ? one : last >= 2 && last <= 4 ? few : many;
}

async function sha256(file: File) {
  if (!globalThis.crypto?.subtle) throw new Error("secure-hash-unavailable");
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const EMPTY_PASSPORT_REVIEW: PassportReview = { fields: null, needsReview: [], warnings: [], aiFilled: [] };

/**
 * Прочтение документа запасным путём — прямо в браузере менеджера.
 *
 * Отдаётся не только черновик значений, но и то, что разбор знает о документе:
 * его образец и способ находки каждого поля. Раньше здесь оставались одни
 * строки, и проверки правдоподобия судили о поле по форме значения. По форме
 * короткий номер кузова японской машины неотличим от серии свидетельства, и
 * поле VIN обнулялось у каждой такой машины — а без VIN приёмка не запускала
 * подбор расходников вовсе.
 */
function passportReading(text: string) {
  const parse = parseTechPassport(text);
  return { draft: parse.values as Partial<Record<PassportFieldName, string>>, context: passportSourceContext(parse) };
}

const passportOrigins = (origin: "text" | "ocr") => Object.fromEntries(
  PASSPORT_FIELD_NAMES.map((name) => [name, origin]),
) as Record<PassportFieldName, "text" | "ocr">;

/**
 * Что написать менеджеру над загруженным документом.
 *
 * Здесь стоял процент уверенности, и он сбивал с толку сильнее, чем помогал.
 * Полоса загрузки доходила до ста, следом появлялась надпись «распознан 87 %»,
 * и владелец читал её как «тринадцать процентов документа потеряли» — хотя
 * прочитано было всё, а восемьдесят семь означали лишь, что марку и модель
 * сверять не с чем по устройству документа. Процент — внутренняя мера, по ней
 * решает сама CRM. Человеку нужно другое: проверять что-то руками или нет.
 */
function passportHeadline(
  document: { confidence: number },
  review: PassportReview,
): string {
  const doubtful = review.needsReview.filter((name) => review.fields?.[name]?.value);
  const missing = review.needsReview.filter((name) => !review.fields?.[name]?.value);
  if (!review.needsReview.length) return "Техпаспорт распознан — все поля прочитаны";
  const names = [...doubtful, ...missing].slice(0, 3).map((name) => PASSPORT_FIELD_LABEL[name]).join(", ");
  return missing.length && !doubtful.length
    ? `Техпаспорт прочитан, в документе нет: ${names} — впишите руками`
    : `Техпаспорт прочитан — проверьте: ${names}`;
}

/**
 * Насколько документ подтверждает саму машину — это другой вопрос, чем
 * «насколько полно прочитан документ». В журнале владельца отметка
 * «подтверждено документом» ставится по этому числу, и тянуть его вниз из-за
 * непрочитанного цвета неправильно: свидетельство с сошедшимся по контрольному
 * разряду VIN подтверждает машину, даже если остальное разобралось наполовину.
 * Поэтому за нижнюю границу берётся уверенность в VIN.
 */
function documentConfirmation(review: PassportReview, overall: number) {
  return Math.max(overall, review.fields?.vin.confidence ?? 0);
}

/**
 * Читает документ на сервере. Туда уходит и PDF, и фотография: на сервере
 * есть время на нормальное распознавание, а телефон менеджера на кассе занят
 * другим. Если сервер это не умеет или не отвечает, остаётся прежний путь —
 * распознавание прямо в браузере.
 */
async function parseDocumentOnServer(file: File): Promise<{ result: ServerPdfPassportResult | null; warning: string; code: string }> {
  try {
    const body = new FormData();
    body.set("document", file, file.name);
    const response = await fetchWithTimeout("/api/manager/tech-passport", { method: "POST", body }, HEAVY_REQUEST_TIMEOUT_MS);
    const payload = await response.json() as ServerPdfPassportResult & { error?: string; code?: string };
    if (!response.ok) return { result: null, warning: payload.error ?? "Серверное чтение документа недоступно", code: payload.code ?? "" };
    return { result: payload, warning: "", code: "" };
  } catch {
    // The browser OCR path remains available when a connection is interrupted.
    return { result: null, warning: "Не удалось связаться с сервером: используем резервное распознавание на устройстве", code: "OFFLINE" };
  }
}

async function extractPdf(file: File) {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const pdf = await task.promise;
  const pageCount = Math.min(pdf.numPages, 2);
  const pages: Blob[] = [];
  const textPages: string[] = [];
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    textPages.push(content.items.map((item) => "str" in item ? item.str : "").join(" "));
    const viewport = page.getViewport({ scale: 2.25 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
    const canvasContext = canvas.getContext("2d", { alpha: false });
    if (!canvasContext) throw new Error("Не удалось подготовить PDF");
    await page.render({ canvas, canvasContext, viewport }).promise;
    const image = await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PDF render failed")), "image/png", 1));
    pages.push(image);
    page.cleanup();
  }
  await pdf.cleanup(); await task.destroy();
  return { text: textPages.join("\n"), pages };
}

const requiresManualServiceVolume = (specification?: FluidSpec) => Boolean(specification && (
  /сухая заправка/i.test(specification.capacity)
  || (specification.system === "transmission" && /\d+(?:[.,]\d+)?\s*[-–—]\s*\d+(?:[.,]\d+)?/i.test(specification.capacity))
));

/**
 * Полный объём агрегата из строки вместимости: «3,5 л при частичной замене
 * (7,5 л полный объём)». Норматив по умолчанию — частичная замена, это
 * штатная процедура, но сервис, который сливает всё, должен видеть вторую
 * цифру и подставлять её одним нажатием, а не считать по памяти.
 */
const fullFillVolumeMl = (specification?: FluidSpec) => {
  const capacity = specification?.capacity ?? "";
  const match = capacity.replace(",", ".").match(/(\d+(?:\.\d+)?)\s*л\s*полный\s+объ[её]м/i);
  return match ? Math.round(Number(match[1]) * 1000) : 0;
};

const serviceVolumeMl = (specification?: FluidSpec) => specification && !requiresManualServiceVolume(specification) ? parseFluidVolumeMl(specification.capacity) : 0;

/**
 * Литраж по умолчанию: сервисная заправка из карточки RAVENOL, иначе из
 * справочника подбора. Подставляется, только пока менеджер литраж не трогал;
 * «сухая заправка» и диапазоны не подставляются — это полная ёмкость.
 */
const autoServiceVolumeMl = (system: IntakeOilSystem, specification: FluidSpec | undefined, card: RavenolVehicleCard | null) =>
  cardServiceFillMl(cardUnitFor(card, system, specification)) || serviceVolumeMl(specification);

function preferredCatalogMatch(matches: CatalogMatch[], products: Product[] = []) {
  const tier = matches.some((item) => item.confidence === "confirmed")
    ? matches.filter((item) => item.confidence === "confirmed")
    : matches.filter((item) => item.confidence === "viscosity_only");
  const stockedIds = new Set(products.filter((product) => product.containerId && (product.remainingMl ?? 0) > 0).map((product) => product.id));
  const stocked = tier.filter((item) => stockedIds.has(item.id));
  // Среди «по вязкости» вперёд идут масла, чей производитель заявляет соответствие требованию.
  const candidates = [...(stocked.length ? stocked : tier)].sort((left, right) => Number(Boolean(right.meetsRequirement)) - Number(Boolean(left.meetsRequirement)));
  return candidates.find((item) => /^United Oil\b/i.test(item.name ?? "")) ?? candidates[0];
}

function fluidSystem(specification: FluidSpec) {
  if (specification.system) return specification.system;
  return /короб|transmission|transaxle|atf|cvt|dct/i.test(specification.component) ? "transmission" : "engine";
}

function complementFluidSelection(current: Lookup | null, incoming: Pick<Lookup, "oilSpecifications" | "catalogMatches">) {
  if (!current?.oilSpecifications.length) return incoming;
  const occupied = new Set(current.oilSpecifications.map(fluidSystem));
  const additions = incoming.oilSpecifications.filter((specification) => !occupied.has(fluidSystem(specification)));
  const oilSpecifications = [...current.oilSpecifications, ...additions];
  const allowedComponents = new Set(oilSpecifications.map((specification) => `${specification.component}|${specification.variantCode ?? ""}`));
  const catalogMatches = [...current.catalogMatches, ...incoming.catalogMatches]
    .filter((match) => allowedComponents.has(`${match.component}|${match.variantCode ?? ""}`))
    .filter((match, index, all) => all.findIndex((item) => item.id === match.id && item.component === match.component && item.variantCode === match.variantCode) === index);
  return { oilSpecifications, catalogMatches };
}

const emptyLookup = (): Lookup => ({ applications: [], vehicle: null, oilFilters: [], serviceFilters: { oil: [], air: [], fuel: [], cabin: [], transmission: [] }, oilSpecifications: [], catalogMatches: [] });

/** Фильтры и заметки RAVENOL поверх подбора: списки складываются, точные артикулы — первыми. */
function withRavenolFilters(base: Lookup, ravenol: RavenolRecommendation | null): Lookup {
  if (!ravenol?.serviceFilters) return ravenol?.serviceFilterNotes ? { ...base, serviceFilterNotes: mergeFilterNotes(base.serviceFilterNotes, ravenol.serviceFilterNotes) } : base;
  const incoming = ravenol.serviceFilters;
  const serviceFilters = Object.fromEntries((Object.keys(base.serviceFilters) as Array<keyof ServiceFilters>).map((category) => [
    category,
    mergeFilterLists(base.serviceFilters[category] ?? [], incoming[category] ?? []),
  ])) as ServiceFilters;
  return {
    ...base,
    serviceFilters,
    oilFilters: serviceFilters.oil,
    // Заметки складываются, а не заменяются: справочник модификаций знает про
    // Life-Time, а подбор по машине — сменный ли у коробки фильтр.
    serviceFilterNotes: mergeFilterNotes(base.serviceFilterNotes, ravenol.serviceFilterNotes),
    sources: { ...base.sources, filters: ravenol.filterSources ?? base.sources?.filters },
  };
}

/**
 * Подбор по машине и RAVENOL идут параллельно, и кто ответит первым, заранее
 * неизвестно. Итог обязан быть одним при любом порядке: спецификации подбора
 * главнее, RAVENOL добавляет узлы, которых подбор не знает, фильтры
 * складываются.
 */
function withRavenol(base: Lookup, ravenol: RavenolRecommendation | null): Lookup {
  if (!ravenol) return base;
  return withRavenolFilters({ ...base, ...fluidsWithRavenol(base, ravenol) }, ravenol);
}

/** Только жидкости: спецификации подбора плюс узлы, которых он не знает, из RAVENOL. */
function fluidsWithRavenol(base: Lookup | null, ravenol: RavenolRecommendation): Pick<Lookup, "oilSpecifications" | "catalogMatches"> {
  const merged = complementFluidSelection(base, ravenol);
  return { oilSpecifications: merged.oilSpecifications, catalogMatches: merged.catalogMatches };
}

/**
 * Подпись источника фильтров под карточками.
 *
 * Раньше состояний было два: «найдено» и «проверено», а «недоступен»
 * определялся поиском этого слова в заметке. Источник, оборвавшийся на сети,
 * заметку с таким словом писал не всегда — и обрыв показывался менеджеру как
 * «проверено». На боевом сервере это выглядело так: двенадцать источников
 * «проверено» и ни одного артикула, хотя половина из них просто не ответила.
 * Разделять важно: «нет позиций» значит искать больше негде, «не ответил» —
 * что стоит повторить подбор.
 */
/**
 * Какой артикул показать крупно.
 *
 * Раньше брался первый в списке — то есть первый по порядку источников. У Kia
 * Sportage наверху оказывался артикул с пометкой «кандидат, сверьте по OEM»,
 * хотя ниже в том же списке лежала позиция с точной применимостью. Приёмщик
 * видел предупреждение там, где данные были.
 *
 * Порядок выбора: точная применимость от SCT, затем любая точная, и только
 * потом первый попавшийся.
 */
/**
 * Слить два списка артикулов по одной категории.
 *
 * Подбор по VIN и справочник RAVENOL отвечают порознь, и раньше второй
 * забирал категорию целиком по единственному признаку «список не пуст».
 * Выходило так: по VIN масляный фильтр найден точно, а справочник — по модели,
 * и на экране точный артикул сменялся приблизительным с жёлтым значком. Теперь
 * списки объединяются, точные идут первыми, повторы по номеру убираются.
 */
function mergeFilterLists<T extends { partNumber: string; confidence: string }>(left: T[], right: T[]): T[] {
  const all = [...(left ?? []), ...(right ?? [])];
  const exact = all.filter((item) => item.confidence === "exact");
  const rest = all.filter((item) => item.confidence !== "exact");
  const seen = new Set<string>();
  return [...exact, ...rest].filter((item) => {
    const key = `${item.partNumber}`.trim().toUpperCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Свести заметки по категориям из двух ответов, не потеряв ни одной.
 *
 * Про один и тот же фильтр знают разные источники: подбор по машине говорит,
 * какой у коробки фильтр — сменный, несъёмный или его нет по конструкции, а
 * справочник модификаций добавляет своё, вроде несменного Life-Time. Повторы
 * убираются, порядок сохраняется.
 */
function mergeFilterNotes(
  current: ServiceFilterNotes | undefined,
  incoming: ServiceFilterNotes | undefined,
): ServiceFilterNotes | undefined {
  if (!current) return incoming;
  if (!incoming) return current;
  const categories = [...new Set([...Object.keys(current), ...Object.keys(incoming)])] as Array<keyof ServiceFilterNotes>;
  return Object.fromEntries(categories.map((category) => [
    category,
    [...new Set([...(current[category] ?? []), ...(incoming[category] ?? [])])],
  ])) as ServiceFilterNotes;
}

/** Короткое имя каталога: приёмщик читает «SCT», а не «SCT Germany Catalogue · модификация…». */
function shortCatalogName(source: string): string {
  // Источник приходит с сервера строкой; имя внешнего каталога масел на экран не идёт.
  const head = displaySource(source.split(" · ")[0] ?? source);
  const known = ["SCT", "MANN", "WIX", "LYNX", "Asakashi", "AZUMI", "JDA", "Sakura", "RockAuto", "Hengst", "MAHLE"];
  return known.find((name) => head.toUpperCase().includes(name.toUpperCase())) ?? head;
}


/** Ключ памяти вкладки для состава механиков — чтобы перезагрузка не показывала пустой цех. */
const MECHANICS_CACHE_KEY = "manager:mechanics";
/**
 * Последний удачный каталог масел — в localStorage на сутки. Загрузка стойки
 * тяжёлая (цены, наценки, тара), и когда она срывалась по таймауту, каталог
 * оставался пустым: менеджер открывал «Выбрать масло» и видел «Ничего не
 * найдено». Каталог меняется редко — показать вчерашний список и тихо
 * обновить честнее, чем пустой экран. Цены в заказе всё равно считает сервер.
 */
const PRODUCTS_CACHE_KEY = "nnn:manager:products";
const PRODUCTS_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;
function readProductsCache<T>(): T[] {
  try {
    const raw = window.localStorage.getItem(PRODUCTS_CACHE_KEY);
    if (!raw) return [];
    const entry = JSON.parse(raw) as { savedAt: number; products: T[] };
    return Date.now() - Number(entry.savedAt) < PRODUCTS_CACHE_MAX_AGE_MS && Array.isArray(entry.products) ? entry.products : [];
  } catch { return []; }
}
function writeProductsCache(products: unknown[]) {
  if (!products.length) return;
  try { window.localStorage.setItem(PRODUCTS_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), products })); } catch { /* приватный режим — живём без кэша */ }
}

export default function ManagerPage() {
  const actionDialog = useActionDialog();
  const [workspaceView, setWorkspaceView] = useState<"intake" | "operations" | "clients">("intake");
  const [queueSearch, setQueueSearch] = useState("");
  const [queueFilter, setQueueFilter] = useState<"all" | "ready" | "in_progress">("all");
  /**
   * Когда очередь последний раз пришла с сервера. «Создали заказ — а его в
   * очереди нет» чаще всего значит, что на экране старый снимок: часы рядом с
   * кнопкой «Обновить» показывают это сразу, без догадок.
   */
  const [queueUpdatedAt, setQueueUpdatedAt] = useState<number | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [catalogModels, setCatalogModels] = useState<Array<{ base: string; label: string }>>([]);
  const [catalogEngineCode, setCatalogEngineCode] = useState("");
  const [catalogBodyCodes, setCatalogBodyCodes] = useState<string[]>([]);
  const [catalogFuelType, setCatalogFuelType] = useState<"gasoline" | "diesel" | undefined>(undefined);
  const [highMileageAdvice, setHighMileageAdvice] = useState<HighMileageAdviceEntry[]>([]);
  // «Применить» у пробега: вязкость по пробегу подставлена в выбор масла.
  const [mileageApplied, setMileageApplied] = useState<string>("");
  const [mileageNotice, setMileageNotice] = useState<string>("");
  const [highMileageMatches, setHighMileageMatches] = useState<Array<CatalogMatch & { viscosity?: string; pricePerLiterTiyn?: number }>>([]);
  const [engineAspiration, setEngineAspiration] = useState<Aspiration | null>(null);
  const [powertrain, setPowertrain] = useState<PowertrainInfo | null>(null);
  const isElectric = powertrain?.powertrain === "electric";
  /**
   * Полный VIN (17 знаков) сам содержит марку, модель, год и мотор — по нему
   * подбор запускается без единого заполненного поля. Короткий номер кузова
   * так не разбирается, поэтому для него марка с моделью остаются обязательными.
   */
  const vinSelfSufficient = form.vin.replace(/[^A-Z0-9]/gi, "").length >= 11;
  const [mechanics, setMechanics] = useState<Mechanic[]>([]);
  /**
   * Ответ приёмки ещё не приходил.
   *
   * Пока список механиков пуст, экран говорил «Механики не заведены», а выбор
   * в оплате стоял пустым — на перезагрузке страницы это читалось как потеря
   * данных, и менеджер перезагружал ещё раз. Пустой список и неизвестный
   * список — разные вещи, и говорить о них надо по-разному.
   */
  const [mechanicsLoaded, setMechanicsLoaded] = useState(false);
  const [products, setProducts] = useState<Product[]>([]);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [scope, setScope] = useState<"engine" | "transmission" | "both" | "filters">("engine");
  const [queue, setQueue] = useState<QueueJob[]>([]);
  const [recommendations, setRecommendations] = useState<Recommendation[]>([]);
  // Фильтры и работы, которые клиент оплачивает вместе с маслом. Назначает
  // их менеджер — по оплате; механик получает готовый список.
  const [extraServiceIds, setExtraServiceIds] = useState<string[]>([]);
  // Фильтр со склада под услугу: код услуги → позиция склада. Списывается
  // при оплате той же транзакцией, что и масло.
  const [extraParts, setExtraParts] = useState<Record<string, number>>({});
  // Жидкость со склада под услугу: код услуги → товар и литры. Антифриз,
  // тормозная, ГУР списываются при оплате литрами, как фильтр — штукой.
  const [extraFluids, setExtraFluids] = useState<Record<string, FluidPick>>({});
  const [fluids, setFluids] = useState<FluidOption[]>([]);
  /** Прайс работ сверх масла от владельца (тиын) и правки цены для этого заказа. */
  const [extraServicePrices, setExtraServicePrices] = useState<Record<string, number>>({});
  const [extraServicePriceOverride, setExtraServicePriceOverride] = useState<Record<string, number>>({});
  const [partMatches, setPartMatches] = useState<PartMatches | null>(null);
  // Марка, модель и модификация выбраны из каталога: модификация точнее года,
  // и подсказка «год не указан» тогда не нужна.
  const [catalogPicked, setCatalogPicked] = useState(false);
  // Клиент передумал на посту: добавляем услугу к уже оплаченному заказу.
  const [addingTo, setAddingTo] = useState<{ job: QueueJob; serviceIds: string[]; parts: Record<string, number>; fluids: Record<string, FluidPick>; amountKzt: string; paymentMethod: "kaspi" | "transfer" | "cash" | "card" } | null>(null);
  const [removingService, setRemovingService] = useState("");
  const [addingBusy, setAddingBusy] = useState(false);
  const [queueNotice, setQueueNotice] = useState("");
  // Табель: кто сейчас в цехе. Смену ставит менеджер — механик у подъёмника
  // не должен помнить про кнопку.
  const [shifts, setShifts] = useState<ShiftRow[]>([]);
  const [shiftsOpen, setShiftsOpen] = useState(false);
  // Отказ показывается в самой панели смен: сообщение вверху страницы менеджер
  // не видит — он смотрит на кнопку, которая «не сработала».
  const [shiftError, setShiftError] = useState("");
  // Табель не прочитался — это отдельная беда от «смену не удалось открыть».
  // Раньше слот был общий: смена в базе открывалась, следом фоновое чтение
  // отваливалось по таймауту, и поверх зелёного подтверждения вставала красная
  // авария с кодом 503 — менеджер решал, что до базы не достучались.
  const [shiftsLoadNote, setShiftsLoadNote] = useState("");
  const [shiftBusyId, setShiftBusyId] = useState(0);
  // Подтверждение смены живёт рядом с кнопкой, а не в общей строке наверху
  // раздела: табель стоит под очередью работ и записями, и сообщение,
  // показанное вверху, оказывалось за краем экрана — менеджер нажимал кнопку
  // и не видел ответа вообще.
  const [shiftNotice, setShiftNotice] = useState("");
  // Новости стойки от пульса живут отдельно от подтверждений нажатий: раньше
  // через пять секунд после «Иванов: смена открыта» в той же строке появлялось
  // безличное «Смены механиков изменились», и менеджер терял ответ на своё же
  // действие.
  const [pulseNotice, setPulseNotice] = useState("");
  /**
   * Последний известный пульс стойки. Полный ответ приёмки тяжёлый — он
   * тянет каталог масел и остатки по бочкам, — поэтому раз в несколько
   * секунд спрашиваются только счётчики, а перечитывается всё лишь когда
   * они изменились.
   */
  const deskPulse = useRef<{ mechanics: number; queue: number; bookings: number; shifts: number; lastMechanicName: string } | null>(null);
  /**
   * Запись работы за механика. Телефон разрядился, интернет отвалился, QR не
   * читается — машина всё равно обслужена, и заказ нельзя оставлять открытым
   * до утра: масло висит в резерве, клиент не получает бланк, механику не
   * идёт ставка. Менеджер вводит пробег и залитые объёмы со слов механика,
   * причина уходит в журнал.
   */
  const [standIn, setStandIn] = useState<{ job: QueueJob; mileageKm: string; reason: string; volumes: Record<number, string>; mechanicId: number; volumeReason: string } | null>(null);
  const [recommendationBusy, setRecommendationBusy] = useState(0);
  /**
   * Кому менеджер отдаёт заказ на приёмке (с 08.10.2026 вместо QR): 0 — не
   * трогали (один на смене — он и подставляется), -1 — «назначу позже».
   */
  const [intakeMechanicId, setIntakeMechanicId] = useState(0);
  /**
   * Канистры штуками, поправленные менеджером счётчиками (11.10.2026). Пока
   * не трогали — стойка сама предлагает самый дешёвый набор под литраж.
   * Привязано к маслу: выбрали другое — снова подсказка.
   */
  const [handCanisterPicks, setHandCanisterPicks] = useState<Record<IntakeOilSystem, { productId: number; set: CanisterSet } | null>>({ engine: null, transmission: null });

  /** Отметить исход по рекомендации механика: карточка уходит со стойки, исход — в историю визита. */
  async function handleRecommendation(entry: Recommendation, outcome: "offered" | "declined" | "booked") {
    setRecommendationBusy(entry.jobId);
    try {
      const response = await fetchWithTimeout("/api/manager/recommendations", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId: entry.jobId, outcome }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setQueueNotice(payload.error ?? "Отметка не записалась"); playError(); return; }
      setRecommendations((current) => current.filter((item) => item.jobId !== entry.jobId));
      setQueueNotice(`${entry.jobCode}: ${outcome === "booked" ? "клиент записан на работу" : outcome === "declined" ? "клиент отказался — отмечено" : "предложено клиенту — отмечено"}.`);
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Отметка не записалась — проверьте связь."));
      playError();
    } finally {
      setRecommendationBusy(0);
    }
  }
  const [standInBusy, setStandInBusy] = useState(false);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [bookingBusyId, setBookingBusyId] = useState(0);
  const [sound, setSound] = useState(true);
  const [customerHasApp, setCustomerHasApp] = useState(false);
  // Поиск клиента отдельно от формы: за стойкой быстрее набрать госномер с
  // машины или фамилию, чем вспоминать, на чей телефон оформляли прошлый раз.
  const [search, setSearch] = useState("");
  const [matches, setMatches] = useState<Array<{ id: number; name: string; phone: string; vehicles: number }>>([]);
  // Телефон клиента, которого нашли в базе. Менеджер стирает номер и вбивает
  // следующего — привязка к прежнему клиенту и список его машин должны уйти
  // вместе с номером, иначе «Nissan Patrol» прошлого клиента висит у нового.
  const foundCustomerPhone = useRef("");
  const phoneDigits = (value: string) => value.replace(/\D/g, "");
  /** Сбросить найденного клиента и его машины — форма остаётся, связь с карточкой нет. */
  function detachCustomer() {
    foundCustomerPhone.current = "";
    setVehicles([]); setMatches([]); setCustomerHasApp(false);
    setForm((current) => ({ ...current, customerId: null, vehicleId: null }));
  }
  /** Совсем новый клиент: чистим и клиента, и машину, и подбор — как после оформления. */
  /**
   * Флаги приёмки, которые относятся к конкретному клиенту: СТО, обкатка,
   * режим документа, найденные дубли. Раньше они переживали переход к
   * следующему клиенту — и новый человек получал чужое СТО и обкаточный интервал.
   */
  function resetIntakeFlags() {
    setWorkshopId(""); setBreakIn(false); setDocumentMode("file"); setWithoutDocument(false);
    setConflictVehicle(null); setSimilarVehicles([]); setCustomerWorkshopName(""); setCustomerWorkshopMarkup(null);
    setOilOnWorkshopAccount(false); setStoNoChargeWorkshopId("");
  }
  /**
   * Приёмка с чистого листа: клиент, машина, подбор, услуги, оплата и
   * сохранённый черновик. Ею же заканчивается выдача QR («Принять следующего
   * клиента») — и ею же менеджер сбрасывает восстановленную приёмку, которая
   * иногда мешает: черновик переживал обновление страницы намеренно, но убрать
   * его можно было только оформив заказ.
   */
  /**
   * Всё, что относится к заказу, а не к клиенту: сумма (в том числе
   * исправленная руками), услуги с деталями и жидкостями, вид тары,
   * примечание к оплате, гарантия, причины отступлений. Раньше «новый клиент»
   * и поиск другого клиента этого не сбрасывали — следующий заказ уходил с
   * суммой и фильтром предыдущего, а деталь списывалась на чужую машину.
   */
  function resetOrderState() {
    setAmountKzt(0); setAmountEditedByHand(false); setExtraServiceIds([]); setExtraParts({}); setExtraFluids({}); setExtraServicePriceOverride({});
    setEngineContainerKind("drum"); setTransmissionContainerKind("drum"); setPaymentReference(""); setWarrantyForJobCode("");
    setVolumeOverrideReason(""); setVolumeConflicts([]); setVolumeConflictDetails([]); setPriceOverrideReason(""); setPriceOverrideNeeded(false);
    setIntakeMechanicId(0); setHandCanisterPicks({ engine: null, transmission: null });
  }
  /**
   * То, что висит на экране от прошлого клиента помимо формы: вид работ,
   * приглашение в кабинет с кнопкой WhatsApp на чужой номер, имя файла
   * техпаспорта, «Применено: вместо 0W-20…» чужой машины. Раньше это
   * переживало «Принять следующего клиента»: после электромобиля следующий
   * бензиновый открывался без масла, а черновик с пустой формой считался
   * непустым и после F5 выскакивал «Восстановлена незаконченная приёмка».
   */
  function resetClientLeftovers() {
    setScope("engine"); setInvite(null); setReissuedLink(null);
    setPassportFileName(""); setPassportStatus(""); setPassportError("");
    setMileageApplied(""); setMileageNotice(""); setLitresDraft({ engine: null, transmission: null });
  }
  function resetIntakeCompletely() {
    setAddingCarFor(null);
    setResult(null); writeLastResult(null); setClientLinkCopied(false); setForm(emptyForm); draftClosed.current = false; clearIntakeDraft();
    pendingRepeat.current = null; vehicleLookupSequence.current += 1; ravenolFlowSequence.current += 1;
    clearVehicleRecommendations(); setVehicles([]); setMatches([]); setDocument(null); setPassportReview(EMPTY_PASSPORT_REVIEW); resetIntakeFlags();
    resetOrderState(); setCatalogPicked(false); resetClientLeftovers();
    setSearch(""); setSearchNotice(""); setVehicleNotice(""); setError("");
  }
  function startNewCustomer() {
    setAddingCarFor(null);
    detachCustomer();
    pendingRepeat.current = null; vehicleLookupSequence.current += 1; ravenolFlowSequence.current += 1;
    clearVehicleRecommendations(); setDocument(null); setPassportReview(EMPTY_PASSPORT_REVIEW); setCatalogPicked(false);
    setSearch(""); setSearchNotice(""); setVehicleNotice(""); setError("");
    resetIntakeFlags(); resetOrderState(); resetClientLeftovers();
    setForm(emptyForm);
  }
  const [searchNotice, setSearchNotice] = useState("");
  /**
   * Раздел «Клиенты».
   *
   * Отдельно от приёмки: чтобы посмотреть, кто приезжал и что мы делали, не
   * нужно открывать форму нового заказа и заполнять её наполовину. Поиск идёт
   * по мере ввода с задержкой — на каждое нажатие клавиши в базу не ходим.
   */
  const [clientsQuery, setClientsQuery] = useState("");
  const [segments, setSegments] = useState<SegmentsReport | null>(null);
  const [segmentOpen, setSegmentOpen] = useState<CustomerSegment | null>(null);
  const [segmentsBusy, setSegmentsBusy] = useState(false);
  const [segmentsNotice, setSegmentsNotice] = useState("");
  const [clientsHits, setClientsHits] = useState<ClientHit[]>([]);
  const [clientsBusy, setClientsBusy] = useState(false);
  const [clientsSearched, setClientsSearched] = useState(false);
  const [clientsNotice, setClientsNotice] = useState("");
  const [clientCard, setClientCard] = useState<ClientCard | null>(null);
  /**
   * Логин и новый пароль приложения в карточке клиента (12.10.2026, просьба
   * менеджера). Привязаны к карточке: раскрыли другую — поля с её логином.
   */
  const [clientAccess, setClientAccess] = useState<{ customerId: number; login: string; password: string } | null>(null);
  const [clientAccessBusy, setClientAccessBusy] = useState(false);
  const [clientAccessNotice, setClientAccessNotice] = useState<{ customerId: number; text: string; tone: "ok" | "error" } | null>(null);
  const [clientCardBusy, setClientCardBusy] = useState(0);
  /**
   * Окно правки открытой карточки: чью карточку и на какой машине (карандаш у
   * машины). Id клиента храним рядом, чтобы окно не открылось на чужой
   * карточке, если раскрыли другую.
   */
  const [clientEdit, setClientEdit] = useState<{ customerId: number; vehicleId: number | null } | null>(null);
  /**
   * Перезапуск поиска раздела после правки: в строках списка имя, телефон и
   * госномера — без него список показывал бы старый номер до нового ввода.
   */
  const [clientsRefresh, setClientsRefresh] = useState(0);
  /**
   * Что устарело, пока открыто окно правки: список и сегменты перечитываются
   * один раз — при закрытии окна, а не после каждого сохранения секции (три
   * машины подряд давали три пересчёта сегментов по всей базе и шесть поисков).
   */
  const clientEditStale = useRef({ list: false, segments: false });
  /** Окно правки открыто — сохранение, закончившееся после закрытия, обновляет раздел сразу. */
  const clientEditOpen = useRef(false);
  useEffect(() => { clientEditOpen.current = clientEdit !== null; }, [clientEdit]);
  /** Побеждает последний запрос, а не последний ответ: короткий ответ обгоняет длинный. */
  const clientsSequence = useRef(0);
  const [vehicleNotice, setVehicleNotice] = useState("");
  const pendingRepeat = useRef<LastVisit | null>(null);
  /**
   * Ключ попытки «Возврат денег»: обрыв связи и повторное нажатие с теми же
   * суммой и причиной не запишут второй возврат — сервер вернёт прежний ответ.
   */
  const refundAttempt = useRef<{ body: string; requestId: string } | null>(null);
  // Пока выпускается QR, кнопка заблокирована: раньше её можно было нажать
  // второй раз, и выпускался ещё один токен, а первый молча умирал.
  const [assignBusyId, setAssignBusyId] = useState(0);
  const [reissuedLink, setReissuedLink] = useState<{ clientAccessUrl: string; customerPhone: string; message: string } | null>(null);
  const [invite, setInvite] = useState<{ link: string; phone: string; message: string; delivered: boolean; existingAccount?: boolean } | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  // Номер с снятого фильтра → артикул SCT: для машин, которых нет в каталогах
  // по дереву «марка → модель → мотор» (китайская сборка, редкие моторы).
  const [filterNumber, setFilterNumber] = useState("");
  const [filterNumberBusy, setFilterNumberBusy] = useState(false);
  const [filterNumberNotice, setFilterNumberNotice] = useState("");
  async function findFilterByNumber() {
    const number = filterNumber.trim();
    if (number.length < 3 || filterNumberBusy) return;
    setFilterNumberBusy(true); setFilterNumberNotice("");
    try {
      const response = await fetchWithTimeout("/api/vehicles/filters-by-number", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ numbers: [number] }) });
      const payload = await response.json().catch(() => ({})) as { error?: string; filters?: ServiceFilters; matches?: Array<{ number: string; articles: Array<{ article: string; categoryLabel: string; matchedBrand: string; oem: boolean; matchType: string; replacedBy: string[] }>; error?: string }> };
      if (!response.ok) throw new Error(payload.error ?? "Поиск по номеру не удался");
      const articles = payload.matches?.[0]?.articles ?? [];
      if (payload.matches?.[0]?.error) throw new Error(payload.matches[0].error);
      if (!articles.length) { setFilterNumberNotice(`SCT не знает номер «${number}»: ни как свой артикул, ни как OEM или кросс. Проверьте номер на детали.`); return; }
      // Найденное — в карточки фильтров первым: дальше оно само сверится со складом и уедет механику.
      setLookup((current) => {
        if (!current) return current;
        const merged: ServiceFilters = { ...current.serviceFilters };
        for (const category of ["oil", "air", "fuel", "cabin", "transmission"] as const) {
          const found = payload.filters?.[category] ?? [];
          if (!found.length) continue;
          const rest = (current.serviceFilters?.[category] ?? []).filter((item) => !found.some((entry) => entry.partNumber === item.partNumber));
          merged[category] = [...found, ...rest];
        }
        return { ...current, serviceFilters: merged };
      });
      setFilterNumberNotice(`По номеру «${number}»: ${articles.map((item) => `${item.article} — ${item.categoryLabel}${item.matchType === "product_code" ? " (свой артикул SCT)" : item.matchedBrand ? ` (${item.oem ? "OEM" : "кросс"} ${item.matchedBrand})` : ""}${item.replacedBy.length ? `, заменён на ${item.replacedBy.join(", ")}` : ""}`).join("; ")}. Подставлено в фильтры и сверено со складом.`);
      setFilterNumber("");
    } catch (cause) {
      setFilterNumberNotice(describeRequestError(cause, "Поиск по номеру не удался — повторите"));
    } finally {
      setFilterNumberBusy(false);
    }
  }
  // Артикулы подбора одной строкой — по ней и перезапрашивается сверка.
  const lookupPartNumbersKey = lookup
    ? (["oil", "air", "cabin", "transmission"] as const)
      .flatMap((category) => (lookup.serviceFilters?.[category] ?? []).map((filter) => filter.partNumber))
      .concat((lookup.oilFilters ?? []).map((filter) => filter.partNumber))
      .filter(Boolean).join("|")
    : "";
  useEffect(() => {
    const controller = new AbortController();
    const partNumbers = lookupPartNumbersKey ? [...new Set(lookupPartNumbersKey.split("|"))].slice(0, 40) : [];
    // С одним тихим повтором: без сверки деталь из восстановленного черновика
    // уходила в заказ без цены — «Без списания» на экране, а склад её продаёт.
    fetchForScreen("/api/manager/parts-match", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ partNumbers }), signal: controller.signal,
    })
      .then((response) => response.ok ? response.json() as Promise<PartMatches> : null)
      .then((payload) => { if (payload) setPartMatches({ matches: payload.matches ?? {}, catalog: payload.catalog ?? [] }); })
      // Склад не ответил и после повтора — приёмка идёт без сверки; про деталь
      // без цены стойка скажет подсказкой у кнопки.
      .catch(() => undefined);
    return () => controller.abort();
  }, [lookupPartNumbersKey]);
  /** Позиция склада по номеру — из сверки или каталога. */
  const partById = (id: number | undefined): WarehousePartOption | undefined => {
    if (!id || !partMatches) return undefined;
    return partMatches.catalog.find((part) => part.id === id)
      ?? Object.values(partMatches.matches).flat().find((part) => part.id === id);
  };
  /** Что подобрано под услугу и что из этого лежит на складе. */
  const partOptionsFor = (serviceId: string): { wanted: string[]; matched: WarehousePartOption[] } => {
    const category = FILTER_SERVICE_CATEGORY[serviceId];
    if (!category || !lookup) return { wanted: [], matched: [] };
    const numbers = [
      ...(lookup.serviceFilters?.[category] ?? []).map((filter) => filter.partNumber),
      ...(category === "oil" ? (lookup.oilFilters ?? []).map((filter) => filter.partNumber) : []),
    ];
    const wanted = [...new Set(numbers.flatMap((number) => splitPartNumbers(number)))];
    const seen = new Set<number>();
    const matched = wanted.flatMap((number) => partMatches?.matches[partKey(number)] ?? [])
      .filter((part) => (seen.has(part.id) ? false : (seen.add(part.id), true)));
    return { wanted, matched };
  };
  /** Галочка услуги: фильтру сразу подставляется подходящая деталь со склада. */
  const toggleExtraService = (serviceId: string, checked: boolean) => {
    setExtraServiceIds((current) => checked ? [...current, serviceId] : current.filter((id) => id !== serviceId));
    setExtraParts((current) => {
      const next = { ...current };
      if (!checked) { delete next[serviceId]; return next; }
      const { matched } = partOptionsFor(serviceId);
      if (matched[0]) next[serviceId] = matched[0].id;
      return next;
    });
    if (!checked) setExtraFluids((current) => { const next = { ...current }; delete next[serviceId]; return next; });
  };
  const [ravenolCandidates, setRavenolCandidates] = useState<RavenolCandidate[]>([]);
  const [decodedVehicleSignals, setDecodedVehicleSignals] = useState<DecodedVehicleSignals>({});
  const [ravenolTypeId, setRavenolTypeId] = useState("");
  /**
   * Каталог на «Toyota Corolla» отвечает семьюдесятью строками — все поколения
   * с 1966 года. Менеджер при этом уже написал год и объём, поэтому по
   * умолчанию показываются только подходящие строки, а полный список остаётся
   * за кнопкой: бывает, что каталог сам ошибается в годах выпуска.
   */
  const [ravenolAllCandidates, setRavenolAllCandidates] = useState<RavenolCandidate[]>([]);
  const [ravenolNarrowing, setRavenolNarrowing] = useState<{ narrowed: boolean; total: number; droppedByYear: number; droppedByDisplacement: number } | null>(null);
  const [ravenolBusy, setRavenolBusy] = useState(false);
  /**
   * Рекомендация RAVENOL пришла, а карточка машины ещё считается: сервер ждёт
   * её полсекунды и отвечает cardPending — стойка дозапрашивает её сама.
   */
  const [ravenolCardLoading, setRavenolCardLoading] = useState(false);
  // Подборщик «как на сайте RAVENOL»: марка → модель → модификация с картинками.
  // Главный выбор машины на стойке — прежнее окно «Из каталога» с неё убрано.
  const [podborOpen, setPodborOpen] = useState(false);
  /**
   * Что выбрано в подборщике: модификация (по ней узнаём, что карточка справа
   * всё ещё та самая), годы её выпуска — подсказка к пустому полю «Год», и
   * подпись для заметки. Пометка «выбрано в подборщике» живёт, пока карточка
   * на экране именно эта: сменили машину или модификацию — пометка ушла сама.
   */
  const [podborPick, setPodborPickState] = useState<PodborPickState | null>(null);
  /**
   * Тот же выбор — для асинхронных путей (ответ VIN-подбора, разбор
   * техпаспорта): их замыкание помнит прошлую отрисовку, и после повторного
   * выбора в подборщике новую карточку сверяли бы с прежней машиной.
   */
  const podborPickRef = useRef<PodborPickState | null>(null);
  const setPodborPick = (pick: PodborPickState | null) => {
    podborPickRef.current = pick;
    setPodborPickState(pick);
  };
  const [oilDisclaimer, setOilDisclaimer] = useState("");
  /**
   * Карточка машины по RAVENOL — все узлы, объёмы, интервалы, рекомендованные
   * масла. Только информация: на выбор масла и литража она не влияет, кроме
   * подстановки сервисной заправки, пока менеджер литраж не трогал.
   */
  const [ravenolCard, setRavenolCard] = useState<RavenolVehicleCard | null>(null);
  /**
   * Что сказал RAVENOL — отдельно от заметки подбора и от ошибок оформления.
   * Раньше его «не нашёл модификацию» ложилось в общую красную ошибку рядом
   * с кнопкой оплаты и читалось как запрет, хотя RAVENOL — справка.
   */
  const [ravenolNotice, setRavenolNotice] = useState("");
  /**
   * Какая коробка выбрана — позицией в списке спецификаций, а не кодом
   * модификации. Код у RAVENOL не уникален: без gearboxCode туда попадает
   * просто «АКПП», такой же собирает и запасной нормализатор. Пока выбор шёл
   * по коду, две одинаково подписанные коробки сливались в одну — поиск брал
   * первую, и в заказ уезжали объём и жидкость чужой коробки, а спецификацию
   * вовсе без кода выбрать было нельзя.
   */
  const [transmissionSpecIndex, setTransmissionSpecIndex] = useState(-1);
  const transmissionSpecs = useMemo(() => lookup?.oilSpecifications.filter((item) => item.system === "transmission") ?? [], [lookup]);
  // Тип с undefined проставлен вручную: индекс -1 (коробка не выбрана) даёт
  // именно его, а TypeScript по умолчанию обещает элемент массива всегда.
  const selectedTransmissionSpec: FluidSpec | undefined = transmissionSpecs[transmissionSpecIndex];
  /** Код выбранной коробки: в заказ и в фильтры каталога он уходит как раньше. */
  const transmissionVariant = selectedTransmissionSpec?.variantCode ?? "";
  const [engineProductId, setEngineProductId] = useState(0);
  const [transmissionProductId, setTransmissionProductId] = useState(0);
  const [engineVolumeMl, setEngineVolumeMl] = useState(0);
  const [transmissionVolumeMl, setTransmissionVolumeMl] = useState(0);
  // Масло, литраж и коробка, выбранные руками, сильнее любого подбора. Флаги
  // живут и в состоянии (для экрана и черновика), и в ref: ответы подбора и
  // RAVENOL приходят в замыкания, созданные до ручного выбора, и по одному
  // состоянию они видели «не трогали» — и затирали выбор менеджера.
  const [manualChoice, setManualChoice] = useState<ManualChoice>(NO_MANUAL_CHOICE);
  const manualChoiceRef = useRef<ManualChoice>(NO_MANUAL_CHOICE);
  const markManual = (patch: Partial<ManualChoice>) => {
    manualChoiceRef.current = { ...manualChoiceRef.current, ...patch };
    setManualChoice(manualChoiceRef.current);
  };
  const resetManualChoice = (next: ManualChoice = NO_MANUAL_CHOICE) => {
    manualChoiceRef.current = next;
    setManualChoice(next);
  };
  // Из бочки на посту или из канистры: у канистры своя закупка и своя цена,
  // и клиенту она считается иначе. По умолчанию — бочка.
  const [engineContainerKind, setEngineContainerKind] = useState<"drum" | "canister">("drum");
  const [transmissionContainerKind, setTransmissionContainerKind] = useState<"drum" | "canister">("drum");
  // Старый сервер отвечал 409, если литраж расходился со справочником в разы.
  // Теперь это предупреждение, но если такой ответ всё же придёт — текст
  // показывается, а причина остаётся необязательной.
  const [volumeConflicts, setVolumeConflicts] = useState<string[]>([]);
  /** Цифры того же конфликта: сколько ввели и сколько в справочнике — для кнопки «взять из справочника». */
  const [volumeConflictDetails, setVolumeConflictDetails] = useState<Array<{ system: "engine" | "transmission"; expectedVolumeMl: number; referenceVolumeMl: number | null; referenceRangeMl: [number, number] | null }>>([]);
  const [volumeOverrideReason, setVolumeOverrideReason] = useState("");
  // Сумма ниже нашей цены на масло, но выше закупки — сервер просит причину
  // скидки (409 needsConfirmation "priceOverrideReason"). Поля на стойке не
  // было, и заказ по акции не оформлялся вовсе.
  const [priceOverrideReason, setPriceOverrideReason] = useState("");
  const [priceOverrideNeeded, setPriceOverrideNeeded] = useState(false);
  // Машина вернулась по гарантии: код исходной работы, которую переделываем.
  const [warrantyForJobCode, setWarrantyForJobCode] = useState("");
  // Похожие машины, которые сервер нашёл при попытке завести новую карточку.
  const [similarVehicles, setSimilarVehicles] = useState<Array<{ id: number; vin: string; plate: string; distance: number; reason: string }>>([]);
  const [amountKzt, setAmountKzt] = useState(0);
  // Сумму предлагает расчёт по маслу, но последнее слово за менеджером:
  // тронул поле — дальше цифра его, и пересчёт её не перебивает.
  const [amountEditedByHand, setAmountEditedByHand] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"kaspi" | "transfer" | "cash" | "card" | "other">("kaspi");
  const [paymentReference, setPaymentReference] = useState("");
  const [document, setDocument] = useState<{ hash: string; name: string; confidence: number; confirmation?: number } | null>(null);
  const [passportBusy, setPassportBusy] = useState(false);
  const [passportFileName, setPassportFileName] = useState("");
  const [passportProgress, setPassportProgress] = useState(0);
  const [passportError, setPassportError] = useState("");
  const [passportStatus, setPassportStatus] = useState("");
  /**
   * Что в разобранном документе вызывает сомнение. Поля отсюда подсвечиваются
   * в форме, а список показывается отдельной плашкой: неуверенно прочитанное
   * поле не должно подставляться молча — механик потом зальёт масло по нему.
   */
  const [passportReview, setPassportReview] = useState<PassportReview>(EMPTY_PASSPORT_REVIEW);
  /**
   * Клиент приехал без техпаспорта: документ дома, в другой машине, потерян
   * при переоформлении. Машину в этом случае собирают автоподбором, а данные
   * пишут с его слов — отметка нужна, чтобы это было решением менеджера, а не
   * случайностью, и чтобы потом было видно, у каких карточек нет документа.
   */
  const [withoutDocument, setWithoutDocument] = useState(false);
  // Техпаспорт на руках, но не сканом — поля переписаны с бумажного вручную.
  const [documentMode, setDocumentMode] = useState<DocumentMode>("file");
  // Клиент от СТО-партнёра (контрактный мотор): отметка новой карточке и
  // обкаточное масло — первая замена через 1 000 км / месяц.
  const [workshopId, setWorkshopId] = useState("");
  const [breakIn, setBreakIn] = useState(false);
  const [workshops, setWorkshops] = useState<WorkshopBuyer[]>([]);
  const [conflictVehicle, setConflictVehicle] = useState<ConflictVehicle | null>(null);
  const [registerBusy, setRegisterBusy] = useState(false);
  const [customerWorkshopName, setCustomerWorkshopName] = useState("");
  /**
   * Масло за счёт СТО-партнёра: в сумму с клиента не входит, а после заливки
   * ложится в долг СТО (склад → «Опт»). Так СТО и берёт у нас масло —
   * обкаточное и любое другое: раньше бочка списывалась, а долга не было.
   */
  const [oilOnWorkshopAccount, setOilOnWorkshopAccount] = useState(false);
  /**
   * Масло для СТО «без цены»: обкаточное и прочее масло СТО-партнёров менеджер
   * выбивает мимо CRM. Масло списывается со склада, в сумму заказа не входит,
   * долг не пишется; позиция помечается этим СТО — отчёт «СТО» на складе.
   * Пусто — отметка снята.
   */
  const [stoNoChargeWorkshopId, setStoNoChargeWorkshopId] = useState("");
  // Индивидуальная наценка СТО (владелец задаёт на складе → «Опт»); NULL — общая оптовая.
  const [customerWorkshopMarkup, setCustomerWorkshopMarkup] = useState<number | null>(null);
  const [markups, setMarkups] = useState<StorageMarkups>({ drum: 30, canister: 40, wholesale: 0 });
  useEffect(() => {
    let cancelled = false;
    void fetchWithTimeout("/api/storage/buyers", { cache: "no-store" }).then((response) => response.ok ? response.json() : null)
      .then((payload) => { if (!cancelled && payload?.buyers) setWorkshops((payload.buyers as WorkshopBuyer[]).filter((buyer) => Boolean(Number(buyer.active)))); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const [vehicleLookupNotice, setVehicleLookupNotice] = useState("");
  const [manualModificationOpen, setManualModificationOpen] = useState(false);
  // Второстепенное о машине и клиенте — под «Ещё»: на главном пути приёмки
  // только то, без чего заказ не оформить.
  const [carMoreOpen, setCarMoreOpen] = useState(false);
  // «+ машина» нажата: менеджер заводит другую машину клиента. Без этого флага кнопка
  // у клиента без выбранной машины ничего не меняла на экране — и казалась сломанной.
  // Флаг привязан к клиенту и гаснет сам: выбрали машину из карточки или сменили клиента.
  const [addingCarFor, setAddingCarFor] = useState<number | null>(null);
  const addingCar = Boolean(form.customerId && addingCarFor === form.customerId && !form.vehicleId);
  // Карточка RAVENOL на узком экране свёрнута: справа ей места нет, а над
  // «Что делаем» она не должна отодвигать выбор масла.
  const [ravenolPanelOpen, setRavenolPanelOpen] = useState(false);
  // Картотека масел по производителям — прежнее окно выбора, для какого узла открыта.
  const [oilCatalogOpen, setOilCatalogOpen] = useState<IntakeOilSystem | null>(null);
  // Что менеджер печатает в поле литража («4,» ещё не число, но стирать его нельзя).
  const [litresDraft, setLitresDraft] = useState<Record<IntakeOilSystem, string | null>>({ engine: null, transmission: null });
  // «Оплата подробнее»: раскрыл менеджер — не схлопывается, пока он там печатает.
  const [payMoreOpen, setPayMoreOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /**
   * Заказ уходит на сервер. Отдельно от busy подбора: оформлять теперь можно,
   * не дожидаясь каталогов, и общий флаг давал гонку — подбор, закончившись,
   * снимал busy посреди оформления, кнопка оживала, и второй клик создавал
   * второй заказ с оплатой.
   */
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<IntakeResult | null>(null);
  const [clientLinkCopied, setClientLinkCopied] = useState(false);
  const [bootstrapWarnings, setBootstrapWarnings] = useState<string[]>([]);
  const vehicleLookupSequence = useRef(0);
  const ravenolFlowSequence = useRef(0);
  /**
   * Поиск RAVENOL, который уже идёт по этим же данным машины. Он стартует
   * вместе с подбором, а не после него, и подбор, вернувшись, не запускает
   * второй такой же — только дополняет, если первый не выбрал модификацию.
   */
  const ravenolActive = useRef<{ target: RavenolTarget; done: Promise<boolean> } | null>(null);
  /**
   * Запрос к RAVENOL, который сейчас в пути. Выброшенный поиск (машина уже
   * другая) отменяется, а не досчитывается: иначе сервер тратил время и ИИ на
   * ответ, который стойка всё равно не примет.
   */
  const ravenolAbort = useRef<AbortController | null>(null);
  /** Последний ответ подбора по машине и последний ответ RAVENOL — из них собирается итог в любом порядке прихода. */
  const lookupBase = useRef<Lookup | null>(null);
  const ravenolResult = useRef<RavenolRecommendation | null>(null);
  const ravenolCardRef = useRef<RavenolVehicleCard | null>(null);
  /** Карточку выбрали в подборщике RAVENOL руками — автоподбор Oil Finder её не перебивает. */
  const ravenolCardManual = useRef(false);
  /** Машина, которой «Только фильтры» уже поставлено как электромобилю: повторный подбор выбор менеджера не снимает. */
  const electricDefaultFor = useRef("");
  /** Менеджер сам выбрал модификацию RAVENOL — автоподбор её больше не перевыбирает. */
  const ravenolManualType = useRef(false);
  // VIN, по которому подбор уже отработал. Уход из поля без правки VIN больше
  // не запускает веер по каталогам заново.
  const resolvedVin = useRef("");
  // Разбор техпаспортов этой приёмки по хэшу файла — переживает уход на другую
  // страницу вместе с черновиком.
  const passportCache = useRef<Record<string, PassportParse>>({});
  const deskSequence = useRef(0);
  /** Каталог масел, уже лежащий на экране, строкой — одинаковый ответ стойку не пересчитывает. */
  const productsSignature = useRef("");
  /** Запомненный состав уже подставлен — на возврате во вкладку старое поверх свежего не ляжет. */
  const deskPrimed = useRef(false);
  const shiftsSequence = useRef(0);
  /**
   * Раскрытый табель читается из ref, а не из замыкания: когда shiftsOpen
   * стоял в зависимостях, каждое раскрытие панели и каждое переключение звука
   * пересоздавали refreshDesk — а вместе с ним весь опрос стойки, так что на
   * один клик уходил новый залп тяжёлых запросов.
   */
  const shiftsOpenRef = useRef(false);
  useEffect(() => { shiftsOpenRef.current = shiftsOpen; }, [shiftsOpen]);

  /**
   * Стойка стоит открытой весь день, и данные за ней меняются без участия
   * менеджера: владелец завёл механика, клиент записался из приложения,
   * механик закрыл работу, бочка кончилась. Раньше всё это подтягивалось
   * только при загрузке страницы — новый механик не появлялся в списке
   * назначения, пока менеджер не нажмёт F5, о чём он не догадывается.
   */
  const refreshDesk = useCallback(async () => {
    // Первый заход после открытия или перезагрузки страницы: последний
    // известный список механиков — на экран сразу, ещё до ответа сервера.
    // Смена состава за день — редкость, а пустая полоска и пустой выбор в
    // оплате на пару секунд выглядят как сломанный сервис.
    if (!deskPrimed.current) {
      deskPrimed.current = true;
      const remembered = readViewCache<Mechanic[]>(MECHANICS_CACHE_KEY);
      if (remembered?.length) setMechanics(remembered);
      const rememberedProducts = readProductsCache<Product>();
      if (rememberedProducts.length) setProducts((current) => current.length ? current : rememberedProducts);
    }
    // Ответ, отправленный раньше, не должен ложиться поверх более свежего:
    // возврат в окно даёт два события подряд, а пульс запускает обновление,
    // пока предыдущее ещё в пути. Побеждает последний запрос, а не последний
    // ответ — тот же приём, что и у подбора по VIN.
    const ticket = ++deskSequence.current;
    // Приёмка и записи спрашиваются разом: это два независимых маршрута, и
    // очередь из них складывала своё ожидание в одно — на холодной функции
    // стойка оживала вдвое дольше, чем нужно.
    // Сбой bootstrap раньше глотался молча: стойка открывалась с пустым
    // каталогом масла и «производитель не найден» без единого слова о причине.
    let bootstrapFailure = "";
    const [data, bookingData] = await Promise.all([
      fetchForScreen("/api/manager/bootstrap", { cache: "no-store" })
        .then(async (response) => {
          if (response.ok) return response.json();
          const payload = await response.json().catch(() => ({})) as { error?: string };
          bootstrapFailure = payload.error ? `Стойка не загрузилась: ${payload.error}` : `Стойка не загрузилась (код ${response.status}) — нажмите «Обновить»`;
          return null;
        })
        .catch((cause) => { bootstrapFailure = describeRequestError(cause, "Стойка не загрузилась — проверьте связь и нажмите «Обновить»"); return null; }),
      fetchForScreen("/api/manager/bookings", { cache: "no-store" })
        .then((response) => response.ok ? response.json() : null).catch(() => null),
    ]);
    if (ticket !== deskSequence.current) return;
    if (bootstrapFailure) setBootstrapWarnings([bootstrapFailure]);
    if (data) {
      setMechanics(data.mechanics ?? []);
      // Список известен — теперь пустота значит именно «механиков нет».
      setMechanicsLoaded(true);
      writeViewCache(MECHANICS_CACHE_KEY, (data.mechanics ?? []) as Mechanic[]);
      if (Array.isArray(data.products) && data.products.length) {
        // Каталог перечитывается на каждом возврате во вкладку, а новый массив
        // с теми же маслами пересчитывал сравнение всего каталога с требованием
        // машины — стойка подвисала на каждом переключении из WhatsApp.
        const signature = JSON.stringify(data.products);
        if (signature !== productsSignature.current) {
          productsSignature.current = signature;
          setProducts(data.products);
          writeProductsCache(data.products);
        }
      }
      setFluids(data.fluids ?? []);
      setBootstrapWarnings(data.configurationWarnings ?? []);
      setQueue(data.queue ?? []);
      setQueueUpdatedAt(Date.now());
      setRecommendations(data.recommendations ?? []);
      setExtraServicePrices(data.extraServicePrices ?? {});
      if (data.markups) setMarkups(data.markups as StorageMarkups);
    }
    if (bookingData) setBookings(bookingData.bookings ?? []);
    // Табель считает выработку по каждому механику двумя запросами на человека,
    // поэтому в фоне его не трогаем: кто на смене, видно из bootstrap.
    if (shiftsOpenRef.current) await loadShifts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Что изменилось на стойке, пока менеджер смотрел в экран.
   *
   * Владелец завёл механика, механик закрыл работу, клиент записался из
   * приложения — менеджер узнавал об этом, только обновив страницу, а он
   * этого не делает: кабинет открыт весь день. Пульс — четыре счётчика без
   * единого JOIN, его не жалко спрашивать каждые пять секунд; тяжёлый ответ
   * приёмки перечитывается только когда счётчики разошлись.
   */
  const checkPulse = useCallback(async () => {
    const pulse = await fetchWithTimeout("/api/manager/pulse", { cache: "no-store" })
      .then((response) => response.ok ? response.json() : null).catch(() => null);
    if (!pulse) return;
    const previous = deskPulse.current;
    deskPulse.current = pulse;
    if (!previous) return;
    const changes: string[] = [];
    if (pulse.mechanics > previous.mechanics) {
      changes.push(pulse.lastMechanicName
        ? `Появился механик: ${pulse.lastMechanicName} — его уже можно назначать`
        : "Появился новый механик — его уже можно назначать");
    }
    if (pulse.mechanics < previous.mechanics) changes.push("Механику закрыли доступ — он больше не назначается");
    if (pulse.queue > previous.queue) changes.push("В очереди новое задание");
    if (pulse.queue < previous.queue) changes.push("Работа закрыта — задание ушло из очереди");
    if (pulse.bookings > previous.bookings) changes.push("Клиент записался из приложения");
    if (pulse.shifts !== previous.shifts) changes.push("Смены механиков изменились");
    if (!changes.length) return;
    setPulseNotice(changes.join(" · "));
    // Звук сам смотрит на настройку браузера, и лишняя проверка здесь только
    // держала sound в зависимостях: каждое нажатие на динамик пересоздавало
    // опрос и слало новый залп запросов.
    //
    // Звучит он только на пришедшую работу — новое задание в очереди или запись
    // из приложения. Раньше сигнал «заказ создан» раздавался и на смены с
    // механиками: через несколько секунд после собственного нажатия менеджер
    // слышал звук о заказе, которого никто не создавал.
    if (pulse.queue > previous.queue || pulse.bookings > previous.bookings) playOrderCreated();
    await refreshDesk();
  }, [refreshDesk]);

  // Каталог пустой — модалка просит его заново. Не чаще раза в пять секунд:
  // эффект модалки может сработать несколько раз, пока ответ в пути.
  const catalogReloadAt = useRef(0);
  const reloadCatalog = useCallback(() => {
    if (Date.now() - catalogReloadAt.current < 5_000) return;
    catalogReloadAt.current = Date.now();
    void refreshDesk();
  }, [refreshDesk]);

  useEffect(() => {
    // Правило видит вызов функции, которая где-то внутри трогает состояние, и
    // считает его синхронным setState в теле эффекта. На деле все setState
    // здесь стоят после await fetch — то есть уже в колбэке внешнего события,
    // ровно как правило и требует.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshDesk();
    void checkPulse();
    // Опрос вместо постоянного соединения: за стойкой один-два браузера, а
    // держать сокет на serverless пришлось бы оплачивать круглосуточно ради
    // четырёх счётчиков.
    const timer = window.setInterval(() => { if (!window.document.hidden) void checkPulse(); }, 5_000);
    // Менеджер вернулся во вкладку — обновляем сразу, не дожидаясь интервала.
    // Слушателя два, потому что одного не хватает: переключение вкладок внутри
    // окна даёт только visibilitychange, а возврат из WhatsApp или Kaspi на
    // Windows — только focus. Но возврат в окно нередко даёт оба события
    // подряд, и стойка обновлялась дважды; короткая задержка склеивает их в
    // одно обновление.
    let wake = 0;
    const onVisible = () => {
      if (window.document.hidden) return;
      window.clearTimeout(wake);
      wake = window.setTimeout(() => void refreshDesk(), 300);
    };
    window.addEventListener("focus", onVisible);
    window.document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(wake);
      window.removeEventListener("focus", onVisible);
      window.document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshDesk, checkPulse]);
  // Настройка звука лежит в браузере и читается только на клиенте: на сервере
  // её нет, поэтому состояние выставляется после монтирования.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { setSound(soundEnabled()); }, []);
  // Электромобиль больше не замок. Раньше эффект держал вид работ на «Только
  // фильтры», а чипы масла были выключены — BMW i3 REx (у NHTSA «Electric», но
  // с ДВС) и замену масла редуктора было не оформить. Теперь подбор, узнав
  // электромобиль, один раз ставит «Только фильтры» (applyElectricDefault), а
  // масло менеджер включает чипом, если оно нужно.

  /**
   * Поиск в разделе «Клиенты» — по мере ввода, но не на каждый символ.
   *
   * Менеджер набирает госномер целиком за секунду; запрос на каждую букву — это
   * восемь поисков подряд по телефонам, VIN и фамилиям, и отвечать на них база
   * будет по очереди. Ждём, пока человек остановится, и только тогда спрашиваем.
   * Все setState здесь стоят внутри таймера — то есть уже в колбэке события,
   * а не в теле эффекта.
   */
  useEffect(() => {
    // Раздел скрыт — не ходим в базу зря; откроют — загрузится свежий список,
    // уже с клиентом, которого завели минуту назад.
    if (workspaceView !== "clients") return;
    const query = clientsQuery.trim();
    const ticket = ++clientsSequence.current;
    // Сегменты — один раз на открытие раздела: считаются по всей базе.
    if (!query && segments === null) {
      void fetchWithTimeout("/api/manager/customer-segments", { cache: "no-store" })
        .then(async (response) => response.ok ? await response.json() as SegmentsReport : null)
        .then((report) => { if (report) setSegments(report); })
        .catch(() => undefined);
    }
    const timer = window.setTimeout(() => {
      // Одна буква совпадает с половиной базы — ждём вторую. А вот пустая
      // строка означает «покажи, кто был недавно»: сервер отдаёт последних
      // двадцать, и раздел не выглядит пустым сразу после приёмки.
      if (query.length === 1) {
        setClientsHits([]); setClientsSearched(false); setClientsNotice(""); setClientsBusy(false);
        return;
      }
      setClientsBusy(true);
      const url = query ? `/api/manager/customers?q=${encodeURIComponent(query)}` : "/api/manager/customers";
      void fetchWithTimeout(url, { cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) throw new Error("Поиск клиентов не ответил");
          return await response.json() as { customers?: ClientHit[] };
        })
        .then((payload) => {
          if (ticket !== clientsSequence.current) return;
          setClientsHits(payload.customers ?? []);
          setClientsSearched(true);
          setClientsNotice("");
        })
        .catch((cause: unknown) => {
          if (ticket !== clientsSequence.current) return;
          setClientsNotice(describeRequestError(cause, "Поиск не ответил — проверьте связь и повторите."));
        })
        .finally(() => { if (ticket === clientsSequence.current) setClientsBusy(false); });
    }, query.length < 2 ? 0 : 350);
    return () => window.clearTimeout(timer);
  }, [clientsQuery, workspaceView, segments, clientsRefresh]);

  /** true — сегменты обновились (и эффект поиска перезапустился сам, он зависит от segments). */
  async function reloadSegments(): Promise<boolean> {
    setSegmentsBusy(true);
    try {
      const response = await fetchWithTimeout("/api/manager/customer-segments", { cache: "no-store" });
      if (!response.ok) return false;
      setSegments(await response.json() as SegmentsReport);
      return true;
    } catch { /* останутся прежние цифры */ return false; } finally { setSegmentsBusy(false); }
  }

  /** Ссылку WhatsApp открыли — ждём подтверждения «отправил»: клик по ссылке ещё не отправка. */
  const [outreachOpened, setOutreachOpened] = useState<Record<number, boolean>>({});
  /** Написал клиенту сам по кнопке WhatsApp — отметить, чтобы рассылка не задублировала. */
  async function markManualOutreach(entry: SegmentEntry) {
    void fetchWithTimeout("/api/manager/customer-segments", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "manual", customerId: entry.customerId, vehicleId: entry.vehicleId, segment: entry.segment, message: entry.message }),
    }).then(() => reloadSegments()).catch(() => undefined);
  }

  async function sendSegmentOutreach(segment: CustomerSegment) {
    if (!segments) return;
    const eligible = segments.entries.filter((entry) => entry.segment === segment && (!entry.lastOutreachAt || Date.now() - new Date(entry.lastOutreachAt).getTime() > 30 * 86_400_000));
    if (!eligible.length) { setSegmentsNotice("Всем в этом сегменте уже писали за последние 30 дней."); return; }
    const confirmed = await actionDialog.confirm(`Отправить ${Math.min(eligible.length, 30)} ${eligible.length === 1 ? "сообщение" : eligible.length < 5 ? "сообщения" : "сообщений"} в WhatsApp клиентам «${SEGMENT_LABEL[segment]}»? Тем, кому писали за последние 30 дней, не уйдёт. Больше 30 за раз не отправляем — остальным в следующий запуск.`, { title: "Рассылка сегменту", confirmLabel: "Отправить" });
    if (!confirmed) return;
    setSegmentsBusy(true); setSegmentsNotice("");
    try {
      const response = await fetchWithTimeout("/api/manager/customer-segments", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "send", segment }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setSegmentsNotice(payload.error ?? "Рассылка не отправилась"); playError(); return; }
      // Сообщения уходят планировщиком по десять каждые 15 минут — клик
      // отвечает сразу, повторный клик дублей не даёт («уже в очереди»).
      setSegmentsNotice(`В очереди ${payload.queued}${payload.skipped?.length ? `, пропущено ${payload.skipped.length}` : ""}. Уйдут планировщиком по 10 каждые 15 минут — экран можно закрывать.`);
      await reloadSegments();
    } catch (cause) {
      setSegmentsNotice(describeRequestError(cause, "Рассылка не отправилась — проверьте связь."));
      playError();
    } finally { setSegmentsBusy(false); }
  }

  // Черновик восстанавливается один раз при открытии страницы, до того как
  // менеджер что-то введёт: иначе восстановление затёрло бы свежий ввод.
  const draftRestored = useRef(false);
  // Оформленный заказ закрывает черновик до прихода следующего клиента.
  // clearIntakeDraft() в createJob стирал запись, но эффект ниже тут же
  // отрабатывал заново (в форме остаются данные уже принятой машины) и писал
  // черновик обратно. После перезагрузки менеджер видел «Восстановлена
  // незаконченная приёмка» на оплаченный заказ и мог оформить его второй раз.
  const draftClosed = useRef(false);
  const pendingDraft = useRef<{ form: ManagerForm; scope: string; isEmpty: boolean; extra: IntakeExtras } | null>(null);
  const restoreDraft = useCallback(() => {
    if (draftRestored.current) return;
    draftRestored.current = true;
    const draft = readIntakeDraft<ManagerForm, IntakeExtras>();
    if (!draft) return;
    const restoredForm = draft.form;
    setForm(restoredForm);
    setScope(draft.scope as typeof scope);
    // Черновики, сохранённые до того, как в них появился подбор, несут одну
    // форму — они должны открываться, а не выбрасываться.
    const snapshot = draft.extra;
    if (snapshot) {
      setDocument(snapshot.document ?? null);
      setWithoutDocument(Boolean(snapshot.withoutDocument));
      setDocumentMode(snapshot.documentMode ?? (snapshot.withoutDocument ? "none" : "file"));
      setWorkshopId(snapshot.workshopId ?? "");
      setBreakIn(Boolean(snapshot.breakIn));
      setOilOnWorkshopAccount(Boolean(snapshot.oilOnWorkshopAccount));
      setStoNoChargeWorkshopId(snapshot.stoNoChargeWorkshopId ?? "");
      setPassportStatus(snapshot.passportStatus ?? "");
      setPassportFileName(snapshot.passportFileName ?? "");
      passportCache.current = snapshot.passportCache ?? {};
      // Подсветка сомнительных полей живёт вместе с разбором: менеджер уходил
      // к владельцу и вернулся — предупреждения о них никуда не делись.
      setPassportReview(snapshot.document ? passportCache.current[snapshot.document.hash]?.review ?? EMPTY_PASSPORT_REVIEW : EMPTY_PASSPORT_REVIEW);
      setLookup(snapshot.lookup ?? null);
      setDecodedVehicleSignals(snapshot.decodedVehicleSignals ?? {});
      setPowertrain(snapshot.powertrain ?? null);
      setEngineAspiration(snapshot.engineAspiration ?? null);
      setHighMileageAdvice(snapshot.highMileageAdvice ?? []);
      setHighMileageMatches(snapshot.highMileageMatches ?? []);
      setRavenolTypeId(snapshot.ravenolTypeId ?? "");
      setRavenolCandidates(snapshot.ravenolCandidates ?? []);
      setRavenolAllCandidates(snapshot.ravenolAllCandidates ?? []);
      setRavenolNarrowing(snapshot.ravenolNarrowing ?? null);
      // Коробка в черновике хранится позицией в списке. Черновики, записанные
      // до этого, несут только код модификации — их разбираем по нему, как
      // раньше; не нашли — менеджер выберет коробку заново.
      const restoredTransmissions = (snapshot.lookup?.oilSpecifications ?? []).filter((item) => item.system === "transmission");
      setTransmissionSpecIndex(typeof snapshot.transmissionSpecIndex === "number"
        ? snapshot.transmissionSpecIndex
        : restoredTransmissions.findIndex((item) => item.variantCode === snapshot.transmissionVariant));
      setEngineProductId(snapshot.engineProductId ?? 0);
      setTransmissionProductId(snapshot.transmissionProductId ?? 0);
      setEngineVolumeMl(snapshot.engineVolumeMl ?? 0);
      setTransmissionVolumeMl(snapshot.transmissionVolumeMl ?? 0);
      resetManualChoice({ ...NO_MANUAL_CHOICE, ...(snapshot.manualChoice ?? {}) });
      // Восстановленный подбор — основа, к которой RAVENOL при «Перепроверить» добавит своё.
      lookupBase.current = snapshot.lookup ?? null;
      // Ссылка на страницу чужого сайта из старого черновика нигде не нужна — не храним.
      const restoredCard = snapshot.ravenolCard ? { ...snapshot.ravenolCard, sourceUrl: "" } : null;
      ravenolCardRef.current = restoredCard;
      setRavenolCard(restoredCard);
      // Выбор в подборщике возвращается, только если карточка в черновике —
      // именно та модификация: тогда она снова «ручная» и автоподбор её не перебьёт.
      const podbor = snapshot.podbor && typeof snapshot.podbor.typeId === "string" ? snapshot.podbor : null;
      const podborCardBack = Boolean(podbor && snapshot.ravenolCard && snapshot.ravenolCard.typeId === podbor.typeId);
      ravenolCardManual.current = podborCardBack;
      if (podbor && podborCardBack) {
        setPodborPick({ typeId: podbor.typeId, years: String(podbor.years ?? ""), label: String(podbor.label ?? ""), vehicleKey: podbor.vehicleKey ?? null, filledCc: String(podbor.filledCc ?? "") });
        setCatalogPicked(true);
      }
      const codes = snapshot.catalogCodes;
      if (codes && typeof codes.engineCode === "string") {
        setCatalogEngineCode(codes.engineCode);
        setCatalogBodyCodes(Array.isArray(codes.bodyCodes) ? codes.bodyCodes.filter((code): code is string => typeof code === "string") : []);
        setCatalogFuelType(codes.fuelType === "gasoline" || codes.fuelType === "diesel" ? codes.fuelType : undefined);
      }
      // Картинка Oil Finder в черновик не пишется (она тяжёлая), а карточка
      // могла и вовсе не успеть прийти до ухода со страницы. По модификации
      // её отдаёт кэш сервера — дозапрашиваем, иначе справа пусто до «Перепроверить».
      // Карточку из подборщика не дозапрашиваем: typeId Oil Finder мог
      // указывать на другую модификацию и перезаписал бы выбор человека.
      if (snapshot.ravenolTypeId && !snapshot.ravenolCard?.imageDataUrl && !podborCardBack) {
        void followRavenolCard(snapshot.ravenolTypeId, ravenolFlowSequence.current, { delaysMs: [0, 2_000], reapply: false });
      }
      setVolumeOverrideReason(snapshot.volumeOverrideReason ?? "");
      setPriceOverrideReason(snapshot.priceOverrideReason ?? "");
      setWarrantyForJobCode(snapshot.warrantyForJobCode ?? "");
      // Механика возвращаем вместе с остальным заказом. Если его уже нет среди
      // назначаемых (смена кончилась, доступ закрыли), фоновое обновление
      // стойки поставит другого — как и для любого выбора, который перестал
      // быть действительным.
      setAmountKzt(snapshot.amountKzt ?? 0);
      setPaymentMethod(snapshot.paymentMethod ?? "kaspi");
      setPaymentReference(snapshot.paymentReference ?? "");
      setExtraServiceIds(Array.isArray(snapshot.extraServiceIds) ? snapshot.extraServiceIds : []);
      setExtraParts(snapshot.extraParts ?? {});
      setExtraFluids(snapshot.extraFluids ?? {});
      setExtraServicePriceOverride(snapshot.extraServicePriceOverride ?? {});
      if (snapshot.engineContainerKind) setEngineContainerKind(snapshot.engineContainerKind);
      if (snapshot.transmissionContainerKind) setTransmissionContainerKind(snapshot.transmissionContainerKind);
      setAmountEditedByHand(Boolean(snapshot.amountEditedByHand));
      // Подбор вернулся вместе с черновиком — гонять по каталогам заново незачем.
      if (snapshot.lookup) resolvedVin.current = normalizedVin(restoredForm.vin);
    }
    // Машины и история клиента в черновике не хранятся — они живут в базе и
    // подтягиваются по телефону, так что показывают текущее состояние, а не
    // снимок получасовой давности. Форму при этом трогать нельзя: раньше ответ
    // поиска переписывал её с нуля, и восстановленная приёмка обнулялась через
    // полсекунды после появления на экране — вместе с техпаспортом и подбором.
    if (restoredForm.phone) void findCustomer(restoredForm.phone, { keepForm: true }).catch(() => undefined);
    setVehicleNotice("Восстановлена незаконченная приёмка — проверьте данные перед оформлением.");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Восстановление откладывается на микрозадачу: менять состояние прямо в теле
  // эффекта нельзя, а на сервере черновика и вовсе нет — он живёт в браузере.
  useEffect(() => { void Promise.resolve().then(restoreDraft); }, [restoreDraft]);

  // Подборщик — главный выбор новой машины: его код подтягиваем в простое
  // страницы, чтобы окно открывалось сразу, но первый экран его не ждал.
  useEffect(() => {
    if (typeof window.requestIdleCallback === "function") {
      const idle = window.requestIdleCallback(preloadPodborPicker, { timeout: 4_000 });
      return () => window.cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(preloadPodborPicker, 1_500);
    return () => window.clearTimeout(timer);
  }, []);

  // Экран оформленного заказа возвращается вместе со страницей. Черновик при
  // этом считается закрытым: приёмка уже оплачена, и писать её обратно нельзя.
  useEffect(() => {
    const saved = readLastResult();
    if (!saved) return;
    draftClosed.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setResult(saved);
  }, []);

  // Каждое изменение приёмки уходит в черновик: специально сохранять не нужно.
  // Хранится не только форма — иначе возврат с чужой страницы стоил бы новой
  // загрузки техпаспорта, нового подбора по каталогам и повторного выбора масла.
  useEffect(() => {
    if (!draftRestored.current || draftClosed.current) return;
    const extra: IntakeExtras = {
      document, withoutDocument, documentMode, workshopId, breakIn, oilOnWorkshopAccount, stoNoChargeWorkshopId, passportStatus, passportFileName, passportCache: passportCache.current,
      lookup, decodedVehicleSignals, powertrain, engineAspiration, highMileageAdvice, highMileageMatches,
      ravenolTypeId, ravenolCandidates, ravenolAllCandidates, ravenolNarrowing,
      transmissionVariant, transmissionSpecIndex, engineProductId, transmissionProductId, engineVolumeMl, transmissionVolumeMl,
      // data:-картинка тяжёлая и пишется на каждое нажатие — её нет; короткий
      // адрес картинки из подборщика RAVENOL оставляем.
      manualChoice, ravenolCard: ravenolCard ? { ...ravenolCard, imageDataUrl: ravenolCard.imageDataUrl?.startsWith("data:") ? null : ravenolCard.imageDataUrl } : null,
      volumeOverrideReason, priceOverrideReason, warrantyForJobCode, amountKzt, paymentMethod, paymentReference,
      extraServiceIds, extraParts, extraFluids, extraServicePriceOverride, engineContainerKind, transmissionContainerKind, amountEditedByHand,
      podbor: podborPick, catalogCodes: { engineCode: catalogEngineCode, bodyCodes: catalogBodyCodes, fuelType: catalogFuelType },
    };
    // Пустота считается по всему черновику, а не по одной форме. Менеджер
    // нередко начинает с вида работ или с подбора по каталогу — такой черновик
    // стирался целиком, и выбранные работы перехода на другую страницу не
    // переживали. Поля сравниваем по значениям: порядок ключей в объекте формы
    // не должен решать, есть черновик или нет.
    const formUntouched = (Object.keys(emptyForm) as Array<keyof ManagerForm>).every((key) => form[key] === emptyForm[key]);
    const draft = { form, scope, extra, isEmpty: formUntouched && scope === "engine" && !document && !withoutDocument && !lookup && extraServiceIds.length === 0 };
    pendingDraft.current = draft;
    const timer = window.setTimeout(() => {
      // Заказ мог закрыться, пока тикал таймер: тогда писать уже нечего.
      if (draftClosed.current) return;
      writeIntakeDraft(draft);
      pendingDraft.current = null;
    }, DRAFT_WRITE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [form, scope, document, withoutDocument, documentMode, workshopId, breakIn, oilOnWorkshopAccount, stoNoChargeWorkshopId, passportStatus, passportFileName, lookup, decodedVehicleSignals,
    powertrain, engineAspiration, highMileageAdvice, highMileageMatches, ravenolTypeId, ravenolCandidates,
    ravenolAllCandidates, ravenolNarrowing, transmissionVariant, transmissionSpecIndex, engineProductId, transmissionProductId,
    engineVolumeMl, transmissionVolumeMl, manualChoice, ravenolCard, volumeOverrideReason, priceOverrideReason, warrantyForJobCode,
    amountKzt, paymentMethod, paymentReference, extraServiceIds, extraParts, extraFluids, extraServicePriceOverride,
    engineContainerKind, transmissionContainerKind, amountEditedByHand, podborPick, catalogEngineCode, catalogBodyCodes, catalogFuelType]);

  // Уход на другую страницу — ровно тот случай, ради которого черновик и
  // заведён, а отложенная запись могла не успеть: дописываем при закрытии
  // экрана то, что ещё висит в очереди.
  useEffect(() => () => { if (pendingDraft.current) writeIntakeDraft(pendingDraft.current); }, []);

  async function loadShifts() {
    // Табель читают три места сразу: раскрытие панели, фоновое обновление
    // стойки и ответ на нажатие. Раньше выигрывал тот, кто ответил последним,
    // и медленный запрос, ушедший ДО открытия смены, возвращал строку в «не на
    // смене» — смена в базе открыта, а на экране будто не нажимал.
    const ticket = ++shiftsSequence.current;
    try {
      const response = await fetchForScreen("/api/manager/shifts", { cache: "no-store" });
      const rows = response.ok ? (await response.json()).mechanics ?? [] : null;
      if (ticket !== shiftsSequence.current) return;
      if (rows) { setShifts(rows); setShiftsLoadNote(""); return; }
      // Неудачное чтение табеля — не отказ действия: подтверждение открытой
      // смены оно перебивать не должно.
      setShiftsLoadNote(response.status === 401
        ? "Сессия истекла — войдите заново, чтобы видеть табель."
        : `Цифры за смену не обновились: сервер ответил ${response.status}. Уже открытые смены это не отменяет — попробуйте обновить чуть позже.`);
    } catch (cause) {
      if (ticket !== shiftsSequence.current) return;
      setShiftsLoadNote(describeRequestError(cause, "Цифры за смену не обновились — проверьте связь."));
    }
  }

  /**
   * Молча пересобрать снимок счётчиков стойки.
   *
   * Собственное действие менеджера пульс видел как чужое изменение и через
   * пять секунд сообщал «Смены механиков изменились» со звуком нового заказа,
   * затирая подтверждение нажатия. Снимок после действия пересобирается без
   * сообщений и без звука.
   */
  async function syncPulseSnapshot() {
    const pulse = await fetchWithTimeout("/api/manager/pulse", { cache: "no-store" })
      .then((response) => response.ok ? response.json() : null).catch(() => null);
    if (pulse) deskPulse.current = pulse;
  }

  async function toggleShift(row: ShiftRow) {
    // Пока летит один запрос, остальные кнопки в табеле тоже заблокированы —
    // иначе нажатие на второго механика молча ничего не делало.
    if (shiftBusyId) return;
    setShiftBusyId(row.mechanicId);
    setShiftNotice("");
    // Кнопка блокируется на время запроса, и разблокировать её обязан любой
    // исход. Раньше сорвавшийся запрос уносил исключение наружу, кнопка
    // оставалась серой навсегда, и смену нельзя было открыть до перезагрузки
    // страницы — а что именно случилось, менеджер не видел вовсе.
    try {
      const response = await fetchWithTimeout("/api/manager/shifts", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mechanicId: row.mechanicId, action: row.onShift ? "close" : "open" }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) {
        // Двенадцатичасовая сессия кончилась прямо посреди работы: раньше
        // кнопка просто не срабатывала, и понять причину было невозможно.
        // Уводим на вход сразу — после него менеджер вернётся на это же место.
        setShiftError("Сессия истекла — открываем вход…");
        window.location.assign("/staff-login?next=/manager");
        return;
      }
      if (!response.ok) {
        setShiftError(payload.error ?? `Не удалось изменить смену: сервер ответил ${response.status}.`);
        return;
      }
      setShiftError("");
      setShiftNotice(row.onShift ? `${row.name}: смена закрыта.` : `${row.name}: смена открыта.`);
      // Экран меняется сразу, не дожидаясь двух запросов: сервер уже подтвердил
      // смену, и заставлять человека смотреть на старую кнопку «Закрыть смену»
      // и счётчик «1 на смене» ещё секунду — значит делать вид, что ничего не
      // произошло. Точные цифры подтянутся следом.
      const nowOnShift = !row.onShift;
      setShifts((current) => current.map((entry) => entry.mechanicId === row.mechanicId
        ? { ...entry, onShift: nowOnShift, startedAt: nowOnShift ? new Date().toISOString() : null, shift: nowOnShift ? entry.shift : null }
        : entry));
      setMechanics((current) => current.map((mechanic) => mechanic.id === row.mechanicId
        ? { ...mechanic, onShift: nowOnShift }
        : mechanic));
      void loadShifts();
      void syncPulseSnapshot();
      // Список назначения тоже перестраивается: на смене — выше.
      void fetchForScreen("/api/manager/bootstrap", { cache: "no-store" })
        // Ответ 401 или 500 — тоже разбираемый JSON, только полей в нём нет.
        // Раньше из такого ответа доставался пустой список, и сразу после
        // успешно открытой смены полоска механиков превращалась в «Механики не
        // заведены», а список назначения пустел — без единого сообщения.
        .then((response) => response.ok ? response.json() : null)
        .then((bootstrap) => {
          if (!bootstrap) return;
          setMechanics(bootstrap.mechanics ?? []);
          setMechanicsLoaded(true);
          writeViewCache(MECHANICS_CACHE_KEY, (bootstrap.mechanics ?? []) as Mechanic[]);
          setBootstrapWarnings(bootstrap.configurationWarnings ?? []);
        })
        .catch(() => undefined);
    } catch (cause) {
      setShiftError(describeRequestError(cause, "Не удалось изменить смену — проверьте связь и попробуйте ещё раз."));
    } finally {
      setShiftBusyId(0);
    }
  }

  /** Запись работы вместо механика: пробег и объёмы со слов, причина — в журнал. */
  async function submitStandIn() {
    if (!standIn) return;
    // Пробег можно не называть — одометр не всегда виден. Пусто = «не сверяли»,
    // как и в экране механика; выдуманная цифра хуже честной пустоты.
    const mileageKm = standIn.mileageKm ? Number(standIn.mileageKm) : null;
    if (mileageKm !== null && (!Number.isFinite(mileageKm) || mileageKm <= 0)) { setQueueNotice("Пробег — только цифры, или оставьте поле пустым"); return; }
    // Кто делал — обязательно: за ним ставка и фамилия в бланке. Комментарий — нет.
    if (!standIn.mechanicId) { setQueueNotice("Выберите механика, который делал работу"); playError(); return; }
    const items = (standIn.job.pendingItems ?? [])
      .map((item) => ({ itemId: item.id, actualVolumeMl: Number(standIn.volumes[item.id] ?? item.expectedVolumeMl ?? 0) }))
      .filter((item) => item.actualVolumeMl > 0);
    setStandInBusy(true);
    const send = async (mileageConfirmed: boolean) => fetchWithTimeout("/api/mechanic/complete-job", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jobId: standIn.job.id, mileageKm, items, standInReason: standIn.reason.trim(), mileageConfirmed,
        // Объём вне коридора ±10 % — с причиной, а не «удобной» цифрой.
        ...(standIn.volumeReason.trim() ? { volumeOverrideReason: standIn.volumeReason.trim() } : {}),
        standInMechanicId: standIn.mechanicId,
      }),
    });
    // Обрыв связи гасил кнопку навсегда: сброс busy стоял после запроса, а
    // отказ до него не доходил — менеджер не видел ни ошибки, ни живой кнопки
    // и перезагружал страницу наугад.
    try {
      let response = await send(false);
      let payload = await response.json().catch(() => ({}));
      if (!response.ok && payload.code === "mileage_jump" && await actionDialog.confirm(`${payload.error}

Подтвердить этот пробег как верный?`)) {
        response = await send(true);
        payload = await response.json().catch(() => ({}));
      }
      if (!response.ok) { setQueueNotice(payload.error ?? "Не удалось записать работу"); playError(); return; }
      setQueueNotice(payload.status === "partial"
        ? `${standIn.job.code}: записано. ${payload.message ?? ""}`
        : `${standIn.job.code}: готово, работа за ${mechanics.find((mechanic) => mechanic.id === standIn.mechanicId)?.name || standIn.job.mechanicName || "механиком"}.${payload.nextServiceKm ? ` Следующая замена около ${Number(payload.nextServiceKm).toLocaleString("ru-KZ")} км.` : ""}${payload.whatsapp?.sent ? " Клиенту ушло сообщение в WhatsApp." : ""}`);
      setStandIn(null);
      await reloadQueue();
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Работа не записана — проверьте связь и повторите."));
      playError();
    } finally {
      setStandInBusy(false);
    }
  }

  async function reloadQueue() {
    // Неуспешный ответ тоже приходит валидным JSON, только без очереди внутри.
    // Раньше из него доставался пустой массив, и очередь заданий молча
    // исчезала с экрана сразу после успешного действия.
    const data = await fetchForScreen("/api/manager/bootstrap", { cache: "no-store" })
      .then((response) => response.ok ? response.json() : null).catch(() => null);
    if (data) { setQueue(data.queue ?? []); setQueueUpdatedAt(Date.now()); setRecommendations(data.recommendations ?? []); if (data.extraServicePrices) setExtraServicePrices(data.extraServicePrices); return; }
    // Подтверждение действия важнее: дописываемся к нему, а не затираем.
    setQueueNotice((current) => current
      ? `${current} Очередь не обновилась — нажмите «Обновить».`
      : "Очередь не обновилась — проверьте связь и нажмите «Обновить».");
  }

  /**
   * Отдать задание механику или передать другому (08.10.2026, вместо QR):
   * менеджер выбирает в карточке очереди. Ставку при «Готово» получит тот,
   * кто стоит на задании в этот момент.
   */
  async function assignMechanic(job: QueueJob, mechanicId: number) {
    if (!mechanicId || mechanicId === Number(job.mechanicId) || assignBusyId) return;
    setAssignBusyId(job.id);
    setQueueNotice("");
    setError("");
    try {
      const response = await fetchWithTimeout("/api/manager/job-reassign", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId: job.id, mechanicId }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(payload.error ?? `Механика не удалось поставить (ответ сервера ${response.status})`);
        playError();
        return;
      }
      setQueue((current) => current.map((entry) => entry.id === job.id ? { ...entry, mechanicId, mechanicName: payload.to ?? entry.mechanicName } : entry));
      setQueueNotice(`${job.code}: задание у ${payload.to}${payload.from && payload.from !== payload.to ? ` (было у ${payload.from})` : ""}.`);
      await reloadQueue();
    } catch (cause) {
      setError(describeRequestError(cause, "Механика не удалось поставить — проверьте связь и попробуйте ещё раз."));
      playError();
    } finally {
      setAssignBusyId(0);
    }
  }

  /**
   * Исправление суммы платежа: старый платёж сторнируется, рядом встаёт новый
   * с верной цифрой. Выручка владельца пересчитывается сама.
   */
  /**
   * Отмена позиции, которую делать не будут: клиент отказался от коробки,
   * жидкости не нашлось. Масло возвращается в остаток, а если это была
   * последняя незакрытая позиция — работа закрывается по факту сделанного.
   */
  async function cancelJobItem(job: QueueJob, item: { id: number; system: string }) {
    const label = item.system === "engine" ? "двигатель" : "коробку";
    const reason = await actionDialog.prompt(`Не будем менять ${label} по заказу ${job.code}? Напишите причину — она попадёт в журнал.`, "", { title: "Снять позицию с заказа", inputLabel: "Причина", confirmLabel: "Снять позицию", destructive: true });
    if (!reason || reason.trim().length < 5) { setQueueNotice("Нужна причина не короче 5 символов"); return; }
    // Без своего catch отказ по таймауту не доезжал до экрана вообще: страж
    // молчит на обрыве, который сам же и запросил fetchWithTimeout.
    try {
      const response = await fetchWithTimeout("/api/manager/job-item-cancel", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: item.id, reason: reason.trim() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setQueueNotice(payload.error ?? "Не удалось отменить позицию"); playError(); return; }
      const blankNote = payload.jobClosed && payload.whatsapp && payload.whatsapp.sent === false ? ` ${payload.whatsapp.error ?? "Бланк клиенту не ушёл — отправьте вручную."}` : "";
      setQueueNotice(payload.jobClosed
        ? `${payload.jobCode}: позиция отменена, работа закрыта по сделанному. В остаток вернулось ${(payload.releasedMl / 1000).toLocaleString("ru-KZ")} л.${blankNote}`
        : `${payload.jobCode}: позиция отменена, в остаток вернулось ${(payload.releasedMl / 1000).toLocaleString("ru-KZ")} л.`);
      await reloadQueue();
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Позиция не отменена — проверьте связь и повторите."));
      playError();
    }
  }

  /**
   * Снять услугу с работы: отметили лишнее или клиент передумал до поста.
   * Деталь вернётся на склад, доплата только под эту услугу отменится — и
   * менеджер увидит, сколько вернуть клиенту.
   */
  async function removeJobService(job: QueueJob, service: NonNullable<QueueJob["extraServices"]>[number]) {
    const question = `Снять «${service.label}» с работы ${job.code}?`
      + (service.partSku ? ` Деталь ${service.partSku} вернётся на склад.` : "")
      + (service.fluidName && (service.fluidVolumeMl ?? 0) > 0 ? ` ${service.fluidName} ${((service.fluidVolumeMl ?? 0) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л вернётся в тару.` : "")
      + (service.paymentId && service.paymentId !== job.paymentId
        ? " Доплата под эту услугу вернётся клиенту: возврат запишется сам — останется выдать деньги."
        : " Сумма заказа не меняется — если клиенту надо вернуть за эту услугу, оформите через «Исправить сумму» или «Возврат».");
    if (!window.confirm(question)) return;
    const key = `${job.id}:${service.id}`;
    setRemovingService(key);
    setQueueNotice("");
    try {
      const response = await fetchWithTimeout("/api/manager/job-services", {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: job.id, serviceId: service.id }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; partReturned?: boolean; cancelledPaymentKzt?: number };
      if (response.status === 401) { setQueueNotice("Вход менеджера истёк — войдите заново и повторите"); return; }
      if (!response.ok) throw new Error(payload.error ?? "Услуга не снята");
      setQueueNotice(`${job.code}: «${service.label}» снята${payload.partReturned ? `, ${service.partSku} вернулся на склад` : ""}${payload.cancelledPaymentKzt ? `. Возврат ${payload.cancelledPaymentKzt.toLocaleString("ru-KZ")} ₸ записан — выдайте деньги клиенту, «Возврат денег» оформлять не нужно` : ""}.`);
      await refreshDesk();
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Услуга не снята — повторите"));
    } finally {
      setRemovingService("");
    }
  }

  async function submitAddServices() {
    // Второй клик, пока первый в пути, давал вторую доплату и второе списание.
    if (!addingTo || addingBusy) return;
    if (addingTo.serviceIds.length === 0) { setQueueNotice("Отметьте хотя бы одну услугу"); return; }
    const badFluid = addingTo.serviceIds.find((id) => fluidPickIssue(addingTo.fluids[id]));
    if (badFluid) { setQueueNotice(`«${EXTRA_SERVICES.find((service) => service.id === badFluid)?.label ?? "Услуга"}»: ${fluidPickIssue(addingTo.fluids[badFluid])}`); return; }
    const amount = Number(addingTo.amountKzt.replace(/\s/g, "").replace(",", "."));
    if (!Number.isFinite(amount) || amount < 0) { setQueueNotice("Доплата — число, ноль если услуга уже в сумме"); return; }
    setAddingBusy(true);
    setQueueNotice("");
    try {
      const response = await fetchWithTimeout("/api/manager/job-services", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: addingTo.job.id, serviceIds: addingTo.serviceIds, amountKzt: Math.round(amount), paymentMethod: addingTo.paymentMethod,
          parts: Object.fromEntries(Object.entries(addingTo.parts).filter(([id, itemId]) => addingTo.serviceIds.includes(id) && itemId > 0)),
          fluids: fluidsForRequest(addingTo.fluids, addingTo.serviceIds) }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; added?: Array<{ label: string }>; paymentId?: number | null; warnings?: string[] };
      if (response.status === 401) { setQueueNotice("Вход менеджера истёк — войдите заново и повторите"); return; }
      if (!response.ok) throw new Error(payload.error ?? "Услуга не добавлена");
      const labels = (payload.added ?? []).map((service) => service.label).join(", ");
      // Недостача жидкости по книге и чужая категория больше не отказ, а
      // предупреждение — менеджер должен его увидеть, а не узнать из журнала.
      const warnings = Array.isArray(payload.warnings) ? payload.warnings.filter(Boolean) : [];
      setQueueNotice(`${addingTo.job.code}: добавлено — ${labels || "услуги уже были в заказе"}${payload.paymentId ? `, доплата ${Math.round(amount).toLocaleString("ru-KZ")} ₸ принята` : ""}. Механик увидит это в задании, клиент — в истории.${warnings.length ? ` Внимание: ${warnings.join(" ")}` : ""}`);
      setAddingTo(null);
      await refreshDesk();
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Услуга не добавлена — повторите"));
    } finally {
      setAddingBusy(false);
    }
  }

  /** Цена работы для этого заказа: договорились иначе, чем в прайсе. Прайс не трогаем. */
  async function editServicePrice(serviceId: string, label: string) {
    const current = extraServicePriceOverride[serviceId] ?? extraServicePrices[serviceId] ?? 0;
    const answer = await actionDialog.prompt(`${label}: цена работы для этого заказа, ₸. Пусто — вернуть цену из прайса${extraServicePrices[serviceId] ? ` (${formatMoney(extraServicePrices[serviceId])})` : " (не задана)"}.`,
      current > 0 ? String(Math.round(current / 100)) : "", { title: "Цена работы", inputLabel: "Цена, ₸", confirmLabel: "Применить" });
    if (answer === null) return;
    const trimmed = answer.replace(/\s/g, "").replace(",", ".");
    setExtraServicePriceOverride((prev) => {
      const next = { ...prev };
      if (!trimmed) { delete next[serviceId]; return next; }
      const kzt = Number(trimmed);
      if (!Number.isFinite(kzt) || kzt < 0) return prev;
      next[serviceId] = Math.round(kzt * 100);
      return next;
    });
    // Сумма к оплате пересчитывается сама, если менеджер её ещё не правил руками.
    if (!extraServiceIds.includes(serviceId)) toggleExtraService(serviceId, true);
  }

  async function correctPayment(job: QueueJob) {
    const amount = await actionDialog.prompt(`Верная сумма по заказу ${job.code} (${job.make} ${job.model}, ${job.plate}), ₸`, "", { title: "Исправить платёж", inputLabel: "Новая сумма, ₸", confirmLabel: "Продолжить" });
    if (!amount) return;
    const amountKzt = Number(amount.replace(/\s/g, "").replace(",", "."));
    if (!Number.isFinite(amountKzt) || amountKzt < 0) { setQueueNotice("Введите сумму числом"); return; }
    const reason = await actionDialog.prompt("Почему исправляем сумму? (попадёт в журнал)", "", { title: "Причина изменения платежа", inputLabel: "Причина", confirmLabel: "Сохранить сумму" });
    if (!reason || reason.trim().length < 5) { setQueueNotice("Нужна причина не короче 5 символов"); return; }
    // Деньги: молчание вместо ответа здесь опаснее всего — менеджер повторит
    // исправление, не зная, прошло первое или нет.
    try {
      const response = await fetchWithTimeout("/api/manager/payment-correction", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: job.id, amountKzt: Math.round(amountKzt), reason: reason.trim() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setQueueNotice(payload.error ?? "Не удалось исправить платёж"); playError(); return; }
      setQueueNotice(`${payload.jobCode}: сумма исправлена с ${Math.round(payload.fromTiyn / 100).toLocaleString("ru-KZ")} ₸ на ${Math.round(payload.toTiyn / 100).toLocaleString("ru-KZ")} ₸.`);
      await reloadQueue();
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Сумма не исправлена — проверьте связь и откройте заказ заново, прежде чем повторять."));
      playError();
    }
  }

  /**
   * Возврат денег клиенту без отмены работы: клиент отказался от части
   * заказа, недолили, компенсация. Пока Kaspi Pay API нет, перевод менеджер
   * делает руками, а здесь фиксирует факт — сумму, способ, причину.
   */
  async function refundPayment(target: { id: number; code: string; make: string; model: string; plate: string }, afterwards?: () => Promise<void>) {
    setQueueNotice("");
    let available = 0;
    let paidMethod = "cash";
    try {
      const lookup = await fetchWithTimeout(`/api/manager/payment-refund?jobId=${target.id}`);
      const state = await lookup.json().catch(() => ({}));
      if (!lookup.ok) { setQueueNotice(state.error ?? "Не удалось прочитать платёж по заказу"); playError(); return; }
      available = Number(state.availableTiyn ?? 0);
      paidMethod = String(state.paymentMethod ?? "cash");
      if (available <= 0) {
        await actionDialog.alert(`По заказу ${target.code} возвращать нечего: оплачено ${formatMoney(Number(state.paidTiyn ?? 0))}, уже возвращено ${formatMoney(Number(state.refundedTiyn ?? 0))}.`, { title: "Возврат невозможен" });
        return;
      }
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Платёж по заказу не прочитался — проверьте связь."));
      playError();
      return;
    }
    const amount = await actionDialog.prompt(`Возврат по заказу ${target.code} (${target.make} ${target.model}, ${target.plate}). Можно вернуть до ${formatMoney(available)}.`,
      String(Math.round(available / 100)), { title: "Возврат денег клиенту", inputLabel: "Сумма возврата, ₸", confirmLabel: "Продолжить" });
    if (amount === null) return;
    const amountKzt = Math.round(Number(amount.replace(/\s/g, "").replace(",", ".")));
    if (!Number.isFinite(amountKzt) || amountKzt <= 0) { setQueueNotice("Введите сумму возврата числом больше нуля"); return; }
    if (amountKzt * 100 > available) { setQueueNotice(`Вернуть можно не больше ${formatMoney(available)}`); return; }
    const methodLabels: Record<string, string> = { kaspi: "Kaspi", cash: "наличными", card: "на карту", transfer: "переводом", other: "другим способом" };
    const methodAnswer = await actionDialog.prompt("Как вернули деньги: Kaspi, наличными, на карту или переводом? Обычно — тем же способом, каким платили.",
      methodLabels[paidMethod] ?? "наличными", { title: "Способ возврата", inputLabel: "Способ", confirmLabel: "Продолжить" });
    if (methodAnswer === null) return;
    const lower = methodAnswer.trim().toLowerCase();
    const method = /kaspi|касп/.test(lower) ? "kaspi" : /нал/.test(lower) ? "cash" : /карт|pos|терминал/.test(lower) ? "card" : /перев/.test(lower) ? "transfer" : /^\s*$/.test(lower) ? paidMethod : "other";
    const reason = await actionDialog.prompt("Почему возвращаем? Причина попадёт в журнал и в приложение клиенту.", "", { title: "Причина возврата", inputLabel: "Причина", confirmLabel: "Записать возврат", destructive: true });
    if (!reason || reason.trim().length < 5) { if (reason !== null) setQueueNotice("Нужна причина не короче 5 символов"); return; }
    const refundBody = { jobId: target.id, amountKzt, method, reason: reason.trim() };
    try {
      const response = await fetchWithTimeout("/api/manager/payment-refund", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...refundBody, requestId: attemptRequestId(refundAttempt, refundBody) }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setQueueNotice(payload.error ?? "Не удалось записать возврат"); playError(); return; }
      refundAttempt.current = null;
      const left = Number(payload.remainingTiyn ?? 0);
      setQueueNotice(`${payload.jobCode}: возврат ${formatMoney(Number(payload.amountTiyn ?? 0))} ${methodLabels[String(payload.method)] ?? ""} записан.${left > 0 ? ` По заказу ещё можно вернуть ${formatMoney(left)}.` : " Платёж возвращён полностью."}`);
      await afterwards?.();
    } catch (cause) {
      setQueueNotice(describeRequestError(cause, "Возврат не записан — проверьте связь и посмотрите карточку клиента, прежде чем повторять."));
      playError();
    }
  }

  async function cancelJob(job: QueueJob) {
    const reason = await actionDialog.prompt(`Отменить заказ ${job.code} (${job.make} ${job.model}, ${job.plate})?

Напишите причину — она попадёт в журнал и в приложение клиенту.`, "", { title: "Отмена заказа", inputLabel: "Причина отмены", confirmLabel: "Продолжить отмену", destructive: true });
    if (!reason || reason.trim().length < 5) {
      if (reason !== null) setQueueNotice("Причина отмены — не короче 5 символов.");
      return;
    }
    // Деньги — по решению менеджера, но с подсказкой: если механик успел
    // сделать половину, сервер предлагает вернуть только за несделанное.
    // Раньше вопрос был «да/нет», и «Отмена» на нём означала «отменить заказ
    // без возврата», а не «прервать» — менеджер, передумав, терял заказ.
    let refund = false;
    let refundAmountKzt = 0;
    try {
      const preview = await fetchWithTimeout(`/api/manager/job-cancel?jobId=${job.id}`);
      const hint = await preview.json().catch(() => ({})) as { availableTiyn?: number; suggestedRefundTiyn?: number; doneItems?: number; totalItems?: number; doneValueTiyn?: number };
      const availableKzt = Math.round((hint.availableTiyn ?? 0) / 100);
      if (preview.ok && availableKzt > 0) {
        const suggestedKzt = Math.round((hint.suggestedRefundTiyn ?? hint.availableTiyn ?? 0) / 100);
        const doneNote = hint.doneItems
          ? `\nМеханик уже сделал ${hint.doneItems} из ${hint.totalItems} позиций — сделанное стоит около ${Math.round((hint.doneValueTiyn ?? 0) / 100).toLocaleString("ru-KZ")} ₸.`
          : "";
        const answer = await actionDialog.prompt(`Принято по заказу: ${availableKzt.toLocaleString("ru-KZ")} ₸.${doneNote}\n\nСколько вернули клиенту, ₸? 0 — деньги остались в кассе.`,
          String(suggestedKzt), { title: "Возврат оплаты", inputLabel: "Вернули, ₸", confirmLabel: "Отменить заказ", destructive: true });
        // «Отмена» здесь — прервать всю операцию, заказ остаётся как был.
        if (answer === null) return;
        const parsedAmount = Number(String(answer).replace(/\s/g, "").replace(",", "."));
        if (!Number.isFinite(parsedAmount) || parsedAmount < 0) { setQueueNotice("Сумма возврата — число, 0 если деньги остались в кассе."); return; }
        if (parsedAmount > availableKzt) { setQueueNotice(`Вернуть можно не больше ${availableKzt.toLocaleString("ru-KZ")} ₸.`); return; }
        refund = parsedAmount > 0;
        refundAmountKzt = Math.round(parsedAmount);
      }
    } catch {
      // Подсказка не доехала — спросим по-старому, но с явным «прервать».
      const decision = await actionDialog.prompt("Сколько вернули клиенту, ₸? 0 — деньги остались в кассе.", "0", { title: "Возврат оплаты", inputLabel: "Вернули, ₸", confirmLabel: "Отменить заказ", destructive: true });
      if (decision === null) return;
      const parsedAmount = Number(String(decision).replace(/\s/g, "").replace(",", "."));
      refund = Number.isFinite(parsedAmount) && parsedAmount > 0;
      refundAmountKzt = refund ? Math.round(parsedAmount) : 0;
    }
    setQueueNotice("");
    try {
      const response = await fetchWithTimeout("/api/manager/job-cancel", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: job.id, reason: reason.trim(), refund, refundAmountKzt: refund ? refundAmountKzt : undefined }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setQueueNotice(payload.error ?? "Не удалось отменить заказ"); return; }
      const litres = payload.releasedMl ? ` Масло вернулось в остаток: ${(payload.releasedMl / 1000).toLocaleString("ru-KZ")} л.` : "";
      const money = payload.refundedTiyn ? ` Возврат ${(payload.refundedTiyn / 100).toLocaleString("ru-KZ")} ₸.` : "";
      setQueueNotice(`Заказ ${payload.jobCode} отменён.${litres}${money} Машину можно принимать заново.`);
      await reloadQueue();
    } catch (cause) {
      // Экран после обрыва показывал прежнюю очередь без единого слова, и
      // менеджер считал заказ отменённым.
      setQueueNotice(describeRequestError(cause, "Заказ не отменён — проверьте связь и обновите очередь."));
      playError();
    }
  }

  async function correctMileage(vehicle: Vehicle) {
    const value = await actionDialog.prompt(
      `Исправить пробег ${vehicle.make} ${vehicle.model} (${vehicle.plate}).
Сейчас в карточке: ${vehicle.mileageKm.toLocaleString("ru-KZ")} км.
Введите верный пробег:`,
      String(vehicle.mileageKm),
    );
    if (!value) return;
    const mileageKm = Number(String(value).replace(/\D/g, ""));
    if (!Number.isFinite(mileageKm) || mileageKm <= 0) { setVehicleNotice("Пробег — только цифры."); return; }
    const reason = await actionDialog.prompt("Почему исправляем? Причина попадёт в журнал.", "Опечатка механика", { title: "Исправить пробег", inputLabel: "Причина", confirmLabel: "Сохранить пробег" });
    if (!reason || reason.trim().length < 5) {
      if (reason !== null) setVehicleNotice("Причина — не короче 5 символов.");
      return;
    }
    try {
      const response = await fetchWithTimeout("/api/manager/mileage-correction", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vehicleId: vehicle.id, mileageKm, reason: reason.trim() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setVehicleNotice(payload.error ?? "Не удалось исправить пробег"); return; }
      setVehicleNotice(`Пробег ${payload.plate}: ${Number(payload.was).toLocaleString("ru-KZ")} → ${Number(payload.now).toLocaleString("ru-KZ")} км. Ошибочные отметки помечены${payload.rescheduledReminders ? `, напоминания пересчитаны от верного пробега (${payload.rescheduledReminders})` : ""}.`);
      // Тот же клиент — обновляем карточку, не трогая собранный заказ.
      await findCustomer(form.phone, { keepForm: true });
    } catch (cause) {
      setVehicleNotice(describeRequestError(cause, "Пробег не исправлен — проверьте связь и повторите."));
      playError();
    }
  }

  async function editContact() {
    if (!form.customerId) return;
    const phone = await actionDialog.prompt("Новый телефон клиента (пустое поле — не менять):", form.phone, { title: "Контакты клиента", inputLabel: "Номер телефона", confirmLabel: "Далее" });
    if (phone === null) return;
    const name = await actionDialog.prompt("Имя клиента (пустое поле — не менять):", form.name, { title: "Контакты клиента", inputLabel: "Имя", confirmLabel: "Сохранить контакты" });
    if (name === null) return;
    const body: Record<string, unknown> = { customerId: form.customerId };
    if (phone.trim() && phone.trim() !== form.phone) body.phone = phone.trim();
    if (name.trim() && name.trim() !== form.name) body.name = name.trim();
    if (Object.keys(body).length === 1) { setVehicleNotice("Ничего не изменилось."); return; }
    try {
      const response = await fetchWithTimeout("/api/manager/customer-contact", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setVehicleNotice(payload.error ?? "Не удалось сохранить контакты"); return; }
      setVehicleNotice(`Клиент обновлён: ${payload.name} · ${payload.phone}. Машины, история и приложение остались при нём.`);
      // Новые имя и телефон — в форму, карточка обновляется без сброса заказа.
      setForm((current) => ({ ...current, name: String(payload.name ?? current.name), phone: String(payload.phone ?? current.phone) }));
      await findCustomer(payload.phone, { keepForm: true });
    } catch (cause) {
      setVehicleNotice(describeRequestError(cause, "Контакты не сохранены — проверьте связь и повторите."));
      playError();
    }
  }

  async function reissueClientLink(vehicle: Vehicle) {
    if (!await actionDialog.confirm(`Перевыпустить личную ссылку для ${vehicle.make} ${vehicle.model} (${vehicle.plate})? Старая ссылка перестанет работать.`, { title: "Новая ссылка клиента", confirmLabel: "Перевыпустить ссылку" })) return;
    try {
      const response = await fetchWithTimeout("/api/manager/client-link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vehicleId: vehicle.id }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setError(payload.error ?? "Не удалось перевыпустить ссылку"); return; }
      setReissuedLink({ clientAccessUrl: payload.clientAccessUrl, customerPhone: payload.customerPhone, message: payload.message });
    } catch (cause) {
      setError(describeRequestError(cause, "Ссылка не перевыпущена — проверьте связь и повторите."));
      playError();
    }
  }

  async function loadBookings() {
    try {
      const response = await fetchForScreen("/api/manager/bookings", { cache: "no-store" });
      if (response.ok) setBookings((await response.json()).bookings ?? []);
    } catch { /* сеть недоступна — панель записей просто пустая */ }
  }

  /** Возвращает, удалось ли изменить запись: приём клиента продолжать только тогда. */
  async function updateBooking(booking: Booking, status: "confirmed" | "cancelled" | "done"): Promise<boolean> {
    // Двойной клик по «подтвердить» отправил бы клиенту два одинаковых
    // уведомления, поэтому кнопки записи блокируются на время запроса.
    if (bookingBusyId) return false;
    setBookingBusyId(booking.id);
    try {
      const response = await fetchWithTimeout("/api/manager/bookings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: booking.id, status }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setError(payload.error ?? "Не удалось изменить запись"); return false; }
      await loadBookings();
      return true;
    } catch (cause) {
      setError(describeRequestError(cause, "Запись не изменена — проверьте связь и повторите."));
      playError();
      return false;
    } finally {
      setBookingBusyId(0);
    }
  }

  async function acceptBooking(booking: Booking) {
    // Клиент приехал по записи: телефон уходит в поиск, поднимаются его
    // машины и история. Запись НЕ закрывается здесь: «выполнена» она станет,
    // когда заказ оформится — приёмка закрывает активную запись сама. Раньше
    // запись гасла по клику, даже если клиент не нашёлся и заказа не было.
    if (booking.phone) {
      setForm((current) => ({ ...current, phone: booking.phone ?? current.phone }));
      await findCustomer(booking.phone);
    }
    if (!booking.status || booking.status === "requested") await updateBooking(booking, "confirmed");
    setQueueNotice(`Запись ${booking.customerName ?? ""} открыта в приёмке — закроется, когда оформите заказ.`);
    setWorkspaceView("intake");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function repeatLastOrder(vehicle: Vehicle) {
    if (!vehicle.lastVisit) return;
    // Машина уже выбрана — её подбор идёт или готов. Раньше повтор выбирал её
    // заново: подбор сбрасывался, фото фильтров грузились по второму кругу, и
    // платный проход по каталогам и ИИ запускался ещё раз.
    if (form.vehicleId !== vehicle.id) chooseVehicle(vehicle);
    pendingRepeat.current = vehicle.lastVisit;
    setScope(vehicle.lastVisit.serviceScope);
    // Масло и литраж прошлого визита — сразу, не дожидаясь подбора: подбор
    // и RAVENOL теперь только подсказывают, а повтор — решение менеджера.
    // Коробку по коду прошлого заказа найдёт подбор, когда ответит.
    applyRepeatItems(vehicle.lastVisit, products);
    // Подбор этой машины уже ответил — коробку прошлого заказа ставим сейчас:
    // следующего ответа, который её найдёт, может и не быть.
    if (form.vehicleId === vehicle.id) applyRepeatTransmission(vehicle.lastVisit, transmissionSpecs);
    setLitresDraft({ engine: null, transmission: null });
    setVehicleNotice(`Повторяем заказ ${vehicle.lastVisit.jobCode} от ${new Date(vehicle.lastVisit.completedAt).toLocaleDateString("ru-KZ")}: масло и литраж как в прошлый раз — сверьте текущий пробег.`);
  }

  /**
   * Масло и литраж прошлого визита, если это масло ещё есть в каталоге;
   * отмечаются как выбор менеджера. skipManual — вызов из ответа подбора:
   * там ставится только то, что не встало по нажатию (каталог ещё не
   * загрузился), а литраж, масло или коробку, поправленные после «Повторить»,
   * ответ подбора больше не перетирает прошлым визитом.
   */
  function applyRepeatItems(visit: LastVisit, catalog: Product[], options: { skipManual?: boolean } = {}) {
    const manual = options.skipManual ? manualChoiceRef.current : NO_MANUAL_CHOICE;
    const engineItem = visit.items.find((item) => item.system === "engine");
    const transmissionItem = visit.items.find((item) => item.system === "transmission");
    if (engineItem && catalog.some((product) => product.id === engineItem.productId)) {
      if (!manual.engineProduct) { setEngineProductId(engineItem.productId); markManual({ engineProduct: true }); }
      if (engineItem.volumeMl > 0 && !manual.engineVolume) { setEngineVolumeMl(engineItem.volumeMl); markManual({ engineVolume: true }); }
    }
    if (transmissionItem && catalog.some((product) => product.id === transmissionItem.productId)) {
      if (!manual.transmissionProduct) { setTransmissionProductId(transmissionItem.productId); markManual({ transmissionProduct: true }); }
      if (transmissionItem.volumeMl > 0 && !manual.transmissionVolume) { setTransmissionVolumeMl(transmissionItem.volumeMl); markManual({ transmissionVolume: true }); }
    }
  }

  /** Коробка прошлого заказа — по её коду в текущем списке спецификаций; true — нашлась. */
  function applyRepeatTransmission(visit: LastVisit, transmissions: FluidSpec[]): boolean {
    const item = visit.items.find((entry) => entry.system === "transmission");
    const index = item?.variantCode ? transmissions.findIndex((spec) => spec.variantCode === item.variantCode) : -1;
    if (index < 0) return false;
    setTransmissionSpecIndex(index);
    markManual({ transmissionSpec: { component: transmissions[index].component, variantCode: transmissions[index].variantCode ?? "", index }, transmissionOther: false });
    return true;
  }

  /** Машина за другой карточкой, а это тот же человек с новым номером: телефон обновляется в его карточке, машина при нём. */
  async function resolveConflictSamePerson() {
    if (!conflictVehicle) return;
    setRegisterBusy(true); setError("");
    try {
      const response = await fetchWithTimeout("/api/manager/customer-contact", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ customerId: conflictVehicle.ownerCustomerId, phone: form.phone, name: form.name || undefined }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setError(payload.error ?? "Не удалось обновить телефон"); return; }
      setConflictVehicle(null);
      setVehicleNotice(`Телефон обновлён: карточка ${payload.name ?? conflictVehicle.ownerName} теперь на ${payload.phone ?? form.phone}. Выберите машину ${conflictVehicle.plate} в списке и продолжайте.`);
      await findCustomer(payload.phone ?? form.phone, { keepForm: true });
    } catch (cause) {
      setError(describeRequestError(cause, "Телефон не обновлён — проверьте связь и повторите."));
    } finally {
      setRegisterBusy(false);
    }
  }

  /** Машина сменила владельца: переоформляем на того, кто приехал, история замен остаётся у машины. */
  async function resolveConflictTransfer() {
    if (!conflictVehicle) return;
    setRegisterBusy(true); setError("");
    try {
      const response = await fetchWithTimeout("/api/manager/vehicle-transfer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vehicleId: conflictVehicle.vehicleId, phone: form.phone, name: form.name, workshopId: Number(workshopId) || null, issueInvite: false }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setError(payload.error ?? "Не удалось переоформить машину"); return; }
      setConflictVehicle(null);
      setVehicleNotice(`Машина ${conflictVehicle.plate} переоформлена на ${form.name}. Выберите её в списке и продолжайте оформление.`);
      await findCustomer(form.phone, { keepForm: true });
    } catch (cause) {
      setError(describeRequestError(cause, "Машина не переоформлена — проверьте связь и повторите."));
    } finally {
      setRegisterBusy(false);
    }
  }

  /**
   * Клиент СТО без заказа: масло залили на СТО, к нам он приедет через тысячу
   * километров. Карточка, машина и напоминание об обкатке — сейчас, чтобы
   * человек не потерялся; заказ и оплата — когда приедет.
   */
  async function registerWithoutOrder() {
    if (!canRegisterWithoutOrder) return;
    setRegisterBusy(true); setError("");
    try {
      const response = await fetchWithTimeout("/api/manager/vehicle-register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        name: form.name, phone: form.phone, vin: form.vin.trim() || latinizeDoubles(form.plate), plate: form.plate.trim(),
        vehicleId: form.vehicleId,
        make: form.make, model: form.model, year: form.year ? Number(form.year) : null, color: form.color,
        // Объём литрами и мощность с запятой — в формат сервера, как и в заказе.
        engineDisplacementCc: displacementForServer(form.engineDisplacementCc), enginePowerKw: powerForServer(form.enginePowerKw), engineCode: "",
        initialMileageKm: Number(form.initialMileageKm) || 0, estimatedDailyKm: Number(form.estimatedDailyKm) || 40,
        // Отметка «от СТО» — только новой карточке: у найденного клиента она уже есть или он наш.
        workshopId: form.customerId ? null : (Number(workshopId) || null), breakIn,
        documentSha256: document?.hash ?? "", originalName: document?.name ?? "", parseConfidence: document?.confirmation ?? document?.confidence ?? 0,
        manualDocument: !document && documentMode === "manual", withoutDocument: !document && documentMode === "none",
        confirmNewVehicle: similarVehicles.length > 0,
      }) }, HEAVY_REQUEST_TIMEOUT_MS);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const ownedElsewhere = payload.needsConfirmation === "transferVehicle" && payload.conflictVehicle;
        setError(ownedElsewhere ? "" : (payload.error ?? "Не удалось записать клиента"));
        setSimilarVehicles(Array.isArray(payload.similarVehicles) ? payload.similarVehicles : []);
        setConflictVehicle(ownedElsewhere ? payload.conflictVehicle as ConflictVehicle : null);
        playError();
        return;
      }
      setSimilarVehicles([]); setConflictVehicle(null); setBreakIn(false);
      const when = payload.reminder?.scheduledAt ? new Date(payload.reminder.scheduledAt).toLocaleDateString("ru-KZ") : "";
      setVehicleNotice(`${payload.createdCustomer ? "Клиент записан" : payload.createdVehicle ? "Клиент найден, машина добавлена" : "Обкатка записана на машину клиента"}${payload.workshopName ? ` · от СТО «${payload.workshopName}»` : ""}.${payload.reminder ? ` Напоминание об обкатке уйдёт ${when} (~${Number(payload.reminder.targetMileageKm).toLocaleString("ru-KZ")} км).` : payload.schemaPending ? " Напоминание об обкатке появится после обновления базы (миграция 18.09)." : ""} Заказ оформите, когда клиент приедет на замену.`);
      await findCustomer(form.phone, { keepForm: true });
    } catch (cause) {
      setError(describeRequestError(cause, "Клиент не записан — проверьте связь и повторите."));
      playError();
    } finally {
      setRegisterBusy(false);
    }
  }

  async function transferVehicle(vehicle: Vehicle) {
    const phone = (await actionDialog.prompt(`Передать ${vehicle.make} ${vehicle.model} (${vehicle.plate}) новому владельцу.\nТелефон нового владельца:`, "", { title: "Передача автомобиля", inputLabel: "Телефон нового владельца", confirmLabel: "Далее" }))?.trim();
    if (!phone) return;
    const name = (await actionDialog.prompt("Имя нового владельца:", "", { title: "Передача автомобиля", inputLabel: "Имя нового владельца", confirmLabel: "Передать автомобиль" }))?.trim();
    if (!name) return;
    try {
      const response = await fetchWithTimeout("/api/manager/vehicle-transfer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vehicleId: vehicle.id, phone, name }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setError(payload.error ?? "Не удалось передать машину"); return; }
      setVehicles((current) => current.filter((item) => item.id !== vehicle.id));
      if (form.vehicleId === vehicle.id) { clearVehicleRecommendations(); setForm((current) => ({ ...emptyForm, customerId: current.customerId, name: current.name, phone: current.phone })); }
      // Текст собирает сервер: у нового владельца это приглашение в кабинет, у
      // клиента с кабинетом — адрес входа. Старая ссылка /client?token= без входа не открывалась.
      setReissuedLink({ clientAccessUrl: payload.clientAccessUrl, customerPhone: phone, message: String(payload.message ?? `Здравствуйте, ${name}! Ваш ${vehicle.make} ${vehicle.model} (${vehicle.plate}) теперь закреплён за вами в NNN SERVICE: ${payload.clientAccessUrl}`) });
      setVehicleNotice(`Машина ${vehicle.plate} передана клиенту ${name} (${phone}). Ссылка и приложение прежнего владельца отключены, напоминания сняты.`);
    } catch (cause) {
      // Машина при обрыве остаётся у прежнего владельца: список на экране
      // трогаем только после подтверждённого ответа.
      setError(describeRequestError(cause, "Машина не передана — проверьте связь и повторите."));
      playError();
    }
  }

  /**
   * Приглашение клиента в кабинет — одноразовая ссылка в WhatsApp.
   *
   * Раньше кабинет заводил сам клиент: вводил ИИН, придумывал пароль и потом
   * привязывал машину кодом. Теперь менеджер отправляет ссылку, а клиенту
   * остаётся придумать логин с паролем — имя, телефон и машина уже записаны.
   */
  async function inviteToCabinet() {
    if (inviteBusy) return;
    const name = form.name.trim();
    const phone = form.phone.trim();
    if (!name || !phone) { setVehicleNotice("Сначала заполните имя и телефон клиента."); return; }
    setInviteBusy(true);
    try {
      const response = await fetchWithTimeout("/api/manager/client-invite", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, phone, vehicleId: form.vehicleId ?? undefined }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setVehicleNotice(payload.error ?? "Не удалось выписать приглашение"); return; }
      setInvite({ link: payload.link, phone: payload.phone ?? phone, message: payload.message ?? payload.link, delivered: Boolean(payload.delivered), existingAccount: Boolean(payload.existingAccount) });
      setVehicleNotice(payload.existingAccount
        // Второе приглашение завело бы клиенту второй кабинет на тот же номер,
        // после чего восстановление пароля по телефону перестаёт работать.
        ? "У клиента уже есть кабинет — отправьте ему ссылку на вход. Пароль, если забыл, сбрасывается кнопкой рядом."
        : payload.delivered
          ? `Приглашение ушло клиенту в WhatsApp. Ссылка одноразовая, действует ${inviteLifetimeWords()}.`
          : "Приглашение готово — отправьте ссылку клиенту со своего телефона.");
    } catch {
      setVehicleNotice("Сеть недоступна — приглашение не отправлено.");
    } finally {
      setInviteBusy(false);
    }
  }

  /**
   * Сохранить логин и/или пароль приложения из карточки клиента. Пустой
   * пароль — пароль прежний; логин тот же — не трогаем. Новый пароль сразу
   * выкидывает клиента из приложения на всех телефонах — войдёт по новому.
   */
  async function saveClientAccess() {
    const card = clientCard;
    if (!card || clientAccessBusy) return;
    const access = clientAccess && clientAccess.customerId === card.id ? clientAccess : { customerId: card.id, login: card.cabinetLogin, password: "" };
    const login = access.login.trim();
    const password = access.password.trim();
    const loginChanged = Boolean(login) && login.toLowerCase() !== card.cabinetLogin.toLowerCase();
    const say = (text: string, tone: "ok" | "error") => setClientAccessNotice({ customerId: card.id, text, tone });
    if (!loginChanged && !password) { say("Ничего не изменилось — впишите новый логин или новый пароль.", "error"); return; }
    if (password && password.length < 6) { say("Пароль — от 6 символов.", "error"); return; }
    setClientAccessBusy(true);
    try {
      const response = await fetchWithTimeout("/api/manager/client-password", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId: card.id, ...(loginChanged ? { newLogin: login } : {}), ...(password ? { newPassword: password } : {}) }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { say(payload.error ?? `Не сохранилось (ответ сервера ${response.status})`, "error"); playError(); return; }
      const savedLogin = String(payload.login ?? login);
      setClientCard((current) => current && current.id === card.id ? { ...current, cabinetLogin: savedLogin } : current);
      setClientAccess({ customerId: card.id, login: savedLogin, password: "" });
      say(`Сохранено: логин ${savedLogin}${password ? `, пароль ${password}` : ""}. Продиктуйте клиенту${password ? " — приложение попросит его войти заново" : ""}.`, "ok");
    } catch (cause) {
      say(describeRequestError(cause, "Не сохранилось — проверьте связь и повторите."), "error");
      playError();
    } finally {
      setClientAccessBusy(false);
    }
  }

  async function resetClientPassword() {
    // Логин и пароль — оба по желанию: пусто — оставить как есть.
    const loginAnswer = await actionDialog.prompt(`Новый логин для приложения клиента ${form.name || form.phone} — оставьте пустым, если логин менять не нужно.\nЛатиница, цифры, точка, дефис или подчёркивание, от 3 знаков.`, "", { title: "Логин клиента", inputLabel: "Новый логин", confirmLabel: "Дальше" });
    if (loginAnswer === null) return;
    const passwordAnswer = await actionDialog.prompt("Новый пароль (от 6 символов) — оставьте пустым, если пароль менять не нужно.", "", { title: "Пароль клиента", inputLabel: "Новый пароль", confirmLabel: "Сохранить" });
    if (passwordAnswer === null) return;
    const newLoginAnswer = loginAnswer.trim();
    const newPassword = passwordAnswer.trim();
    if (!newLoginAnswer && !newPassword) return;
    if (newPassword && newPassword.length < 6) { setError("Пароль клиента — от 6 символов"); playError(); return; }
    try {
      // Сервер может переспросить: на номере несколько кабинетов — нужен
      // логин нужного; у старого кабинета логина нет — его придумывают вместе
      // с клиентом, иначе после сброса входить нечем. Не больше двух
      // уточнений, чтобы диалог не зациклился.
      let body: Record<string, string | number> = {
        ...(form.customerId ? { customerId: form.customerId } : { phone: form.phone }),
        ...(newPassword ? { newPassword } : {}), ...(newLoginAnswer ? { newLogin: newLoginAnswer } : {}),
      };
      for (let round = 0; round < 3; round += 1) {
        const response = await fetchWithTimeout("/api/manager/client-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const payload = await response.json().catch(() => ({}));
        if (response.status === 409 && (payload.code === "login_required" || payload.code === "login_invalid") && round < 2) {
          const newLogin = (await actionDialog.prompt(`${payload.error ?? "Придумайте логин клиенту"}\nЛатиница, цифры, точка, дефис или подчёркивание, от 3 знаков.`, "", { title: "Логин клиента", inputLabel: "Логин", confirmLabel: "Сохранить" }))?.trim();
          if (!newLogin) return;
          body = { ...body, newLogin };
          continue;
        }
        if (response.status === 409 && payload.code === "ambiguous_account" && round < 2) {
          const login = (await actionDialog.prompt(String(payload.error ?? "Укажите логин кабинета"), "", { title: "Какой кабинет", inputLabel: "Логин", confirmLabel: "Сбросить пароль" }))?.trim();
          if (!login) return;
          body = { ...body, login };
          continue;
        }
        if (!response.ok) { setError(payload.error ?? "Не удалось сбросить пароль"); return; }
        setVehicleNotice(`Приложение ${payload.name ?? form.name}: ${[payload.loginChanged ? `новый логин ${payload.login}` : payload.login ? `логин ${payload.login}` : "", newPassword ? `новый пароль ${newPassword}` : "пароль прежний"].filter(Boolean).join(", ")} — продиктуйте клиенту лично.`);
        return;
      }
    } catch (cause) {
      // Пароль без ответа сервера считать изменённым нельзя: скажем об этом,
      // иначе менеджер продиктует клиенту пароль, который никуда не записан.
      setError(describeRequestError(cause, "Пароль не изменён — проверьте связь и повторите."));
      playError();
    }
  }

  /**
   * Снять подбор прежней машины.
   *
   * keepManualChoice — правка данных той же машины (год, модель, объём,
   * выбор из каталога, техпаспорт той же машины): подбор пересчитывается, а
   * масло, литраж и вид тары остаются на экране — и выбранные руками, и
   * подставленные подбором, с которыми менеджер молча согласился. Раньше
   * исправленная опечатка в годе стирала масло и литраж, и кнопка серела.
   * Подставленное подбором заменит следующий ответ подбора, ручное — никто.
   * Без флага — смена машины или клиента: чистится всё.
   *
   * keepPodborCard — правка года, VIN, объёма или мощности у машины, выбранной
   * в подборщике RAVENOL: модификацию выбрал человек, и год из техпаспорта её
   * не меняет. Без этого первое же нажатие в поле «Год» (а его после
   * подборщика как раз и вписывают) стирало карточку и пометку «выбрано в
   * подборщике». Карточка и коды мотора остаются; подбор фильтров снимается.
   */
  function clearVehicleRecommendations(options: { keepManualChoice?: boolean; keepPodborCard?: boolean } = {}) {
    const keep = options.keepManualChoice ? manualChoiceRef.current : NO_MANUAL_CHOICE;
    const keepCard = Boolean(options.keepPodborCard && ravenolCardManual.current && ravenolCardRef.current);
    ravenolActive.current = null;
    ravenolManualType.current = false;
    // Ответ по прежней машине всё равно отбросит счётчик — запрос не досчитываем.
    ravenolAbort.current?.abort();
    ravenolAbort.current = null;
    lookupBase.current = null;
    ravenolResult.current = null;
    if (!keepCard) {
      ravenolCardManual.current = false;
      ravenolCardRef.current = null;
      setRavenolCard(null);
      setPodborPick(null);
    }
    setRavenolCardLoading(false);
    setRavenolNotice("");
    // Подбор прежней машины мог ещё идти. Его ответ отбросит счётчик запросов,
    // а флаги занятости сам не снимет — оформлять теперь можно, не дожидаясь
    // подбора, и без этого кнопка «Подобрать» висела бы серой до перезагрузки.
    setBusy(false);
    setRavenolBusy(false);
    setLookup(null);
    setPowertrain(null);
    setRavenolCandidates([]);
    // Список модификаций и разбор сужения — тоже про прошлую машину: оставшись
    // на экране, они предлагают выбрать модификацию чужого автомобиля.
    setRavenolAllCandidates([]);
    setRavenolNarrowing(null);
    // Код двигателя, коды кузова и тип топлива приходят из каталога и жили
    // отдельно от подбора. Пережив смену машины, они уезжали в следующий
    // запрос: дизельный код прошлого клиента — к бензиновой машине нынешнего.
    // Машина та же и выбрана в подборщике — её мотор остаётся с ней.
    if (!keepCard) {
      setCatalogEngineCode("");
      setCatalogBodyCodes([]);
      setCatalogFuelType(undefined);
    }
    setRavenolTypeId("");
    setManualModificationOpen(false);
    setEngineAspiration(null);
    setHighMileageAdvice([]);
    setHighMileageMatches([]);
    setDecodedVehicleSignals({});
    setOilDisclaimer("");
    setVehicleLookupNotice("");
    // Список коробок уходит вместе с подбором — позиция в нём больше ни о чём
    // не говорит. Масло и литраж коробки при этом остаются.
    setTransmissionSpecIndex(-1);
    if (!options.keepManualChoice) {
      setEngineProductId(0); setTransmissionProductId(0);
      setEngineVolumeMl(0); setTransmissionVolumeMl(0);
      // Другая машина — «Только фильтры» электромобилю снова поставится по подбору.
      electricDefaultFor.current = "";
    }
    resetManualChoice({ ...keep, transmissionSpec: null });
  }

  /**
   * Техпаспорт или VIN принесли другую машину, чем выбрана в подборщике
   * (сравнение марки и модели — samePodborVehicle). Карточка и коды мотора
   * подборщика больше не про неё: снимаем только их, а идущий подбор не
   * трогаем — он уже про новые данные. true — карточку сняли.
   */
  function dropPodborCardIfOther(make: string, model: string, source: "vin" | "passport"): boolean {
    const picked = podborPickRef.current;
    if (!ravenolCardManual.current || !picked) return false;
    if (samePodborVehicle(picked.vehicleKey, make, model) !== false) return false;
    ravenolCardManual.current = false;
    ravenolCardRef.current = null;
    setRavenolCard(null);
    setPodborPick(null);
    setCatalogEngineCode("");
    setCatalogBodyCodes([]);
    setCatalogFuelType(undefined);
    setRavenolNotice("");
    // Молча карточку не снимаем: менеджер выбирал её сам и должен понять, куда она делась.
    const vehicle = [make, model].map((value) => value.trim()).filter(Boolean).join(" ");
    setVehicleNotice(`${source === "vin" ? "По VIN" : "По техпаспорту"} это ${vehicle}, а в каталоге NNN Service была выбрана другая машина — её карточка и мотор сняты. Нужна другая модификация — выберите её в подборщике заново.`);
    return true;
  }

  function update(key: keyof ManagerForm, value: string | number | null) {
    // Исправленная опечатка в VIN или госномере не должна проскочить с прежним
    // подтверждением «это новая машина» или с чужим владельцем на экране.
    if (key === "vin" || key === "plate") { setSimilarVehicles([]); setConflictVehicle(null); }
    if (["vin", "make", "model", "year", "engineDisplacementCc", "enginePowerKw"].includes(key)) {
      vehicleLookupSequence.current += 1;
      ravenolFlowSequence.current += 1;
      // Менеджер правит данные машины — прошлый подбор больше не считается
      // действующим, и уход из поля VIN снова имеет право запустить новый.
      resolvedVin.current = "";
      // Масло, литраж и коробку, выбранные руками, правка года или модели не
      // трогает: выбирал их менеджер, а не подбор. Карточка из подборщика
      // RAVENOL переживает всё, кроме смены марки и модели — это уже другая машина.
      const keepPodborCard = key !== "make" && key !== "model" && ravenolCardManual.current && Boolean(ravenolCardRef.current);
      // Сменили марку или модель после подборщика: объём, который вписал он
      // сам (2500 от Camry), — про прежнюю машину, как и код мотора. Он
      // снимается вместе с карточкой, иначе «Подобрать» искал бы фильтры
      // Corolla 2.5 и записал бы 2500 см³ в карточку новой машины. Цифру,
      // которую с тех пор правил человек или техпаспорт, не трогаем. Литраж
      // масла остаётся по общему правилу стойки: подставленный заменит
      // следующий подбор, а заметка ниже об этом говорит.
      const podborCc = key === "make" || key === "model" ? podborPickRef.current?.filledCc ?? "" : "";
      if (podborCc) setForm((current) => (podborOwnsDisplacement(current.engineDisplacementCc, podborCc) ? { ...current, engineDisplacementCc: "" } : current));
      clearVehicleRecommendations({ keepManualChoice: true, keepPodborCard });
      setBusy(false);
      setRavenolBusy(false);
      // Гасить экран молча нельзя. Прежде подобранные масло и артикулы просто
      // исчезали с первым же нажатием клавиши, и выглядело это как сбой:
      // менеджер правил цифру в объёме и терял результат, не понимая, почему.
      // Оставлять старый подбор тоже нельзя — он посчитан под прежние данные и
      // уехал бы в задание механику. Поэтому убираем и сразу говорим, что
      // дальше.
      if (lookup || ravenolCandidates.length) {
        setVehicleLookupNotice(keepPodborCard
          ? "Данные машины изменились — подбор фильтров снят. Нажмите «Подобрать», чтобы пересчитать; карточка из каталога NNN Service, масло и литраж остались."
          : "Данные машины изменились — подбор фильтров и подсказка по маслу сняты. Нажмите «Подобрать», чтобы пересчитать; масло и литраж остались — новый подбор заменит только подставленные им самим.");
      }
    }
    if (key === "phone" && form.customerId && phoneDigits(String(value ?? "")) !== phoneDigits(foundCustomerPhone.current)) {
      // Номер уже не тот, по которому нашли клиента: это другой человек, и
      // машины прежнего ему не принадлежат. Сервер всё равно ищет клиента по
      // телефону — форма не должна показывать чужое.
      detachCustomer();
    }
    if (key === "initialMileageKm") {
      // Совет по вязкости привязан к пробегу: при его изменении старая
      // карточка «Большой пробег» вводила бы в заблуждение.
      setHighMileageAdvice([]);
      setHighMileageMatches([]);
      setMileageApplied(""); setMileageNotice("");
    }
    setForm((current) => ({ ...current, [key]: value }));
  }

  /**
   * Объём мотора литрами («1.6», «2,0 л») — в кубики при уходе из поля. Раньше
   * браузер не пускал такую цифру вовсе, а сервер принимает только целые см³.
   */
  function normalizeDisplacementField() {
    const typed = form.engineDisplacementCc.trim();
    const cc = displacementForServer(typed);
    if (typed && cc && cc !== typed) update("engineDisplacementCc", cc);
  }

  /**
   * «Применить» у пробега: совет по вязкости пересчитывается от штатных
   * спецификаций прямо в браузере и, если на складе есть масло повышенной
   * вязкости, оно подставляется в выбор двигателя вместо штатного.
   */
  function applyMileageAdvice() {
    const mileageKm = Number(form.initialMileageKm);
    if (!lookup || !lookup.oilSpecifications.length) { setMileageNotice("Сначала подберите масло по VIN или каталогу — совет по пробегу считается от штатной вязкости"); return; }
    if (!Number.isFinite(mileageKm) || mileageKm <= 0) { setMileageNotice("Укажите текущий пробег"); return; }
    const specifications = lookup.oilSpecifications as unknown as Parameters<typeof adviseForSpecifications>[0];
    const advice = adviseForSpecifications(specifications, { mileageKm, make: form.make, year: form.year || undefined, aspiration: engineAspiration?.aspiration });
    const matches = matchCatalogOils(highMileageSpecifications(specifications, advice), products);
    setHighMileageAdvice(advice); setHighMileageMatches(matches);
    const engine = lookup.oilSpecifications.find((item) => item.system === "engine" || /мотор|двигател/i.test(item.component));
    const engineAdvice = advice.find((item) => item.component === engine?.component && item.advice.level !== "keep");
    if (!engineAdvice) {
      setMileageApplied(""); setMileageNotice(`Пробег ${mileageKm.toLocaleString("ru-KZ")} км: штатная вязкость остаётся${advice[0]?.advice.baseViscosity ? ` (${advice[0].advice.baseViscosity})` : ""}`);
      return;
    }
    // Псевдоспецификации повышенной вязкости идут с суффиксом «· большой
    // пробег» — сравнение с голым component ничего не находило, и менеджер
    // читал «такого масла нет», хотя 5W-40 на складе стояло.
    const engineComponent = highMileageComponent(engine?.component ?? "");
    const rankOf = (viscosity: string) => {
      const index = engineAdvice.advice.suggestedViscosities.findIndex((item) => item.replace(/\s+/g, "").toUpperCase() === viscosity.replace(/\s+/g, "").toUpperCase());
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    // Первая предложенная вязкость (одна ступень по лету) важнее второй (10W-40).
    const engineMatches = matches.filter((item) => item.component === engineComponent).sort((left, right) => rankOf(left.viscosity ?? "") - rankOf(right.viscosity ?? ""));
    const match = preferredCatalogMatch(engineMatches, products);
    if (!match) {
      setMileageApplied(""); setMileageNotice(`По пробегу нужно ${engineAdvice.advice.suggestedViscosities.join(" / ")}, но такого масла нет в каталоге — оставлено штатное ${engineAdvice.advice.baseViscosity}. Другую вязкость можно выбрать вручную в карточке двигателя`);
      return;
    }
    // Менеджер сам нажал «Применить» — это его выбор, второй проход подбора его не перебьёт.
    setEngineProductId(match.id); markManual({ engineProduct: true });
    setMileageApplied(engineAdvice.advice.suggestedViscosities.join(" / "));
    setMileageNotice(`Применено: вместо ${engineAdvice.advice.baseViscosity} выбрано ${match.name ?? engineAdvice.advice.suggestedViscosities.join(" / ")}`);
  }

  /**
   * Поиск клиента по телефону, имени, госномеру или VIN.
   *
   * keepForm — режим восстановления черновика: из карточки нужны только машины
   * и признак приложения, а форму трогать нельзя. Раньше восстановление само
   * же себя и убивало: черновик возвращал поля, а пришедший следом ответ
   * поиска переписывал форму с нуля и уносил VIN, госномер, марку и пробег.
   */
  /** Карточка клиента целиком: машины и что мы с ними делали. */
  async function openClientCard(id: number) {
    setClientCardBusy(id);
    setClientsNotice("");
    try {
      const response = await fetchForScreen(`/api/manager/customers?id=${id}`, { cache: "no-store" });
      if (!response.ok) throw new Error("Карточка клиента не открылась");
      const payload = await response.json() as { customer?: ClientCard };
      if (!payload.customer) throw new Error("Карточка клиента не открылась");
      setClientCard(payload.customer);
    } catch (cause) {
      setClientsNotice(describeRequestError(cause, "Карточка не открылась — проверьте связь и повторите."));
    } finally {
      setClientCardBusy(0);
    }
  }

  /**
   * Правка из окна сохранена. Карточку перечитываем сразу (одна строка), а
   * список и сегменты — один раз при закрытии окна: в их строках имя, телефон
   * и госномер, и из сегмента WhatsApp открылся бы на старый номер. Сегменты
   * считаются по всей базе — их перечитываем, только если правка задела их
   * строку (клиент или машина из сегментов, или перенос машины).
   */
  function refreshAfterClientEdit(customerId: number, saved: ClientEditSaved) {
    void openClientCard(customerId);
    const stale = clientEditStale.current;
    stale.list = true;
    const entries = segments?.entries ?? [];
    if (segments && (saved.reload
      || (saved.customer && entries.some((entry) => entry.customerId === customerId))
      || (saved.vehicle && entries.some((entry) => entry.vehicleId === saved.vehicle?.id)))) stale.segments = true;
    // Запрос завершился уже после того, как окно закрыли, — обновляем сразу.
    if (!clientEditOpen.current) flushClientEditStale();
  }

  function flushClientEditStale() {
    const stale = clientEditStale.current;
    clientEditStale.current = { list: false, segments: false };
    // Новые сегменты сами перезапускают поиск раздела — второй раз его не зовём.
    if (stale.segments) void reloadSegments().then((ok) => { if (!ok) setClientsRefresh((value) => value + 1); });
    else if (stale.list) setClientsRefresh((value) => value + 1);
  }

  function closeClientEdit() {
    clientEditOpen.current = false;
    setClientEdit(null);
    flushClientEditStale();
  }

  /**
   * «Исправить пробег» из окна правки клиента — тот же запрос с причиной для
   * журнала, что и в приёмке. Своя обёртка, потому что приёмочная после
   * правки перечитывает форму заказа, а здесь нужна карточка клиента. Итог и
   * отказы показываем окном поверх правки: надписи раздела под ней не видны.
   */
  async function correctClientMileage(vehicleId: number) {
    const card = clientCard;
    const vehicle = card?.vehicles.find((item) => item.id === vehicleId);
    if (!card || !vehicle) return;
    const title = "Исправить пробег";
    const label = [`${vehicle.make} ${vehicle.model}`.trim(), vehicle.plate].filter(Boolean).join(", ") || "Машина";
    const value = await actionDialog.prompt(
      `${label}. Сейчас в карточке: ${vehicle.mileageKm.toLocaleString("ru-KZ")} км. Введите верный пробег:`,
      String(vehicle.mileageKm), { title, inputLabel: "Пробег, км", confirmLabel: "Далее" },
    );
    if (value === null || !value.trim()) return;
    const mileageKm = Number(value.replace(/\D/g, ""));
    if (!Number.isFinite(mileageKm) || mileageKm <= 0) { await actionDialog.alert("Пробег — только цифры, больше нуля.", { title }); return; }
    if (mileageKm === vehicle.mileageKm) { await actionDialog.alert("Пробег тот же, что в карточке, — исправлять нечего.", { title }); return; }
    const reason = await actionDialog.prompt("Почему исправляем? Причина попадёт в журнал.", "Опечатка механика", { title, inputLabel: "Причина", confirmLabel: "Сохранить пробег" });
    if (reason === null) return;
    if (reason.trim().length < 5) { await actionDialog.alert("Причина — не короче 5 символов.", { title }); return; }
    try {
      const response = await fetchWithTimeout("/api/manager/mileage-correction", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vehicleId, mileageKm, reason: reason.trim() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { await actionDialog.alert(payload.error ?? "Не удалось исправить пробег", { title }); return; }
      // Карточку — до итога: следующее исправление должно видеть новую цифру.
      await openClientCard(card.id);
      await actionDialog.alert(`${label}: ${Number(payload.was).toLocaleString("ru-KZ")} → ${Number(payload.now).toLocaleString("ru-KZ")} км. Ошибочные отметки помечены${payload.rescheduledReminders ? `, напоминания пересчитаны от верного пробега (${payload.rescheduledReminders})` : ""}.`, { title: "Пробег исправлен" });
    } catch (cause) {
      await actionDialog.alert(describeRequestError(cause, "Пробег не исправлен — проверьте связь и повторите."), { title });
    }
  }

  /**
   * Из карточки — сразу в приёмку на этого клиента.
   *
   * Телефон уходит в поиск приёмки и поднимает ту же карточку с машинами:
   * переписывать номер руками, глядя на соседнюю вкладку, больше не нужно.
   */
  function orderForClient(phone: string) {
    setSearch(phone);
    setWorkspaceView("intake");
    void findCustomer(phone);
    window.requestAnimationFrame(() => window.document.getElementById("intake-customer")?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start",
    }));
  }

  async function findCustomer(queryOverride?: string, options: { keepForm?: boolean } = {}) {
    const query = (typeof queryOverride === "string" ? queryOverride : search || form.phone).trim();
    if (!query) { setSearchNotice("Введите телефон, имя, госномер или VIN"); return; }
    setBusy(true); setError(""); setSearchNotice("");
    try {
      const response = await fetchWithTimeout("/api/manager/customer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query }) });
      const payload = await response.json().catch(() => ({}));
      // Отказ поиска — не «клиент не найден». Раньше 401 или 503 с {error}
      // читались как «не нашли»: собранный заказ сбрасывался ещё до запроса,
      // форма переписывалась пустой, и постоянного клиента заводили как нового.
      if (!response.ok) {
        setSearchNotice(response.status === 401
          ? "Вход менеджера истёк — войдите заново и повторите поиск. Введённое на экране осталось."
          : `${payload.error ?? "Поиск клиента не ответил"} — повторите. Введённое на экране осталось.`);
        return;
      }
      // Заказ прежнего клиента снимаем только теперь, когда ответ получен.
      if (!options.keepForm) {
        pendingRepeat.current = null;
        vehicleLookupSequence.current += 1;
        ravenolFlowSequence.current += 1;
        clearVehicleRecommendations();
        setDocument(null); setPassportFileName(""); setPassportStatus(""); setPassportError(""); setPassportReview(EMPTY_PASSPORT_REVIEW);
        setConflictVehicle(null); setSimilarVehicles([]);
        resetOrderState(); setMileageApplied(""); setMileageNotice(""); setLitresDraft({ engine: null, transmission: null });
      }
      setVehicles([]); setMatches([]);
      if (payload.found) {
        if (options.keepForm) {
          setForm((current) => ({ ...current, customerId: payload.customer.id, name: current.name || payload.customer.name, phone: current.phone || payload.customer.phone }));
        } else {
          setForm({ ...emptyForm, customerId: payload.customer.id, name: payload.customer.name, phone: payload.customer.phone });
          setVehicleNotice("");
          setAddingCarFor(null);
        }
        foundCustomerPhone.current = String(payload.customer.phone ?? "");
        setVehicles(payload.vehicles ?? []); setCustomerHasApp(Boolean(payload.customer?.hasApp));
        setCustomerWorkshopName(String(payload.customer?.workshopName ?? ""));
        // Клиент помечен как клиент СТО — масло по умолчанию за счёт партнёра,
        // как он его и берёт. Менеджер снимает галочку, когда платит сам клиент.
        if (!options.keepForm) setOilOnWorkshopAccount(Boolean(payload.customer?.workshopName));
        setCustomerWorkshopMarkup(payload.customer?.workshopMarkupPercent === null || payload.customer?.workshopMarkupPercent === undefined ? null : Number(payload.customer.workshopMarkupPercent));
        setConflictVehicle(null);
        setSearchNotice(payload.vehicles?.length || options.keepForm ? "" : "Клиент найден, но машин в карточке нет — оформите как новую.");
        return;
      }
      if (payload.ambiguous) {
        // Совпало несколько — выбирает менеджер, вслепую не подставляем.
        setMatches(payload.matches ?? []);
        setSearchNotice("Нашлось несколько клиентов — выберите нужного.");
        setCustomerHasApp(false);
        return;
      }
      setCustomerHasApp(false);
      // При восстановлении черновика «не нашли» ничего не меняет: клиент ещё
      // не заведён, а всё введённое уже на экране.
      if (options.keepForm) return;
      // Не нашли: если ввели похожее на телефон — сразу кладём в форму нового клиента.
      const asPhone = query.replace(/\D/g, "").length >= 10 ? query : "";
      setForm({ ...emptyForm, phone: asPhone });
      setSearchNotice(asPhone
        ? "Клиент не найден — заполните данные и отсканируйте техпаспорт."
        : "Клиент не найден. Для нового клиента введите телефон ниже и отсканируйте техпаспорт.");
    } catch (cause) {
      // Под строкой поиска, а не общей красной ошибкой: менеджер смотрит туда.
      setSearchNotice(describeRequestError(cause, "Сеть недоступна — повторите поиск клиента. Введённое на экране осталось."));
    } finally {
      setBusy(false);
    }
  }

  function chooseVehicle(vehicle: Vehicle) {
    pendingRepeat.current = null;
    vehicleLookupSequence.current += 1;
    ravenolFlowSequence.current += 1;
    clearVehicleRecommendations();
    // «Применено: вместо 0W-20…» и недописанный литраж — про прежнюю машину.
    setMileageApplied(""); setMileageNotice(""); setLitresDraft({ engine: null, transmission: null });
    setForm((current) => {
      // Машина в карточке под ключом-госномером, а менеджер уже вписал (или
      // отсканировал) настоящий VIN: он остаётся — сервер допишет его в эту же
      // карточку. Пробег ниже сохранённого не подставляем — только выше.
      const plateKeyed = vehicleKey(vehicle.vin) === vehicleKey(vehicle.plate);
      const typedVin = vehicleKey(current.vin);
      const keepTypedVin = plateKeyed && typedVin.length >= 11 && typedVin !== vehicleKey(vehicle.vin);
      const typedMileage = Number(current.initialMileageKm);
      return {
        ...current, vehicleId: vehicle.id, vin: keepTypedVin ? current.vin : vehicle.vin, plate: vehicle.plate, make: vehicle.make, model: vehicle.model,
        year: vehicle.year ? String(vehicle.year) : "", color: vehicle.color, engineDisplacementCc: String(vehicle.engineDisplacementCc || ""), enginePowerKw: String(vehicle.enginePowerKw || ""),
        initialMileageKm: Number.isFinite(typedMileage) && typedMileage > vehicle.mileageKm ? current.initialMileageKm : String(vehicle.mileageKm), estimatedDailyKm: String(vehicle.estimatedDailyKm || ""),
      };
    });
    setDecodedVehicleSignals({ trim: vehicle.trim || undefined, series: vehicle.series || undefined, driveType: vehicle.driveType || undefined, fuelType: vehicle.fuelType || undefined });
    const year = vehicle.year ? String(vehicle.year) : "";
    // У машины в карточке VIN бывает не всегда: её могли завести без документа
    // или по короткому номеру кузова, который в поле не поместился. Подбор по
    // VIN на таком выходит молча, и постоянный клиент оставался без фильтров —
    // хотя марка, модель и год в его карточке записаны.
    if (vehicle.vin.replace(/[^A-Z0-9]/gi, "").length >= 6) {
      void lookupVin(vehicle.vin, { make: vehicle.make, model: vehicle.model, year, engineDisplacementCc: String(vehicle.engineDisplacementCc || ""), enginePowerKw: String(vehicle.enginePowerKw || ""), engineCode: vehicle.engineCode, bodyCode: vehicle.bodyCode, trim: vehicle.trim, series: vehicle.series, driveType: vehicle.driveType, fuelType: vehicle.fuelType || undefined });
    } else if (vehicle.make && vehicle.model && /^\d{4}$/.test(year)) {
      void searchWithoutVin({ make: vehicle.make, model: vehicle.model, year, engineDisplacementCc: String(vehicle.engineDisplacementCc || ""), enginePowerKw: String(vehicle.enginePowerKw || "") });
    }
  }

  async function scanPassport(file: File | null) {
    if (!file) return;
    vehicleLookupSequence.current += 1;
    ravenolFlowSequence.current += 1;
    // Техпаспорт уточняет данные машины; масло и литраж, выбранные руками, остаются.
    // Карточка из подборщика тоже остаётся, пока документ не прочитан: экран
    // предлагает подборщик первым шагом, а техпаспорт вторым, и год из
    // документа модификацию не меняет. Другая марка или модель в документе
    // снимет её ниже (dropPodborCardIfOther).
    clearVehicleRecommendations({ keepManualChoice: true, keepPodborCard: true });
    if (file.size > 8 * 1024 * 1024) {
      setPassportError("Файл больше 8 МБ. Сожмите фото или PDF и попробуйте снова.");
      return;
    }
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    const isImage = file.type.startsWith("image/") || /\.(jpe?g|png|webp|bmp)$/i.test(file.name);
    if (!isPdf && !isImage) {
      setPassportError("Поддерживаются PDF, JPG, PNG, WEBP и BMP. HEIC сначала сохраните как JPG.");
      return;
    }
    setPassportBusy(true); setPassportFileName(file.name); setPassportProgress(3); setPassportError(""); setPassportStatus(""); setError("");
    setPassportReview(EMPTY_PASSPORT_REVIEW);
    // Хэш живёт снаружи try: даже если распознать документ не удалось, файл
    // всё равно предъявлен, и машину нужно принимать.
    let documentHash = "";
    try {
      // Тот же файл уже разбирали в этой приёмке — менеджер сходил к владельцу
      // и вернулся, или просто загрузил документ повторно. Распознавание на
      // телефоне занимает десятки секунд, поэтому разбор берётся из памяти по
      // хэшу файла: сеть и OCR не трогаем вовсе.
      const knownHash = await sha256(file).catch(() => "");
      const remembered = knownHash ? passportCache.current[knownHash] : undefined;
      // На сервер уходит и PDF, и фотография: там есть время на нормальное
      // распознавание и на дочитывание ИИ, а телефон менеджера на приёмке
      // занят другим. Прежде фото на сервер не отправлялось вовсе, и карточка
      // нового образца — а её почти всегда именно фотографируют — всегда шла
      // через долгий OCR в браузере.
      const server = remembered ? { result: null, warning: "", code: "" } : await parseDocumentOnServer(file);
      let hash = remembered ? knownHash : server.result?.hash ?? "";
      if (!hash) hash = knownHash || await sha256(file);
      documentHash = hash;

      const serverUsable = Boolean(server.result?.fieldsFound);
      let parsed = remembered ? remembered.parsed : serverUsable ? server.result?.parsed : undefined;
      let confidence = remembered ? remembered.confidence : serverUsable ? server.result?.confidence ?? 0 : 0;
      let review: PassportReview = remembered?.review
        ?? (serverUsable && server.result
          ? {
            fields: server.result.fields ?? null,
            needsReview: server.result.needsReview ?? [],
            warnings: server.result.warnings ?? [],
            aiFilled: server.result.ai?.filled ?? [],
          }
          : EMPTY_PASSPORT_REVIEW);
      setPassportProgress(parsed ? 55 : 10);

      if (!parsed) {
        // Запасной путь остался прежним: сервер не смог — читаем прямо здесь.
        // Изменилось одно — уверенность больше не берётся из tesseract. Та
        // уверенность говорила о чёткости букв, а не о том, что прочитан
        // именно VIN, и поэтому ничего не значила для приёмки.
        const pdf = isPdf ? await extractPdf(file) : null;
        let text = pdf?.text ?? "";
        let recognized = false;
        let reading = passportReading(text);
        let quality = assessPassportFields(reading.draft, passportOrigins("text"), reading.context);

        if (quality.confidence < PASSPORT_REVIEW_THRESHOLD) {
          const { createWorker } = await import("tesseract.js");
          const worker = await createWorker(["kaz", "rus", "eng"], 1, {
            logger: (message) => {
              if (message.status === "recognizing text") setPassportProgress(Math.max(12, Math.round(message.progress * 88)));
            },
          });
          const ocrPages = pdf?.pages ?? [file];
          const recognizedPages: string[] = [];
          try {
            for (let index = 0; index < ocrPages.length; index += 1) {
              const result = await worker.recognize(ocrPages[index]);
              recognizedPages.push(result.data.text);
              setPassportProgress(Math.round(((index + 1) / ocrPages.length) * 100));
            }
          } finally {
            await worker.terminate();
          }
          text = [text, ...recognizedPages].filter(Boolean).join("\n");
          recognized = recognizedPages.length > 0;
          reading = passportReading(text);
          quality = assessPassportFields(reading.draft, passportOrigins(recognized ? "ocr" : "text"), reading.context);
        }
        parsed = passportValues(quality);
        confidence = quality.confidence;
        review = { fields: quality.fields, needsReview: quality.needsReview, warnings: quality.warnings, aiFilled: [] };
      }
      const fields = parsed;
      if (!fields.vin && !fields.plate && !fields.ownerName && !fields.make && !fields.model) throw new Error("no-fields");
      // Документ на другую машину, чем выбрана в карточке (не тот госномер или
      // другой VIN у машины с VIN): выбор снимается, дальше — «другая машина»
      // или подсказка «выбрать её». Иначе чужой техпаспорт прилипал бы к
      // выбранной карточке. Решение считается здесь, а не внутри setForm: от
      // него зависит и то, остаются ли масло с литражом (ниже).
      const selected = form.vehicleId ? vehicles.find((item) => item.id === form.vehicleId) : undefined;
      const plateDiffers = Boolean(selected && fields.plate && vehicleKey(fields.plate) !== vehicleKey(selected.plate));
      const selectedHasVin = Boolean(selected && vehicleKey(selected.vin) !== vehicleKey(selected.plate) && vehicleKey(selected.vin).length >= 11);
      const vinDiffers = Boolean(selected && selectedHasVin && fields.vin && vehicleKey(fields.vin) !== vehicleKey(selected.vin));
      const otherVehicle = Boolean(selected && (plateDiffers || vinDiffers));
      if (selected && otherVehicle) {
        setVehicleNotice(`Техпаспорт не на выбранную машину ${selected.plate}: в документе ${fields.plate || fields.vin}. Выберите её в списке или оформите как другую машину.`);
        // Масло, литраж и повтор прошлого заказа были про выбранную машину —
        // к чужой они не переезжают: после «Повторить прошлый» все флаги
        // ручные, и подбор новой машины их бы уже не заменил.
        pendingRepeat.current = null;
        clearVehicleRecommendations();
        setMileageApplied(""); setMileageNotice(""); setLitresDraft({ engine: null, transmission: null });
      } else {
        // Документ на другую марку или модель, чем выбрана в подборщике: карточка и мотор — не про эту машину.
        dropPodborCardIfOther(fields.make, fields.model, "passport");
      }
      // Постоянный клиент привёз техпаспорт на уже записанную машину: выбор
      // машины и имя карточки остаются, документ дописывает только данные авто.
      setForm((current) => {
        const keepVehicle = Boolean(current.customerId) && !otherVehicle;
        return { ...current, vehicleId: keepVehicle ? current.vehicleId : null, name: current.customerId ? current.name : (fields.ownerName || current.name), vin: fields.vin, plate: fields.plate, make: fields.make, model: fields.model, year: fields.year, color: fields.color, engineDisplacementCc: fields.engineDisplacementCc, enginePowerKw: fields.enginePowerKw };
      });
      setDocumentMode("file");
      setDocument({ hash, name: file.name, confidence, confirmation: documentConfirmation(review, confidence) });
      setPassportReview(review);
      setPassportProgress(100);
      const status = remembered
        ? remembered.status
        : serverUsable && server.result
          ? `Документ прочитан на сервере · ${server.result.pageCount} стр. · файл не сохраняется`
          : server.code === "IMAGE_UNSUPPORTED"
            ? "Фото распознано на устройстве · файл не сохраняется"
            : server.warning
              ? `${server.warning}. Данные распознаны на устройстве.`
              : "Данные распознаны на устройстве · файл не сохраняется";
      setPassportStatus(status);
      // Разбор помнится по хэшу и уходит в черновик: повторная загрузка того же
      // документа больше не стоит менеджеру ожидания у экрана.
      passportCache.current = { ...passportCache.current, [hash]: { parsed: fields, confidence, name: file.name, status, review } };
      // Документ прочитан — поля на месте, и заказ он больше не держит. Раньше
      // занятость снималась только после подбора по каталогам (до 55 с), и всё
      // это время «Создать заказ» стояла серой с «техпаспорт ещё читается»,
      // хотя оформлять можно, не дожидаясь подбора. Подбор ведёт свой busy и
      // сам ловит свои ошибки — ждать его здесь незачем.
      setPassportBusy(false);
      // Шесть знаков — нижняя граница подбора по VIN, та же, что в маршруте.
      // Обрывок короче считается непрочитанным: подбор по VIN из него выходит
      // молча, и машина провалилась бы мимо обоих путей сразу.
      if (fields.vin.replace(/[^A-Z0-9]/gi, "").length >= 6) {
        void lookupVin(fields.vin, { make: fields.make, model: fields.model, year: fields.year, engineDisplacementCc: fields.engineDisplacementCc, enginePowerKw: fields.enginePowerKw });
      } else if (fields.make && fields.model && /^\d{4}$/.test(fields.year)) {
        // VIN напечатан не в каждом документе: на старой бумаге его нет вовсе,
        // на фото он мог не прочитаться. Раньше подбор в этом случае не
        // запускался ни разу — менеджер видел заполненные поля и пустое место
        // вместо фильтров, и это выглядело как «CRM не подбирает». Марки,
        // модели и года достаточно, чтобы дать расходники и честно сказать,
        // что подбор шёл без VIN.
        void searchWithoutVin({ make: fields.make, model: fields.model, year: fields.year, engineDisplacementCc: fields.engineDisplacementCc, enginePowerKw: fields.enginePowerKw });
      }
    } catch (cause) {
      console.error("Tech passport recognition failed", cause);
      const reason = cause instanceof Error ? cause.message : "";
      // Иностранный документ, транзитная бумага, снимок с бликом — распознать
      // не вышло, но клиент стоит у стойки с деньгами. Файл принимаем как
      // предъявленный: контрольный хэш посчитан, поля менеджер заполнит сам,
      // а владелец увидит такой документ помеченным на проверку.
      if (documentHash) {
        setDocument({ hash: documentHash, name: file.name, confidence: 0 });
        setPassportStatus("Документ принят по фото, данные не распознаны — заполните поля вручную");
        setPassportProgress(100);
      } else {
        setDocument(null);
      }
      setPassportError(reason === "secure-hash-unavailable"
        ? "Браузер открыл CRM по небезопасной ссылке и не может защитить контрольный хэш. Откройте HTTPS-ссылку CRM, а не IP-адрес в локальной сети."
        : documentHash
          ? "Данные из техпаспорта не распознались — впишите VIN, госномер и марку руками. Сам документ зафиксирован, приём машины не блокируется."
          : "Не удалось прочитать техпаспорт. PDF можно открыть по HTTPS; для скана попробуйте чёткое фото без бликов. Данные также можно заполнить вручную.");
    } finally {
      setPassportBusy(false);
    }
  }

  /**
   * Менеджер выбрал мотор китайской сборки из списка справочника КНР: подбор
   * повторяется с этим кодом как с единственным — масло по коду, фильтры по
   * коду и брату модели. Код уезжает и в заказ.
   */
  /** Номер ИИ (OEM или его кросс в SCT) добавляется в карточку фильтра — уедет механику как «сверить». */
  function adoptAiFilter(category: "oil" | "air" | "cabin" | "transmission", item: AiOpinionFilter, partNumber: string) {
    setLookup((current) => {
      if (!current) return current;
      const list = current.serviceFilters[category] ?? [];
      if (list.some((existing) => existing.partNumber === partNumber)) return current;
      const added: OilFilter = { partNumber, url: item.sourceUrl, source: `ИИ · OEM ${item.oem}${item.sourceHost ? ` (${item.sourceHost})` : ""}${partNumber !== item.oem ? " · кросс SCT" : ""}`, confidence: "catalog" };
      return { ...current, serviceFilters: { ...current.serviceFilters, [category]: [...list, added] } };
    });
  }

  function chooseChinaEngine(option: ChinaEngineOption) {
    setCatalogEngineCode(option.code);
    setCatalogFuelType(option.fuel === "diesel" ? "diesel" : "gasoline");
    setForm((current) => ({ ...current, engineDisplacementCc: String(option.cc), enginePowerKw: option.kw ? String(option.kw) : current.enginePowerKw }));
    void lookupVin(form.vin, {
      engineCode: option.code,
      engineDisplacementCc: String(option.cc),
      enginePowerKw: option.kw ? String(option.kw) : undefined,
      fuelType: option.fuel === "diesel" ? "diesel" : "gasoline",
    });
  }

  /**
   * Ключ поиска RAVENOL — марка, модель, год и класс объёма (2494 и 2500 см³ —
   * один мотор 2,5 л), без кодов, мощности и VIN. Одинаковый ключ — тот же
   * поиск: подбор по VIN, вернувшись, не запускает второй такой же, а запасной
   * подбор без VIN берёт уже идущий поиск с VIN. Коды и мощность от подбора
   * дополняют поиск, только если он сам модификацию не выбрал.
   */
  const ravenolTargetOf = (make: string, model: string, year: string, engineDisplacementCc: string): RavenolTarget => {
    const cc = Number(displacementForServer(engineDisplacementCc));
    const clean = (value: string) => String(value ?? "").trim().toUpperCase();
    return { make: clean(make), model: clean(model), year: clean(year), ccClass: cc > 0 ? String(Math.round(cc / 100)) : "" };
  };
  /**
   * Тот же ли это поиск. Ключ строится до подбора из формы, а после — из
   * ответа декодера, и они расходятся в обычных случаях: в техпаспорте год
   * выпуска 2015, а по VIN модельный 2016; объём ещё не вписан, а декодер его
   * знает. Строгое сравнение выбрасывало идущий поиск и запускало второй
   * полный цикл search → recommend. Теперь пустой год или объём совпадает с
   * любым, год ±1 — тот же; марка и модель — строго.
   */
  const sameRavenolTarget = (left: RavenolTarget, right: RavenolTarget) => {
    if (left.make !== right.make || left.model !== right.model) return false;
    const leftYear = Number(left.year);
    const rightYear = Number(right.year);
    const yearClose = !left.year || !right.year || (Number.isFinite(leftYear) && Number.isFinite(rightYear) && Math.abs(leftYear - rightYear) <= 1);
    const ccClose = !left.ccClass || !right.ccClass || left.ccClass === right.ccClass;
    return yearClose && ccClose;
  };
  /** Новый запрос к RAVENOL: прежний, если он ещё в пути, отменяется. */
  function nextRavenolSignal(): AbortSignal {
    ravenolAbort.current?.abort();
    const controller = new AbortController();
    ravenolAbort.current = controller;
    return controller.signal;
  }

  /** Погасить идущие поиски RAVENOL: машина другая или справочник не нужен (электромобиль). */
  function cancelRavenolFlows() {
    ravenolFlowSequence.current += 1;
    ravenolActive.current = null;
    ravenolAbort.current?.abort();
    ravenolAbort.current = null;
    setRavenolBusy(false);
    setRavenolCardLoading(false);
  }

  /**
   * Подбор узнал электромобиль: вид работ один раз ставится «Только фильтры».
   * Не замок — масло двигателя (BMW i3 REx с ДВС) и масло редуктора
   * менеджер включает чипом, и повторно подбор его выбор не снимает.
   */
  function applyElectricDefault(vehicleKeyText: string) {
    const key = vehicleKeyText.trim().toUpperCase();
    if (electricDefaultFor.current === key) return;
    electricDefaultFor.current = key;
    setScope("filters");
  }

  /**
   * RAVENOL рядом с подбором, а не после него.
   *
   * Раньше цепочка шла строго по очереди: подбор по каталогам (до 55 с), потом
   * поиск модификации RAVENOL, потом его рекомендация — до полутора минут,
   * пока масло не вставало на место, и всё это время кнопка оплаты была серой.
   * Теперь поиск стартует, как только известны марка и модель, а если такой
   * же уже идёт — второй не запускается.
   */
  function startRavenolAlongside(make: string, model: string, year: string, bodyCodes: string[], engineCodes: string[], engineDisplacementCc: string, enginePowerKw: string, vin: string, decodedSignals: DecodedVehicleSignals): Promise<boolean> {
    if (!make || !model) return Promise.resolve(false);
    if (ravenolManualType.current) return Promise.resolve(true);
    const active = ravenolActive.current;
    if (active && sameRavenolTarget(active.target, ravenolTargetOf(make, model, year, engineDisplacementCc))) return active.done;
    return searchRavenol(make, model, year, bodyCodes, engineCodes, engineDisplacementCc, enginePowerKw, vin, false, decodedSignals, null);
  }

  /**
   * Итог подбора по машине — на экран вместе с тем, что уже ответил RAVENOL.
   * Кто из двух пришёл первым, неважно: основа — подбор, RAVENOL дополняет.
   */
  function acceptVehicleLookup(payload: Lookup) {
    lookupBase.current = payload;
    const merged = withRavenol(payload, ravenolResult.current);
    setLookup(merged);
    applyOilSelection(merged);
  }

  async function lookupVin(
    vin = form.vin,
    hints: { make?: string; model?: string; year?: string; engineDisplacementCc?: string; enginePowerKw?: string; engineCode?: string; bodyCode?: string; trim?: string; series?: string; driveType?: string; fuelType?: "gasoline" | "diesel" } = {},
    // Только для запасного подбора, когда декодер VIN машину не знает: год
    // начала выпуска модификации из подборщика и её коды. В hints их не
    // кладём — год из подсказки вернулся бы в форму как год машины.
    fallback: { fallbackYear?: string; fallbackReason?: string; codes?: { engineCode: string; bodyCodes: string[]; fuelType?: "gasoline" | "diesel" } } = {},
  ) {
    if (vin.replace(/[^A-Z0-9]/gi, "").length < 6) return;
    const requestId = ++vehicleLookupSequence.current;
    setBusy(true); setError("");
    // Хинты техпаспорта и карточки (код двигателя, кузов, топливо) едут в
    // RAVENOL сразу — иначе дизель может получить бензиновую модификацию.
    // Когда машину передали хинтами (выбор из карточки, техпаспорт), коды
    // каталога и сигналы прошлого подбора не берём: в этом замыкании они ещё
    // от предыдущей машины.
    const fromVehicleHints = Boolean(hints.make || hints.model);
    const baseSignals: DecodedVehicleSignals = fromVehicleHints ? {} : { ...decodedVehicleSignals, fuelType: decodedVehicleSignals.fuelType || catalogFuelType };
    const hintedSignals: DecodedVehicleSignals = { ...baseSignals, trim: hints.trim || baseSignals.trim, series: hints.series || baseSignals.series, driveType: hints.driveType || baseSignals.driveType, fuelType: hints.fuelType || baseSignals.fuelType };
    const hintedBodyCodes = hints.bodyCode ? [hints.bodyCode] : fromVehicleHints || !catalogBodyCodes.length ? [] : catalogBodyCodes;
    const hintedEngineCodes = hints.engineCode ? [hints.engineCode] : !fromVehicleHints && catalogEngineCode ? [catalogEngineCode] : [];
    const earlyMake = hints.make || form.make;
    const earlyModel = hints.model || form.model;
    if (earlyMake && earlyModel) {
      void startRavenolAlongside(earlyMake, earlyModel, hints.year || form.year, hintedBodyCodes, hintedEngineCodes, hints.engineDisplacementCc || form.engineDisplacementCc, hints.enginePowerKw || form.enginePowerKw, vin, hintedSignals);
    } else if (!ravenolManualType.current) {
      // Марку и модель узнаем только из VIN — прежний поиск RAVENOL был про другие данные.
      cancelRavenolFlows();
    }
    try {
    const mileageKm = Number(form.initialMileageKm);
    const response = await fetchWithTimeout("/api/vehicles/lookup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vin, make: hints.make || form.make, model: hints.model || form.model, year: hints.year || form.year, engineDisplacementCc: hints.engineDisplacementCc || form.engineDisplacementCc, enginePowerKw: hints.enginePowerKw || form.enginePowerKw, engineCode: hints.engineCode, bodyCode: hints.bodyCode, trim: hints.trim, series: hints.series, driveType: hints.driveType, fuelType: hints.fuelType, mileageKm: Number.isFinite(mileageKm) && mileageKm > 0 ? mileageKm : undefined }) }, HEAVY_REQUEST_TIMEOUT_MS);
    const payload = await response.json() as Lookup & { error?: string; engineAspiration?: Aspiration; powertrain?: PowertrainInfo; highMileageAdvice?: HighMileageAdviceEntry[]; highMileageMatches?: Array<CatalogMatch & { viscosity?: string; pricePerLiterTiyn?: number }>; catalogWarning?: string; decoded?: { engineDisplacementCc?: string; enginePowerKw?: string } | null };
    if (requestId !== vehicleLookupSequence.current) return;
    if (!response.ok) {
      const make = hints.make || form.make;
      const model = hints.model || form.model;
      const year = hints.year || form.year;
      // Не всякий отказ означает «машину не опознали». Истёкшая смена, общий
      // потолок запросов и отказ самих каталогов приходят тем же путём, и
      // раньше все три объявлялись менеджеру одинаково: «VIN не найден». Он
      // перезагружал техпаспорт и получал то же самое, потому что дело было
      // вовсе не в документе.
      if (response.status === 401) {
        setError("Смена в CRM закончилась — войдите заново, подбор повторится.");
        setVehicleLookupNotice("");
        return;
      }
      if (response.status === 429) {
        setError("Слишком много запросов подряд — подождите полминуты и нажмите «Подобрать».");
        setVehicleLookupNotice("");
        return;
      }
      const reason = response.status >= 500
        ? "Каталоги сейчас не отвечают. CRM продолжила поиск по данным техпаспорта"
        : "VIN/FRAME не найден в основном декодере. CRM продолжила поиск по данным техпаспорта";
      // Подбор по марке, модели и году — не «путь для тех, кто пришёл без
      // документа», а единственный путь с лестницей повторов: упрощённое имя
      // модели, сброс объёма и мощности, расширение по модели и году. Подбор
      // по VIN делает ровно один заход, и когда он не удался, машина с
      // техпаспортом получала подбор слабее, чем та же машина, введённая
      // руками. Теперь отказ по VIN перекидывает запрос именно туда.
      // Года нет, но машина выбрана в подборщике — берём начало выпуска её
      // модификации (в форму он не попадает, заметка говорит об этом).
      const searchYear = /^\d{4}$/.test(year) ? year : /^\d{4}$/.test(fallback.fallbackYear ?? "") ? fallback.fallbackYear ?? "" : "";
      if (make && model && searchYear) {
        setError("");
        setVehicleLookupNotice(`${reason} — идёт подбор по марке, модели и году.`);
        const yearNote = searchYear !== year && fallback.fallbackReason ? `. ${fallback.fallbackReason}` : "";
        await searchWithoutVin({
          make, model, year: searchYear,
          engineDisplacementCc: hints.engineDisplacementCc || form.engineDisplacementCc,
          enginePowerKw: hints.enginePowerKw || form.enginePowerKw,
        }, `${reason}${yearNote}`, fallback.codes);
        return;
      }
      if (make && model) {
        setError("");
        setVehicleLookupNotice(`${reason} и резервным справочникам.`);
        // RAVENOL по этим данным уже ищет с начала подбора — второй поиск не нужен.
        await startRavenolAlongside(make, model, year, hintedBodyCodes, hintedEngineCodes, hints.engineDisplacementCc || form.engineDisplacementCc, hints.enginePowerKw || form.enginePowerKw, vin, hintedSignals);
      } else setError(payload.error ?? "Автомобиль не найден");
    } else {
      // Подбор по этому VIN отработал. Дальше уход из поля VIN его не повторяет:
      // первый проход сам дописывает марку, модель и объём в форму, из-за чего
      // второй запрос уходил уже с другим ключом кэша и гонял внешние каталоги
      // по второму кругу. Ручная кнопка «Подобрать» при этом работает всегда.
      resolvedVin.current = normalizedVin(vin);
      // Склад мог не прочитаться, когда машина и фильтры уже подобраны — тогда
      // сервер говорит об этом отдельной строкой, а не рушит весь подбор.
      setVehicleLookupNotice(payload.catalogWarning ?? "");
      setHighMileageAdvice(payload.highMileageAdvice ?? []);
      setHighMileageMatches(payload.highMileageMatches ?? []);
      setEngineAspiration(payload.engineAspiration ?? null);
      setPowertrain(payload.powertrain ?? null);
      const application = payload.applications[0];
      const make = application?.make || payload.vehicle?.make || hints.make || form.make;
      const model = application?.model || payload.vehicle?.model || hints.model || form.model;
      const year = payload.vehicle?.modelYear || hints.year || form.year;
      // VIN раскрыл другую марку или модель, чем выбрана в подборщике (Camry
      // XV50 в подборщике, а VIN — от Corolla): форма сейчас примет данные
      // декодера, а карточка, код мотора и вписанный подборщиком объём так и
      // остались бы про прежнюю машину. Снимаем их — модификацию подберёт
      // Oil Finder по VIN. Объём, который с тех пор правил человек, остаётся.
      const podborFilledCc = podborPickRef.current?.filledCc ?? "";
      const podborDropped = dropPodborCardIfOther(make, model, "vin");
      const staleCc = (value: string) => podborDropped && podborOwnsDisplacement(value, podborFilledCc);
      const formDisplacementCc = staleCc(form.engineDisplacementCc) ? "" : form.engineDisplacementCc;
      // Объём и мощность в техпаспорте — цифры, переписанные человеком, и они
      // регулярно расходятся с заводскими: округление (2997 → 2999), ошибка в
      // разряде, данные предыдущей машины.
      //
      // Само значение остаётся паспортным: у нас ездят модификации не того
      // рынка, который знает открытый декодер, и подменять документ его
      // показаниями нельзя. А вот сказать менеджеру о расхождении — надо, и
      // сравнивать для этого нужно с тем, что декодер прочитал сам. Раньше
      // сравнение шло с карточкой машины, куда паспортное значение и
      // возвращалось: цифра сверялась сама с собой, и предупреждение не могло
      // появиться ни разу.
      const factoryDisplacementCc = payload.vehicle?.engineDisplacementCc || "";
      const factoryPowerKw = payload.vehicle?.enginePowerKw || "";
      const decodedDisplacementCc = payload.decoded?.engineDisplacementCc || "";
      const hintDisplacementCc = staleCc(hints.engineDisplacementCc ?? "") ? "" : hints.engineDisplacementCc;
      const engineDisplacementCc = factoryDisplacementCc || hintDisplacementCc || formDisplacementCc;
      const enginePowerKw = factoryPowerKw || hints.enginePowerKw || form.enginePowerKw;
      const passportCc = Number(hintDisplacementCc || formDisplacementCc);
      const factoryCc = Number(decodedDisplacementCc);
      // Больше 3 % — это уже не округление, а другая цифра.
      const displacementConflict = passportCc > 0 && factoryCc > 0
        && Math.abs(passportCc - factoryCc) / factoryCc > 0.03;
      const fuelType = /gasoline|petrol|бензин/i.test(payload.vehicle?.fuelType ?? "") ? "gasoline" as const
        : /diesel|дизел/i.test(payload.vehicle?.fuelType ?? "") ? "diesel" as const : hints.fuelType || decodedVehicleSignals.fuelType;
      const decodedSignals: DecodedVehicleSignals = {
        trim: payload.vehicle?.trim || hints.trim || decodedVehicleSignals.trim,
        series: payload.vehicle?.series || hints.series || decodedVehicleSignals.series,
        driveType: payload.vehicle?.driveType || hints.driveType || decodedVehicleSignals.driveType,
        fuelType,
      };
      setDecodedVehicleSignals(decodedSignals);
      setForm((current) => ({ ...current, make: make || current.make, model: model || current.model, year: year || current.year, engineDisplacementCc: engineDisplacementCc || (staleCc(current.engineDisplacementCc) ? "" : current.engineDisplacementCc), enginePowerKw: enginePowerKw || current.enginePowerKw }));
      if (displacementConflict) {
        setVehicleLookupNotice(`Объём в техпаспорте (${passportCc.toLocaleString("ru-KZ")} см³) расходится с базой по VIN (${factoryCc.toLocaleString("ru-KZ")} см³). Подбор идёт по документу — сверьте цифру глазами, прежде чем выдавать масло.`);
      }
      const electric = payload.powertrain?.powertrain === "electric";
      const active = ravenolActive.current;
      const sameTarget = Boolean(active && sameRavenolTarget(active.target, ravenolTargetOf(make, model, year, engineDisplacementCc)));
      // Ранний поиск RAVENOL шёл по другой машине (VIN поправили после того,
      // как марка и модель уже заполнились; модификация другого года или
      // объёма). Его ответ и карточка не должны влиться в подбор этой машины.
      if (active && !sameTarget && !ravenolManualType.current && !ravenolCardManual.current) {
        ravenolResult.current = null;
        ravenolCardRef.current = null;
        setRavenolCard(null);
      }
      acceptVehicleLookup(payload);
      // Электромобилю масло не подбирается — справочник RAVENOL не нужен.
      if (electric) {
        cancelRavenolFlows();
        applyElectricDefault(normalizedVin(vin));
        setVehicleLookupNotice(`Электромобиль (${payload.powertrain?.reason ?? "по данным VIN"}). Заказ поставлен «Только фильтры» — если у машины есть ДВС (гибрид, увеличитель запаса хода) или меняете масло редуктора, включите масло чипом.`);
      } else if (!ravenolManualType.current) {
        const bodyCodes = payload.identitySignals?.bodyCodes ?? [];
        const engineCodes = payload.identitySignals?.engineCodes ?? [];
        const runWithSignals = () => searchRavenol(make, model, year, bodyCodes, engineCodes, engineDisplacementCc, enginePowerKw, vin, payload.oilSpecifications.length > 0, decodedSignals, payload);
        if (!active || !sameTarget) {
          // VIN дописал марку, модель, год или мотор — прежний поиск шёл по другим данным.
          void runWithSignals();
        } else if (bodyCodes.length || engineCodes.length || factoryPowerKw || (payload as { aiVehicle?: unknown }).aiVehicle) {
          // Поиск по тем же данным уже идёт. Повторяем его с кодами мотора,
          // кузова и мощностью от подбора, только если он сам модификацию не выбрал.
          void active.done.then((resolved) => {
            if (!resolved && requestId === vehicleLookupSequence.current && ravenolActive.current === active && !ravenolManualType.current) void runWithSignals();
          });
        }
      }
    }
    } catch {
      if (requestId === vehicleLookupSequence.current) setError("Сеть прервалась во время подбора — повторите запрос.");
    } finally {
      // Сбой сети не должен оставлять кнопки заблокированными навсегда.
      if (requestId === vehicleLookupSequence.current) setBusy(false);
    }
  }

  /**
   * Подбор без VIN: клиент пришёл без техпаспорта, менеджер заполнил марку,
   * модель и год (вручную или из каталога). Прогоняются те же источники
   * фильтров и масла, пробег включает советник вязкости.
   *
   * Данные можно передать напрямую. Это нужно сразу после разбора документа:
   * поля уже прочитаны, но состояние формы обновится только к следующей
   * отрисовке, и подбор, читающий форму, ушёл бы с пустой маркой.
   */
  async function searchWithoutVin(
    override: Partial<Pick<ManagerForm, "make" | "model" | "year" | "engineDisplacementCc" | "enginePowerKw">> = {},
    reason = "",
    // Коды мотора и кузова прямо из выбора (подборщик RAVENOL): в этом
    // замыкании состояние ещё от прошлой машины — её коды ушли бы в запрос.
    codes?: { engineCode: string; bodyCodes: string[]; fuelType?: "gasoline" | "diesel" },
  ) {
    const make = override.make ?? form.make;
    const model = override.model ?? form.model;
    const year = override.year ?? form.year;
    const engineDisplacementCc = override.engineDisplacementCc ?? form.engineDisplacementCc;
    const enginePowerKw = override.enginePowerKw ?? form.enginePowerKw;
    const engineCode = codes ? codes.engineCode : catalogEngineCode;
    const bodyCodes = codes ? codes.bodyCodes : catalogBodyCodes;
    const fuelType = codes ? codes.fuelType : catalogFuelType;
    if (!make || !model || !/^\d{4}$/.test(year)) {
      setError("Для подбора без VIN нужны марка, модель и год (4 цифры)");
      return;
    }
    const requestId = ++vehicleLookupSequence.current;
    setBusy(true); setError(""); setVehicleLookupNotice("");
    // RAVENOL — сразу, параллельно с каталогами. Если он уже ищет по этим же
    // данным (подбор по VIN не удался и перекинул сюда), берётся тот поиск.
    const signals: DecodedVehicleSignals = codes ? { fuelType } : { ...decodedVehicleSignals, fuelType: decodedVehicleSignals.fuelType || fuelType };
    void startRavenolAlongside(make, model, year, bodyCodes, engineCode ? [engineCode] : [], engineDisplacementCc, enginePowerKw, "", signals);
    try {
    const mileageKm = Number(form.initialMileageKm);
    const response = await fetchWithTimeout("/api/vehicles/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        make,
        model,
        year,
        engineDisplacementCc: engineDisplacementCc || undefined,
        enginePowerKw: enginePowerKw ? String(Math.round(Number(enginePowerKw))) : undefined,
        engineCode: engineCode || undefined,
        bodyCode: bodyCodes[0] || undefined,
        fuelType,
        mileageKm: Number.isFinite(mileageKm) && mileageKm > 0 ? mileageKm : undefined,
      }),
    }, HEAVY_REQUEST_TIMEOUT_MS);
    const payload = await response.json() as {
      error?: string;
      serviceFilters?: Lookup["serviceFilters"];
      serviceFilterNotes?: Lookup["serviceFilterNotes"];
      oilSpecifications?: FluidSpec[];
      catalogMatches?: CatalogMatch[];
      engineAspiration?: Aspiration;
      powertrain?: PowertrainInfo;
      highMileageAdvice?: HighMileageAdviceEntry[];
      highMileageMatches?: Array<CatalogMatch & { viscosity?: string; pricePerLiterTiyn?: number }>;
      sources?: { filters?: FilterSource[] };
      catalogWarning?: string;
      /** Мотор по модели из таблицы кузовов JDM: «Мотор по модели Pajero Junior: 4A31». */
      frameEngine?: FrameEngine | null;
    };
    if (requestId !== vehicleLookupSequence.current) return;
    if (!response.ok) {
      // Ничего не найдено — не уходим молча: причина показывается прямо в
      // блоке подбора, а RAVENOL уже ищет параллельно — он объяснит, если
      // введённый год не совпадает ни с одним выпуском модели (Changan CS55
      // Plus «2000» при выпуске с 2017), и покажет ближайшие модификации.
      setError("");
      setVehicleLookupNotice(`${reason ? `${reason}. ` : ""}${payload.error ?? "По марке, модели и году ничего не найдено"}. Проверьте год, объём и мощность — ниже ближайшие модификации из справочника. Масло можно выбрать и без подбора.`);
      return;
    }
    const emptyFilters = { oil: [], air: [], fuel: [], cabin: [], transmission: [] };
    const lookupPayload: LookupWithFrame = {
      applications: [],
      vehicle: null,
      oilFilters: payload.serviceFilters?.oil ?? [],
      serviceFilters: payload.serviceFilters ?? emptyFilters,
      serviceFilterNotes: payload.serviceFilterNotes,
      oilSpecifications: payload.oilSpecifications ?? [],
      catalogMatches: payload.catalogMatches ?? [],
      sources: { filters: payload.sources?.filters },
      frameEngine: payload.frameEngine ?? null,
    };
    setHighMileageAdvice(payload.highMileageAdvice ?? []);
    setHighMileageMatches(payload.highMileageMatches ?? []);
    setEngineAspiration(payload.engineAspiration ?? null);
    setPowertrain(payload.powertrain ?? null);
    acceptVehicleLookup(lookupPayload);
    if (payload.powertrain?.powertrain === "electric") {
      // Электромобилю масло не подбирается — справочник RAVENOL не нужен.
      cancelRavenolFlows();
      applyElectricDefault(`${make}|${model}|${year}`);
      setVehicleLookupNotice(`Электромобиль (${payload.powertrain.reason}). Заказ поставлен «Только фильтры» — если у машины есть ДВС (гибрид, увеличитель запаса хода) или меняете масло редуктора, включите масло чипом.`);
    } else {
      // Если своя база не прочиталась, сказать об этом важнее: фильтры
      // подобраны, а масла со склада менеджеру придётся выбирать руками.
      setVehicleLookupNotice(payload.catalogWarning
        ?? (reason
          ? `${reason}: подбор выполнен по марке, модели и году — перед установкой сверить применимость.`
          : "Подбор выполнен по марке, модели и году без VIN — перед установкой сверить применимость."));
    }
    } catch {
      if (requestId === vehicleLookupSequence.current) setError("Сеть прервалась во время подбора — повторите запрос.");
    } finally {
      if (requestId === vehicleLookupSequence.current) setBusy(false);
    }
  }

  /**
   * Подставить масло, литраж и коробку по подбору — везде, где менеджер не
   * выбрал сам. Подбор по машине и RAVENOL отвечают порознь и не по разу,
   * поэтому ручной выбор читается из ref: замыкание ответа создано раньше,
   * чем менеджер нажал на масло, и по состоянию он «ещё ничего не выбрал».
   */
  function applyOilSelection(payload: Pick<Lookup, "oilSpecifications" | "catalogMatches">, card: RavenolVehicleCard | null = ravenolCardRef.current) {
    const manual = manualChoiceRef.current;
    const engine = payload.oilSpecifications.find((item) => item.system === "engine" || /мотор|двигател/i.test(item.component));
    if (!manual.engineProduct) {
      const engineMatch = preferredCatalogMatch(payload.catalogMatches.filter((item) => item.component === engine?.component), products);
      setEngineProductId(engineMatch?.id ?? 0);
    }
    // Сервисная заправка: карточка RAVENOL, иначе справочник подбора. «Сухая
    // заправка» и диапазоны в литраж не подставляются — это полная ёмкость.
    if (!manual.engineVolume) setEngineVolumeMl(autoServiceVolumeMl("engine", engine, card));
    // Коробка выбирается сама только когда вариант ровно один. Раньше сюда
    // молча вставал первый из списка — а список смешивает МКПП, АКПП и
    // вариатор, и жидкости у них несовместимы. Коробку, выбранную руками,
    // находим в новом списке по компоненту и коду.
    const transmissions = payload.oilSpecifications.filter((item) => item.system === "transmission");
    // «Другая / не знаю» — решение менеджера: коробку из справочника сами не
    // ставим, масло и литраж коробки не трогаем вовсе.
    if (manual.transmissionOther) {
      setTransmissionSpecIndex(-1);
    } else {
      const chosen = manual.transmissionSpec;
      let index = chosen ? transmissions.findIndex((item) => item.component === chosen.component && (item.variantCode ?? "") === chosen.variantCode) : -1;
      if (chosen && index < 0) markManual({ transmissionSpec: null });
      else if (chosen && index !== chosen.index) markManual({ transmissionSpec: { ...chosen, index } });
      if (index < 0) index = transmissions.length === 1 ? 0 : -1;
      const transmission = transmissions[index] as FluidSpec | undefined;
      setTransmissionSpecIndex(index);
      if (!manual.transmissionVolume) setTransmissionVolumeMl(autoServiceVolumeMl("transmission", transmission, card));
      if (!manual.transmissionProduct) {
        const transmissionMatch = transmission
          ? preferredCatalogMatch(payload.catalogMatches.filter((item) => item.component === transmission.component && item.variantCode === transmission.variantCode), products)
          : undefined;
        setTransmissionProductId(transmissionMatch?.id ?? 0);
      }
    }
    // «Повторить прошлый заказ»: масло и литраж поставлены по нажатию и
    // помечены ручными. Раньше здесь они ставились заново на каждом ответе
    // подбора и RAVENOL — и затирали 5,0 л, вписанные после «Повторить», или
    // масло, подставленное «Вязкостью по пробегу». Теперь — только то, что не
    // встало по нажатию (каталог ещё не загрузился), и коробка прошлого
    // заказа по коду, если менеджер коробку сам не выбирал.
    const repeat = pendingRepeat.current;
    if (repeat) {
      applyRepeatItems(repeat, products, { skipManual: true });
      const now = manualChoiceRef.current;
      const repeatHasGearbox = Boolean(repeat.items.find((item) => item.system === "transmission")?.variantCode);
      const gearboxDecided = Boolean(now.transmissionSpec || now.transmissionOther);
      const gearboxFound = repeatHasGearbox && !gearboxDecided && applyRepeatTransmission(repeat, transmissions);
      // Повтор отработал — дальше ответы подбора его не повторяют.
      if (products.length && (gearboxFound || gearboxDecided || !repeatHasGearbox)) pendingRepeat.current = null;
    }
  }

  function searchRavenol(make = form.make, model = form.model, year = form.year, bodyCodes: string[] = catalogBodyCodes, engineCodes: string[] = catalogEngineCode ? [catalogEngineCode] : [], engineDisplacementCc = form.engineDisplacementCc, enginePowerKw = form.enginePowerKw, vin = form.vin, hasVerifiedFallback = false, decodedSignals: DecodedVehicleSignals = decodedVehicleSignals, baseLookup: Lookup | null = lookup): Promise<boolean> {
    if (!make || !model) return Promise.resolve(false);
    // Новый поиск — снова автоподбор: «Перепроверить» снимает ручной выбор модификации.
    ravenolManualType.current = false;
    const done = runRavenolSearch(make, model, year, bodyCodes, engineCodes, engineDisplacementCc, enginePowerKw, vin, hasVerifiedFallback, decodedSignals, baseLookup);
    ravenolActive.current = { target: ravenolTargetOf(make, model, year, engineDisplacementCc), done };
    return done;
  }

  /** Поиск модификации RAVENOL; true — рекомендация применена. */
  async function runRavenolSearch(make: string, model: string, year: string, bodyCodes: string[], engineCodes: string[], engineDisplacementCc: string, enginePowerKw: string, vin: string, hasVerifiedFallback: boolean, decodedSignals: DecodedVehicleSignals, baseLookup: Lookup | null): Promise<boolean> {
    const requestId = ++ravenolFlowSequence.current;
    const signal = nextRavenolSignal();
    setRavenolBusy(true); setRavenolCardLoading(false); setOilDisclaimer(""); setRavenolNotice("");
    try {
      const profile = inferVehicleProfile({ vin, make, model, year, engineDisplacementCc, enginePowerKw, fuelType: decodedSignals.fuelType });
      const combinedBodyCodes = [...bodyCodes, ...profile.bodyCodes].filter((value, index, all) => value && all.indexOf(value) === index);
      const combinedEngineCodes = [...engineCodes, ...(profile.engineCodes ?? [])].filter((value, index, all) => value && all.indexOf(value) === index);
      const selectionContext: RavenolSelectionContext = {
        vin,
        make,
        model,
        year,
        bodyCodes: combinedBodyCodes,
        engineCodes: combinedEngineCodes,
        engineDisplacementCc,
        enginePowerKw: profile.enginePowerKw || enginePowerKw || "",
        fuelType: decodedSignals.fuelType || catalogFuelType || profile.fuelType,
      };
      const response = await fetchWithTimeout(CATALOG_OIL_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "search", vin, make, model, year, bodyCodes: combinedBodyCodes, engineCodes: combinedEngineCodes, engineDisplacementCc, enginePowerKw: profile.enginePowerKw, trim: decodedSignals.trim, series: decodedSignals.series, driveType: decodedSignals.driveType, fuelType: decodedSignals.fuelType || catalogFuelType || profile.fuelType, market: profile.market,
        // Что источник узнал по VIN при подборе: по этому Ravenol выберет одну
        // строку из нескольких, а не оставит менеджеру список.
        aiVehicle: (baseLookup as { aiVehicle?: unknown } | null)?.aiVehicle ?? null }), signal });
      const payload = await response.json();
      if (requestId !== ravenolFlowSequence.current) return false;
      if (!response.ok) throw new Error(payload.error);
      const candidates = payload.candidates as RavenolCandidate[];
      const allCandidates = (payload.allCandidates ?? candidates) as RavenolCandidate[];
      const narrowing = (payload.narrowing ?? null) as { narrowed: boolean; total: number; droppedByYear: number; droppedByDisplacement: number } | null;
      setRavenolCandidates(candidates);
      setRavenolAllCandidates(allCandidates);
      setRavenolNarrowing(narrowing);
      if (!candidates.length) {
        const missingEngine = (payload.diagnostic ?? null) as { type: string; offeredDisplacements?: string[] } | null;
        const litres = engineDisplacementCc ? (Number(engineDisplacementCc) / 1000).toLocaleString("ru-KZ", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "";
        const engineNote = missingEngine?.type === "engine_not_in_catalog" && litres
          ? `В каталоге NNN Service у ${make} ${model} нет двигателя ${litres} л (есть: ${(missingEngine.offeredDisplacements ?? []).join(", ")} л).`
          : "В каталоге NNN Service этой модификации нет.";
        // RAVENOL — справка. Его «не нашёл» не запрет: масло выбирается из
        // каталога руками, как и при любом другом подборе.
        // Справочник по коду мотора бывает и не заводским (4A31 Pajero Junior —
        // по сторонним каталогам): тогда «проверенным» его называть нельзя.
        const engineThirdParty = (baseLookup?.oilSpecifications ?? []).some((item) => item.system === "engine" && item.verification === "third_party");
        setRavenolNotice(hasVerifiedFallback
          ? `${engineNote} ${engineThirdParty
            ? "Моторное масло взято из справочника по коду двигателя по сторонним каталогам — подтвердите по сервисной книжке, литраж — по щупу."
            : "Масло и объём взяты из проверенного справочника по коду двигателя."}`
          : `${engineNote} Это только подсказка — масло и литраж выберите сами из каталога или модификацию из полного списка.`);
        return false;
      }
      const top = candidates[0];
      // По году и объёму осталась ровно одна модификация — выбирать не из чего,
      // и заставлять менеджера подтверждать единственный вариант незачем.
      const soleMatch = candidates.length === 1 && Boolean(narrowing?.narrowed);
      if (soleMatch) {
        setRavenolTypeId(top.id);
        setManualModificationOpen(false);
        setRavenolNotice(`Из ${narrowing?.total ?? candidates.length} модификаций по году и объёму подошла одна — ${humanModificationLabel(top.label)}.`);
        return await chooseRavenolType(top.id, baseLookup, top, selectionContext);
      }
      if (canAutoSelectRavenol(candidates, { make, model, year, bodyCodes: combinedBodyCodes, engineCodes: combinedEngineCodes, engineDisplacementCc, enginePowerKw: profile.enginePowerKw, trim: decodedSignals.trim, series: decodedSignals.series, driveType: decodedSignals.driveType, fuelType: decodedSignals.fuelType || catalogFuelType || profile.fuelType, market: profile.market })) {
        setRavenolTypeId(top.id);
        setManualModificationOpen(false);
        const decodedReason = [decodedSignals.trim, engineDisplacementCc ? `${Math.round(Number(engineDisplacementCc))} см³` : "", enginePowerKw ? `${Math.round(Number(enginePowerKw))} кВт` : "", decodedSignals.fuelType === "gasoline" ? "бензин" : decodedSignals.fuelType === "diesel" ? "дизель" : ""].filter(Boolean).join(" · ");
        setRavenolNotice(`Определено автоматически: ${decodedReason || profile.reason}. Уверенность: высокая.`);
        return await chooseRavenolType(top.id, baseLookup, top, selectionContext);
      }
      const aiPick = (payload.aiPick ?? null) as { typeId: string; reason: string } | null;
      const consensus = (payload.consensus ?? null) as { typeId: string; labels: string[]; capacityNote: string } | null;
      if (aiPick?.typeId && candidates.some((candidate) => candidate.id === aiPick.typeId)) {
        // Каталог сузил список, но не до одной строки. Источник, который знает
        // машину по VIN, указал на неё — применяем, а не показываем меню.
        setRavenolTypeId(aiPick.typeId);
        setManualModificationOpen(false);
        setRavenolNotice(`${vin ? "Модификация определена по VIN" : "Модификация выбрана по объёму и мощности из документа"}${aiPick.reason ? `: ${scrubBrand(aiPick.reason)}` : ""}. Если это не та машина — выберите другую в списке ниже.`);
        return await chooseRavenolType(aiPick.typeId, baseLookup, candidates.find((candidate) => candidate.id === aiPick.typeId), selectionContext);
      }
      if (consensus?.typeId) {
        // Точного выбора нет, но у близких модификаций требования к маслу
        // совпали — общую рекомендацию можно применить без ручного выбора.
        setRavenolTypeId(consensus.typeId);
        setManualModificationOpen(false);
        setRavenolNotice(`Требования к маслу совпадают у близких модификаций (${consensus.labels.join(", ")}) — CRM применила общую рекомендацию.${consensus.capacityNote ? ` Объём заправки зависит от двигателя: ${consensus.capacityNote} — уточнить перед заливкой.` : ""}`);
        return await chooseRavenolType(consensus.typeId, baseLookup, candidates.find((candidate) => candidate.id === consensus.typeId), selectionContext);
      }
      setManualModificationOpen(true);
      const diagnostic = (payload.diagnostic ?? null) as { type: string; modelYears: string[]; displacementYears: string[] } | null;
      if (diagnostic?.type === "year_mismatch") {
        const displacementHint = diagnostic.displacementYears.length && engineDisplacementCc
          ? ` Двигатель ${(Number(engineDisplacementCc) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л встречается в выпуске ${diagnostic.displacementYears.join(", ")} — вероятно, год указан неверно.`
          : "";
        setRavenolNotice(`Год ${year} не совпадает ни с одним выпуском ${make.toUpperCase()} ${model.toUpperCase()} в каталоге NNN Service (есть: ${diagnostic.modelYears.join(", ")}). Сверьте год по техпаспорту.${displacementHint}`);
      } else {
        setRavenolNotice("Каталог NNN Service сузил варианты, но требования к маслу у них различаются — выберите модификацию в списке, если нужна подсказка. Масло и литраж можно выбрать и без неё.");
      }
      return false;
    } catch {
      // Отменённый запрос — машина уже другая, говорить о нём нечего.
      if (requestId === ravenolFlowSequence.current && !signal.aborted) setRavenolNotice("Каталог NNN Service сейчас не отвечает — это только подсказка: масло и литраж выбирайте сами, «Перепроверить» можно позже.");
      return false;
    } finally {
      if (requestId === ravenolFlowSequence.current) setRavenolBusy(false);
    }
  }

  /** Рекомендация RAVENOL по модификации; true — применена. */
  async function chooseRavenolType(typeId: string, baseLookup: Lookup | null = lookup, selectedCandidate?: RavenolCandidate, selectionContext?: RavenolSelectionContext): Promise<boolean> {
    const requestId = ++ravenolFlowSequence.current;
    const signal = nextRavenolSignal();
    setRavenolTypeId(typeId);
    setRavenolCardLoading(false);
    if (!typeId) {
      setRavenolBusy(false);
      return false;
    }
    // Общую ошибку не трогаем: RAVENOL — справка, и его запуск не должен
    // стирать сообщение об оформлении заказа.
    setRavenolBusy(true);
    try {
      const selectedModification = selectedCandidate ?? ravenolCandidates.find((candidate) => candidate.id === typeId);
      const context = selectionContext ?? {
        vin: form.vin,
        make: form.make,
        model: form.model,
        year: form.year,
        bodyCodes: baseLookup?.identitySignals?.bodyCodes ?? [],
        engineCodes: baseLookup?.identitySignals?.engineCodes ?? [],
        engineDisplacementCc: form.engineDisplacementCc,
        enginePowerKw: form.enginePowerKw,
        fuelType: decodedVehicleSignals.fuelType,
      };
      const profile = inferVehicleProfile({ ...context, fuelType: context.fuelType });
      const bodyCodes = [...context.bodyCodes, ...(baseLookup?.identitySignals?.bodyCodes ?? []), ...profile.bodyCodes]
        .filter((value, index, all) => value && all.indexOf(value) === index);
      const engineCodes = [...context.engineCodes, ...(baseLookup?.identitySignals?.engineCodes ?? []), ...(profile.engineCodes ?? [])]
        .filter((value, index, all) => value && all.indexOf(value) === index);
      const response = await fetchWithTimeout(CATALOG_OIL_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "recommend",
          typeId,
          modificationLabel: selectedModification?.label,
          vin: context.vin,
          make: context.make,
          model: context.model,
          year: context.year,
          bodyCodes,
          engineCodes,
          engineDisplacementCc: context.engineDisplacementCc,
          enginePowerKw: context.enginePowerKw || profile.enginePowerKw,
          fuelType: context.fuelType || profile.fuelType,
        }),
        signal,
      });
      const payload = await response.json();
      if (requestId !== ravenolFlowSequence.current) return false;
      if (!response.ok) throw new Error(payload.error);
      const recommendation: RavenolRecommendation = {
        oilSpecifications: Array.isArray(payload.oilSpecifications) ? payload.oilSpecifications : [],
        catalogMatches: Array.isArray(payload.catalogMatches) ? payload.catalogMatches : [],
        serviceFilters: payload.serviceFilters,
        serviceFilterNotes: payload.serviceFilterNotes,
        filterSources: payload.filterSources,
      };
      ravenolResult.current = recommendation;
      // Карточку, выбранную руками в подборщике RAVENOL, автоподбор не перебивает.
      const card = ravenolCardManual.current ? ravenolCardRef.current : (payload.card ?? null) as RavenolVehicleCard | null;
      if (!ravenolCardManual.current) {
        ravenolCardRef.current = card;
        setRavenolCard(card);
      }
      // Жидкости — от последнего подбора по машине плюс то, чего он не знает;
      // фильтры RAVENOL добавляются к тому, что уже на экране (там могут быть
      // найденные по номеру и принятые от ИИ артикулы).
      const base = lookupBase.current;
      const fluids = fluidsWithRavenol(base, recommendation);
      setLookup((current) => withRavenolFilters({ ...(current ?? base ?? emptyLookup()), ...fluids }, recommendation));
      applyOilSelection(fluids, card);
      setOilDisclaimer(payload.disclaimer ?? "");
      // Сервер ждёт карточку полсекунды (кэш карточек новый, спецификации
      // старые — первые дни почти у всех машин) и отвечает cardPending: без
      // дозапроса справа стояло «модификация не выбрана», а сервисная заправка
      // из карточки в литраж не подставлялась.
      if (!card && payload.cardPending === true && !ravenolCardManual.current) void followRavenolCard(typeId, requestId, { delaysMs: [1_200, 2_500], reapply: true });
      return true;
    } catch {
      if (requestId === ravenolFlowSequence.current && !signal.aborted) setRavenolNotice("Каталог NNN Service не ответил по этой модификации — это только подсказка: масло и литраж выбирайте сами.");
      return false;
    } finally {
      if (requestId === ravenolFlowSequence.current) setRavenolBusy(false);
    }
  }

  /**
   * Дозапрос карточки RAVENOL по модификации ({ action: "card" }). Ответ
   * принимается, только пока поиск RAVENOL тот же (flow): сменили машину или
   * модификацию — выбрасывается. reapply — литраж узлов, которые менеджер не
   * трогал, заново берётся из карточки (сервисная заправка).
   */
  async function followRavenolCard(typeId: string, flow: number, options: { delaysMs: number[]; reapply: boolean }) {
    const signal = ravenolAbort.current?.signal;
    setRavenolCardLoading(true);
    try {
      for (const delayMs of options.delaysMs) {
        if (delayMs > 0) await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        if (flow !== ravenolFlowSequence.current || signal?.aborted) return;
        const response = await fetchWithTimeout(CATALOG_OIL_API, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "card", typeId }), signal,
        }).catch(() => null);
        const payload = response?.ok ? await response.json().catch(() => null) as { card?: RavenolVehicleCard | null } | null : null;
        if (flow !== ravenolFlowSequence.current || ravenolCardManual.current) return;
        const card = payload?.card ?? null;
        if (!card) continue;
        ravenolCardRef.current = card;
        setRavenolCard(card);
        const recommendation = ravenolResult.current;
        if (options.reapply && recommendation) applyOilSelection(fluidsWithRavenol(lookupBase.current, recommendation), card);
        return;
      }
    } finally {
      if (flow === ravenolFlowSequence.current) setRavenolCardLoading(false);
    }
  }

  /** Менеджер сам выбрал модификацию в списке RAVENOL — автоподбор её больше не перевыбирает. */
  function pickRavenolModification(typeId: string) {
    ravenolManualType.current = Boolean(typeId);
    // Модификацию выбрали в списке Oil Finder — показываем её карточку, а не выбранную раньше в подборщике.
    ravenolCardManual.current = false;
    const selected = ravenolCandidates.find((candidate) => candidate.id === typeId);
    setManualModificationOpen(false);
    void chooseRavenolType(typeId, lookup, selected);
  }

  /**
   * Карточка из подборщика RAVENOL встаёт справа вместо автоподбора Oil
   * Finder и дальше им не перебивается. Это справка: масло не меняется,
   * литраж — только там, где менеджер его не трогал.
   */
  function applyPodborCard(pick: RavenolVehiclePick, options: { fresh: boolean; filledCc: string }) {
    const card = pick.details.card;
    const label = podborPickLabel(pick.details);
    ravenolCardManual.current = true;
    ravenolCardRef.current = card;
    setRavenolCard(card);
    setRavenolCardLoading(false);
    setPodborPick({
      typeId: card.typeId, years: pick.details.years || pick.type?.years || "", label,
      vehicleKey: podborVehicleKey(pick.details.brand || pick.brand?.name, pick.details.model || pick.model?.name),
      filledCc: options.filledCc,
    });
    setRavenolNotice(`Модификация выбрана в каталоге NNN Service: ${label}. Это справка — масло и литраж решаете вы.`);
    const manual = manualChoiceRef.current;
    if (!manual.engineVolume) {
      const engineMl = cardServiceFillMl(cardUnitFor(card, "engine", null));
      if (engineMl > 0) setEngineVolumeMl(engineMl);
    }
    if (!manual.transmissionVolume && !manual.transmissionOther) {
      // Новая машина (fresh): спецификация коробки в этом замыкании — от
      // прежней машины, и по её коду или типу (МКПП) выбирался бы узел новой
      // карточки. Без неё узел берётся, только если он в карточке один.
      const transmissionMl = cardServiceFillMl(cardUnitFor(card, "transmission", options.fresh ? null : selectedTransmissionSpec));
      if (transmissionMl > 0) setTransmissionVolumeMl(transmissionMl);
    }
  }

  /**
   * Машина выбрана в подборщике RAVENOL «как на сайте» (марка → модель →
   * поколение → тип, с картинками) — главный выбор машины на стойке.
   *
   * Новая машина: марка (в нашем написании), модель без поколения, объём из
   * названия типа — только в пустое поле, код мотора; год НЕ подставляется —
   * у модификации диапазон выпуска, он показан подсказкой. VIN остаётся: по
   * нему часто и искали. Сразу за выбором — обычный подбор фильтров.
   *
   * Выбранная машина клиента: её марку, модель и VIN подборщик не трогает —
   * они записаны в карточке, — ставится только карточка RAVENOL.
   */
  function pickVehicleFromPodbor(pick: RavenolVehiclePick) {
    if (form.vehicleId) {
      applyPodborCard(pick, { fresh: false, filledCc: "" });
      return;
    }
    const { details } = pick;
    // Марка и модель — из карточки модификации: она авторитетнее обрывка
    // выдачи поиска. У попадания-типа по VIN поля «Модель» бывает нет, и имя
    // собиралось из адреса — в форму вставало «camry-xv50».
    const fields = podborPickFields({
      brand: details.brand || pick.brand?.name || "",
      model: details.model || pick.model?.name || "",
      type: details.type || pick.type?.name || "",
      years: details.years || pick.type?.years || "",
      engineCodes: details.engineCodes.length ? details.engineCodes : pick.type?.engineCodes ?? [],
      bodyCodes: pick.type?.bodyCodes ?? [],
    });
    // Объём, который вписал прошлый выбор в подборщике, заменяется новым.
    const previousFilledCc = podborPickRef.current?.filledCc ?? "";
    const patch = podborFormPatch(form, fields, previousFilledCc);
    const filledCc = podborFilledCc(form, fields, previousFilledCc);
    vehicleLookupSequence.current += 1;
    ravenolFlowSequence.current += 1;
    resolvedVin.current = "";
    pendingRepeat.current = null;
    // Прежний подбор был про другие данные; масло и литраж, выбранные руками, остаются.
    clearVehicleRecommendations({ keepManualChoice: true });
    setBusy(false);
    setRavenolBusy(false);
    setForm((current) => ({ ...current, ...podborFormPatch(current, fields, previousFilledCc) }));
    setCatalogEngineCode(fields.engineCode);
    setCatalogBodyCodes(fields.bodyCodes);
    setCatalogFuelType(fields.fuelType);
    setCatalogPicked(true);
    // Карточка — после очистки: иначе очистка сняла бы её тут же.
    applyPodborCard(pick, { fresh: true, filledCc });

    const codes = { engineCode: fields.engineCode, bodyCodes: fields.bodyCodes, fuelType: fields.fuelType };
    const lookupYear = podborLookupYear(patch.year, fields.years);
    // Заметка подбора начнётся с этой фразы: менеджер видит, по какому году искали фильтры.
    const reason = patch.year.trim() || !lookupYear ? "" : `Год не указан — для подбора фильтров взят год начала выпуска модификации по каталогу (${lookupYear}), в поле «Год» он не записан`;
    if (normalizedVin(form.vin).length >= 6) {
      // Год в подсказку VIN-подбору не передаём: он вернулся бы в форму как год машины.
      // Но если декодер VIN машину не знает (японский номер кузова, китайский
      // VIN), запасной подбор по марке и модели без года не запускался, и
      // фильтров не было вовсе — туда идёт год начала выпуска модификации.
      void lookupVin(form.vin, {
        make: patch.make, model: patch.model, year: patch.year || undefined,
        engineDisplacementCc: patch.engineDisplacementCc, enginePowerKw: form.enginePowerKw,
        engineCode: codes.engineCode || undefined, bodyCode: codes.bodyCodes[0], fuelType: codes.fuelType,
      }, { fallbackYear: lookupYear, fallbackReason: reason, codes });
      return;
    }
    if (!lookupYear) return;
    void searchWithoutVin({
      make: patch.make, model: patch.model, year: lookupYear,
      engineDisplacementCc: patch.engineDisplacementCc, enginePowerKw: form.enginePowerKw,
    }, reason, codes);
  }

  /** Подборщик открывается на поиске: полный VIN — по VIN, иначе «марка модель». */
  const podborInitialQuery = normalizedVin(form.vin).length === 17
    ? normalizedVin(form.vin)
    : [form.make, form.model].map((value) => value.trim()).filter(Boolean).join(" ");

  function chooseTransmission(value: string) {
    // Пустое значение — «Другая / не знаю», а не нулевая позиция списка.
    const index = value === "" ? -1 : Number(value);
    const selectedSpec = Number.isInteger(index) && index >= 0 ? transmissionSpecs[index] : undefined;
    // Коробку выбрал менеджер — коробка прошлого заказа её больше не перебивает.
    pendingRepeat.current = null;
    setTransmissionSpecIndex(selectedSpec ? index : -1);
    markManual(selectedSpec
      ? { transmissionSpec: { component: selectedSpec.component, variantCode: selectedSpec.variantCode ?? "", index }, transmissionOther: false }
      : { transmissionSpec: null, transmissionOther: true });
    // «Другая / не знаю»: масло и литраж коробки остаются как есть — менеджер
    // видит их в списке и в итоге и меняет сам. Раньше выбор «другая» стирал
    // подставленное масло, и появлялся блокер «масло в коробку».
    if (!selectedSpec) return;
    // Литраж и масло, выбранные руками, смена коробки не трогает: раньше она
    // сбрасывала ручной литраж, и его приходилось вписывать заново.
    const manual = manualChoiceRef.current;
    if (!manual.transmissionVolume) setTransmissionVolumeMl(autoServiceVolumeMl("transmission", selectedSpec, ravenolCardRef.current));
    if (!manual.transmissionProduct) {
      const matches = lookup
        ? lookup.catalogMatches.filter((item) => item.component === selectedSpec.component && item.variantCode === selectedSpec.variantCode)
        : [];
      setTransmissionProductId(preferredCatalogMatch(matches, products)?.id ?? 0);
    }
  }

  /** Масло выбрал менеджер — любое из каталога; подбор его больше не перебивает. */
  function chooseCatalogProduct(system: IntakeOilSystem, productId: number) {
    // Менеджер выбрал масло сам — повтор прошлого заказа больше не навязываем.
    pendingRepeat.current = null;
    if (system === "engine") { setEngineProductId(productId); markManual({ engineProduct: productId > 0 }); }
    else { setTransmissionProductId(productId); markManual({ transmissionProduct: productId > 0 }); }
  }

  /** Литраж вписан руками — любой, без коридора; подбор и смена коробки его не трогают. */
  function setVolumeByHand(system: IntakeOilSystem, volumeMl: number) {
    const value = Math.max(0, Math.round(volumeMl));
    if (system === "engine") { setEngineVolumeMl(value); markManual({ engineVolume: true }); }
    else { setTransmissionVolumeMl(value); markManual({ transmissionVolume: true }); }
  }

  /**
   * Машина опознана достаточно, чтобы принять заказ.
   *
   * Требовался VIN — и подбор по марке с моделью упирался в серую кнопку
   * оплаты без единого слова почему. А клиент без техпаспорта, который «нихуя
   * не знает», — обычное дело за стойкой. Теперь машину опознаёт VIN или
   * госномер — ровно так, как их проверит сервер: номер и станет ключом
   * машины в базе.
   *
   * Год раньше был обязателен, чтобы подбор масла не гадал по поколению.
   * Масло теперь выбирает менеджер, подбор — только подсказка, а сервер
   * принимает заказ и без года.
   */
  const vehicleIdentified = !vehicleKeyProblem(form.vin, form.plate);
  // Постоянный клиент приехал на другой машине. Раньше форма требовала выбрать
  // одну из машин в его карточке — и вторую машину было не завести вовсе:
  // блокер «не выбран автомобиль клиента» держал кнопку, хотя галочка «без
  // техпаспорта» обещала ровно этот случай. Теперь введённый номер или VIN
  // сверяется с карточкой: совпал — надо выбрать ту машину (иначе история
  // раздвоится), не совпал — это новая машина, и сервер заведёт её клиенту.
  // Кириллические двойники (А В Е К М Н О Р С Т У Х) считаются латиницей: госномер,
  // набранный на русской раскладке, — та же машина, что записана латиницей.
  const vehicleKey = (value: string) => normalizePlate(value);
  const knownVehicleMatch = form.customerId && !form.vehicleId
    ? vehicles.find((vehicle) => (form.vin.trim() && vehicleKey(vehicle.vin) === vehicleKey(form.vin))
      || (form.plate.trim() && vehicleKey(vehicle.plate) === vehicleKey(form.plate)))
    : undefined;
  const newVehicleForCustomer = Boolean(form.customerId && vehicles.length > 0 && !form.vehicleId && vehicleIdentified && !knownVehicleMatch);
  // Подбор по каталогам больше не обязателен: машина опознана — заказ можно
  // оформлять, пока подбор и RAVENOL ещё ищут подсказку.
  const selectedVehicleReady = Boolean(
    vehicleIdentified
    && form.make
    && form.model
    && (!form.customerId || vehicles.length === 0 || form.vehicleId || newVehicleForCustomer),
  );
  // «Ручного режима» больше нет: он был обходом обязательного подбора, а
  // подбор теперь не обязателен — масло и литраж выбираются и без него.
  const canRegisterWithoutOrder = Boolean(form.name.trim().length >= 2 && form.phone.trim().length >= 10 && vehicleIdentified && form.make && form.model && !knownVehicleMatch && Number(form.initialMileageKm) >= 0 && form.initialMileageKm !== "");
  // Новая машина без файла и без отметки «вручную / со слов» — сервер откажет; скажем до нажатия.
  const documentBlocked = !form.vehicleId && !document && documentMode === "file";
  /** Машина клиента, выбранная в карточке: ниже её пробега сервер заказ не примет. */
  const selectedVehicleRecord = form.vehicleId ? vehicles.find((vehicle) => vehicle.id === form.vehicleId) : undefined;
  /**
   * Чего не хватает для оплаты — всё, без исключений. Менеджер должен видеть
   * это, а не серую кнопку: раньше масло, литраж и коробка в список не
   * входили, и кнопка стояла серой без единого слова.
   */
  const baseIntakeBlockers = readinessBlockers({
    scope,
    name: form.name, phone: form.phone,
    make: form.make, model: form.model, vin: form.vin, plate: form.plate, year: form.year,
    mileageKm: form.initialMileageKm, savedMileageKm: selectedVehicleRecord?.mileageKm ?? null, dailyKm: form.estimatedDailyKm,
    documentBlocked,
    knownVehiclePlate: knownVehicleMatch ? (knownVehicleMatch.plate || knownVehicleMatch.vin) : null,
    mustPickVehicle: Boolean(form.customerId && vehicles.length > 0 && !form.vehicleId && !vehicleIdentified),
    engine: { productId: engineProductId, volumeMl: engineVolumeMl },
    transmission: { productId: transmissionProductId, volumeMl: transmissionVolumeMl },
  });
  // Сколько стоит залитое масло по цене сервиса: закупка плюс наценка,
  // которую владелец задал в каталоге. Раньше здесь стоял прайс поставщика —
  // то есть цена, по которой масло ПОКУПАЮТ, и заработок сервиса зависел от
  // того, какой в тот раз была скидка.
  // Клиент от СТО-партнёра (выбран в селекте или карточка уже помечена СТО)
  // платит за масло как СТО — по опту, без маржи сервиса. Работы и фильтры —
  // по прайсу. Сумма меняется сразу при переключении «СТО ↔ наш клиент».
  const workshopPricing = Boolean(!form.customerId && workshopId) || Boolean(form.customerId && customerWorkshopName);
  // Наценка выбранного/привязанного СТО: у большинства NULL (общий опт 0 %),
  // у договорных — своя. Бочка считается той же формулой, что на сервере;
  // если цифры всё же разойдутся, сервер ответит 409 с ожидаемой ценой.
  const workshopName = form.customerId ? customerWorkshopName : (workshops.find((buyer) => Number(buyer.id) === Number(workshopId))?.name ?? "");
  const workshopMarkupPercent = workshopPricing
    ? (form.customerId ? customerWorkshopMarkup : (workshops.find((buyer) => Number(buyer.id) === Number(workshopId))?.markupPercent ?? null))
    : null;
  const workshopDrumPrice = (product: Product | undefined) => {
    if (!product) return null;
    if (workshopMarkupPercent === null || workshopMarkupPercent <= 0 || !(Number(product.costPerLiterTiyn) > 0)) return product.workshopPricePerLiterTiyn ?? product.salePricePerLiterTiyn;
    return containerSalePrice({ kind: "drum", costPerLiterTiyn: Number(product.costPerLiterTiyn), catalogPricePerLiterTiyn: Number(product.pricePerLiterTiyn ?? 0), buyer: "workshop", workshopMarkupPercent, markups }).pricePerLiterTiyn;
  };
  const workshopCanisterPrice = (product: Product | undefined) => {
    const base = product?.workshopCanisterPricePerLiterTiyn ?? product?.canisterPricePerLiterTiyn ?? null;
    if (base === null || workshopMarkupPercent === null || workshopMarkupPercent <= 0) return base;
    // Закупка канистры на стойке не видна — опт 0 % и есть закупка в целых тенге.
    return Math.round((Number(base) * (1 + workshopMarkupPercent / 100)) / 100) * 100;
  };
  /**
   * Цена литра клиенту по выбранной таре: канистра или бочка, клиенту СТО —
   * по опту. Одна формула на сумму заказа, список масел и полосу итога —
   * иначе цифра в списке разошлась бы с суммой к оплате.
   */
  const oilPricePerLiterTiyn = (product: Product | undefined, kind: "drum" | "canister") => {
    const canister = kind === "canister"
      ? (workshopPricing ? workshopCanisterPrice(product) : product?.canisterPricePerLiterTiyn)
      : null;
    const drum = workshopPricing ? workshopDrumPrice(product) : product?.salePricePerLiterTiyn;
    return Number(canister ?? drum ?? product?.pricePerLiterTiyn ?? 0);
  };
  /**
   * Канистры штуками (11.10.2026): из канистры клиент покупает канистры
   * целиком — цена канистр, а не литры × цена литра; остаток забирает он.
   * Клиенту СТО, «без цены» и по гарантии — по-старому, литрами (так же
   * считает сервер). Фасовка — по цене той канистры, что выдаст склад.
   */
  const stoNoChargeSelected = Boolean(stoNoChargeWorkshopId);
  const canisterPackOptions = (product: Product | undefined): CanisterPackOption[] => (product?.canisterPacks ?? [])
    .filter((pack) => pack.count > 0 && pack.nominalMl > 0)
    .map((pack) => ({ nominalMl: pack.nominalMl, count: pack.count, priceTiyn: Math.round(pack.pricePerLiterTiyn * pack.nominalMl / 1000) }));
  const canisterPlan = (system: IntakeOilSystem) => {
    const productId = system === "engine" ? engineProductId : transmissionProductId;
    const kind = system === "engine" ? engineContainerKind : transmissionContainerKind;
    const volumeMl = system === "engine" ? engineVolumeMl : transmissionVolumeMl;
    const on = system === "engine" ? scope !== "transmission" && scope !== "filters" : scope !== "engine" && scope !== "filters";
    const packs = canisterPackOptions(products.find((candidate) => candidate.id === productId));
    if (!on || kind !== "canister" || !packs.length || workshopPricing || stoNoChargeSelected || warrantyForJobCode.trim()) return null;
    const hand = handCanisterPicks[system];
    const set = hand && hand.productId === productId ? hand.set : cheapestCanisterSet(packs, volumeMl);
    // volumeMl — литры канистр набора, needMl — сколько лить.
    return { productId, packs, set, needMl: volumeMl, byHand: Boolean(hand && hand.productId === productId), ...canisterSetTotals(set, packs) };
  };
  const engineCanisters = canisterPlan("engine");
  const transmissionCanisters = canisterPlan("transmission");
  /** Счётчик фасовки: менеджер добавил или убрал канистру — дальше набор его. */
  function stepCanister(system: IntakeOilSystem, nominalMl: number, delta: 1 | -1) {
    const plan = system === "engine" ? engineCanisters : transmissionCanisters;
    if (!plan) return;
    const pack = plan.packs.find((candidate) => candidate.nominalMl === nominalMl);
    if (!pack) return;
    const next = Math.max(0, Math.min(pack.count, (plan.set[nominalMl] ?? 0) + delta));
    setHandCanisterPicks((current) => ({ ...current, [system]: { productId: plan.productId, set: { ...plan.set, [nominalMl]: next } } }));
  }
  const oilCostTiyn = [
    scope !== "transmission" && scope !== "filters" ? { productId: engineProductId, volumeMl: engineVolumeMl, kind: engineContainerKind, canisters: engineCanisters } : null,
    scope !== "engine" && scope !== "filters" ? { productId: transmissionProductId, volumeMl: transmissionVolumeMl, kind: transmissionContainerKind, canisters: transmissionCanisters } : null,
  ].filter(Boolean).reduce((total, item) => {
    if (item!.canisters) return total + item!.canisters.priceTiyn;
    const product = products.find((candidate) => candidate.id === item!.productId);
    return total + Math.round((item!.volumeMl / 1000) * oilPricePerLiterTiyn(product, item!.kind));
  }, 0);
  // Канистр меньше, чем лить, — сервер откажет: скажем до оплаты.
  const canisterShortBlockers = [
    engineCanisters && engineCanisters.volumeMl < engineCanisters.needMl ? "двигатель: канистр меньше, чем лить" : "",
    transmissionCanisters && transmissionCanisters.volumeMl < transmissionCanisters.needMl ? "коробка: канистр меньше, чем лить" : "",
  ].filter(Boolean);
  const intakeBlockers = [...baseIntakeBlockers, ...canisterShortBlockers];
  // Фильтры со склада — по их цене продажи, как только менеджер их выбрал.
  const partsCostTiyn = extraServiceIds.reduce((total, id) => total + (partById(extraParts[id])?.salePriceTiyn ?? 0), 0);
  // Жидкости под услуги — литры по цене литра со склада, как их спишет оплата.
  const fluidById = (id: number | undefined) => fluids.find((fluid) => fluid.id === id);
  const fluidCostTiyn = (pick: FluidPick | undefined) => Math.round(fluidLiters(pick) * (fluidById(pick?.productId)?.pricePerLiterTiyn ?? 0));
  const fluidsCostTiyn = extraServiceIds.reduce((total, id) => total + fluidCostTiyn(extraFluids[id]), 0);
  // Работы — по прайсу владельца; цену, поправленную для этого заказа, берём вместо прайса.
  const servicePriceTiyn = (id: string) => extraServicePriceOverride[id] ?? extraServicePrices[id] ?? 0;
  const laborCostTiyn = extraServiceIds.reduce((total, id) => total + servicePriceTiyn(id), 0);
  // Масло за счёт СТО — только когда СТО известно: иначе долг писать некому.
  // Масло для СТО без цены: в сумму не входит и в долг не пишется — цену
  // менеджер выбивает мимо CRM. Отметка сильнее «за счёт СТО в долг».
  const stoNoCharge = Boolean(stoNoChargeWorkshopId);
  const stoNoChargeName = stoNoCharge ? (workshops.find((buyer) => String(buyer.id) === stoNoChargeWorkshopId)?.name ?? "СТО") : "";
  const oilPaidByWorkshop = workshopPricing && oilOnWorkshopAccount && !stoNoCharge;
  const clientOilCostTiyn = oilPaidByWorkshop || stoNoCharge ? 0 : oilCostTiyn;
  // Сумма к оплате складывается сама: масло по нашей цене, фильтры со склада,
  // работы по прайсу. Менеджер правит итог, если договорились иначе.
  // Заказ СТО «без цены» принимается без оплаты целиком: расчёт с СТО идёт
  // мимо CRM, здесь только списание со склада и отчёт «СТО».
  const suggestedAmountKzt = stoNoCharge ? 0 : Math.round((clientOilCostTiyn + partsCostTiyn + fluidsCostTiyn + laborCostTiyn) / 100);
  const effectiveAmountKzt = amountEditedByHand || amountKzt > 0 ? amountKzt : suggestedAmountKzt;
  const engineMarkupProduct = products.find((candidate) => candidate.id === engineProductId);

  // Масло — любое из каталога, литраж — любой больше нуля, коробку из подбора
  // выбирать не обязательно, подбор и RAVENOL ждать не нужно. Всё, чего не
  // хватает, названо в intakeBlockers — кнопка без объяснений не сереет.
  const currentOrderReady = selectedVehicleReady && intakeBlockers.length === 0;
  /** Заказ законно на 0 ₸: гарантийная переделка, заказ СТО «без цены» или всё масло за счёт СТО без работ и деталей. */
  const zeroAmountAllowed = Boolean(warrantyForJobCode.trim()) || stoNoCharge || (oilPaidByWorkshop && partsCostTiyn + fluidsCostTiyn + laborCostTiyn === 0);
  /** «Создать заказ»: держат только сама отправка и разбор техпаспорта (он перепишет поля машины). */
  const canSubmitOrder = currentOrderReady && !submitting && !passportBusy;
  /**
   * Механик заказа: выбранный руками, а пока не трогали — единственный на
   * смене. Двое на смене или никого — решает менеджер; не выбрал — заказ
   * уйдёт без механика, назначат в очереди.
   */
  const mechanicsOnShift = mechanics.filter((mechanic) => mechanic.onShift);
  const intakeMechanic = intakeMechanicId > 0
    ? mechanics.find((mechanic) => mechanic.id === intakeMechanicId) ?? null
    : intakeMechanicId === 0 && mechanicsOnShift.length === 1 ? mechanicsOnShift[0] : null;
  /**
   * Подсказки рядом с кнопкой — не запреты: что уйдёт на сервер не так, как
   * набрано, и чего ещё ждём от подбора.
   */
  const intakeHints = (() => {
    const hints: string[] = [];
    if (busy && !submitting) hints.push("подбор по каталогам ещё идёт — заказ можно оформить и сейчас");
    if (ravenolBusy) hints.push("каталог ещё ищет — это только подсказка, ждать не обязательно");
    const stockHint = (label: string, productId: number, kind: "drum" | "canister") => {
      const product = products.find((candidate) => candidate.id === productId);
      if (!product) return;
      const drum = Boolean(product.containerId && (product.remainingMl ?? 0) > 0);
      const canisters = (product.canisters ?? 0) > 0;
      if (!drum && !canisters) hints.push(`${label}: у «${product.name}» по складу нет ни бочки, ни канистр — если приход не принят, сервер заказ не примет`);
      else if (kind === "canister" && !canisters) hints.push(`${label}: канистр «${product.name}» нет — переключите «из бочки»`);
    };
    if (scope === "engine" || scope === "both") stockHint("Двигатель", engineProductId, engineContainerKind);
    if (scope === "transmission" || scope === "both") stockHint("Коробка", transmissionProductId, transmissionContainerKind);
    if (!form.year.trim() && !catalogPicked && !vinSelfSufficient) hints.push("год не указан — подсказка по маслу будет шире, заказ это не держит");
    // Пустой пробег (или 0) сервер понимает как «не назвали»: у известной
    // машины — выбранной или узнанной по VIN/госномеру — остаётся последний
    // сохранённый, и механик впишет одометр при закрытии; новой — 0 км.
    if (!(Number(form.initialMileageKm) > 0)) {
      hints.push(selectedVehicleRecord
        ? `пробег не указан — останется последний сохранённый (${Number(selectedVehicleRecord.mileageKm || 0).toLocaleString("ru-KZ")} км), механик впишет одометр при закрытии`
        : "пробег не указан — у известной машины останется последний сохранённый, новой запишется 0 км");
    }
    // Механика не выбрали — заказ оформится, но в очереди повиснет «без механика».
    if (mechanicsLoaded && mechanics.length > 0 && !intakeMechanic) hints.push("механик не выбран — заказ встанет в очередь без механика, назначите его там");
    else if (intakeMechanic && !intakeMechanic.onShift) hints.push(`у ${intakeMechanic.name} не открыта смена — откройте её в «Очередь и смены», иначе табель посчитается по закрытым работам`);
    // Код гарантии не вида NNN-… на сервер не уходит — сказать об этом до оплаты.
    if (warrantyForJobCode.trim() && !/^NNN-[A-Z0-9]+$/i.test(warrantyForJobCode.trim())) hints.push("код гарантии не вида NNN-… — на сервер он не уйдёт, заказ оформится как обычный");
    // Сверка склада не ответила — деталь уйдёт в заказ, а её цены в сумме нет.
    if (extraServiceIds.some((id) => extraParts[id] && !partById(extraParts[id]))) hints.push("цена фильтра со склада не загрузилась — сумма посчитана без детали, проверьте её");
    if (!form.estimatedDailyKm.trim()) hints.push(selectedVehicleRecord ? "км в день не указаны — останутся прежние из карточки" : "км в день не указаны — новой машине считаем 40 км в день");
    if (!form.color.trim()) hints.push("цвет не указан — запишется «не указан»");
    const cc = displacementForServer(form.engineDisplacementCc);
    if (form.engineDisplacementCc.trim() && cc !== form.engineDisplacementCc.trim()) {
      hints.push(cc ? `объём двигателя запишется как ${cc} см³` : "объём двигателя не число — запишется пустым");
    }
    return hints;
  })();
  /**
   * Разбор документа глазами менеджера. Список полей, которые надо сверить,
   * отдельно — предупреждения о том, что поля противоречат друг другу, и
   * отдельно — то, что дочитал ИИ, но вопросов не вызвало.
   */
  const passportReviewLines = passportReview.needsReview.map((name) => {
    const field = passportReview.fields?.[name];
    const parts = [PASSPORT_FIELD_LABEL[name]];
    if (field?.value) parts.push(`«${field.value}»`);
    if (field?.note) parts.push(`— ${field.note}`);
    else if (!field?.value) parts.push("— не прочиталось");
    if (field?.origin === "ai") parts.push(`(${PASSPORT_ORIGIN_LABEL.ai})`);
    return { name, text: parts.join(" ") };
  });
  /**
   * Остальные замечания: сверки полей между собой и те поля, что прошли по
   * уверенности, но всё же вызвали вопрос. Отбрасываются только повторы —
   * поля, о которых строка уже написана выше.
   */
  const passportCrossWarnings = passportReview.warnings.filter(
    (warning) => !passportReview.needsReview.some((name) => warning.startsWith(`${PASSPORT_FIELD_LABEL[name]}:`)),
  );
  const passportAiOnly = passportReview.aiFilled.filter((name) => !passportReview.needsReview.includes(name));
  /**
   * Подсветка сомнительного поля прямо в форме: подставить значение молча
   * нельзя, а выбросить его — значит заставить менеджера переписывать документ
   * руками. Поэтому значение остаётся, но поле видно издалека.
   */
  const passportFieldStyle = (name: PassportFieldName) => passportReview.needsReview.includes(name)
    ? { borderColor: "#d9a441", background: "#fff7e9" }
    : undefined;
  const scopeLabels: Record<string, string> = { engine: "Замена масла в двигателе", transmission: "Замена жидкости КПП", both: "Двигатель + коробка", filters: "Замена фильтров" };
  /** Строка моторного масла из подбора: подсказка над списком масел, литраж по умолчанию, карточка машины. */
  const engineSpecification = lookup?.oilSpecifications.find((specification) => specification.system === "engine");
  // С 08.10.2026 механика назначает менеджер, и заказ с механиком уже в работе,
  // даже если механик ничего не сканировал (статус в базе остаётся ready).
  const queueStage = (job: QueueJob): "ready" | "in_progress" => job.status === "in_progress" || Number(job.mechanicId) > 0 ? "in_progress" : "ready";
  const queueCounts = { all: queue.length, ready: queue.filter((job) => queueStage(job) === "ready").length, in_progress: queue.filter((job) => queueStage(job) === "in_progress").length };
  const normalizedQueueSearch = queueSearch.trim().toLocaleLowerCase("ru");
  const visibleQueue = queue.filter((job) => (queueFilter === "all" || queueStage(job) === queueFilter)
    && (!normalizedQueueSearch || `${job.code} ${job.make} ${job.model} ${job.plate} ${job.customerName} ${job.mechanicName}`.toLocaleLowerCase("ru").includes(normalizedQueueSearch)));
  function openOperations(id = "manager-active-queue", status: "all" | "ready" | "in_progress" = "all") {
    setWorkspaceView("operations");
    setQueueFilter(status);
    // К сменам приходят, чтобы открыть смену, а табель был свёрнут: человек
    // видел один заголовок и не понимал, где же кнопка. Раскрываем сразу.
    if (id === "manager-shifts") { setShiftsOpen(true); void loadShifts(); }
    window.requestAnimationFrame(() => window.document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "smooth" }));
  }
  /**
   * Enter в поле формы — «применить», а не «оформить заказ с оплатой».
   * «Создать заказ» теперь активна и во время подбора, и Enter в пробеге, VIN
   * или литрах антифриза неявно отправлял форму: создавались задание и
   * подтверждённый платёж на подставленную сумму, которую менеджер ещё не
   * проверил. Отправка — только кнопкой; свои действия на Enter (поиск
   * клиента, номер фильтра, поиск масла) поля выполняют сами.
   */
  function blockImplicitSubmit(event: React.KeyboardEvent<HTMLFormElement>) {
    if (event.key !== "Enter") return;
    const target = event.target;
    if (target instanceof HTMLInputElement && !["submit", "button", "image", "reset"].includes(target.type)) event.preventDefault();
  }
  /** К «Оплате»: там сумма, причина скидки и ответы сервера — кнопка в полосе итога от них далеко. */
  function revealPaymentSection() {
    window.requestAnimationFrame(() => window.document.getElementById("intake-payment")?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start",
    }));
  }

  async function createJob(event: React.FormEvent) {
    event.preventDefault();
    // Повторное нажатие (Enter) во время отправки — второй заказ с оплатой.
    if (submitting) return;
    // RAVENOL и подбор не ждём: это подсказка. Держит только то, без чего
    // сервер заказ не примет, — оно названо словами, а не серой кнопкой.
    if (!currentOrderReady || passportBusy) {
      setError(passportBusy
        ? "Техпаспорт ещё читается — через пару секунд он заполнит поля машины."
        : `Не хватает: ${intakeBlockers.join(", ") || "выберите машину клиента"}.`);
      return;
    }
    // Ноль в сумме — это не бесплатная услуга, а незаполненное поле: такой
    // заказ уходил на сервер и всплывал у владельца пустой строкой в выручке.
    // Бесплатной законно бывает только гарантийная переделка.
    if (!warrantyForJobCode.trim()) {
      // Ноль законен у заказа СТО «без цены» (расчёт мимо CRM) и когда всё
      // масло за счёт СТО, а работ и деталей нет — счёт уйдёт СТО. Раньше
      // здесь не было «без цены», и менеджер ставил 1 ₸, чтобы оформить заказ.
      if (effectiveAmountKzt <= 0 && !zeroAmountAllowed) {
        setError("Впишите сумму, которую принимаете с клиента: заказ на 0 ₸ не создаётся. Если это гарантийная переделка — укажите код исходной работы.");
        revealPaymentSection();
        return;
      }
      // В целых тенге: подставленная сумма — это round(тиыны / 100), и при
      // 4,3 л × 3 308 ₸ она на 40 тиын «меньше масла» — заказ не проходил
      // по собственной подсказке. Скидка ниже цены масла идёт с причиной.
      if (effectiveAmountKzt < Math.round(clientOilCostTiyn / 100) && priceOverrideReason.trim().length < 5) {
        setPriceOverrideNeeded(true);
        setError(`Сумма меньше стоимости одного только масла по заказу (${formatMoney(clientOilCostTiyn)}). Проверьте цифру — или впишите причину скидки ниже, и заказ пройдёт.`);
        revealPaymentSection();
        return;
      }
    }
    // Окна «Масло не по требованию производителя» больше нет: масло выбирает
    // сервис, допуски — только подсказка в списке. Подтверждение на каждом
    // заказе тормозило стойку и ничего не защищало — «Да, заливаем» жали не
    // читая, в том числе на масло, которое карточка называла подходящим.
    //
    // Жидкость выбрана, а литров нет — молча оформить «без списания» нельзя:
    // менеджер думает, что антифриз спишется, а он останется на полке. Любое
    // количество больше нуля (до 200 л) проходит.
    const badFluid = extraServiceIds.find((id) => fluidPickIssue(extraFluids[id]));
    if (badFluid) {
      setError(`«${EXTRA_SERVICES.find((service) => service.id === badFluid)?.label ?? "Услуга"}»: ${fluidPickIssue(extraFluids[badFluid])}.`);
      return;
    }
    setSubmitting(true); setError("");
    const items = [];
    // Показанные фильтры сервер собирает из всех позиций подряд: в двух
    // позициях одни и те же артикулы задваивались в задании. Кладём их в одну —
    // первую (двигатель, а без него коробку).
    const filtersCarrier: "engine" | "transmission" = scope === "transmission" ? "transmission" : "engine";
    const itemWithEvidence = (system: "engine" | "transmission", productId: number, expectedVolumeMl: number, variantCode: string, manualVolumeOverride: boolean) => {
      // Доказательства подбора берутся у той коробки, которую выбрал менеджер:
      // поиск по коду модификации подставлял сюда первую совпавшую, и на сервер
      // уходили объём с вязкостью соседней коробки.
      const spec = system === "engine" ? lookup?.oilSpecifications.find((item) => item.system === "engine") : selectedTransmissionSpec;
      const match = lookup?.catalogMatches.find((item) => item.id === productId && item.component === spec?.component && item.variantCode === spec?.variantCode);
      return {
        system, productId, expectedVolumeMl, variantCode, manualVolumeOverride, volumeOverrideReason,
        // Источник уходит в заказ и дальше механику: имени и адресов внешнего каталога там быть не должно.
        selectionSource: displaySource(spec?.source ?? "Ручной выбор менеджера"),
        selectionSourceUrl: displaySourceUrl(spec?.sourceUrl) ?? "",
        selectionConfidence: match?.confidence === "confirmed" ? "confirmed" as const : "manual" as const,
        selectionEvidence: { component: spec?.component, variantCode: spec?.variantCode, viscosity: spec?.viscosity, capacity: spec?.capacity, serviceInterval: spec?.serviceInterval, matchReason: match?.reason, oilFilters: system === "engine" ? lookup?.oilFilters ?? [] : [], serviceFilters: system === filtersCarrier ? lookup?.serviceFilters ?? {} : {} },
      };
    };
    // Литраж «вручную» — когда его вписал менеджер или подставлять было нечего
    // (нет спецификации, сухая заправка, диапазон): сервер пишет это в журнал.
    const engineVolumeByHand = manualChoice.engineVolume || !engineSpecification || requiresManualServiceVolume(engineSpecification);
    const transmissionVolumeByHand = manualChoice.transmissionVolume || !selectedTransmissionSpec || requiresManualServiceVolume(selectedTransmissionSpec);
    const picksPayload = (plan: typeof engineCanisters) => plan
      ? { canisterPicks: Object.entries(plan.set).filter(([, count]) => count > 0).map(([nominalMl, count]) => ({ nominalMl: Number(nominalMl), count })) }
      : {};
    if (scope !== "transmission" && scope !== "filters") items.push({ ...itemWithEvidence("engine", engineProductId, engineVolumeMl, "", engineVolumeByHand), containerKind: engineContainerKind, ...picksPayload(engineCanisters) });
    if (scope !== "engine" && scope !== "filters") items.push({ ...itemWithEvidence("transmission", transmissionProductId, transmissionVolumeMl, transmissionVariant, transmissionVolumeByHand), containerKind: transmissionContainerKind, ...picksPayload(transmissionCanisters) });
    // Обрыв связи на стойке не должен оставлять кнопку залипшей: без try/catch
    // менеджер не видел ошибки и оформлял приёмку заново — появлялась вторая
    // работа и второй платёж.
    try {
    const response = await fetchWithTimeout("/api/manager/intake", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      ...form,
      // Машина в базе живёт под своим идентификатором, и обычно это VIN. Когда
      // клиент приехал без техпаспорта и VIN неизвестен, ключом становится
      // госномер: он есть всегда, а вписать VIN позже можно в карточке
      // автомобиля. Без этого приёмка упиралась в серую кнопку оплаты.
      vin: form.vin.trim() || latinizeDoubles(form.plate),
      year: form.year.trim() ? Number(form.year) : null, serviceScope: scope,
      // Цвет, «км в день» и пробег новой машины на масло не влияют и больше не
      // держат заказ: пустые уходят значениями по умолчанию, объём «1.6» —
      // кубиками, мощность с запятой — числом. Сервер без них не принимал.
      initialMileageKm: mileageForServer(form.initialMileageKm), estimatedDailyKm: dailyKmForServer(form.estimatedDailyKm),
      color: colorForServer(form.color), engineDisplacementCc: displacementForServer(form.engineDisplacementCc), enginePowerKw: powerForServer(form.enginePowerKw),
      // Только код работы (NNN-…): VIN и прочее, попавшее сюда по ошибке, не отправляется.
      warrantyForJobCode: /^NNN-[A-Z0-9]+$/i.test(warrantyForJobCode.trim()) ? warrantyForJobCode.trim() : "",
      confirmNewVehicle: similarVehicles.length > 0,
      // Catalogue-derived codes are evidence for the current lookup, not new
      // primary identity data. Existing confirmed codes are merged by the API.
      engineCode: "", bodyCode: "",
      trim: decodedVehicleSignals.trim ?? "", series: decodedVehicleSignals.series ?? "", driveType: decodedVehicleSignals.driveType ?? "", fuelType: decodedVehicleSignals.fuelType ?? "",
      amountKzt: effectiveAmountKzt, paymentMethod, paymentReference, priceOverrideReason: priceOverrideReason.trim(), documentSha256: document?.hash ?? "", originalName: document?.name ?? "", parseConfidence: document?.confirmation ?? document?.confidence ?? 0,
      withoutDocument: !document && documentMode === "none", manualDocument: !document && documentMode === "manual",
      workshopId: form.customerId ? null : (Number(workshopId) || null), breakIn, oilOnWorkshopAccount: oilOnWorkshopAccount && !stoNoCharge,
      // Механика выбирает менеджер — QR механику больше не показываем.
      ...(intakeMechanic ? { mechanicId: intakeMechanic.id } : {}),
      stoNoCharge: stoNoCharge ? { workshopId: Number(stoNoChargeWorkshopId) } : null, items,
      // Артикулы фильтров с экрана — при любом объёме работ. У заказа «Только
      // фильтры» позиций масла нет, и без этого поля показанное клиенту
      // терялось, когда сервер сам не подтвердил фильтры (машина без VIN,
      // перепроверка не уложилась в бюджет): механик получал пустое задание.
      // Дубли с доказательством позиции сервер отбрасывает сам.
      shownFilters: lookup?.serviceFilters ?? {},
      extraServices: extraServiceIds,
      extraParts: Object.fromEntries(Object.entries(extraParts).filter(([id, itemId]) => extraServiceIds.includes(id) && itemId > 0)),
      extraFluids: fluidsForRequest(extraFluids, extraServiceIds),
      // Цена каждой работы в этом заказе — прайс или правка менеджера: уходит
      // в строку услуги, чтобы владелец видел продажи ниже прайса.
      extraServicePrices: Object.fromEntries(extraServiceIds.map((id) => [id, Math.round(servicePriceTiyn(id) / 100)])),
    }) }, HEAVY_REQUEST_TIMEOUT_MS);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const ownedElsewhere = payload.needsConfirmation === "transferVehicle" && payload.conflictVehicle;
      // Чужая машина — не сбой: решение показано в боксе ниже, красная ошибка только мешала бы.
      setError(ownedElsewhere ? "" : (payload.error ?? "Не удалось создать работу"));
      setVolumeConflicts(Array.isArray(payload.volumeConflicts) ? payload.volumeConflicts : []);
      setVolumeConflictDetails(Array.isArray(payload.volumeConflictDetails) ? payload.volumeConflictDetails : []);
      // Объём — не та ошибка, которую ищут глазами по всей странице: ведём прямо к полю причины.
      if (Array.isArray(payload.volumeConflicts) && payload.volumeConflicts.length) {
        window.requestAnimationFrame(() => {
          const field = window.document.getElementById("intake-volume-reason");
          field?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center" });
          (field as HTMLInputElement | null)?.focus();
        });
      }
      setSimilarVehicles(Array.isArray(payload.similarVehicles) ? payload.similarVehicles : []);
      setConflictVehicle(ownedElsewhere ? payload.conflictVehicle as ConflictVehicle : null);
      if (payload.needsConfirmation === "priceOverrideReason") setPriceOverrideNeeded(true);
      if (payload.needsConfirmation === "workshopMarkup" && Number(payload.oilCostKzt) > 0) {
        // Масло — по серверной цене с наценкой СТО, остальное (фильтры, жидкости, работы) — как насчитала стойка.
        setAmountKzt(Math.round((partsCostTiyn + fluidsCostTiyn + laborCostTiyn) / 100) + Number(payload.oilCostKzt));
        setAmountEditedByHand(true);
      }
      // Пробег оставили пустым, а машину сервер узнал по VIN или госномеру —
      // он просит не меньше записанного. Цифру из ответа подставляем в поле:
      // менеджер сверяет её с одометром и жмёт ещё раз, а не ищет, откуда она.
      const savedMileage = typeof payload.error === "string" ? /Пробег ниже последнего сохранённого:\s*([\d\s  ]+)\s*км/.exec(payload.error)?.[1] : undefined;
      if (savedMileage) {
        const km = savedMileage.replace(/\D/g, "");
        if (km) {
          setForm((current) => ({ ...current, initialMileageKm: km }));
          setError(`${payload.error}. Подставили этот пробег — сверьте с одометром и нажмите «Создать заказ» ещё раз.`);
        }
      }
      // Ошибку видно и в полосе итога, но то, что с ней делать (причина
      // скидки, чья машина, похожий VIN), стоит в «Оплате» — ведём туда.
      if (!(Array.isArray(payload.volumeConflicts) && payload.volumeConflicts.length)) revealPaymentSection();
      playError();
    } else {
      setVolumeConflicts([]); setVolumeConflictDetails([]); setVolumeOverrideReason(""); setWarrantyForJobCode(""); setSimilarVehicles([]); setConflictVehicle(null);
      setPriceOverrideReason(""); setPriceOverrideNeeded(false);
      setResult(payload);
      // QR и личная ссылка клиента переживут уход на другую страницу: заново
      // их взять неоткуда, а перевыпуск гасит уже показанный клиенту QR.
      writeLastResult(payload);
      // Заказ оформлен — черновику больше незачем жить. Признак взводим до
      // очистки: иначе автосохранение допишет его обратно на следующем рендере.
      draftClosed.current = true;
      pendingDraft.current = null;
      clearIntakeDraft();
      // Сигнал на всю стойку: заказ ушёл механику, можно звать следующего.
      playOrderCreated();
    }
    } catch {
      setError("Связь с сервером прервалась. Проверьте очередь заданий: если работа уже создана, повторно оформлять и брать оплату не нужно.");
      playError();
    } finally {
      setSubmitting(false);
    }
  }

  /**
   * Масла для выбора — ВЕСЬ каталог (bootstrap отдаёт категорию «масло» без
   * архива), для мотора и для коробки одинаково.
   *
   * Раньше здесь стоял строгий отсев по системе: из мотора убирались масла с
   * ACEA E7 и допусками Cummins, из механики — ATF, моторное масло в коробку не
   * попадало никогда. Владелец решил: масло выбирает сервис — «можно залить
   * совершенно другое». Теперь ничего не отбрасывается, меняется только
   * порядок: жидкость нужного рода первой (для коробки — ATF, CVT или MTF по её
   * типу, потом прочие трансмиссионные), внутри — по близости к требованию
   * производителя и RAVENOL, при равенстве — что есть на складе. Подпись
   * «совпало: …» — подсказка, а не пропуск.
   */
  const engineCardUnit = cardUnitFor(ravenolCard, "engine", engineSpecification);
  const transmissionCardUnit = cardUnitFor(ravenolCard, "transmission", selectedTransmissionSpec);
  // Список коробки считается, только когда он на экране (работа по коробке
  // или открыта картотека коробки): сравнение всего каталога не бесплатно.
  const transmissionListNeeded = scope === "transmission" || scope === "both" || oilCatalogOpen === "transmission";
  const engineOilChoices = useMemo(
    () => rankOilChoices(products, { system: "engine", requirement: oilRequirement("engine", engineSpecification, engineCardUnit), inStock: stockedOil }),
    [products, engineSpecification, engineCardUnit],
  );
  const transmissionOilChoices = useMemo(() => transmissionListNeeded
    ? rankOilChoices(products, {
      system: "transmission",
      requirement: oilRequirement("transmission", selectedTransmissionSpec, transmissionCardUnit),
      gearbox: gearboxKind(selectedTransmissionSpec, transmissionCardUnit),
      inStock: stockedOil,
    })
    : [],
  [transmissionListNeeded, products, selectedTransmissionSpec, transmissionCardUnit]);
  const oilChoices = { engine: engineOilChoices, transmission: transmissionOilChoices };
  /** Готовый список для экрана выбора масла: товар и что у него совпало с требованием. Выбрать можно любое. */
  const oilChoicesFor = (system: IntakeOilSystem): ProductOilChoice[] => oilChoices[system];
  /** Узел карточки RAVENOL для строки масла — объёмы, интервалы, рекомендованные масла. */
  const ravenolUnitFor = (system: IntakeOilSystem) => system === "engine" ? engineCardUnit : transmissionCardUnit;
  /** Быстрые кнопки литража: «4,4 сервисная», «5,3 сухая», «7,5 полная». */
  const volumePresetsFor = (system: IntakeOilSystem): VolumePreset[] => system === "engine"
    ? volumePresets({ unit: engineCardUnit, serviceMl: serviceVolumeMl(engineSpecification), fullMl: fullFillVolumeMl(engineSpecification) })
    : volumePresets({ unit: transmissionCardUnit, serviceMl: serviceVolumeMl(selectedTransmissionSpec), fullMl: fullFillVolumeMl(selectedTransmissionSpec) });
  /** Масла, которые сверка каталога подтвердила по вязкости и допуску, — «✓» в подписи, не больше. */
  const confirmedProductIdsFor = (system: IntakeOilSystem): number[] => {
    const specification = system === "engine" ? engineSpecification : selectedTransmissionSpec;
    if (!specification || !lookup) return [];
    return lookup.catalogMatches
      .filter((item) => item.confidence === "confirmed" && item.component === specification.component && (system === "engine" || item.variantCode === specification.variantCode))
      .map((item) => item.id);
  };
  /** Требование к маслу строкой-подсказкой: справочник подбора, а без него — карточка RAVENOL. */
  const oilRequirementNote = (system: IntakeOilSystem): { viscosity: string; label: string; approvals: string[]; source: string; origin: "specification" | "card" } | null => {
    const specification = system === "engine" ? engineSpecification : selectedTransmissionSpec;
    if (specification) return { viscosity: specification.viscosity, label: specification.viscosity, approvals: specification.approvals ?? [], source: specification.source ?? "", origin: "specification" };
    const unit = ravenolUnitFor(system);
    const viscosity = [...(unit?.viscosities ?? []), ...(unit?.fluidTypes ?? [])].join(" / ");
    // label — для экрана: тип жидкости общим допуском, без линейки товара каталога.
    const label = unit ? [...unit.viscosities, ...fluidTypeLabels(unit)].join(" / ") : "";
    // Откуда требование — явным полем origin, а не по тексту источника.
    return unit && viscosity ? { viscosity, label, approvals: [], source: "Каталог NNN Service", origin: "card" } : null;
  };
  const transmissionGearbox = gearboxKind(selectedTransmissionSpec, transmissionCardUnit);
  const transmissionRowTitle = transmissionGearbox === "manual" ? "Механическая коробка"
    : transmissionGearbox === "cvt" ? "Вариатор CVT"
      : transmissionGearbox === "dct" ? "Роботизированная коробка"
        : transmissionGearbox === "automatic" ? "Автоматическая коробка" : "Коробка передач";
  const engineAdvisedViscosities = highMileageAdvice.find((item) => item.component === engineSpecification?.component && item.advice.level !== "keep")?.advice.suggestedViscosities ?? [];
  // Заводских данных по мотору нет — механику и менеджеру нужно видеть, от чего
  // отталкиваться: объём и мощность из техпаспорта, а литраж — по мануалу/щупу.
  const engineManualHint = lookup && !engineSpecification && !engineCardUnit && !isElectric
    ? `Заводские данные по мотору не найдены. По техпаспорту: ${[form.engineDisplacementCc ? `${form.engineDisplacementCc} см³` : "", form.enginePowerKw ? `${form.enginePowerKw} кВт` : "", form.year ? `${form.year} г.` : ""].filter(Boolean).join(", ") || "объём и мощность не указаны"}. Масло выберите из каталога, литраж — по руководству или по щупу; механику это уйдёт как ручной выбор.`
    : "";

  // ---------- Экран приёмки: что и как показать ----------
  // Подбор, RAVENOL и проверки выше не меняются — здесь только вид: работы
  // чипами, масло списком со склада, литраж полем с быстрыми кнопками,
  // фильтры с фото и полоса итога внизу.
  const engineOn = scope === "engine" || scope === "both";
  const transmissionOn = scope === "transmission" || scope === "both";
  const engineProduct = products.find((product) => product.id === engineProductId);
  const transmissionProduct = products.find((product) => product.id === transmissionProductId);
  /**
   * «Откуда льём» — под тару, которая у масла есть. Выбрали масло только в
   * канистрах — переключаемся на канистру (иначе цена бралась от несуществующей
   * бочки, а приёмка отказывала «нет бочки»); масло только в бочке — на бочку.
   * Если есть и то и другое, выбор менеджера не трогаем.
   */
  const engineTare = engineProduct ? `${engineProduct.id}:${engineProduct.containerId ? 1 : 0}:${engineProduct.canisterPricePerLiterTiyn ? 1 : 0}` : "";
  const transmissionTare = transmissionProduct ? `${transmissionProduct.id}:${transmissionProduct.containerId ? 1 : 0}:${transmissionProduct.canisterPricePerLiterTiyn ? 1 : 0}` : "";
  useEffect(() => {
    const fit = (product: Product | undefined, kind: "drum" | "canister"): "drum" | "canister" => {
      if (!product) return kind;
      const hasDrum = Boolean(product.containerId);
      const hasCanister = Boolean(product.canisterPricePerLiterTiyn);
      if (kind === "drum" && !hasDrum && hasCanister) return "canister";
      if (kind === "canister" && !hasCanister && hasDrum) return "drum";
      return kind;
    };
    const engineKind = fit(engineProduct, engineContainerKind);
    if (engineKind !== engineContainerKind) setEngineContainerKind(engineKind);
    const transmissionKind = fit(transmissionProduct, transmissionContainerKind);
    if (transmissionKind !== transmissionContainerKind) setTransmissionContainerKind(transmissionKind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineTare, transmissionTare]);
  const selectedServices = EXTRA_SERVICES.filter((service) => extraServiceIds.includes(service.id));
  /** Чипы «Масло двигателя» и «Масло коробки» вместо переключателя объёма работ; оба сняты — заказ только на фильтры и работы. */
  function toggleOilJob(system: IntakeOilSystem) {
    const nextEngine = system === "engine" ? !engineOn : engineOn;
    const nextTransmission = system === "transmission" ? !transmissionOn : transmissionOn;
    setScope(nextEngine && nextTransmission ? "both" : nextEngine ? "engine" : nextTransmission ? "transmission" : "filters");
  }
  const jobChips: JobChipItem[] = [
    // Электромобиль — подсказка, не замок: у гибрида с увеличителем запаса
    // хода есть ДВС, а масло редуктора меняют и у чистого электромобиля.
    { key: "oil:engine", label: "Масло двигателя", on: engineOn, hint: isElectric ? "Подбор считает машину электромобилем — включите, если у неё есть ДВС" : undefined },
    { key: "oil:transmission", label: "Масло коробки", on: transmissionOn, hint: isElectric ? "Электромобиль: здесь же оформляется замена масла редуктора" : undefined },
    ...EXTRA_SERVICES.map((service) => ({
      key: service.id,
      label: SERVICE_CHIP_LABEL[service.id] ?? service.label,
      on: extraServiceIds.includes(service.id),
      hint: servicePriceTiyn(service.id) > 0 ? `${service.label} · работа ${formatMoney(servicePriceTiyn(service.id))}` : service.label,
    })),
  ];
  function toggleJob(key: string) {
    if (key === "oil:engine") toggleOilJob("engine");
    else if (key === "oil:transmission") toggleOilJob("transmission");
    else toggleExtraService(key, !extraServiceIds.includes(key));
  }
  /**
   * Розничная цена литра по таре — «Из бочки» / «Из канистры», как во вкладке
   * «Цены». Её и только её видно в списке масел: экран стойки смотрит клиент,
   * а у клиента от СТО цена литра считалась по опту (закупка, 0 %), и в списке
   * стояли закупочные цифры. Сумма к оплате СТО по-прежнему по опту.
   */
  const retailOilPricePerLiterTiyn = (product: Product | undefined, kind: "drum" | "canister") => {
    const canister = Number(product?.canisterPricePerLiterTiyn ?? 0);
    const drum = Number(product?.salePricePerLiterTiyn ?? product?.pricePerLiterTiyn ?? 0);
    // Тара, которой у масла нет, цены не даёт: масло только в канистрах
    // стояло с «цена не задана», потому что список брал цену бочки.
    if (canister > 0 && (kind === "canister" || !product?.containerId)) return canister;
    return drum || canister;
  };
  /**
   * Фасовки канистр масла. Старый ответ сервера фасовок не знает — тогда одна
   * «фасовка» без объёма не рисуется, и строка канистр берёт цену литра.
   */
  const canisterPacksOf = (product: Product) => (product.canisterPacks ?? []).filter((pack) => pack.count > 0 && pack.nominalMl > 0);
  /** Строка «Канистры» в списке масел — отрицательный id того же масла: выбор по ней ставит тару «канистра». */
  const canisterRowId = (productId: number) => -productId;
  /** Какую строку списка подсветить: канистры — если льём из канистры (или бочки у масла нет). */
  const oilRowSelected = (productId: number, kind: "drum" | "canister") => {
    if (productId <= 0) return null;
    const product = products.find((candidate) => candidate.id === productId);
    const hasCanisters = product ? canisterPacksOf(product).length > 0 || (product.canisters ?? 0) > 0 : false;
    return hasCanisters && (kind === "canister" || !product?.containerId) ? canisterRowId(productId) : productId;
  };
  /** Выбор строки: масло и тара разом — строка «Канистры» значит лить из канистры. */
  function chooseOilRow(system: IntakeOilSystem, rowId: number) {
    chooseCatalogProduct(system, Math.abs(rowId));
    const kind = rowId < 0 ? "canister" : "drum";
    if (system === "engine") setEngineContainerKind(kind); else setTransmissionContainerKind(kind);
  }
  /**
   * Весь каталог для списка масел — двумя группами (11.10.2026): «Из бочки»
   * с ценой литра и «Канистры» с ценой канистры целиком по каждой фасовке.
   * Раньше у масла была одна строка с ценой «за литр» по выбранной таре, и
   * литровая канистра за 17 000 ₸/л стояла рядом с четвёркой за 8 125 ₸/л
   * без объяснения. Масло с бочкой и канистрами попадает в обе группы:
   * строка канистр — с отрицательным id, по нему выбор ставит и тару.
   * «✓» — сверка каталога подтвердила допуск.
   */
  const oilListItems = (system: IntakeOilSystem) => {
    const confirmed = new Set(confirmedProductIdsFor(system));
    const drums: Array<OilChoiceItem<Product & OilChoiceProduct>> = [];
    const canisters: typeof drums = [];
    const catalog: typeof drums = [];
    for (const { product, comparison } of oilChoicesFor(system)) {
      const label = compactMatchLabel(comparison);
      const marked = { ...comparison, label: confirmed.has(product.id) ? `✓ ${label}` : label };
      const packs = canisterPacksOf(product);
      if (product.containerId) {
        const perLiter = retailOilPricePerLiterTiyn(product, "drum");
        drums.push({ section: "Из бочки — цена за литр", comparison: marked, product: { ...product, inStock: true,
          stockText: `бочка ${formatLiters(product.remainingMl ?? 0)}`, priceText: perLiter > 0 ? `${formatMoney(perLiter)}/л` : "цена не задана" } });
      }
      if (packs.length) {
        const count = packs.reduce((total, pack) => total + pack.count, 0);
        canisters.push({ section: "Канистры — цена за канистру", comparison: marked, product: { ...product, id: canisterRowId(product.id), inStock: true,
          stockText: `${count} ${pluralCanisters(count)}`,
          priceText: packs.map((pack) => `${formatLiters(pack.nominalMl)} — ${formatMoney(Math.round(pack.pricePerLiterTiyn * pack.nominalMl / 1000))}`).join("\n") } });
      }
      // Только початые канистры: штукой их не продать, льют литрами — цена литра.
      if (!packs.length && (product.canisters ?? 0) > 0) {
        const perLiter = retailOilPricePerLiterTiyn(product, "canister");
        canisters.push({ section: "Канистры — цена за канистру", comparison: marked, product: { ...product, id: canisterRowId(product.id), inStock: true,
          stockText: `початые · ${product.canisters} ${pluralCanisters(product.canisters ?? 0)}`, priceText: perLiter > 0 ? `${formatMoney(perLiter)}/л` : "цена не задана" } });
      }
      if (!product.containerId && !packs.length && !((product.canisters ?? 0) > 0)) {
        const perLiter = retailOilPricePerLiterTiyn(product, "drum");
        catalog.push({ section: "Нет на складе — цена за литр", comparison: marked, product: { ...product, inStock: false,
          stockText: "нет на складе", priceText: perLiter > 0 ? `${formatMoney(perLiter)}/л` : "цена не задана" } });
      }
    }
    return [...drums, ...canisters, ...catalog];
  };
  // Готовые строки списков — между нажатиями клавиш они не меняются. Раньше
  // весь каталог пересобирался и форматировался на каждую букву в любом поле
  // стойки, а список масел не мог закэшировать поиск: массив был всегда новый.
  // Зависимости — всё, от чего строка зависит: ранжирование, тара, цена
  // клиента СТО и подтверждённые сверкой допуски.
  const engineConfirmedKey = confirmedProductIdsFor("engine").join(",");
  const transmissionConfirmedKey = confirmedProductIdsFor("transmission").join(",");
  const engineOilItems = useMemo(() => oilListItems("engine"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engineOilChoices, engineContainerKind, workshopPricing, workshopMarkupPercent, markups, engineConfirmedKey]);
  const transmissionOilItems = useMemo(() => oilListItems("transmission"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [transmissionOilChoices, transmissionContainerKind, workshopPricing, workshopMarkupPercent, markups, transmissionConfirmedKey]);
  /**
   * Картотека по производителям показывает ту же цену литра, что список:
   * розничную по выбранной таре. Раньше там стояла цена каталога поставщика,
   * и одно масло было «6 500 ₸/л» в списке и «5 200 ₸/л» в картотеке.
   */
  const oilPickerChoices = useMemo(() => oilCatalogOpen === null ? [] : oilChoicesFor(oilCatalogOpen).map(({ product, comparison }) => ({
    product: { ...product, pricePerLiterTiyn: retailOilPricePerLiterTiyn(product, oilCatalogOpen === "engine" ? engineContainerKind : transmissionContainerKind) },
    comparison,
  })),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [oilCatalogOpen, engineOilChoices, transmissionOilChoices, engineContainerKind, transmissionContainerKind, workshopPricing, workshopMarkupPercent, markups]);
  /**
   * Подпись под маслом — одной строкой: вязкость и два-три допуска, остальное
   * числом. Полная подпись перечисляет десяток допусков, строка вырастала в
   * абзац, и сорок масел было не пролистать. Весь разбор — в картотеке.
   */
  function compactMatchLabel(comparison: OilComparison): string {
    if (!comparison.label.startsWith("совпало:")) return comparison.label.split(" · нет:")[0];
    const more = comparison.matched.length > 3 ? ` +${comparison.matched.length - 3}` : "";
    const lacking = comparison.viscosityMatch && comparison.missing.length ? ` · нет ${comparison.missing.length} ${countLabel(comparison.missing.length, "допуска", "допусков", "допусков")}` : "";
    return `совпало: ${comparison.matched.slice(0, 3).join(" · ")}${more}${lacking}`;
  }
  /**
   * Требование производителя одной строкой над списком масел — единственное
   * место на главном пути, где оно написано (плюс карточка RAVENOL). Раньше его
   * повторяли сводка подбора, плашка источника и строка масла, одно — красным.
   */
  function oilHintText(system: IntakeOilSystem): string | undefined {
    const specification = system === "engine" ? engineSpecification : selectedTransmissionSpec;
    const unit = ravenolUnitFor(system);
    const note = oilRequirementNote(system);
    if (!note) {
      if (system === "engine" && engineManualHint) return engineManualHint;
      return lookup || ravenolCard ? "Требование производителя не найдено — масло и литраж на ваш выбор." : undefined;
    }
    const approvals = note.approvals.length > 4 ? [...note.approvals.slice(0, 4), `ещё ${note.approvals.length - 4}`] : note.approvals;
    const head = note.origin === "specification" ? `${shortCatalogName(note.source) || "Производитель"}: ${note.label}` : `NNN Service${unit?.code ? ` для ${unit.code}` : ""}: ${note.label}`;
    const fillMl = cardServiceFillMl(unit) || serviceVolumeMl(specification);
    const interval = unit?.intervals[0]?.text || specification?.serviceInterval?.replace("Change", "Замена") || "";
    return [
      `${head}${approvals.length ? ` · ${approvals.join(" / ")}` : ""}`,
      fillMl > 0 ? `сервисная заправка ${formatVolumeInput(fillMl)} л` : specification?.capacity ? `заправка ${specification.capacity}` : "",
      interval,
      system === "engine" && engineAdvisedViscosities.length ? `по пробегу лучше ${engineAdvisedViscosities.join(" / ")}` : "",
    ].filter(Boolean).join(" · ");
  }
  const catalogEmptyText = "Каталог масел ещё не загрузился — подождите пару секунд или нажмите «Загрузить каталог заново».";
  /**
   * Литраж в поле: пока менеджер печатает («4,») — его текст; поменяли не с
   * клавиатуры (быстрая кнопка, RAVENOL, подбор) — литраж из состояния.
   */
  const litresText = (system: IntakeOilSystem, volumeMl: number) => {
    const draft = litresDraft[system];
    return draft !== null && volumeInputToMl(draft) === volumeMl ? draft : formatVolumeInput(volumeMl);
  };
  function typeLitres(system: IntakeOilSystem, text: string) {
    setLitresDraft((current) => ({ ...current, [system]: text }));
    const volumeMl = volumeInputToMl(text);
    if (volumeMl !== null) setVolumeByHand(system, volumeMl);
  }
  /** Ушли из поля — «4400» (миллилитры по-старому) и «4,40» показываются как «4,4». */
  const settleLitres = (system: IntakeOilSystem) => setLitresDraft((current) => current[system] === null ? current : { ...current, [system]: null });
  const litresPresets = (system: IntakeOilSystem): LitresPreset[] => volumePresetsFor(system).map((preset) => ({ label: preset.label, litres: preset.ml / 1000 }));
  /** Бочка или канистра: у канистры своя цена; канистр нет — вариант выключен. */
  const containerOptions = (product: Product): SegmentedOption[] => [
    { key: "drum", label: `Бочка · ${formatMoney(oilPricePerLiterTiyn(product, "drum"))}/л` },
    { key: "canister", label: product.canisterPricePerLiterTiyn ? `Канистра · ${formatMoney(oilPricePerLiterTiyn(product, "canister"))}/л` : "Канистр нет", disabled: !product.canisterPricePerLiterTiyn },
  ];
  /**
   * Счётчики канистр под маслом (11.10.2026): «4 л — 28 000 ₸ [− 1 +]». Набор
   * подобран под литраж сам; менеджер добавляет и убирает канистры, итог —
   * литры и сумма, остаток из открытой канистры уходит клиенту.
   */
  function canisterPicker(system: IntakeOilSystem, plan: typeof engineCanisters) {
    if (!plan) return null;
    const leftMl = plan.volumeMl - plan.needMl;
    return <div className="ik-canisters" role="group" aria-label={`Канистры: ${system === "engine" ? "двигатель" : "коробка"}`}>
      <p className="ik-canisters-title">Канистры — клиент покупает целиком{plan.byHand ? "" : " · подобрано под литраж"}</p>
      {plan.packs.map((pack) => {
        const count = plan.set[pack.nominalMl] ?? 0;
        const size = formatLiters(pack.nominalMl);
        return <div key={pack.nominalMl} className="ik-canister-row">
          <span className="ik-canister-name ik-num">{size} — {formatMoney(pack.priceTiyn)}</span>
          <span className="ik-canister-stock">на полке {pack.count}</span>
          <span className="ik-canister-stepper">
            <button type="button" aria-label={`Убрать канистру ${size}`} disabled={count <= 0} onClick={() => stepCanister(system, pack.nominalMl, -1)}>−</button>
            <strong className="ik-num" aria-live="polite">{count}</strong>
            <button type="button" aria-label={`Добавить канистру ${size}`} disabled={count >= pack.count} onClick={() => stepCanister(system, pack.nominalMl, 1)}>+</button>
          </span>
        </div>;
      })}
      <p className={`ik-canisters-total ik-num${leftMl < 0 ? " is-short" : ""}`}>
        {plan.canisters ? `Итого ${formatLiters(plan.volumeMl)} · ${formatMoney(plan.priceTiyn)}` : "Канистры не выбраны"}
        {leftMl < 0 ? ` — не хватает ${formatLiters(-leftMl)}, добавьте канистру` : leftMl > 0 ? ` · лить ${formatLiters(plan.needMl)}, остаток ${formatLiters(leftMl)} — клиенту` : ""}
      </p>
    </div>;
  }
  /** Откуда механик будет лить и что сказала сверка с техлистом — под выбранным маслом. */
  function oilStockNote(product: Product | undefined) {
    if (!product) return null;
    const stock = product.containerId
      ? `${product.containerStatus === "sealed" ? "Открытой бочки нет — механик откроет запечатанную" : "Открытая бочка"} ${product.containerCode ?? ""} · доступно ${formatLiters(product.remainingMl ?? 0)}${describeStockRest(product)}`
      : (product.canisters ?? 0) > 0
        ? `Бочек нет, на складе ${product.canisters} ${pluralCanisters(product.canisters ?? 0)} — выберите «Канистра»`
        : "На складе нет ни бочки, ни канистр — примите приход, иначе списать будет не из чего";
    // Чужие допуски в прайсе, переименованный продукт — механик читает это до заливки, а не после.
    const checked = oilApprovalWarning(product.name);
    return <p className="ik-note ik-num">
      <Info size={14} aria-hidden="true" />
      <span>{stock}{checked ? <><br />{checked.status === "unconfirmed" ? "Сверка с техлистом" : "Сверено с техлистом производителя"}: {checked.warning}</> : null}</span>
    </p>;
  }
  /** Объёмы из карточки RAVENOL подставляются только в заказанные узлы. */
  const ravenolLitresKinds: RavenolUnitKind[] = [...(engineOn ? ["engine" as const] : []), ...(transmissionOn ? ["transmission" as const] : [])];
  function applyRavenolLitres(kind: RavenolUnitKind, litres: number) {
    if (kind !== "engine" && kind !== "transmission") return;
    setLitresDraft((current) => ({ ...current, [kind]: null }));
    setVolumeByHand(kind, Math.round(litres * 1000));
  }
  /** RAVENOL уже искал эту машину: без карточки — «не выбрал модификацию», а не «появится после подбора». */
  const ravenolKnown = ravenolBusy || Boolean(ravenolCard || ravenolTypeId || ravenolNotice) || ravenolCandidates.length > 0;
  /** К списку модификаций RAVENOL — он под «Ещё» у машины. */
  function openRavenolModification() {
    setCarMoreOpen(true);
    setManualModificationOpen(true);
    window.requestAnimationFrame(() => window.document.getElementById("intake-ravenol-mod")?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center",
    }));
  }
  /** Подбор по VIN, а без него — по марке, модели и году. */
  const vinReady = form.vin.replace(/[^A-Z0-9]/gi, "").length >= 6;
  const launchLookup = () => void (vinReady ? lookupVin() : searchWithoutVin());
  const lastVisit = selectedVehicleRecord?.lastVisit ?? null;
  /**
   * Заголовок тёмной карточки — «марка модель» крупно, а полное название
   * модификации RAVENOL («Camry 2.5 16V 2WD (2AR-FE/5AR-FE) (ASV50/…)») —
   * отдельной строкой мелко. Крупным шрифтом с переносом где угодно коды
   * рвались посреди токена, и заголовок занимал 4–7 строк, выталкивая
   * пробег и кнопки за первый экран телефона.
   */
  const carName = [form.make, form.model].map((value) => value.trim()).filter(Boolean).join(" ");
  const carTitle = carName || ravenolCard?.title || (form.customerId && vehicles.length && !form.vehicleId ? (addingCar ? "Новая машина клиента" : "Выберите машину клиента") : "Новая машина");
  const carType = carName && ravenolCard?.title ? ravenolCard.title : "";
  const carEyebrow = ravenolCard ? ravenolModelLine(ravenolCard) || [form.year, form.plate].filter(Boolean).join(" · ")
    : [form.year, form.plate].filter(Boolean).join(" · ") || (form.vehicleId ? "Машина клиента" : "Госномер, VIN или техпаспорт");
  /** Карточка справа — та, что выбрана в подборщике (а не автоподбор Oil Finder). */
  const podborActive = Boolean(podborPick && ravenolCard && ravenolCard.typeId === podborPick.typeId);
  /** Годы выпуска выбранной модификации — подсказкой в пустом поле «Год», сам год не подставляется. */
  const podborYearsHint = podborActive && !form.vehicleId && !form.year.trim() ? podborPick?.years ?? "" : "";
  /**
   * Вписанный год вне выпуска выбранной модификации (Camry XV50 2011–2018, а
   * год 2020) — скорее всего, в подборщике выбрано другое поколение. Не
   * запрет: только предупреждение рядом с названием машины.
   */
  const podborYearOff = podborActive && yearFitsPodborYears(form.year, podborPick?.years) === false;
  /**
   * Картинка машины: из карточки RAVENOL, без неё — фоновый поиск подборщика
   * по «марка модель». Пауза 900 мс — пока марку и модель печатают руками,
   * «C», «Ca», «Cam» не уходят в RAVENOL отдельными запросами. Это картинка
   * главного экрана — её поиск идёт вперёд миниатюр в чипах.
   */
  const carImage = useVehicleImage(form.make, form.model, form.year, ravenolCard?.imageDataUrl, 900, true);
  const displacementCc = Number(displacementForServer(form.engineDisplacementCc));
  // Мотор по кузову — только пока его не назвали карточка каталога или выбор
  // в подборщике: они знают модификацию, таблица кузовов — лишь код.
  const frameEngine = (lookup as LookupWithFrame | null)?.frameEngine ?? null;
  const engineCode = engineCardUnit?.code || catalogEngineCode || frameEngine?.engineCode || "";
  const engineTag = isElectric ? "Электромобиль" : [
    engineCode ? `Мотор ${engineCode}` : displacementCc > 0 ? "Мотор" : "",
    displacementCc > 0 ? `${(displacementCc / 1000).toLocaleString("ru-KZ", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} л` : "",
    engineAspiration && engineAspiration.aspiration !== "unknown" ? `${aspirationText[engineAspiration.aspiration].toLowerCase()}${engineAspiration.confidence !== "high" ? " (предположительно)" : ""}` : "",
  ].filter(Boolean).join(" · ");
  const gearboxTag = selectedTransmissionSpec
    ? `${selectedTransmissionSpec.transmissionType === "manual" ? "МКПП" : /\bCVT\b/i.test(selectedTransmissionSpec.component) ? "CVT" : "АКПП"} ${selectedTransmissionSpec.variantCode ?? ""}`.trim()
    : transmissionCardUnit ? `${transmissionCardUnit.title} ${transmissionCardUnit.code}`.trim() : "";
  const vinTag = form.vin.trim().length > 12 ? `${form.vin.trim().slice(0, 8)}…${form.vin.trim().slice(-4)}` : form.vin.trim();
  /** Строки полосы итога: масло по узлам, фильтры, работы — те же цены, что в сумме к оплате. */
  const oilTotalLine = (label: string, product: Product | undefined, volumeMl: number, kind: "drum" | "canister") => {
    if (!product) return `${label}: масло не выбрано`;
    const perLiter = oilPricePerLiterTiyn(product, kind);
    const litres = volumeMl > 0 ? formatLiters(volumeMl) : "литраж не указан";
    if (stoNoCharge) return `${label}: ${product.name} · ${litres} — СТО «${stoNoChargeName}», без цены`;
    if (oilPaidByWorkshop) return `${label}: ${product.name} · ${litres} — в долг СТО`;
    const sum = formatMoney(Math.round((volumeMl / 1000) * perLiter));
    // Клиенту от СТО литр идёт по опту — цену литра на экране не пишем: его
    // видит клиент, а опт — закупка. Только итог по маслу.
    if (workshopPricing) return `${label}: ${product.name} · ${litres} · цена для СТО = ${sum}`;
    return `${label}: ${product.name} · ${litres} × ${formatMoney(perLiter)} = ${sum}`;
  };
  const extrasTotalLine = (group: "filter" | "service", label: string) => {
    const chosen = selectedServices.filter((service) => service.group === group);
    if (!chosen.length) return "";
    const sum = chosen.reduce((total, service) => total + (partById(extraParts[service.id])?.salePriceTiyn ?? 0) + fluidCostTiyn(extraFluids[service.id]) + servicePriceTiyn(service.id), 0);
    const names = chosen.map((service) => (SERVICE_CHIP_LABEL[service.id] ?? service.label).toLowerCase()).join(", ");
    // Заказ СТО «без цены» — в итог не входит ничего, иначе строка с суммой спорила бы с «0 ₸».
    return stoNoCharge ? `${label}: ${names} — СТО «${stoNoChargeName}», без оплаты` : `${label}: ${names} = ${formatMoney(sum)}`;
  };
  const totalLines = [
    engineOn ? oilTotalLine("Двигатель", engineProduct, engineVolumeMl, engineContainerKind) : "",
    transmissionOn ? oilTotalLine("Коробка", transmissionProduct, transmissionVolumeMl, transmissionContainerKind) : "",
    extrasTotalLine("filter", "Фильтры"),
    extrasTotalLine("service", "Работы"),
    effectiveAmountKzt !== suggestedAmountKzt ? `Сумма исправлена вручную — по расчёту ${formatMoney(suggestedAmountKzt * 100)}` : "",
  ];
  /** «Не хватает: …» над кнопкой. Техпаспорт читается — тоже причина: он перепишет поля машины. */
  const submitMissing = submitting ? []
    : passportBusy ? [...intakeBlockers, "техпаспорт ещё читается"]
      : !canSubmitOrder && !intakeBlockers.length ? ["выберите машину клиента или введите новую"]
        : intakeBlockers;

  if (result) return <main className="app-shell manager-theme"><section className="manager-success panel">
    <span className="success-seal"><Check size={30} /></span><span className="eyebrow">Оплата принята · задание создано</span><h1>{result.jobCode}</h1>
    {/* QR механику больше не показываем (08.10.2026): задание сразу у
        выбранного механика, «Готово» менеджер жмёт в очереди. */}
    <p>{result.mechanicName
      ? <>Задание у механика <strong>{result.mechanicName}</strong>. Когда закончит — нажмите «Готово» в очереди.</>
      : <>Механик не назначен — выберите его в очереди. Когда работа сделана, нажмите там «Готово».</>}</p>
    <div className="qr-token-box permanent-token-box"><span>Персональная ссылка клиента</span><code>{result.clientAccessUrl}</code><button type="button" onClick={async () => {
      await navigator.clipboard.writeText(result.clientAccessUrl);
      setClientLinkCopied(true);
      window.setTimeout(() => setClientLinkCopied(false), 1800);
    }}><Copy size={16} /> {clientLinkCopied ? "Скопировано" : "Копировать ссылку"}</button></div>
    {result.customerPhone && <div className={`whatsapp-box${result.whatsapp?.sent ? " sent" : ""}`}>
      <div>
        <strong>{result.whatsapp?.queued ? "Сообщение уходит клиенту через Wappi — если не дойдёт, появится в «Не доставлено»" : result.whatsapp?.sent ? "Клиенту отправлено в WhatsApp через Wappi" : result.whatsapp?.channel === "wappi" ? `Wappi не смог отправить: ${result.whatsapp.error ?? "ошибка"}` : "WhatsApp-канал не подключён — отправьте клиенту вручную"}</strong>
        <small>{result.customerPhone} · подтверждение приёма, механик, масло и личная ссылка</small>
      </div>
      <a className="wa-button" href={whatsappDeepLink(result.customerPhone, result.clientMessage ?? result.clientAccessUrl)} target="_blank" rel="noreferrer"><Phone size={15} /> {result.whatsapp?.sent ? "Открыть чат" : "Отправить в WhatsApp"}</a>
    </div>}
    {result.verificationWarnings.length > 0 && <div className="warning-box" role="alert"><AlertTriangle size={18} /><div><strong>Нужна ручная сверка перед заливкой</strong>{result.verificationWarnings.map((warning) => <small key={warning}>{warning}</small>)}</div></div>}
    <div className="manager-assigned-items">{result.assignedItems.map((item) => <div key={item.containerCode}><strong>{item.productName}</strong><span>{item.containerCode} · {(item.expectedVolumeMl / 1000).toLocaleString("ru-KZ")} л</span><small>{item.selectionConfidence === "confirmed" ? "Масло подобрано по допускам производителя" : "Масло подобрано менеджером по допускам"} · {item.volumeVerified && !item.manualVolumeOverride ? "объём по руководству" : "объём по нормативу сервиса"}</small></div>)}</div>
    <button className="primary-button" onClick={resetIntakeCompletely}>Принять следующего клиента</button>
  </section></main>;

  // Поля клиента и машины — одни и те же элементы в двух местах: у нового
  // клиента и новой машины они на виду, у найденных в базе — под «Ещё».
  // Одновременно на экране каждое поле бывает только в одном месте.
  const phoneField = <label className="ik-client-field"><span>Телефон</span><input type="tel" inputMode="tel" autoComplete="off" aria-label="Телефон клиента" value={form.phone} onChange={(event) => update("phone", event.target.value)} placeholder="+7 777 000 00 00" required /></label>;
  const nameField = <label className="ik-client-field"><span>ФИО</span><input autoComplete="off" value={form.name} style={passportFieldStyle("ownerName")} onChange={(event) => update("name", event.target.value)} required /></label>;
  const vinField = <label className="wide"><span>VIN / FRAME / номер кузова</span><input autoComplete="off" value={form.vin} style={passportFieldStyle("vin")} maxLength={24} onChange={(event) => update("vin", event.target.value.toUpperCase())} onBlur={() => {
    // Щёлкнуть в поле VIN, чтобы сверить букву, и уйти — обычное дело
    // за стойкой, и каждый такой уход запускал полный подбор заново:
    // десяток внешних каталогов и платный ИИ ради результата, который
    // уже на экране. Повторяем только когда VIN действительно другой.
    const vin = normalizedVin(form.vin);
    // RAVENOL не ждём: он справка и сам не повторит поиск по тем же данным.
    if (busy || vin.length < 6 || vin === resolvedVin.current) return;
    void lookupVin();
  }} /></label>;
  const plateField = <label><span>Госномер</span><input autoComplete="off" value={form.plate} style={passportFieldStyle("plate")} onChange={(event) => update("plate", event.target.value.toUpperCase())} placeholder="Пусто — без номера (транзит, из салона)" /></label>;
  // Годы выпуска модификации из подборщика — только серой подсказкой в пустом поле: год машины не выдумываем.
  const yearField = <label><span>Год</span><input type="number" inputMode="numeric" value={form.year} style={passportFieldStyle("year")} placeholder={podborYearsHint ? podborYearsPlaceholder(podborYearsHint) : undefined} onChange={(event) => update("year", event.target.value)} /></label>;
  const makeField = <label><span>Марка</span><input autoComplete="off" value={form.make} style={passportFieldStyle("make")} list="manager-brand-options" onChange={(event) => update("make", event.target.value)} onBlur={() => {
    const makeValue = form.make.trim();
    if (makeValue.length < 2) { setCatalogModels([]); return; }
    void fetchWithTimeout(`/api/vehicles/options?make=${encodeURIComponent(makeValue)}`)
      .then((response) => response.json())
      .then((payload: { models?: Array<{ base: string; label: string }> }) => setCatalogModels(payload.models ?? []))
      .catch(() => setCatalogModels([]));
  }} required /></label>;
  const modelField = <label><span>Модель</span><input autoComplete="off" value={form.model} style={passportFieldStyle("model")} list="manager-model-options" onChange={(event) => update("model", event.target.value)} required /></label>;
  const displacementField = <label><span>Объём двигателя, см³</span><input inputMode="decimal" value={form.engineDisplacementCc} style={passportFieldStyle("engineDisplacementCc")} onChange={(event) => update("engineDisplacementCc", event.target.value)} onBlur={normalizeDisplacementField} /><small>Как в документе: 1499 — это 1499. Можно литрами: «1.6» станет 1600 см³.</small></label>;
  const powerField = <label><span>Мощность, кВт</span><input type="number" step="any" inputMode="decimal" value={form.enginePowerKw} style={passportFieldStyle("enginePowerKw")} onChange={(event) => update("enginePowerKw", event.target.value)} /></label>;
  const colorField = <label><span>Цвет</span><input value={form.color} style={passportFieldStyle("color")} onChange={(event) => update("color", event.target.value)} placeholder="Необязательно" /></label>;
  /*
    Разбор документа глазами менеджера. Прежде сомнительные поля молча
    уезжали в форму — менеджер видел «99 %» и шёл дальше, а механик получал
    подбор по чужому объёму. Теперь сомнительное поле названо своим именем,
    сказано, что не сошлось, и видно, где ответил не документ, а ИИ.
  */
  const passportBlock = <>
    <label className={`manager-passport-upload ${passportBusy ? "is-busy" : ""}`}>
      {passportBusy ? <LoaderCircle className="spin" /> : document ? <Check /> : <FileScan />}
      <span>
        <strong>{passportBusy
          ? `Распознаём техпаспорт · ${passportProgress}%`
          : document
            ? passportHeadline(document, passportReview)
            : form.vehicleId ? "Загрузить техпаспорт этой машины" : "Скан техпаспорта — поля заполнятся сами"}</strong>
        <small>{passportStatus || passportFileName || "PDF, JPG, PNG, WEBP или BMP · до 8 МБ"}</small>
      </span>
      <input type="file" accept="image/jpeg,image/png,image/webp,image/bmp,application/pdf,.pdf" disabled={passportBusy} onChange={(event) => {
        const input = event.currentTarget;
        void scanPassport(input.files?.[0] ?? null).finally(() => { input.value = ""; });
      }} />
    </label>
    {passportBusy && <div className="passport-progress" aria-live="polite"><i style={{ width: `${passportProgress}%` }} /></div>}
    {passportError && <div className="error-box passport-error" role="alert"><AlertTriangle size={17} /> {passportError}</div>}
    {!passportBusy && (passportReviewLines.length > 0 || passportCrossWarnings.length > 0 || passportAiOnly.length > 0) && <div className="fluid-caution" role="status">
      <AlertTriangle size={17} />
      <div>
        {passportReviewLines.length > 0 && <><strong>Проверьте эти поля по документу</strong>
          {passportReviewLines.map((line) => <div key={line.name}>{line.text}</div>)}</>}
        {passportCrossWarnings.map((warning) => <div key={warning}>{warning}</div>)}
        {passportAiOnly.length > 0 && <div>Правила этого не дочитали, ответил ИИ: {passportAiOnly.map((name) => PASSPORT_FIELD_LABEL[name]).join(", ")}. Сверьте с техпаспортом.</div>}
      </div>
    </div>}
  </>;
  // Без скана новая машина не примется, пока менеджер не скажет, откуда
  // данные: переписаны с бумажного документа или со слов клиента.
  const documentModeBlock = <div className="manager-document-mode" role="radiogroup" aria-label="Откуда данные машины">
    <label className="manager-without-document">
      <input type="radio" name="document-mode" checked={documentMode === "manual"} onChange={() => { setDocumentMode("manual"); setWithoutDocument(false); }} />
      <span><strong>Техпаспорт на руках — ввожу вручную</strong><small>Скана нет: поля переписаны с бумажного документа и считаются подтверждёнными.</small></span>
    </label>
    <label className="manager-without-document">
      <input type="radio" name="document-mode" checked={documentMode === "none"} onChange={() => { setDocumentMode("none"); setWithoutDocument(true); }} />
      <span><strong>Клиент без техпаспорта — данные со слов</strong><small>Отметка уйдёт в журнал: по ней видно карточки, где данные не подтверждены документом.</small></span>
    </label>
  </div>;
  /* Клиент от СТО-партнёра: отметка только новой карточке, обкаточное масло — первая замена через 1 000 км. */
  const workshopBlock = <div className="manager-workshop-row">
    <label><span>Клиент от СТО</span>
      {workshops.length > 0
        ? <select value={form.customerId ? "" : workshopId} disabled={Boolean(form.customerId)} onChange={(event) => { setWorkshopId(event.target.value); setOilOnWorkshopAccount(Boolean(event.target.value)); setAmountEditedByHand(false); setAmountKzt(0); }} title={form.customerId ? "Отметка «от СТО» ставится только новой карточке клиента" : "Через какое СТО-партнёра пришёл клиент"}>
          <option value="">{form.customerId ? (customerWorkshopName ? `клиент СТО «${customerWorkshopName}»` : "наш клиент") : "— наш клиент —"}</option>
          {workshops.map((buyer) => <option key={buyer.id} value={String(buyer.id)}>{buyer.name}</option>)}
        </select>
        : <small className="field-hint">{customerWorkshopName ? `клиент СТО «${customerWorkshopName}»` : "СТО-партнёры заводятся на складе → «Опт»; список пока пуст или не загрузился"}</small>}</label>
    <label className="manager-without-document" style={{ marginTop: 0 }}>
      <input type="checkbox" checked={breakIn} onChange={(event) => { setBreakIn(event.target.checked); if (event.target.checked && workshopPricing) { setOilOnWorkshopAccount(true); setAmountEditedByHand(false); setAmountKzt(0); } }} />
      <span><strong>Обкаточное масло — мотор после замены</strong><small>Первая замена через 1 000 км или месяц: напоминание клиенту уйдёт по этому сроку, а не по заводскому интервалу.</small></span>
    </label>
    {/* Кто платит за масло. СТО берёт его у нас под запись: долг появится
        во вкладке «Опт» сразу после заливки и гасится кнопкой «Получить». */}
    {workshopPricing && <label className="manager-without-document" style={{ marginTop: 0 }}>
      <input type="checkbox" checked={oilOnWorkshopAccount} onChange={(event) => { setOilOnWorkshopAccount(event.target.checked); setAmountEditedByHand(false); setAmountKzt(0); }} />
      <span><strong>Масло за счёт СТО{workshopName ? ` «${workshopName}»` : ""} — в долг</strong><small>{oilCostTiyn > 0 ? `${Math.round(oilCostTiyn / 100).toLocaleString("ru-KZ")} ₸ по опту запишем на СТО после заливки; с клиента — только работы и детали.` : "Масло запишем на СТО после заливки; с клиента — только работы и детали."}</small></span>
    </label>}
  </div>;
  // Модификация RAVENOL — подсказка, заказ её не ждёт. Здесь её можно
  // перепроверить или выбрать руками, если автоподбор не решился.
  const ravenolPickerBlock = <div className="ravenol-picker">
    <div><span className="source-kicker">Каталог NNN Service</span><strong>Автоподбор модификации</strong><small>CRM сама сопоставляет VIN, платформу, рынок, год, объём и мощность двигателя.</small></div>
    {/* «Перепроверить» — снова автоподбор целиком: карточка, выбранная в подборщике, уступает ему. */}
    <button type="button" onClick={() => { ravenolCardManual.current = false; void searchRavenol(); }} disabled={ravenolBusy || !form.make || !form.model}>{ravenolBusy ? <LoaderCircle className="spin" size={17} /> : <FileScan size={17} />} Перепроверить</button>
    {ravenolTypeId && !manualModificationOpen && <div className="auto-modification"><Check size={18} /><span><small>Определено автоматически · проверено вариантов: {ravenolCandidates.length}</small><strong>{humanModificationLabel(ravenolCandidates.find((candidate) => candidate.id === ravenolTypeId)?.label ?? "")}</strong></span><button type="button" onClick={() => setManualModificationOpen(true)}>Изменить</button></div>}
    {ravenolCandidates.length > 0 && (manualModificationOpen || !ravenolTypeId) && <label><span>{ravenolNarrowing?.narrowed ? `Подходят по году и объёму: ${ravenolCandidates.length} из ${ravenolNarrowing.total}` : `Все модификации каталога (${ravenolCandidates.length}) · подходящие стоят первыми`}</span><select value={ravenolTypeId} onChange={(event) => pickRavenolModification(event.target.value)}><option value="">Выберите двигатель / поколение</option>{ravenolCandidates.map((candidate) => <option key={candidate.id} value={candidate.id}>{humanModificationLabel(candidate.label)}</option>)}</select>{ravenolNarrowing?.narrowed && <button type="button" className="link-reissue" onClick={() => { setRavenolCandidates(ravenolAllCandidates); setRavenolNarrowing(null); }}>показать все {ravenolNarrowing.total} модификаций</button>}</label>}
  </div>;
  // Мотор китайской сборки: выбор влияет на фильтры, поэтому, когда его надо
  // сделать, он стоит в блоке фильтров, а выбранный — в «Подробнее о подборе».
  const chinaEnginePick = lookup?.chinaModel && lookup.chinaModel.options.length > 0 ? (
    <div className={`china-engine-pick${lookup.chinaModel.status === "choose" ? " is-choose" : ""}`} role="group" aria-label="Мотор по справочнику китайских сборок">
      <div className="china-engine-pick-head">
        <strong>{lookup.chinaModel.status === "choose" ? "Выберите мотор" : "Мотор китайской сборки"}</strong>
        <small>{lookup.chinaModel.note}{lookup.chinaModel.status === "selected" && lookup.chinaModel.options.length > 1 ? " Не тот — нажмите нужный." : ""}</small>
      </div>
      <div className="china-engine-options">
        {lookup.chinaModel.options.map((option) => (
          <button type="button" key={option.key} aria-pressed={option.selected} disabled={busy} onClick={() => chooseChinaEngine(option)}>
            <code>{option.code}</code>
            <span>{option.cc.toLocaleString("ru-KZ")} см³ · {option.kw ? `${option.kw} кВт` : "—"} · {option.fuelLabel}{option.family ? ` · ${option.family}` : ""}</span>
            <small>{option.model}{option.modelCn ? ` ${option.modelCn}` : ""} · {option.years}{option.chinaOnly ? " · только КНР" : option.globalSibling ? ` · в TecDoc: ${option.globalSibling}` : ""}</small>
          </button>
        ))}
      </div>
    </div>
  ) : null;

  return <main className="app-shell manager-theme">
    {/* На вкладке приёмки шапка и плитки загрузки — в одну тонкую строку:
        поиск, машина и масло должны помещаться на первый экран. */}
    <section className={`page-intro compact manager-intro${workspaceView === "intake" ? " is-intake" : ""}`}><div><span className="eyebrow">Рабочее пространство · менеджер</span><h1>Приёмка автомобилей</h1><p>Клиенты, заказы и команда — в одном рабочем пространстве.</p></div><div className="manager-intro-actions">
      <button type="button" className="sound-toggle" aria-pressed={sound} title={sound ? "Звук уведомлений включён" : "Звук уведомлений выключен"}
        onClick={() => { const next = !sound; setSound(next); setSoundEnabled(next); if (next) playOrderCreated(); }}>
        {sound ? <Volume2 size={15} /> : <VolumeX size={15} />} {sound ? "Звук вкл" : "Звук выкл"}
      </button>
      <button type="button" className="status-dot as-button" onClick={() => openOperations("manager-shifts")} title="Открыть или закрыть смену механику">
        <i /> {mechanics.filter((mechanic) => mechanic.onShift).length} на смене · смены
      </button>
    </div></section>
    <section className={`workflow-metrics workflow-metrics-v2${workspaceView === "intake" ? " is-compact" : ""}`} aria-label="Текущая загрузка сервиса">
      <button type="button" onClick={() => openOperations("manager-active-queue", "in_progress")} className="workflow-metric"><span className="workflow-metric-icon"><Wrench size={20} /></span><span><small>Сейчас в работе</small><strong>{queueCounts.in_progress}<em>{countLabel(queueCounts.in_progress, "автомобиль", "автомобиля", "автомобилей")}</em></strong></span><ArrowRight size={16} /></button>
      <button type="button" onClick={() => openOperations("manager-active-queue", "ready")} className="workflow-metric"><span className="workflow-metric-icon amber"><TimerReset size={20} /></span><span><small>Ждут механика</small><strong>{queueCounts.ready}<em>{countLabel(queueCounts.ready, "задание", "задания", "заданий")}</em></strong></span><ArrowRight size={16} /></button>
      <button type="button" onClick={() => openOperations("manager-bookings")} className="workflow-metric"><span className="workflow-metric-icon green"><CalendarClock size={20} /></span><span><small>По записи</small><strong>{bookings.length}<em>{countLabel(bookings.length, "визит", "визита", "визитов")}</em></strong></span><ArrowRight size={16} /></button>
      <button type="button" onClick={() => openOperations("manager-shifts")} className="workflow-metric"><span className="workflow-metric-icon slate"><UserRound size={20} /></span><span><small>На смене</small><strong>{mechanics.filter((mechanic) => mechanic.onShift).length}<em>{countLabel(mechanics.filter((mechanic) => mechanic.onShift).length, "механик", "механика", "механиков")}</em></strong></span><ArrowRight size={16} /></button>
    </section>
    <div className="workflow-view-switch" role="group" aria-label="Режим работы менеджера">
      <button type="button" aria-pressed={workspaceView === "intake"} onClick={() => setWorkspaceView("intake")}><ClipboardCheck size={17} /> Новый заказ</button>
      <button type="button" aria-pressed={workspaceView === "operations"} onClick={() => setWorkspaceView("operations")}><Wrench size={17} /> Очередь и смены <span>{queue.length}</span></button>
      <button type="button" aria-pressed={workspaceView === "clients"} onClick={() => setWorkspaceView("clients")}><Users size={17} /> Клиенты</button>
      <small>Приёмка → оплата → передача механику</small>
    </div>
    <WhatsappStatusBanner />
    {bootstrapWarnings.length > 0 && <div className="warning-box" role="alert"><AlertTriangle size={18} /><div><strong>Сервис требует внимания</strong>{bootstrapWarnings.map((warning) => <small key={warning}>{warning}</small>)}</div></div>}
    <div className="workflow-operations" hidden={workspaceView !== "operations"}>
    {error && <div className="error-box" role="alert"><AlertTriangle size={18} /> {scrubBrand(error)}</div>}
    {queueNotice && <div className="queue-feedback" role="status"><CircleCheck size={18} /><span>{queueNotice}</span><button type="button" aria-label="Закрыть сообщение" onClick={() => setQueueNotice("")}><X size={16} /></button></div>}
    {addingTo && <section className="panel" style={{ marginBottom: 14 }}>
      <div className="manager-step-title"><span><ListPlus size={16} /></span><div><h2>Добавить к заказу {addingTo.job.code}</h2><p>{addingTo.job.make} {addingTo.job.model} · {addingTo.job.plate}. Отметьте, что клиент попросил ещё, и примите доплату — если она есть.</p></div></div>
      <div className="extra-services">
        {EXTRA_SERVICES.map((service) => {
          const already = addingTo.job.extraServices?.some((item) => item.id === service.id) ?? false;
          const checked = already || addingTo.serviceIds.includes(service.id);
          const selected = partById(addingTo.parts[service.id]);
          return <div className={`extra-service-row${checked && !already ? " is-on" : ""}`} key={service.id} style={already ? { opacity: 0.55 } : undefined}>
            <label className="extra-service">
              <input type="checkbox" disabled={already} checked={checked}
                onChange={(event) => setAddingTo((current) => {
                  if (!current) return current;
                  const parts = { ...current.parts };
                  if (!event.target.checked) delete parts[service.id];
                  return {
                    ...current, parts,
                    serviceIds: event.target.checked ? [...current.serviceIds, service.id] : current.serviceIds.filter((id) => id !== service.id),
                  };
                })} />
              <span>{service.label}{already ? " — уже в заказе" : ""}{!already && checked && selected ? <small> · {selected.sku} · {formatMoney(selected.salePriceTiyn)}</small> : null}</span>
            </label>
            {service.fluidCategory && checked && !already && <FluidServicePick service={service} fluids={fluids} pick={addingTo.fluids[service.id]}
              onChange={(pick) => setAddingTo((current) => {
                if (!current) return current;
                const next = { ...current.fluids };
                if (pick) next[service.id] = pick; else delete next[service.id];
                return { ...current, fluids: next };
              })} />}
            {/* В очереди артикулов подбора под рукой нет — деталь выбирается из
                склада фильтров целиком. */}
            {service.group === "filter" && checked && !already && <div className="extra-service-part">
              <PartPicker label={`${service.label}: деталь со склада`} value={addingTo.parts[service.id]}
                catalog={partMatches?.catalog ?? []} kind={FILTER_SERVICE_CATEGORY[service.id]}
                onChange={(id) => setAddingTo((current) => {
                  if (!current) return current;
                  const parts = { ...current.parts };
                  if (id) parts[service.id] = id; else delete parts[service.id];
                  return { ...current, parts };
                })} />
            </div>}
          </div>;
        })}
      </div>
      {(() => {
        const partsKzt = Math.round(addingTo.serviceIds.reduce((total, id) => total + (partById(addingTo.parts[id])?.salePriceTiyn ?? 0), 0) / 100);
        const fluidsKzt = Math.round(addingTo.serviceIds.reduce((total, id) => total + fluidCostTiyn(addingTo.fluids[id]), 0) / 100);
        const laborKzt = Math.round(addingTo.serviceIds.reduce((total, id) => total + (extraServicePrices[id] ?? 0), 0) / 100);
        const totalKzt = partsKzt + fluidsKzt + laborKzt;
        return totalKzt > 0 && Number(addingTo.amountKzt || 0) !== totalKzt
          ? <small className="field-hint">{[partsKzt > 0 ? `фильтры со склада ${partsKzt.toLocaleString("ru-KZ")} ₸` : "", fluidsKzt > 0 ? `жидкости со склада ${fluidsKzt.toLocaleString("ru-KZ")} ₸` : "", laborKzt > 0 ? `работы по прайсу ${laborKzt.toLocaleString("ru-KZ")} ₸` : ""].filter(Boolean).join(" + ")} — <button type="button" className="link-reissue" onClick={() => setAddingTo((current) => current ? { ...current, amountKzt: String(totalKzt) } : current)}>подставить {totalKzt.toLocaleString("ru-KZ")} ₸ в доплату</button></small>
          : null;
      })()}
      <div className="manager-final-grid" style={{ marginTop: 12 }}>
        <label><span>Доплата, ₸</span><input type="number" min="0" value={addingTo.amountKzt} placeholder="0 — если уже в сумме"
          onChange={(event) => setAddingTo((current) => current ? { ...current, amountKzt: event.target.value } : current)} /></label>
        <label><span>Способ оплаты</span><select value={addingTo.paymentMethod}
          onChange={(event) => setAddingTo((current) => current ? { ...current, paymentMethod: event.target.value as typeof current.paymentMethod } : current)}>
          <option value="cash">Наличные</option><option value="kaspi">Kaspi QR</option><option value="card">POS-терминал</option><option value="transfer">Перевод</option>
        </select></label>
      </div>
      <div className="manager-queue-actions" style={{ marginTop: 12 }}>
        <button type="button" className="queue-primary-action" disabled={addingBusy} onClick={() => void submitAddServices()}>
          {addingBusy ? <LoaderCircle className="spin" size={15} /> : <><Check size={15} /> Добавить и записать</>}
        </button>
        <button type="button" onClick={() => setAddingTo(null)}>Отмена</button>
      </div>
    </section>}
    {/* Новости стойки от пульса — своей строкой: подтверждение действия они больше не затирают. */}
    {pulseNotice && <div className="queue-feedback" role="status"><Info size={18} /><span>{pulseNotice}</span><button type="button" aria-label="Закрыть сообщение" onClick={() => setPulseNotice("")}><X size={16} /></button></div>}
    {queue.length > 0 && <section className="panel manager-queue manager-active-panel" id="manager-active-queue">
      <div className="manager-step-title"><span><Wrench size={18} /></span><div><h2>Работы в сервисе <span className="queue-total-count">{queue.length}</span></h2><p>Контроль автомобиля от приёмки до выдачи.</p></div><button type="button" className="ghost-button" onClick={() => void reloadQueue()} title={queueUpdatedAt ? `Список получен в ${new Date(queueUpdatedAt).toLocaleTimeString("ru-KZ", { hour: "2-digit", minute: "2-digit" })}` : "Список ещё не загружался"}><RefreshCw size={14} /> Обновить{queueUpdatedAt ? ` · ${new Date(queueUpdatedAt).toLocaleTimeString("ru-KZ", { hour: "2-digit", minute: "2-digit" })}` : ""}</button></div>
      <div className="queue-toolbar"><div className="queue-status-filters" role="group" aria-label="Фильтр статуса заданий">{([['all', 'Все'], ['in_progress', 'В работе'], ['ready', 'Без механика']] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={queueFilter === value} onClick={() => setQueueFilter(value)}>{label}<span>{queueCounts[value]}</span></button>)}</div><label className="queue-search"><Search size={17} /><input aria-label="Поиск по очереди" value={queueSearch} onChange={(event) => setQueueSearch(event.target.value)} placeholder="Авто, номер, клиент или механик" />{queueSearch && <button type="button" aria-label="Очистить поиск по очереди" onClick={() => setQueueSearch("")}><X size={15} /></button>}</label></div>
      <div className="queue-result-count" role="status"><ListFilter size={13} /> Показано {visibleQueue.length} из {queue.length} заданий</div>
      {visibleQueue.length === 0 && <div className="queue-no-results"><Search size={26} /><strong>Таких заданий не найдено</strong><p>Попробуйте другой номер, имя или статус.</p><button type="button" className="ghost-button" onClick={() => { setQueueSearch(""); setQueueFilter("all"); }}>Сбросить фильтры</button></div>}
      <div className="manager-queue-list queue-job-grid">{visibleQueue.map((job) => <div key={job.id} className={`manager-queue-row queue-job-card ${queueStage(job) === "in_progress" ? "is-working" : "is-waiting"}`}>
        <div className="queue-job-header"><span className="queue-job-code">{job.code}</span><span className={`queue-job-status ${queueStage(job)}`}><i />{queueStage(job) === "ready" ? "Нужен механик" : "В работе"}</span><span className="queue-job-time"><Clock3 size={13} />{new Date(job.createdAt).toLocaleTimeString("ru-KZ", { hour: "2-digit", minute: "2-digit" })}</span></div>
        <div className="queue-job-car"><span className="queue-car-icon"><CarFront size={25} /></span><div><h3>{job.make} {job.model}</h3><span className="queue-plate">{job.plate}</span></div></div>
        <div className="queue-job-people"><span><UserRound size={14} /><span><small>Клиент</small><strong>{job.customerName}</strong></span></span><span><Wrench size={14} /><span><small>Механик</small>
          {/* Назначить или передать другому — прямо в карточке, без QR. */}
          <select className="queue-mechanic-select" aria-label={`Механик заказа ${job.code}`} value={Number(job.mechanicId) || 0} disabled={assignBusyId === job.id || mechanics.length === 0}
            onChange={(event) => void assignMechanic(job, Number(event.target.value))}>
            {!(Number(job.mechanicId) > 0) && <option value={0}>{mechanics.length ? "Выберите механика" : "Механиков нет"}</option>}
            {Number(job.mechanicId) > 0 && !mechanics.some((mechanic) => mechanic.id === Number(job.mechanicId)) && <option value={Number(job.mechanicId)}>{job.mechanicName || "механик отключён"}</option>}
            {mechanics.map((mechanic) => <option value={mechanic.id} key={mechanic.id}>{mechanic.name}{mechanic.onShift ? "" : " (не на смене)"}</option>)}
          </select></span></span></div>
        {(job.extraServices?.length ?? 0) > 0 && <div className="queue-job-service" style={{ marginTop: 4 }}><span>Сверх масла</span><ul>{job.extraServices!.map((service) => <li key={service.id}><Check size={13} /> <span>{service.label}{service.partSku ? <small> · {service.partSku}</small> : null}{service.fluidName && (service.fluidVolumeMl ?? 0) > 0 ? <small> · {service.fluidName} {((service.fluidVolumeMl ?? 0) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л</small> : null}</span>
          <button type="button" className="queue-service-remove" title="Снять услугу с работы" disabled={removingService === `${job.id}:${service.id}`} onClick={() => void removeJobService(job, service)}>{removingService === `${job.id}:${service.id}` ? <LoaderCircle className="spin" size={12} /> : <X size={12} />}</button></li>)}</ul></div>}
        <div className="queue-job-service"><span>{scopeLabels[job.serviceScope] ?? job.serviceScope}</span>{(job.pendingItems?.length ?? 0) > 0 ? <ul>{job.pendingItems!.map((item) => <li key={item.id}><Droplets size={13} /><span>{item.productName ?? (item.system === "engine" ? "Двигатель" : "Коробка")}</span><strong>{formatLiters(item.expectedVolumeMl ?? 0)}</strong></li>)}</ul> : <small>Задание на замену фильтров</small>}</div>
        <div className="manager-queue-actions queue-card-actions">
          <button type="button" className="queue-primary-action" title="Механик закончил — записать пробег и залитое и закрыть работу" onClick={() => setStandIn(standIn?.job.id === job.id ? null : {
            job, mileageKm: "", reason: "", volumeReason: "",
            volumes: Object.fromEntries((job.pendingItems ?? []).map((item) => [item.id, String(item.expectedVolumeMl ?? "")])),
            // Кто стоит на задании; не назначили — единственный на смене.
            mechanicId: Number(job.mechanicId) || (mechanics.filter((mechanic) => mechanic.onShift).length === 1 ? mechanics.find((mechanic) => mechanic.onShift)!.id : 0),
          })}><ClipboardCheck size={15} /> Готово</button>
          <details className="queue-action-details"><summary><Pencil size={14} /> Управление заказом <ChevronDown size={14} /></summary><div className="queue-extra-actions">
          <button type="button" className="danger" title="Клиент уехал не дождавшись, заказ оформлен по ошибке — закрыть его совсем" onClick={() => void cancelJob(job)}><Ban size={14} /> Отменить заказ</button>
          <button type="button" title="Ошиблись в сумме при приёме оплаты" onClick={() => void correctPayment(job)}><Banknote size={14} /> Исправить сумму</button>
          <button type="button" title="Клиент отказался от части заказа или ему вернули деньги — записать возврат, не отменяя работу" onClick={() => void refundPayment(job, reloadQueue)}><RotateCcw size={14} /> Возврат денег</button>
          <button type="button" title="Клиент попросил ещё что-то: фильтр, антифриз — добавить к оплаченному заказу" onClick={() => setAddingTo({ job, serviceIds: [], parts: {}, fluids: {}, amountKzt: "", paymentMethod: "cash" })}><ListPlus size={14} /> Добавить услугу</button>
          {((job.pendingItems?.length ?? 0) > 1 || ((job.pendingItems?.length ?? 0) === 1 && (job.doneItems ?? 0) > 0)) && job.pendingItems!.map((item) => (
            <button type="button" key={item.id}
              title={(job.pendingItems?.length ?? 0) === 1 ? "Механик уже закрыл остальное — работа закроется по сделанному, ставка за сделанное останется" : "Эту часть работы делать не будут — снять её с заказа"}
              onClick={() => void cancelJobItem(job, item)}>
              <Ban size={14} /> Снять {item.system === "engine" ? "двигатель" : "коробку"}{(job.pendingItems?.length ?? 0) === 1 ? " и закрыть по сделанному" : ""}
            </button>
          ))}
          </div></details>
        </div>
        {standIn?.job.id === job.id && <div className="manager-standin">
          {/* Закрытие у стойки — обычный путь (08.10.2026): кто делал, пробег
              и залитое. За выбранным механиком — ставка и фамилия в бланке. */}
          <p>Проверьте, кто делал, и сколько залили — за механиком останутся ставка и фамилия в бланке.</p>
          <div className="manager-standin-grid">
            <label><span>Кто выполнил работу</span>
              <select value={standIn.mechanicId} onChange={(event) => setStandIn({ ...standIn, mechanicId: Number(event.target.value) })}>
                <option value={0}>Выберите механика</option>
                {standIn.mechanicId > 0 && !mechanics.some((mechanic) => mechanic.id === standIn.mechanicId) && <option value={standIn.mechanicId}>{job.mechanicName || "механик отключён"}</option>}
                {mechanics.map((mechanic) => <option value={mechanic.id} key={mechanic.id}>{mechanic.onShift ? "● на смене · " : "○ не на смене · "}{mechanic.name}</option>)}
              </select>
            </label>
            <label><span>Пробег по одометру, км</span><input inputMode="numeric" value={standIn.mileageKm} onChange={(event) => setStandIn({ ...standIn, mileageKm: event.target.value.replace(/\D/g, "") })} placeholder="Пусто — не сверяли" /><small>Не видно одометр — оставьте пустым: срок посчитается от последнего известного, «сверено» не поставится.</small></label>
            {(job.pendingItems ?? []).map((item) => (
              <label key={item.id}><span>{item.system === "engine" ? "Залито в двигатель" : "Залито в коробку"}, мл</span>
                <input inputMode="numeric" value={standIn.volumes[item.id] ?? ""} onChange={(event) => setStandIn({ ...standIn, volumes: { ...standIn.volumes, [item.id]: event.target.value.replace(/\D/g, "") } })} />
                <small>{item.productName ?? ""}{item.expectedVolumeMl ? ` · по заказу ${(item.expectedVolumeMl / 1000).toLocaleString("ru-KZ")} л` : ""}</small>
              </label>
            ))}
            <label><span>Комментарий — необязательно</span><input value={standIn.reason} onChange={(event) => setStandIn({ ...standIn, reason: event.target.value })} placeholder="Например: клиент просил проверить подтёк" maxLength={300} /></label>
            {(job.pendingItems ?? []).some((item) => {
              const entered = Number(standIn.volumes[item.id] ?? 0);
              const expected = Number(item.expectedVolumeMl ?? 0);
              return entered > 0 && expected > 0 && Math.abs(entered - expected) > Math.max(300, expected * 0.1);
            }) && <label><span>Почему объём отличается от заказа</span><input value={standIn.volumeReason} onChange={(event) => setStandIn({ ...standIn, volumeReason: event.target.value })} placeholder="Например: слили меньше, мотор подъедал масло" maxLength={500} /><small>Необязательно: объём примется любой, а причина уйдёт в журнал рядом с отклонением. «Удобная» цифра не нужна — пишите как есть.</small></label>}
          </div>
          <div className="manager-queue-actions">
            <button type="button" disabled={standInBusy} onClick={() => void submitStandIn()}>{standInBusy ? <><LoaderCircle className="spin" size={14} /> Записываем…</> : <><ClipboardCheck size={14} /> Закрыть работу</>}</button>
            <button type="button" onClick={() => setStandIn(null)}>Отмена</button>
          </div>
        </div>}
      </div>)}</div>
    </section>}
    {recommendations.length > 0 && <section className="panel manager-queue manager-recommendations-panel" id="manager-recommendations">
      <div className="manager-step-title"><span><Wrench size={16} /></span><div><h2>Механик рекомендует <span className="queue-total-count">{recommendations.length}</span></h2><p>Что заметили при осмотре на закрытых работах. Предложите клиенту при выдаче или напишите завтра — это следующий визит.</p></div></div>
      <div className="bookings-list">{recommendations.map((entry) => {
        const critical = entry.items.some((item) => item.state === "critical");
        const lines = entry.items.map((item) => `${item.state === "critical" ? "‼" : "⚠"} ${inspectionItem(item.key)?.label ?? item.key} — ${INSPECTION_STATE_LABEL[item.state].toLowerCase()}${item.note ? ` (${item.note})` : ""}`);
        const offer = `${entry.customerName}, здравствуйте! Это NNN SERVICE. При замене масла на ${entry.make} ${entry.model} (${entry.plate}) механик обратил внимание:\n${lines.join("\n")}\nПодскажем по цене и запишем в удобное время — просто ответьте на это сообщение.`;
        return <div className={`whatsapp-box ${critical ? "is-critical" : ""}`} key={entry.jobId}>
          <div>
            <strong>{entry.make} {entry.model} · {entry.plate} · {entry.customerName}</strong>
            <small>{entry.jobCode} · {new Date(entry.completedAt).toLocaleString("ru-KZ", { day: "2-digit", month: "long", hour: "2-digit", minute: "2-digit" })}{entry.mechanicName ? ` · ${entry.mechanicName}` : ""}</small>
            <ul className="recommendation-items">{entry.items.map((item) => <li key={item.key} className={item.state}><b>{inspectionItem(item.key)?.label ?? item.key}</b> — {INSPECTION_STATE_LABEL[item.state].toLowerCase()}{item.note ? <em> · {item.note}</em> : null}</li>)}</ul>
          </div>
          <div className="vehicle-actions row">
            {entry.phone && <a className="link-reissue" href={whatsappDeepLink(entry.phone, offer)} target="_blank" rel="noreferrer"><Send size={13} /> предложить в WhatsApp</a>}
            <button type="button" className="link-reissue" onClick={() => orderForClient(entry.phone)}><ClipboardCheck size={13} /> оформить заказ</button>
            <button type="button" className="link-reissue" disabled={recommendationBusy === entry.jobId} title="Клиенту сказали, он подумает — карточка уйдёт со стойки, исход останется в истории" onClick={() => void handleRecommendation(entry, "offered")}><Check size={13} /> предложили</button>
            <button type="button" className="link-reissue" disabled={recommendationBusy === entry.jobId} title="Клиент отказался — отметить и убрать со стойки" onClick={() => void handleRecommendation(entry, "declined")}><X size={13} /> отказался</button>
            <button type="button" className="link-reissue" disabled={recommendationBusy === entry.jobId} title="Клиент записан на эту работу" onClick={() => void handleRecommendation(entry, "booked")}><CalendarClock size={13} /> записан</button>
          </div>
        </div>;
      })}</div>
    </section>}
    {bookings.length > 0 && <section className="panel manager-queue manager-bookings-panel" id="manager-bookings">
      <div className="manager-step-title"><span><CalendarClock size={16} /></span><div><h2>Записи из приложения</h2><p>Клиенты записываются сами — подтвердите время или примите приехавшего: телефон подставится в поиск и поднимется история.</p></div></div>
      {<div className="bookings-list">{bookings.map((booking) => <div className="whatsapp-box" key={booking.id}><div><strong>{new Date(booking.scheduledAt).toLocaleString("ru-KZ", { day: "2-digit", month: "long", hour: "2-digit", minute: "2-digit" })} · {booking.customerName ?? "клиент"} · {booking.phone ?? ""}</strong><small>{booking.make ? `${booking.make} ${booking.model} · ${booking.plate}` : "машина не указана"}{booking.note ? ` · ${booking.note}` : ""} · {booking.status === "confirmed" ? "подтверждена" : "ожидает подтверждения"}</small></div><div className="vehicle-actions row">{booking.status !== "confirmed" && <button type="button" className="link-reissue" disabled={bookingBusyId === booking.id} onClick={() => void updateBooking(booking, "confirmed")}><Check size={13} /> подтвердить</button>}<button type="button" className="link-reissue" disabled={bookingBusyId === booking.id} onClick={() => void acceptBooking(booking)}><UserRoundSearch size={13} /> принять</button><button type="button" className="link-reissue" disabled={bookingBusyId === booking.id} onClick={() => void updateBooking(booking, "cancelled")}><Ban size={13} /> отменить</button></div></div>)}</div>}
    </section>}
    <section className="panel manager-queue manager-shifts-panel" id="manager-shifts">
      <div className="manager-step-title"><span><TimerReset size={16} /></span><div><h2>Смены механиков</h2><p>Смену открывает менеджер: задание по умолчанию уходит тому, кто сейчас в цехе, а владелец видит выработку по табелю, а не по догадке.</p></div><button type="button" className="ghost-button" onClick={() => { setShiftsOpen(!shiftsOpen); if (!shiftsOpen) void loadShifts(); }}>{shiftsOpen ? "Свернуть" : "Открыть и закрыть смены"}</button></div>
      <div className="manager-shift-strip">{mechanics.map((mechanic) => (
        <span key={mechanic.id} className={mechanic.onShift ? "manager-shift-pill on" : "manager-shift-pill"}>{mechanic.onShift ? "● " : "○ "}{mechanic.name}</span>
      ))}{mechanics.length === 0 && <span className="manager-shift-pill">{mechanicsLoaded ? "Механики не заведены" : "Загружаем список механиков…"}</span>}</div>
      {shiftError && <div className="error-box" role="alert"><AlertTriangle size={17} /> {shiftError}</div>}
      {shiftNotice && <div className="queue-feedback" role="status"><CircleCheck size={18} /><span>{shiftNotice}</span><button type="button" aria-label="Закрыть сообщение" onClick={() => setShiftNotice("")}><X size={16} /></button></div>}
      {/* Табель не дочитался — это не отказ действия, поэтому и выглядит спокойнее красной рамки. */}
      {shiftsLoadNote && <div className="empty-state">{shiftsLoadNote}</div>}
      {shiftsOpen && shifts.length === 0 && !shiftsLoadNote && <div className="empty-state">Табель загружается…</div>}
      {shiftsOpen && <div className="manager-queue-list">{shifts.map((row) => <div key={row.mechanicId} className="manager-queue-row">
        <div><strong>{row.name} · {row.onShift ? "на смене" : "не на смене"}</strong><span>
          {row.onShift && row.startedAt ? `С ${new Date(row.startedAt).toLocaleTimeString("ru-KZ", { hour: "2-digit", minute: "2-digit" })} · за смену ${row.shift?.jobs ?? 0} работ, ${(row.shift?.litres ?? 0).toLocaleString("ru-KZ")} л, ${Math.round((row.shift?.earningsTiyn ?? 0) / 100).toLocaleString("ru-KZ")} ₸ · ` : ""}
          за сегодня {row.today.jobs} работ, {Math.round(row.today.earningsTiyn / 100).toLocaleString("ru-KZ")} ₸
        </span></div>
        <div className="manager-queue-actions">
          <button type="button" disabled={shiftBusyId > 0} onClick={() => void toggleShift(row)}>
            {shiftBusyId === row.mechanicId
              ? <><RefreshCw size={14} className="spin" /> {row.onShift ? "Закрываю…" : "Открываю…"}</>
              : row.onShift ? <><Ban size={14} /> Закрыть смену</> : <><Check size={14} /> Открыть смену</>}
          </button>
        </div>
      </div>)}</div>}
    </section>
    {queue.length === 0 && <div className="workflow-empty panel"><CircleCheck size={28} /><h2>В очереди пока свободно</h2><p>Новые задания появятся здесь после оформления заказа.</p><button type="button" className="primary-button" onClick={() => setWorkspaceView("intake")}>Оформить новый заказ <ArrowRight size={16} /></button></div>}
    </div>
    <div className="clients-workspace" hidden={workspaceView !== "clients"}>
      <section className="panel manager-clients" id="manager-clients">
        <div className="manager-step-title"><span><Users size={18} /></span><div><h2>Клиенты</h2><p>Кто у нас был, на чём приезжал и что мы делали. Ищите по телефону, VIN, госномеру или ФИО.</p></div></div>
        <label className="clients-search">
          <Search size={18} />
          <input value={clientsQuery} aria-label="Поиск клиента по телефону, VIN, госномеру или ФИО"
            placeholder="Телефон, VIN, госномер или ФИО"
            onChange={(event) => { setClientsQuery(event.target.value); setClientCard(null); }} />
          {clientsQuery && <button type="button" aria-label="Очистить поиск клиентов" onClick={() => { setClientsQuery(""); setClientCard(null); }}><X size={16} /></button>}
        </label>
        <p className="clients-hint" role="status">{clientsBusy
          ? "Ищем…"
          : "Хватит части VIN или последних цифр номера. Показываем до 20 клиентов — если нужного нет, уточните запрос."}</p>
        {!clientsQuery.trim() && !clientCard && segments && (
          <div className="client-segments">
            <div className="client-segment-tiles">
              {(["due_soon", "overdue", "lost"] as CustomerSegment[]).map((segment) => (
                <button type="button" key={segment} className={`client-segment-tile ${segment}${segmentOpen === segment ? " is-open" : ""}`} aria-pressed={segmentOpen === segment}
                  onClick={() => setSegmentOpen(segmentOpen === segment ? null : segment)}>
                  <strong>{segments.counts[segment]}</strong>
                  <span>{SEGMENT_LABEL[segment]}</span>
                </button>
              ))}
              <div className="client-segment-tile active"><strong>{segments.counts.active}</strong><span>Вовремя</span></div>
            </div>
            {segmentOpen && (() => {
              const list = segments.entries.filter((entry) => entry.segment === segmentOpen);
              return <div className="client-segment-list">
                <div className="client-segment-head">
                  <p>{SEGMENT_HINT[segmentOpen]}</p>
                  <div className="vehicle-actions row">
                    <button type="button" className="link-reissue" disabled={segmentsBusy} onClick={() => void reloadSegments()}><RefreshCw size={13} className={segmentsBusy ? "spin" : ""} /> обновить</button>
                    {list.length > 0 && <button type="button" className="link-reissue" disabled={segmentsBusy || !segments.whatsappConnected}
                      title={segments.whatsappConnected ? "В очередь: уйдут планировщиком по 10 каждые 15 минут, не чаще раза в 30 дней на клиента" : "WhatsApp не подключён — пишите по кнопкам у клиентов"}
                      onClick={() => void sendSegmentOutreach(segmentOpen)}><Send size={13} /> в рассылку ({list.length})</button>}
                  </div>
                </div>
                {segments.queue && (segments.queue.queued > 0 || segments.queue.sentToday > 0 || segments.queue.failedToday > 0) && <p className="field-hint">Очередь рассылки: ждут отправки {segments.queue.queued} · за сутки ушло {segments.queue.sentToday}{segments.queue.failedToday ? ` · отказов ${segments.queue.failedToday}` : ""}{segments.queue.lastSentAt ? ` · последнее ${new Date(segments.queue.lastSentAt).toLocaleString("ru-KZ", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })}` : ""}.</p>}
                {segmentsNotice && <div className="queue-feedback" role="status"><Info size={16} /><span>{segmentsNotice}</span><button type="button" aria-label="Закрыть" onClick={() => setSegmentsNotice("")}><X size={14} /></button></div>}
                {list.length === 0 ? <div className="empty-state">В этом сегменте никого.</div> : list.map((entry) => {
                  const dueLabel = entry.daysOverdue >= 0 ? `просрочка ${entry.daysOverdue} дн.` : `через ${-entry.daysOverdue} дн.`;
                  const written = entry.lastOutreachAt ? `писали ${new Date(entry.lastOutreachAt).toLocaleDateString("ru-KZ")}` : "не писали";
                  return <div className="whatsapp-box" key={`${entry.customerId}-${entry.vehicleId}`}>
                    <div>
                      <strong>{entry.name} · {entry.phone}</strong>
                      <small>{entry.make} {entry.model} · {entry.plate} · последняя замена {new Date(entry.lastVisitAt).toLocaleDateString("ru-KZ")} · срок {new Date(entry.dueAt).toLocaleDateString("ru-KZ")} ({dueLabel}) · {written}</small>
                    </div>
                    <div className="vehicle-actions row">
                      <a className="link-reissue" href={whatsappDeepLink(entry.phone, entry.message)} target="_blank" rel="noreferrer" onClick={() => setOutreachOpened((current) => ({ ...current, [entry.customerId]: true }))}><Send size={13} /> WhatsApp</a>
                      {outreachOpened[entry.customerId] && !entry.lastOutreachAt && <button type="button" className="link-reissue" title="Сообщение действительно отправлено — клиент на 30 дней выпадает из рассылки" onClick={() => { void markManualOutreach(entry); setOutreachOpened((current) => ({ ...current, [entry.customerId]: false })); }}><Check size={13} /> отправил</button>}
                      <button type="button" className="link-reissue" onClick={() => void openClientCard(entry.customerId)}><UserRoundSearch size={13} /> карточка</button>
                      <button type="button" className="link-reissue" onClick={() => orderForClient(entry.phone)}><ClipboardCheck size={13} /> оформить</button>
                    </div>
                  </div>;
                })}
              </div>;
            })()}
          </div>
        )}
        {clientsNotice && <div className="error-box" role="alert"><AlertTriangle size={17} /> {clientsNotice}</div>}
        {!clientCard && clientsHits.length > 0 && <div className="clients-hits">{clientsHits.map((hit) => (
          <button type="button" className="clients-hit" key={hit.id} disabled={clientCardBusy === hit.id} onClick={() => void openClientCard(hit.id)}>
            <strong>{hit.name}</strong>
            <span>{hit.phone}</span>
            <small>
              {hit.plates.length
                ? hit.plates.join(" · ")
                : hit.vehicles
                  ? `${hit.vehicles} ${countLabel(hit.vehicles, "машина", "машины", "машин")} без госномера`
                  : "машин в карточке нет"}
              {hit.lastVisitAt ? ` · последний визит ${new Date(hit.lastVisitAt).toLocaleDateString("ru-KZ")}` : " · замен у нас ещё не было"}
              {clientCardBusy === hit.id ? " · открываем…" : ""}
            </small>
          </button>
        ))}</div>}
        {!clientCard && clientsSearched && !clientsBusy && clientsHits.length === 0 && <div className="empty-state">
          По запросу «{clientsQuery.trim()}» никого не нашли. Попробуйте иначе: последние цифры телефона, часть VIN, госномер или фамилию. Если клиент у нас впервые — заведите его в «Новом заказе».
        </div>}
        {clientCard && <div className="client-card">
          <div className="client-card-head">
            <div>
              <h3>{clientCard.name}</h3>
              <p>{clientCard.phone}</p>
              <small>
                {clientCard.hasCabinet
                  ? `Кабинет заведён${clientCard.cabinetLogin ? ` · логин ${clientCard.cabinetLogin}` : ""}`
                  : "Кабинета нет — пригласить можно из приёмки"}
                {clientCard.iinTail ? ` · ИИН оканчивается на ${clientCard.iinTail}` : ""}
                {` · ${clientCard.vehicles.length} ${countLabel(clientCard.vehicles.length, "машина", "машины", "машин")} в карточке`}
              </small>
            </div>
            <button type="button" className="ghost-button" onClick={() => setClientCard(null)}><ArrowLeft size={14} /> К списку</button>
          </div>
          <div className="client-card-actions">
            <a href={`tel:${clientCard.phone.replace(/[^+\d]/g, "")}`}><Phone size={15} /> Позвонить</a>
            <a href={whatsappDeepLink(clientCard.phone, "")} target="_blank" rel="noreferrer"><Send size={15} /> Написать в WhatsApp</a>
            <button type="button" onClick={() => setClientEdit({ customerId: clientCard.id, vehicleId: null })}
              title="ФИО, телефон, отметка «от СТО» и данные машин"><Pencil size={15} /> Изменить данные</button>
            <button type="button" className="primary" onClick={() => orderForClient(clientCard.phone)}><ClipboardCheck size={15} /> Оформить заказ</button>
          </div>
          {clientCard.hasCabinet && (() => {
            const access = clientAccess && clientAccess.customerId === clientCard.id ? clientAccess : { customerId: clientCard.id, login: clientCard.cabinetLogin, password: "" };
            const notice = clientAccessNotice && clientAccessNotice.customerId === clientCard.id ? clientAccessNotice : null;
            return <form className="client-access" onSubmit={(event) => { event.preventDefault(); void saveClientAccess(); }}>
              <strong><KeyRound size={15} /> Вход в приложение</strong>
              <label htmlFor="client-access-login"><span>Логин</span>
                <input id="client-access-login" value={access.login} autoComplete="off" autoCapitalize="none" spellCheck={false}
                  onChange={(event) => setClientAccess({ ...access, login: event.target.value })} placeholder="логин клиента" /></label>
              <label htmlFor="client-access-password"><span>Новый пароль</span>
                <input id="client-access-password" value={access.password} autoComplete="off" autoCapitalize="none" spellCheck={false}
                  onChange={(event) => setClientAccess({ ...access, password: event.target.value })} placeholder="пусто — оставить прежний" /></label>
              <button type="submit" disabled={clientAccessBusy}>{clientAccessBusy ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />} Сохранить</button>
              {notice && <small className={notice.tone === "error" ? "is-error" : "is-ok"} role="status">{notice.text}</small>}
            </form>;
          })()}
          {clientCard.vehicles.length === 0 && <div className="client-vehicle"><div className="client-visits-empty">Машин в карточке нет. Заведите её в «Новом заказе» — там же распознаётся техпаспорт.</div></div>}
          {clientCard.vehicles.map((vehicle) => <div className="client-vehicle" key={vehicle.id}>
            <div className="client-vehicle-head">
              <strong>{vehicle.make} {vehicle.model}{vehicle.year ? ` · ${vehicle.year}` : ""}</strong>
              <span>{vehicle.plate || "без госномера"}</span>
              <small>VIN {vehicle.vin} · {vehicle.mileageKm.toLocaleString("ru-KZ")} км{vehicle.color ? ` · ${vehicle.color}` : ""}</small>
              <button type="button" className="link-reissue client-vehicle-edit" aria-label={`Изменить данные машины ${vehicle.make} ${vehicle.model} ${vehicle.plate}`.trim()}
                onClick={() => setClientEdit({ customerId: clientCard.id, vehicleId: vehicle.id })}><Pencil size={13} /> изменить</button>
            </div>
            {vehicle.visits.length === 0
              ? <div className="client-visits-empty">Замен по этой машине у нас ещё не было.</div>
              : <div className="client-visits">{vehicle.visits.map((visit) => (
                <div className={visit.status === "completed" ? "client-visit" : "client-visit is-open"} key={visit.id}>
                  <div className="client-visit-top">
                    <b>{visit.date ? new Date(visit.date).toLocaleDateString("ru-KZ", { day: "numeric", month: "long", year: "numeric" }) : "дата неизвестна"}</b>
                    <em>{visit.code}</em>
                    <span className="client-visit-tag">{visit.scopeLabel}</span>
                    {visit.status !== "completed" && <span className="client-visit-tag">машина в сервисе</span>}
                  </div>
                  <div className="client-visit-facts">
                    <span><Gauge size={13} /> {visit.mileageKm.toLocaleString("ru-KZ")} км</span>
                    <span><Wrench size={13} /> {visit.mechanicName}</span>
                    {visit.amountTiyn !== null && <span><Banknote size={13} /> {formatMoney(visit.amountTiyn)}{(visit.refundedTiyn ?? 0) > 0 ? <em> · возвращено {formatMoney(visit.refundedTiyn!)}</em> : null}</span>}
                    {visit.jobId && visit.amountTiyn !== null && visit.amountTiyn > (visit.refundedTiyn ?? 0) && clientCard && (
                      <button type="button" className="link-reissue" title="Вернуть клиенту деньги по этой работе — частично или полностью"
                        onClick={() => void refundPayment({ id: visit.jobId!, code: visit.code, make: vehicle.make, model: vehicle.model, plate: vehicle.plate }, () => openClientCard(clientCard.id))}>
                        <RotateCcw size={13} /> возврат
                      </button>
                    )}
                  </div>
                  {visit.items.length > 0 && <ul>{visit.items.map((item) => (
                    <li key={`${visit.id}-${item.system}`}>
                      <b>{item.systemLabel}</b>
                      <span>{item.productName}{item.viscosity ? ` ${item.viscosity}` : ""}</span>
                      <small>{formatLiters(item.volumeMl)}{item.nextServiceKm ? ` · следующая около ${item.nextServiceKm.toLocaleString("ru-KZ")} км` : ""}</small>
                    </li>
                  ))}</ul>}
                  {visit.filters.length > 0 && <div className="client-visit-filters">Фильтры: {visit.filters.map((filter) => `${filter.category} ${filter.partNumber}`).join(" · ")}</div>}
                  {visit.status === "completed" && clientCard && visit.items.some((item) => item.productId) && (
                    <div className="manager-queue-actions" style={{ marginTop: 8 }}>
                      {visit.items.filter((item) => item.productId).map((item) => (
                        <Link key={`${visit.id}-sell-${item.system}`} className="refresh-button"
                          href={`/storage?view=sell&buyer=client&productId=${item.productId}&customerId=${clientCard.id}&jobCode=${encodeURIComponent(visit.code)}`}
                          title="То же масло канистрой на долив — продажа со склада, отдельным чеком">
                          <Droplets size={14} /> Продать канистру {item.productName.split(" ").slice(0, 2).join(" ")}
                        </Link>
                      ))}
                    </div>
                  )}
                  {visit.extras.length > 0 && <div className="client-visit-extras">{visit.extras.map((extra, index) => <span key={`${visit.id}-extra-${index}`}>{extra}</span>)}</div>}
                  {(visit.recommendations?.length ?? 0) > 0 && <div className="client-visit-filters recommendation-inline">Механик рекомендует: {visit.recommendations!.map((item) => `${item.state === "critical" ? "‼" : "⚠"} ${inspectionItem(item.key)?.label ?? item.key}${item.note ? ` (${item.note})` : ""}`).join(" · ")}{visit.recommendationOutcome ? ` — ${visit.recommendationOutcome === "booked" ? "клиент записан" : visit.recommendationOutcome === "declined" ? "клиент отказался" : "предложили"}` : ""}</div>}
                </div>
              ))}</div>}
          </div>)}
        </div>}
        {clientCard && clientEdit?.customerId === clientCard.id && <ClientEditDialog open
          onClose={closeClientEdit}
          customer={clientCard} vehicles={clientCard.vehicles} workshops={workshops}
          initialVehicleId={clientEdit.vehicleId}
          intakeCustomerId={form.customerId} intakeVehicleId={form.vehicleId}
          onSaved={(saved) => refreshAfterClientEdit(clientCard.id, saved)}
          onOpenMileageCorrection={correctClientMileage}
          onOpenCustomer={(id) => void openClientCard(id)} />}
      </section>
    </div>
    {/*
      Приёмка одним экраном — по прототипу, который утвердил владелец.

      Раньше было три шага на несколько экранов, сводка сбоку и масло в
      модалке в два шага, а кнопку держали подбор, RAVENOL, «карандаш» у
      литража и окно «масло не по требованию». Владелец: «мы сами выбираем
      масло, сделать очень быстро». Теперь сверху одна строка поиска, дальше
      машина, работы чипами, масло списком со склада, фильтры с фото, а итог и
      «Создать заказ» всегда внизу. Второстепенное — под «Ещё» и «Подробнее»:
      спрятано с главного пути, но не удалено.

      Полоса итога — последний ребёнок формы: только так она липнет к низу
      экрана, пока менеджер листает масла и фильтры.
    */}
    <form className="ik-page" id="manager-intake-form" onSubmit={createJob} hidden={workspaceView !== "intake"} onKeyDown={blockImplicitSubmit}>
      <div className="ik-head" id="intake-customer">
        <div className="ik-search">
          <UserRoundSearch size={20} aria-hidden="true" />
          <input value={search} onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void findCustomer(); } }}
            aria-label="Поиск клиента по телефону, имени, госномеру или VIN" placeholder="Телефон, госномер, VIN или имя" autoComplete="off" enterKeyHint="search" />
          <button type="button" className="ik-search-go" onClick={() => void findCustomer()} disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : null} Найти</button>
        </div>
        {searchNotice && <p className="ik-search-note" role="status">{searchNotice}</p>}
        {matches.length > 0 && <div className="ik-client" role="group" aria-label="Нашлось несколько клиентов">
          {matches.map((match) => <button type="button" key={match.id} className="ik-car-chip" onClick={() => { setSearch(match.phone); void findCustomer(match.phone); }}>
            {match.name} · {match.phone} · {match.vehicles ? `${match.vehicles} авто` : "без машин"}
          </button>)}
        </div>}
        {form.customerId ? <div className="ik-client">
          <span className="ik-client-name">{form.name || "Клиент"}</span>
          <span className="ik-client-meta ik-num">{[form.phone, `${vehicles.length} ${countLabel(vehicles.length, "машина", "машины", "машин")} в карточке`, customerHasApp ? "есть приложение" : "без приложения"].filter(Boolean).join(" · ")}</span>
          {customerWorkshopName && <span className="ik-client-tag" title="Пришёл с контрактным мотором и нашим обкаточным маслом. Машина без VIN — впишите VIN с техпаспорта, он допишется в ту же карточку."><Factory size={14} aria-hidden="true" /> клиент СТО «{customerWorkshopName}»</span>}
          <span className="ik-client-sep" aria-hidden="true" />
          {vehicles.map((vehicle) => <span key={vehicle.id} className="ik-car-chip-group">
            <button type="button" className="ik-car-chip has-pic" aria-pressed={form.vehicleId === vehicle.id}
              title={vehicle.lastVisit
                ? `Последний визит ${new Date(vehicle.lastVisit.completedAt).toLocaleDateString("ru-KZ")} · ${vehicle.lastVisit.mileageKm.toLocaleString("ru-KZ")} км · ${vehicle.lastVisit.items.map((item) => `${item.productName} ${item.viscosity}`.trim()).join(", ") || "только фильтры"}${vehicle.lastVisit.nextServiceKm ? ` · следующая ${vehicle.lastVisit.nextServiceKm.toLocaleString("ru-KZ")} км` : ""} · ${vehicle.lastVisit.mechanicName}`
                : `${vehicle.mileageKm.toLocaleString("ru-KZ")} км · первый визит — истории замен ещё нет`}
              onClick={() => chooseVehicle(vehicle)}>
              {/* Миниатюра — тот же кэш, что у карточки: на пару марка+модель один поиск, не больше трёх сразу. */}
              <VehicleChipPicture make={vehicle.make} model={vehicle.model} year={vehicle.year}
                preferred={form.vehicleId === vehicle.id ? ravenolCard?.imageDataUrl : null} />
              <span>{vehicle.make} {vehicle.model}{vehicle.plate ? ` · ${vehicle.plate}` : ""}</span>
            </button>
            {/* Повтор прошлого заказа — в один тап прямо с машины: самый частый
                сценарий у постоянного клиента, без второго прохода подбора. */}
            {vehicle.lastVisit && <button type="button" className="ik-car-repeat" onClick={() => repeatLastOrder(vehicle)}
              title={`Повторить прошлый заказ ${vehicle.lastVisit.jobCode}: то же масло и литраж`} aria-label={`Повторить прошлый заказ: ${vehicle.make} ${vehicle.model}`}>
              <RotateCcw size={16} aria-hidden="true" />
            </button>}
          </span>)}
          {/* Клиент приехал не на той машине, что в карточке: поля машины
              очищаются, клиент остаётся — дальше VIN, каталог или со слов. */}
          <button type="button" className="ik-car-chip is-add" aria-pressed={form.vehicleId === null && (addingCar || Boolean(form.plate || form.vin || form.make))} onClick={() => {
            setAddingCarFor(form.customerId ?? null);
            pendingRepeat.current = null; vehicleLookupSequence.current += 1; ravenolFlowSequence.current += 1;
            clearVehicleRecommendations(); setDocument(null); setPassportReview(EMPTY_PASSPORT_REVIEW); setCatalogPicked(false);
            // Файл техпаспорта и совет по пробегу — про прежнюю машину.
            setPassportFileName(""); setPassportStatus(""); setPassportError("");
            setMileageApplied(""); setMileageNotice(""); setLitresDraft({ engine: null, transmission: null });
            setForm((current) => ({ ...emptyForm, customerId: current.customerId, name: current.name, phone: current.phone }));
            // Поля новой машины — ниже карточки, часто за краем экрана: ведём туда и ставим курсор в VIN.
            window.setTimeout(() => {
              const section = window.document.getElementById("intake-new-car");
              section?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
              section?.querySelector<HTMLInputElement>(".registration-fields input")?.focus({ preventScroll: true });
            }, 60);
          }}>+ машина</button>
          <button type="button" className="ik-client-edit" title="Очистить клиента, машину и подбор — начать приёмку с чистого листа" onClick={startNewCustomer}>Другой клиент</button>
        </div> : <div className="ik-client is-new">
          <span className="ik-client-name">Новый клиент</span>
          {phoneField}
          {nameField}
          {(form.name || form.phone || form.vin || form.plate || form.make) && <button type="button" className="ik-client-edit" title="Очистить клиента, машину и подбор — начать приёмку с чистого листа" onClick={startNewCustomer}>Очистить</button>}
        </div>}
        {vehicleNotice && <div className="whatsapp-box sent"><div><strong>{vehicleNotice}</strong></div>
          {/* Восстановленный черновик мешает, когда приехал другой клиент: одной кнопкой — с чистого листа. */}
          {vehicleNotice.startsWith("Восстановлена незаконченная приёмка") && <button type="button" className="refresh-button" onClick={resetIntakeCompletely} title="Убрать восстановленную приёмку и начать с чистого листа"><X size={14} /> Очистить приёмку</button>}
        </div>}
        {invite && <div className={`whatsapp-box${invite.delivered ? " sent" : ""}`}>
          <div>
            <strong>{invite.existingAccount ? "У клиента уже есть кабинет — ссылка на вход" : invite.delivered ? "Приглашение отправлено в WhatsApp" : "Приглашение готово — отправьте клиенту"}</strong>
            <small>{invite.link}</small>
          </div>
          <a className="wa-button" href={whatsappDeepLink(invite.phone, invite.message)} target="_blank" rel="noreferrer"><Phone size={15} /> {invite.delivered ? "Открыть чат" : "Отправить в WhatsApp"}</a>
        </div>}
        {reissuedLink && <div className="whatsapp-box"><div><strong>Новая личная ссылка клиента — старая отключена</strong><small>{reissuedLink.clientAccessUrl}</small></div><a className="wa-button" href={whatsappDeepLink(reissuedLink.customerPhone, reissuedLink.message)} target="_blank" rel="noreferrer"><Phone size={15} /> Отправить в WhatsApp</a></div>}
      </div>

      <div className="ik-layout">
        <div className="ik-top">
          {/*
            Тёмная карточка машины: картинка модели крупно справа (как на
            podbor.ravenol.ru) и главная кнопка выбора машины — подборщик
            RAVENOL. Раскладка — сетка в intake-page.css: на узком экране
            картинка уменьшается и встаёт рядом с названием.
          */}
          <section className="ik-car has-picture" aria-labelledby="intake-car-title">
            <div className="ik-car-grid">
            <div className="ik-car-head">
              <div className="ik-car-name">
                <span className="ik-car-eyebrow">{carEyebrow}</span>
                <h2 className="ik-car-title" id="intake-car-title">{carTitle}</h2>
                {carType && <span className="ik-car-type">{carType}</span>}
                {podborActive && <span className="ik-car-picked"><Check size={14} aria-hidden="true" /> выбрано в каталоге NNN Service{podborPick?.years ? ` · выпуск ${podborPick.years}` : ""}</span>}
                {podborYearOff && <span className="ik-car-picked is-warn" role="status"><AlertTriangle size={14} aria-hidden="true" /> год {form.year.trim()} не входит в выпуск этой модификации ({podborPick?.years}) — проверьте год или выберите в подборщике другое поколение</span>}
              </div>
              <div className="ik-car-km-wrap">
                <label className="ik-car-km" htmlFor="intake-mileage">
                  <span>Пробег сейчас</span>
                  <span className="ik-car-km-box"><input id="intake-mileage" inputMode="numeric" autoComplete="off" placeholder="0" value={form.initialMileageKm} onChange={(event) => update("initialMileageKm", event.target.value.replace(/\D/g, ""))} />км</span>
                </label>
                {/* Сколько машина проезжает в день — по нему считается дата
                    следующей замены и напоминание. После редизайна поле ушло в
                    свёрнутое «Ещё», его никто не заполнял, и всем машинам
                    молча ставилось 40 км в день. Теперь оно рядом с пробегом. */}
                <label className="ik-car-km is-daily" htmlFor="intake-daily-km" title="По нему CRM рассчитает дату следующей замены. Пусто — у знакомой машины останется прежнее, новой — 40 км в день.">
                  <span>Проезжает в день</span>
                  <span className="ik-car-km-box"><input id="intake-daily-km" inputMode="numeric" autoComplete="off"
                    placeholder={selectedVehicleRecord?.estimatedDailyKm ? String(selectedVehicleRecord.estimatedDailyKm) : "40"}
                    value={form.estimatedDailyKm} onChange={(event) => update("estimatedDailyKm", event.target.value.replace(/\D/g, "").slice(0, 4))} />км</span>
                </label>
                {lookup?.oilSpecifications.length ? <button type="button" className="ik-car-km-apply" aria-pressed={Boolean(mileageApplied)} onClick={applyMileageAdvice} title="Пересчитать вязкость масла по пробегу и подставить масло со склада"><Gauge size={14} aria-hidden="true" /> {mileageApplied ? `По пробегу: ${mileageApplied}` : "Вязкость по пробегу"}</button> : null}
              </div>
            </div>
            <div className="ik-car-picture">
              <VehiclePicture src={carImage} alt={carImage ? `${[form.make, form.model].filter(Boolean).join(" ") || carTitle} — картинка модели` : ""} />
            </div>
            {/* Главный выбор машины: марка → модель → поколение → мотор с картинками, как на podbor.ravenol.ru. */}
            <button type="button" className="ik-car-podbor" onClick={() => setPodborOpen(true)} onPointerEnter={preloadPodborPicker} onFocus={preloadPodborPicker}
              title={form.vehicleId ? "Марку, модель и VIN машины из карточки подборщик не меняет — ставит только карточку подбора" : "Марка, модель, объём и мотор подставятся сами; год — по техпаспорту"}>
              <CarFront size={20} aria-hidden="true" />
              <span>{podborActive ? "Другая модификация в каталоге NNN Service" : "Подбор по каталогу NNN Service"}</span>
            </button>
            <div className="ik-car-tags">
              {engineTag && <span className="ik-tag is-lime" title={engineAspiration?.reason}>{isElectric ? <Zap size={14} aria-hidden="true" /> : null}{engineTag}</span>}
              {/* Откуда код мотора, когда каталог модификаций машину не знает: «Мотор по кузову H57A: 4A31». */}
              {frameEngine && !engineCardUnit?.code && !catalogEngineCode && <span className="ik-tag" title={`${frameEngine.models}. Источник: ${frameEngine.source}`}>{frameEngine.label}</span>}
              {gearboxTag && <span className="ik-tag">{gearboxTag}</span>}
              {vinTag && <span className="ik-tag ik-num" title={form.vin}>VIN {vinTag}</span>}
              {lastVisit && <span className="ik-tag ik-num" title={lastVisit.items.map((item) => `${item.productName} ${item.viscosity} · ${formatLiters(item.volumeMl)}`.trim()).join(", ") || "только фильтры"}>прошлый визит {new Date(lastVisit.completedAt).toLocaleDateString("ru-KZ")} · {lastVisit.mileageKm.toLocaleString("ru-KZ")} км</span>}
              {selectedVehicleRecord?.lastVisit && <button type="button" className="ik-car-more" title="То же масло и литраж, что в прошлый раз" onClick={() => repeatLastOrder(selectedVehicleRecord)}><RotateCcw size={14} aria-hidden="true" /> Повторить прошлый</button>}
              {/*
                Полный VIN (17 знаков) машина раскрывает сама: декодер и каталоги
                достают из него марку, модель, год и мотор. Короткий номер кузова
                (RA7-1064261) так не разбирается — для него нужны марка, модель и год.
                Подбор — подсказка: заказ оформляется и без него.
              */}
              <button type="button" className="ik-car-more is-go" onClick={launchLookup}
                disabled={busy || (!vinSelfSufficient && (!form.make || !form.model || !form.year))}
                title={!vinSelfSufficient && (!form.make || !form.model || !form.year) ? "Нужен полный VIN или марка, модель и год" : "Подобрать фильтры и подсказку по маслу"}>
                {busy ? <><LoaderCircle className="spin" size={14} aria-hidden="true" /> Подбираем…</> : <><Search size={14} aria-hidden="true" /> {lookup ? "Подобрать заново" : vinReady ? "Подобрать по VIN" : "Подобрать по марке"}</>}
              </button>
              <button type="button" className="ik-car-more" aria-expanded={carMoreOpen} aria-controls="intake-car-more" onClick={() => {
                const opening = !carMoreOpen;
                setCarMoreOpen(opening);
                // Открытый блок — в поле зрения: иначе на маленьком экране кажется, что кнопка не работает.
                if (opening) window.setTimeout(() => window.document.getElementById("intake-car-more")?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "nearest" }), 60);
              }}>
                Ещё: {form.vehicleId ? "данные машины, техпаспорт" : "мощность, цвет"}, СТО, модификация <ChevronDown size={14} aria-hidden="true" />
              </button>
            </div>
            </div>
          </section>

          {/* «Ещё» открывается сразу под карточкой машины: раньше блок рисовался
              после всего раздела «Данные машины», почти на экран ниже кнопки, —
              на ноутбуке менеджер жал «Ещё» и не видел, что что-то открылось. */}
          {carMoreOpen && <div className="ik-car-extra" id="intake-car-more">
            <div className="ik-extra-group">
              <h3>Машина</h3>
              <div className="registration-fields two-cols manager-fields">
                {form.vehicleId ? <>{vinField}{plateField}{yearField}{makeField}{modelField}{displacementField}</> : null}
                {powerField}{colorField}
              </div>
            </div>
            {form.customerId ? <div className="ik-extra-group">
              <h3>Клиент в заказе</h3>
              <div className="registration-fields two-cols manager-fields">{nameField}{phoneField}</div>
            </div> : null}
            {/* Скан уже в карточке — загружать нечего; «со слов» у машины без
                документа можно подтвердить и здесь. */}
            {form.vehicleId && selectedVehicleRecord?.documentStatus !== "file" ? <div className="ik-extra-group">
              <h3>Техпаспорт этой машины</h3>
              {passportBlock}
              {!document && selectedVehicleRecord?.documentStatus === "none" && documentModeBlock}
            </div> : null}
            <div className="ik-extra-group">
              <h3>Клиент от СТО</h3>
              {workshopBlock}
            </div>
            <div className="ik-extra-group" id="intake-ravenol-mod">
              <h3>Модификация по каталогу</h3>
              {ravenolPickerBlock}
            </div>
            {form.customerId || selectedVehicleRecord ? <div className="ik-extra-group">
              <h3>Клиент и машина</h3>
              <div className="ik-extra-actions">
                {form.customerId ? <>
                  <span className="field-hint">{customerHasApp ? "У клиента установлено приложение NNN Service" : "Клиент ещё не регистрировался в приложении"}</span>
                  <button type="button" className="link-reissue" title="Клиент сменил номер или в имени опечатка" onClick={() => void editContact()}><Pencil size={13} /> телефон и имя в карточке</button>
                  <button type="button" className="link-reissue" title="Отправить клиенту одноразовую ссылку на создание кабинета" disabled={inviteBusy} onClick={() => void inviteToCabinet()}>{inviteBusy ? <LoaderCircle className="spin" size={13} /> : <Send size={13} />} {customerHasApp ? "новое приглашение в кабинет" : "пригласить в кабинет"}</button>
                  {customerHasApp && <button type="button" className="link-reissue" onClick={() => void resetClientPassword()}><KeyRound size={13} /> логин и пароль приложения</button>}
                </> : null}
                {selectedVehicleRecord ? <>
                  <button type="button" className="link-reissue" title="Перевыпустить личную ссылку клиента (старая перестанет работать)" onClick={() => void reissueClientLink(selectedVehicleRecord)}><RefreshCw size={13} /> новая ссылка клиента</button>
                  <button type="button" className="link-reissue" title="Передать машину другому клиенту (продажа)" onClick={() => void transferVehicle(selectedVehicleRecord)}><ArrowRightLeft size={13} /> передать машину</button>
                  <button type="button" className="link-reissue" title="Механик ошибся разрядом — исправить пробег" onClick={() => void correctMileage(selectedVehicleRecord)}><Gauge size={13} /> исправить пробег в карточке</button>
                </> : null}
              </div>
            </div> : null}
            <button type="button" className="ik-more" aria-controls="intake-car-more" onClick={() => setCarMoreOpen(false)}>Свернуть</button>
          </div>}

          {/* Новая машина: то, без чего заказ не оформить, — на виду. Подборщик
              RAVENOL (главный выбор машины) — одной кнопкой в тёмной карточке
              выше: вторая такая же лаймовая кнопка здесь шла через пару строк
              от первой и только шумела. Здесь — скан техпаспорта: он сам
              заполнит поля. */}
          {!form.vehicleId && <IntakeSection id="intake-new-car" className="ik-newcar" title={form.customerId && vehicles.length ? "Другая машина клиента" : "Данные машины"} note="VIN или госномер, марка и модель — остальное по желанию">
            {passportBlock}
            {!document && documentModeBlock}
            <div className="registration-fields two-cols manager-fields">
              {/* Объём — рядом с годом: подсказка ниже просит спросить его у
                  клиента без документов, а под «Ещё» поле никто не находил. */}
              {vinField}{plateField}{yearField}{makeField}{modelField}{displacementField}
            </div>
            {podborYearsHint && <small className="field-hint">Модификация по каталогу выпускалась <strong>{podborYearsHint}</strong> — год этой машины впишите по техпаспорту; сами мы его не подставляем.</small>}
            {vinSelfSufficient && (!form.make || !form.model) && <small className="field-hint">Марку, модель, год и двигатель достанем из VIN — заполнять их заранее не нужно.</small>}
            {/*
              Клиент без документов — обычное дело, а менеджер не обязан
              разбираться в поколениях кузова. Три вопроса закрывают подбор.
            */}
            {!vinSelfSufficient && !form.vin && <small className="field-hint">Клиент без документов? Спросите три вещи: <strong>год выпуска</strong>, <strong>объём двигателя</strong> (1.6, 2.0) и <strong>коробку</strong> — автомат или механика. По ним подбор сузится сам.</small>}
          </IntakeSection>}


          {vehicleLookupNotice && <div className="fluid-caution" role="status"><AlertTriangle size={17} />{vehicleLookupNotice}</div>}
          {knownVehicleMatch && <div className="intake-blockers">
            <Info size={15} />
            <span>Машина {knownVehicleMatch.plate || knownVehicleMatch.vin} уже в карточке клиента — выберите её, иначе история замен раздвоится.</span>
            <button type="button" className="refresh-button" onClick={() => chooseVehicle(knownVehicleMatch)}>Выбрать её · {knownVehicleMatch.plate}</button>
          </div>}
          {/*
            Общая ошибка (сорвался подбор, отказ оформления) стоит в полосе
            итога — она всегда на экране — и в «Оплате» рядом с тем, что с ней
            делать. Третья копия здесь показывала то же самое дважды.
          */}
        </div>

        {/*
          Карточка RAVENOL — справа, липкая: все узлы, объёмы, интервалы,
          рекомендованные масла. Только информация; тап по объёму подставляет
          литраж заказанного узла. На узком экране — свёрнутый блок над
          «Что делаем», чтобы не отодвигать выбор масла.
        */}
        <div className="ik-aside" data-open={ravenolPanelOpen ? "true" : "false"}>
          <button type="button" className="ik-aside-toggle" aria-expanded={ravenolPanelOpen} aria-controls="intake-ravenol" onClick={() => setRavenolPanelOpen((open) => !open)}>
            <span className="ik-eyebrow">Подбор NNN Service</span>
            <strong>{ravenolBusy && !ravenolCard ? "ищет модификацию…" : ravenolCardLoading && !ravenolCard ? "карточка загружается…" : ravenolCard ? ravenolCard.title : ravenolKnown ? "модификация не выбрана" : "появится после подбора"}</strong>
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          <div className="ik-aside-body" id="intake-ravenol">
            {/* Карточки нет — одна понятная фраза вместо «не нашёл модификацию»
                рядом с «не отвечает»: заметка RAVENOL сама говорит, что случилось. */}
            {ravenolCard || ravenolBusy || ravenolCardLoading
              ? <RavenolCardPanel card={ravenolCard} loading={(ravenolBusy || ravenolCardLoading) && !ravenolCard} onUseLitres={applyRavenolLitres} litresKinds={ravenolLitresKinds} showImage={false} />
              : <aside className="ik-rv" aria-label="Подбор NNN Service — информация">
                <header className="ik-rv-head"><span className="ik-eyebrow">Подбор NNN Service · информация</span></header>
                <p className="ik-rv-empty" role="status">{scrubBrand(ravenolNotice) || (ravenolKnown
                  ? "Каталог не определил модификацию — выбирайте масло по своему опыту."
                  : "Появится, когда машина известна: VIN, машина из карточки или марка с моделью. Это подсказка — масло и литраж решает менеджер.")}</p>
              </aside>}
            {/* RAVENOL — справка: его заметка своя и не красная. Карточка из
                подборщика говорит о себе сама: фоновый Oil Finder тем временем
                ищет ту же машину по-своему, и его «выберите модификацию в
                списке» рядом с уже выбранной модификацией только путает. */}
            {ravenolCard && (podborActive
              ? <p className="ik-note" role="status"><Check size={14} aria-hidden="true" /> Модификация выбрана в каталоге NNN Service: {podborPick?.label}. Это справка — масло и литраж решаете вы.</p>
              : ravenolNotice && <p className="ik-note" role="status"><Info size={14} aria-hidden="true" /> {scrubBrand(ravenolNotice)}</p>)}
            {!podborActive && ravenolCandidates.length > 0 && (manualModificationOpen || !ravenolTypeId) && <button type="button" className="ik-more" onClick={openRavenolModification}>Выбрать модификацию</button>}
            {/* Главная кнопка подборщика — в тёмной карточке машины. Здесь —
                только «другая модификация» рядом с уже выбранной карточкой:
                колонка липкая, и до карточки машины листать не нужно. */}
            {podborActive && <button type="button" className="ik-more" onClick={() => setPodborOpen(true)}>Другая модификация в каталоге NNN Service</button>}
          </div>
        </div>

        <div className="ik-main">
          <IntakeSection id="intake-service" title="Что делаем" note="тап — включить / выключить">
            <JobChips items={jobChips} onToggle={toggleJob} />
            {isElectric && <div className="ev-service-panel">
              <Zap size={18} />
              <div>
                <strong>Подбор считает машину электромобилем — по умолчанию «Только фильтры»</strong>
                <span>Это подсказка, не запрет. Есть ДВС (гибрид, увеличитель запаса хода вроде BMW i3 REx) — включите «Масло двигателя»; меняете масло редуктора — «Масло коробки».</span>
              </div>
            </div>}
            {scope === "filters" && !isElectric && <p className="ik-note"><Wind size={14} aria-hidden="true" /> Заказ без масла: механик получит только отмеченные фильтры и работы. Сумма — за работу и детали.</p>}
            {/* Отмеченная работа раскрывает свою строку: цена работы, деталь
                или жидкость со склада. Механик получит готовый список в
                задании — список идёт от кассы, а не от памяти. */}
            {selectedServices.length > 0 && <ul className="ik-extras" aria-label="Отмеченные работы: цена, деталь, жидкость">
              {selectedServices.map((service) => {
                const isFilter = service.group === "filter";
                const { wanted, matched } = isFilter ? partOptionsFor(service.id) : { wanted: [], matched: [] };
                return <li className="ik-extra" key={service.id}>
                  <div className="ik-extra-head">
                    <strong>{service.label}</strong>
                    {/* Цена работы — из прайса владельца; карандаш правит её только для этого заказа. */}
                    <button type="button" className={`extra-service-price${extraServicePriceOverride[service.id] !== undefined ? " is-edited" : ""}${servicePriceTiyn(service.id) > 0 ? "" : " is-empty"}`}
                      title={servicePriceTiyn(service.id) > 0 ? "Цена работы по прайсу — нажмите, чтобы поправить для этого заказа" : "Цена работы не задана — владелец задаёт прайс в кабинете; здесь можно вписать для этого заказа"}
                      onClick={() => void editServicePrice(service.id, service.label)}>
                      <Pencil size={11} /> {servicePriceTiyn(service.id) > 0 ? `работа ${formatMoney(servicePriceTiyn(service.id))}${extraServicePriceOverride[service.id] !== undefined ? " · своя" : ""}` : "цена?"}
                    </button>
                  </div>
                  {/* Деталь под фильтр: подобранное и лежащее на складе — первым,
                      остальной склад фильтров — на случай кросса. Без списания —
                      когда клиент со своим или деталь докупают. */}
                  {isFilter && <div className="extra-service-part">
                    <PartPicker label={`${service.label}: деталь со склада`} value={extraParts[service.id]}
                      matched={matched} catalog={partMatches?.catalog ?? []} kind={FILTER_SERVICE_CATEGORY[service.id]}
                      onChange={(id) => setExtraParts((current) => {
                        const next = { ...current };
                        if (id) next[service.id] = id; else delete next[service.id];
                        return next;
                      })} />
                    <small>{wanted.length === 0
                      ? "Подбор артикул не нашёл — выберите деталь со склада или оформите без списания"
                      : matched.length === 0
                        ? `Подобрано: ${wanted.join(", ")} — на складе нет`
                        : `Подобрано: ${wanted.join(", ")} · на складе ${matched.length === 1 ? "есть" : `${matched.length} варианта`}`}</small>
                  </div>}
                  {/* Жидкость под замену антифриза / тормозной / ГУР: канистра со склада
                      и литры. Списывается при оплате, как фильтр; без выбора — клиент со своей. */}
                  {service.fluidCategory && <FluidServicePick service={service} fluids={fluids} pick={extraFluids[service.id]}
                    onChange={(pick) => setExtraFluids((current) => {
                      const next = { ...current };
                      if (pick) next[service.id] = pick; else delete next[service.id];
                      return next;
                    })} />}
                </li>;
              })}
            </ul>}
            <small className="field-hint">Отмеченное уйдёт механику в задание и клиенту в историю; деталь и жидкость со склада списываются при оплате. Цена работы — из прайса владельца (кабинет → Настройки → Прайс работ). Передумает на посту — «Добавить услугу» в очереди.</small>
          </IntakeSection>

          {engineOn && <IntakeSection id="intake-engine-oil" title="Масло двигателя"
            note={products.length
              ? <button type="button" className="ik-link-button" onClick={() => setOilCatalogOpen("engine")}>Картотека по производителям</button>
              : <button type="button" className="ik-link-button" onClick={reloadCatalog}>Загрузить каталог заново</button>}>
            <OilChoiceList items={engineOilItems} selectedId={oilRowSelected(engineProductId, engineContainerKind)} onSelect={(id) => chooseOilRow("engine", id)}
              requirementText={oilHintText("engine")} label="Масло двигателя" emptyText={catalogEmptyText} />
            {mileageNotice && <p className="ik-note" role="status"><Gauge size={14} aria-hidden="true" /> {mileageNotice}</p>}
            <div className="ik-oil-foot" onBlur={() => settleLitres("engine")}>
              <LitresInput id="intake-engine-litres" value={litresText("engine", engineVolumeMl)} onChange={(text) => typeLitres("engine", text)} presets={litresPresets("engine")} />
              {engineProduct && <SegmentedChoice label="Откуда льём в двигатель" options={containerOptions(engineProduct)} value={engineContainerKind} onChange={(key) => setEngineContainerKind(key === "canister" ? "canister" : "drum")} />}
            </div>
            {canisterPicker("engine", engineCanisters)}
            {oilStockNote(engineProduct)}
          </IntakeSection>}

          <IntakeSection id="intake-filters" title="Фильтры" note={lookup ? "фото из каталога · тап — меняем / не меняем" : undefined}>
            {!lookup ? <p className="ik-empty">{busy ? "Подбираем фильтры…" : "Фильтры появятся после подбора по VIN или по марке и модели. Отметить замену можно и сейчас — чипами выше."}</p> : <>
              {lookup.assembly && (lookup.assembly.country === "Казахстан"
                ? <div className="assembly-note" role="status"><Factory size={17} /><span>{lookup.assembly.note}</span></div>
                : <div className="fluid-caution" role="status"><AlertTriangle size={17} />{lookup.assembly.note}</div>)}
              {lookup.chinaModel?.status === "choose" && chinaEnginePick}
              {lookup.applicationSelection?.confidence === "insufficient" && lookup.applicationSelection.considered > 1 && <div className="fluid-caution"><AlertTriangle size={17} />{lookup.applicationSelection.reason}. CRM не смешала артикулы разных моторов.</div>}
              <FilterGrid serviceFilters={lookup.serviceFilters} oilFilters={lookup.oilFilters} notes={lookup.serviceFilterNotes}
                selectedServiceIds={extraServiceIds} onToggle={toggleExtraService} sourceName={shortCatalogName}
                stockFor={(serviceId) => ({ matched: partOptionsFor(serviceId).matched, chosen: extraServiceIds.includes(serviceId) ? partById(extraParts[serviceId]) : undefined })} />
              {/* Каталоги не знают машину (китайская сборка, редкий мотор) — номер
                  со снятого фильтра находит артикул SCT по OEM или кроссу. */}
              <div className="filter-by-number">
                <label><span>Не подобралось? Номер со снятого фильтра — OEM или любой бренд</span>
                  <input value={filterNumber} onChange={(event) => setFilterNumber(event.target.value)} placeholder="26300-35505, W 811/80, C-28110…" maxLength={40}
                    onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void findFilterByNumber(); } }} /></label>
                <button type="button" className="ghost-button" disabled={filterNumberBusy || filterNumber.trim().length < 3} onClick={() => void findFilterByNumber()}>
                  {filterNumberBusy ? <LoaderCircle className="spin" size={14} /> : <PackageSearch size={14} />} Найти в SCT
                </button>
                {filterNumberNotice && <small>{filterNumberNotice}</small>}
              </div>
            </>}
          </IntakeSection>

          {transmissionOn && <IntakeSection id="intake-gearbox" title={transmissionRowTitle}
            note={products.length
              ? <button type="button" className="ik-link-button" onClick={() => setOilCatalogOpen("transmission")}>Картотека по производителям</button>
              : <button type="button" className="ik-link-button" onClick={reloadCatalog}>Загрузить каталог заново</button>}>
            {/* Какая коробка — из подбора и RAVENOL; «другая» — масло и литраж
                на выбор сервиса, заказ это не держит. */}
            {transmissionSpecs.length > 0 ? <div className="ik-gearbox-variants" role="group" aria-label="Какая коробка у машины">
              {transmissionSpecs.map((spec, index) => <button type="button" key={`${spec.variantCode ?? ""}-${index}`} className="ik-preset" aria-pressed={transmissionSpecIndex === index} onClick={() => chooseTransmission(String(index))}>
                {spec.transmissionType === "manual" ? "МКПП" : /\bCVT\b/i.test(spec.component) ? "CVT" : "АКПП"} · {spec.variantCode || spec.component}{spec.viscosity ? ` · ${spec.viscosity}` : ""}{spec.capacity ? ` · ${spec.capacity}` : ""}
              </button>)}
              <button type="button" className="ik-preset" aria-pressed={transmissionSpecIndex < 0} onClick={() => chooseTransmission("")}>Другая / не знаю</button>
            </div> : lookup ? <p className="ik-note"><Info size={14} aria-hidden="true" /> Подбор эту коробку не знает — масло и литраж выберите сами.</p> : null}
            {selectedTransmissionSpec && requiresManualServiceVolume(selectedTransmissionSpec) && <p className="ik-note"><Info size={14} aria-hidden="true" /> В справочнике общий диапазон или сухой объём {selectedTransmissionSpec.capacity}. Для частичной замены впишите свой литраж — любой.</p>}
            <OilChoiceList items={transmissionOilItems} selectedId={oilRowSelected(transmissionProductId, transmissionContainerKind)} onSelect={(id) => chooseOilRow("transmission", id)}
              requirementText={oilHintText("transmission")} label={`Масло: ${transmissionRowTitle.toLowerCase()}`} emptyText={catalogEmptyText} />
            <div className="ik-oil-foot" onBlur={() => settleLitres("transmission")}>
              <LitresInput id="intake-transmission-litres" value={litresText("transmission", transmissionVolumeMl)} onChange={(text) => typeLitres("transmission", text)} presets={litresPresets("transmission")} />
              {transmissionProduct && <SegmentedChoice label="Откуда льём в коробку" options={containerOptions(transmissionProduct)} value={transmissionContainerKind} onChange={(key) => setTransmissionContainerKind(key === "canister" ? "canister" : "drum")} />}
            </div>
            {canisterPicker("transmission", transmissionCanisters)}
            {oilStockNote(transmissionProduct)}
          </IntakeSection>}

          {/* Всё, что подбор знает сверх главного: источник требования, совет
              по большому пробегу, второе мнение ИИ, какие каталоги проверены.
              Данные на месте — просто не на главном пути. */}
          {lookup && <LookupDetails oilSpecifications={lookup.oilSpecifications} oilDisclaimer={oilDisclaimer}
            highMileageAdvice={highMileageAdvice} highMileageMatches={highMileageMatches} mileageKm={Number(form.initialMileageKm) || 0}
            aspiration={engineAspiration?.aspiration} aiOpinion={lookup.aiOpinion} onAdoptAiFilter={adoptAiFilter} filterSources={lookup.sources?.filters}
            chinaEnginePick={lookup.chinaModel?.status !== "choose" ? chinaEnginePick : null} />}

          {/* Кому отдать машину — вместо QR (08.10.2026): менеджер выбирает
              механика сам, механику телефон доставать не нужно. На смене —
              первыми; один на смене подставляется сам. */}
          {mechanics.length > 0 && <IntakeSection id="intake-mechanic" title="Кто делает"
            note={intakeMechanic ? `задание у ${intakeMechanic.name}` : "можно назначить потом в очереди"}>
            <div className="ik-gearbox-variants" role="group" aria-label="Механик заказа">
              {mechanics.map((mechanic) => <button type="button" key={mechanic.id} className="ik-preset" aria-pressed={intakeMechanic?.id === mechanic.id}
                onClick={() => setIntakeMechanicId(mechanic.id)}>
                {mechanic.name}{mechanic.onShift ? " · на смене" : " · не на смене"}{mechanic.activeJobs > 0 ? ` · в работе ${mechanic.activeJobs}` : ""}
              </button>)}
              <button type="button" className="ik-preset" aria-pressed={!intakeMechanic} onClick={() => setIntakeMechanicId(-1)}>Назначу позже</button>
            </div>
          </IntakeSection>}

          {/* Оплата — компактно над полосой итога: способ оплаты и итог уже в
              полосе, здесь сумма (её можно поправить), примечание, гарантия и
              всё, о чём сервер попросил при оформлении. */}
          <section className="ik-section ik-pay" id="intake-payment" aria-labelledby="intake-payment-title">
            <div className="ik-section-head"><h2 id="intake-payment-title">Оплата</h2><span>способ оплаты и итог — в полосе внизу</span></div>
            <div className="ik-pay-row">
              <label className="ik-pay-amount"><span className="ik-eyebrow">Сумма, ₸</span><input type="number" min="0" inputMode="numeric" value={effectiveAmountKzt || (zeroAmountAllowed ? 0 : "")} onChange={(event) => { setAmountEditedByHand(true); setAmountKzt(Number(event.target.value)); }} required={!zeroAmountAllowed} /></label>
              {(oilCostTiyn > 0 || partsCostTiyn > 0 || fluidsCostTiyn > 0 || laborCostTiyn > 0) && <small className={effectiveAmountKzt < Math.round(clientOilCostTiyn / 100) ? "field-hint danger" : "field-hint"}>{[
                clientOilCostTiyn > 0 ? `масло ${Math.round(clientOilCostTiyn / 100).toLocaleString("ru-KZ")} ₸${workshopPricing ? (workshopMarkupPercent && workshopMarkupPercent > 0 ? ` (клиент СТО — опт с наценкой ${workshopMarkupPercent} %)` : " (клиент СТО — по закупке, без маржи)") : engineMarkupProduct?.priceBasis === "markup" && engineMarkupProduct.appliedMarkupPercent !== null && engineMarkupProduct.appliedMarkupPercent !== undefined ? ` (наценка ${engineMarkupProduct.appliedMarkupPercent} %)` : ""}` : "",
                partsCostTiyn > 0 ? `фильтры ${Math.round(partsCostTiyn / 100).toLocaleString("ru-KZ")} ₸` : "",
                fluidsCostTiyn > 0 ? `жидкости ${Math.round(fluidsCostTiyn / 100).toLocaleString("ru-KZ")} ₸` : "",
                laborCostTiyn > 0 ? `работы ${Math.round(laborCostTiyn / 100).toLocaleString("ru-KZ")} ₸` : "",
              ].filter(Boolean).join(" + ")} = {suggestedAmountKzt.toLocaleString("ru-KZ")} ₸{effectiveAmountKzt < Math.round(clientOilCostTiyn / 100) ? " — сумма ниже цены масла" : ""}{oilPaidByWorkshop && oilCostTiyn > 0 ? ` · масло ${Math.round(oilCostTiyn / 100).toLocaleString("ru-KZ")} ₸ — в долг СТО «${workshopName}», с клиента не берём` : ""}</small>}
            </div>
            {/* Гарантия — по клику: рядом с оплатой поле принимали за VIN, и
                приёмка падала «работа JTEBU… не найдена». */}
            <details className="ik-pay-more" open={payMoreOpen || Boolean(warrantyForJobCode.trim() || paymentReference.trim())} onToggle={(event) => setPayMoreOpen(event.currentTarget.open)}>
              <summary>Оплата подробнее — примечание, переделка по гарантии</summary>
              <div className="registration-fields two-cols manager-fields">
                <label><span>Номер / примечание к оплате</span><input value={paymentReference} onChange={(event) => setPaymentReference(event.target.value)} placeholder="Необязательно" /></label>
                <label><span>Переделка по гарантии — код исходной работы (не VIN)</span><input value={warrantyForJobCode} onChange={(event) => setWarrantyForJobCode(event.target.value.toUpperCase())} placeholder="Например: NNN-MTJ6LQN5" maxLength={40} /><small>Код начинается с NNN- и напечатан на бланке прошлой замены. Механику вторая ставка не идёт, масло списывается как потеря сервиса, а не как продажа.</small></label>
              </div>
            </details>
            {(priceOverrideNeeded || (clientOilCostTiyn > 0 && effectiveAmountKzt > 0 && effectiveAmountKzt < Math.round(clientOilCostTiyn / 100))) && !warrantyForJobCode.trim() && <label className="manager-volume-override"><span>Почему сумма ниже нашей цены на масло</span><input value={priceOverrideReason} onChange={(event) => setPriceOverrideReason(event.target.value)} placeholder="Например: акция для постоянного клиента, договорённость владельца" maxLength={300} /><small>Причина уходит в журнал заказа — владелец увидит скидку и её основание.</small></label>}
            {/* Старый сервер отвечал 409 на литраж, расходящийся со справочником в
                разы. Теперь это предупреждение; если такой ответ всё же придёт —
                показываем текст и цифру справочника, причина необязательна. */}
            {volumeConflicts.length > 0 && <div className="fluid-caution" style={{ display: "block" }}>
              <strong style={{ display: "block", marginBottom: 6 }}><AlertTriangle size={16} /> Литраж сильно отличается от справочника — проверьте разряд</strong>
              {volumeConflicts.map((conflict) => <p key={conflict} style={{ margin: "0 0 6px" }}>{conflict}</p>)}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "8px 0" }}>
                {volumeConflictDetails.filter((detail) => Number(detail.referenceVolumeMl) > 0).map((detail) => (
                  <button key={detail.system} type="button" className="ghost-button" onClick={() => {
                    setVolumeByHand(detail.system, Number(detail.referenceVolumeMl));
                    setVolumeConflicts([]); setVolumeConflictDetails([]); setError("");
                  }}>Взять из справочника: {detail.system === "engine" ? "двигатель" : "коробка"} {(Number(detail.referenceVolumeMl) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л</button>
                ))}
              </div>
              <label className="manager-volume-override" style={{ marginTop: 0 }}><span>Почему столько — необязательно</span>
                <input id="intake-volume-reason" value={volumeOverrideReason} onChange={(event) => setVolumeOverrideReason(event.target.value)} placeholder="Например: мотор после капремонта, объём по факту слива" maxLength={300} />
                <small>Цифра ваша — заказ оформится и без причины; если написали, она уйдёт в журнал.</small></label>
            </div>}
            {similarVehicles.length > 0 && (
              <div className="warning-box" role="alert">
                <AlertTriangle size={18} />
                <div>
                  <strong>Возможно, эта машина уже заведена</strong>
                  {similarVehicles.map((vehicle) => (
                    <small key={vehicle.id}>
                      {vehicle.plate} · {vehicle.vin}
                      {vehicle.reason === "plate" ? " — тот же госномер" : ` — VIN отличается на ${vehicle.distance} знак${vehicle.distance === 1 ? "" : "а"}`}
                    </small>
                  ))}
                  <small>Сверьте VIN по техпаспорту. Если это та же машина — найдите её по госномеру в поиске клиента и выберите в карточке. Если правда другая — нажмите ещё раз, запись создастся.</small>
                </div>
              </div>
            )}
            {conflictVehicle && <div className="warning-box" role="alert">
              <AlertTriangle size={18} />
              <div>
                <strong>Машина {conflictVehicle.plate || conflictVehicle.vin} записана на {conflictVehicle.ownerName || "другого клиента"} {conflictVehicle.ownerPhoneMasked}{conflictVehicle.ownerWorkshopName ? ` (клиент СТО «${conflictVehicle.ownerWorkshopName}»)` : ""}</strong>
                <small>Тот же человек с новым номером — обновите телефон в его карточке, машина и история останутся при нём. Машина сменила владельца — переоформите на {form.name || "нового владельца"}: история замен останется у машины, напоминания прежнего снимутся.</small>
                <div className="stock-chips" style={{ marginTop: 6 }}>
                  {(!form.customerId || form.customerId === conflictVehicle.ownerCustomerId)
                    ? <button type="button" className="refresh-button" disabled={busy || registerBusy} onClick={() => void resolveConflictSamePerson()}>Тот же человек — обновить телефон</button>
                    : <small>У приехавшего уже своя карточка: если это один человек — объедините дубли у владельца («Дубли клиентов»).</small>}
                  <button type="button" className="refresh-button is-danger" disabled={busy || registerBusy} onClick={() => void resolveConflictTransfer()}>Сменил владельца — переоформить на {form.name || "клиента"}</button>
                </div>
              </div>
            </div>}
            {error && <div className="error-box" role="alert"><AlertTriangle size={17} /> {scrubBrand(error)}</div>}
            {/* Клиент СТО: масло залили на СТО, заказа у нас нет — записываем клиента и машину, чтобы напоминание об обкатке ушло и человек не потерялся. */}
            {(breakIn || (workshopId && !form.vehicleId)) && <div className="intake-blockers is-hint">
              <Info size={15} />
              <span>{form.vehicleId ? "Обкаточное масло залито на СТО, заказа у нас нет? Запишите обкатку на эту машину без оплаты — напоминание уйдёт клиенту в WhatsApp." : "Масло залито на СТО, заказа у нас нет? Запишите клиента и машину без оплаты — напоминание об обкатке уйдёт ему в WhatsApp, а при приезде карточка уже будет."}</span>
              <button type="button" className="refresh-button" disabled={registerBusy || busy || !canRegisterWithoutOrder}
                title={canRegisterWithoutOrder ? "Клиент и машина без заказа и оплаты" : knownVehicleMatch ? `Машина ${knownVehicleMatch.plate} уже в карточке — нажмите «выбрать её» и запишите обкатку на неё` : "Нужны ФИО, телефон, VIN или госномер, марка, модель и пробег"}
                onClick={() => void registerWithoutOrder()}>{registerBusy ? "Записываем…" : form.vehicleId ? "Записать обкатку без заказа" : "Записать без заказа · клиент СТО"}</button>
            </div>}
            {!submitting && intakeHints.length > 0 && <div className="intake-blockers is-hint">
              <Info size={15} />
              <span>{intakeHints.join(" · ")}.</span>
            </div>}
            {!form.vin.trim() && vehicleIdentified && <div className="intake-blockers is-hint">
              <Info size={15} />
              <span>VIN не указан — машина будет записана по госномеру {form.plate.trim().toUpperCase()}. Когда появится техпаспорт, впишите VIN в карточке автомобиля.</span>
            </div>}
            {newVehicleForCustomer && <div className="intake-blockers is-hint">
              <Info size={15} />
              <span>Новая машина для {form.name || "клиента"}: {form.make} {form.model} добавится в карточку к {vehicles.length === 1 ? "уже записанной" : `${vehicles.length} записанным`}.</span>
            </div>}
          </section>
        </div>
      </div>

      <RavenolVehiclePicker open={podborOpen} onClose={() => setPodborOpen(false)} onPick={pickVehicleFromPodbor} initialQuery={podborInitialQuery} />
      {/* Картотека по производителям — прежнее окно выбора масла, для тех, кто
          привык искать по бренду. Выбор тот же: весь каталог, любое масло. */}
      <OilPickerModal open={oilCatalogOpen !== null} onClose={() => setOilCatalogOpen(null)}
        onPick={(id) => chooseCatalogProduct(oilCatalogOpen ?? "engine", id)}
        choices={oilPickerChoices} confirmedIds={confirmedProductIdsFor(oilCatalogOpen ?? "engine")}
        requiredViscosity={oilRequirementNote(oilCatalogOpen ?? "engine")?.viscosity ?? ""}
        advisedViscosities={oilCatalogOpen === "engine" ? engineAdvisedViscosities : undefined}
        title={oilCatalogOpen === "transmission" ? transmissionRowTitle : "Масло двигателя"} onReloadCatalog={reloadCatalog} />
      <datalist id="manager-brand-options">{SUPPORTED_BRANDS.map((brand) => <option key={brand} value={brand} />)}</datalist>
      <datalist id="manager-model-options">{[...new Map(catalogModels.map((model) => [model.label, model])).values()].map((model) => <option key={model.label} value={model.base}>{model.label}</option>)}</datalist>
      {/*
        Кнопка не сереет молча: над ней сказано, чего не хватает. За стойкой
        серая кнопка без объяснений читается как «CRM сломалась».
      */}
      {/*
        Масло для СТО без цены — рядом с «Создать заказ»: менеджер отмечает
        это последним шагом. Цену выбивает сам, мимо CRM; масло спишется со
        склада и попадёт в отчёт «СТО» на складе (сколько и какого масла
        каждому СТО за день, неделю, месяц).
      */}
      <div className="ik-sto-row" role="group" aria-label="Масло для СТО без цены">
        <label className="ik-sto-toggle">
          <input type="checkbox" checked={stoNoCharge} disabled={workshops.length === 0}
            onChange={(event) => {
              if (event.target.checked) {
                const preset = (!form.customerId && workshopId)
                  || String(workshops.find((buyer) => buyer.name === customerWorkshopName)?.id ?? "")
                  || String(workshops[0]?.id ?? "");
                setStoNoChargeWorkshopId(preset);
                setOilOnWorkshopAccount(false);
              } else setStoNoChargeWorkshopId("");
              setAmountEditedByHand(false); setAmountKzt(0);
            }} />
          <span><strong>СТО — масло без цены</strong>
            <small>{workshops.length === 0
              ? "СТО-партнёры заводятся на складе → «Оптовики»; список пока пуст"
              : "Заказ без оплаты — 0 ₸, цену выбиваете сами. Масло спишется со склада и попадёт в отчёт «СТО» на складе."}</small></span>
        </label>
        {stoNoCharge && <>
          <label className="ik-sto-select"><span className="ik-eyebrow">Какое СТО</span>
            <select value={stoNoChargeWorkshopId} onChange={(event) => setStoNoChargeWorkshopId(event.target.value)}>
              {workshops.map((buyer) => <option key={buyer.id} value={String(buyer.id)}>{buyer.name}</option>)}
            </select>
          </label>
          <label className="ik-sto-toggle ik-sto-breakin">
            <input type="checkbox" checked={breakIn} onChange={(event) => setBreakIn(event.target.checked)} />
            <span><strong>Обкаточное</strong><small>первая замена через 1 000 км</small></span>
          </label>
        </>}
      </div>
      <IntakeTotalsBar lines={totalLines} totalText={formatMoney(effectiveAmountKzt * 100)} payments={PAYMENT_CHOICES}
        payment={paymentMethod} onPayment={(key) => { if (key === "kaspi" || key === "cash" || key === "card") setPaymentMethod(key); }}
        submitLabel={submitting ? "Создаём задание…" : "Создать заказ"} submitDisabled={!canSubmitOrder} missing={submitMissing} busy={submitting}
        error={submitting ? "" : scrubBrand(error)} />
    </form>
  </main>;
}

/** Есть что лить: бочка с остатком или канистры — при равной близости к требованию такое масло выше в списке. */
const stockedOil = (product: Product) => Boolean(product.containerId && (product.remainingMl ?? 0) > 0) || (product.canisters ?? 0) > 0;

const pluralCanisters = (count: number) => {
  const tail = count % 10;
  if (count % 100 >= 11 && count % 100 <= 14) return "канистр";
  if (tail === 1) return "канистра";
  if (tail >= 2 && tail <= 4) return "канистры";
  return "канистр";
};

/** «· ещё 2 запечатанных · канистр: 5» — что лежит на складе помимо автобочки. */
function describeStockRest(product: Product) {
  const parts: string[] = [];
  const sealedRest = (product.sealedDrums ?? 0) - (product.containerStatus === "sealed" ? 1 : 0);
  const openRest = (product.openDrums ?? 0) - (product.containerStatus === "open" ? 1 : 0);
  if (openRest > 0) parts.push(`ещё открытых: ${openRest}`);
  if (sealedRest > 0) parts.push(`запечатанных: ${sealedRest}`);
  if ((product.canisters ?? 0) > 0) parts.push(`канистр: ${product.canisters}`);
  return parts.length ? ` · ${parts.join(" · ")}` : "";
}
