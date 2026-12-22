"use client";

import { Info, Search, X } from "lucide-react";
import { Fragment, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ComparableOil, OilComparison } from "@/lib/catalog-compare";
import { matchesOilQuery, nextRadioIndex, oilCountText, oilMatchTone, oilStockCountText, OIL_LIST_LIMIT, stockFilteredOilRows, visibleOilRows } from "./intake-format";

/** inStock — есть ли масло на складе сейчас; без него список показывает весь каталог. */
export type OilChoiceProduct = ComparableOil & { stockText?: string; priceText?: string; inStock?: boolean };
/**
 * section — заголовок группы над строкой («Из бочки», «Канистры»): строки
 * приходят уже сгруппированными, заголовок рисуется там, где группа сменилась.
 */
export type OilChoiceItem<T extends OilChoiceProduct> = { product: T; comparison: OilComparison; section?: string };

type OilChoiceListProps<T extends OilChoiceProduct> = {
  /** Весь каталог, уже упорядоченный rankCatalog: ближние к требованию сверху. */
  items: Array<OilChoiceItem<T>>;
  selectedId: number | null;
  onSelect: (id: number) => void;
  /** «RAVENOL для 2AR-FE: 0W-20, 5W-16 · сервисная 4,4 л» — одна строка подсказки. */
  requirementText?: string;
  /** Что сказать, если в каталоге вообще нет масел. */
  emptyText?: string;
  /** Подпись радио-группы для диктора. */
  label?: string;
};

/**
 * Выбор масла из ВСЕГО каталога. Раньше стойка показывала урезанный список:
 * «универсальное 10W-40 с ACEA E7 в мотор нельзя», «ATF в механику нельзя» —
 * и менеджер не мог залить то, что решил. Теперь видно всё: подходящие по
 * вязкости подняты наверх и подписаны зелёным, остальные подписаны янтарным
 * «вязкость не та» — но выбрать можно любое. Сравнение — подсказка, не замок.
 */
export function OilChoiceList<T extends OilChoiceProduct>({ items, selectedId, onSelect, requirementText, emptyText, label = "Масло" }: OilChoiceListProps<T>) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  /**
   * Список синхронен со складом: по умолчанию только масла, которые есть
   * (бочка или канистры). Каталог в 240 позиций с «нет на складе» мешал —
   * менеджер выбирал масло, которого нет, и приёмка отказывала «нет тары».
   * Весь каталог — одной кнопкой, если масло везут под заказ.
   */
  const [stockOnly, setStockOnly] = useState(true);
  const hasStockInfo = useMemo(() => items.some((item) => typeof item.product.inStock === "boolean"), [items]);
  // Считаем масла, а не строки: у масла с бочкой и канистрами их две
  // (строка канистр — тот же id со знаком минус).
  const inStockCount = useMemo(() => new Set(items.filter((item) => item.product.inStock).map((item) => Math.abs(item.product.id))).size, [items]);
  const stockMode = hasStockInfo && stockOnly;
  const pool = useMemo(() => stockFilteredOilRows(items, stockMode, selectedId), [items, stockMode, selectedId]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const rowRefs = useRef(new Map<number, HTMLButtonElement>());
  const baseId = useId();
  const searchId = `${baseId}-search`;
  const listId = `${baseId}-list`;

  /**
   * Порядок строк замирает, пока курсор или фокус в списке. Порядок зависит от
   * требования машины, а выбирать масло теперь можно, не дожидаясь подбора:
   * ответ RAVENOL приходил, когда менеджер уже целился в строку, список
   * пересортировывался под курсором, и клик попадал в соседнее масло. Подписи
   * совпадений при этом обновляются — не меняется только место строк.
   */
  const [frozenOrder, setFrozenOrder] = useState<number[] | null>(null);
  const pointerInside = useRef(false);
  const focusInside = useRef(false);

  const matching = useMemo(() => pool.filter((item) => matchesOilQuery(item.product, query)), [pool, query]);
  // Сколько нашлось бы во всём каталоге — подсказка, когда на складе по запросу пусто.
  const matchingInCatalog = useMemo(() => stockMode && query.trim() ? items.filter((item) => matchesOilQuery(item.product, query)).length : 0, [items, query, stockMode]);
  const filtered = useMemo(() => {
    if (!frozenOrder) return matching;
    const place = new Map(frozenOrder.map((id, index) => [id, index]));
    // Новые строки (каталог перечитался) — в конец, в их собственном порядке.
    return [...matching].sort((left, right) => (place.get(left.product.id) ?? Number.MAX_SAFE_INTEGER) - (place.get(right.product.id) ?? Number.MAX_SAFE_INTEGER));
  }, [matching, frozenOrder]);
  const suitable = useMemo(() => pool.filter((item) => item.comparison.viscosityMatch).length, [pool]);
  const rows = visibleOilRows(filtered, selectedId, expanded);
  const hidden = filtered.length - rows.length;

  // Замораживаем порядок всего каталога, а не только найденного: поиск,
  // поправленный при курсоре над списком, не должен сваливать строки в хвост.
  const freezeOrder = () => { if (!frozenOrder) setFrozenOrder(items.map((item) => item.product.id)); };
  const releaseOrder = () => { if (!pointerInside.current && !focusInside.current) setFrozenOrder(null); };

  // Роуминг-фокус: Tab попадает в список один раз — на выбранное масло, а
  // по списку ходят стрелками. Иначе до кнопки «Создать заказ» — сорок Tab.
  const has = (id: number | null) => id !== null && rows.some((row) => row.product.id === id);
  const focusOwner = has(activeId) ? activeId : has(selectedId) ? selectedId : rows[0]?.product.id ?? null;

  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const ids = rows.map((row) => row.product.id);
    const current = ids.findIndex((id) => rowRefs.current.get(id) === document.activeElement);
    const next = nextRadioIndex(current, event.key, ids.length);
    if (next === null) return;
    // Стрелки только переводят фокус; выбирает Enter или пробел. Иначе, пока
    // менеджер листает сорок масел, итог внизу пересчитывался бы на каждом шаге.
    event.preventDefault();
    const id = ids[next];
    setActiveId(id);
    rowRefs.current.get(id)?.focus();
  }

  return (
    <div className="ik-oils">
      {requirementText && (
        <p className="ik-hint">
          <Info size={18} aria-hidden="true" />
          <span className="ik-hint-text">{requirementText}</span>
          <em>подсказка — выбирайте любое</em>
        </p>
      )}

      <div className="ik-oils-toolbar">
        <label className="ik-search-field" htmlFor={searchId}>
          <Search size={16} aria-hidden="true" />
          <input
            id={searchId}
            type="search"
            autoComplete="off"
            enterKeyHint="search"
            placeholder="Любое масло: бренд, вязкость, допуск…"
            aria-label="Поиск масла по каталогу"
            aria-controls={listId}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Enter в поиске не должен отправлять заказ: берём первое найденное.
              if (event.key === "Enter") {
                event.preventDefault();
                if (filtered[0]) onSelect(filtered[0].product.id);
              }
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
          {query && (
            <button type="button" className="ik-search-clear" aria-label="Очистить поиск" onClick={() => setQuery("")}>
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </label>
        <span className="ik-oils-count ik-num" aria-live="polite">
          {stockMode ? oilStockCountText(inStockCount, suitable, filtered.length, query) : oilCountText(items.length, suitable, filtered.length, query)}
        </span>
        {hasStockInfo && (
          <button type="button" className="ik-link-button" aria-pressed={!stockOnly} onClick={() => { setStockOnly((value) => !value); setExpanded(false); }}>
            {stockOnly ? `Весь каталог (${items.length})` : `Только на складе (${inStockCount})`}
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <p className="ik-empty">{emptyText ?? "В каталоге пока нет масел — добавьте их на складе, и они появятся здесь."}</p>
      ) : pool.length === 0 ? (
        <p className="ik-empty">
          На складе сейчас нет ни одного масла — примите приход на складе или выберите из каталога.
          <button type="button" className="ik-link-button" onClick={() => setStockOnly(false)}>Показать весь каталог</button>
        </p>
      ) : filtered.length === 0 ? (
        <p className="ik-empty">
          {stockMode ? `На складе по запросу «${query.trim()}» ничего нет.` : `По запросу «${query.trim()}» ничего нет.`}
          {matchingInCatalog > 0 && (
            <button type="button" className="ik-link-button" onClick={() => setStockOnly(false)}>В каталоге есть: {matchingInCatalog} — показать</button>
          )}
          <button type="button" className="ik-link-button" onClick={() => setQuery("")}>Сбросить поиск</button>
        </p>
      ) : (
        <div id={listId} className="ik-oil-list" role="radiogroup" aria-label={label} onKeyDown={onListKeyDown}
          onPointerEnter={() => { pointerInside.current = true; freezeOrder(); }}
          onPointerLeave={() => { pointerInside.current = false; releaseOrder(); }}
          onFocus={() => { focusInside.current = true; freezeOrder(); }}
          onBlur={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            focusInside.current = false;
            releaseOrder();
          }}>
          {rows.map(({ product, comparison, section }, index) => {
            const checked = product.id === selectedId;
            const header = section && section !== rows[index - 1]?.section ? section : null;
            return (
              <Fragment key={product.id}>
              {header && <p className="ik-oil-section" role="presentation">{header}</p>}
              <button
                ref={(node) => {
                  if (node) rowRefs.current.set(product.id, node);
                  else rowRefs.current.delete(product.id);
                }}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={product.id === focusOwner ? 0 : -1}
                className="ik-oil"
                data-tone={oilMatchTone(comparison)}
                onFocus={() => setActiveId(product.id)}
                onClick={() => onSelect(product.id)}
              >
                <span className="ik-oil-dot" aria-hidden="true" />
                <span className="ik-oil-main">
                  <span className="ik-oil-name">{product.name}</span>
                  <span className="ik-oil-match">{comparison.label}</span>
                </span>
                {product.stockText && <span className="ik-oil-stock">{product.stockText}</span>}
                {product.priceText && <span className="ik-oil-price ik-num">{product.priceText}</span>}
              </button>
              </Fragment>
            );
          })}
        </div>
      )}

      {filtered.length > OIL_LIST_LIMIT && (hidden > 0 || expanded) && (
        <button type="button" className="ik-more" aria-controls={listId} aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Свернуть" : `Показать все (${filtered.length})`}
        </button>
      )}
    </div>
  );
}
