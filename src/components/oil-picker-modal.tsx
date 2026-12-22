"use client";

import { ArrowLeft, ArrowRight, Check, CheckCircle2, Droplets, Gauge, Search, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import type { OilComparison } from "@/lib/catalog-compare";
import { approvalsCovered, isCloseMatch } from "@/lib/intake-oil-choices";
import { productBrand, productNameWithoutBrand } from "@/lib/product-brand";
import { useDialogA11y } from "./use-dialog-a11y";

export type OilPickerProduct = {
  id: number;
  name: string;
  viscosity: string;
  approvals: string;
  pricePerLiterTiyn: number;
  containerId: number | null;
  containerCode: string | null;
  remainingMl: number | null;
  /** Автобочка открыта или запечатана; сколько ещё тары этого масла на складе. */
  containerStatus?: "open" | "sealed" | null;
  openDrums?: number;
  sealedDrums?: number;
  canisters?: number;
};

/** Масло каталога и его сравнение с требованием машины — порядок задаёт стойка. */
export type OilPickerChoice = { product: OilPickerProduct; comparison: OilComparison };

/** Есть что лить: бочка (открытая или запечатанная) с остатком либо канистры. */
const inStock = (product: OilPickerProduct) => Boolean(product.containerId && (product.remainingMl ?? 0) > 0) || (product.canisters ?? 0) > 0;

/**
 * Что лежит на складе по этому маслу — словами, чтобы менеджер не гадал.
 * Раньше одна подпись «Нет открытой бочки» стояла и на масле без тары, и на
 * масле с запечатанными бочками, а канистры не показывались вовсе.
 */
function StockTags({ product }: { product: OilPickerProduct }) {
  const drum = Boolean(product.containerId && (product.remainingMl ?? 0) > 0);
  const liters = ((product.remainingMl ?? 0) / 1000).toLocaleString("ru-KZ");
  const sealedRest = (product.sealedDrums ?? 0) - (product.containerStatus === "sealed" ? 1 : 0);
  const canisters = product.canisters ?? 0;
  if (!drum && canisters === 0) return <b className="oil-tag none">Нет на складе</b>;
  return <>
    {drum && (product.containerStatus === "sealed"
      ? <b className="oil-tag sealed">Запечатанная бочка {product.containerCode} · {liters} л{sealedRest > 0 ? ` · ещё ${sealedRest}` : ""}</b>
      : <b className="oil-tag stock">Открытая бочка {product.containerCode} · {liters} л{sealedRest > 0 ? ` · запечатанных: ${sealedRest}` : ""}</b>)}
    {canisters > 0 && <b className="oil-tag canister">Канистр: {canisters}</b>}
  </>;
}

type Step = "brand" | "oils";
const MATCHES_BRAND = "__matches";
const VISCOSITY_PREFIX = "__visc:";
/** Сколько масел показать сразу по поиску с первого шага — без выбора производителя. */
const DIRECT_HITS_LIMIT = 30;

/** «5w 30», «5W-30» и «5W30» — одна вязкость. */
export const normalizeViscosity = (value: string) => value.toUpperCase().replace(/\s+/g, "").replace(/^(\d{1,2})W(\d{1,2})$/, "$1W-$2");

/** Масло подходит под строку поиска: название, вязкость в любом написании или допуск. */
function matchesQuery(product: OilPickerProduct, query: string) {
  return !query
    || product.name.toUpperCase().includes(query)
    || product.viscosity.toUpperCase().includes(query)
    || normalizeViscosity(product.viscosity).includes(normalizeViscosity(query))
    || product.approvals.toUpperCase().includes(query);
}

type ChoiceIndex = Map<number, { comparison: OilComparison; order: number }>;
/** Порядок стойки: ближе к требованию — выше. Модалка его не пересчитывает. */
const byStandOrder = (index: ChoiceIndex) => (left: OilPickerProduct, right: OilPickerProduct) =>
  (index.get(left.id)?.order ?? Number.MAX_SAFE_INTEGER) - (index.get(right.id)?.order ?? Number.MAX_SAFE_INTEGER);

/** Порядок плиток вязкостей: по лету, потом по зиме; всё нечисловое — в конец. */
function viscosityOrder(value: string) {
  const match = value.match(/^(\d{1,2})W-(\d{1,2})$/);
  return match ? Number(match[2]) * 100 + Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Подпись под маслом — что совпало с требованием машины, и только. Раньше
 * здесь стояли оценки вроде «Ручной выбор · допуск не подтверждён» и «⚠ не
 * по требованию»: они читались как запрет, хотя масло выбирает сервис.
 * Сравнение ничего не выключает — любую карточку можно нажать.
 */
function MatchTag({ comparison, confirmed }: { comparison: OilComparison | undefined; confirmed: boolean }) {
  if (!comparison || comparison.label === "требование неизвестно") return confirmed ? <b className="oil-tag ok">✓ подтверждено каталогом</b> : null;
  return <b className={`oil-tag ${confirmed || isCloseMatch(comparison) ? "ok" : "manual"}`}>{confirmed ? "✓ " : ""}{comparison.label}</b>;
}

/**
 * Картотека выбора масла «производитель → его масла» — тот же паттерн, что
 * каталог машин: плитки брендов (United Oil, Kroon-Oil, Divinol, Euro Gulf…),
 * внутри — масла бренда с вязкостью, допусками, ценой и остатком бочки.
 * Весь каталог, без отсева: совпавшие с требованием стоят первыми и
 * подписаны, что совпало; остальные — ниже и выбираются так же.
 *
 * Рядом — выбор по вязкости (клиент просит 5W-40 вместо штатного 5W-30) и
 * поиск по всему каталогу сразу с первого шага: набрал «Emperol» — масло в
 * списке, без захода в производителя.
 */
type OilPickerModalProps = {
  open: boolean;
  onClose: () => void;
  onPick: (productId: number) => void;
  /** Весь каталог в порядке стойки (ближе к требованию — выше) и сравнение каждого масла. */
  choices: OilPickerChoice[];
  /** Масла, которые сверка каталога подтвердила по вязкости и допуску, — «✓» в подписи. */
  confirmedIds?: number[];
  /** Штатная вязкость по руководству — подсвечивается на плитке. */
  requiredViscosity?: string;
  /** Вязкости, предложенные советником по пробегу. */
  advisedViscosities?: string[];
  title: string;
  /**
   * Каталог пуст не потому, что масел нет, а потому что он не загрузился
   * (сбой или таймаут стойки). Модалка просит загрузить его заново вместо
   * «Ничего не найдено», и повтор запускается сам при открытии.
   */
  onReloadCatalog?: () => void;
};

export function OilPickerModal(props: OilPickerModalProps) {
  return props.open ? <OilPickerContent {...props} /> : null;
}

const EMPTY_IDS: number[] = [];
const EMPTY_VISCOSITIES: string[] = [];

function OilPickerContent({ open, onClose, onPick, choices, confirmedIds = EMPTY_IDS, requiredViscosity = "", advisedViscosities = EMPTY_VISCOSITIES, title, onReloadCatalog }: OilPickerModalProps) {
  const products = useMemo(() => choices.map((choice) => choice.product), [choices]);
  const catalogEmpty = products.length === 0;
  // Открыли модалку, а каталог пустой — сразу просим его заново, без кнопок.
  useEffect(() => {
    if (open && catalogEmpty) onReloadCatalog?.();
  }, [open, catalogEmpty, onReloadCatalog]);
  const [step, setStep] = useState<Step>("brand");
  const [brand, setBrand] = useState("");
  const [filter, setFilter] = useState("");
  const titleId = useId();
  const { dialogRef, searchRef } = useDialogA11y(open);
  /** Сравнение и место в общем порядке стойки — по id масла. */
  const byId: ChoiceIndex = useMemo(
    () => new Map(choices.map((choice, index) => [choice.product.id, { comparison: choice.comparison, order: index }])),
    [choices],
  );
  const comparisonOf = (id: number) => byId.get(id)?.comparison;
  const confirmedSet = useMemo(() => new Set(confirmedIds), [confirmedIds]);

  const matchesCount = useMemo(
    () => products.filter((product) => confirmedSet.has(product.id) || isCloseMatch(byId.get(product.id)?.comparison)).length,
    [products, byId, confirmedSet],
  );

  const brands = useMemo(() => {
    const groups = new Map<string, { brand: string; total: number; matches: number; stocked: number; first: number }>();
    for (const product of products) {
      const name = productBrand(product.name);
      const group = groups.get(name) ?? { brand: name, total: 0, matches: 0, stocked: 0, first: byId.get(product.id)?.order ?? Number.MAX_SAFE_INTEGER };
      group.total += 1;
      if (confirmedSet.has(product.id) || isCloseMatch(byId.get(product.id)?.comparison)) group.matches += 1;
      if (inStock(product)) group.stocked += 1;
      groups.set(name, group);
    }
    return [...groups.values()].sort((left, right) =>
      right.matches - left.matches || right.stocked - left.stocked || left.first - right.first || left.brand.localeCompare(right.brand, "ru"));
  }, [products, byId, confirmedSet]);

  const normalizedRequired = normalizeViscosity(requiredViscosity.split("/")[0] ?? "");
  const normalizedAdvised = advisedViscosities.map(normalizeViscosity);

  /** Плитки вязкостей: сколько масел, у скольких все допуски производителя и сколько на складе. */
  const viscosities = useMemo(() => {
    const groups = new Map<string, { viscosity: string; total: number; approved: number; stocked: number }>();
    for (const product of products) {
      const key = normalizeViscosity(product.viscosity);
      if (!key) continue;
      const group = groups.get(key) ?? { viscosity: key, total: 0, approved: 0, stocked: 0 };
      group.total += 1;
      if (approvalsCovered(byId.get(product.id)?.comparison)) group.approved += 1;
      if (inStock(product)) group.stocked += 1;
      groups.set(key, group);
    }
    return [...groups.values()].sort((left, right) => viscosityOrder(left.viscosity) - viscosityOrder(right.viscosity) || left.viscosity.localeCompare(right.viscosity));
  }, [products, byId]);

  const normalizedFilter = filter.trim().toUpperCase();
  const visibleBrands = useMemo(
    () => brands.filter((group) => !normalizedFilter || group.brand.toUpperCase().includes(normalizedFilter)),
    [brands, normalizedFilter],
  );
  const visibleViscosities = useMemo(
    () => viscosities.filter((group) => !normalizedFilter || group.viscosity.includes(normalizeViscosity(normalizedFilter))),
    [viscosities, normalizedFilter],
  );

  const pickedViscosity = brand.startsWith(VISCOSITY_PREFIX) ? brand.slice(VISCOSITY_PREFIX.length) : "";

  // Порядок масел — тот, что задала стойка: ближе к требованию выше, при
  // равенстве — что есть на складе. Модалка его не пересчитывает.
  const oils = useMemo(() => {
    const pool = brand === MATCHES_BRAND
      ? products.filter((product) => confirmedSet.has(product.id) || isCloseMatch(byId.get(product.id)?.comparison))
      : pickedViscosity
        ? products.filter((product) => normalizeViscosity(product.viscosity) === pickedViscosity)
        : products.filter((product) => productBrand(product.name) === brand);
    return pool.filter((product) => matchesQuery(product, normalizedFilter)).sort(byStandOrder(byId));
  }, [products, brand, pickedViscosity, byId, confirmedSet, normalizedFilter]);

  /** Поиск по всему каталогу прямо с первого шага — два символа и больше. */
  const directHits = useMemo(() => normalizedFilter.length < 2
    ? []
    : products.filter((product) => matchesQuery(product, normalizedFilter)).sort(byStandOrder(byId)).slice(0, DIRECT_HITS_LIMIT),
  [products, byId, normalizedFilter]);

  if (!open) return null;

  const brandTitle = brand === MATCHES_BRAND ? "Совпадают с требованием" : pickedViscosity ? `По вязкости · ${pickedViscosity}` : brand;
  const clearSearch = () => { setFilter(""); searchRef.current?.focus(); };
  const openGroup = (value: string) => { setBrand(value); clearSearch(); setStep("oils"); };
  const approvedInPicked = pickedViscosity ? oils.filter((product) => approvalsCovered(comparisonOf(product.id))).length : 0;
  const pick = (id: number) => { onPick(id); onClose(); };

  const oilButton = (product: OilPickerProduct, showFullName: boolean) => (
    <button type="button" key={product.id} className="oil-option" onClick={() => pick(product.id)}>
      <span className="oil-option-visc">{product.viscosity || "—"}</span>
      <span className="oil-option-copy">
        <strong>{showFullName ? product.name : productNameWithoutBrand(product.name, brand)}</strong>
        {product.approvals && <span title={product.approvals}>{product.approvals.length > 90 ? `${product.approvals.slice(0, 90)}…` : product.approvals}</span>}
        <small>
          <MatchTag comparison={comparisonOf(product.id)} confirmed={confirmedSet.has(product.id)} />
          <StockTags product={product} />
          {product.pricePerLiterTiyn > 0 && <b className="oil-tag price">{Math.round(product.pricePerLiterTiyn / 100).toLocaleString("ru-KZ")} ₸/л</b>}
        </small>
      </span>
      <ArrowRight size={17} className="picker-option-arrow" />
    </button>
  );

  return (
    <dialog ref={dialogRef} className="vehicle-picker-overlay" aria-labelledby={titleId} aria-modal="true"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="vehicle-picker oil-picker" onClick={(event) => event.stopPropagation()}>
        <header>
          {step === "oils"
            ? <button type="button" className="picker-nav" onClick={() => { clearSearch(); setStep("brand"); }} aria-label="Назад к производителям"><ArrowLeft size={18} /></button>
            : <span className="picker-title-icon"><Droplets size={23} /></span>}
          <div>
            <span className="eyebrow">{title} · каталог масел</span>
            <h3 id={titleId}>{step === "brand" ? "Любое масло: найдите по названию, производителю или вязкости" : brandTitle}</h3>
          </div>
          <button type="button" className="picker-nav" onClick={onClose} aria-label="Закрыть выбор масла" title="Закрыть · Esc"><X size={19} /></button>
        </header>

        <ol className="picker-steps" aria-label="Этапы выбора масла">
          <li className={step === "brand" ? "is-current" : "is-complete"} aria-current={step === "brand" ? "step" : undefined}><span>{step === "oils" ? <Check size={13} /> : 1}</span>Поиск, производитель или вязкость</li>
          <li className={step === "oils" ? "is-current" : ""} aria-current={step === "oils" ? "step" : undefined}><span>2</span>Масло</li>
        </ol>

        <div className="picker-search">
          <Search size={19} />
          <input
            ref={searchRef}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            // Never submit the manager form when Enter is pressed in the catalog.
            onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
            placeholder={step === "brand" ? "Название масла, производитель, вязкость (5W-40) или допуск…" : "Название, вязкость или допуск…"}
            aria-label={step === "brand" ? "Поиск масла по всему каталогу" : "Поиск масла по названию, вязкости или допуску"}
            autoComplete="off"
          />
          {filter && <button type="button" className="picker-clear" onClick={clearSearch} aria-label="Очистить поиск"><X size={17} /></button>}
        </div>

        <div className="picker-results-meta" role="status" aria-live="polite">
          <span>Найдено: <strong>{step === "brand" ? (directHits.length || visibleBrands.length + visibleViscosities.length) : oils.length}</strong></span>
          <span>{step === "brand"
            ? "Весь каталог — выбрать можно любое масло"
            : pickedViscosity
              ? (normalizedRequired ? `Производитель пишет ${normalizedRequired}${pickedViscosity !== normalizedRequired ? ` · все допуски у ${approvedInPicked}` : ""}` : "Остаток и цена — в каждой карточке")
              : "Остаток и цена — в каждой карточке"}</span>
        </div>

        <div className="picker-scroll">
          {step === "brand" && <>
            {directHits.length > 0 && <div className="picker-list" aria-label="Масла по запросу">{directHits.map((product) => oilButton(product, true))}</div>}

            {matchesCount > 0 && !directHits.length && <button type="button" className="oil-matches-shortcut" onClick={() => openGroup(MATCHES_BRAND)}>
              <CheckCircle2 size={20} /><span><strong>Совпадают с требованием</strong><small>{matchesCount} масел · все производители · это подсказка, не ограничение</small></span><ArrowRight size={17} />
            </button>}

            {visibleViscosities.length > 0 && <section className="oil-viscosity-block" aria-label="Выбор по вязкости">
              <div className="oil-viscosity-head"><SlidersHorizontal size={16} /><div><strong>По вязкости</strong><small>Клиент просит другую вязкость — выберите её{normalizedRequired ? ` (производитель пишет ${normalizedRequired})` : ""}</small></div></div>
              <div className="oil-viscosity-grid">
                {visibleViscosities.map((group) => {
                  const isRequired = group.viscosity === normalizedRequired;
                  const isAdvised = normalizedAdvised.includes(group.viscosity);
                  return (
                    <button type="button" key={group.viscosity} className={`oil-viscosity-tile${isRequired ? " is-required" : isAdvised ? " is-advised" : ""}`} onClick={() => openGroup(`${VISCOSITY_PREFIX}${group.viscosity}`)}>
                      <strong>{group.viscosity}</strong>
                      <small>{group.total} масел{group.approved ? ` · все допуски у ${group.approved}` : ""}{group.stocked ? ` · на складе: ${group.stocked}` : ""}</small>
                      {isRequired ? <em>по заводу</em> : isAdvised ? <em><Gauge size={11} /> по пробегу</em> : null}
                    </button>
                  );
                })}
              </div>
            </section>}

            <div className="picker-grid brands">
              {visibleBrands.map((group) => (
                <button type="button" key={group.brand} onClick={() => openGroup(group.brand)}>
                  <Droplets size={19} />
                  <span className="oil-brand-copy">
                    <strong>{group.brand}</strong>
                    <small>{group.total} масел{group.matches ? ` · совпадают: ${group.matches}` : ""}{group.stocked ? ` · на складе: ${group.stocked}` : ""}</small>
                  </span>
                  <ArrowRight size={15} className="picker-option-arrow" />
                </button>
              ))}
              {catalogEmpty && <div className="picker-empty"><Search size={28} /><strong>Каталог масел загружается…</strong><p>Список ещё не пришёл с сервера — обычно это пара секунд. Если не появился, нажмите кнопку.</p>{onReloadCatalog && <button type="button" className="ghost-button" onClick={onReloadCatalog}>Загрузить каталог заново</button>}</div>}
              {!catalogEmpty && !directHits.length && !visibleBrands.length && !visibleViscosities.length && <div className="picker-empty"><Search size={28} /><strong>Ничего не найдено</strong><p>Попробуйте другое название или вязкость, либо сбросьте поиск.</p><button type="button" className="ghost-button" onClick={clearSearch}>Показать всё</button></div>}
            </div>
          </>}

          {step === "oils" && <div className="picker-list">
            {oils.map((product) => oilButton(product, brand === MATCHES_BRAND || Boolean(pickedViscosity)))}
            {!oils.length && <div className="picker-empty"><Search size={28} /><strong>По запросу ничего не найдено</strong><p>Измените название, вязкость или вернитесь к производителям.</p><button type="button" className="ghost-button" onClick={clearSearch}>Очистить поиск</button></div>}
          </div>}
        </div>

        <footer className="picker-footer">
          <span className="picker-keyboard-hint"><kbd>Tab</kbd> переход · <kbd>Esc</kbd> закрыть</span>
          <button type="button" className="picker-secondary" onClick={onClose}>Отмена</button>
        </footer>
      </div>
    </dialog>
  );
}
