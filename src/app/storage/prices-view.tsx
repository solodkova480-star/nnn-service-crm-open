"use client";

import { useCallback, useMemo, useState } from "react";
import { Banknote, CheckCircle2, CircleAlert, LoaderCircle, RefreshCw, Search } from "lucide-react";

import { formatMoney } from "@/lib/format";
import { PRODUCT_CATEGORY_LABEL, type ProductCategory } from "@/lib/product-category";
import { describeRequestError, fetchWithTimeout } from "@/lib/http-timeout";
import { productBrand } from "@/lib/product-brand";
import { OilDuplicatesPanel } from "./oil-duplicates-panel";

/**
 * Цены на масло: наценки по таре и опту, своя наценка или цена у каждой
 * позиции. Переехало сюда из кабинета владельца — цена решается там же, где
 * масло принимают и продают.
 */

export type PricedProduct = {
  id: number; name: string; viscosity: string; approvals: string;
  pricePerLiterTiyn: number; costPerLiterTiyn: number;
  markupPercent: number | null; manualPricePerLiterTiyn: number | null;
  salePricePerLiterTiyn: number; priceBasis: "manual" | "markup" | "catalog";
  appliedMarkupPercent: number | null; marginPerLiterTiyn: number | null;
  costSource: "container" | "supply" | "unknown";
  canisterPricePerLiterTiyn?: number;
  canisterMarkupPercent?: number;
  canisterPriceBasis?: "manual" | "markup" | "catalog";
  canisterManualPricePerLiterTiyn?: number | null;
  canisterContainerPricePerLiterTiyn?: number | null;
  drumContainerPricePerLiterTiyn?: number | null;
  archived?: boolean;
  category?: string;
};

type Markups = { drum: number; canister: number; wholesale: number };

const PAGE_SIZE = 12;

/**
 * Откуда цена канистры. Ценник, названный при приходе на конкретной таре,
 * сильнее цены масла — и раньше показывался как «задана вручную» с пустым
 * полем: владелец не понимал, откуда цифра и где её снять.
 */
function canisterBasisLabel(product: PricedProduct, canisterMarkup: number): string {
  if (product.canisterPriceBasis === "manual") {
    if (product.canisterManualPricePerLiterTiyn) return "задана вручную";
    if (product.canisterContainerPricePerLiterTiyn) return `ценник на таре ${formatMoney(product.canisterContainerPricePerLiterTiyn)}/л — снять во вкладке «Канистры»`;
    return "задана вручную";
  }
  return `наценка ${product.canisterMarkupPercent ?? canisterMarkup} %`;
}

export function PricesView({ products, markups, canEdit, onProductsChanged, onMarkupsChanged, onSessionExpired }: {
  products: PricedProduct[];
  markups: Markups;
  /** Цены меняет только владелец; менеджер видит их, но не трогает. */
  canEdit: boolean;
  onProductsChanged: () => Promise<void>;
  onMarkupsChanged: () => Promise<void>;
  onSessionExpired: () => void;
}) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, { markup: string; price: string; canister: string }>>({});
  const [savingId, setSavingId] = useState(0);
  const [markupDrafts, setMarkupDrafts] = useState<{ drum: string; canister: string; wholesale: string }>({ drum: "", canister: "", wholesale: "" });
  const [markupSaving, setMarkupSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [fail, setFail] = useState("");
  const [message, setMessage] = useState("");

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return products;
    return products.filter((product) => `${product.name} ${product.viscosity} ${productBrand(product.name)}`.toLowerCase().includes(query));
  }, [products, search]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageSafe = Math.min(page, pageCount - 1);
  const pageProducts = filtered.slice(pageSafe * PAGE_SIZE, pageSafe * PAGE_SIZE + PAGE_SIZE);

  const draft = useCallback((product: PricedProduct) => drafts[product.id] ?? {
    markup: product.markupPercent === null ? "" : String(product.markupPercent),
    price: product.manualPricePerLiterTiyn ? String(Math.round(product.manualPricePerLiterTiyn / 100)) : "",
    canister: product.canisterManualPricePerLiterTiyn ? String(Math.round(product.canisterManualPricePerLiterTiyn / 100)) : "",
  }, [drafts]);

  async function save(product: PricedProduct, extra: { archived?: boolean } = {}) {
    const current = draft(product);
    setFail(""); setMessage(""); setSavingId(product.id);
    try {
      const response = await fetchWithTimeout("/api/owner/catalog/products", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          productId: product.id,
          markupPercent: current.markup.trim() === "" ? null : current.markup.trim(),
          salePriceKzt: current.price.trim() === "" ? null : current.price.trim(),
          canisterSalePriceKzt: current.canister.trim() === "" ? null : current.canister.trim(),
          ...extra,
        }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; product?: PricedProduct };
      if (response.status === 401) { onSessionExpired(); return; }
      if (!response.ok || !payload.product) throw new Error(payload.error ?? "Цена не сохранена");
      setDrafts((all) => { const rest = { ...all }; delete rest[product.id]; return rest; });
      setMessage(`${payload.product.name}: из бочки ${formatMoney(payload.product.salePricePerLiterTiyn)} за литр${payload.product.canisterPricePerLiterTiyn ? `, из канистры ${formatMoney(payload.product.canisterPricePerLiterTiyn)}` : ""}`);
      await onProductsChanged();
    } catch (cause) {
      setFail(describeRequestError(cause, "Цена не сохранена — повторите"));
    } finally {
      setSavingId(0);
    }
  }

  async function saveMarkups() {
    setFail(""); setMessage(""); setMarkupSaving(true);
    try {
      const body: Record<string, number> = {};
      const parse = (value: string) => Number(value.replace(",", "."));
      if (markupDrafts.drum.trim()) body.oilMarkupPercent = parse(markupDrafts.drum);
      if (markupDrafts.canister.trim()) body.oilCanisterMarkupPercent = parse(markupDrafts.canister);
      if (markupDrafts.wholesale.trim()) body.oilWholesaleMarkupPercent = parse(markupDrafts.wholesale);
      if (Object.keys(body).length === 0) { setMessage("Наценки не менялись"); return; }
      const response = await fetchWithTimeout("/api/owner/settings", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (response.status === 401) { onSessionExpired(); return; }
      if (!response.ok) throw new Error(payload.error ?? "Наценки не сохранены");
      setMarkupDrafts({ drum: "", canister: "", wholesale: "" });
      setMessage("Наценки сохранены, цены пересчитаны");
      await onMarkupsChanged();
    } catch (cause) {
      setFail(describeRequestError(cause, "Наценки не сохранены — повторите"));
    } finally {
      setMarkupSaving(false);
    }
  }

  // Каталог в коде и каталог в базе — разные вещи: подбор читает базу. После
  // обновления кода (новые допуски, новые масла) владелец жмёт сюда.
  async function sync() {
    setFail(""); setMessage(""); setSyncing(true);
    try {
      const response = await fetchWithTimeout("/api/owner/catalog/sync", { method: "POST" }, 60_000);
      const payload = await response.json().catch(() => ({})) as { error?: string; catalog?: { productCount?: number } };
      if (response.status === 401) { onSessionExpired(); return; }
      if (!response.ok) throw new Error(payload.error ?? "Каталог не синхронизирован");
      setMessage(`Каталог синхронизирован: ${payload.catalog?.productCount ?? "—"} масел`);
      await onProductsChanged();
    } catch (cause) {
      setFail(describeRequestError(cause, "Каталог не синхронизирован — повторите"));
    } finally {
      setSyncing(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-heading">
        <div><span className="eyebrow">Цены клиенту</span><h2>Наценки и цены на масло</h2></div>
        <Banknote />
      </div>

      {canEdit ? (
        <div className="field-grid" style={{ marginBottom: 14 }}>
          <label>Бочка, %<input value={markupDrafts.drum} onChange={(event) => setMarkupDrafts((all) => ({ ...all, drum: event.target.value }))} inputMode="decimal" placeholder={String(markups.drum)} />
            <small>Льём на посту. Сейчас {markups.drum} %</small></label>
          <label>Канистра, %<input value={markupDrafts.canister} onChange={(event) => setMarkupDrafts((all) => ({ ...all, canister: event.target.value }))} inputMode="decimal" placeholder={String(markups.canister)} />
            <small>Продаём с собой. Сейчас {markups.canister} %</small></label>
          <label>Опт для СТО, %<input value={markupDrafts.wholesale} onChange={(event) => setMarkupDrafts((all) => ({ ...all, wholesale: event.target.value }))} inputMode="decimal" placeholder={String(markups.wholesale)} />
            <small>Если у СТО нет своей. Сейчас {markups.wholesale} %{markups.wholesale === 0 ? " — по закупке, без маржи" : ""}</small></label>
          <label>&nbsp;
            <div className="stock-chips">
              <button type="button" className="refresh-button" disabled={markupSaving} onClick={() => void saveMarkups()}>
                {markupSaving ? <LoaderCircle className="spin" size={15} /> : "Применить наценки"}
              </button>
              <button type="button" className="refresh-button" disabled={syncing} onClick={() => void sync()} title="Подтянуть в базу масла и допуски из обновлённого каталога">
                {syncing ? <LoaderCircle className="spin" size={15} /> : <><RefreshCw size={15} /> Синхронизировать каталог</>}
              </button>
            </div>
          </label>
        </div>
      ) : (
        <p className="field-hint" style={{ marginBottom: 12 }}>Наценки: бочка {markups.drum} %, канистра {markups.canister} %, опт {markups.wholesale} %. Менять их может владелец.</p>
      )}

      {canEdit && <OilDuplicatesPanel onMerged={onProductsChanged} onSessionExpired={onSessionExpired} />}

      <label className="ow-search"><Search size={18} />
        <input value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} placeholder="Найти масло, бренд или вязкость" />
      </label>
      {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
      {message && <p className="soft-badge green"><CheckCircle2 size={16} /> {message}</p>}

      {filtered.length === 0
        ? <div className="empty-state"><CircleAlert /> По запросу масел не нашлось</div>
        : <>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Масло</th><th>Закупка</th><th>Наценка, %</th><th>Из бочки, ₸/л</th><th>Из канистры, ₸/л</th><th>Заработок с литра</th>{canEdit && <th />}</tr></thead>
              <tbody>{pageProducts.map((product) => {
                const current = draft(product);
                const cost = product.costPerLiterTiyn ?? 0;
                return <tr key={product.id}>
                  <td><strong>{product.name}</strong><small>{product.category && product.category !== "oil" ? (PRODUCT_CATEGORY_LABEL[product.category as ProductCategory] ?? product.category) : productBrand(product.name)} · {product.viscosity}{product.archived ? " · в архиве — не закупаем" : ""}</small></td>
                  <td>{cost > 0
                    ? <><strong>{formatMoney(cost)}</strong><small>{product.costSource === "supply" ? "из накладной" : "из бочки"}</small></>
                    : <small>неизвестна</small>}</td>
                  <td>{canEdit
                    ? <input value={current.markup} inputMode="decimal" placeholder={String(markups.drum)} style={{ width: 78 }}
                      onChange={(event) => setDrafts((all) => ({ ...all, [product.id]: { ...current, markup: event.target.value } }))} />
                    : (product.markupPercent !== null ? `${product.markupPercent} %` : <small>общая</small>)}</td>
                  <td>{canEdit
                    ? <input value={current.price} inputMode="decimal" placeholder={String(Math.round(product.salePricePerLiterTiyn / 100))} style={{ width: 104 }}
                      onChange={(event) => setDrafts((all) => ({ ...all, [product.id]: { ...current, price: event.target.value } }))} />
                    : <strong>{formatMoney(product.salePricePerLiterTiyn)}</strong>}</td>
                  {/* Цена с собой: та же закупка, наценка на канистры (или своя
                      наценка масла, если она задана). */}
                  <td>{canEdit
                    ? <><input value={current.canister} inputMode="decimal" placeholder={product.canisterPricePerLiterTiyn ? String(Math.round(product.canisterPricePerLiterTiyn / 100)) : "по наценке"} style={{ width: 104 }}
                      onChange={(event) => setDrafts((all) => ({ ...all, [product.id]: { ...current, canister: event.target.value } }))} />
                      <small>{canisterBasisLabel(product, markups.canister)}</small></>
                    : product.canisterPricePerLiterTiyn
                      ? <><strong>{formatMoney(product.canisterPricePerLiterTiyn)}</strong><small>{canisterBasisLabel(product, markups.canister)}</small></>
                      : <small>—</small>}</td>
                  <td>{product.marginPerLiterTiyn === null
                    ? <small>нет закупки — считать не от чего</small>
                    : <><strong>{formatMoney(product.marginPerLiterTiyn)}</strong><small>
                      {product.priceBasis === "manual"
                        ? (product.manualPricePerLiterTiyn ? "цена задана вручную" : product.drumContainerPricePerLiterTiyn ? `ценник на бочке ${formatMoney(product.drumContainerPricePerLiterTiyn)}/л — снять во вкладке «Бочки»` : "цена задана вручную")
                        : product.priceBasis === "markup" ? `наценка ${product.appliedMarkupPercent} %` : "прайс поставщика"}</small></>}</td>
                  {canEdit && <td><div className="stock-chips"><button type="button" className="refresh-button" disabled={savingId === product.id} onClick={() => void save(product)}>
                    {savingId === product.id ? <LoaderCircle className="spin" size={15} /> : "Сохранить"}
                  </button>
                  <button type="button" className="refresh-button" disabled={savingId === product.id} title={product.archived ? "Вернуть масло в работу: снова в прогнозе склада" : "Больше не закупаем: убрать из прогноза склада «пора заказывать», история остаётся"} onClick={() => void save(product, { archived: !product.archived })}>
                    {product.archived ? "Вернуть из архива" : "В архив"}
                  </button></div></td>}
                </tr>;
              })}</tbody>
            </table>
          </div>
          <div className="stock-chips" style={{ marginTop: 12 }}>
            <button type="button" className="refresh-button" disabled={pageSafe === 0} onClick={() => setPage(Math.max(0, pageSafe - 1))}>Назад</button>
            <span className="stock-chip">Страница {pageSafe + 1} из {pageCount} · {filtered.length} масел</span>
            <button type="button" className="refresh-button" disabled={pageSafe >= pageCount - 1} onClick={() => setPage(pageSafe + 1)}>Дальше</button>
          </div>
        </>}
      <p className="field-hint">Цена в кассе — закупка плюс наценка. Вписанная вручную цена сильнее наценки: у бочки — своя, у канистры — своя (иначе канистра считается по наценке на канистры {markups.canister} % или по наценке масла). Ценник, названный при приходе конкретной канистры, сильнее всего. Пустые поля возвращают позицию к наценке.</p>
    </section>
  );
}
