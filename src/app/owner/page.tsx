"use client";

import { formatDate, formatLiters, formatMoney } from "@/lib/format";
import { JobHistoryPanel } from "@/components/job-history";
import { useActionDialog } from "@/components/action-dialog";
import { WhatsappStatusBanner } from "@/components/whatsapp-status-banner";
import { AccountingPanel } from "./accounting-panel";
import { Activity, AlertTriangle, ArrowDownRight, ArrowUpRight, Banknote, Boxes, CalendarClock, ChartNoAxesCombined, CircleAlert, Clock3, Cylinder, Droplets, Factory, LoaderCircle, RefreshCw, Settings2, ShieldCheck, UserRoundCheck, ArrowRight, ChevronDown, Search, FileSpreadsheet } from "lucide-react";
import { describeRequestError, fetchForScreen, fetchWithTimeout } from "@/lib/http-timeout";
import { readViewCache, writeViewCache } from "@/lib/view-cache";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";

type PeriodPreset = "today" | "week" | "month" | "all";
type OwnerView = "overview" | "team" | "accounting" | "settings";
const ownerViews = [
  { id: "overview", label: "Обзор и финансы", title: "Весь сервис. Одна картина.", description: "Выручка, загрузка и результаты команды за выбранный период.", icon: ChartNoAxesCombined },
  { id: "team", label: "Команда", title: "Люди, на которых всё держится.", description: "Работы, начисления и доступы сотрудников в одном разделе.", icon: UserRoundCheck },
  { id: "accounting", label: "Бухгалтерия", title: "Цифры для бухгалтера.", description: "Касса, продажи, поступления и склад за период — одним файлом Excel.", icon: FileSpreadsheet },
  { id: "settings", label: "Настройки и журнал", title: "Порядок в каждой детали.", description: "Правила сервиса, данные клиентов и история изменений.", icon: Settings2 },
] as const;
const ownerAnchorViews: Record<string, OwnerView> = { "owner-overview": "overview", "owner-payroll": "team", "owner-team": "team", "owner-accounting": "accounting", "owner-settings": "settings", "owner-audit": "settings" };

/**
 * Границы периода считает клиент: он знает часовой пояс точки, а сервер
 * получает уже готовые ISO-метки.
 */
function periodQuery(preset: PeriodPreset) {
  if (preset === "all") return "";
  const now = new Date();
  const from = new Date(now);
  if (preset === "today") from.setHours(0, 0, 0, 0);
  if (preset === "week") { from.setDate(from.getDate() - 6); from.setHours(0, 0, 0, 0); }
  if (preset === "month") { from.setDate(1); from.setHours(0, 0, 0, 0); }
  return `?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(now.toISOString())}`;
}

const periodLabels: Record<PeriodPreset, string> = {
  today: "Сегодня", week: "7 дней", month: "Месяц", all: "Всё время",
};

const paymentMethodLabels: Record<string, string> = {
  kaspi: "Kaspi QR", cash: "Наличные", card: "POS-терминал", transfer: "Перевод (архив)", other: "Другое (архив)",
};

type OwnerData = {
  metrics: {
    orders: number; revenueTiyn: number; usedMl: number;
    completedJobs: number; openJobs: number; warehouseSales: number;
    /** Принято за работы, которые ещё не закрыты, — обязательство, а не доход. */
    pendingRevenueTiyn: number;
    /** Валовая выручка минус возвраты клиентам за период. */
    netRevenueTiyn?: number;
    refundsTiyn?: number;
    /** В выручке нет продаж со склада: их блок не посчитался. */
    revenueIncomplete?: boolean;
  };
  /**
   * Блоки сводки, которые не посчитались. calculation — сбой расчёта (повтор
   * не поможет, нужен разработчик), database — база не ответила (поможет).
   */
  degraded?: Array<{ block: string; label: string; reason: "calculation" | "database" }>;
  period: { from: string | null; to: string | null };
  revenueByMethod: Array<{ method: string; amountTiyn: number; payments: number }>;
  /** Выдано клиентам обратно — по дате выдачи, отдельной строкой кассы. */
  refunds?: { totalTiyn: number; count: number; fromRevenueTiyn?: number; cancelledKeptTiyn: number; byMethod: Array<{ method: string; amountTiyn: number; refunds: number }>; oilSalesReturnedTiyn?: number; oilSalesReturnedCount?: number; unavailable?: boolean };
  /** Продажи масла со склада (канистры с собой, опт СТО) — уже внутри выручки и кассы. */
  oilSales?: { count: number; litres: number; revenueTiyn: number; unpaidTiyn: number; returnedTiyn: number; returnedCount: number; writtenOffTiyn?: number; writtenOffCount?: number; unavailable?: boolean };
  /** Детали заказ-нарядов со склада — по факту продажи, а не по прайсу; под запись у СТО — отдельно. */
  partSales?: { count: number; revenueTiyn: number; unpaidTiyn: number; costTiyn: number; unavailable?: boolean };
  earningsByMechanic: Array<{ employeeId: number; name: string; active: number | boolean; accruedTiyn: number; paidTiyn: number; dueTiyn: number; jobs: number }>;
  containers: Array<{ id: number; code: string; nominalMl: number; remainingMl: number; reservedMl: number; availableMl: number; status: string; openedAt: string | null; productName: string; viscosity: string; kind?: "drum" | "canister"; costPerLiterTiyn?: number }>;
  /** Остатки, которых не хватит ни на одну заливку: их списывают или сливают вместе. */
  deadStock: Array<{ id: number; code: string; remainingMl: number; productName: string; viscosity: string }>;
  /**
   * Сколько масла продано, во что оно обошлось и сколько за него получено.
   * unavailable — запрос не прошёл: нули здесь ничего не значат, и выдавать их
   * за «на масле не заработали» нельзя.
   */
  oilMargin: { soldMl: number; costTiyn: number; retailTiyn: number; unpricedMl: number; todayPricedMl?: number; withoutShelfSales?: boolean; unavailable?: boolean };
  /** Работы, проданные ниже прайса владельца. */
  laborDiscount?: { jobs: number; discountTiyn: number; laborTiyn: number };
  /** Возврат клиентов в 30 дней после напоминания / рассылки. */
  messaging?: { reminders: { sent: number; matured: number; returned: number }; outreach: { sent: number; matured: number; returned: number } };
  /** Переделки по гарантии — расход сервиса на собственный брак. */
  warranty: { jobs: number; lostMl: number; lostTiyn: number; unavailable?: boolean };
  warrantyByMechanic: Array<{ employeeId: number; name: string; jobs: number; lostMl: number }>;
  /** Оценки клиентов по ссылке из бланка о завершении. */
  ratings?: { count: number; average: number | null; distribution: Record<string, number>; recent: Array<{ jobCode: string; score: number; comment: string; customerName: string; make: string; model: string; mechanicName: string; createdAt: string }>; byMechanic: Array<{ name: string; count: number; average: number; ranked?: boolean }>; unavailable?: boolean };
  /** Что мешает сводке и алертам дойти до владельца. */
  alerts?: { ownerPhoneMissing: boolean; whatsappConnected: boolean };
  orders: Array<{ id: number; code: string; status: string; paymentStatus: string; amountTiyn: number; createdAt: string; make: string; model: string; plate: string; mechanicName: string }>;
  /** legacyTiyn — часть итога из прошлого потока заказов: её нет в ведомости. */
  earnings: { totalTiyn: number; jobs: number; legacyTiyn?: number };
  auditEvents: Array<{ id: number; action: string; entityType: string; entityId: string; createdAt: string }>;
  reminders: Array<{ id: number; system: "engine" | "transmission"; targetMileageKm: number; scheduledAt: string; status: string; customerName: string; phone: string; make: string; model: string; plate: string; breakIn?: number }>;
  /** Клиенты: наши и от СТО-партнёров (контрактные моторы с нашим обкаточным маслом). */
  clients?: { own: number; fromWorkshops: number; awaitingBreakIn: number; byWorkshop: Array<{ workshopId: number; workshopName: string; customers: number; vehicles: number; returned: number; awaitingBreakIn: number }> };
};

/**
 * whatsappConnected — канал сейчас отправляет (по ответу Wappi); whatsappConfigured —
 * ключи Wappi заданы. Кнопки проверки канала зависят от второго: именно когда
 * канал лежит и QR пересканировали, тестом и надо проверить починку.
 */
type OwnerSettings = { mechanicEarningPerItemKzt: number; mechanicEarningFiltersKzt: number; ownerAlertPhone: string; lowStockThresholdPercent: number; partsLowStockQuantity?: number; errorAlertsEnabled: boolean; dailyDigestEnabled?: boolean; whatsappConnected: boolean; whatsappConfigured?: boolean };
type DuplicateGroup = { reason: string; customers: Array<{ id: number; name: string; phone: string; vehicles: number }> };
type MechanicAccount = {
  id: number; name: string; phone: string; login: string; active: boolean;
  hasPassword: boolean; legacyPin: boolean; createdAt: string | null; lastLoginAt: string | null;
};
type SystemErrorRow = { id: number; scope: string; message: string; path: string; createdAt: string; digest: string };

/**
 * Пустая сводка до прихода показателей.
 *
 * Кабинет владельца — это не только выручка: здесь заводят механиков, правят
 * настройки, разбирают дубли клиентов. Раньше весь экран ждал одну самую
 * тяжёлую выборку, и пока она шла, нельзя было даже добавить механика. Теперь
 * страница открывается сразу, а цифры проявляются, когда придут.
 */
const EMPTY_OWNER_DATA: OwnerData = {
  metrics: { orders: 0, revenueTiyn: 0, usedMl: 0, completedJobs: 0, openJobs: 0, warehouseSales: 0, pendingRevenueTiyn: 0 },
  period: { from: null, to: null },
  revenueByMethod: [], earningsByMechanic: [], containers: [], deadStock: [],
  oilMargin: { soldMl: 0, costTiyn: 0, retailTiyn: 0, unpricedMl: 0 },
  warranty: { jobs: 0, lostMl: 0, lostTiyn: 0 }, warrantyByMechanic: [],
  orders: [], earnings: { totalTiyn: 0, jobs: 0, legacyTiyn: 0 }, auditEvents: [], reminders: [],
};

const statusLabels: Record<string, string> = {
  awaiting_payment: "Ожидает оплату",
  receipt_verified: "Чек проверен",
  authorized: "В работе",
  completed: "Завершен",
  unpaid: "Не оплачен",
  seen_by_mechanic: "Увиден механиком",
  reconciled: "Сверен",
  ready: "Нужен механик",
  in_progress: "В работе",
  manager_confirmed: "Принята менеджером",
  sealed: "Запечатана",
  open: "Открыта",
  empty: "Пустая",
  quarantine: "Карантин",
};

/**
 * Состояние заказа в журнале — так же, как его показывает стойка.
 *
 * С 08.10.2026 механика ставит менеджер, и QR, который переводил работу в
 * «in_progress», никто не сканирует: назначенная работа так и стоит в базе
 * «ready». Журнал писал про неё «Ждёт механика», а стойка — «В работе», и
 * владелец видел два разных ответа про одну машину.
 */
function orderStatusLabel(order: { status: string; mechanicName: string }) {
  if (order.status === "ready" && order.mechanicName) return statusLabels.in_progress;
  return statusLabels[order.status] ?? order.status;
}

export default function OwnerPage() {
  const router = useRouter();
  const { confirm: askConfirm, prompt: askPrompt } = useActionDialog();
  const [ownerView, setOwnerView] = useState<OwnerView>("overview");
  const [orderSearch, setOrderSearch] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  function chooseView(view: OwnerView) {
    // Повторный клик по уже открытой вкладке — это просьба загрузить её заново.
    // Раньше setOwnerView с тем же значением ничего не менял, эффект не
    // просыпался, и совет «откройте вкладку ещё раз» выполнить было нечем:
    // помогал только переход на соседнюю вкладку и обратно.
    if (view === ownerView) {
      loadedViews.current.delete(view);
      void loadViewData(view).catch(() => undefined);
    }
    setOwnerView(view);
    const anchor = view === "overview" ? "owner-overview" : view === "team" ? "owner-team" : view === "accounting" ? "owner-accounting" : "owner-settings";
    // Состояние истории переписывается своим же: Next помечает его служебным
    // флагом и по нему отличает собственную навигацию от чужой. Передать сюда
    // null — значит потерять флаг, и роутер на каждый клик по вкладке гоняет
    // восстановление истории, а на динамическом маршруте это уже полная
    // перезагрузка страницы со сбросом заполненных форм.
    window.history.replaceState(window.history.state, "", `#${anchor}`);
    window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  // Показатели живут отдельно от страницы: пока их нет, экран уже работает.
  // Возврат из другой панели не должен выглядеть как первый запуск: последний
  // удачный ответ показывается сразу, свежий подтягивается в фоне.
  const [summary, setData] = useState<OwnerData | null>(() => readViewCache<OwnerData>("owner:month"));
  // Номер последнего запроса сводки: ответы на прежние периоды отбрасываются.
  const summarySequence = useRef(0);
  // День, неделя, месяц — иначе закрыть смену или месяц нечем.
  const [periodPreset, setPeriodPreset] = useState<PeriodPreset>("month");
  const [payrollBusy, setPayrollBusy] = useState(0);
  const [lastMerge, setLastMerge] = useState<{ id: number; name: string } | null>(null);
  // pageError — только про сводку. Раньше в эту же ячейку писали приёмка бочки,
  // каталог, склад и выплата, а показывалась она сразу в трёх местах: ошибка
  // склада всплывала в форме приёмки, а успешный фоновый запрос показателей
  // стирал сообщение о непрошедшей записи. Теперь у каждого процесса своё
  // сообщение и своё место на экране.
  const [pageError, setPageError] = useState("");
  const [payrollError, setPayrollError] = useState("");
  // Сессия сотрудника живёт двенадцать часов и одна на все роли. Раньше 401 из
  // фоновой загрузки молча уводил на страницу входа — снаружи это выглядело
  // так, будто кабинет сам перезагрузился. Теперь про это сказано словами, а
  // уходить со страницы или нет, решает владелец.
  const [sessionExpired, setSessionExpired] = useState(false);
  const [settings, setSettings] = useState<OwnerSettings | null>(null);
  /** Прайс работ сверх масла: id услуги → цена в тенге (строкой, как в поле). */
  const [servicePrices, setServicePrices] = useState<Array<{ id: string; label: string; group: string; priceKzt: string }> | null>(null);
  const [servicePricesBusy, setServicePricesBusy] = useState(false);
  const [servicePricesMessage, setServicePricesMessage] = useState("");
  const [settingsMessage, setSettingsMessage] = useState("");
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  // Живое состояние WhatsApp: переменные окружения заданы — ещё не значит, что
  // сообщения уходят. Телефон профиля Wappi отваливается молча.
  const [whatsappCheck, setWhatsappCheck] = useState<{ authorized: boolean; detail: string; profileHint: string } | null>(null);
  const [whatsappBusy, setWhatsappBusy] = useState(false);
  const [systemErrors, setSystemErrors] = useState<SystemErrorRow[]>([]);
  const [duplicates, setDuplicates] = useState<DuplicateGroup[]>([]);
  const [mechanics, setMechanics] = useState<MechanicAccount[]>([]);
  const [mechanicForm, setMechanicForm] = useState({ name: "", phone: "", login: "", password: "" });
  const [mechanicMessage, setMechanicMessage] = useState("");
  const [mechanicsError, setMechanicsError] = useState("");
  const [mechanicBusy, setMechanicBusy] = useState(false);
  /**
   * Вкладка из адреса выбирается сразу при открытии.
   *
   * Раньше чтение якоря было заперто за приходом показателей, а хэш остаётся в
   * адресе от прошлого визита — его пишет chooseView. Получалось так: владелец
   * открывал кабинет, читал обзор, и через несколько секунд, когда наконец
   * приезжала сводка, страница сама перескакивала на другую вкладку и
   * прокручивалась. Теперь вкладка встаёт на место до прихода цифр, а
   * прокрутка остаётся только на живую смену хэша — там её действительно
   * попросили.
   */
  useEffect(() => {
    function applyAnchor(scroll: boolean) {
      const anchor = window.location.hash.slice(1);
      if (!ownerAnchorViews[anchor]) return;
      setOwnerView(ownerAnchorViews[anchor]);
      if (!scroll) return;
      window.requestAnimationFrame(() => {
        const target = document.getElementById(anchor);
        const disclosure = target?.querySelector("details");
        if (disclosure && (anchor === "owner-catalog" || anchor === "owner-receipt" || anchor === "owner-warehouse")) disclosure.open = true;
        target?.scrollIntoView({ block: "start" });
      });
    }
    const timeout = window.setTimeout(() => applyAnchor(false), 0);
    const onHashChange = () => applyAnchor(true);
    window.addEventListener("hashchange", onHashChange);
    return () => { window.clearTimeout(timeout); window.removeEventListener("hashchange", onHashChange); };
  }, []);

  /**
   * Настройки, журнал ошибок и дубли клиентов — вкладка «Настройки и журнал».
   * На первом экране не показываются, поэтому и не грузятся заранее.
   */
  /** Прайс работ сверх масла: грузится при открытии настроек, сохраняется целиком. */
  const loadServicePrices = useCallback(async () => {
    const response = await fetchWithTimeout("/api/owner/extra-service-prices", { cache: "no-store" }).catch(() => null);
    const payload = response && response.ok ? await response.json().catch(() => null) : null;
    if (!payload?.services) return;
    setServicePrices((payload.services as Array<{ id: string; label: string; group: string; priceTiyn: number }>)
      .map((service) => ({ id: service.id, label: service.label, group: service.group, priceKzt: service.priceTiyn > 0 ? String(Math.round(service.priceTiyn / 100)) : "" })));
  }, []);

  const loadSettingsExtras = useCallback(async () => {
    // Раньше неуспешный ответ здесь просто игнорировался, а вкладка всё равно
    // считалась загруженной: во вкладке навсегда оставалось «Настройки
    // загружаются», и повторить попытку было нечем. Теперь про неудачу сказано
    // вслух, а исключение не даёт пометить вкладку загруженной.
    // Запросы идут по очереди, а не разом. На боевой базе одно соединение на
    // инстанс: три одновременных запроса встают в общую очередь, и последний
    // успевает выйти за отведённое ему время — вкладка оставалась пустой на
    // ровном месте. То же правило уже действует в загрузке склада.
    const read = (path: string) => fetchWithTimeout(path, { cache: "no-store" }).catch((cause: unknown) => {
      setSettingsError(describeRequestError(cause, "Настройки не загрузились — проверьте связь и повторите."));
      throw cause;
    });
    const settingsResponse = await read("/api/owner/settings");
    const errorsResponse = await read("/api/owner/errors");
    const duplicatesResponse = await read("/api/owner/duplicates");
    const responses = [settingsResponse, errorsResponse, duplicatesResponse];
    if (responses.some((response) => response.status === 401)) {
      setSessionExpired(true);
      setSettingsError("");
      throw new Error("Сессия истекла");
    }
    const settingsPayload = settingsResponse.ok
      ? await settingsResponse.json().catch(() => null) as { settings?: OwnerSettings } | null
      : null;
    if (settingsPayload?.settings) setSettings(settingsPayload.settings);
    if (errorsResponse.ok) setSystemErrors((await errorsResponse.json().catch(() => ({}))).errors ?? []);
    if (duplicatesResponse.ok) setDuplicates((await duplicatesResponse.json().catch(() => ({}))).duplicates ?? []);
    if (!settingsPayload?.settings || !errorsResponse.ok || !duplicatesResponse.ok) {
      setSettingsError("Настройки загрузились не полностью — сервер ответил ошибкой. Нажмите «Повторить».");
      throw new Error("Настройки не загрузились");
    }
    setSettingsError("");
    // Прайс работ — следом, тем же одним соединением; его сбой настройки не роняет.
    await loadServicePrices().catch(() => undefined);
  }, [loadServicePrices]);

  /** Механики нужны и на первом экране — счётчиком в названии вкладки. */
  const loadMechanics = useCallback(async () => {
    // Молчащий сбой здесь читался как «механиков нет»: владелец заводил
    // сотрудника, видел пустой список и решал, что тот не сохранился.
    try {
      const response = await fetch("/api/owner/employees", { cache: "no-store" });
      if (!response.ok) {
        setMechanicsError(response.status === 401
          ? "Список сотрудников недоступен: войдите как владелец."
          : "Список сотрудников не загрузился. Нажмите «Повторить».");
        return;
      }
      setMechanics((await response.json()).mechanics ?? []);
      setMechanicsError("");
    } catch (cause) {
      setMechanicsError(describeRequestError(cause, "Список сотрудников не загрузился. Нажмите «Повторить»."));
    }
  }, []);
  // Правило видит вызов функции, которая где-то внутри трогает состояние, и
  // считает его синхронным setState в теле эффекта. На деле все setState здесь
  // стоят после await fetch — то есть уже в колбэке внешнего события.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadMechanics().catch(() => undefined); }, [loadMechanics]);

  async function reloadMechanics() {
    // Один и тот же запрос, одна и та же обработка сбоя: раньше эта копия
    // молчала при ошибке, и список после изменений оставался старым без слов.
    await loadMechanics();
  }

  async function addMechanic(event: React.FormEvent) {
    event.preventDefault();
    setMechanicBusy(true); setMechanicMessage("");
    try {
      const response = await fetch("/api/owner/employees", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(mechanicForm),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setMechanicMessage(payload.error ?? "Не удалось завести механика"); return; }
      setMechanicMessage(`${payload.mechanic.name} заведён — теперь он может войти по логину ${payload.mechanic.login}.`);
      setMechanicForm({ name: "", phone: "", login: "", password: "" });
      await reloadMechanics();
    } catch {
      setMechanicMessage("Сеть недоступна — повторите");
    } finally { setMechanicBusy(false); }
  }

  async function patchMechanic(id: number, changes: Record<string, unknown>, note: string) {
    setMechanicBusy(true); setMechanicMessage("");
    try {
      const response = await fetch("/api/owner/employees", {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, ...changes }),
      });
      const payload = await response.json().catch(() => ({}));
      setMechanicMessage(response.ok ? note : (payload.error ?? "Не удалось сохранить"));
      if (response.ok) await reloadMechanics();
    } catch {
      setMechanicMessage("Сеть недоступна — повторите");
    } finally { setMechanicBusy(false); }
  }

  async function resetMechanicPassword(mechanic: MechanicAccount) {
    const password = await askPrompt(`Новый пароль для «${mechanic.name}» (минимум 6 символов). Продиктуйте его механику лично.`, "", { title: "Новый пароль механика", inputLabel: "Пароль", confirmLabel: "Сохранить пароль" });
    if (password === null) return;
    if (password.trim().length < 6) { setMechanicMessage("Пароль должен быть не короче 6 символов"); return; }
    await patchMechanic(mechanic.id, { password }, `Пароль для «${mechanic.name}» изменён.`);
  }

  /**
   * Удаление — для карточек, заведённых по ошибке. Сервер откажет, если за
   * механиком уже есть работы или начисления: такого только отключают.
   */
  async function removeMechanic(mechanic: MechanicAccount) {
    if (!await askConfirm(`Удалить карточку «${mechanic.name}» без следа? Подходит для заведённых по ошибке. Если за ним уже есть работы — удалить не выйдет, используйте «Отключить».`, { title: "Удалить механика?", confirmLabel: "Удалить", destructive: true })) return;
    setMechanicBusy(true); setMechanicMessage("");
    try {
      const response = await fetchWithTimeout("/api/owner/employees", {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: mechanic.id }),
      });
      const payload = await response.json().catch(() => ({}));
      setMechanicMessage(response.ok ? `«${mechanic.name}» удалён.` : (payload.error ?? `Не удалось удалить (ответ сервера ${response.status})`));
      if (response.ok) await reloadMechanics();
    } catch (cause) {
      setMechanicMessage(describeRequestError(cause, "Не удалось удалить — проверьте связь"));
    } finally { setMechanicBusy(false); }
  }

  async function toggleMechanic(mechanic: MechanicAccount) {
    if (mechanic.active && !await askConfirm(`Отключить доступ «${mechanic.name}»? Он не сможет войти, и на него нельзя будет назначать работы. История и начисления сохранятся.`, { title: "Отключить доступ сотрудника?", confirmLabel: "Отключить доступ", destructive: true })) return;
    await patchMechanic(mechanic.id, { active: !mechanic.active }, mechanic.active ? `«${mechanic.name}» отключён.` : `«${mechanic.name}» снова работает.`);
  }

  /**
   * Отметить выплату механику за выбранный период. Начисления переходят в
   * «выплачено», сумма и состав уходят в журнал — потом видно, за что
   * заплатили такого-то числа.
   */
  async function payMechanic(employeeId: number, name: string, dueTiyn: number) {
    if (!await askConfirm(`Отметить выплату «${name}» на ${formatMoney(dueTiyn)} за выбранный период? Начисления перейдут в «выплачено».`, { title: "Зафиксировать выплату?", confirmLabel: "Выплата произведена" })) return;
    setPayrollBusy(employeeId);
    setPayrollError("");
    const query = periodQuery(periodPreset);
    const bounds = new URLSearchParams(query.startsWith("?") ? query.slice(1) : "");
    // Кнопку блокирует запрос, и разблокировать её обязан любой исход. Раньше
    // обрыв связи или ответ не в JSON прерывал функцию до снятия блокировки:
    // кнопка навсегда оставалась в «Отмечаем…», и было непонятно, дошла
    // выплата до базы или нет.
    try {
      const response = await fetchWithTimeout("/api/owner/payroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ employeeId, from: bounds.get("from") ?? undefined, to: bounds.get("to") ?? undefined }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (response.status === 401) { setSessionExpired(true); return; }
      if (!response.ok) { setPayrollError(payload.error ?? "Выплата не отмечена — повторите"); return; }
      setPayrollError("");
      await load();
    } catch (cause) {
      setPayrollError(describeRequestError(cause, "Выплата не отмечена — повторите"));
    } finally {
      setPayrollBusy(0);
    }
  }

  async function mergeCustomers(keep: { id: number; name: string }, merge: { id: number; name: string }, confirmDifferentIin = false) {
    if (!confirmDifferentIin && !await askConfirm(`Объединить «${merge.name}» (#${merge.id}) в «${keep.name}» (#${keep.id})? Машины, заказы, история и приложение переедут. Слияние можно откатить.`, { title: "Объединить карточки клиентов?", confirmLabel: "Объединить", destructive: true })) return;
    const response = await fetch("/api/owner/duplicates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keepId: keep.id, mergeId: merge.id, confirmDifferentIin }) });
    // Ответ не в JSON (служебная страница платформы на сбое) раньше обрывал
    // функцию на разборе, и рядом с кнопкой не появлялось вообще ничего.
    const payload = await response.json().catch(() => ({})) as { error?: string; moved?: Record<string, number> };
    // Разные ИИН — почти всегда разные люди. Спрашиваем второй раз, прямо
    // называя цифры, и только тогда объединяем.
    if (!response.ok && !confirmDifferentIin && /разные ИИН/.test(payload.error ?? "")) {
      if (await askConfirm(`${payload.error}

Объединить всё равно?`, { title: "У клиентов разные ИИН", destructive: true, confirmLabel: "Всё равно объединить" })) await mergeCustomers(keep, merge, true);
      else setSettingsMessage("Слияние отменено");
      return;
    }
    const moved = Object.values((payload.moved ?? {}) as Record<string, number>).reduce((sum, value) => sum + Number(value), 0);
    setSettingsMessage(response.ok
      ? `Клиенты объединены: перенесено записей — ${moved}. Ошиблись — нажмите «Откатить слияние».`
      : payload.error ?? "Не удалось объединить");
    if (response.ok) setLastMerge({ id: merge.id, name: merge.name });
    // Перечитывание вкладки говорит о своей неудаче само; пробрасывать её
    // дальше незачем — иначе поверх результата слияния всплывает служебное
    // «Действие не выполнено» от общего сторожа страницы.
    await loadSettingsExtras().catch(() => undefined);
  }

  /** Откат слияния: записи возвращаются по снимку из журнала. */
  async function undoMerge(mergeId: number, name: string) {
    if (!await askConfirm(`Откатить слияние карточки «${name}» (#${mergeId})? Машины и история вернутся обратно.`, { title: "Вернуть карточки как было?", confirmLabel: "Откатить слияние" })) return;
    const response = await fetch("/api/owner/duplicates", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mergeId }) });
    const payload = await response.json().catch(() => ({})) as { error?: string; moved?: Record<string, number> };
    const moved = Object.values((payload.moved ?? {}) as Record<string, number>).reduce((sum, value) => sum + Number(value), 0);
    setSettingsMessage(response.ok ? `Слияние откачено: возвращено записей — ${moved}` : payload.error ?? "Не удалось откатить");
    if (response.ok) setLastMerge(null);
    await loadSettingsExtras().catch(() => undefined);
  }

  /**
   * «Подключён / не подключён» в настройках — из общего состояния канала, а
   * оно меняется проверкой и тестом. Перечитываем только эти два поля: форма
   * настроек могла быть уже исправлена и ещё не сохранена.
   */
  async function refreshChannelFlags() {
    const response = await fetchWithTimeout("/api/owner/settings", { cache: "no-store" }).catch(() => null);
    const payload = response && response.ok ? await response.json().catch(() => null) as { settings?: Partial<OwnerSettings> } | null : null;
    const fresh = payload?.settings;
    if (!fresh) return;
    setSettings((current) => current ? { ...current, whatsappConnected: Boolean(fresh.whatsappConnected), whatsappConfigured: fresh.whatsappConfigured ?? current.whatsappConfigured } : current);
  }

  /** Состояние канала: спрашиваем Wappi, подключён ли телефон профиля. */
  async function checkWhatsapp() {
    setWhatsappBusy(true);
    const status = await fetch("/api/owner/whatsapp", { cache: "no-store" }).then((response) => response.json()).catch(() => null);
    setWhatsappBusy(false);
    if (status) setWhatsappCheck({ authorized: Boolean(status.authorized), detail: String(status.detail ?? ""), profileHint: String(status.profileHint ?? "") });
    await refreshChannelFlags();
  }


  async function saveServicePrices(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!servicePrices) return;
    setServicePricesBusy(true);
    setServicePricesMessage("");
    try {
      const pricesKzt = Object.fromEntries(servicePrices.map((service) => [service.id, Math.max(0, Math.round(Number(service.priceKzt.replace(/\s/g, "").replace(",", ".")) || 0))]));
      const response = await fetchWithTimeout("/api/owner/extra-service-prices", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pricesKzt }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setServicePricesMessage(payload.error ?? "Прайс не сохранился"); return; }
      setServicePricesMessage("Прайс сохранён — приёмка считает по нему с этой минуты");
      await loadServicePrices();
    } catch (cause) {
      setServicePricesMessage(describeRequestError(cause, "Прайс не сохранился — проверьте связь"));
    } finally {
      setServicePricesBusy(false);
    }
  }

  /** Вечерняя сводка — прислать сейчас, не дожидаясь 20:00. */
  async function sendDigestNow() {
    if (!settings?.ownerAlertPhone) { setSettingsMessage("Сначала сохраните телефон владельца"); return; }
    setWhatsappBusy(true);
    const response = await fetch("/api/owner/daily-digest", { method: "POST" });
    const payload = await response.json().catch(() => ({}));
    setWhatsappBusy(false);
    setSettingsMessage(response.ok ? "Сводка за сегодня отправлена в WhatsApp" : (payload.error ?? "Сводку отправить не удалось"));
  }

  /** Пробное сообщение себе: единственный честный ответ на «а дойдёт ли». */
  async function sendWhatsappTest() {
    if (!settings?.ownerAlertPhone) { setSettingsMessage("Сначала сохраните телефон владельца"); return; }
    setWhatsappBusy(true);
    const response = await fetch("/api/owner/whatsapp", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: settings.ownerAlertPhone }),
    });
    const payload = await response.json().catch(() => ({}));
    setWhatsappBusy(false);
    setSettingsMessage(response.ok ? `Проверочное сообщение отправлено на ${payload.phone}` : (payload.error ?? "Отправить не удалось"));
    if (payload.status) setWhatsappCheck({ authorized: Boolean(payload.status.authorized), detail: String(payload.status.detail ?? ""), profileHint: String(payload.status.profileHint ?? "") });
    // Тест ушёл — канал снова «подключён» для всех; не ушёл — наоборот.
    await refreshChannelFlags();
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings) return;
    // Пока сохранение идёт, кнопка заблокирована и об этом написано. Раньше
    // признака работы не было вовсе: при медленном ответе владелец нажимал
    // «Сохранить» второй раз и отправлял вторую такую же запись, а на сбое,
    // когда сервер отвечал не JSON-ом, функция прерывалась на разборе — и
    // рядом с кнопкой не появлялось ни «Сохранено», ни причины отказа.
    setSettingsBusy(true);
    setSettingsMessage("");
    try {
      const response = await fetchWithTimeout("/api/owner/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mechanicEarningPerItemKzt: settings.mechanicEarningPerItemKzt,
          mechanicEarningFiltersKzt: settings.mechanicEarningFiltersKzt,
          ownerAlertPhone: settings.ownerAlertPhone,
          // Порог остатка больше не редактируется (поле убрано) — и не шлём:
          // API оставил его необязательным ради совместимости.
          errorAlertsEnabled: settings.errorAlertsEnabled,
        dailyDigestEnabled: settings.dailyDigestEnabled ?? true,
          // Порог «фильтр заканчивается» — склад, приёмка и вечерняя сводка.
          ...(settings.partsLowStockQuantity !== undefined ? { partsLowStockQuantity: settings.partsLowStockQuantity } : {}),
        }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; settings?: OwnerSettings };
      if (response.status === 401) { setSessionExpired(true); return; }
      if (!response.ok || !payload.settings) { setSettingsMessage(payload.error ?? "Настройки не сохранились — повторите"); return; }
      setSettings(payload.settings);
      setSettingsMessage("Сохранено");
    } catch (cause) {
      setSettingsMessage(describeRequestError(cause, "Настройки не сохранились — повторите"));
    } finally {
      setSettingsBusy(false);
    }
  }

  /**
   * Сводка — единственное, чего ждёт первый экран.
   *
   * Раньше отсюда уходило сразу семь запросов, и «Собираем показатели…» висело,
   * пока не ответят все. Половина из них — склад, настройки, дубли — нужна на
   * других вкладках, а на боевой базе одно соединение на инстанс: чужие
   * запросы стояли в той же очереди, что и показатели, и удлиняли ожидание.
   */
  const load = useCallback(() => {
    const query = periodQuery(periodPreset);
    // Запомненные цифры этого периода — на экран сразу. Свежие придут следом и
    // заменят их молча; пустой экран с крутилкой владелец видит только в самый
    // первый раз.
    const remembered = readViewCache<OwnerData>(`owner:${periodPreset}`);
    if (remembered) {
      setData(remembered);
      setPageError("");
    }
    // Каждому запросу — свой номер, применяется только ответ на последний.
    // Сводка за «Всё время» тяжелее сводки за «Сегодня», и после быстрого
    // переключения периодов поздний ответ затирал ранний: подпись говорила
    // «сегодня», а цифры сами подменялись итогом за всё время.
    const sequence = ++summarySequence.current;
    return fetchForScreen(`/api/owner/summary${query}`, { cache: "no-store" })
      .then(async (response) => {
        if (sequence !== summarySequence.current) return null;
        // Фоновая загрузка не уводит со страницы сама: раньше 401 здесь
        // молча делал переход на вход, и владелец видел, как кабинет
        // «сам перезагрузился», не успев ничего прочитать.
        if (response.status === 401) {
          setSessionExpired(true);
          return null;
        }
        if (!response.ok) throw new Error("Не удалось обновить данные владельца");
        return await response.json() as OwnerData;
      })
      .then((nextData) => {
        if (!nextData) return;
        setData(nextData);
        writeViewCache(`owner:${periodPreset}`, nextData);
        setPageError("");
        // Сервер снова принял вход — плашку про вход убираем: владелец мог
        // войти в соседней вкладке и вернуться сюда по кнопке «Обновить».
        setSessionExpired(false);
      })
      .catch((error: unknown) => {
        if (sequence !== summarySequence.current) return;
        // Когда на экране уже есть цифры, сорвавшееся обновление — не авария:
        // показанное осталось верным на момент последней удачной загрузки.
        // Красная плашка поверх работающего экрана только пугала.
        setPageError(describeRequestError(error, remembered
          ? "Цифры могли устареть: обновить не удалось"
          : "Не удалось обновить данные владельца"));
      });
  }, [periodPreset]);
  useEffect(() => { void load(); }, [load]);
  // Склад и заказы меняются с другого экрана (склад, приёмка, механик): кабинет
  // владельца подтягивает сводку сам — при возврате на вкладку и раз в минуту,
  // иначе открытые бочки в обзоре расходились с тем, что видно на складе.
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") void load().catch(() => undefined); };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); window.removeEventListener("focus", refresh); };
  }, [load]);

  // Вкладка открылась — подтягиваем её данные, но только один раз за сессию.
  const loadedViews = useRef<Set<OwnerView>>(new Set());
  // Отметка «загружено» ставится ПОСЛЕ успешного ответа. Если пометить раньше,
  // один сорвавшийся запрос оставит вкладку пустой навсегда: каталог масла в
  // приёмке бочки окажется пуст, а второй попытки уже не будет.
  const loadViewData = useCallback(async (view: OwnerView) => {
    if (loadedViews.current.has(view)) return;
    if (view === "settings") { await loadSettingsExtras(); loadedViews.current.add(view); }
  }, [loadSettingsExtras]);
  useEffect(() => { void loadViewData(ownerView).catch(() => undefined); }, [ownerView, loadViewData]);

  /** То же для настроек: кнопка «Повторить» рядом с сообщением об ошибке. */
  const reloadSettings = useCallback(async () => {
    loadedViews.current.delete("settings");
    try {
      await loadSettingsExtras();
      loadedViews.current.add("settings");
    } catch {
      // Сообщение уже показано, вкладка осталась незагруженной.
    }
  }, [loadSettingsExtras]);

  // Раньше здесь стоял запрет: нет сводки — нет страницы. Из-за одной медленной
  // выборки владелец не мог ни механика завести, ни настройки открыть. Теперь
  // экран работает сразу, а про цифры честно сказано, что они ещё едут.
  const data = summary ?? EMPTY_OWNER_DATA;
  // Витрина обзора: какая бочка сейчас открыта и насколько полна. Остаётся у
  // владельца — это взгляд на цех, а не работа со складом.
  // Открытых бочек в цеху обычно несколько — показываем все, а не последнюю:
  // одна карточка «Vega Lube 200 л из 200 л» при десяти открытых бочках
  // вводила владельца в заблуждение. Канистры сюда не идут — это склад.
  const isDrum = (container: OwnerData["containers"][number]) => (container.kind ?? (container.nominalMl >= 20_000 ? "drum" : "canister")) === "drum";
  const openBarrels = useMemo(() => data.containers
    .filter((container) => container.status === "open" && container.remainingMl > 0 && isDrum(container))
    .sort((left, right) => (left.remainingMl / left.nominalMl) - (right.remainingMl / right.nominalMl)), [data.containers]);
  const sealedBarrels = useMemo(() => data.containers.filter((container) => container.status === "sealed" && isDrum(container)), [data.containers]);
  const canisters = useMemo(() => data.containers.filter((container) => !isDrum(container) && container.status !== "empty" && container.status !== "quarantine" && container.remainingMl > 0), [data.containers]);
  // Товара на складе по закупке — та же цифра, что на странице «Склад»: остаток × закупка литра.
  const stockCostTiyn = useMemo(() => data.containers
    .filter((container) => container.status !== "empty" && container.status !== "quarantine")
    .reduce((sum, container) => sum + Math.round((container.remainingMl / 1000) * (container.costPerLiterTiyn ?? 0)), 0), [data.containers]);
  const barrel = openBarrels[0] ?? [...sealedBarrels].reverse()[0];
  const fill = barrel ? Math.round((barrel.remainingMl / barrel.nominalMl) * 100) : 0;
  const currentView = ownerViews.find((view) => view.id === ownerView)!;
  const paymentTotal = data.revenueByMethod.reduce((total, row) => total + row.amountTiyn, 0);
  const maxMechanicJobs = Math.max(1, ...data.earningsByMechanic.map((row) => row.jobs));
  // Запрос приводится к нижнему регистру один раз, а не заново на каждой строке.
  const orderNeedle = useMemo(() => orderSearch.trim().toLocaleLowerCase("ru"), [orderSearch]);
  const displayedOrders = useMemo(() => data.orders.filter((order) =>
    `${order.code} ${order.make} ${order.model} ${order.plate} ${order.mechanicName}`.toLocaleLowerCase("ru").includes(orderNeedle)),
    [data.orders, orderNeedle]);
  // Что не посчиталось. Старый ответ из кэша списка не несёт — тогда
  // собираем его из прежних признаков, чтобы предупреждение не пропало.
  const degraded = useMemo(() => data.degraded ?? [
    ...(data.oilMargin?.unavailable ? [{ block: "oilMargin", label: "маржа по маслу", reason: "database" as const }] : []),
    ...(data.warranty?.unavailable ? [{ block: "warranty", label: "переделки по гарантии", reason: "database" as const }] : []),
    ...(data.oilSales?.unavailable ? [{ block: "oilSales", label: "продажи масла со склада", reason: "database" as const }] : []),
    ...(data.partSales?.unavailable ? [{ block: "partSales", label: "детали со склада", reason: "database" as const }] : []),
  ], [data.degraded, data.oilMargin, data.warranty, data.oilSales, data.partSales]);
  const calculationFailures = degraded.filter((entry) => entry.reason === "calculation").map((entry) => entry.label);
  const databaseFailures = degraded.filter((entry) => entry.reason !== "calculation").map((entry) => entry.label);
  const cashFailures = degraded.filter((entry) => /Cash$/.test(entry.block) || entry.block === "oilSales" || entry.block === "partSales").map((entry) => entry.label);

  return (
    <main className="app-shell owner-theme" data-owner-view={ownerView}>
      <section className="page-intro owner-intro">
        <div><span className="eyebrow">Центр управления · владелец</span><h1>{currentView.title}</h1><p>{currentView.description}</p></div>
        <div className="ow-header-actions"><button className="refresh-button" disabled={refreshing} onClick={async () => { setRefreshing(true); try { await load(); } finally { setRefreshing(false); } }}><RefreshCw size={16} className={refreshing ? "spin" : ""} /> {refreshing ? "Обновляем" : "Обновить"}</button>{/* Ссылка мягкая: обычный <a> перезагружал документ целиком и стирал
            незаконченную приёмку менеджера вместе со всей страницей. */}
        <Link href="/owner/day" className="ow-intake-action"><CalendarClock size={17} /> День по операциям</Link><Link href="/storage" className="ow-intake-action"><Boxes size={17} /> Склад</Link><Link href="/manager" className="ow-intake-action">В приёмку <ArrowRight size={17} /></Link></div>
      </section>
      {/* Канал WhatsApp и недоставленное клиентам — на любой вкладке кабинета:
          25–29.09 канал лежал пять дней, а здесь горело «Wappi подключён». */}
      <WhatsappStatusBanner />

      <nav className="ow-tabs" id="owner-tabs" aria-label="Разделы управления">{ownerViews.map(({ id, label, icon: Icon }) => <button type="button" key={id} aria-pressed={ownerView === id} onClick={() => chooseView(id)}><Icon size={18} /><span>{label}</span>{id === "team" && <em>{mechanics.filter((mechanic) => mechanic.active).length}</em>}</button>)}</nav>
      {/* Быстрый переход по блокам открытого раздела: страница длинная, а листать
          до склада или аудита через весь экран — без этого никак. Полоса липкая. */}
      <nav className="ow-quicknav" aria-label="Быстрый переход">
        {(ownerView === "overview"
          ? [["owner-overview", "Период"], ["ow-oil", "Масло"], ["ow-messages", "Сообщения"], ["ow-orders", "Заказы"], ["ow-stock", "Склад"], ["ow-clients", "Клиенты"], ["ow-reminders", "Напоминания"]]
          : ownerView === "team"
            ? [["owner-payroll", "Зарплата"], ["owner-team", "Механики"]]
            : ownerView === "accounting"
              ? [["owner-accounting", "Касса и продажи"]]
              : [["owner-settings", "Настройки"], ["owner-service-prices", "Прайс работ"], ["ow-duplicates", "Дубли"], ["ow-errors", "Ошибки"], ["owner-audit", "Аудит"]]
        ).map(([anchor, label]) => <button type="button" key={anchor} onClick={() => document.getElementById(anchor)?.scrollIntoView({ behavior: "smooth", block: "start" })}>{label}</button>)}
        <Link href="/storage" className="ow-quicknav-link"><Boxes size={14} /> Открыть склад</Link>
        <button type="button" className="ow-quicknav-top" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })} aria-label="Наверх">↑</button>
      </nav>
      {/* Вход — по кнопке, а не сам собой. Уводить человека со страницы из-за
          фонового запроса нельзя: он теряет то, на чём остановился, и это
          выглядит как самопроизвольная перезагрузка кабинета. */}
      {sessionExpired && <div className="warning-box ow-global-notice" role="alert">
        <AlertTriangle size={18} />
        <div>
          <strong>Кабинет владельца не отвечает на ваш вход</strong>
          <small>Вход сотрудника живёт 12 часов, и этот раздел открывается только под владельцем. Войдите заново — вернётесь сюда же.</small>
        </div>
        <button type="button" className="refresh-button" onClick={() => router.replace("/staff-login?next=/owner")}>Войти</button>
      </div>}
      {pageError && <div className={summary ? "warning-box ow-global-notice" : "error-box ow-global-notice"} role={summary ? "status" : "alert"}>
        <CircleAlert size={18} /> {pageError}
        {summary && <button type="button" className="refresh-button" onClick={() => void load()}><RefreshCw size={14} /> Обновить</button>}
      </div>}
      <div className="ow-period-row" hidden={ownerView === "settings" || ownerView === "accounting"}>
      <section className="owner-period-switch" id="owner-overview" aria-label="Период отчёта">
        {(["today", "week", "month", "all"] as PeriodPreset[]).map((preset) => (
          <button key={preset} type="button" aria-pressed={preset === periodPreset} className={preset === periodPreset ? "period-chip active" : "period-chip"} onClick={() => setPeriodPreset(preset)}>{periodLabels[preset]}</button>
        ))}
      </section>
      <span className="ow-period-caption"><span /> Показатели за период: <strong>{periodLabels[periodPreset].toLocaleLowerCase("ru")}</strong></span>
      </div>

      {/* Цифры приходят отдельно от страницы: пока они в пути или не пришли
          вовсе, об этом сказано прямо — нули без пояснения читаются как факт. */}
      {!summary && <div className={pageError ? "error-box" : "warning-box"} role="status" style={{ marginBottom: 18 }}>
        {pageError ? <AlertTriangle size={18} /> : <LoaderCircle className="spin" size={18} />}
        <div>
          <strong>{pageError ? "Показатели не загрузились" : "Собираем показатели…"}</strong>
          <small>{pageError || "Работа с механиками, складом и настройками уже доступна — цифры появятся, как только придут."}</small>
        </div>
        <button type="button" className="refresh-button" onClick={() => void load()}><RefreshCw size={15} /> Повторить</button>
      </div>}
      {/* Бухгалтерия монтируется только на своей вкладке: сводка за период —
          отдельный запрос, грузить его вместе с обзором незачем. */}
      {ownerView === "accounting" && <AccountingPanel onSessionExpired={() => setSessionExpired(true)} />}
      <section className="metric-grid" hidden={ownerView !== "overview"}>
        <article className="metric-card dark"><span><Banknote /> Выручка</span><strong>{formatMoney(data.metrics.revenueTiyn)}</strong><small><ArrowUpRight /> {data.metrics.revenueIncomplete ? "⚠ Без продаж со склада — они не посчитались, см. предупреждение ниже" : (data.metrics.refundsTiyn ?? 0) > 0 ? `Возвраты −${formatMoney(data.metrics.refundsTiyn ?? 0)} · чистыми ${formatMoney(data.metrics.netRevenueTiyn ?? data.metrics.revenueTiyn)}` : "Работы, доплаты и масло со склада"}</small></article>
        <article className="metric-card"><span><ChartNoAxesCombined /> Закрытые работы</span><strong>{data.metrics.completedJobs}</strong><small><Activity /> В работе сейчас: {data.metrics.openJobs} · продаж со склада {data.metrics.warehouseSales}</small></article>
        <article className="metric-card"><span><Droplets /> Списано масла</span><strong>{formatLiters(data.metrics.usedMl)}</strong><small><ArrowDownRight /> По закрытым работам</small></article>
        <article className="metric-card"><span><UserRoundCheck /> Начислено механикам</span><strong>{formatMoney(data.earnings.totalTiyn)}</strong><small>{data.earnings.jobs} выполненных работ{Number(data.earnings.legacyTiyn ?? 0) > 0 ? ` · из них ${formatMoney(Number(data.earnings.legacyTiyn))} по старому потоку заказов — в ведомости их нет` : ""}</small></article>
      </section>

      {/* Отказ выборки нельзя показывать нулём: «маржа 0» или «продаж со склада
          нет» читаются как факт. Названо, что не посчиталось и что с этим делать:
          сбой расчёта повтором не лечится, заминка базы — лечится. */}
      {degraded.length > 0 && <div className="warning-box" role="status" hidden={ownerView !== "overview"} style={{ marginBottom: 18 }}>
        <AlertTriangle size={18} />
        <div>
          <strong>Не все показатели посчитались — остальные цифры верные</strong>
          {calculationFailures.length > 0 && <small>Ошибка расчёта: {calculationFailures.join(", ")}. Сбой записан в «Ошибки системы» — покажите его разработчику; «Обновить» здесь не поможет.</small>}
          {databaseFailures.length > 0 && <small>База не ответила: {databaseFailures.join(", ")}. Нажмите «Обновить», чтобы досчитать.</small>}
          {data.metrics.revenueIncomplete && <small>Пока блок не посчитан, выручка и касса ниже показаны без продаж со склада.</small>}
        </div>
        {calculationFailures.length > 0 && <button type="button" className="refresh-button" onClick={() => { chooseView("settings"); window.setTimeout(() => document.getElementById("ow-errors")?.scrollIntoView({ block: "start" }), 50); }}>Ошибки системы</button>}
      </div>}
      {Number(data.oilMargin?.soldMl ?? 0) > 0 && (
        <section className="panel ow-margin-panel" id="ow-oil" hidden={ownerView !== "overview"} style={{ marginBottom: 22 }}>
          <div className="panel-heading"><div><span className="eyebrow">Масло за период</span><h2>Сколько заработали на самом масле</h2></div></div>
          <div className="owner-cash-grid">
            <article className="metric-card"><span>Залито и продано</span><strong>{formatLiters(data.oilMargin.soldMl)}</strong><small>по закрытым работам и рознице</small></article>
            <article className="metric-card"><span>Обошлось</span><strong>{formatMoney(data.oilMargin.costTiyn)}</strong><small>по закупочной цене партий</small></article>
            <article className="metric-card dark"><span>Маржа на масле</span><strong>{formatMoney(data.oilMargin.retailTiyn - data.oilMargin.costTiyn)}</strong><small>розница {formatMoney(data.oilMargin.retailTiyn)} минус закупка</small></article>
          </div>
          {data.oilMargin.withoutShelfSales && (
            <p className="subtle">⚠ Продажи со склада не посчитались — здесь только масло, залитое на посту.</p>
          )}
          {data.oilMargin.unpricedMl > 0 && (
            <p className="subtle">У {formatLiters(data.oilMargin.unpricedMl)} закупочная цена не проставлена — эта часть считается бесплатной, и маржа завышена. Цена указывается при приёмке бочки.</p>
          )}
          {Number(data.oilMargin.todayPricedMl ?? 0) > 0 && (
            <p className="subtle">{formatLiters(Number(data.oilMargin.todayPricedMl))} списаны до того, как цена стала записываться при списании, — они посчитаны по сегодняшней наценке и при её смене пересчитаются. Новые списания держат свою цену.</p>
          )}
        </section>
      )}
      {((data.messaging?.reminders.sent ?? 0) > 0 || (data.messaging?.outreach.sent ?? 0) > 0) && (
        <section className="panel" id="ow-messages" hidden={ownerView !== "overview"} style={{ marginBottom: 18 }}>
          <div className="panel-heading"><div><span className="eyebrow">Сообщения клиентам</span><h2>Возвращаются ли после напоминаний</h2></div></div>
          <div className="metric-grid">
            {(["reminders", "outreach"] as const).map((kind) => {
              const row = data.messaging![kind];
              const rate = row.matured > 0 ? Math.round(row.returned / row.matured * 100) : null;
              return <article className="metric-card" key={kind}>
                <span>{kind === "reminders" ? "Автонапоминания" : "Рассылка сегментам"}</span>
                <strong>{rate === null ? "—" : `${rate} %`}</strong>
                <small>отправлено {row.sent}{row.matured < row.sent ? `, окно 30 дней закрылось у ${row.matured}` : ""}{row.matured > 0 ? ` · вернулись ${row.returned} из ${row.matured}` : " · рано судить: 30 дней ещё не прошло"}</small>
              </article>;
            })}
          </div>
          <p className="subtle">«Вернулся» — закрытая работа или запись по этой машине в течение 30 дней после сообщения. По этим цифрам и стоит двигать пороги «потерян» (сейчас 60 дней) и паузу между сообщениями (30 дней), а не наугад.</p>
        </section>
      )}
      {data.alerts?.ownerPhoneMissing && (
        <div className="warning-box" role="status" hidden={ownerView !== "overview"} style={{ marginBottom: 18 }}>
          <AlertTriangle size={18} />
          <div>
            <strong>Не указан телефон владельца для алертов</strong>
            <small>Вечерняя сводка и низкие оценки уходят в WhatsApp на этот номер — сейчас они молчат. Впишите его в «Настройках».</small>
          </div>
        </div>
      )}
      {Number(data.laborDiscount?.jobs ?? 0) > 0 && (
        <div className="warning-box" role="status" hidden={ownerView !== "overview"} style={{ marginBottom: 18 }}>
          <AlertTriangle size={18} />
          <div>
            <strong>Работы ниже прайса: {data.laborDiscount!.jobs} {data.laborDiscount!.jobs === 1 ? "заказ" : data.laborDiscount!.jobs < 5 ? "заказа" : "заказов"} · −{formatMoney(data.laborDiscount!.discountTiyn)}</strong>
            <small>Менеджер правил цену работы на приёмке. Это скидка от прайса, не ошибка кассы — но посмотреть, кому и за что, стоит.</small>
          </div>
        </div>
      )}
      {Number(data.warranty?.jobs ?? 0) > 0 && (
        <div className="warning-box" role="status" hidden={ownerView !== "overview"} style={{ marginBottom: 18 }}>
          <AlertTriangle size={18} />
          <div>
            <strong>Переделки по гарантии: {data.warranty.jobs} · {formatLiters(data.warranty.lostMl)} · {formatMoney(data.warranty.lostTiyn)}</strong>
            <small>{data.warrantyByMechanic.map((row) => `${row.name} — ${row.jobs}`).join(" · ") || "Расход сервиса на собственный брак"}</small>
          </div>
        </div>
      )}
      {data.metrics.pendingRevenueTiyn > 0 && <div className="warning-box" role="status" hidden={ownerView !== "overview"} style={{ marginBottom: 18 }}><AlertTriangle size={18} /><div><strong>Принято, работа не закрыта: {formatMoney(data.metrics.pendingRevenueTiyn)}</strong><small>Эти деньги в выручку не входят — работа ещё не сделана.</small></div></div>}
      {(data.ratings?.count ?? 0) > 0 && (
        <section className="panel ow-ratings" hidden={ownerView !== "overview"} style={{ marginBottom: 18 }}>
          <div className="panel-heading"><div><span className="eyebrow">Оценки клиентов</span><h2>{data.ratings!.average?.toFixed(1)} из 5 <small>· {data.ratings!.count} {data.ratings!.count === 1 ? "оценка" : data.ratings!.count < 5 ? "оценки" : "оценок"}</small></h2></div></div>
          <div className="ow-rating-bars" aria-hidden="true">{[5, 4, 3, 2, 1].map((value) => { const share = data.ratings!.count ? (data.ratings!.distribution[String(value)] ?? 0) / data.ratings!.count : 0; return <div key={value}><span>{value}★</span><i><b style={{ width: `${Math.round(share * 100)}%`, background: value >= 4 ? "#1f7a3f" : value === 3 ? "#dba451" : "#b3261e" }} /></i><small>{data.ratings!.distribution[String(value)] ?? 0}</small></div>; })}</div>
          {data.ratings!.byMechanic.length > 1 && <p className="subtle">По механикам: {data.ratings!.byMechanic.map((row) => `${row.name} — ${row.average.toFixed(1)} (${row.count}${row.ranked === false ? ", мало оценок — не сравнивать" : ""})`).join(" · ")}</p>}
          {data.ratings!.recent.filter((row) => row.comment).slice(0, 5).map((row) => (
            <div key={`${row.jobCode}-${row.createdAt}`} className={`ow-rating-row ${row.score <= 3 ? "is-low" : ""}`}>
              <strong>{"★".repeat(row.score)}{"☆".repeat(5 - row.score)}</strong>
              <span>«{row.comment}»</span>
              <small>{row.customerName} · {row.make} {row.model} · {row.mechanicName || "механик не указан"} · {new Date(row.createdAt).toLocaleDateString("ru-KZ", { day: "numeric", month: "short" })}</small>
            </div>
          ))}
        </section>
      )}

      <section className="ow-insights" hidden={ownerView !== "overview"}>
      <article className="panel ow-payment-panel">
        <div className="panel-heading"><div><span className="eyebrow">Структура оплат</span><h2>Как платят клиенты</h2></div><Banknote /></div>
        <div className="ow-payment-total"><strong>{formatMoney(paymentTotal)}</strong><span>зафиксировано за период</span></div>
        {data.revenueByMethod.length === 0
          ? <p className="muted">За период оплат не было.</p>
          : <><div className="ow-payment-stack" aria-hidden="true">{data.revenueByMethod.map((row, index) => <span key={row.method} style={{ flex: Math.max(0, row.amountTiyn), background: ["#db512b","#202d3e","#dba451","#617f9f","#83929e"][index % 5] }} />)}</div><div className="ow-payment-legend">{data.revenueByMethod.map((row,index) => <div key={row.method}><i style={{ background: ["#db512b","#202d3e","#dba451","#617f9f","#83929e"][index % 5] }} /><span>{paymentMethodLabels[row.method] ?? row.method}<small>Операций: {row.payments}</small></span><strong>{formatMoney(row.amountTiyn)}<small>{paymentTotal > 0 ? Math.round(row.amountTiyn / paymentTotal * 100) : 0}%</small></strong></div>)}</div></>}
        {(data.refunds?.count ?? 0) > 0 && <div className="ow-payment-legend ow-refunds" style={{ marginTop: 10 }}>
          {data.refunds!.byMethod.map((row) => <div key={`refund-${row.method}`}><i style={{ background: "#b3261e" }} /><span>Возврат · {paymentMethodLabels[row.method] ?? row.method}<small>Операций: {row.refunds}</small></span><strong>−{formatMoney(row.amountTiyn)}</strong></div>)}
          <div><i style={{ background: "#1f7a3f" }} /><span>Касса чистыми<small>Принято минус возвраты</small></span><strong>{formatMoney(paymentTotal - data.refunds!.totalTiyn)}</strong></div>
        </div>}
        {cashFailures.length > 0 && <p className="ow-chart-note" role="status">⚠ Касса неполная: не посчитались {cashFailures.join(", ")}. Сумма выше — без них.</p>}
        {(data.oilSales?.count ?? 0) > 0 && <p className="ow-chart-note">В том числе масло со склада: {data.oilSales!.count} {data.oilSales!.count === 1 ? "продажа" : data.oilSales!.count < 5 ? "продажи" : "продаж"} · {data.oilSales!.litres.toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л · {formatMoney(data.oilSales!.revenueTiyn)}{data.oilSales!.unpaidTiyn > 0 ? ` · опт под запись ${formatMoney(data.oilSales!.unpaidTiyn)} (в кассе нет)` : ""}{(data.oilSales!.returnedCount ?? 0) > 0 ? ` · возвращено ${formatMoney(data.oilSales!.returnedTiyn)}` : ""}.</p>}
        {(data.oilSales?.writtenOffTiyn ?? 0) > 0 && <p className="ow-chart-note">Списан долг СТО за масло: {formatMoney(data.oilSales!.writtenOffTiyn ?? 0)} ({data.oilSales!.writtenOffCount ?? 0} шт). Денег за это масло не было — в кассе и выручке его нет, в марже оно стоит закупкой.</p>}
        {((data.partSales?.count ?? 0) > 0 || (data.partSales?.unpaidTiyn ?? 0) > 0) && <p className="ow-chart-note">Детали заказ-нарядов: {data.partSales!.count} {data.partSales!.count === 1 ? "продажа" : data.partSales!.count < 5 ? "продажи" : "продаж"} · {formatMoney(data.partSales!.revenueTiyn)}{data.partSales!.unpaidTiyn > 0 ? ` · СТО под запись ${formatMoney(data.partSales!.unpaidTiyn)} (в кассе нет)` : ""}.</p>}
        {(data.refunds?.cancelledKeptTiyn ?? 0) > 0 && <p className="ow-chart-note">Деньги по отменённым заказам, которые не вернули: {formatMoney(data.refunds!.cancelledKeptTiyn)}. В выручке за работу их нет — решите, вернуть их или оставить за отмену.</p>}
        <p className="ow-chart-note">Включая принятые оплаты по незакрытым работам. Это не равно выручке.{data.refunds?.unavailable ? " Возвраты за период не посчитались." : ""}</p>
      </article>
      <article className="panel ow-team-chart">
        <div className="panel-heading"><div><span className="eyebrow">Результат команды</span><h2>Работы по механикам</h2></div><UserRoundCheck /></div>
        {data.earningsByMechanic.length === 0 ? <div className="empty-state"><UserRoundCheck /> За период выполненных работ пока нет.</div> : data.earningsByMechanic.map((row,index) => <div className="ow-team-bar" key={row.employeeId}><span className="ow-avatar">{row.name.trim().slice(0,1)}</span><div><div className="ow-team-bar-title"><strong>{row.name}</strong><b>{row.jobs} <small>работ</small></b></div><div className="ow-team-track" aria-hidden="true"><i style={{ width: `${row.jobs / maxMechanicJobs * 100}%`, background: index === 0 ? "#d8522c" : "#8495a9" }} /></div><small>Начислено {formatMoney(row.accruedTiyn)}</small></div></div>)}
        <button type="button" className="ow-text-action" onClick={() => chooseView("team")}>Команда и выплаты <ArrowRight size={16} /></button>
      </article>
      </section>

      <div hidden={ownerView !== "team"}>
        {/* Та же история, что видит механик у себя, только по всему сервису:
            день, неделя, месяц, с выбором даты и перелистыванием. */}
        <JobHistoryPanel title="Что сделали механики" showMechanic />
      </div>
      <section className="panel" id="owner-payroll" hidden={ownerView !== "team"} style={{ marginBottom: 22 }}>
        <div className="panel-heading"><div><span className="eyebrow">Зарплата</span><h2>Механики за период</h2></div></div>
        {payrollError && <div className="error-box"><CircleAlert size={17} /> {payrollError}</div>}
        {data.earningsByMechanic.length === 0
          ? <p className="muted">За период начислений не было.</p>
          : <div className="owner-payroll-list">{data.earningsByMechanic.map((row) => (
              <article className="owner-payroll-row" key={row.employeeId}>
                <div><strong>{row.name}</strong><small>{row.jobs} работ · начислено {formatMoney(row.accruedTiyn)} · выплачено {formatMoney(row.paidTiyn)}</small></div>
                <div className="owner-payroll-due"><span>К выплате</span><strong>{formatMoney(row.dueTiyn)}</strong></div>
                <button type="button" className="ghost-button" disabled={row.dueTiyn === 0 || payrollBusy === row.employeeId} onClick={() => payMechanic(row.employeeId, row.name, row.dueTiyn)}>
                  {payrollBusy === row.employeeId ? "Отмечаем…" : "Отметить выплаченным"}
                </button>
              </article>
            ))}</div>}
      </section>

      <section className="owner-grid ow-content-grid">
        <article className="panel orders-table-card" id="ow-orders" hidden={ownerView !== "overview"}>
          <div className="panel-heading"><div><span className="eyebrow">Журнал обслуживания</span><h2>Последние заказы</h2></div><span className="ow-result-count">{displayedOrders.length} из {data.orders.length}</span></div>
          <label className="ow-search"><Search size={18} /><input aria-label="Поиск по последним заказам" value={orderSearch} onChange={(event) => setOrderSearch(event.target.value)} placeholder="Номер заказа, автомобиль, госномер или механик" /></label>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Заказ</th><th>Автомобиль</th><th>Состояние</th><th>Оплата</th><th>Сумма</th></tr></thead>
              <tbody>{displayedOrders.map((order) => (
                <tr key={order.id}>
                  <td><strong>{order.code}</strong><small>{formatDate(order.createdAt)}</small></td>
                  <td><strong>{order.make} {order.model}</strong><small>{order.plate}</small></td>
                  <td><span className={`table-status ${order.status}`}>{orderStatusLabel(order)}</span></td>
                  <td>{statusLabels[order.paymentStatus] ?? order.paymentStatus}</td>
                  <td><strong>{formatMoney(order.amountTiyn)}</strong></td>
                </tr>
              ))}{displayedOrders.length === 0 && <tr><td colSpan={5}><div className="empty-state">Заказов по запросу не найдено.</div></td></tr>}</tbody>
            </table>
          </div>
        </article>

        <aside className="stack">
          <article className="panel barrel-panel" id="ow-stock" hidden={ownerView !== "overview"}>
            <div className="panel-heading"><div><span className="eyebrow">Склад · как на странице «Склад»</span><h2>{openBarrels.length ? `Открытых бочек · ${openBarrels.length}` : sealedBarrels.length ? "Открытых бочек нет" : canisters.length ? "Бочек нет" : "Склад пуст"}</h2></div><Cylinder /></div>
            {barrel ? <>
              <div className="barrel-gauge"><div className="barrel-fill" style={{ height: `${fill}%` }} /><strong>{fill}%</strong></div>
              <div className="barrel-info"><strong>{formatLiters(barrel.remainingMl)}</strong><span>из {formatLiters(barrel.nominalMl)} · {barrel.productName}</span><small>{barrel.code} · {barrel.viscosity}{openBarrels.length > 1 ? " · самая пустая из открытых" : openBarrels.length === 0 ? " · запечатана, следующая в работу" : ""}</small></div>
            </> : <p className="subtle" style={{ gridColumn: "1 / -1" }}>Тары на складе нет — примите приход на странице «Склад».</p>}
            <ul className="barrel-list">
              {openBarrels.slice(1, 12).map((container) => <li key={container.id}>
                <span className="barrel-list-bar"><i style={{ width: `${Math.round((container.remainingMl / container.nominalMl) * 100)}%` }} /></span>
                <strong>{container.productName}</strong><small>{formatLiters(container.remainingMl)} из {formatLiters(container.nominalMl)} · {container.code}</small>
              </li>)}
              {openBarrels.length > 12 && <li><small>и ещё {openBarrels.length - 12} открытых — на странице «Склад»</small></li>}
              <li className="barrel-list-summary"><small>
                Запечатанных бочек: <strong>{sealedBarrels.length}</strong> · канистр с остатком: <strong>{canisters.length}</strong>
                {stockCostTiyn > 0 ? <> · товара по закупке: <strong>{formatMoney(stockCostTiyn)}</strong></> : null}
                {data.deadStock.length ? <> · доньев: <strong>{data.deadStock.length}</strong></> : null}
              </small></li>
            </ul>
            <Link href="/storage" className="link-reissue" style={{ gridColumn: "1 / -1" }}>Весь склад: бочки, канистры, приход, цены →</Link>
          </article>

          {/* Клиенты СТО-партнёров: сколько привели, сколько уже приехали к нам, сколько ждут конца обкатки. */}
          <article className="panel alerts-panel" id="ow-clients" hidden={ownerView !== "overview"}>
            <div className="panel-heading"><div><span className="eyebrow">База клиентов</span><h2>Наши клиенты и клиенты СТО</h2></div><Factory /></div>
            <div className="ow-clients-grid">
              <div className="metric-card"><span className="eyebrow">Наши</span><strong>{(data.clients?.own ?? 0).toLocaleString("ru-KZ")}</strong><small>пришли сами</small></div>
              <div className="metric-card"><span className="eyebrow">От СТО</span><strong>{(data.clients?.fromWorkshops ?? 0).toLocaleString("ru-KZ")}</strong><small>от СТО-партнёров</small></div>
              <div className="metric-card"><span className="eyebrow">Ждут замены</span><strong>{(data.clients?.awaitingBreakIn ?? 0).toLocaleString("ru-KZ")}</strong><small>в обкатке</small></div>
            </div>
            {!data.clients?.byWorkshop.length
              ? <div className="empty-state"><CircleAlert /> Клиентов от СТО ещё нет — менеджер записывает их на приёмке: «Клиент от СТО» → «Записать без заказа»</div>
              : <div className="table-wrap"><table>
                <thead><tr><th>СТО</th><th>Клиентов</th><th>Машин</th><th>Приехали к нам</th><th>Ждут после обкатки</th></tr></thead>
                <tbody>{data.clients.byWorkshop.map((row) => <tr key={row.workshopId}>
                  <td>{row.workshopName}</td><td>{row.customers}</td><td>{row.vehicles}</td>
                  <td>{row.returned}{row.customers ? <small> · {Math.round(row.returned / row.customers * 100)} %</small> : null}</td>
                  <td>{row.awaitingBreakIn}</td>
                </tr>)}</tbody>
              </table></div>}
            <p className="subtle">Масло СТО отпускается по закупке (0 % — «Склад → Цены»). Клиент приезжает после обкатки — приёмка находит его по телефону, машина уже в карточке.</p>
          </article>

          <article className="panel alerts-panel" id="ow-reminders" hidden={ownerView !== "overview"}>
            <div className="panel-heading"><div><span className="eyebrow">WhatsApp · подготовлено</span><h2>Ближайшие напоминания</h2></div><Clock3 /></div>
            {data.reminders.length === 0 ? <div className="empty-state"><CircleAlert /> Появятся после завершённой замены</div> : data.reminders.map((reminder) => (
              <div className="audit-row" key={reminder.id}><span className="audit-icon"><Clock3 /></span><div><strong>{reminder.customerName} · {reminder.breakIn ? "обкатка мотора" : reminder.system === "engine" ? "двигатель" : "коробка"}</strong><small>{reminder.make} {reminder.model} · {reminder.targetMileageKm.toLocaleString("ru-KZ")} км · {formatDate(reminder.scheduledAt)}</small></div></div>
            ))}
          </article>

          <article className="panel alerts-panel owner-mechanics" id="owner-team" hidden={ownerView !== "team"}>
            <div className="panel-heading"><div><span className="eyebrow">Персонал</span><h2>Механики и доступ</h2></div><UserRoundCheck /></div>
            <p className="subtle">Механик входит логином и паролем, которые вы задали здесь, и видит свои машины в работе, смену и выработку. Работу ему ставит менеджер на приёмке и сам закрывает её у стойки — для этого вход механику не нужен, так что работу можно ставить и тому, у кого пароля ещё нет.</p>

            <details className="ow-disclosure ow-disclosure-inset"><summary><span className="ow-disclosure-icon"><UserRoundCheck size={21} /></span><span><strong>Добавить сотрудника</strong><small>Создать карточку и выдать доступ</small></span><ChevronDown size={19} /></summary><div className="ow-disclosure-body"><form className="owner-settings-form" onSubmit={addMechanic}>
              <label><span>Фамилия и имя</span><input value={mechanicForm.name} onChange={(event) => setMechanicForm({ ...mechanicForm, name: event.target.value })} placeholder="Асанов Тимур" minLength={2} maxLength={120} required /></label>
              <label><span>Телефон</span><input value={mechanicForm.phone} onChange={(event) => setMechanicForm({ ...mechanicForm, phone: event.target.value })} placeholder="+7 777 000 00 00" required /></label>
              <label><span>Логин</span><input value={mechanicForm.login} onChange={(event) => setMechanicForm({ ...mechanicForm, login: event.target.value })} placeholder="ruslan" autoCapitalize="none" autoCorrect="off" minLength={3} maxLength={32} required /></label>
              <label><span>Пароль</span><input value={mechanicForm.password} onChange={(event) => setMechanicForm({ ...mechanicForm, password: event.target.value })} type="text" placeholder="минимум 6 символов" minLength={6} required /></label>
              <div className="owner-settings-actions">
                <button type="submit" className="refresh-button" disabled={mechanicBusy}>Завести механика</button>
                <small>{mechanicMessage || "Пароль показывается открыто — продиктуйте его механику и он сменит его у вас же."}</small>
              </div>
            </form>
            </div></details>
            {mechanicMessage && <div className="ow-inline-message" role="status">{mechanicMessage}</div>}

            {/* Пустой список после сбоя читался как «механик не сохранился».
                Теперь видно, что это не список пуст, а запрос не прошёл. */}
            {mechanicsError && <div className="error-box"><CircleAlert size={17} /> {mechanicsError}<button type="button" className="refresh-button" disabled={mechanicBusy} onClick={() => void reloadMechanics()}><RefreshCw size={15} /> Повторить</button></div>}
            {mechanics.length === 0 ? (mechanicsError ? null : <div className="empty-state"><UserRoundCheck /> Механиков пока нет</div>) : mechanics.map((mechanic) => (
              <div className="audit-row mechanic-row" key={mechanic.id}>
                <span className="audit-icon"><UserRoundCheck /></span>
                <div>
                  <strong>{mechanic.name}{mechanic.active ? "" : " · отключён"}</strong>
                  <small>{mechanic.phone || "телефон не указан"}{mechanic.login ? ` · логин ${mechanic.login}` : ""}{mechanic.lastLoginAt ? ` · заходил ${new Date(mechanic.lastLoginAt).toLocaleDateString("ru-KZ")}` : " · ещё не заходил"}</small>
                  <small>{mechanic.hasPassword
                    ? "Вход по логину и паролю настроен"
                    : mechanic.legacyPin
                      ? "Входит по старому коду из настроек сервера — задайте ему пароль"
                      : "Пароль не задан: сам не войдёт, но работу ему ставить можно"}</small>
                  <div className="mechanic-actions">
                    <button type="button" className="refresh-button" disabled={mechanicBusy} onClick={() => void resetMechanicPassword(mechanic)}>{mechanic.hasPassword ? "Сменить пароль" : "Задать пароль"}</button>
                    <button type="button" className="refresh-button" disabled={mechanicBusy} onClick={() => void toggleMechanic(mechanic)}>{mechanic.active ? "Отключить" : "Вернуть в работу"}</button>
                    <button type="button" className="refresh-button danger" disabled={mechanicBusy} title="Только для карточек без истории работ" onClick={() => void removeMechanic(mechanic)}>Удалить</button>
                  </div>
                </div>
              </div>
            ))}
          </article>

          <article className="panel alerts-panel owner-settings" id="owner-settings" hidden={ownerView !== "settings"}>
            <div className="panel-heading"><div><span className="eyebrow">Настройки</span><h2>Ставка и алерты</h2></div><ShieldCheck /></div>
            {settings ? <form className="owner-settings-form" onSubmit={saveSettings}>
              <label><span>Ставка механика за позицию, ₸</span><input type="number" min="0" value={settings.mechanicEarningPerItemKzt} onChange={(event) => setSettings({ ...settings, mechanicEarningPerItemKzt: Number(event.target.value) })} /></label>
              <label><span>Ставка за замену фильтров, ₸</span><input type="number" min="0" value={settings.mechanicEarningFiltersKzt} onChange={(event) => setSettings({ ...settings, mechanicEarningFiltersKzt: Number(event.target.value) })} /><small>Работа без масла: клиент со своим маслом, электромобиль.</small></label>
              <label><span>Телефон владельца для алертов (WhatsApp)</span><input value={settings.ownerAlertPhone} onChange={(event) => setSettings({ ...settings, ownerAlertPhone: event.target.value })} placeholder="+7 777 000 00 00" /></label>
              <label><span>Фильтр «заканчивается», когда на полке осталось, шт</span><input type="number" min="0" max="1000" value={settings.partsLowStockQuantity ?? 1} onChange={(event) => setSettings({ ...settings, partsLowStockQuantity: Math.max(0, Math.round(Number(event.target.value) || 0)) })} /><small>Столько штук или меньше — предупреждение на складе, на приёмке и строкой в вечерней сводке. 0 — только когда закончился совсем.</small></label>
              {/* Поля «Порог «масло заканчивается»» здесь больше нет: владелец
                  попросил (30.09.2026) не присылать в WhatsApp ничего о
                  заканчивающемся масле, и порог ни на что не влиял. */}
              <label className="checkbox"><input type="checkbox" checked={settings.errorAlertsEnabled} onChange={(event) => setSettings({ ...settings, errorAlertsEnabled: event.target.checked })} /><span>Присылать ошибки сервера в WhatsApp</span></label>
              <label className="checkbox"><input type="checkbox" checked={settings.dailyDigestEnabled ?? true} onChange={(event) => setSettings({ ...settings, dailyDigestEnabled: event.target.checked })} /><span>Вечерняя сводка в 20:00: машины, касса по способам, возвраты, механики, записи на завтра</span></label>
              <div className="owner-settings-actions"><button type="submit" className="refresh-button" disabled={settingsBusy}>{settingsBusy ? "Сохраняем…" : "Сохранить"}</button><small>{settings.whatsappConnected ? "Wappi подключён" : "Wappi не подключён — алерты копятся в кабинете"}{settingsMessage ? ` · ${settingsMessage}` : ""}</small></div>
              <div className="owner-settings-actions whatsapp-check">
                <button type="button" className="refresh-button" disabled={whatsappBusy} onClick={() => void checkWhatsapp()}>Проверить WhatsApp</button>
                <button type="button" className="refresh-button" disabled={whatsappBusy || !(settings.whatsappConfigured ?? settings.whatsappConnected)} onClick={() => void sendWhatsappTest()}>Отправить себе тест</button>
                <button type="button" className="refresh-button" disabled={whatsappBusy || !(settings.whatsappConfigured ?? settings.whatsappConnected)} title="Итоги за сегодня — сразу, не дожидаясь 20:00" onClick={() => void sendDigestNow()}>Прислать сводку за сегодня</button>
                {whatsappCheck && <small className={whatsappCheck.authorized ? "" : "danger"}>
                  {whatsappCheck.authorized ? "✓ " : "✗ "}{whatsappCheck.detail}{whatsappCheck.profileHint ? ` · профиль ${whatsappCheck.profileHint}` : ""}
                </small>}
              </div>
            </form> : settingsError
              // «Настройки загружаются» без конца — это была неправда: после
              // сбоя ничего уже не грузилось и повторить попытку было нечем.
              ? <div className="error-box"><CircleAlert size={17} /> {settingsError}<button type="button" className="refresh-button" onClick={() => void reloadSettings()}><RefreshCw size={15} /> Повторить</button></div>
              : <div className="empty-state"><CircleAlert /> Настройки загружаются</div>}
            <div className="owner-export"><span className="eyebrow">Выгрузка в Excel (CSV) — за всё время · по периоду для бухгалтера — вкладка «Бухгалтерия»</span><div>{([["customers", "Клиенты"], ["vehicles", "Автомобили"], ["history", "История замен"], ["reminders", "Напоминания"], ["payments", "Платежи"], ["refunds", "Возвраты"], ["oil-sales", "Продажи масла"], ["ratings", "Оценки"]] as const).map(([kind, label]) => <a key={kind} href={`/api/owner/export?kind=${kind}`} download>{label}</a>)}</div></div>
          </article>

          <article className="panel alerts-panel owner-settings" id="owner-service-prices" hidden={ownerView !== "settings"}>
            <div className="panel-heading"><div><span className="eyebrow">Прайс работ</span><h2>Работы сверх масла</h2></div><Banknote /></div>
            <p className="subtle">Цена работы без детали: фильтр со склада приёмка добавит по его цене продажи отдельно. Что отмечено у клиента — складывается в сумму само; менеджер может поправить цену для конкретного заказа, прайс от этого не меняется. Ноль — цена не задана, в сумму не попадает.</p>
            {servicePrices === null
              ? <div className="empty-state"><LoaderCircle className="spin" /> Прайс загружается</div>
              : <form className="owner-settings-form" onSubmit={saveServicePrices}>
                {servicePrices.map((service) => (
                  <label key={service.id}><span>{service.label}{service.group === "filter" ? " (работа)" : ""}</span>
                    <input type="number" min="0" step="100" value={service.priceKzt} placeholder="не задана"
                      onChange={(event) => setServicePrices((current) => current ? current.map((entry) => entry.id === service.id ? { ...entry, priceKzt: event.target.value } : entry) : current)} /></label>
                ))}
                <div className="owner-settings-actions"><button type="submit" className="refresh-button" disabled={servicePricesBusy}>{servicePricesBusy ? "Сохраняем…" : "Сохранить прайс"}</button><small>{servicePricesMessage || "В тенге за работу"}</small></div>
              </form>}
          </article>

          <article className="panel alerts-panel" id="ow-duplicates" hidden={ownerView !== "settings"}>
            <div className="panel-heading"><div><span className="eyebrow">База клиентов</span><h2>Дубли клиентов</h2></div><UserRoundCheck /></div>
            {lastMerge && <div className="warning-box" role="status"><CircleAlert size={18} /><div><strong>Объединена карточка «{lastMerge.name}» (#{lastMerge.id})</strong><small>Если объединили не тех — верните как было.</small><button type="button" className="ghost-button" onClick={() => void undoMerge(lastMerge.id, lastMerge.name)}>Откатить слияние</button></div></div>}
            {/* Ключ собран из участников группы: список переупорядочивается при
                каждом перечитывании, и по номеру строки React переносил кнопки
                слияния на чужую пару карточек. */}
            {duplicates.length === 0 ? <div className="empty-state"><ShieldCheck /> Дублей не найдено</div> : duplicates.map((group) => (
              <div className="audit-row duplicate-row" key={`${group.reason}-${group.customers.map((customer) => customer.id).join("-")}`}><span className="audit-icon"><CircleAlert /></span><div><strong>{group.reason}</strong>{group.customers.map((customer) => <small key={customer.id}>#{customer.id} {customer.name} · {customer.phone} · машин: {customer.vehicles}{group.customers.filter((other) => other.id !== customer.id).map((other) => <button type="button" key={other.id} className="refresh-button" onClick={() => void mergeCustomers(customer, other)}>оставить #{customer.id}, влить #{other.id}</button>)}</small>)}</div></div>
            ))}
          </article>

          <article className="panel alerts-panel" id="ow-errors" hidden={ownerView !== "settings"}>
            <div className="panel-heading"><div><span className="eyebrow">Мониторинг</span><h2>Ошибки системы</h2></div><CircleAlert /></div>
            {systemErrors.length === 0 ? <div className="empty-state"><ShieldCheck /> За последнее время ошибок нет</div> : systemErrors.slice(0, 20).map((row) => (
              <div className="audit-row" key={row.id}><span className="audit-icon"><CircleAlert /></span><div><strong>{row.scope}{row.path ? ` · ${row.path}` : ""}</strong><small>{new Date(row.createdAt).toLocaleString("ru-KZ")} · {row.message}</small></div></div>
            ))}
          </article>

          <article className="panel alerts-panel" id="owner-audit" hidden={ownerView !== "settings"}>
            <div className="panel-heading"><div><span className="eyebrow">Контроль</span><h2>События аудита</h2></div><ShieldCheck /></div>
            {data.auditEvents.length === 0 ? <div className="empty-state"><CircleAlert /> Событий пока нет</div> : data.auditEvents.map((event) => (
              <div className="audit-row" key={event.id}>
                <span className="audit-icon"><Clock3 /></span>
                <div><strong>{event.action.replaceAll("_", " ")}</strong><small>{event.entityType} #{event.entityId} · {formatDate(event.createdAt)}</small></div>
              </div>
            ))}
          </article>
        </aside>
      </section>
    </main>
  );
}
