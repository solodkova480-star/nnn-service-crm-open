"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { Boxes, CheckCircle2, CircleAlert, LoaderCircle, PackagePlus, Search } from "lucide-react";

import { formatMoney } from "@/lib/format";
import { partMatchesQuery } from "@/lib/part-search";
import { describeRequestError, fetchWithTimeout } from "@/lib/http-timeout";

/**
 * Штучный склад: фильтры, запчасти, расходники. Считается поштучно и с
 * бочками не смешивается — фильтр нельзя списать «в миллилитрах». Переехал
 * сюда из кабинета владельца и открыт менеджеру: фильтры продают на стойке.
 */

type Item = {
  id: number; sku: string; name: string; category: string; unit: string; quantity: number;
  costTiyn: number; salePriceTiyn: number; available: boolean;
};
type Movement = {
  id: number; itemId: number; sku: string; name: string; unit: string; type: string;
  deltaQuantity: number; balanceAfterQuantity: number; reference: string; note: string; createdAt: string;
};

const selectStyle = { width: "100%", border: "1px solid var(--line)", borderRadius: 11, padding: 12, background: "white", color: "var(--ink)", font: "inherit" };
const MOVEMENT_LABELS: Record<string, string> = { receipt: "Приход", sale: "Продажа", adjustment: "Корректировка" };
/** Единица — словом из списка: в свободное поле вписывали количество, и остаток читался «5 5». */
const UNITS = ["шт", "компл", "пара", "уп", "набор", "л", "кг", "м"];

function moment(value: string) {
  const stamp = new Date(value);
  if (Number.isNaN(stamp.getTime())) return value;
  return new Intl.DateTimeFormat("ru-KZ", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(stamp);
}

const PAYMENT_LABELS: Array<[string, string]> = [["cash", "Наличные"], ["kaspi", "Kaspi"], ["card", "Карта"], ["transfer", "Перевод"]];
/** Ключ попытки продажи: повтор того же запроса (обрыв связи) сервер не продаст второй раз. */
const PARTS_PAGE_SIZE = 25;
const saleRequestId = (itemId: number) => `parts-${itemId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function PartsView({ onSessionExpired, onChanged, lowOnly: initialLowOnly = false }: { onSessionExpired: () => void; onChanged?: () => void; lowOnly?: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  const [movements, setMovements] = useState<Movement[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  // 400 фильтров одной таблицей не листаются — по 25 на страницу.
  const [page, setPage] = useState(0);
  const [fail, setFail] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  // Операция над строкой: приход, продажа или пересчёт.
  const [opItem, setOpItem] = useState<Item | null>(null);
  const [opAction, setOpAction] = useState<"receipt" | "sale" | "adjust">("sale");
  const [opQuantity, setOpQuantity] = useState("1");
  const [opNote, setOpNote] = useState("");
  /** Продажа с полки — как заказ-наряд: со способом оплаты, чтобы касса сошлась. */
  const [opPayment, setOpPayment] = useState("cash");
  /** Порог «заканчивается» из настроек владельца: штук столько или меньше. */
  const [lowThreshold, setLowThreshold] = useState(1);
  const [lowOnly, setLowOnly] = useState(initialLowOnly);
  // Новый товар.
  const [draft, setDraft] = useState({ sku: "", name: "", category: "Фильтры", unit: "шт", quantity: "0", costKzt: "", saleKzt: "" });
  /** Цена клиенту прямо в строке: id → что ввели (₸ за штуку). */
  const [priceDrafts, setPriceDrafts] = useState<Record<number, string>>({});

  async function savePrice(item: Item) {
    const raw = priceDrafts[item.id];
    if (raw === undefined) return;
    const kzt = Number(raw.replace(/\s/g, "").replace(",", "."));
    if (!Number.isFinite(kzt) || kzt < 0) { setFail("Цена — число в тенге за штуку"); return; }
    const ok = await mutate({ action: "price", itemId: item.id, salePriceTiyn: Math.round(kzt * 100) },
      `${item.name}: цена клиенту ${formatMoney(Math.round(kzt * 100))}${item.salePriceTiyn <= 0 && kzt > 0 && Number(item.quantity) > 0 ? " — деталь снова в продаже" : ""}`);
    if (ok) setPriceDrafts((all) => { const next = { ...all }; delete next[item.id]; return next; });
  }

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetchWithTimeout("/api/owner/warehouse", { cache: "no-store" });
      const payload = await response.json().catch(() => null) as { error?: string; items?: Item[]; movements?: Movement[]; lowStockThreshold?: number } | null;
      if (response.status === 401) { onSessionExpired(); return; }
      if (!response.ok) throw new Error(payload?.error ?? "Склад запчастей не загрузился");
      setItems(payload?.items ?? []);
      setMovements(payload?.movements ?? []);
      if (typeof payload?.lowStockThreshold === "number") setLowThreshold(payload.lowStockThreshold);
    } catch (cause) {
      setFail(describeRequestError(cause, "Склад запчастей не загрузился — попробуйте ещё раз"));
    } finally {
      setLoading(false);
    }
  }, [onSessionExpired]);

  // Состояние меняется в колбэке сетевого ответа, а не в теле эффекта.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  /** Заканчивается: в продаже и штук не больше порога. Снятое с продажи — не ассортимент. */
  const isLow = useCallback((item: Item) => item.available && Number(item.quantity) <= lowThreshold, [lowThreshold]);
  const lowCount = useMemo(() => items.filter(isLow).length, [items, isLow]);
  const filtered = useMemo(() => {
    const pool = lowOnly ? items.filter(isLow) : items;
    // Артикул без пробелов и дефисов, русские «А/С» как латинские — см. part-search.
    return search.trim() ? pool.filter((item) => partMatchesQuery(item, search)) : pool;
  }, [items, search, lowOnly, isLow]);
  const pages = Math.max(1, Math.ceil(filtered.length / PARTS_PAGE_SIZE));
  const safePage = Math.min(page, pages - 1);
  const pageItems = filtered.slice(safePage * PARTS_PAGE_SIZE, (safePage + 1) * PARTS_PAGE_SIZE);

  async function mutate(body: Record<string, unknown>, done: string) {
    setFail(""); setMessage(""); setBusy(true);
    try {
      const response = await fetchWithTimeout("/api/owner/warehouse", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (response.status === 401) { onSessionExpired(); return; }
      if (!response.ok) throw new Error(payload.error ?? "Не записано");
      setMessage(done);
      await load();
      onChanged?.();
      return true;
    } catch (cause) {
      setFail(describeRequestError(cause, "Не записано — повторите"));
      return false;
    } finally {
      setBusy(false);
    }
  }

  /**
   * Продажа с полки проводится заказом-нарядом: деталь списывается тем же
   * складом, а продажа ложится в кассу со способом оплаты. Раньше «Продать»
   * здесь только убавлял остаток — деньги шли в отчёт «способ не указан» и не
   * сходились с Kaspi и наличными.
   */
  async function sellShelf(item: Item, quantity: number) {
    setFail(""); setMessage(""); setBusy(true);
    try {
      const response = await fetchWithTimeout("/api/storage/order", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lines: [{ type: "part", itemId: item.id, quantity }], buyerKind: "walk_in", paymentMethod: opPayment, paid: true, note: opNote.trim(), requestId: saleRequestId(item.id) }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; totalTiyn?: number };
      if (response.status === 401) { onSessionExpired(); return false; }
      if (!response.ok) throw new Error(payload.error ?? "Продажа не записана");
      setMessage(`${item.name} (${item.sku}): продано ${quantity.toLocaleString("ru-KZ")} ${item.unit}${payload.totalTiyn ? ` на ${formatMoney(payload.totalTiyn)}` : ""} · ${PAYMENT_LABELS.find(([key]) => key === opPayment)?.[1] ?? opPayment}`);
      await load();
      onChanged?.();
      return true;
    } catch (cause) {
      setFail(describeRequestError(cause, "Продажа не записана — повторите"));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function submitOp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!opItem) return;
    const quantity = Number(opQuantity.replace(",", "."));
    if (!Number.isFinite(quantity) || quantity === 0) { setFail("Укажите количество"); return; }
    if (opAction === "sale") {
      if (await sellShelf(opItem, Math.abs(quantity))) { setOpItem(null); setOpQuantity("1"); setOpNote(""); }
      return;
    }
    const ok = await mutate({
      action: opAction, itemId: opItem.id,
      quantity: opAction === "adjust" ? quantity : Math.abs(quantity),
      reference: "", note: opNote.trim(),
    }, `${opItem.name}: ${MOVEMENT_LABELS[opAction === "adjust" ? "adjustment" : opAction]} записана`);
    if (ok) { setOpItem(null); setOpQuantity("1"); setOpNote(""); }
  }

  /**
   * Удалить позицию целиком — заведённую с ошибкой (выдуманный артикул,
   * задвоение). Сервер удаляет только то, что ни разу не продавали, и только
   * у владельца; проданное — «Снять».
   */
  async function removeItem(item: Item) {
    if (!window.confirm(`Удалить «${item.name}» (${item.sku}) со склада целиком? Остаток ${Number(item.quantity).toLocaleString("ru-KZ")} ${item.unit} и приходы по ней пропадут.`)) return;
    await mutate({ action: "delete", itemId: item.id }, `${item.name} (${item.sku}) удалён со склада`);
  }

  async function submitNew(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ok = await mutate({
      action: "create",
      sku: draft.sku.trim(), name: draft.name.trim(), category: draft.category.trim() || "Прочее", unit: UNITS.includes(draft.unit) ? draft.unit : "шт",
      quantity: Number(draft.quantity.replace(",", ".")) || 0,
      costTiyn: Math.round((Number(draft.costKzt.replace(",", ".")) || 0) * 100),
      salePriceTiyn: Math.round((Number(draft.saleKzt.replace(",", ".")) || 0) * 100),
      available: true,
    }, `${draft.name.trim()} добавлен на склад`);
    if (ok) setDraft({ sku: "", name: "", category: "Фильтры", unit: "шт", quantity: "0", costKzt: "", saleKzt: "" });
  }

  return (
    <section className="panel">
      <div className="panel-heading">
        <div><span className="eyebrow">Поштучно</span><h2>Фильтры, запчасти, расходники</h2></div>
        <Boxes />
      </div>
      <label className="ow-search"><Search size={18} />
        <input value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} placeholder="Артикул, аналог, машина или категория: SPA 1284, SG 1084, CS75" />
      </label>
      {(lowCount > 0 || lowOnly) && <div className="stock-chips" style={{ marginTop: 8 }}>
        <button type="button" className={`refresh-button${lowOnly ? " is-active" : ""}`} aria-pressed={lowOnly} onClick={() => { setLowOnly((value) => !value); setPage(0); }}
          title={`В продаже и на полке ${lowThreshold} шт или меньше — порог в настройках владельца`}>
          <CircleAlert size={15} /> {lowOnly ? "Показать все" : `Заканчиваются: ${lowCount}`}
        </button>
      </div>}
      {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
      {message && <p className="soft-badge green"><CheckCircle2 size={16} /> {message}</p>}

      {loading && items.length === 0
        ? <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем…</div>
        : filtered.length === 0
          ? <div className="empty-state"><CircleAlert /> {search ? "По запросу ничего нет" : "Запчастей на складе ещё нет — добавьте первую ниже"}</div>
          : <div className="table-wrap">
            <table>
              <thead><tr><th>Артикул</th><th>Товар</th><th>Остаток</th><th>Цена</th><th /></tr></thead>
              <tbody>{pageItems.map((item) => (
                <tr key={item.id} style={item.available ? undefined : { opacity: 0.7 }}>
                  <td><strong>{item.sku}</strong><small>{item.category}{item.available ? "" : " · не в продаже"}</small></td>
                  <td><strong>{item.name}</strong><small>Закупка {formatMoney(item.costTiyn)}</small></td>
                  <td><strong>{Number(item.quantity).toLocaleString("ru-KZ")} {item.unit}</strong>{Number(item.quantity) <= 0
                    ? <small className={item.available ? "stock-low" : undefined}>закончилось{item.available ? " — закажите" : ""}</small>
                    : isLow(item) ? <small className="stock-low">заканчивается</small> : null}</td>
                  <td>
                    {(() => {
                      const shown = String(Math.round(item.salePriceTiyn / 100));
                      const draftValue = priceDrafts[item.id];
                      const dirty = draftValue !== undefined && draftValue.trim() !== shown;
                      return <div className="stock-price-cell">
                        <input value={draftValue ?? shown} inputMode="decimal" aria-label="Цена клиенту, ₸ за штуку"
                          onChange={(event) => setPriceDrafts((all) => ({ ...all, [item.id]: event.target.value }))}
                          onKeyDown={(event) => { if (event.key === "Enter" && dirty) { event.preventDefault(); void savePrice(item); } }} />
                        <small>{item.salePriceTiyn <= 0 ? "нет цены — не в продаже, впишите и Enter" : `₸ за 1 ${item.unit}`}</small>
                        {dirty && <button type="button" className="refresh-button is-active" disabled={busy} onClick={() => void savePrice(item)}>Сохранить</button>}
                      </div>;
                    })()}
                  </td>
                  <td>
                    <div className="stock-chips">
                      <button type="button" className="refresh-button" disabled={busy} onClick={() => { setOpItem(item); setOpAction("sale"); setOpQuantity("1"); }}>Продать</button>
                      <button type="button" className="refresh-button" disabled={busy} onClick={() => { setOpItem(item); setOpAction("receipt"); setOpQuantity("1"); }}>Приход</button>
                      <button type="button" className="refresh-button" disabled={busy} title={item.available ? "Снять с продажи" : "Вернуть в продажу"}
                        onClick={() => void mutate({ action: "availability", itemId: item.id, available: !item.available }, item.available ? `${item.name} снят с продажи` : `${item.name} снова в продаже`)}>
                        {item.available ? "Снять" : "Вернуть"}
                      </button>
                      <button type="button" className="refresh-button is-danger" disabled={busy} title="Удалить позицию со склада целиком — если её ни разу не продавали"
                        onClick={() => void removeItem(item)}>Удалить</button>
                    </div>
                  </td>
                </tr>
              ))}</tbody>
            </table>
            {pages > 1 && <div className="part-picker-pager" style={{ marginTop: 8 }} role="navigation" aria-label="Страницы склада запчастей">
              <button type="button" className="refresh-button" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>‹ Назад</button>
              <span>Позиции {safePage * PARTS_PAGE_SIZE + 1}–{Math.min(filtered.length, (safePage + 1) * PARTS_PAGE_SIZE)} из {filtered.length} · страница {safePage + 1} из {pages}</span>
              <button type="button" className="refresh-button" disabled={safePage >= pages - 1} onClick={() => setPage(safePage + 1)}>Дальше ›</button>
            </div>}
          </div>}

      {opItem && (
        <form onSubmit={submitOp} className="panel" style={{ marginTop: 14, padding: 14 }}>
          <strong>{opItem.name}</strong> <small>· остаток {Number(opItem.quantity).toLocaleString("ru-KZ")} {opItem.unit}</small>
          <div className="field-grid" style={{ marginTop: 10 }}>
            <label>Операция
              <select value={opAction} onChange={(event) => setOpAction(event.target.value as typeof opAction)} style={selectStyle}>
                <option value="sale">Продажа</option>
                <option value="receipt">Приход</option>
                <option value="adjust">Пересчёт (± к остатку)</option>
              </select>
            </label>
            <label>Количество, {opItem.unit}<input value={opQuantity} onChange={(event) => setOpQuantity(event.target.value)} inputMode="decimal" required /></label>
            {opAction === "sale" && <label>Оплата
              <select value={opPayment} onChange={(event) => setOpPayment(event.target.value)} style={selectStyle}>
                {PAYMENT_LABELS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>}
            <label style={{ gridColumn: "1 / -1" }}>Примечание<input value={opNote} onChange={(event) => setOpNote(event.target.value)} placeholder={opAction === "adjust" ? "Почему остаток разошёлся" : "Необязательно"} maxLength={500} /></label>
          </div>
          <div className="stock-chips" style={{ marginTop: 10 }}>
            <button className="primary-button" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : "Записать"}</button>
            <button type="button" className="refresh-button" onClick={() => setOpItem(null)}>Отмена</button>
          </div>
        </form>
      )}

      <details className="ow-disclosure ow-disclosure-inset" style={{ marginTop: 18 }}>
        <summary><span className="ow-disclosure-icon"><PackagePlus size={21} /></span><span><strong>Добавить товар</strong><small>Новый фильтр, запчасть или расходник</small></span></summary>
        <div className="ow-disclosure-body">
          <form onSubmit={submitNew}>
            <div className="field-grid">
              <label>Артикул<input value={draft.sku} onChange={(event) => setDraft((all) => ({ ...all, sku: event.target.value }))} placeholder="WL7172" required /></label>
              <label>Название<input value={draft.name} onChange={(event) => setDraft((all) => ({ ...all, name: event.target.value }))} placeholder="Фильтр масляный WIX WL7172" required /></label>
              <label>Категория<input value={draft.category} onChange={(event) => setDraft((all) => ({ ...all, category: event.target.value }))} placeholder="Фильтры" /></label>
              <label>Единица
                <select value={draft.unit} onChange={(event) => setDraft((all) => ({ ...all, unit: event.target.value }))} style={selectStyle}>
                  {UNITS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                </select>
              </label>
              <label>Остаток<input value={draft.quantity} onChange={(event) => setDraft((all) => ({ ...all, quantity: event.target.value }))} inputMode="decimal" /></label>
              <label>Закупка, ₸<input value={draft.costKzt} onChange={(event) => setDraft((all) => ({ ...all, costKzt: event.target.value }))} inputMode="decimal" /></label>
              <label>Цена клиенту, ₸<input value={draft.saleKzt} onChange={(event) => setDraft((all) => ({ ...all, saleKzt: event.target.value }))} inputMode="decimal" /></label>
            </div>
            <button className="primary-button" disabled={busy} style={{ marginTop: 12 }}>
              {busy ? <LoaderCircle className="spin" size={16} /> : <><PackagePlus size={16} /> Добавить на склад</>}
            </button>
          </form>
        </div>
      </details>

      {movements.length > 0 && (
        <div className="table-wrap" style={{ marginTop: 18 }}>
          <table>
            <thead><tr><th>Когда</th><th>Операция</th><th>Товар</th><th>Кол-во</th><th>Остаток</th></tr></thead>
            <tbody>{movements.slice(0, 12).map((movement) => (
              <tr key={movement.id}>
                <td>{moment(movement.createdAt)}</td>
                <td><strong>{MOVEMENT_LABELS[movement.type] ?? movement.type}</strong><small>{movement.note || movement.reference || ""}</small></td>
                <td><strong>{movement.name}</strong><small>{movement.sku}</small></td>
                <td>{Number(movement.deltaQuantity) > 0 ? "+" : ""}{Number(movement.deltaQuantity).toLocaleString("ru-KZ")} {movement.unit}</td>
                <td>{Number(movement.balanceAfterQuantity).toLocaleString("ru-KZ")} {movement.unit}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}
