"use client";

import { orderFilters } from "@/lib/filter-order";
import { formatLiters, formatMoney } from "@/lib/format";
import { useActionDialog } from "@/components/action-dialog";
import { MyShiftCard } from "@/components/mechanic-shift-card";
import { oilApprovalWarning } from "@/lib/oil-approvals";
import { displayNote, displaySourceUrl, displaySpecification } from "@/lib/display-source";
import { AlertTriangle, ArrowRight, Camera, Check, CircleGauge, Cylinder, ExternalLink, ImageUp, ListPlus, LoaderCircle, PackageSearch, Pencil, QrCode, ScanLine, ShieldCheck, Wrench } from "lucide-react";
import { fetchWithTimeout, describeRequestError } from "@/lib/http-timeout";
import { INSPECTION_ITEMS, INSPECTION_STATE_LABEL, type InspectionState } from "@/lib/inspection-checklist";
import type QrScannerType from "qr-scanner";
import { useEffect, useRef, useState } from "react";

const paymentLabels: Record<string, string> = {
  kaspi: "Kaspi QR",
  transfer: "Перевод на карту",
  cash: "Наличные",
  card: "POS-терминал",
  other: "Другое",
};

type AuthorizedOrder = {
  tokenId: number;
  orderId: number;
  mechanicName: string;
  canOverrideVolume: boolean;
  code: string;
  amountTiyn: number;
  paymentMethod: "kaspi" | "transfer" | "cash" | "card" | "other";
  serviceName: string;
  expectedVolumeMl: number;
  mileageKm: number;
  make: string;
  model: string;
  plate: string;
  vin: string;
  color: string;
  productName: string;
  viscosity: string;
  containerCode: string;
  remainingMl: number;
};

type OilFilter = { partNumber: string; url: string; source: string; confidence: "exact" | "catalog" };
type ServiceFilters = Partial<Record<"oil" | "air" | "fuel" | "cabin" | "transmission", OilFilter[]>>;
type FilterNotes = Partial<Record<"oil" | "air" | "fuel" | "cabin" | "transmission", string[]>>;
type ManagerJob = {
  jobId: number;
  code: string;
  serviceScope: "engine" | "transmission" | "both" | "filters";
  mileageKm: number;
  mechanicId: number;
  mechanicName: string;
  canOverrideVolume: boolean;
  previousService?: { servicedAt?: string; mileageKm?: number; mechanicName?: string; productName?: string; viscosity?: string } | null;
  lastVerifiedMileage?: number | null;
  customerName: string;
  amountTiyn: number;
  paymentMethod: "kaspi" | "transfer" | "cash" | "card" | "other";
  make: string;
  model: string;
  plate: string;
  vin: string;
  color: string;
  items: Array<{
    id: number;
    system: "engine" | "transmission";
    variantCode: string;
    expectedVolumeMl: number;
    productName: string;
    viscosity: string;
    approvals: string;
    containerCode: string;
    remainingMl: number;
    selectionSource: string;
    selectionConfidence: "confirmed" | "manual";
    verifiedServerSide: boolean;
    volumeVerified: boolean;
    manualVolumeOverride: boolean;
    verificationWarnings: string[];
    oilFilters: OilFilter[];
    serviceFilters: ServiceFilters;
    serviceFilterNotes?: FilterNotes;
  }>;
  /**
   * Уже закрытые позиции этой работы: механик доделывает вторую половину или
   * менеджер записал первую со стойки. В список к заливке они не попадают —
   * второй раз то же масло не льют, — но видеть их надо.
   */
  completedItems?: Array<{ id: number; system: "engine" | "transmission"; actualVolumeMl: number; productName: string }>;
  /** Подбор фильтров по машине. У работы «только фильтры» это всё её содержимое. */
  serviceFilters?: ServiceFilters;
  /**
   * Пояснения по категориям. Главное здесь — вид фильтра коробки: сменный
   * меняют деталью, у несъёмного промывают сетку или меняют поддон в сборе, а
   * у части агрегатов фильтра нет вовсе. Разобранный поддон — не то место, где
   * это выясняют.
   */
  serviceFilterNotes?: FilterNotes;
  /** Фильтры и работы, которые клиент оплатил у стойки: их назначил менеджер. */
  extraServices?: Array<{ id: string; label: string; group: "filter" | "service"; partSku?: string; fluidName?: string; fluidVolumeMl?: number }>;
};

type OpenedVehicle = {
  id: number;
  vin: string;
  plate: string;
  make: string;
  model: string;
  year: number | null;
  color: string;
  mileageKm: number;
  mileageStatus: string | null;
  mileageSource: string | null;
  customerName: string;
};

/** Масло, которое производитель не подтверждает: механику это надо знать до заливки. */
function unconfirmedOil(name: string) {
  const checked = oilApprovalWarning(name);
  return checked && checked.status === "unconfirmed" ? checked : null;
}

type CatalogProduct = { id: number; name: string; viscosity: string; approvals: string; pricePerLiterTiyn: number };
type ServiceScope = "engine" | "transmission" | "both";
type FluidSpecification = {
  component: string;
  system?: "engine" | "transmission";
  variantCode?: string;
  transmissionType?: "manual" | "automatic";
  viscosity: string;
  approvals: string[];
  capacity: string;
  note: string;
  source: string;
  sourceUrl?: string;
};
type Fitment = { engineCode: string; bodyCode: string; engine: string };

function tokenFromQrValue(scannedValue: string) {
  const trimmed = scannedValue.trim();
  try { return new URL(trimmed).searchParams.get("token") || trimmed; } catch { return trimmed; }
}

/**
 * Черновик открытой работы на телефоне механика.
 *
 * Всё введённое жило только в полях страницы. Телефон уснул и браузер выгрузил
 * вкладку, экран перезагрузили, кончилась двенадцатичасовая сессия — и объёмы,
 * пробег, отметки «не делал» пропадали вместе с открытым заданием: механик шёл
 * искать QR и вводить всё заново. Держим рядом с цифрами и токен: по нему
 * задание открывается само (погашенный QR принимается повторно, пока работа не
 * закрыта), поэтому после возврата механик видит свою работу, а не сканер.
 *
 * Ключ один на телефон: механик ведёт одну работу за раз, а искать нужный
 * jobId после перезагрузки было бы не по чему.
 */
const DRAFT_KEY = "nnn-mechanic-draft";
type MechanicDraft = {
  token: string;
  jobId: number;
  /** Значения полей формы по имени: у «extraService» их несколько. */
  fields: Record<string, string[]>;
  skipped: number[];
};

function readDraft(): MechanicDraft | null {
  // Приватное окно и запрет на данные сайта роняют сам доступ к хранилищу.
  // Черновик — удобство, и ронять из-за него рабочий экран нельзя.
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MechanicDraft>;
    if (typeof parsed?.token !== "string" || !Number.isFinite(Number(parsed?.jobId))) return null;
    return {
      token: parsed.token,
      jobId: Number(parsed.jobId),
      fields: parsed.fields && typeof parsed.fields === "object" ? parsed.fields : {},
      skipped: Array.isArray(parsed.skipped) ? parsed.skipped.map(Number).filter(Number.isFinite) : [],
    };
  } catch {
    return null;
  }
}

function writeDraft(draft: MechanicDraft) {
  try {
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Хранилище недоступно — работаем как раньше, без сохранения.
  }
}

function clearDraft() {
  try {
    window.localStorage.removeItem(DRAFT_KEY);
  } catch {
    // Нечего чистить — хранилище и так не отдалось.
  }
}

export default function MechanicPage() {
  const { confirm: askConfirm } = useActionDialog();
  const [token, setToken] = useState("");
  const [order, setOrder] = useState<AuthorizedOrder | null>(null);
  const [managerJob, setManagerJob] = useState<ManagerJob | null>(null);
  // Работа «только фильтры» закрывается без масла, и следующей замены по
  // километрам у неё нет — сервер честно отдаёт null.
  const [managerJobComplete, setManagerJobComplete] = useState<{
    nextServiceKm: number | null;
    nextService: Array<{ system: "engine" | "transmission"; nextServiceKm: number }>;
    doneCount: number;
    partialMessage?: string;
    // Бланк клиенту уходит уже после того, как работа записана, и его сбой
    // работу не отменяет — сервер отвечает 200 и кладёт причину сюда. Раньше
    // это падение улетало в общий catch и механик видел ошибку; потом ошибку
    // перестали показывать вовсе, и в сервисе никто не узнавал, что карточка
    // клиенту не ушла. Показываем предупреждением на экране закрытия.
    whatsappFailed?: boolean;
  } | null>(null);
  // Позиции, которые механик не делал: не хватило жидкости, агрегат не трогали.
  const [skippedItems, setSkippedItems] = useState<Record<number, boolean>>({});
  /** Чек-лист осмотра: пункт без отметки — не смотрели, в запрос не идёт. */
  const [inspection, setInspection] = useState<Record<string, { state: InspectionState; note: string }>>({});
  const [openedVehicle, setOpenedVehicle] = useState<OpenedVehicle | null>(null);
  const [catalogProducts, setCatalogProducts] = useState<CatalogProduct[]>([]);
  const [fluidSpecifications, setFluidSpecifications] = useState<FluidSpecification[]>([]);
  const [vehicleFilters, setVehicleFilters] = useState<ServiceFilters>({});
  const [vehicleFilterNotes, setVehicleFilterNotes] = useState<FilterNotes>({});
  const [fitment, setFitment] = useState<Fitment | null>(null);
  const [serviceScope, setServiceScope] = useState<ServiceScope>("engine");
  const [transmissionVariant, setTransmissionVariant] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [complete, setComplete] = useState<{ balance: number; nextServiceKm: number } | null>(null);
  // Сессия сотрудника кончилась посреди работы: раньше механик читал сухое
  // «Нужен вход сотрудника» и не имел на экране ни одной ссылки на вход.
  const [sessionExpired, setSessionExpired] = useState(false);
  const consumed = useRef(false);
  const jobFormRef = useRef<HTMLFormElement>(null);
  /** Черновик, который ждёт, когда задание откроется и появится форма. */
  const pendingDraft = useRef<MechanicDraft | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const qrScanner = useRef<QrScannerType | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);

  /** Снимок того, что механик уже ввёл: поля формы плюс отметки «не делал». */
  function saveDraft() {
    if (!managerJob || !token) return;
    const fields: Record<string, string[]> = {};
    const form = jobFormRef.current;
    if (form) {
      for (const [name, value] of new FormData(form).entries()) {
        if (typeof value !== "string") continue;
        (fields[name] ??= []).push(value);
      }
    }
    writeDraft({
      token,
      jobId: managerJob.jobId,
      fields,
      skipped: Object.entries(skippedItems).filter(([, skipped]) => skipped).map(([id]) => Number(id)),
    });
  }

  /**
   * Двенадцатичасовой доступ сотрудника истёк. Механик стоит у машины с
   * заполненной формой, поэтому сначала сохраняем черновик, а потом показываем
   * экран со ссылкой на вход: после него работа и цифры вернутся сами.
   */
  function markSessionExpired() {
    saveDraft();
    setSessionExpired(true);
  }

  /**
   * Отложить открытое задание и вернуться к сканеру. Работа на сервере
   * остаётся открытой и стоит в очереди у менеджера — закрыть её можно у
   * стойки кнопкой «Готово». Черновик чистим, иначе задание всплывало бы снова
   * при каждой загрузке страницы.
   */
  async function leaveManagerJob() {
    if (!(await askConfirm("Задание останется открытым, а введённые цифры сотрутся. Закрыть его можно у стойки — менеджер нажмёт «Готово».", { title: "Отложить задание?", confirmLabel: "Отложить" }))) return;
    clearDraft();
    pendingDraft.current = null;
    setManagerJob(null);
    setSkippedItems({});
    setToken("");
    setError("");
    consumed.current = false;
  }

  function stopCamera() {
    qrScanner.current?.stop();
    qrScanner.current?.destroy();
    qrScanner.current = null;
    setCameraOpen(false);
  }

  async function startCamera() {
    setError("");
    if (!window.isSecureContext) {
      setError("Телефон блокирует камеру на HTTP. Сделайте скриншот QR и загрузите его из галереи ниже либо вставьте код машины.");
      return;
    }
    try {
      setCameraOpen(true);
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      const video = videoRef.current;
      if (!video) throw new Error("Камера не готова");
      const { default: QrScanner } = await import("qr-scanner");
      const scanner = new QrScanner(video, (result) => {
        if (consumed.current) return;
        const value = tokenFromQrValue(result.data);
        setToken(value);
        stopCamera();
        void consume(value);
      }, {
        preferredCamera: "environment",
        returnDetailedScanResult: true,
        highlightScanRegion: true,
        highlightCodeOutline: true,
      });
      qrScanner.current = scanner;
      await scanner.start();
    } catch {
      stopCamera();
      setError("Не удалось открыть камеру. Разрешите доступ или вставьте код машины вручную.");
    }
  }

  async function scanQrImage(file: File | null) {
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const { default: QrScanner } = await import("qr-scanner");
      const result = await QrScanner.scanImage(file, { returnDetailedScanResult: true });
      const value = tokenFromQrValue(typeof result === "string" ? result : result.data);
      setToken(value);
      await consume(value);
    } catch {
      setError("QR на изображении не найден. Сделайте чёткий скриншот и попробуйте ещё раз.");
      consumed.current = false;
    } finally {
      setBusy(false);
    }
  }

  async function consume(value: string, options?: { restoring?: boolean }) {
    if (!value || consumed.current) return;
    consumed.current = true;
    setBusy(true);
    setError("");
    const permanentToken = value.replace(/^NNN:VEHICLE:/i, "").trim();
    const isPermanent = /^NNN:VEHICLE:/i.test(value) || permanentToken.startsWith("car_");
    // Любой исход возвращает кнопку в работу. Раньше сорвавшийся запрос уносил
    // исключение наружу, «Проверить» крутилось навсегда, а механик стоял у
    // машины и не знал, ждать ему или перезагружать страницу.
    try {
      const response = await fetchWithTimeout(isPermanent ? "/api/mechanic/vehicle" : "/api/mechanic/consume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: value }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) {
        markSessionExpired();
        consumed.current = false;
      } else if (!response.ok) {
        // Задание открывалось из черновика: работу могли закрыть со стойки или
        // другим устройством, пока телефон был выключен. Ругаться на это нечем —
        // чистим черновик и показываем обычный сканер.
        if (options?.restoring) {
          clearDraft();
          pendingDraft.current = null;
        } else setError(payload.error ?? `QR отклонён (ответ сервера ${response.status})`);
        consumed.current = false;
      } else if (isPermanent) {
        setOpenedVehicle(payload.vehicle);
        setCatalogProducts(payload.catalogProducts ?? []);
        setFluidSpecifications(payload.fluidSpecifications ?? []);
        // Фильтры сервер по этому QR отдавал всегда, а экран их не читал:
        // механик, открывший машину по наклейке на стекле, видел жидкости и
        // бочки, но ни одного артикула фильтра.
        setVehicleFilters(payload.serviceFilters ?? {});
        setVehicleFilterNotes(payload.serviceFilterNotes ?? {});
        setFitment(payload.fitment ?? null);
        setServiceScope("engine");
        setTransmissionVariant("");
      }
      else if (payload.job) { setManagerJob(payload.job); setSkippedItems({}); }
      else setOrder(payload.order);
    } catch (cause) {
      setError(describeRequestError(cause, "Не удалось проверить QR — проверьте связь и нажмите ещё раз"));
      consumed.current = false;
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get("token") ?? "";
    // Токена в ссылке нет — смотрим черновик: механик мог вернуться после
    // перезагрузки или входа заново, и заставлять его искать QR незачем.
    const draft = initial ? null : readDraft();
    const value = initial || draft?.token || "";
    if (value) {
      if (draft) pendingDraft.current = draft;
      const timeout = window.setTimeout(() => {
        setToken(value);
        void consume(value, { restoring: Boolean(draft) });
      }, 0);
      return () => window.clearTimeout(timeout);
    }
  }, []);

  // Задание открылось — возвращаем в поля то, что механик успел ввести.
  useEffect(() => {
    const draft = pendingDraft.current;
    const form = jobFormRef.current;
    if (!draft || !form || !managerJob) return;
    pendingDraft.current = null;
    // Открылась другая работа: старый черновик к ней не относится.
    if (draft.jobId !== managerJob.jobId) { clearDraft(); return; }
    for (const element of Array.from(form.elements)) {
      if (!(element instanceof HTMLInputElement) || !element.name) continue;
      const saved = draft.fields[element.name];
      // Хранилище правится руками и переживает старые версии страницы: что
      // угодно непохожее на список значений просто пропускаем.
      if (!Array.isArray(saved) || saved.length === 0) continue;
      if (element.type === "checkbox") element.checked = saved.includes(element.value);
      else element.value = saved[0] ?? element.value;
    }
    if (draft.skipped.length) {
      const restoredSkips: Record<number, boolean> = {};
      for (const id of draft.skipped) restoredSkips[id] = true;
      setSkippedItems(restoredSkips);
    }
  }, [managerJob]);

  // Отметки «не делал» живут в состоянии, а не в форме: сохраняем их отдельно.
  useEffect(() => {
    if (managerJob) saveDraft();
  }, [managerJob, skippedItems]);

  useEffect(() => () => {
    qrScanner.current?.destroy();
  }, []);

  async function completeService(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!order) return;
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    // Обрыв связи и молчащий сервер тоже должны вернуть кнопку в работу.
    // Разбор ответа был защищён, а сам запрос — нет: по таймауту исключение
    // улетало наружу, и «Проводим операцию…» висело до перезагрузки страницы.
    try {
      const response = await fetchWithTimeout("/api/mechanic/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token,
          orderId: order.orderId,
          actualVolumeMl: Number(form.get("actualVolumeMl")),
          mileageKm: Number(form.get("mileageKm")),
          volumeOverrideReason: order.canOverrideVolume ? String(form.get("volumeOverrideReason") ?? "") : undefined,
        }),
      });
      // Тело ответа может оказаться не JSON: при обрыве платформа отдаёт свою
      // страницу ошибки, и разбор падал исключением — кнопка оставалась в
      // «Списываем масло…» навсегда.
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) markSessionExpired();
      else if (!response.ok) setError(payload.error ?? `Не удалось завершить работу (ответ сервера ${response.status})`);
      else setComplete(payload);
    } catch (cause) {
      // Заказ мог закрыться на сервере, а ответ не дойти. Вслепую жать ещё раз
      // незачем — по QR сразу видно, записана работа или нет.
      setError(`${describeRequestError(cause, "Не удалось завершить замену")} Заказ мог записаться: пересканируйте QR — если он закрыт, увидите это сразу.`);
    } finally {
      setBusy(false);
    }
  }

  async function completeManagerJob(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!managerJob) return;
    const formData = new FormData(event.currentTarget);
    // Позиции, отмеченные «не делал», на сервер не уходят: работа закроется по
    // тому, что реально сделано. Раньше уходили все, и одной не хватившей
    // жидкости хватало, чтобы вместе с коробкой откатился уже залитый
    // двигатель — механик оставался с 409 и незаписанной работой.
    const doneItems = managerJob.items.filter((item) => !skippedItems[item.id]);
    if (managerJob.items.length > 0 && doneItems.length === 0) {
      setError("Отметьте хотя бы одну выполненную позицию — закрывать пока нечего");
      return;
    }
    setBusy(true); setError("");
    // Любой исход возвращает кнопку в работу. Раньше не-JSON ответ платформы
    // или обрыв связи роняли промис, выполнение обрывалось до setBusy(false), и
    // «Списываем масло…» висело навсегда: механик не знал, списалось масло или
    // нет, и шёл переписывать работу через менеджера.
    try {
      // Пустое поле пробега — это «не смотрел», а не ноль. Number("") даёт 0, и
      // машина уезжала бы с обнулённым одометром в истории.
      const typedMileage = String(formData.get("mileageKm") ?? "").trim();
      const body = {
        token,
        jobId: managerJob.jobId,
        mileageKm: typedMileage ? Number(typedMileage) : null,
        items: doneItems.map((item) => ({ itemId: item.id, actualVolumeMl: Number(formData.get(`volume-${item.id}`)) })),
        volumeOverrideReason: managerJob.canOverrideVolume ? String(formData.get("volumeOverrideReason") ?? "") : undefined,
        inspection: Object.entries(inspection).map(([key, entry]) => ({ key, state: entry.state, note: entry.note })),
      };
      const send = (mileageConfirmed: boolean) => fetchWithTimeout("/api/mechanic/complete-job", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mileageConfirmed ? { ...body, mileageConfirmed: true } : body),
      });
      let response = await send(false);
      let payload = await response.json().catch(() => ({}));
      if (!response.ok && payload.code === "mileage_jump") {
        // Расхождение с прошлой сверкой или с цифрой на приёмке: механик
        // подтверждает осознанно (машина ездила в такси, поменяли приборку) —
        // иначе исправляет цифру.
        if (await askConfirm(`${payload.error}\n\nПодтвердить этот пробег как верный?`, { title: "Проверьте пробег", confirmLabel: "Пробег указан верно" })) {
          response = await send(true);
          payload = await response.json().catch(() => ({}));
        }
      }
      if (response.status === 401) markSessionExpired();
      else if (!response.ok) setError(payload.error ?? `Не удалось завершить работу (ответ сервера ${response.status})`);
      else {
        // Работа записана целиком — черновик отслужил. Записана часть: токен
        // остаётся рабочим, и «Вернуться к работе» откроет оставшуюся позицию
        // из черновика, поэтому токен храним дальше. Введённые цифры уже
        // закрыты на сервере, и подставлять их второй раз нельзя.
        if (payload.status === "partial") writeDraft({ token, jobId: managerJob.jobId, fields: {}, skipped: [] });
        else clearDraft();
        setManagerJobComplete({
          nextServiceKm: payload.nextServiceKm ?? null,
          nextService: payload.nextService ?? [],
          doneCount: doneItems.length,
          // Сервер записал часть работы: остальное ждёт следующего захода
          // (здесь же или «Готово» у стойки), и говорить механику «задание
          // закрыто» нельзя.
          partialMessage: payload.status === "partial" ? String(payload.message ?? "Записана часть работы — остальное закроете позже, здесь же или у менеджера кнопкой «Готово»") : undefined,
          // Текст ошибки есть только когда отправка сорвалась: при выключенном
          // Wappi сервер шлёт sent: false без ошибки, и пугать этим механика
          // незачем. Сам текст на экран не выносим — он бывает ответом Wappi
          // по-английски; механику нужно одно: бланк не ушёл.
          whatsappFailed: Boolean(payload.whatsapp?.error),
        });
      }
    } catch (cause) {
      // Работа могла закоммититься, а ответ не дойти. Повтор вслепую упрётся в
      // «работа уже завершена» и напугает механика — после обновления страницы
      // черновик пробует открыть задание заново, закрытое молча убирает, и на
      // экране остаётся сканер. Но задание открывается и после частичной
      // записи — уже без закрытых позиций, — поэтому «открылось» ещё не значит
      // «ничего не записалось»: сверяться надо по строке уже закрытого.
      setError(`${describeRequestError(cause, "Не удалось завершить работу")} Работа могла записаться: обновите страницу. Откроется сканер — работа уже закрыта. Откроется задание снова — что записалось, видно в строке «По этой машине уже закрыто» (нет строки — не записалось ничего); остальное закройте ещё раз.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="app-shell mechanic-theme">
      <section className="page-intro compact mechanic-intro">
        <div><span className="eyebrow">Рабочее пространство · механик</span><h1>{managerJob?.mechanicName ?? order?.mechanicName ?? "Механик"}, рабочий пост</h1></div>
        <span className="status-dot"><i /> Карточка машины по QR</span>
      </section>

      {sessionExpired ? (
        /* Вход сотрудника протух посреди работы. Экран без единой ссылки на
           вход оставлял механика в тупике: кнопка не срабатывала, а куда идти —
           неизвестно. Черновик уже сохранён, поэтому после входа работа и
           введённые цифры вернутся сами. */
        <section className="scanner-stage">
          <span className="eyebrow">Вход сотрудника</span>
          <h1>Доступ закончился</h1>
          <p>Вход механика действует 12 часов, и он истёк. Войдите заново — работа останется открытой{managerJob ? ", а введённые цифры сохранены на этом телефоне и вернутся в поля" : ""}.</p>
          <a className="primary-button" href="/staff-login?next=/mechanic">Войти заново <ArrowRight /></a>
        </section>
      ) : !order && !openedVehicle && !managerJob ? (
        <section className="scanner-stage">
          <div className="scanner-visual">
            <span className="corner tl" /><span className="corner tr" /><span className="corner bl" /><span className="corner br" />
            {cameraOpen ? <video ref={videoRef} className="scanner-video" muted playsInline /> : <ScanLine size={88} />}
            <div className="scan-beam" />
          </div>
          <span className="eyebrow">Новый автомобиль</span>
          <h1>Сканируйте QR машины</h1>
          {/* QR задания механику больше не выдают (08.10.2026): машину ставит
              менеджер, он же закрывает работу. Здесь остаётся постоянный QR
              машины — посмотреть масло, объёмы и фильтры. */}
          <p>Клиент показывает постоянный QR машины из личного кабинета — откроются масло, объёмы и фильтры. Работу вам ставит менеджер на приёмке и сам закрывает её у стойки кнопкой «Готово»: закончили машину — скажите ему.</p>
          <button className="camera-button" type="button" onClick={cameraOpen ? stopCamera : startCamera}>
            <Camera size={18} /> {cameraOpen ? "Закрыть камеру" : "Сканировать камерой"}
          </button>
          <label className="qr-image-upload">
            <ImageUp size={18} /> Загрузить скриншот QR
            <input type="file" accept="image/*" onChange={(event) => void scanQrImage(event.target.files?.[0] ?? null)} />
          </label>
          <div className="token-entry">
            <input value={token} onChange={(event) => setToken(event.target.value)} placeholder="Или вставьте код машины" />
            <button onClick={() => consume(token)} disabled={busy || token.length < 20}>
              {busy ? <LoaderCircle className="spin" /> : <QrCode />} Проверить
            </button>
          </div>
          {error && <div className="error-box"><AlertTriangle size={17} /> {error}</div>}
          <span className="camera-hint"><ShieldCheck size={16} /> QR и вставленный код проверяются одинаково.</span>
          <span className="security-note"><ShieldCheck size={16} /> Подбор масла и фильтров перепроверяет менеджер до назначения работы.</span>
        </section>
      ) : openedVehicle ? (
        <section className="vehicle-access-stage panel">
          <span className="soft-badge green"><Check size={15} /> Постоянный токен принят</span>
          <span className="eyebrow">Карточка автомобиля · без подтверждения оплаты</span>
          <div className="panel-heading vehicle-access-heading">
            <div><h1>{openedVehicle.make} {openedVehicle.model}</h1><p>{openedVehicle.year ?? "Год не указан"} · {openedVehicle.color || "Цвет не указан"}</p></div>
            <span className="plate">{openedVehicle.plate}</span>
          </div>
          <div className="vehicle-access-grid">
            <div><span>VIN</span><strong>{openedVehicle.vin}</strong></div>
            <div><span>Клиент</span><strong>{openedVehicle.customerName}</strong></div>
            <div><span>{openedVehicle.mileageSource === "customer_reported" ? "Пробег, введённый клиентом" : "Последний пробег"}</span><strong>{openedVehicle.mileageKm.toLocaleString("ru-KZ")} км</strong></div>
            <div><span>Статус пробега</span><strong>{openedVehicle.mileageStatus === "verified" ? "Подтверждён механиком" : "Со слов клиента · нужно сверить"}</strong></div>
          </div>
          <section className="fluid-work-card">
            <div className="fluid-work-heading">
              <div><span className="eyebrow">Что меняем</span><h2>Выберите узел автомобиля</h2></div>
              {fitment && <span className="fitment-chip">{fitment.engineCode || fitment.engine} · {fitment.bodyCode}</span>}
            </div>
            <div className="service-scope-switch" role="group" aria-label="Выбор замены масла">
              {([
                ["engine", "В двигатель"],
                ["transmission", "В коробку"],
                ["both", "Двигатель + коробка"],
              ] as const).map(([value, label]) => (
                <button className={serviceScope === value ? "active" : ""} key={value} type="button" onClick={() => setServiceScope(value)}>{label}</button>
              ))}
            </div>

            {(serviceScope === "engine" || serviceScope === "both") && (
              <div className="fluid-system-section">
                <div className="fluid-system-title"><Cylinder size={19} /><div><strong>Двигатель</strong><span>{fitment?.engineCode || "Двигатель уточняется"}</span></div></div>
                {fluidSpecifications.filter((item) => item.system === "engine" || /мотор|двигател/i.test(item.component)).length ? fluidSpecifications
                  .filter((item) => item.system === "engine" || /мотор|двигател/i.test(item.component))
                  .map((spec, index) => <FluidSpecCard key={`engine-${index}`} spec={spec} />) : <MissingFluidSpec system="двигателя" />}
              </div>
            )}

            {(serviceScope === "transmission" || serviceScope === "both") && (
              <div className="fluid-system-section">
                <div className="fluid-system-title"><Wrench size={19} /><div><strong>Коробка передач</strong><span>Сначала сверьте код на агрегате</span></div></div>
                {fluidSpecifications.filter((item) => item.system === "transmission").length ? <>
                  <label className="transmission-picker">
                    <span>Какая коробка установлена</span>
                    <select value={transmissionVariant} onChange={(event) => setTransmissionVariant(event.target.value)}>
                      <option value="">Выберите код коробки — объём пока не подтверждён</option>
                      {fluidSpecifications.filter((item) => item.system === "transmission").map((spec, index) => (
                        <option key={`${spec.variantCode}-${index}`} value={spec.variantCode}>{spec.transmissionType === "automatic" ? "АКПП" : "МКПП"} · {spec.variantCode}</option>
                      ))}
                    </select>
                  </label>
                  {transmissionVariant ? fluidSpecifications
                    .filter((item) => item.system === "transmission" && item.variantCode === transmissionVariant)
                    .map((spec, index) => <FluidSpecCard key={`transmission-${index}`} spec={spec} />) : (
                      <div className="fluid-caution"><AlertTriangle size={18} /><span>Не заливайте масло до выбора точного кода коробки: у одной модели объём и тип жидкости отличаются.</span></div>
                    )}
                </> : <MissingFluidSpec system="коробки" />}
              </div>
            )}
          </section>
          <JobFiltersCard filters={vehicleFilters} notes={vehicleFilterNotes} heading="Фильтры по этой машине" />
          <section className="catalog-oil-card">
            <span className="eyebrow">Масла и допуски · наш каталог</span>
            {catalogProducts.length ? catalogProducts.map((product) => (
              <div className="catalog-oil-row" key={product.id}>
                <div><strong>{product.name}</strong><span>{product.viscosity}</span></div>
                {/* Пустая строка допусков — не пропуск в данных: у масла, которое
                    производитель не подтверждает, их сняли осознанно, и молчать
                    об этом перед заливкой нельзя. */}
                <small>{product.approvals || "Допуски производителем не подтверждены"}</small>
                {unconfirmedOil(product.name) && (
                  <small className="job-approvals">{unconfirmedOil(product.name)!.warning}</small>
                )}
              </div>
            )) : <div className="empty-state">В каталоге пока нет масел.</div>}
            <p><AlertTriangle size={15} /> Перед заливкой механик должен подтвердить, что допуск продукта совпадает с требованием конкретного двигателя.</p>
          </section>
          {error && <div className="error-box"><AlertTriangle size={17} /> {error}</div>}
          <div className="warning-box"><AlertTriangle size={18} /> QR машины открывает только её карточку. Замену назначает менеджер на приёмке после оплаты и сам закрывает её у стойки кнопкой «Готово».</div>
          <div className="vehicle-access-actions">
            <span className="security-note"><ShieldCheck size={16} /> Перепроверку масла и фильтров выполняет менеджер.</span>
            <button className="primary-button" type="button" onClick={() => { setOpenedVehicle(null); setCatalogProducts([]); setFluidSpecifications([]); setFitment(null); setToken(""); consumed.current = false; }}>Следующий автомобиль</button>
          </div>
        </section>
      ) : managerJob && managerJobComplete ? (
        <section className="completion-stage panel">
          <div className="success-seal"><Check size={30} /></div>
          <span className="eyebrow">Задание {managerJob.code} · {managerJobComplete.partialMessage ? "записана часть" : "закрыто"}</span>
          <h1>{managerJobComplete.partialMessage
            ? "Записано то, что сделано"
            : managerJobComplete.nextServiceKm ? "Масло списано, пробег записан" : "Работы выполнены, пробег записан"}</h1>
          <p>{managerJob.make} {managerJob.model} · {managerJob.plate}</p>
          {/* Работа закрыта не целиком: оставшиеся позиции доделывают здесь же
              (черновик откроет задание снова) или закрывают у стойки «Готово». */}
          {managerJobComplete.partialMessage && <div className="warning-box"><AlertTriangle size={18} /> {managerJobComplete.partialMessage}</div>}
          {/* Работа записана, а бланк клиенту не ушёл: клиент останется без
              карточки, пока её не отправят со стойки руками. */}
          {managerJobComplete.whatsappFailed && <div className="warning-box" role="alert"><AlertTriangle size={18} /><div><strong>Бланк клиенту не ушёл</strong><small>Работа записана, а сообщение в WhatsApp не отправилось. Скажите менеджеру — он отправит карточку вручную.</small></div></div>}
          {/* Двигателю и коробке — свои сроки: интервал у коробки в разы длиннее. */}
          <div className="completion-metrics">
            <div><span>Позиций выполнено</span><strong>{managerJobComplete.doneCount}</strong></div>
            {managerJobComplete.partialMessage ? null : managerJobComplete.nextService.length
              ? managerJobComplete.nextService.map((entry) => <div key={entry.system}>
                  <span>Следующая замена · {entry.system === "engine" ? "двигатель" : "коробка"}</span>
                  <strong>{entry.nextServiceKm.toLocaleString("ru-KZ")} км</strong>
                </div>)
              : <div><span>Следующий сервис</span><strong>по маслу не менялось</strong></div>}
          </div>
          <a className="primary-button" href="/mechanic">{managerJobComplete.partialMessage ? <>Вернуться к работе <ArrowRight /></> : <>Следующий клиент <ArrowRight /></>}</a>
        </section>
      ) : managerJob ? (
        /* onChange ловит ввод в любом поле формы и складывает черновик: телефон
           механика уснёт или сессия кончится — цифры не пропадут. */
        <form className="mechanic-workspace" ref={jobFormRef} onChange={saveDraft} onSubmit={completeManagerJob}>
          <section className="authorized-banner"><span className="success-seal small"><Check size={19} /></span><div><strong>Оплата подтверждена менеджером</strong><small>{managerJob.code} · {formatMoney(managerJob.amountTiyn)} · {paymentLabels[managerJob.paymentMethod] ?? managerJob.paymentMethod} · работу взял {managerJob.mechanicName || "вы"}</small></div><ShieldCheck /></section>
          <section className="panel job-card manager-job-vehicle"><div className="panel-heading"><div><span className="eyebrow">Клиент · {managerJob.customerName}</span><h2>{managerJob.make} {managerJob.model}</h2></div><span className="plate light">{managerJob.plate}</span></div><div className="vin-line">VIN <strong>…{managerJob.vin.slice(-8)}</strong><span>Цвет <strong>{managerJob.color || "не указан"}</strong></span></div>{(managerJob.previousService || managerJob.lastVerifiedMileage) ? <div className="vin-line previous-service">{managerJob.previousService?.servicedAt ? <span>Прошлая замена <strong>{new Date(managerJob.previousService.servicedAt).toLocaleDateString("ru-KZ")}</strong> · {Number(managerJob.previousService.mileageKm ?? 0).toLocaleString("ru-KZ")} км · {managerJob.previousService.productName ?? ""} {managerJob.previousService.viscosity ?? ""}{managerJob.previousService.mechanicName ? ` · ${managerJob.previousService.mechanicName}` : ""}</span> : null}{managerJob.lastVerifiedMileage ? <span>Сверенный пробег <strong>{Number(managerJob.lastVerifiedMileage).toLocaleString("ru-KZ")} км</strong> — новый не может быть меньше</span> : null}</div> : null}<label className="big-field"><span><CircleGauge /> Пробег по одометру <em className="field-optional">необязательно</em></span><div><input name="mileageKm" type="number" min={managerJob.lastVerifiedMileage ?? 0} defaultValue={managerJob.mileageKm} /><em>км</em></div><small className="field-hint">Впишите, если видите одометр — по нему считается следующая замена. Не видно приборки, машина на буксире — оставьте пустым, посчитаем от прошлого пробега.</small></label></section>
          {(managerJob.completedItems?.length ?? 0) > 0 && <div className="authorized-banner"><span className="success-seal small"><Check size={19} /></span><div><strong>По этой машине уже закрыто</strong><small>{managerJob.completedItems!.map((item) => `${item.system === "engine" ? "двигатель" : "коробка"} · ${(item.actualVolumeMl / 1000).toLocaleString("ru-KZ")} л ${item.productName}`).join(" · ")}</small></div></div>}
          <div className="manager-job-items">{managerJob.items.map((item) => <ManagerJobItemCard
            item={item}
            key={item.id}
            skipped={Boolean(skippedItems[item.id])}
            onSkippedChange={(skipped) => setSkippedItems((current) => ({ ...current, [item.id]: skipped }))}
          />)}</div>
          {managerJob.items.length === 0 && <JobFiltersCard filters={managerJob.serviceFilters ?? {}} notes={managerJob.serviceFilterNotes} />}
          <ExtraServicesCard services={managerJob.extraServices} />
          <InspectionCard value={inspection} onChange={setInspection} />
          {managerJob.canOverrideVolume && <label className="big-field"><span>Причина отклонения от норматива (только если объём вне допуска)</span><input name="volumeOverrideReason" type="text" minLength={5} maxLength={500} placeholder="Например: сухой агрегат после ремонта" /></label>}
          {error && <div className="error-box"><AlertTriangle size={17} /> {error}</div>}
          <button className="primary-button massive" disabled={busy}>{busy ? <><LoaderCircle className="spin" /> Списываем масло…</> : <>Завершить все работы <ArrowRight /></>}</button>
          {/* Открытое задание возвращается на экран при каждой загрузке, пока
              оно не закрыто. Механику иногда нужна другая машина вперёд этой —
              выход обязан быть, иначе сканер до неё не добраться. */}
          <button type="button" className="photo-button subtle" onClick={() => void leaveManagerJob()} disabled={busy}><ScanLine size={16} /> Отложить задание <span>вернуться к сканеру</span></button>
        </form>
      ) : order && complete ? (
        <section className="completion-stage panel">
          <div className="success-seal"><Check size={30} /></div>
          <span className="eyebrow">Заказ {order.code} закрыт</span>
          <h1>Замена записана</h1>
          <p>{order.make} {order.model} · {order.color || "цвет не указан"} · {order.plate}</p>
          <div className="completion-metrics">
            <div><span>Остаток в бочке</span><strong>{formatLiters(complete.balance)}</strong></div>
            <div><span>Следующая замена</span><strong>{complete.nextServiceKm.toLocaleString("ru-KZ")} км</strong></div>
            <div><span>Начислено</span><strong>3 000 ₸</strong></div>
          </div>
          <a className="primary-button" href="/mechanic">Следующий клиент <ArrowRight /></a>
        </section>
      ) : order ? (
        <form className="mechanic-workspace" onSubmit={completeService}>
          <section className="authorized-banner">
            <span className="success-seal small"><Check size={19} /></span>
            <div><strong>Чек прошёл автоматическую проверку</strong><small>{order.code} · {formatMoney(order.amountTiyn)} · QR погашен</small></div>
            <ShieldCheck />
          </section>

          <div className="mechanic-grid">
            <section className="panel job-card">
              <div className="panel-heading">
                <div><span className="eyebrow">Автомобиль</span><h2>{order.make} {order.model}</h2></div>
                <span className="plate light">{order.plate}</span>
              </div>
              <div className="vin-line">VIN <strong>…{order.vin.slice(-8)}</strong><span>Цвет <strong>{order.color || "не указан"}</strong></span></div>
              <label className="big-field"><span><CircleGauge /> Фактический пробег</span><div><input name="mileageKm" type="number" defaultValue={order.mileageKm} required /><em>км</em></div></label>
              {/* Кнопка «Фото одометра — обязательно» отсюда убрана: снимок
                  некуда было ни отправить, ни сохранить, обработчика у кнопки не
                  было вовсе. Обещать контроль, которого нет, хуже, чем не
                  обещать: механик жал и шёл дальше, считая, что фото ушло. */}
            </section>

            <section className="panel job-card oil-job">
              <div className="panel-heading">
                <div><span className="eyebrow">Материал</span><h2>{order.productName} · {order.viscosity}</h2></div>
                <span className="icon-tile amber"><Cylinder /></span>
              </div>
              <div className="barrel-code"><Wrench size={16} /> {order.containerCode}<span>{formatLiters(order.remainingMl)} доступно</span></div>
              <label className="big-field focus"><span>Фактически залито</span><div><input name="actualVolumeMl" type="number" defaultValue={order.expectedVolumeMl} min={100} max={order.remainingMl} required /><em>мл</em></div></label>
              <div className="tolerance-line"><span>Норматив {formatLiters(order.expectedVolumeMl)}</span><span>Серверный коридор: ±10%, минимум ±300 мл</span></div>
              {order.canOverrideVolume && <label className="big-field"><span>Причина отклонения от норматива</span><input name="volumeOverrideReason" type="text" minLength={5} maxLength={500} placeholder="Обязательно, если объём вне коридора" /></label>}
            </section>
          </div>

          {error && <div className="error-box"><AlertTriangle size={17} /> {error}</div>}
          <button className="primary-button massive" disabled={busy}>
            {busy ? <><LoaderCircle className="spin" /> Проводим операцию…</> : <>Завершить замену <ArrowRight /></>}
          </button>
        </form>
      ) : null}
      {/* Свою смену механик смотрит там, где у него свободны руки: на сканере и
          сразу после закрытой работы. Посреди заливки эти цифры только мешают.
          key меняется на экране «готово», чтобы счётчик машин пересчитался с
          учётом только что закрытой работы, а не остался с прошлого замера. */}
      {!sessionExpired && (managerJobComplete || complete || (!order && !openedVehicle && !managerJob))
        && <MyShiftCard key={managerJobComplete || complete ? "done" : "idle"} />}
    </main>
  );
}

function ManagerJobItemCard({ item, skipped, onSkippedChange }: {
  item: ManagerJob["items"][number];
  skipped: boolean;
  onSkippedChange: (skipped: boolean) => void;
}) {
  // Объём заперт по умолчанию. Поле было открыто, и хватало одного промаха по
  // цифре, чтобы в бочке «не хватило» десяти литров, а у клиента в истории
  // остался залив, которого не было.
  const [editingVolume, setEditingVolume] = useState(false);
  // Залили больше, чем было в назначенной бочке: долили из соседней. Сервер это
  // умеет (drawFluid добирает из других бочек того же масла), а поле — нет: на
  // нём стоял max по остатку одной бочки, браузер отбивал отправку, и механик
  // видел только то, что кнопка «не работает». Теперь предупреждаем текстом, а
  // хватило масла или нет — решает сервер, у которого есть все остатки.
  // Норматив сразу больше остатка назначенной бочки — случай, на котором форма
  // и вставала: предупреждаем, не дожидаясь правки поля.
  const [overBarrel, setOverBarrel] = useState(item.expectedVolumeMl > item.remainingMl);
  // Предупреждения лежат в доказательстве выбора с момента приёмки — в старых
  // заказах там может стоять имя чужого каталога.
  const reviewWarnings = [...new Set(item.verificationWarnings.map((warning) => displayNote(warning)).filter(Boolean))];
  if (!item.verifiedServerSide && !reviewWarnings.some((warning) => /сервер/i.test(warning))) reviewWarnings.unshift("Серверная перепроверка источника не выполнена");
  // Масло выбрал менеджер по допускам — механику это не тревога, а напоминание сверить канистру.
  if (item.selectionConfidence !== "confirmed" && !reviewWarnings.some((warning) => /масл|совместим/i.test(warning))) reviewWarnings.push("Масло выбрано менеджером — сверьте допуск на канистре с требованием");
  if ((!item.volumeVerified || item.manualVolumeOverride) && !reviewWarnings.some((warning) => /объ[её]м|мл/i.test(warning))) reviewWarnings.push("Норматив объёма введён вручную и требует сверки по процедуре автомобиля");
  const uniqueReviewWarnings = [...new Set(reviewWarnings)];
  // Фильтр коробки принадлежит карточке коробки, а не двигателя. Пока он стоял
  // в обоих списках, работа «двигатель и коробка» показывала его дважды, и
  // механик не понимал, один это фильтр или два разных.
  const filterCategories = item.system === "engine"
    ? ([['oil', 'Масляный фильтр'], ['air', 'Воздушный фильтр'], ['fuel', 'Топливный фильтр'], ['cabin', 'Салонный фильтр']] as const)
    : ([['transmission', 'Фильтр коробки']] as const);

  return <section className="panel job-card oil-job">
    <div className="panel-heading"><div><span className="eyebrow">{item.system === "engine" ? "Двигатель" : `Коробка · ${item.variantCode}`}</span><h2>{item.productName} · {item.viscosity}</h2></div><span className="icon-tile amber"><Cylinder /></span></div>
    <p className="job-approvals">{item.approvals}</p>
    {uniqueReviewWarnings.length > 0 && <div className="warning-box" role="alert"><AlertTriangle size={18} /><div><strong>Ручная сверка перед заливкой</strong>{uniqueReviewWarnings.map((warning) => <small key={warning}>{warning}</small>)}</div></div>}
    <div className="job-filters">{filterCategories.map(([category, label]) => {
      // Порядок тот же, что менеджер показал клиенту: правило одно на всех и
      // живёт в filter-order.ts. Пока механик брал просто первую позицию
      // списка, он мог поставить не тот артикул, который назвали на приёмке.
      const filters = orderFilters(item.serviceFilters?.[category] ?? (category === "oil" ? item.oilFilters : []));
      const primary = filters[0];
      const hint = (item.serviceFilterNotes?.[category] ?? []).map((note) => displayNote(note)).filter(Boolean).join(" · ");
      return <div className="job-filter" key={category}><PackageSearch size={17} /><div><span>{label}</span><strong>{primary?.partNumber ?? (hint ? "смотрите пояснение" : "не найден")}</strong>{primary?.confidence === "catalog" && <small className="soft-badge amber">Каталожный кандидат · перепроверить</small>}{filters.length > 1 && <small>Аналоги: {filters.slice(1).map((filter) => filter.partNumber).join(" / ")}</small>}{hint && <small>{hint}</small>}</div></div>;
    })}</div>
    <div className="barrel-code"><Wrench size={16} /> {item.containerCode}<span>{formatLiters(item.remainingMl)} доступно</span></div>
    <label className={`big-field focus${editingVolume ? "" : " is-locked"}`}>
      <span>Фактически залито</span>
      <div>
        <input name={`volume-${item.id}`} type="number" defaultValue={item.expectedVolumeMl} min={100} readOnly={!editingVolume} disabled={skipped} required
          onChange={(event) => setOverBarrel(Number(event.target.value) > item.remainingMl)} />
        <em>мл</em>
      </div>
    </label>
    {overBarrel && !skipped && <small className="field-hint">Это больше, чем осталось в бочке {item.containerCode}. Так бывает при доливе из соседней — остальное спишется с других бочек того же масла.</small>}
    {editingVolume
      ? <small className="field-hint">Впишите, сколько ушло по факту. Сервер сверит с нормативом и попросит причину, если разойдётесь сильно.</small>
      : <button type="button" className="photo-button subtle" onClick={() => setEditingVolume(true)} disabled={skipped}><Pencil size={16} /> Изменить объём <span>если залили иначе</span></button>}
    <div className="tolerance-line"><span>Норматив {formatLiters(item.expectedVolumeMl)}</span><span>{item.volumeVerified && !item.manualVolumeOverride ? "Объём подтверждён сервером" : "Объём требует ручной сверки"}</span></div>
    {/* Сделали двигатель, а на коробку не хватило жидкости — обычная жизнь цеха.
        Отметить это было нечем, и работа не закрывалась целиком: залитый
        двигатель откатывался вместе с коробкой. */}
    <label className="extra-service">
      <input type="checkbox" checked={skipped} onChange={(event) => onSkippedChange(event.target.checked)} />
      <span>Не делал: не хватило жидкости или узел не трогали</span>
    </label>
    {skipped && <small className="field-hint">Работа закроется по остальным позициям, а эта останется в очереди — доделаете, когда будет чем залить.</small>}
  </section>;
}

/**
 * Дополнительные услуги: антифриз, фильтр кондиционера, свечи.
 *
 * Механик отмечает то, что сделал заодно с маслом. Раньше этого следа не
 * оставалось нигде — клиент через год не помнил, меняли ли ему салонный
 * фильтр, и сервис подсказать не мог.
 */
/**
 * Чек-лист осмотра: машина на подъёмнике, капот открыт — отметить колодки,
 * подтёки, ремень занимает полминуты, а менеджеру даёт повод для следующего
 * визита. Три состояния на пункт; пустой — «не смотрели», и это честно.
 */
function InspectionCard({ value, onChange }: {
  value: Record<string, { state: InspectionState; note: string }>;
  onChange: (next: Record<string, { state: InspectionState; note: string }>) => void;
}) {
  const marked = Object.keys(value).length;
  const flagged = Object.values(value).filter((entry) => entry.state !== "ok").length;
  const set = (key: string, state: InspectionState) => {
    const next = { ...value };
    if (next[key]?.state === state) delete next[key];
    else next[key] = { state, note: next[key]?.note ?? "" };
    onChange(next);
  };
  const setNote = (key: string, note: string) => {
    if (!value[key]) return;
    onChange({ ...value, [key]: { ...value[key], note } });
  };
  return <section className="panel job-card inspection-card">
    <div className="panel-heading">
      <div><span className="eyebrow">Осмотр</span><h2>Что заметили под капотом</h2></div>
      <span className="icon-tile"><Wrench /></span>
    </div>
    <p className="field-hint">Отметьте то, что посмотрели. {marked ? `Отмечено ${marked}${flagged ? `, требует внимания ${flagged}` : ""}.` : "Не смотрели — оставьте пустым."} Менеджер предложит клиенту работу при выдаче.</p>
    <ul className="inspection-list">
      {INSPECTION_ITEMS.map((item) => {
        const current = value[item.key];
        return <li key={item.key} className={current ? `is-${current.state}` : ""}>
          <span className="inspection-label">{item.label}</span>
          <div className="inspection-states" role="group" aria-label={item.label}>
            {(["ok", "attention", "critical"] as InspectionState[]).map((state) => (
              <button type="button" key={state} className={`inspection-state ${state} ${current?.state === state ? "is-on" : ""}`}
                aria-pressed={current?.state === state} onClick={() => set(item.key, state)} title={INSPECTION_STATE_LABEL[state]}>
                {state === "ok" ? "OK" : state === "attention" ? "Скоро" : "Сейчас"}
              </button>
            ))}
          </div>
          {current && current.state !== "ok" && (
            <input className="inspection-note" type="text" maxLength={300} placeholder="Коротко: что именно (например, «осталось 2 мм»)"
              value={current.note} onChange={(event) => setNote(item.key, event.target.value)} />
          )}
        </li>;
      })}
    </ul>
  </section>;
}

function ExtraServicesCard({ services }: { services: ManagerJob["extraServices"] }) {
  const list = services ?? [];
  // Раньше здесь стояли галочки, и механик сам решал, что записать клиенту.
  // Выходило наоборот: клиент оплатил фильтр у стойки, а в задании его не
  // было. Теперь список идёт от кассы — что оплачено, то и делаем.
  if (list.length === 0) return null;
  const filters = list.filter((service) => service.group === "filter");
  const works = list.filter((service) => service.group !== "filter");
  return <section className="panel job-card">
    <div className="panel-heading"><div><span className="eyebrow">Оплачено у стойки</span><h2>Сделать вместе с маслом</h2></div><span className="icon-tile"><ListPlus /></span></div>
    {filters.length > 0 && <>
      <span className="eyebrow" style={{ display: "block", marginTop: 6 }}>Фильтры</span>
      <ul className="extra-services" style={{ listStyle: "none", padding: 0, margin: "6px 0 10px" }}>
        {/* Артикул со склада — это и есть деталь, которую надо взять с полки. */}
        {filters.map((service) => <li className="extra-service" key={service.id}><Check size={16} /> <span>{service.label}{service.partSku ? <> · <strong>{service.partSku}</strong></> : ""}</span></li>)}
      </ul>
    </>}
    {works.length > 0 && <>
      <span className="eyebrow" style={{ display: "block", marginTop: 6 }}>Работы</span>
      <ul className="extra-services" style={{ listStyle: "none", padding: 0, margin: "6px 0 10px" }}>
        {/* Жидкость со склада — что и сколько лить: канистру берут по названию с полки. */}
        {works.map((service) => <li className="extra-service" key={service.id}><Check size={16} /> <span>{service.label}{service.fluidName && (service.fluidVolumeMl ?? 0) > 0
          ? <> · <strong>{service.fluidName}</strong>, {((service.fluidVolumeMl ?? 0) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л</>
          : null}</span></li>)}
      </ul>
    </>}
    <small className="field-hint">Список назначил менеджер по оплате. Клиент попросил ещё что-то — это добавляет менеджер, а не механик: тогда оно и сюда попадёт, и клиенту в историю.</small>
  </section>;
}

/**
 * Задание «только фильтры»: клиент со своим маслом или электромобиль. Позиций
 * масла у такой работы нет, и без этой карточки механик открывал пустой экран.
 */
function JobFiltersCard({ filters, notes, heading }: { filters: ServiceFilters; notes?: FilterNotes; heading?: string }) {
  const categories = [["oil", "Масляный фильтр"], ["air", "Воздушный фильтр"], ["fuel", "Топливный фильтр"], ["cabin", "Салонный фильтр"], ["transmission", "Фильтр коробки"]] as const;
  // Категория показывается не только когда есть артикул. «Фильтр несъёмный —
  // промывается сетка» и «фильтра нет по конструкции» — это тоже ответ, и
  // именно он нужен механику чаще всего: без него он ищет деталь, которой у
  // коробки не бывает.
  const found = categories.filter(([category]) => (filters?.[category]?.length ?? 0) > 0 || (notes?.[category]?.length ?? 0) > 0);
  return <section className="panel job-card oil-job">
    <div className="panel-heading"><div><span className="eyebrow">{heading ? "Подбор по машине" : "Замена фильтров"}</span><h2>{heading ?? "Масло не меняем"}</h2></div><span className="icon-tile amber"><PackageSearch /></span></div>
    {!heading && <p className="job-approvals">Клиент со своим маслом или электромобиль. Из бочки ничего не списывается.</p>}
    {found.length === 0
      ? <div className="warning-box" role="alert"><AlertTriangle size={18} /><div><strong>Артикулы не подобрались</strong><small>Сверьте фильтры по автомобилю с менеджером.</small></div></div>
      : <div className="job-filters">{found.map(([category, label]) => {
        const list = orderFilters(filters[category] ?? []);
        const primary = list[0];
        const hint = (notes?.[category] ?? []).map((note) => displayNote(note)).filter(Boolean).join(" · ");
        return <div className="job-filter" key={category}><PackageSearch size={17} /><div><span>{label}</span><strong>{primary?.partNumber ?? "по конструкции не меняется"}</strong>{list.length > 1 && <small>Аналоги: {list.slice(1).map((filter) => filter.partNumber).join(" / ")}</small>}{hint && <small>{hint}</small>}</div></div>;
      })}</div>}
  </section>;
}

function FluidSpecCard({ spec }: { spec: FluidSpecification }) {
  // Требование могло прийти из старого кэша подбора: подпись каталога и
  // ссылку на его сайт механик видеть не должен — только «Каталог NNN Service».
  const shown = displaySpecification(spec);
  const sourceUrl = displaySourceUrl(shown.sourceUrl);
  return <article className="fluid-spec-card">
    <div><span>Сколько заливать</span><strong>{shown.capacity || "Нужно уточнить"}</strong></div>
    <div><span>Вязкость / тип</span><strong>{shown.viscosity || "Не указано"}</strong></div>
    <div className="fluid-approvals"><span>Допуск</span><strong>{shown.approvals.length ? shown.approvals.join(" · ") : "Не указан"}</strong></div>
    <p>{shown.note}</p>
    {sourceUrl ? <a href={sourceUrl} target="_blank" rel="noreferrer">{shown.source} <ExternalLink size={13} /></a> : <small>{shown.source}</small>}
  </article>;
}

function MissingFluidSpec({ system }: { system: string }) {
  return <div className="fluid-caution"><AlertTriangle size={18} /><span>Для {system} нет подтверждённой спецификации. Не назначайте масло по похожей модели — сначала уточните двигатель или код агрегата.</span></div>;
}
