"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  AlertTriangle, Banknote, Boxes, CheckCircle2, CircleAlert, Cylinder, Droplets, FileText, FlaskConical, LoaderCircle,
  PackagePlus, RefreshCw, Search, ShoppingCart, Store, Trash2, Warehouse, X,
} from "lucide-react";

import { formatDay, formatLiters, formatMoney } from "@/lib/format";
import { describeRequestError, fetchForScreen, fetchWithTimeout, RequestTimeoutError } from "@/lib/http-timeout";
import { attemptRequestId } from "@/lib/request-id";
import { readViewCache, writeViewCache } from "@/lib/view-cache";
import { productBrand } from "@/lib/product-brand";
import { partMatchesQuery } from "@/lib/part-search";
import { WhatsappStatusBanner } from "@/components/whatsapp-status-banner";

import { PartsView } from "./parts-view";
import { PricesView, type PricedProduct } from "./prices-view";
import { PRODUCT_CATEGORIES, PRODUCT_CATEGORY_LABEL, specLabel, type ProductCategory } from "@/lib/product-category";
import { InvoiceView } from "./invoice-view";
import { SupplyView } from "./supply-view";
import { StoUsageView } from "./sto-usage-view";
import { InvoiceDocumentsView } from "./invoice-documents-view";

/**
 * Склад масла — отдельное рабочее место.
 *
 * Раньше склад был вкладкой в кабинете владельца: чтобы продать канистру
 * или принять бочку, менеджер шёл в чужой раздел, а половины действий там
 * не было вовсе. Здесь всё в одном месте и разделено так, как лежит на полке:
 * бочки отдельно от канистр, продажа отдельно от прихода, опт со своими
 * долгами и расчётом в конце смены.
 */

type ContainerKind = "drum" | "canister";
type BuyerKind = "walk_in" | "client" | "workshop";

type StorageContainer = {
  id: number; code: string; kind: ContainerKind; productId: number; productName: string; viscosity: string; category?: string;
  approvals: string; nominalMl: number; remainingMl: number; availableMl: number; status: string;
  costPerLiterTiyn: number; retailPerLiterTiyn: number; wholesalePerLiterTiyn: number; openedAt: string | null;
  /** Цена клиенту, названная для этой тары при приходе; null — по наценке. */
  manualPricePerLiterTiyn?: number | null;
};
type CatalogProduct = PricedProduct;
type Buyer = {
  id: number; name: string; phone: string; markupPercent: number | null; active: boolean; note: string;
  unpaidTiyn: number; unpaidLitres: number;
  /** Из долга — детали заказ-нарядом: литров у них нет, отдельной подписью. */
  unpaidPartsTiyn?: number;
};
type Sale = {
  returnedAt?: string | null; returnReason?: string; orderCode?: string;
  id: number; containerCode: string; productName: string; viscosity: string; kind: ContainerKind; volumeMl: number;
  pricePerLiterTiyn: number; amountTiyn: number; buyerKind: BuyerKind; buyerName: string; paymentMethod: string;
  paid: boolean; note: string; createdAt: string;
  /** Работа, в которой масло залили в машину клиента СТО: такую строку в тару не вернуть. */
  jobId?: number | null; jobCode?: string;
};
type PartSale = {
  id: number; orderCode: string; itemId: number; sku: string; name: string; quantity: number; unitPriceTiyn: number; costTiyn: number; amountTiyn: number;
  buyerKind: BuyerKind; buyerName: string; paymentMethod: string; paid: boolean; note: string; createdAt: string; returnedAt: string | null; returnReason: string;
};
type Summary = {
  day: string; sales: number; litres: number; revenueTiyn: number; costTiyn: number; unpaidTiyn: number;
  returnedTiyn?: number; returnedCount?: number; partsCount?: number; partsRevenueTiyn?: number; partsCostTiyn?: number;
  /** Списанные долги СТО: масло ушло без денег — не выручка. */
  writtenOffTiyn?: number; writtenOffCount?: number;
  byBuyer: Array<{ buyerKind: BuyerKind; buyerName: string; litres: number; amountTiyn: number; unpaidTiyn: number }>;
};
/** Прогноз по продукту: на сколько дней хватит при расходе за две недели. */
type StockForecast = { productId: number; productName: string; viscosity: string; availableMl: number; dailyMl: number; daysLeft: number | null; runsOutAt: string | null; reorder: boolean; containers: number };
type StorageValuation = {
  costTiyn: number; retailTiyn: number;
  oil: { costTiyn: number; retailTiyn: number; containers: number };
  fluids: { costTiyn: number; retailTiyn: number; containers: number };
  parts: { costTiyn: number; retailTiyn: number; items: number };
  missingCost: number;
};
type StorageData = {
  role: "manager" | "owner";
  containers: StorageContainer[];
  forecast?: StockForecast[];
  valuation?: StorageValuation;
  buyers: Buyer[];
  markups: { drum: number; canister: number; wholesale: number };
  limits: { minimumNominalMl: number; maximumNominalMl: number };
  /** Фильтры, которые заканчиваются: в продаже и штук не больше порога из настроек. */
  lowParts?: { threshold: number; items: Array<{ id: number; sku: string; name: string; quantity: number; unit: string }> };
};
type SalesData = { sales: Sale[]; parts?: PartSale[]; summary: Summary };

type View = "drums" | "canisters" | "fluids" | "sell" | "receive" | "docs" | "parts" | "prices" | "supply" | "buyers" | "sales" | "sto";

// «Бочки» и «Канистры» — только масло. Антифриз, тормозная и ГУР — та же тара,
// но своя вкладка: менеджер ищет их отдельно, и в подбор масла они не лезут.
// Фильтры и запчасти — штучный склад, вкладка «Запчасти».
const VIEWS: Array<{ id: View; label: string; icon: typeof Boxes }> = [
  { id: "drums", label: "Бочки", icon: Cylinder },
  { id: "canisters", label: "Канистры", icon: Droplets },
  { id: "fluids", label: "Антифриз и жидкости", icon: FlaskConical },
  { id: "sell", label: "Продать", icon: ShoppingCart },
  { id: "receive", label: "Приход", icon: PackagePlus },
  // Сканы накладных поставщиков — бухгалтеру нужен сам документ, а не только приход.
  { id: "docs", label: "Накладные", icon: FileText },
  { id: "parts", label: "Фильтры и запчасти", icon: Boxes },
  { id: "prices", label: "Цены", icon: Banknote },
  { id: "supply", label: "Закупка", icon: Warehouse },
  { id: "buyers", label: "Оптовики", icon: Store },
  { id: "sales", label: "Продажи дня", icon: Banknote },
  // Масло для СТО без цены: сколько и какого брали СТО за день/неделю/месяц.
  { id: "sto", label: "СТО", icon: Store },
];

// writeoff — не способ оплаты, а пометка списанного долга; в выпадающем списке
// оплаты его нет (там только настоящие способы).
const PAYMENT_METHODS: Record<string, string> = { cash: "Наличные", kaspi: "Kaspi", card: "Карта", transfer: "Перевод" };
const PAYMENT_LABELS: Record<string, string> = { ...PAYMENT_METHODS, writeoff: "Долг списан" };
const BUYER_LABELS: Record<BuyerKind, string> = { walk_in: "Покупатель с улицы", client: "Клиент сервиса", workshop: "СТО (опт)" };
const STATUS_LABELS: Record<string, string> = { sealed: "запечатана", open: "открыта", quarantine: "карантин", empty: "пустая" };

const selectStyle = { width: "100%", border: "1px solid var(--line)", borderRadius: 11, padding: 12, background: "white", color: "var(--ink)", font: "inherit" };

function todayInput() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function clock(value: string) {
  const stamp = new Date(value);
  if (Number.isNaN(stamp.getTime())) return value;
  return new Intl.DateTimeFormat("ru-KZ", { hour: "2-digit", minute: "2-digit" }).format(stamp);
}

function parseLiters(value: string) {
  const liters = Number(value.replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(liters) && liters > 0 ? Math.round(liters * 1000) : 0;
}

type SalePrefill = {
  productId: number | null;
  buyer: BuyerKind | null;
  customerId: number | null;
  jobCode: string;
  /** Конкретная тара, выбранная кнопкой «Продать» в таблице. */
  containerId?: number | null;
};

const VIEW_IDS: View[] = ["drums", "canisters", "fluids", "sell", "receive", "docs", "parts", "prices", "supply", "buyers", "sales", "sto"];

/** Масло — в бочках и канистрах; всё остальное (антифриз, тормозная, ГУР) — во вкладке жидкостей. */
function isOilContainer(container: StorageContainer) {
  return !container.category || container.category === "oil";
}

/**
 * Next требует границу Suspense вокруг чтения параметров адреса — иначе
 * страница не собирается статически. Обёртка тонкая: всё живёт внутри.
 */
export default function StoragePage() {
  return (
    <Suspense fallback={<main className="app-shell owner-theme"><div className="empty-state"><LoaderCircle className="spin" size={17} /> Открываем склад…</div></main>}>
      <StorageWorkspace />
    </Suspense>
  );
}

function StorageWorkspace() {
  const router = useRouter();
  // Со стойки сюда приходят по ссылке «Продать канистру» у закрытой работы:
  // масло, покупатель и код работы уже в адресе, менеджеру остаётся выбрать
  // канистру и принять деньги.
  const params = useSearchParams();
  const requestedView = params.get("view") as View | null;
  const prefill: SalePrefill = {
    productId: Number(params.get("productId")) || null,
    buyer: (["walk_in", "client", "workshop"] as BuyerKind[]).includes(params.get("buyer") as BuyerKind) ? params.get("buyer") as BuyerKind : null,
    customerId: Number(params.get("customerId")) || null,
    jobCode: params.get("jobCode") ?? "",
  };
  const [view, setView] = useState<View>(requestedView && VIEW_IDS.includes(requestedView) ? requestedView : "drums");
  const [sellContainerId, setSellContainerId] = useState<number | null>(null);
  const [day, setDay] = useState(todayInput());
  // Последний снимок склада — сразу на экран при возврате на вкладку, свежий
  // приходит следом (как у владельца): без пустого «Загружаем склад…».
  const [data, setData] = useState<StorageData | null>(() => readViewCache<StorageData>("storage:main"));
  /** Открыть «Фильтры и запчасти» сразу с отбором «заканчиваются» — из плашки. */
  const [partsLowOnly, setPartsLowOnly] = useState(false);
  const [salesData, setSalesData] = useState<SalesData | null>(null);
  const [products, setProducts] = useState<CatalogProduct[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [sessionExpired, setSessionExpired] = useState(false);
  const [search, setSearch] = useState("");

  // Склад приезжает частями. Основа — тара и покупатели — рисуется сразу;
  // продажи дня подтягиваются следом, а каталог на две сотни позиций
  // грузится только когда открыли «Приход». Раньше всё это шло одним запросом,
  // и страница висела на «Загружаем склад…» несколько секунд.
  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetchForScreen("/api/storage", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (response.status === 401) { setSessionExpired(true); return; }
      if (!response.ok) throw new Error(String(payload?.error ?? "Склад не загрузился"));
      setData(payload as StorageData);
      writeViewCache("storage:main", payload as StorageData);
    } catch (cause) {
      setError(describeRequestError(cause, "Склад не загрузился — попробуйте ещё раз"));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadSales = useCallback(async () => {
    try {
      const response = await fetchForScreen(`/api/storage/sales?day=${day}`, { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (response.status === 401) { setSessionExpired(true); return; }
      if (!response.ok) throw new Error(String(payload?.error ?? "Продажи не загрузились"));
      setSalesData(payload as SalesData);
    } catch (cause) {
      setError(describeRequestError(cause, "Продажи дня не загрузились — попробуйте ещё раз"));
    }
  }, [day]);

  const loadProducts = useCallback(async () => {
    try {
      const response = await fetchForScreen("/api/storage/products", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (response.status === 401) { setSessionExpired(true); return; }
      if (!response.ok) throw new Error(String(payload?.error ?? "Каталог не загрузился"));
      setProducts((payload as { products: CatalogProduct[] }).products);
    } catch (cause) {
      setError(describeRequestError(cause, "Каталог не загрузился — попробуйте ещё раз"));
    }
  }, []);

  // Всё ниже — setState в колбэках сетевых ответов, не в теле эффекта.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadSales(); }, [loadSales]);
  useEffect(() => {
    if ((view === "receive" || view === "prices" || view === "supply") && products === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      void loadProducts();
    }
  }, [view, products, loadProducts]);

  // После продажи или прихода меняются и остатки, и продажи дня.
  const refreshAll = useCallback(async () => { await Promise.all([load(), loadSales()]); }, [load, loadSales]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    const kind: ContainerKind | null = view === "drums" ? "drum" : view === "canisters" ? "canister" : null;
    return (data?.containers ?? []).filter((container) => {
      if (kind && container.kind !== kind) return false;
      // Масло и прочие жидкости не смешиваем: у антифриза своя вкладка.
      if ((view === "drums" || view === "canisters") && !isOilContainer(container)) return false;
      if (view === "fluids" && isOilContainer(container)) return false;
      if (!query) return true;
      return `${container.productName} ${container.viscosity} ${container.code} ${productBrand(container.productName)}`
        .toLowerCase().includes(query);
    });
  }, [data, view, search]);

  const totals = useMemo(() => {
    const containers = data?.containers ?? [];
    const oil = containers.filter(isOilContainer);
    const fluids = containers.filter((item) => !isOilContainer(item));
    const sum = (list: StorageContainer[], kind?: ContainerKind) => list.filter((item) => (!kind || item.kind === kind) && item.status !== "quarantine")
      .reduce((total, item) => total + item.remainingMl, 0);
    return {
      drums: oil.filter((item) => item.kind === "drum").length,
      drumMl: sum(oil, "drum"),
      canisters: oil.filter((item) => item.kind === "canister").length,
      canisterMl: sum(oil, "canister"),
      fluids: fluids.length,
      fluidMl: sum(fluids),
    };
  }, [data]);

  return (
    <main className="app-shell owner-theme">
      <section className="page-intro owner-intro">
        <div>
          <span className="eyebrow">Склад масла</span>
          <h1>Бочки, канистры и продажи</h1>
          <p>Приход, остатки, продажа с собой и опт для СТО — в одном месте, без захода в кабинет владельца.</p>
        </div>
        <div className="ow-header-actions">
          <button className="refresh-button" disabled={loading} onClick={() => void load()}>
            <RefreshCw size={16} className={loading ? "spin" : ""} /> {loading ? "Обновляем" : "Обновить"}
          </button>
        </div>
      </section>
      {/* Склад открыт весь день у того же менеджера, что оформляет приёмку:
          если WhatsApp лёг или сообщение клиенту не ушло — видно и здесь. */}
      <WhatsappStatusBanner />

      {sessionExpired && <div className="warning-box ow-global-notice" role="alert">
        <AlertTriangle size={18} />
        <div><strong>Нужен вход менеджера или владельца</strong><small>Вход живёт 12 часов. Войдите заново — вернётесь сюда же.</small></div>
        <button type="button" className="refresh-button" onClick={() => router.replace("/staff-login?next=/storage")}>Войти</button>
      </div>}
      {error && <div className="error-box ow-global-notice" role="alert"><CircleAlert size={18} /> {error}</div>}

      {data && (
        <section className="panel" style={{ marginBottom: 18 }}>
          <div className="stock-chips">
            <span className="stock-chip dark"><Cylinder size={15} /> Бочек {totals.drums} <strong>{formatLiters(totals.drumMl)}</strong></span>
            <span className="stock-chip"><Droplets size={15} /> Канистр {totals.canisters} <strong>{formatLiters(totals.canisterMl)}</strong></span>
            {totals.fluids > 0 && <span className="stock-chip"><FlaskConical size={15} /> Антифриз и жидкости {totals.fluids} <strong>{formatLiters(totals.fluidMl)}</strong></span>}
            {data.valuation && (data.valuation.costTiyn > 0 || data.valuation.retailTiyn > 0) && (
              <span className="stock-chip dark" title={[
                `Масло: ${formatMoney(data.valuation.oil.costTiyn)} по закупке (${data.valuation.oil.containers} тар)`,
                data.valuation.fluids.containers > 0 ? `Антифриз и жидкости: ${formatMoney(data.valuation.fluids.costTiyn)} (${data.valuation.fluids.containers} тар)` : "",
                data.valuation.parts.items > 0 ? `Фильтры и детали: ${formatMoney(data.valuation.parts.costTiyn)} (${data.valuation.parts.items} позиций)` : "",
                data.valuation.retailTiyn > 0 ? `По ценам продажи: ${formatMoney(data.valuation.retailTiyn)}` : "",
                data.valuation.missingCost > 0 ? `Без закупочной цены: ${data.valuation.missingCost} — в сумме их нет` : "",
              ].filter(Boolean).join("\n")}>
                <Banknote size={15} /> Товара на складе <strong>{formatMoney(data.valuation.costTiyn)}</strong> по закупке
                {data.valuation.retailTiyn > 0 && <> · {formatMoney(data.valuation.retailTiyn)} по продаже</>}
                {data.valuation.missingCost > 0 && <> · ⚠ {data.valuation.missingCost} без закупки</>}
              </span>
            )}
            {salesData
              ? <span className="stock-chip"><Banknote size={15} /> Продано за день <strong>{formatMoney(salesData.summary.revenueTiyn)}</strong> · {salesData.summary.litres.toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л</span>
              : <span className="stock-chip"><LoaderCircle className="spin" size={14} /> Продажи дня…</span>}
            {salesData && salesData.summary.unpaidTiyn > 0 && <span className="stock-chip warn"><Store size={15} /> СТО должны <strong>{formatMoney(salesData.summary.unpaidTiyn)}</strong></span>}
            <label className="stock-chip" style={{ gap: 6 }}>
              <span>День</span>
              <input type="date" value={day} max={todayInput()} onChange={(event) => setDay(event.target.value || todayInput())}
                style={{ border: "none", background: "transparent", font: "inherit", color: "inherit" }} />
            </label>
          </div>
        </section>
      )}

      {/* Фильтр закончился — на приёмке его не предложат. Плашка видна на
          любой вкладке склада, пока остаток не пополнят. */}
      {data?.lowParts && data.lowParts.items.length > 0 && view !== "parts" && <div className="warning-box" role="status" style={{ marginBottom: 10 }}>
        <CircleAlert size={18} />
        <div>
          <strong>Заканчиваются фильтры: {data.lowParts.items.length}</strong>
          <small>{data.lowParts.items.slice(0, 5).map((item) => `${item.sku} — ${item.quantity.toLocaleString("ru-KZ")} ${item.unit}`).join(", ")}{data.lowParts.items.length > 5 ? ` и ещё ${data.lowParts.items.length - 5}` : ""} — пора заказать у поставщика.</small>
          <button type="button" className="refresh-button" style={{ marginTop: 6 }} onClick={() => { setPartsLowOnly(true); setView("parts"); setSearch(""); }}>Показать список</button>
        </div>
      </div>}

      <nav className="ow-tabs" aria-label="Разделы склада">
        {VIEWS.map(({ id, label, icon: Icon }) => (
          <button type="button" key={id} aria-pressed={view === id} onClick={() => { if (id === "parts") setPartsLowOnly(false); setView(id); setSearch(""); }}>
            <Icon size={18} /><span>{label}</span>
            {id === "parts" && (data?.lowParts?.items.length ?? 0) > 0 && <em className="ow-tab-alert" title="Заканчиваются фильтры">{data!.lowParts!.items.length}</em>}
          </button>
        ))}
      </nav>

      {loading && !data && <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем склад…</div>}

      {data && (view === "drums" || view === "canisters" || view === "fluids") && (
        <ContainersView kind={view === "drums" ? "drum" : view === "canisters" ? "canister" : "fluid"} containers={filtered} search={search} forecast={data?.forecast ?? []}
          canDelete={data?.role === "owner"}
          setSearch={setSearch} onSell={(containerId) => { setSellContainerId(containerId ?? null); setView("sell"); }} onChanged={load} />
      )}
      {data && view === "sell" && <SellView key={sellContainerId ?? "free"} data={data} onDone={refreshAll} prefill={{ ...prefill, containerId: sellContainerId }} />}
      {data && view === "receive" && (products === null
        ? <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем каталог…</div>
        : <>
          <ReceiveView products={products} markups={data?.markups} onDone={async () => { await load(); await loadProducts(); }} />
          <InvoiceView products={products} markups={data?.markups} onDone={async () => { await load(); await loadProducts(); }} />
        </>)}
      {data && view === "parts" && <PartsView lowOnly={partsLowOnly} onSessionExpired={() => setSessionExpired(true)} onChanged={load} />}
      {data && view === "prices" && (products === null
        ? <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем каталог…</div>
        : <PricesView products={products} markups={data.markups} canEdit={data.role === "owner"}
          onProductsChanged={loadProducts} onMarkupsChanged={async () => { await load(); await loadProducts(); }}
          onSessionExpired={() => setSessionExpired(true)} />)}
      {data && view === "supply" && (products === null
        ? <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем каталог…</div>
        : <SupplyView products={products} />)}
      {data && view === "buyers" && <BuyersView data={data} onDone={refreshAll} />}
      {data && view === "sales" && (salesData
        ? <SalesView sales={salesData} role={data.role} onChanged={refreshAll} />
        : <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем продажи…</div>)}
      {data && view === "sto" && <StoUsageView onSessionExpired={() => setSessionExpired(true)} />}
      {data && view === "docs" && <InvoiceDocumentsView onSessionExpired={() => setSessionExpired(true)} />}
    </main>
  );
}

// ───────────────────────── тара ─────────────────────────

function describeForecast(forecast: StockForecast): string {
  if (forecast.availableMl <= 0) return "закончилось";
  if (forecast.daysLeft === null) return "за 14 дней не тратили";
  if (forecast.daysLeft === 0) return "хватит меньше чем на день";
  const mod10 = forecast.daysLeft % 10; const mod100 = forecast.daysLeft % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "день" : mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20) ? "дня" : "дней";
  return `хватит на ~${forecast.daysLeft} ${word} · ${(forecast.dailyMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л/день`;
}

/** Бейдж состояния тары: запечатана / открыта / карантин / пустая — читается без вглядывания. */
function StatusBadge({ status }: { status: string }) {
  return <span className={`stock-status is-${status}`}>{STATUS_LABELS[status] ?? status}</span>;
}

/**
 * Одинаковые канистры — одной строкой. Четыре литровки одного масла с одним
 * ценником — это «4 шт × 1 л», а не четыре строки с кодами -01…-04: коды
 * нужны складу и истории, менеджеру у стойки нужно количество.
 */
export type CanisterGroup = {
  key: string; productId: number; productName: string; viscosity: string; nominalMl: number; status: string;
  retailPerLiterTiyn: number; wholesalePerLiterTiyn: number; costPerLiterTiyn: number; manualPricePerLiterTiyn: number | null;
  containers: StorageContainer[]; count: number; totalMl: number;
  /** Первая канистра группы — её продаём и над ней делаем операцию по умолчанию. */
  first: StorageContainer;
};

export function groupCanisters(containers: StorageContainer[]): CanisterGroup[] {
  const groups = new Map<string, CanisterGroup>();
  for (const container of containers) {
    const key = `${container.productId}:${container.nominalMl}:${container.status}:${container.retailPerLiterTiyn}:${container.costPerLiterTiyn}`;
    const group = groups.get(key);
    if (group) {
      group.containers.push(container); group.count += 1; group.totalMl += container.remainingMl;
      continue;
    }
    groups.set(key, {
      key, productId: container.productId, productName: container.productName, viscosity: container.viscosity,
      nominalMl: container.nominalMl, status: container.status, retailPerLiterTiyn: container.retailPerLiterTiyn,
      wholesalePerLiterTiyn: container.wholesalePerLiterTiyn, costPerLiterTiyn: container.costPerLiterTiyn,
      manualPricePerLiterTiyn: container.manualPricePerLiterTiyn ?? null,
      containers: [container], count: 1, totalMl: container.remainingMl, first: container,
    });
  }
  // Внутри группы — сначала открытые (их берут первыми), потом по коду.
  for (const group of groups.values()) {
    group.containers.sort((left, right) => (left.status === right.status ? left.code.localeCompare(right.code) : left.status === "open" ? -1 : 1));
    group.first = group.containers[0];
  }
  return [...groups.values()];
}

function ContainersView({ kind, containers, search, setSearch, onSell, onChanged, forecast, canDelete = false }: {
  /** «drum»/«canister» — масло одного вида тары; «fluid» — антифриз и прочие жидкости, тара любая. */
  kind: ContainerKind | "fluid"; containers: StorageContainer[]; search: string; setSearch: (value: string) => void; forecast: StockForecast[];
  onSell: (containerId?: number) => void; onChanged: () => Promise<void>;
  /** Владелец: кнопка «Удалить» прямо в строке — для тары, заведённой по ошибке или задвоенной приходом. */
  canDelete?: boolean;
}) {
  /** Подпись под названием: у масла — бренд, у антифриза и прочих — категория. */
  const subtitle = (container: Pick<StorageContainer, "productName" | "category">) =>
    container.category && container.category !== "oil" ? PRODUCT_CATEGORY_LABEL[container.category as ProductCategory] ?? container.category : productBrand(container.productName);
  const [busyId, setBusyId] = useState(0);
  const [note, setNote] = useState("");
  // Списание, карантин, пересчёт — над одной ёмкостью, с причиной. Причина
  // обязательна: без неё это не учёт, а способ спрятать недостачу.
  const [op, setOp] = useState<{ container: StorageContainer; action: "loss" | "adjustment" | "status" | "delete" | "price"; liters: string; status: string; reason: string; price: string } | null>(null);
  const [opMessage, setOpMessage] = useState("");
  /** Цена прямо в строке: ключ — id бочки или ключ группы канистр; значение — что ввели. */
  const [priceDrafts, setPriceDrafts] = useState<Record<string, string>>({});
  /** Раскрытые группы канистр — когда нужна конкретная штука (операция, код). */
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});

  async function postOperation(body: Record<string, unknown>): Promise<void> {
    const response = await fetchWithTimeout("/api/owner/containers", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({})) as { error?: string };
    if (!response.ok) throw new Error(payload.error ?? "Операция не записана");
  }

  async function submitOp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!op) return;
    setNote(""); setOpMessage(""); setBusyId(op.container.id);
    try {
      const volumeMl = parseLiters(op.liters);
      const body: Record<string, unknown> = { containerId: op.container.id, action: op.action, reason: op.reason.trim() };
      if (op.action === "loss" || op.action === "adjustment") body.volumeMl = volumeMl;
      if (op.action === "status") body.status = op.status;
      if (op.action === "price") {
        const typed = Number(op.price.replace(/\s/g, "").replace(",", ".")) || 0;
        // Канистре цену называют за штуку — на сервер уходит за литр.
        body.salePricePerLiterKzt = op.container.kind === "canister" && typed > 0 ? Math.round(typed / (op.container.nominalMl / 1000) * 100) / 100 : typed;
      }
      // Удаление необратимо — переспрашиваем словами, что именно уйдёт.
      if (op.action === "delete" && !window.confirm(`Удалить ${op.container.code} (${op.container.productName}, остаток ${formatLiters(op.container.remainingMl)}) со склада? Приход и движения по этой таре тоже удалятся. Масло в каталоге останется.`)) { setBusyId(0); return; }
      await postOperation(body);
      setOpMessage(`${op.container.code}: ${op.action === "loss" ? "списание записано" : op.action === "adjustment" ? "пересчёт записан" : op.action === "delete" ? "тара удалена со склада" : op.action === "price" ? "цена клиенту обновлена" : "смена состояния записана"}`);
      setOp(null);
      await onChanged();
    } catch (cause) {
      setNote(describeRequestError(cause, "Операция не записана — повторите"));
    } finally {
      setBusyId(0);
    }
  }

  /**
   * Удалить одну или несколько единиц тары одним нажатием (владелец).
   * Сервер отказывает таре с историей — из которой лили или продавали; такую
   * переводят в «пустая» через «Операцию». Причина фиксируется в журнале.
   */
  async function deleteContainers(list: StorageContainer[]) {
    if (!list.length) return;
    const label = list.length === 1
      ? `${list[0].code} (${list[0].productName}, остаток ${formatLiters(list[0].remainingMl)})`
      : `${list.length} шт ${list[0].productName} × ${formatLiters(list[0].nominalMl)}`;
    if (!window.confirm(`Удалить ${label} со склада? Приход по этой таре тоже удалится, масло в каталоге останется. Тара с историей заливок и продаж не удалится — сервер откажет.`)) return;
    setBusyId(list[0].id); setNote(""); setOpMessage("");
    const done: string[] = [];
    const failed: string[] = [];
    for (const container of list) {
      try {
        await postOperation({ containerId: container.id, action: "delete", reason: "Убрана со склада владельцем: задвоена или заведена по ошибке" });
        done.push(container.code);
      } catch (cause) {
        failed.push(`${container.code}: ${cause instanceof Error ? cause.message : "не удалена"}`);
      }
    }
    if (done.length) setOpMessage(`Удалено ${done.length} шт: ${done.join(", ")}`);
    if (failed.length) setNote(failed.join(" · "));
    await onChanged();
    setBusyId(0);
  }

  /** Запечатанную — в работу одним нажатием: причина понятна и записывается сама. */
  async function openContainer(container: StorageContainer) {
    setBusyId(container.id); setNote(""); setOpMessage("");
    try {
      await postOperation({ containerId: container.id, action: "status", status: "open", reason: "Открыта на посту — начали лить" });
      setOpMessage(`${container.code}: открыта, теперь из неё льют`);
      await onChanged();
    } catch (cause) {
      setNote(describeRequestError(cause, "Не удалось открыть — повторите"));
    } finally {
      setBusyId(0);
    }
  }

  /** Цена из строки таблицы: бочке — за литр, группе канистр — за штуку и на все канистры группы. */
  async function savePrice(key: string, targets: StorageContainer[], perCanister: boolean) {
    const typed = Number((priceDrafts[key] ?? "").replace(/\s/g, "").replace(",", ".")) || 0;
    const first = targets[0];
    const perLiterKzt = perCanister && typed > 0 ? Math.round(typed / (first.nominalMl / 1000) * 100) / 100 : typed;
    setBusyId(first.id); setNote(""); setOpMessage("");
    try {
      for (const container of targets) {
        await postOperation({ containerId: container.id, action: "price", salePricePerLiterKzt: perLiterKzt, reason: typed > 0 ? "Ценник со склада" : "Снят ценник — считать по наценке" });
      }
      setOpMessage(typed > 0
        ? `${first.productName}: цена клиенту ${perCanister ? `${typed.toLocaleString("ru-KZ")} ₸ за канистру ${formatLiters(first.nominalMl)}` : `${typed.toLocaleString("ru-KZ")} ₸/л`}${targets.length > 1 ? ` · на ${targets.length} шт` : ""}`
        : `${first.productName}: ценник снят, цена снова по наценке`);
      setPriceDrafts((all) => { const rest = { ...all }; delete rest[key]; return rest; });
      await onChanged();
    } catch (cause) {
      setNote(describeRequestError(cause, "Цена не сохранена — повторите"));
    } finally {
      setBusyId(0);
    }
  }

  async function toggleKind(container: StorageContainer) {
    setBusyId(container.id);
    setNote("");
    try {
      const response = await fetch("/api/storage/containers", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ containerId: container.id, kind: container.kind === "drum" ? "canister" : "drum" }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(payload?.error ?? "Не удалось изменить тип тары"));
      await onChanged();
    } catch (cause) {
      setNote(describeRequestError(cause, "Не удалось изменить тип тары"));
    } finally {
      setBusyId(0);
    }
  }

  /** Поле цены в строке + кнопка, когда цифра изменилась. */
  function priceCell(key: string, targets: StorageContainer[], perCanister: boolean) {
    const first = targets[0];
    const currentPerLiter = first.retailPerLiterTiyn;
    const currentShown = perCanister ? Math.round(currentPerLiter * first.nominalMl / 1000 / 100) : Math.round(currentPerLiter / 100);
    const draft = priceDrafts[key];
    const dirty = draft !== undefined && draft.trim() !== String(currentShown);
    return <div className="stock-price-cell">
      <input value={draft ?? String(currentShown)} inputMode="decimal" aria-label={perCanister ? "Цена за канистру, ₸" : "Цена за литр, ₸"}
        onChange={(event) => setPriceDrafts((all) => ({ ...all, [key]: event.target.value }))}
        onKeyDown={(event) => { if (event.key === "Enter" && dirty) { event.preventDefault(); void savePrice(key, targets, perCanister); } }} />
      <small>{perCanister ? `за канистру · ${formatMoney(currentPerLiter)}/л` : "за литр"}{first.manualPricePerLiterTiyn ? " · ценник" : " · по наценке"}</small>
      {dirty && <button type="button" className="refresh-button is-active" disabled={busyId === first.id} onClick={() => void savePrice(key, targets, perCanister)}>
        {busyId === first.id ? <LoaderCircle className="spin" size={13} /> : "Сохранить"}</button>}
    </div>;
  }

  function actionButtons(container: StorageContainer, extra?: React.ReactNode) {
    return <div className="stock-chips">
      {container.status === "sealed" && <button type="button" className="refresh-button is-active" disabled={busyId === container.id} title="Начали лить из этой тары — отметить открытой"
        onClick={() => void openContainer(container)}>{busyId === container.id ? <LoaderCircle className="spin" size={14} /> : "Открыть"}</button>}
      {extra}
      <button type="button" className="refresh-button" disabled={busyId === container.id}
        onClick={() => setOp({ container, action: "loss", liters: "", status: container.status, reason: "", price: "" })}>Операция</button>
      <button type="button" className="refresh-button" disabled={busyId === container.id} onClick={() => void toggleKind(container)}
        title={container.kind === "drum" ? "Это на самом деле канистра" : "Это на самом деле бочка"}>
        {container.kind === "drum" ? "→ в канистры" : "→ в бочки"}
      </button>
      {canDelete && <button type="button" className="refresh-button is-danger" disabled={busyId === container.id} title="Удалить эту тару со склада — только без истории заливок и продаж"
        onClick={() => void deleteContainers([container])}><Trash2 size={14} /> Удалить</button>}
    </div>;
  }

  // Бочки — по маслу: у одного масла открытая с остатком и запечатанная в
  // запасе. Менеджеру нужно «всего 240 л», а не два числа в разных строках.
  const drumGroups = useMemo(() => {
    const byProduct = new Map<number, StorageContainer[]>();
    for (const container of containers) {
      if (container.kind !== "drum") continue;
      const list = byProduct.get(container.productId) ?? [];
      list.push(container); byProduct.set(container.productId, list);
    }
    return [...byProduct.values()].map((list) => list.sort((left, right) => {
      const order = (status: string) => (status === "open" ? 0 : status === "sealed" ? 1 : 2);
      return order(left.status) - order(right.status) || left.code.localeCompare(right.code);
    }));
  }, [containers]);
  const canisterGroups = useMemo(() => groupCanisters(containers.filter((container) => container.kind === "canister")), [containers]);
  // В «Бочках» одни бочки, в «Канистрах» одни канистры; в жидкостях — обе таблицы, какие непустые.
  const showDrums = kind !== "canister" && drumGroups.length > 0;
  const showCanisters = kind !== "drum" && canisterGroups.length > 0;

  return (
    <section className="panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">{kind === "drum" ? "Льём на посту" : kind === "canister" ? "Продаём с собой" : "Не масло"}</span>
          <h2>{kind === "drum" ? "Бочки" : kind === "canister" ? "Канистры" : "Антифриз и жидкости"}</h2>
        </div>
        <button type="button" className="primary-button" onClick={() => onSell()}><ShoppingCart size={17} /> Продать</button>
      </div>
      <label className="ow-search"><Search size={18} />
        <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder={kind === "fluid" ? "Найти жидкость, тип или код" : "Найти масло, вязкость или код"} />
      </label>
      {note && <div className="error-box"><CircleAlert size={17} /> {note}</div>}
      {kind === "drum" && forecast.some((item) => item.reorder) && (
        <div className="warning-box" role="status" style={{ marginBottom: 12 }}><CircleAlert size={18} /><div>
          <strong>Пора заказывать: {forecast.filter((item) => item.reorder).map((item) => `${item.productName} ${item.viscosity} — ${describeForecast(item)}`).join("; ")}</strong>
          <small>Поставка едет до 5 дней. Прогноз — по расходу за последние две недели.</small>
        </div></div>
      )}
      <p className="field-hint" style={{ margin: "0 0 10px" }}>
        {kind === "drum"
          ? "Состояние видно по бейджу: запечатанную открывают кнопкой «Открыть». Цену за литр можно поправить прямо в строке — Enter или «Сохранить»."
          : kind === "canister"
            ? "Одинаковые канистры собраны в одну строку с количеством. Цена за канистру правится прямо в строке и применяется ко всем канистрам строки. Нужна конкретная штука — раскройте строку."
            : "Антифриз, тормозная жидкость и жидкость ГУР: приход из накладной или вручную во вкладке «Приход» с категорией, вместо вязкости — тип. В подбор масла к машине не попадают, продаются со склада как канистры."}
      </p>
      {containers.length === 0
        && <div className="empty-state"><CircleAlert /> {search ? "По запросу ничего не нашлось" : kind === "drum" ? "Бочек на складе нет — примите первую во вкладке «Приход»" : kind === "canister" ? "Канистр на складе нет — примите во вкладке «Приход»" : "Антифриза и жидкостей на складе нет — примите накладную или добавьте вручную во вкладке «Приход», выбрав «Что это»"}</div>}
      {showDrums && (
          <div className="table-wrap">
            {kind === "fluid" && <p className="field-hint" style={{ margin: "0 0 6px" }}><Cylinder size={14} /> Бочки</p>}
            <table className="stock-table">
              <thead><tr><th>{kind === "fluid" ? "Жидкость" : "Масло"}</th><th>Код и состояние</th><th>Остаток</th><th>Закупка</th><th>Розница</th><th>Опт</th><th /></tr></thead>
              <tbody>{drumGroups.map((group) => {
                const product = group[0];
                const totalMl = group.reduce((sum, item) => sum + (item.status === "quarantine" ? 0 : item.remainingMl), 0);
                const openMl = group.filter((item) => item.status === "open").reduce((sum, item) => sum + item.remainingMl, 0);
                const sealedMl = group.filter((item) => item.status === "sealed").reduce((sum, item) => sum + item.remainingMl, 0);
                const item = forecast.find((entry) => entry.productId === product.productId);
                return <Fragment key={`group-${product.productId}`}>
                  {group.length > 1 && <tr className="stock-group-row">
                    <td colSpan={7}>
                      <strong>{product.productName} {product.viscosity}</strong> · всего <strong>{formatLiters(totalMl)}</strong>
                      <small> — открыто {formatLiters(openMl)}{sealedMl > 0 ? `, в запасе запечатано ${formatLiters(sealedMl)}` : ""} · {group.length} {group.length < 5 ? "бочки" : "бочек"}{item && item.daysLeft !== null ? ` · ${describeForecast(item)}` : ""}</small>
                      <small className="stock-group-note">Когда открытая кончится, механик дольёт из следующей — списание пойдёт из двух бочек само.</small>
                    </td>
                  </tr>}
                  {group.map((container) => (
                    <tr key={container.id} className={`stock-row is-${container.status}`}>
                      <td><strong>{container.productName}</strong><small>{subtitle(container)} · {container.viscosity}</small></td>
                      <td><strong>{container.code}</strong><StatusBadge status={container.status} /></td>
                      <td><strong>{formatLiters(container.remainingMl)}</strong>
                        <small>{container.availableMl < container.remainingMl
                          ? `свободно ${formatLiters(container.availableMl)} — остальное в работах`
                          : `из ${formatLiters(container.nominalMl)}`}</small>
                        {group.length === 1 && item && item.daysLeft !== null
                          ? <small className={item.reorder ? "forecast-alert" : undefined} title="По всем бочкам этого масла, при расходе за две недели">{describeForecast(item)}</small> : null}</td>
                      <td>{container.costPerLiterTiyn > 0 ? <>{formatMoney(container.costPerLiterTiyn)}<small>за литр</small></> : <small>не указана</small>}</td>
                      <td>{priceCell(String(container.id), [container], false)}</td>
                      <td>{formatMoney(container.wholesalePerLiterTiyn)}<small>за литр</small></td>
                      <td>{actionButtons(container)}</td>
                    </tr>
                  ))}
                </Fragment>;
              })}</tbody>
            </table>
          </div>
        )}
      {showCanisters && (
          <div className="table-wrap">
            {kind === "fluid" && <p className="field-hint" style={{ margin: "12px 0 6px" }}><Droplets size={14} /> Канистры</p>}
            <table className="stock-table">
              <thead><tr><th>{kind === "fluid" ? "Жидкость" : "Масло"}</th><th>Тара и состояние</th><th>Закупка</th><th>Цена клиенту</th><th>Опт</th><th /></tr></thead>
              <tbody>{canisterGroups.map((group) => {
                const expanded = Boolean(openGroups[group.key]);
                return <Fragment key={group.key}>
                  <tr className={`stock-row is-${group.status}`}>
                    <td><strong>{group.productName}</strong><small>{subtitle(group.first)} · {group.viscosity}</small></td>
                    <td>
                      <strong>{group.count} шт × {formatLiters(group.nominalMl)}{group.count > 1 ? ` = ${formatLiters(group.totalMl)}` : ""}</strong>
                      <StatusBadge status={group.status} />
                      {group.totalMl < group.count * group.nominalMl && group.status === "open" ? <small>в открытых осталось {formatLiters(group.totalMl)}</small> : null}
                      <button type="button" className="link-reissue" onClick={() => setOpenGroups((all) => ({ ...all, [group.key]: !expanded }))}>
                        {expanded ? "скрыть штуки" : group.count > 1 ? `показать ${group.count} шт` : `код ${group.first.code}`}
                      </button>
                    </td>
                    <td>{group.costPerLiterTiyn > 0 ? <>{formatMoney(Math.round(group.costPerLiterTiyn * group.nominalMl / 1000))}<small>за канистру · {formatMoney(group.costPerLiterTiyn)}/л</small></> : <small>не указана</small>}</td>
                    <td>{priceCell(group.key, group.containers, true)}</td>
                    <td>{formatMoney(Math.round(group.wholesalePerLiterTiyn * group.nominalMl / 1000))}<small>за канистру</small></td>
                    <td><div className="stock-chips">
                      {group.status !== "quarantine" && group.first.availableMl > 0 && <button type="button" className="refresh-button is-active" onClick={() => onSell(group.first.id)}><ShoppingCart size={14} /> Продать одну</button>}
                      {group.count === 1 ? actionButtons(group.first) : null}
                      {canDelete && group.count > 1 && <button type="button" className="refresh-button is-danger" disabled={busyId === group.first.id} title="Удалить все канистры этой строки — те, из которых ещё не лили и не продавали"
                        onClick={() => void deleteContainers(group.containers)}><Trash2 size={14} /> Удалить все {group.count}</button>}
                    </div></td>
                  </tr>
                  {expanded && group.count > 1 && group.containers.map((container) => (
                    <tr key={container.id} className="stock-subrow">
                      <td><small>штука</small></td>
                      <td><strong>{container.code}</strong><StatusBadge status={container.status} /></td>
                      <td><small>{formatLiters(container.remainingMl)} из {formatLiters(container.nominalMl)}</small></td>
                      <td><small>{container.manualPricePerLiterTiyn ? `ценник ${formatMoney(Math.round(container.manualPricePerLiterTiyn * container.nominalMl / 1000))}` : "по наценке"}</small></td>
                      <td />
                      <td>{actionButtons(container, container.status !== "quarantine" && container.availableMl > 0
                        ? <button type="button" className="refresh-button" onClick={() => onSell(container.id)}>Продать эту</button> : null)}</td>
                    </tr>
                  ))}
                </Fragment>;
              })}</tbody>
            </table>
          </div>
        )}
      {opMessage && <p className="soft-badge green" style={{ marginTop: 12 }}><CheckCircle2 size={16} /> {opMessage}</p>}
      {op && (
        <form onSubmit={submitOp} className="panel" style={{ marginTop: 14, padding: 14 }}>
          <strong>{op.container.productName}</strong> <small>· {op.container.code} · остаток {formatLiters(op.container.remainingMl)}</small>
          <div className="field-grid" style={{ marginTop: 10 }}>
            <label>Операция
              <select value={op.action} onChange={(event) => setOp({ ...op, action: event.target.value as typeof op.action })} style={selectStyle}>
                <option value="loss">Списание — пролили, брак, отдали бесплатно, вернули поставщику</option>
                <option value="adjustment">Пересчёт — фактический остаток</option>
                <option value="status">Состояние — карантин, открыть, запечатать</option>
                <option value="price">Цена клиенту — поправить ценник этой тары</option>
                <option value="delete">Удалить — заведена по ошибке или для теста (только владелец)</option>
              </select>
            </label>
            {op.action === "price" ? <label>{op.container.kind === "canister" ? "Цена канистры клиенту, ₸" : "Цена клиенту, ₸/л"}
              <input value={op.price} onChange={(event) => setOp({ ...op, price: event.target.value })} inputMode="decimal" placeholder="0 — считать по наценке" required />
              <small>Сейчас {formatMoney(op.container.retailPerLiterTiyn)} за литр{op.container.kind === "canister" ? ` · ${formatMoney(Math.round(op.container.retailPerLiterTiyn * op.container.nominalMl / 1000))} за канистру` : ""}{op.container.manualPricePerLiterTiyn ? " (ценник)" : " (по наценке)"}</small></label> : null}
            {op.action === "delete" ? <small className="field-hint" style={{ gridColumn: "1 / -1" }}>Удаляется только тара без реальных заливок и продаж. Из которой уже лили — переводите в «пустая» с причиной.</small> : null}
            {op.action === "price" ? null : op.action !== "status" && op.action !== "delete"
              ? <label>{op.action === "loss" ? "Сколько ушло, л" : "Фактический остаток, л"}
                <input value={op.liters} onChange={(event) => setOp({ ...op, liters: event.target.value })} inputMode="decimal" required /></label>
              : <label>Новое состояние
                <select value={op.status} onChange={(event) => setOp({ ...op, status: event.target.value })} style={selectStyle}>
                  <option value="open">Открыта</option>
                  <option value="sealed">Запечатана</option>
                  <option value="quarantine">Карантин — не продавать и не лить</option>
                  <option value="empty">Пустая</option>
                </select></label>}
            <label style={{ gridColumn: "1 / -1" }}>Причина
              <input value={op.reason} onChange={(event) => setOp({ ...op, reason: event.target.value })} placeholder={op.action === "loss" ? "Например: возврат поставщику по браку, накладная №…" : "Не короче пяти символов"} minLength={5} maxLength={300} required /></label>
          </div>
          <div className="stock-chips" style={{ marginTop: 10 }}>
            <button className="primary-button" disabled={busyId === op.container.id}>{busyId === op.container.id ? <LoaderCircle className="spin" size={16} /> : "Записать"}</button>
            <button type="button" className="refresh-button" onClick={() => setOp(null)}>Отмена</button>
          </div>
        </form>
      )}
    </section>
  );
}

// ───────────────────────── продажа ─────────────────────────

function SellView({ data, onDone, prefill }: { data: StorageData; onDone: () => Promise<void>; prefill?: SalePrefill }) {
  // Заказ-наряд со склада: масло литрами, антифриз канистрами и фильтры
  // штуками — одному покупателю одной оплатой. Раньше каждую строку продавали
  // отдельно (масло здесь, фильтр во вкладке запчастей) — три чека вместо одного.
  type CartLine =
    | { key: number; type: "container"; containerId: number; volumeMl: number; priceKzt: string | null }
    | { key: number; type: "part"; itemId: number; sku: string; name: string; unit: string; quantity: number; priceKzt: string | null; salePriceTiyn: number; available: number };
  // Канистра того же масла, что залили: клиент берёт литровку на долив.
  const prefilled = prefill?.containerId
    ? data.containers.find((container) => container.id === prefill.containerId)
    : prefill?.productId
      ? data.containers.find((container) => container.productId === prefill.productId && container.kind === "canister"
        && container.status !== "quarantine" && container.availableMl > 0)
      : undefined;
  const [cart, setCart] = useState<CartLine[]>(prefilled ? [{ key: 1, type: "container", containerId: prefilled.id, volumeMl: prefilled.kind === "canister" ? prefilled.availableMl : 0, priceKzt: null }] : []);
  const nextKey = useRef(2);
  const [containerId, setContainerId] = useState("");
  const [search, setSearch] = useState("");
  const [liters, setLiters] = useState("");
  const [buyerKind, setBuyerKindState] = useState<BuyerKind>(prefill?.buyer ?? "walk_in");
  const setBuyerKind = (value: BuyerKind) => { setBuyerKindState(value); setPaid(value !== "workshop"); };
  const [workshopId, setWorkshopId] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("cash");
  // СТО берут масло под запись и рассчитываются в конце смены — для них это
  // порядок по умолчанию. Раньше галочку надо было ставить руками, её забывали,
  // и отпущенное масло не попадало в долг: во вкладке «Опт» стояло «рассчитано».
  const [paid, setPaid] = useState((prefill?.buyer ?? "walk_in") !== "workshop");
  const [priceKzt, setPriceKzt] = useState("");
  const [priceTouched, setPriceTouched] = useState(false);
  const [note, setNote] = useState(prefill?.jobCode ? `К работе ${prefill.jobCode}` : "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [fail, setFail] = useState(prefill?.productId && !prefilled ? "Канистр этого масла на складе нет — выберите другую тару или продайте из бочки" : "");
  // Ключ попытки: повтор того же заказа (ответ не дошёл, нажали ещё раз)
  // идёт с тем же ключом, и сервер отдаёт прежний ответ, а не вторую продажу.
  const attempt = useRef<{ body: string; requestId: string } | null>(null);
  // Сервер увидел такую же продажу тому же покупателю за 10 минут и спрашивает.
  // Спрашиваем здесь же, в окне продажи, а не системным окном браузера.
  const [duplicate, setDuplicate] = useState<{ text: string; body: string } | null>(null);
  // Детали со склада запчастей: список грузится, когда менеджер открыл их поиск.
  type PartOption = { id: number; sku: string; name: string; category: string; unit: string; quantity: number; salePriceTiyn: number; available: boolean };
  const [parts, setParts] = useState<PartOption[] | null>(null);
  const [partSearch, setPartSearch] = useState("");
  const [partId, setPartId] = useState("");
  const [partQuantity, setPartQuantity] = useState("1");
  const [partPriceKzt, setPartPriceKzt] = useState("");

  async function loadParts() {
    if (parts !== null) return;
    try {
      const response = await fetchWithTimeout("/api/owner/warehouse", { cache: "no-store" });
      const payload = await response.json().catch(() => ({})) as { items?: PartOption[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Склад запчастей не открылся");
      setParts(payload.items ?? []);
    } catch (cause) {
      setParts([]);
      setFail(describeRequestError(cause, "Склад запчастей не открылся — детали в заказ пока не добавить"));
    }
  }

  // Одинаковые канистры в списке — одной строкой с количеством: продаётся
  // первая из них, остальные ждут своей очереди.
  const sellable = useMemo(() => {
    const query = search.trim().toLowerCase();
    const available = data.containers
      .filter((container) => container.status !== "quarantine" && container.availableMl > 0)
      .filter((container) => !query || `${container.productName} ${container.viscosity} ${container.code}`.toLowerCase().includes(query));
    const drums = available.filter((container) => container.kind !== "canister").map((container) => ({ container, count: 1 }));
    const canisters = groupCanisters(available.filter((container) => container.kind === "canister")).map((group) => ({ container: group.first, count: group.count }));
    const list = [...drums, ...canisters];
    const chosen = data.containers.find((container) => String(container.id) === containerId);
    return chosen && !list.some((entry) => entry.container.id === chosen.id) ? [{ container: chosen, count: 1 }, ...list] : list;
  }, [data.containers, search, containerId]);
  const visibleParts = useMemo(() => {
    return (parts ?? []).filter((part) => part.available && part.quantity > 0)
      .filter((part) => partMatchesQuery(part, partSearch))
      .slice(0, 60);
  }, [parts, partSearch]);

  const container = data.containers.find((item) => String(item.id) === containerId) ?? null;
  const buyer = data.buyers.find((item) => String(item.id) === workshopId) ?? null;
  const volumeMl = parseLiters(liters);

  // Цена подставляется по таре и покупателю; для СТО со своей наценкой —
  // считается от закупки этой тары. Тронул поле — дальше цифра менеджера.
  const suggestedPerLiter = (target: StorageContainer | null) => target
    ? buyerKind === "workshop"
      ? buyer?.markupPercent !== null && buyer?.markupPercent !== undefined && target.costPerLiterTiyn > 0
        ? Math.round(Math.round(target.costPerLiterTiyn * (1 + buyer.markupPercent / 100)) / 100) * 100
        : target.wholesalePerLiterTiyn
      : target.retailPerLiterTiyn
    : 0;
  const suggestedPerLiterTiyn = suggestedPerLiter(container);
  // Ценник канистры бывает дробным за литр (14 990 ₸ за 4 л = 3 747,50):
  // экран показывал округлённые 3 748 и «к оплате» расходилось с записанным
  // сервером на копейки. Пока цену не трогали, сумма считается от точной.
  const effectivePriceKzt = priceTouched ? priceKzt : suggestedPerLiterTiyn ? (suggestedPerLiterTiyn % 100 === 0 ? String(suggestedPerLiterTiyn / 100) : (suggestedPerLiterTiyn / 100).toFixed(2)) : "";

  const lineAmountTiyn = (line: CartLine): number => {
    if (line.type === "container") {
      const target = data.containers.find((item) => item.id === line.containerId) ?? null;
      const perLiter = line.priceKzt !== null ? Math.round((Number(line.priceKzt.replace(",", ".")) || 0) * 100) : suggestedPerLiter(target);
      return Math.round((line.volumeMl / 1000) * perLiter);
    }
    const unit = line.priceKzt !== null ? Math.round((Number(line.priceKzt.replace(",", ".")) || 0) * 100) : line.salePriceTiyn;
    return Math.round(unit * line.quantity);
  };
  const totalTiyn = cart.reduce((sum, line) => sum + lineAmountTiyn(line), 0);

  function chooseContainer(id: string) {
    setContainerId(id);
    setPriceTouched(false);
    const chosen = data.containers.find((item) => String(item.id) === id);
    // Канистру обычно берут целиком — подставляем весь остаток.
    if (chosen && chosen.kind === "canister") setLiters(String(chosen.availableMl / 1000));
    else setLiters("");
  }

  function addContainerLine() {
    setFail("");
    if (!container) { setFail("Выберите тару"); return; }
    if (volumeMl <= 0) { setFail("Укажите объём в литрах"); return; }
    const already = cart.filter((line): line is Extract<CartLine, { type: "container" }> => line.type === "container" && line.containerId === container.id)
      .reduce((sum, line) => sum + line.volumeMl, 0);
    if (already + volumeMl > container.availableMl) { setFail(`В этой таре свободно ${formatLiters(container.availableMl)}${already ? `, из них ${formatLiters(already)} уже в заказе` : ""}`); return; }
    setCart((lines) => [...lines, { key: nextKey.current++, type: "container", containerId: container.id, volumeMl, priceKzt: priceTouched && effectivePriceKzt ? effectivePriceKzt : null }]);
    setContainerId(""); setLiters(""); setPriceTouched(false); setPriceKzt(""); setSearch("");
  }

  function addPartLine() {
    setFail("");
    const part = (parts ?? []).find((item) => String(item.id) === partId);
    if (!part) { setFail("Выберите деталь со склада"); return; }
    const quantity = Number(partQuantity.replace(",", "."));
    if (!Number.isFinite(quantity) || quantity <= 0) { setFail("Укажите количество деталей"); return; }
    const already = cart.filter((line): line is Extract<CartLine, { type: "part" }> => line.type === "part" && line.itemId === part.id).reduce((sum, line) => sum + line.quantity, 0);
    if (already + quantity > part.quantity) { setFail(`«${part.name}» на складе ${part.quantity} ${part.unit}${already ? `, ${already} уже в заказе` : ""}`); return; }
    if (part.salePriceTiyn <= 0 && !partPriceKzt.trim()) { setFail(`У «${part.name}» нет цены клиенту — впишите цену за штуку или поставьте её во вкладке «Фильтры и запчасти»`); return; }
    setCart((lines) => [...lines, { key: nextKey.current++, type: "part", itemId: part.id, sku: part.sku, name: part.name, unit: part.unit, quantity, priceKzt: partPriceKzt.trim() ? partPriceKzt.trim() : null, salePriceTiyn: part.salePriceTiyn, available: part.quantity }]);
    setPartId(""); setPartQuantity("1"); setPartPriceKzt(""); setPartSearch("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await send(false);
  }

  async function send(confirmDuplicate: boolean) {
    setMessage("");
    setFail("");
    // Заполненная, но не добавленная строка — добавляем сами: менеджер часто
    // выбирает тару и сразу жмёт «Продать».
    let lines = cart;
    if (cart.length === 0 && container && volumeMl > 0) {
      lines = [{ key: nextKey.current++, type: "container", containerId: container.id, volumeMl, priceKzt: priceTouched && effectivePriceKzt ? effectivePriceKzt : null }];
    }
    if (lines.length === 0) { setFail("Добавьте в заказ хотя бы одну строку — тару с литрами или деталь"); return; }
    if (lines.some((line) => line.type === "container" && line.volumeMl <= 0)) { setFail("У одной из строк не указан объём"); return; }
    if (buyerKind === "workshop" && !buyer) { setFail("Выберите СТО"); return; }
    const order = {
      lines: lines.map((line) => line.type === "container"
        ? { type: "container", containerId: line.containerId, volumeMl: line.volumeMl, pricePerLiterKzt: line.priceKzt !== null ? Number(line.priceKzt.replace(",", ".")) : null }
        : { type: "part", itemId: line.itemId, quantity: line.quantity, unitPriceKzt: line.priceKzt !== null ? Number(line.priceKzt.replace(",", ".")) : null }),
      buyerKind,
      workshopId: buyerKind === "workshop" ? Number(workshopId) : null,
      customerId: buyerKind === "client" ? prefill?.customerId ?? null : null,
      paymentMethod, paid: buyerKind === "workshop" ? paid : true, note,
    };
    const body = JSON.stringify(order);
    // Подтверждение относится к тому заказу, про который спросили: поменяли
    // строки после вопроса — сервер проверит заново.
    const confirmed = confirmDuplicate && duplicate?.body === body;
    setDuplicate(null);
    const requestId = attemptRequestId(attempt, order);
    setBusy(true);
    try {
      // Срок ожидания — общий, 35 с: он длиннее жизни функции на сервере (30 с),
      // и сервер успевает ответить понятной ошибкой раньше, чем браузер бросит
      // ждать. Раньше здесь стояло 30 с — ровно столько же, сколько у сервера.
      const response = await fetchWithTimeout("/api/storage/order", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...order, requestId, confirmDuplicate: confirmed }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; confirmRequired?: boolean; replayed?: boolean; order?: { orderCode: string; totalTiyn: number; sales: Sale[]; parts: Array<{ name: string; quantity: number }>; paid: boolean } };
      if (response.status === 409 && payload.confirmRequired) {
        setDuplicate({ text: String(payload.error ?? "Такая же продажа тому же покупателю уже была только что."), body });
        return;
      }
      if (!response.ok || !payload.order) throw new Error(String(payload?.error ?? "Заказ не записан"));
      attempt.current = null;
      const sold = payload.order;
      const litres = sold.sales.reduce((sum, sale) => sum + sale.volumeMl, 0);
      setMessage(`Заказ ${sold.orderCode}: ${sold.sales.length ? `${formatLiters(litres)} жидкостей` : ""}${sold.sales.length && sold.parts.length ? " и " : ""}${sold.parts.length ? `${sold.parts.length} ${sold.parts.length === 1 ? "деталь" : sold.parts.length < 5 ? "детали" : "деталей"}` : ""} за ${formatMoney(sold.totalTiyn)}${sold.paid ? "" : " — под запись"}${payload.replayed ? ". Он уже был записан с первого нажатия — второй раз ничего не списано" : ""}`);
      setCart([]); setLiters(""); setNote(""); setPriceTouched(false); setPriceKzt(""); setContainerId("");
      await onDone();
    } catch (cause) {
      // Ответ потерялся — продажа могла записаться. Ключ попытки остаётся
      // прежним, поэтому повтор того же заказа безопасен: сервер отдаст
      // записанное, а не продаст второй раз.
      setFail(cause instanceof RequestTimeoutError || cause instanceof TypeError
        ? "Ответ сервера не дошёл — продажа могла записаться. Нажмите «Продать» ещё раз, ничего не меняя: повтор того же заказа второй раз не спишет."
        : describeRequestError(cause, "Заказ не записан — остатки не изменены"));
    } finally {
      setBusy(false);
    }
  }

  const lineTitle = (line: CartLine) => {
    if (line.type === "part") return `${line.name} · ${line.sku}`;
    const target = data.containers.find((item) => item.id === line.containerId);
    return target ? `${target.productName} · ${target.viscosity} · ${target.kind === "drum" ? "бочка" : "канистра"} ${target.code}` : `Тара #${line.containerId}`;
  };

  return (
    <section className="panel">
      <div className="panel-heading"><div><span className="eyebrow">Со склада</span><h2>Продать — заказ-наряд</h2></div><ShoppingCart /></div>
      <p className="field-hint" style={{ marginTop: 0 }}>Масло литрами или канистрой, антифриз, фильтры — всё в один заказ одному покупателю с одной оплатой. Добавляйте строки, потом «Продать».</p>
      <form onSubmit={submit}>
        <div className="field-grid">
          <label style={{ gridColumn: "1 / -1" }}>Тара — масло, антифриз, тормозная
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Найти масло, жидкость или код тары" />
            {/* Пока идёт поиск, список раскрыт на несколько строк — так видно
                совпадения. Выбрал — поиск очищается, и список сворачивается в
                обычное поле с выбранной тарой. */}
            <select value={containerId} onChange={(event) => { chooseContainer(event.target.value); setSearch(""); }} style={selectStyle}
              size={search.trim() ? Math.min(8, Math.max(2, sellable.length)) : undefined}>
              <option value="">Выберите бочку или канистру</option>
              {sellable.map(({ container: item, count }) => (
                <option key={item.id} value={item.id}>
                  {item.kind === "drum"
                    ? `Бочка · ${item.productName} · ${item.viscosity} · ${item.code} · свободно ${formatLiters(item.availableMl)}`
                    : `Канистра ${formatLiters(item.nominalMl)} · ${item.productName} · ${item.viscosity}${count > 1 ? ` · ${count} шт` : ` · ${item.code}`} · ${formatMoney(Math.round(item.retailPerLiterTiyn * item.nominalMl / 1000))} за шт`}
                </option>
              ))}
            </select>
          </label>
          <label>Объём, л
            <input value={liters} onChange={(event) => setLiters(event.target.value)} inputMode="decimal" placeholder="4" />
            {container && <small>Свободно {formatLiters(container.availableMl)}</small>}
          </label>
          <label>Цена, ₸/л
            <input value={effectivePriceKzt} onChange={(event) => { setPriceTouched(true); setPriceKzt(event.target.value); }} inputMode="decimal" />
            {container && !priceTouched && <small>
              {buyerKind === "workshop" ? `Опт${buyer?.markupPercent !== null && buyer?.markupPercent !== undefined ? ` · наценка СТО ${buyer.markupPercent} %` : ` · наценка ${data.markups.wholesale} %`}`
                : container.kind === "canister" ? `Канистра · наценка ${data.markups.canister} %` : `Бочка · наценка ${data.markups.drum} %`}
              {container.costPerLiterTiyn > 0 ? ` · закупка ${formatMoney(container.costPerLiterTiyn)}` : " · закупка не указана"}
            </small>}
          </label>
          <div style={{ display: "flex", alignItems: "flex-end" }}>
            <button type="button" className="refresh-button is-active" disabled={!container || volumeMl <= 0} onClick={addContainerLine}><PackagePlus size={15} /> В заказ</button>
          </div>
          <label style={{ gridColumn: "1 / -1" }}>Деталь со склада запчастей — фильтр, свечи
            <input value={partSearch} onFocus={() => void loadParts()} onChange={(event) => { setPartSearch(event.target.value); void loadParts(); }} placeholder="Артикул или название" />
            <select value={partId} onFocus={() => void loadParts()} onChange={(event) => { setPartId(event.target.value); setPartSearch(""); }} style={selectStyle}
              size={partSearch.trim() ? Math.min(8, Math.max(2, visibleParts.length)) : undefined}>
              <option value="">{parts === null ? "Нажмите, чтобы загрузить склад запчастей" : visibleParts.length ? "Выберите деталь" : "Подходящих деталей в продаже нет"}</option>
              {visibleParts.map((part) => <option key={part.id} value={String(part.id)}>{part.sku} · {part.name} · {part.quantity} {part.unit} · {part.salePriceTiyn > 0 ? formatMoney(part.salePriceTiyn) : "цены нет"}</option>)}
            </select>
          </label>
          <label>Штук
            <input value={partQuantity} onChange={(event) => setPartQuantity(event.target.value)} inputMode="numeric" />
          </label>
          <label>Цена, ₸/шт
            <input value={partPriceKzt} onChange={(event) => setPartPriceKzt(event.target.value)} inputMode="decimal" placeholder={(() => { const part = (parts ?? []).find((item) => String(item.id) === partId); return part && part.salePriceTiyn > 0 ? String(Math.round(part.salePriceTiyn / 100)) : "со склада"; })()} />
          </label>
          <div style={{ display: "flex", alignItems: "flex-end" }}>
            <button type="button" className="refresh-button is-active" disabled={!partId} onClick={addPartLine}><PackagePlus size={15} /> В заказ</button>
          </div>
        </div>

        {cart.length > 0 && <div className="table-wrap" style={{ marginTop: 12 }}>
          <table className="stock-table">
            <thead><tr><th>Строка</th><th>Кол-во</th><th>Цена</th><th>Сумма</th><th /></tr></thead>
            <tbody>{cart.map((line) => {
              const target = line.type === "container" ? data.containers.find((item) => item.id === line.containerId) ?? null : null;
              const perUnit = line.type === "container"
                ? (line.priceKzt !== null ? Math.round((Number(line.priceKzt.replace(",", ".")) || 0) * 100) : suggestedPerLiter(target))
                : (line.priceKzt !== null ? Math.round((Number(line.priceKzt.replace(",", ".")) || 0) * 100) : line.salePriceTiyn);
              return <tr key={line.key}>
                <td><strong>{lineTitle(line)}</strong><small>{line.type === "container" ? (target?.category && target.category !== "oil" ? PRODUCT_CATEGORY_LABEL[target.category as ProductCategory] ?? "жидкость" : "масло") : "деталь"}</small></td>
                <td>{line.type === "container" ? formatLiters(line.volumeMl) : `${line.quantity} ${line.unit}`}</td>
                <td>{formatMoney(perUnit)}<small>{line.type === "container" ? "за литр" : "за шт"}{line.priceKzt !== null ? " · своя" : ""}</small></td>
                <td><strong>{formatMoney(lineAmountTiyn(line))}</strong></td>
                <td><button type="button" className="refresh-button" onClick={() => setCart((lines) => lines.filter((entry) => entry.key !== line.key))} title="Убрать из заказа"><X size={14} /></button></td>
              </tr>;
            })}</tbody>
          </table>
        </div>}

        <div className="field-grid" style={{ marginTop: 12 }}>
          <label>Покупатель
            <select value={buyerKind} onChange={(event) => { setBuyerKind(event.target.value as BuyerKind); setPriceTouched(false); }} style={selectStyle}>
              {(Object.keys(BUYER_LABELS) as BuyerKind[]).map((kind) => <option key={kind} value={kind}>{BUYER_LABELS[kind]}</option>)}
            </select>
          </label>
          {buyerKind === "workshop" && <label>СТО
            <select value={workshopId} onChange={(event) => { setWorkshopId(event.target.value); setPriceTouched(false); }} required style={selectStyle}>
              <option value="">Выберите СТО</option>
              {data.buyers.filter((item) => item.active).map((item) => (
                <option key={item.id} value={item.id}>{item.name}{item.markupPercent !== null ? ` · наценка ${item.markupPercent} %` : ""}{item.unpaidTiyn > 0 ? ` · долг ${formatMoney(item.unpaidTiyn)}` : ""}</option>
              ))}
            </select>
            {data.buyers.length === 0 && <small>СТО пока не заведены — вкладка «Оптовики»</small>}
          </label>}
          <label>Оплата
            <select value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value)} style={selectStyle}>
              {Object.entries(PAYMENT_METHODS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          {buyerKind === "workshop" && <label style={{ display: "flex", alignItems: "center", gap: 8, paddingTop: 26 }}>
            <input type="checkbox" checked={!paid} onChange={(event) => setPaid(!event.target.checked)} style={{ width: 18, height: 18 }} />
            <span>Под запись — рассчитаются в конце смены</span>
          </label>}
          <label style={{ gridColumn: "1 / -1" }}>Примечание
            <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Необязательно" maxLength={300} />
          </label>
        </div>
        {duplicate && <div className="warning-box" role="alert" style={{ marginTop: 12 }}>
          <AlertTriangle size={18} />
          <div>
            <strong>Похоже на повтор продажи</strong>
            <small>{duplicate.text}</small>
            <div className="stock-chips" style={{ marginTop: 8 }}>
              <button type="button" className="primary-button" disabled={busy} onClick={() => void send(true)}>
                {busy ? <LoaderCircle className="spin" size={16} /> : "Да, это новая продажа — записать"}
              </button>
              <button type="button" className="refresh-button" disabled={busy} onClick={() => setDuplicate(null)}>Нет, не продавать</button>
            </div>
          </div>
        </div>}
        {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
        {message && <p className="soft-badge green"><CheckCircle2 size={16} /> {message}</p>}
        <div className="intake-review-total" style={{ marginTop: 12 }}>
          <span>К оплате<strong>{formatMoney(cart.length ? totalTiyn : container && volumeMl > 0 ? Math.round((volumeMl / 1000) * (priceTouched ? Math.round((Number(effectivePriceKzt.replace(",", ".")) || 0) * 100) : suggestedPerLiterTiyn)) : 0)}</strong>{cart.length > 1 ? <small> · {cart.length} строк</small> : null}</span>
          <span>{PAYMENT_LABELS[paymentMethod]}{buyerKind === "workshop" && !paid ? " · под запись" : ""}</span>
        </div>
        <button className="primary-button" disabled={busy || (cart.length === 0 && !(container && volumeMl > 0))} style={{ marginTop: 12 }}>
          {busy ? <><LoaderCircle className="spin" size={18} /> Записываем…</> : <><ShoppingCart size={18} /> Продать и списать со склада{cart.length > 1 ? ` — ${cart.length} строк` : ""}</>}
        </button>
      </form>
    </section>
  );
}

// ───────────────────────── приход ─────────────────────────

function ReceiveView({ products, markups, onDone }: { products: CatalogProduct[]; markups?: { drum: number; canister: number; wholesale: number }; onDone: () => Promise<void> }) {
  const [mode, setMode] = useState<"catalog" | "manual">("catalog");
  const [search, setSearch] = useState("");
  const [productId, setProductId] = useState("");
  const [code, setCode] = useState("");
  const [liters, setLiters] = useState("");
  const [kind, setKind] = useState<"" | ContainerKind>("");
  // Сколько одинаковых единиц: двадцать канистр — один приход.
  const [quantity, setQuantity] = useState("1");
  const [costKzt, setCostKzt] = useState("");
  const [status, setStatus] = useState<"sealed" | "open">("sealed");
  // Новое масло, которого нет в каталоге.
  const [name, setName] = useState("");
  const [viscosity, setViscosity] = useState("");
  const [approvals, setApprovals] = useState("");
  /** Масло / антифриз / тормозная / ГУР / другое: у не-масел вместо вязкости — тип. */
  const [category, setCategory] = useState<ProductCategory>("oil");
  const [salePriceKzt, setSalePriceKzt] = useState("");
  // Цена клиенту, названная сразу при приходе: канистре — за штуку, бочке —
  // за литр. Пусто — считаем по наценке, как раньше.
  const [clientPrice, setClientPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [fail, setFail] = useState("");

  const options = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return products;
    const list = products.filter((product) => `${product.name} ${product.viscosity} ${productBrand(product.name)}`.toLowerCase().includes(query));
    const chosen = products.find((product) => String(product.id) === productId);
    return chosen && !list.some((product) => product.id === chosen.id) ? [chosen, ...list] : list;
  }, [products, search, productId]);

  const volumeMl = parseLiters(liters);
  const autoKind: ContainerKind = volumeMl >= 20_000 ? "drum" : "canister";
  const effectiveKind: ContainerKind = kind || autoKind;
  const count = Math.max(1, Math.min(500, Math.round(Number(quantity) || 1)));
  // Цена клиенту за литр из того, что ввели: канистра — цена за штуку делится на объём.
  const clientPriceKzt = Number(clientPrice.replace(/\s/g, "").replace(",", ".")) || 0;
  const salePricePerLiterKzt = clientPriceKzt > 0
    ? (effectiveKind === "canister" ? (volumeMl > 0 ? clientPriceKzt / (volumeMl / 1000) : 0) : clientPriceKzt)
    : 0;
  const costPerLiterKzt = Number(costKzt.replace(/\s/g, "").replace(",", ".")) || 0;
  const markupPercent = effectiveKind === "canister" ? (markups?.canister ?? 40) : (markups?.drum ?? 30);
  const markupPricePerLiterKzt = costPerLiterKzt > 0 ? Math.round(costPerLiterKzt * (1 + markupPercent / 100)) : 0;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    setFail("");
    if (volumeMl <= 0) { setFail("Укажите объём тары в литрах"); return; }
    setBusy(true);
    try {
      if (mode === "catalog") {
        if (!productId) throw new Error("Выберите масло из каталога");
        const response = await fetch("/api/storage/containers", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            productId: Number(productId), code: code.trim(), nominalMl: volumeMl, status,
            costPerLiterKzt: costKzt ? Math.round(Number(costKzt.replace(",", "."))) : undefined,
            salePricePerLiterKzt: salePricePerLiterKzt > 0 ? Math.round(salePricePerLiterKzt * 100) / 100 : undefined,
            kind: kind || undefined, quantity: count,
          }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(String(payload?.error ?? "Приход не записан"));
        const received = Number(payload.count ?? 1);
        setMessage(`Принято: ${payload.container?.productName ?? ""} · ${received > 1 ? `${received} × ` : ""}${formatLiters(volumeMl)} · ${effectiveKind === "drum" ? (received > 1 ? "бочки" : "бочка") : (received > 1 ? "канистры" : "канистра")}${received > 1 ? ` · коды ${payload.containers?.[0]?.code}…${payload.containers?.[received - 1]?.code}` : ""}`);
      } else {
        const response = await fetch("/api/storage/catalog", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: name.trim(), viscosity: viscosity.trim(), approvals: approvals.trim(), category,
            pricePerLiterTiyn: Math.round(Number(salePriceKzt.replace(",", ".")) || 0) * 100,
            costPerLiterKzt: costKzt ? Math.round(Number(costKzt.replace(",", "."))) : undefined,
            salePricePerLiterKzt: salePricePerLiterKzt > 0 ? Math.round(salePricePerLiterKzt * 100) / 100 : undefined,
            initialMl: volumeMl, available: status === "open", status, containerCode: code.trim(), kind: kind || undefined, quantity: count,
          }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(String(payload?.error ?? "Масло не добавлено"));
        setMessage(`Добавлено в каталог: ${name.trim()} · ${viscosity.trim() || PRODUCT_CATEGORY_LABEL[category]} — теперь ${category === "oil" ? "оно в поиске и в подборе" : "на складе жидкостей и в продаже"}`);
        setName(""); setViscosity(""); setApprovals(""); setSalePriceKzt(""); setCategory("oil");
      }
      setCode(""); setLiters(""); setCostKzt(""); setKind(""); setQuantity("1"); setClientPrice("");
      await onDone();
    } catch (cause) {
      setFail(describeRequestError(cause, "Не записано — повторите"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-heading"><div><span className="eyebrow">Поступление</span><h2>Принять на склад</h2></div><PackagePlus /></div>
      <div className="stock-chips" style={{ marginBottom: 14 }}>
        <button type="button" className={`refresh-button${mode === "catalog" ? " is-active" : ""}`} onClick={() => setMode("catalog")}>Масло из каталога</button>
        <button type="button" className={`refresh-button${mode === "manual" ? " is-active" : ""}`} onClick={() => setMode("manual")}>Новая позиция вручную</button>
      </div>
      <form onSubmit={submit}>
        <div className="field-grid">
          {mode === "catalog" ? (
            <label style={{ gridColumn: "1 / -1" }}>Масло из каталога
              <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Найти по названию, бренду или вязкости" />
              <select value={productId} onChange={(event) => { setProductId(event.target.value); setSearch(""); }} required style={selectStyle}
                size={search.trim() ? Math.min(8, Math.max(2, options.length)) : undefined}>
                <option value="">Выберите масло</option>
                {options.map((product) => <option key={product.id} value={product.id}>{product.name} · {product.viscosity}</option>)}
              </select>
              <small>{search.trim() ? `Показано ${options.length} из ${products.length}` : `В каталоге ${products.length} масел — начните вводить название`}</small>
            </label>
          ) : (
            <>
              <label>Что это
                <select value={category} onChange={(event) => setCategory(event.target.value as ProductCategory)} style={selectStyle}>
                  {PRODUCT_CATEGORIES.map((item) => <option key={item} value={item}>{PRODUCT_CATEGORY_LABEL[item]}</option>)}
                </select>
                <small>{category === "oil" ? "Масло попадает в подбор к машине по вязкости и допускам." : "Антифриз, тормозная и ГУР — тоже тара и литры, но в подбор масла не лезут."}</small>
              </label>
              <label style={{ gridColumn: "1 / -1" }}>Название
                <input value={name} onChange={(event) => setName(event.target.value)} placeholder={category === "oil" ? "Например: Lukoil Genesis Armortech 5W-40" : "Например: CWORKS Antifreeze Super Long Life"} required minLength={2} />
                <small>Как на этикетке: бренд и линейка. По названию позицию будут искать в приёмке и на складе.</small>
              </label>
              <label>{specLabel(category)}
                <input value={viscosity} onChange={(event) => setViscosity(event.target.value)} placeholder={category === "oil" ? "5W-40" : category === "brake_fluid" ? "DOT 4" : category === "antifreeze" ? "Super Long Life / G12+" : "PSF"} required={category === "oil"} minLength={category === "oil" ? 2 : 0} />
                {category !== "oil" && <small>Пусто — тип подставится из названия.</small>}
              </label>
              <label>Цена клиенту, ₸/л
                <input value={salePriceKzt} onChange={(event) => setSalePriceKzt(event.target.value)} inputMode="decimal" placeholder="Например: 4500" required />
                <small>По ней считают в приёмке. Потом можно поменять в ценах каталога.</small>
              </label>
              <label style={{ gridColumn: "1 / -1" }}>Допуски и спецификации
                <input value={approvals} onChange={(event) => setApprovals(event.target.value)} placeholder="API SP; ACEA C3; VW 504.00/507.00" />
                <small>Через точку с запятой, как на канистре. По ним подбор решит, куда это масло подходит.</small>
              </label>
            </>
          )}
          {/* Сначала — что принимаем: от этого зависят подсказки объёма и кода. */}
          <label>Тип тары
            <select value={kind} onChange={(event) => setKind(event.target.value as "" | ContainerKind)} style={selectStyle}>
              <option value="">По объёму (от 20 л — бочка)</option>
              <option value="drum">Бочка — льём на посту</option>
              <option value="canister">Канистра — продаём с собой или льём</option>
            </select>
          </label>
          <label>{effectiveKind === "canister" ? "Объём одной канистры, л" : "Объём бочки, л"}
            <input value={liters} onChange={(event) => setLiters(event.target.value)} inputMode="decimal" placeholder={effectiveKind === "canister" ? "4" : "208"} required />
            {volumeMl > 0 && !kind && <small>Определили как {autoKind === "drum" ? "бочку" : "канистру"} — можно поправить в типе тары</small>}
          </label>
          <label>Количество, шт
            <input value={quantity} onChange={(event) => setQuantity(event.target.value)} inputMode="numeric" min={1} max={500} type="number" required />
            <small>{count > 1 ? `${count} × ${volumeMl > 0 ? formatLiters(volumeMl) : "…"} = ${volumeMl > 0 ? formatLiters(volumeMl * count) : "…"} · коды получат номера -01…-${String(count).padStart(2, "0")}` : "Одна единица тары"}</small>
          </label>
          <label>Код тары{count > 1 ? " (основа)" : ""}
            <input value={code} onChange={(event) => setCode(event.target.value)} placeholder={mode === "catalog" ? (effectiveKind === "canister" ? "CAN-KROON-5W30" : "BARREL-2026-014") : "Пусто — присвоим сами"} minLength={mode === "catalog" ? 3 : 0} maxLength={64} required={mode === "catalog"} />
            {count > 1 && code.trim() ? <small>{code.trim()}-01 … {code.trim()}-{String(count).padStart(2, "0")}</small> : null}
          </label>
          <label>Закупочная цена, ₸/л
            <input value={costKzt} onChange={(event) => setCostKzt(event.target.value)} inputMode="decimal" placeholder="Из накладной" />
            <small>От неё считается заработок{clientPriceKzt > 0 ? "" : " и цена клиенту по наценке"}</small>
          </label>
          <label>{effectiveKind === "canister" ? "Цена канистры клиенту, ₸" : "Цена клиенту, ₸/л"}
            <input value={clientPrice} onChange={(event) => setClientPrice(event.target.value)} inputMode="decimal"
              placeholder={markupPricePerLiterKzt > 0 ? (effectiveKind === "canister" && volumeMl > 0 ? `По наценке ${Math.round(markupPricePerLiterKzt * volumeMl / 1000).toLocaleString("ru-KZ")}` : `По наценке ${markupPricePerLiterKzt.toLocaleString("ru-KZ")}`) : (effectiveKind === "canister" ? "Например: 14 990" : "Например: 4 500")} />
            <small>{clientPriceKzt > 0
              ? (effectiveKind === "canister"
                ? (volumeMl > 0 ? `= ${salePricePerLiterKzt.toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} ₸/л · так и будет продаваться, наценка не применяется` : "Укажите объём — посчитаем за литр")
                : "Так и будет продаваться с поста, наценка не применяется")
              : `Пусто — цена считается по наценке ${markupPercent}% от закупки${markupPricePerLiterKzt > 0 ? ` (${markupPricePerLiterKzt.toLocaleString("ru-KZ")} ₸/л)` : ""}`}</small>
          </label>
          <label>Состояние
            <select value={status} onChange={(event) => setStatus(event.target.value as "sealed" | "open")} style={selectStyle}>
              <option value="sealed">Запечатана</option>
              <option value="open">Сразу открыта</option>
            </select>
          </label>
        </div>
        {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
        {message && <p className="soft-badge green"><CheckCircle2 size={16} /> {message}</p>}
        <button className="primary-button" disabled={busy} style={{ marginTop: 12 }}>
          {busy ? <><LoaderCircle className="spin" size={18} /> Записываем…</> : <><PackagePlus size={18} /> {mode === "catalog" ? "Принять и записать приход" : "Добавить в каталог и принять"}</>}
        </button>
      </form>
    </section>
  );
}

// ───────────────────────── оптовики ─────────────────────────

function BuyersView({ data, onDone }: { data: StorageData; onDone: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [markup, setMarkup] = useState("");
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState(0);
  const [fail, setFail] = useState("");
  const [message, setMessage] = useState("");

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFail(""); setMessage(""); setBusy(true);
    try {
      const response = await fetch("/api/storage/buyers", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), phone: phone.trim(), markupPercent: markup.trim() === "" ? null : markup.trim(), note: "", active: true }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(payload?.error ?? "СТО не сохранено"));
      setMessage(`${name.trim()} добавлено`);
      setName(""); setPhone(""); setMarkup("");
      await onDone();
    } catch (cause) {
      setFail(describeRequestError(cause, "СТО не сохранено"));
    } finally {
      setBusy(false);
    }
  }

  /**
   * СТО завели по ошибке (тёзка, опечатка, тестовая запись) — убрать из списка.
   * Пока за ним числятся отпуски, сервер откажет: сначала возврат или расчёт.
   */
  async function removeBuyer(buyer: Buyer) {
    if (!window.confirm(`Убрать «${buyer.name}» из списка СТО? Вернуть запись потом нельзя — заводите заново.`)) return;
    setFail(""); setMessage(""); setSettling(buyer.id);
    try {
      const response = await fetch("/api/storage/buyers", {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workshopId: buyer.id }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(payload?.error ?? "СТО не удалено"));
      setMessage(`«${buyer.name}» убран из списка СТО`);
      await onDone();
    } catch (cause) {
      setFail(describeRequestError(cause, "СТО не удалено"));
    } finally {
      setSettling(0);
    }
  }

  async function settle(buyer: Buyer) {
    setFail(""); setMessage(""); setSettling(buyer.id);
    try {
      const response = await fetch("/api/storage/buyers", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workshopId: buyer.id, paymentMethod: "cash" }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(payload?.error ?? "Расчёт не записан"));
      setMessage(`${buyer.name}: получено ${formatMoney(Number(payload.settledTiyn ?? 0))} за ${payload.sales ?? 0} отпусков`);
      await onDone();
    } catch (cause) {
      setFail(describeRequestError(cause, "Расчёт не записан"));
    } finally {
      setSettling(0);
    }
  }

  return (
    <section className="panel">
      <div className="panel-heading"><div><span className="eyebrow">Опт</span><h2>СТО, которые берут у нас масло</h2></div><Store /></div>
      <p className="field-hint" style={{ marginBottom: 12 }}>Общая оптовая наценка — {data.markups.wholesale} % от закупки{data.markups.wholesale === 0 ? " (по закупке, без маржи)" : ""}. У СТО может быть своя. Отпуск под запись копится как долг и закрывается одной кнопкой.</p>
      {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
      {message && <p className="soft-badge green"><CheckCircle2 size={16} /> {message}</p>}
      {data.buyers.length > 0 && <div className="table-wrap" style={{ marginBottom: 18 }}>
        <table>
          <thead><tr><th>СТО</th><th>Наценка</th><th>Долг</th><th /></tr></thead>
          <tbody>{data.buyers.map((buyer) => (
            <tr key={buyer.id}>
              <td><strong>{buyer.name}</strong><small>{buyer.phone || "телефон не указан"}{buyer.active ? "" : " · отключено"}</small></td>
              <td>{buyer.markupPercent !== null ? `${buyer.markupPercent} %` : <small>общая {data.markups.wholesale} %</small>}</td>
              <td>{buyer.unpaidTiyn > 0
                ? <><strong>{formatMoney(buyer.unpaidTiyn)}</strong><small>{[buyer.unpaidLitres > 0 ? `${buyer.unpaidLitres.toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л масла под запись` : "", (buyer.unpaidPartsTiyn ?? 0) > 0 ? `детали ${formatMoney(buyer.unpaidPartsTiyn ?? 0)}` : ""].filter(Boolean).join(" · ")}</small></>
                : <small>рассчитано</small>}</td>
              <td><div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                {buyer.unpaidTiyn > 0 && <button type="button" className="primary-button" disabled={settling === buyer.id} onClick={() => void settle(buyer)}>
                  {settling === buyer.id ? <LoaderCircle className="spin" size={15} /> : <><Banknote size={15} /> Получить {formatMoney(buyer.unpaidTiyn)}</>}
                </button>}
                {data.role === "owner" && buyer.unpaidTiyn === 0 && <button type="button" className="refresh-button is-danger" disabled={settling === buyer.id}
                  title="Убрать СТО из списка — только когда за ним ничего не числится" onClick={() => void removeBuyer(buyer)}><Trash2 size={14} /> Удалить</button>}
              </div></td>
            </tr>
          ))}</tbody>
        </table>
      </div>}
      <form onSubmit={add}>
        <div className="field-grid">
          <label>Название СТО<input value={name} onChange={(event) => setName(event.target.value)} placeholder="СТО «Мотор»" required minLength={2} /></label>
          <label>Телефон<input value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="+7 701 000 00 00" /></label>
          <label>Своя наценка, %<input value={markup} onChange={(event) => setMarkup(event.target.value)} inputMode="decimal" placeholder={`Пусто — общая ${data.markups.wholesale} %`} /></label>
        </div>
        <button className="primary-button" disabled={busy} style={{ marginTop: 12 }}>
          {busy ? <LoaderCircle className="spin" size={18} /> : <><Store size={18} /> Добавить СТО</>}
        </button>
      </form>
    </section>
  );
}

// ───────────────────────── продажи дня ─────────────────────────

/** Долг СТО за масло, залитое в машину клиента по работе: масла на руках нет, в тару не вернуть. */
function isPouredInJob(sale: Sale) {
  return sale.buyerKind === "workshop" && sale.jobId !== null && sale.jobId !== undefined;
}

function SalesView({ sales: data, role, onChanged }: { sales: SalesData; role: StorageData["role"]; onChanged: () => Promise<void> }) {
  const summary = data.summary;
  const [returning, setReturning] = useState<{ sale: Sale; reason: string } | null>(null);
  const [writingOff, setWritingOff] = useState<{ sale: Sale; reason: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  // Ключи попыток возврата и списания: повтор после обрыва — тот же ключ, и
  // сервер отвечает прежним ответом вместо «уже возвращена» или второй записи.
  const returnAttempt = useRef<{ body: string; requestId: string } | null>(null);
  const writeOffAttempt = useRef<{ body: string; requestId: string } | null>(null);
  const lostAnswer = (cause: unknown) => cause instanceof RequestTimeoutError || cause instanceof TypeError;

  /** Покупатель принёс канистру назад: масло — обратно в тару, продажа — возвратом в итогах дня. */
  /**
   * Продажу записали не с тем признаком оплаты: СТО взяло под запись, а в
   * форме осталось «оплачено». Правится здесь же, из журнала дня.
   */
  async function toggleSalePaid(sale: Sale) {
    const next = !sale.paid;
    if (!window.confirm(next
      ? `Отметить продажу #${sale.id} (${sale.productName}, ${formatMoney(sale.amountTiyn)}) оплаченной? Долг ${sale.buyerName} уменьшится.`
      : `Перевести продажу #${sale.id} (${sale.productName}, ${formatMoney(sale.amountTiyn)}) в долг ${sale.buyerName}? Сумма уйдёт из кассы дня в «под запись».`)) return;
    setBusy(true); setNote(""); setMessage("");
    try {
      const response = await fetchWithTimeout("/api/storage/sale", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ saleId: sale.id, paid: next }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Не удалось изменить признак оплаты");
      setMessage(next
        ? `Продажа #${sale.id} отмечена оплаченной — долг ${sale.buyerName} уменьшен на ${formatMoney(sale.amountTiyn)}.`
        : `Продажа #${sale.id} переведена в долг: ${sale.buyerName} должен ${formatMoney(sale.amountTiyn)}.`);
      await onChanged();
    } catch (cause) {
      setNote(describeRequestError(cause, "Признак оплаты не изменён — проверьте связь и повторите."));
    } finally {
      setBusy(false);
    }
  }

  async function submitReturn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!returning) return;
    setBusy(true); setNote(""); setMessage("");
    const request = { saleId: returning.sale.id, reason: returning.reason.trim() };
    try {
      const response = await fetchWithTimeout("/api/storage/sale/return", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, requestId: attemptRequestId(returnAttempt, request) }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; sale?: Sale & { restoredMl?: number } };
      if (!response.ok) throw new Error(payload.error ?? "Возврат не записан");
      returnAttempt.current = null;
      setMessage(`Возврат записан: ${formatLiters(payload.sale?.restoredMl ?? returning.sale.volumeMl)} ${returning.sale.productName} обратно в ${returning.sale.containerCode}, ${formatMoney(returning.sale.amountTiyn)} отдать покупателю${returning.sale.paid ? "" : " (продажа была под запись — долг снят)"}.`);
      setReturning(null);
      await onChanged();
    } catch (cause) {
      setNote(lostAnswer(cause)
        ? "Ответ сервера не дошёл — возврат мог записаться. Нажмите «Записать возврат» ещё раз, ничего не меняя: повтор второй раз не вернёт."
        : describeRequestError(cause, "Возврат не записан — повторите"));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Списать долг СТО — без возврата литров. Для масла, залитого в машину
   * клиента СТО, это единственный способ закрыть долг, если платить не будут:
   * «Возврат» клал бы в бочку масло, которого там нет.
   */
  async function submitWriteOff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!writingOff) return;
    setBusy(true); setNote(""); setMessage("");
    const request = { saleId: writingOff.sale.id, reason: writingOff.reason.trim() };
    try {
      const response = await fetchWithTimeout("/api/storage/sale/writeoff", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, requestId: attemptRequestId(writeOffAttempt, request) }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Долг не списан");
      writeOffAttempt.current = null;
      setMessage(`Долг ${writingOff.sale.buyerName} по продаже #${writingOff.sale.id} списан: ${formatMoney(writingOff.sale.amountTiyn)}. Литры в тару не возвращались, причина записана в журнал.`);
      setWritingOff(null);
      await onChanged();
    } catch (cause) {
      setNote(lostAnswer(cause)
        ? "Ответ сервера не дошёл — списание могло записаться. Нажмите «Списать долг» ещё раз, ничего не меняя: повтор второй раз не спишет."
        : describeRequestError(cause, "Долг не списан — повторите"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel">
      <div className="panel-heading"><div><span className="eyebrow">{formatDay(summary.day)}</span><h2>Продажи со склада</h2></div><Warehouse /></div>
      <div className="vehicle-access-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))" }}>
        <div><span>Продаж</span><strong>{summary.sales}</strong>{(summary.partsCount ?? 0) > 0 && <small>+ детали {summary.partsCount}</small>}</div>
        <div><span>Литров</span><strong>{summary.litres.toLocaleString("ru-KZ", { maximumFractionDigits: 1 })}</strong></div>
        {(summary.partsRevenueTiyn ?? 0) > 0 && <div><span>Детали</span><strong>{formatMoney(summary.partsRevenueTiyn ?? 0)}</strong><small>в выручке</small></div>}
        <div><span>Выручка</span><strong>{formatMoney(summary.revenueTiyn)}</strong></div>
        <div><span>Заработок</span><strong>{formatMoney(summary.revenueTiyn - summary.costTiyn)}</strong></div>
        {summary.unpaidTiyn > 0 && <div><span>Под запись</span><strong>{formatMoney(summary.unpaidTiyn)}</strong></div>}
        {(summary.returnedCount ?? 0) > 0 && <div><span>Возвраты</span><strong>−{formatMoney(summary.returnedTiyn ?? 0)}</strong><small>{summary.returnedCount} шт · не в выручке</small></div>}
        {(summary.writtenOffCount ?? 0) > 0 && <div><span>Списано долгов</span><strong>{formatMoney(summary.writtenOffTiyn ?? 0)}</strong><small>{summary.writtenOffCount} шт · масло ушло без денег</small></div>}
      </div>
      {note && <div className="error-box" style={{ marginTop: 10 }}><CircleAlert size={17} /> {note}</div>}
      {message && <p className="soft-badge green" style={{ marginTop: 10 }}><CheckCircle2 size={16} /> {message}</p>}
      {returning && (
        <form onSubmit={submitReturn} className="panel" style={{ marginTop: 12, padding: 14 }}>
          <strong>Возврат продажи #{returning.sale.id}</strong> <small>· {returning.sale.productName} · {formatLiters(returning.sale.volumeMl)} · {formatMoney(returning.sale.amountTiyn)} · {returning.sale.buyerName}</small>
          <p className="field-hint" style={{ margin: "6px 0 10px" }}>Масло вернётся в ту же тару ({returning.sale.containerCode}), деньги считаются отданными покупателю, продажа останется в журнале дня строкой «возврат». Вернуть можно только целиком.</p>
          <label>Причина
            <input value={returning.reason} onChange={(event) => setReturning({ ...returning, reason: event.target.value })} placeholder="Например: не подошло по допуску, вернул нераспечатанную" minLength={5} maxLength={300} required autoFocus />
          </label>
          <div className="stock-chips" style={{ marginTop: 10 }}>
            <button className="primary-button" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : "Записать возврат"}</button>
            <button type="button" className="refresh-button" onClick={() => setReturning(null)}>Отмена</button>
          </div>
        </form>
      )}
      {writingOff && (
        <form onSubmit={submitWriteOff} className="panel" style={{ marginTop: 12, padding: 14 }}>
          <strong>Списать долг по продаже #{writingOff.sale.id}</strong> <small>· {writingOff.sale.productName} · {formatLiters(writingOff.sale.volumeMl)} · {formatMoney(writingOff.sale.amountTiyn)} · {writingOff.sale.buyerName}</small>
          <p className="field-hint" style={{ margin: "6px 0 10px" }}>
            Литры в тару не вернутся — масло {writingOff.sale.jobCode ? `залито в машину по работе ${writingOff.sale.jobCode}` : "уже у СТО"}. Долг {writingOff.sale.buyerName} уменьшится на {formatMoney(writingOff.sale.amountTiyn)}, в кассу и выручку эта сумма не попадёт, в марже масло останется по закупке. Причина уйдёт в журнал.
          </p>
          <label>Причина
            <input value={writingOff.reason} onChange={(event) => setWritingOff({ ...writingOff, reason: event.target.value })} placeholder="Например: СТО заведено по ошибке — клиент наш, масло оплатил сам" minLength={5} maxLength={200} required autoFocus />
          </label>
          <div className="stock-chips" style={{ marginTop: 10 }}>
            <button className="primary-button" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : "Списать долг"}</button>
            <button type="button" className="refresh-button" onClick={() => setWritingOff(null)}>Отмена</button>
          </div>
        </form>
      )}
      {summary.byBuyer.length > 0 && <>
        <span className="eyebrow" style={{ display: "block", marginTop: 18 }}>По покупателям</span>
        {summary.byBuyer.map((row) => (
          <div key={`${row.buyerKind}-${row.buyerName}`} style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", padding: "10px 0", borderTop: "1px solid var(--line)", fontSize: 13 }}>
            <strong>{row.buyerName}<small style={{ marginLeft: 8, color: "var(--muted)" }}>{BUYER_LABELS[row.buyerKind]}</small></strong>
            <span>{row.litres.toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л · {formatMoney(row.amountTiyn)}{row.unpaidTiyn > 0 ? ` · не оплачено ${formatMoney(row.unpaidTiyn)}` : ""}</span>
          </div>
        ))}
      </>}
      {(data.parts?.length ?? 0) > 0 && <>
        <span className="eyebrow" style={{ display: "block", marginTop: 18 }}>Детали со склада запчастей</span>
        <div className="table-wrap" style={{ marginTop: 6 }}>
          <table>
            <thead><tr><th>Время</th><th>Деталь</th><th>Кол-во</th><th>Покупатель</th><th>Сумма</th></tr></thead>
            <tbody>{(data.parts ?? []).map((part) => (
              <tr key={`part-${part.id}`} className={part.returnedAt ? "is-returned" : undefined}>
                <td>{clock(part.createdAt)}{part.orderCode ? <small>заказ {part.orderCode}</small> : null}</td>
                <td><strong>{part.name}</strong><small>{part.sku}</small></td>
                <td>{part.quantity} шт</td>
                <td>{part.buyerName}<small>{BUYER_LABELS[part.buyerKind]}{part.paid ? "" : " · под запись"}</small></td>
                <td><strong>{formatMoney(part.amountTiyn)}</strong><small>{PAYMENT_LABELS[part.paymentMethod] ?? part.paymentMethod}</small></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </>}
      {data.sales.length === 0
        ? <div className="empty-state" style={{ marginTop: 14 }}>За этот день продаж жидкостей со склада не было</div>
        : <div className="table-wrap" style={{ marginTop: 18 }}>
          <table>
            <thead><tr><th>Время</th><th>Масло</th><th>Объём</th><th>Покупатель</th><th>Сумма</th><th /></tr></thead>
            <tbody>{data.sales.map((sale) => (
              <tr key={sale.id} className={sale.returnedAt ? "is-returned" : undefined}>
                <td>{clock(sale.createdAt)}{sale.orderCode ? <small>заказ {sale.orderCode}</small> : null}</td>
                <td><strong>{sale.productName}</strong><small>{sale.viscosity} · {sale.kind === "drum" ? "из бочки" : "канистра"} {sale.containerCode}</small></td>
                <td>{formatLiters(sale.volumeMl)}<small>{formatMoney(sale.pricePerLiterTiyn)}/л</small></td>
                <td><strong>{sale.buyerName}</strong><small>{BUYER_LABELS[sale.buyerKind]}{sale.note ? ` · ${sale.note}` : ""}</small></td>
                <td><strong>{sale.returnedAt ? <s>{formatMoney(sale.amountTiyn)}</s> : formatMoney(sale.amountTiyn)}</strong><small>{sale.returnedAt ? `возврат ${clock(sale.returnedAt)}${sale.returnReason ? ` · ${sale.returnReason}` : ""}` : `${PAYMENT_LABELS[sale.paymentMethod] ?? sale.paymentMethod}${sale.paid ? "" : " · под запись"}`}</small></td>
                <td>{sale.returnedAt ? <span className="stock-status is-empty">возвращено</span>
                  : sale.paymentMethod === "writeoff" ? <span className="stock-status is-empty" title={sale.note}>долг списан</span>
                  : <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {/* СТО забрало масло под запись, а в форме осталось «оплачено» —
                        долг чинится отсюда, без переоформления продажи. */}
                    {sale.buyerKind === "workshop" && <button type="button" className="refresh-button" disabled={busy}
                      title={sale.paid ? "Денег за эту продажу не было — перевести в долг СТО" : "Деньги получены — снять из долга СТО"}
                      onClick={() => void toggleSalePaid(sale)}>{sale.paid ? "В долг" : "Оплачено"}</button>}
                    {/* Масло, залитое в машину клиента СТО, в тару не вернуть: «Возврат»
                        рисовал на складе литры, которых нет. Такой долг либо
                        оплачивают, либо владелец его списывает. */}
                    {!isPouredInJob(sale) && <button type="button" className="refresh-button" disabled={busy} title="Покупатель принёс масло назад — вернуть в тару и отдать деньги" onClick={() => { setWritingOff(null); setReturning({ sale, reason: "" }); setMessage(""); }}>Возврат</button>}
                    {sale.buyerKind === "workshop" && !sale.paid && role === "owner" && <button type="button" className="refresh-button is-danger" disabled={busy}
                      title="СТО платить не будет — закрыть долг без возврата литров, с причиной в журнал"
                      onClick={() => { setReturning(null); setWritingOff({ sale, reason: "" }); setMessage(""); }}>Списать долг</button>}
                    {isPouredInJob(sale) && <small style={{ flexBasis: "100%", color: "var(--muted)" }}>
                      Залито в работе {sale.jobCode || `#${sale.jobId}`} — в тару не вернуть{!sale.paid && role !== "owner" ? ". Списать долг может владелец" : ""}
                    </small>}
                  </div>}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>}
    </section>
  );
}
