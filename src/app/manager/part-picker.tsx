import { useMemo, useState } from "react";

import { formatMoney } from "@/lib/format";
import { FILTER_KIND_LABEL, partMatchesQuery, partOfKind, type FilterKind } from "@/lib/part-search";

/**
 * Деталь со склада под услугу-фильтр (05.11.2026). Был выпадающий список на
 * весь склад фильтров — после накладных на 400 позиций в нём не найти
 * «SPA 1284». Теперь: подобранное по машине — первым, поиск по артикулу,
 * аналогу и машине, по умолчанию только фильтры этого вида (салонные к
 * салонному), список страницами. Ничего не выбрано — «без списания», как раньше.
 */

export type PickerPart = { id: number; sku: string; name: string; category: string; quantity: number; salePriceTiyn: number };

const PAGE_SIZE = 8;

export function PartPicker({ value, onChange, catalog, matched = [], kind, label }: {
  value: number | undefined;
  onChange: (id: number | undefined) => void;
  catalog: PickerPart[];
  /** Подходит по подбору для этой машины — наверх списка, с пометкой. */
  matched?: PickerPart[];
  kind?: FilterKind;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [onlyKind, setOnlyKind] = useState(true);
  const [page, setPage] = useState(0);

  const all = useMemo(() => {
    const seen = new Set<number>();
    return [...matched, ...catalog].filter((part) => (seen.has(part.id) ? false : (seen.add(part.id), true)));
  }, [matched, catalog]);
  const matchedIds = useMemo(() => new Set(matched.map((part) => part.id)), [matched]);
  const chosen = value ? all.find((part) => part.id === value) : undefined;
  const results = useMemo(() => all.filter((part) => (!kind || !onlyKind || matchedIds.has(part.id) || partOfKind(part, kind)) && partMatchesQuery(part, query)),
    [all, kind, onlyKind, matchedIds, query]);
  const pages = Math.max(1, Math.ceil(results.length / PAGE_SIZE));
  const safePage = Math.min(page, pages - 1);
  const slice = results.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const price = (part: PickerPart) => (part.salePriceTiyn > 0 ? formatMoney(part.salePriceTiyn) : "цены нет");

  return <div className="part-picker">
    <div className="part-picker-current">
      {chosen
        ? <span><strong>{chosen.sku}</strong> · {chosen.name} · {chosen.quantity} шт · {price(chosen)}</span>
        : <span className="is-empty">Без списания со склада — клиент со своим или докупим</span>}
      <button type="button" className="link-reissue" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        {open ? "Свернуть" : chosen ? "Сменить" : `Выбрать со склада (${all.length})`}
      </button>
      {chosen && <button type="button" className="link-reissue" onClick={() => onChange(undefined)}>без списания</button>}
    </div>
    {open && <div className="part-picker-panel">
      <input type="search" value={query} autoFocus aria-label={`${label}: поиск по складу`}
        placeholder="Артикул, аналог или машина: SPA 1284, SG 1084, CS75"
        onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
      {kind && <label className="part-picker-kind">
        <input type="checkbox" checked={onlyKind} onChange={(event) => { setOnlyKind(event.target.checked); setPage(0); }} /> только {FILTER_KIND_LABEL[kind]}
      </label>}
      {slice.length > 0
        ? <ul aria-label={label}>{slice.map((part) => <li key={part.id}>
          <button type="button" className={part.id === value ? "is-chosen" : undefined} aria-pressed={part.id === value}
            onClick={() => { onChange(part.id); setOpen(false); setQuery(""); setPage(0); }}>
            <strong>{part.sku}</strong>
            <span>{part.name}</span>
            <small>{part.quantity} шт · {price(part)}{matchedIds.has(part.id) ? " · подходит по подбору" : ""}</small>
          </button>
        </li>)}</ul>
        : <small>{query.trim() ? "По запросу на складе ничего нет" : "На складе таких фильтров нет"}{kind && onlyKind ? ` — снимите «только ${FILTER_KIND_LABEL[kind]}», чтобы искать по всему складу` : ""}</small>}
      {pages > 1 && <div className="part-picker-pager">
        <button type="button" className="refresh-button" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>‹ Назад</button>
        <span>{safePage + 1} из {pages} · найдено {results.length}</span>
        <button type="button" className="refresh-button" disabled={safePage >= pages - 1} onClick={() => setPage(safePage + 1)}>Дальше ›</button>
      </div>}
    </div>}
  </div>;
}
