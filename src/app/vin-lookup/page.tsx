"use client";

import { AlertTriangle, ArrowRight, CarFront, CheckCircle2, CircleGauge, Cylinder, Droplets, ExternalLink, Filter, Gauge, LoaderCircle, Search, ShieldCheck } from "lucide-react";
import { AspirationBadge, aspirationText, type Aspiration } from "@/components/aspiration-badge";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { SUPPORTED_BRANDS } from "@/lib/brand-registry";
import { parseDetailDisplacementCc, parseDetailFuel } from "@/lib/engine-detail-parse";
import { VehiclePickerModal, type VehiclePick } from "@/components/vehicle-picker-modal";
import { displayNote, displaySourceUrl, displaySpecification } from "@/lib/display-source";

type Part = { partNumber: string; url: string };
type ServicePart = Part & { source: string; confidence: "exact" | "catalog" };
type ServiceFilters = { oil: ServicePart[]; air: ServicePart[]; fuel: ServicePart[]; cabin: ServicePart[]; transmission: ServicePart[] };
type ServiceFilterNotes = Record<keyof ServiceFilters, string[]>;
type Application = {
  make: string;
  model: string;
  yearRange: string;
  engineVolumeCc: number | null;
  engineCode: string;
  bodyCode: string;
  filters: { oil: Part[]; air: Part[]; fuel: Part[]; cabin: Part[]; transmission: Part[] };
};
type HighMileageAdvice = {
  specificationIndex: number;
  component: string;
  advice: {
    level: "keep" | "consider" | "recommend";
    baseViscosity: string;
    suggestedViscosities: string[];
    approvedByManual: boolean;
    reason: string;
    warnings: string[];
  };
};
type CatalogMatch = { id: number; name: string; viscosity: string; approvals: string; pricePerLiterTiyn: number; component: string; variantCode?: string; confidence: "confirmed" | "viscosity_only"; reason: string };
type LookupResult = {
  query: string;
  applications: Application[];
  serviceFilters: ServiceFilters;
  serviceFilterNotes?: ServiceFilterNotes;
  engineAspiration?: Aspiration;
  highMileageAdvice?: HighMileageAdvice[];
  highMileageMatches?: CatalogMatch[];
  vehicle: null | { make: string; model: string; modelYear: string; engine: string; displacementLiters: string; fuelType: string; bodyClass: string; transmission: string; driveType: string; errorText: string };
  oilSpecifications: Array<{ component: string; viscosity: string; approvals: string[]; capacity: string; note: string; source: string; sourceUrl?: string }>;
  catalogMatches: CatalogMatch[];
  sources: {
    asakashi?: { ok: boolean; url: string; note: string; error: string | null };
    nhtsa?: { ok: boolean; url: string; note: string };
    oil: {
      ok: boolean;
      configured: boolean;
      provider: "local_oem" | "ravenol" | "olyslager" | "tecrmi" | null;
      providersUsed?: Array<"local_oem" | "ravenol" | "olyslager" | "tecrmi">;
      attempts: Array<{ provider: "local_oem" | "ravenol" | "olyslager" | "tecrmi"; label: string; status: string; durationMs: number }>;
      note: string;
    };
    filters?: Array<{ id: string; label: string; url: string; mode: string; ok: boolean; note: string }>;
  };
  error?: string;
};
type SearchResult = LookupResult & { resolvedBrand?: { make: string; region: string } | null; query: never };

const examples = ["NHW20-7837381", "WAUBH54B01N111000", "JTDBR32E520013371"];

// Топливный фильтр из карточек убран по решению сервиса: услуга не оказывается.
// Фильтр коробки возвращён: сервис меняет жидкость в автоматах и вариаторах, а
// там, где фильтр сменный, его меняют вместе с ней. Где он несъёмный или его
// нет по конструкции, карточка скажет об этом словами — см. заметки категории.
const filterLabels: Array<[keyof Application["filters"], string]> = [
  ["air", "Воздушный"],
  ["cabin", "Салонный"],
  ["transmission", "Фильтр коробки"],
];
const mergedFilterLabels: Array<[keyof ServiceFilters, string]> = [["oil", "Масляный"], ...filterLabels];

function HighMileagePanel({ advice, matches }: { advice?: HighMileageAdvice[]; matches?: CatalogMatch[] }) {
  const meaningful = (advice ?? []).filter((item) => item.advice.level !== "keep" || item.advice.warnings.length);
  if (!meaningful.length) return null;
  const confirmedMatches = (matches ?? []).filter((item) => item.confidence === "confirmed");
  return (
    <article className="panel oil-spec-panel">
      <div className="panel-heading"><div><span className="eyebrow">Большой пробег</span><h2>Корректировка вязкости</h2></div><Gauge /></div>
      {meaningful.map((item) => (
        <div className="oil-spec-row" key={`${item.specificationIndex}-${item.component}`}>
          <strong>{item.advice.level === "keep" ? item.advice.baseViscosity : `${item.advice.baseViscosity} → ${item.advice.suggestedViscosities.join(" / ")}`}</strong>
          <span>{item.component}</span>
          <small>
            {item.advice.reason}
            {item.advice.approvedByManual ? " · вязкость есть в списке допустимых у производителя" : ""}
            {item.advice.warnings.length ? ` · ${item.advice.warnings.join(" · ")}` : ""}
          </small>
        </div>
      ))}
      {confirmedMatches.length > 0 && <>
        <div className="panel-heading"><div><span className="eyebrow">Из вашего каталога</span><h2>Масла под большой пробег</h2></div><CheckCircle2 /></div>
        {confirmedMatches.map((item) => (
          <div className="catalog-match-row" key={`hm-${item.id}-${item.component}`}>
            <div><span className="soft-badge green">Подходит по допуску</span><strong>{item.name}</strong><small>{item.component}</small></div>
            <div><strong>{item.viscosity}</strong><span>{item.approvals}</span></div>
            <div><strong>{(item.pricePerLiterTiyn / 100).toLocaleString("ru-KZ")} ₸/л</strong><small>{item.reason}</small></div>
          </div>
        ))}
      </>}
      <p className="viscosity-only-note"><AlertTriangle size={15} /> Повышение вязкости — рекомендация для изношенных моторов с расходом масла. Перед заливкой сверить допуски руководства.</p>
    </article>
  );
}

type ModelOption = { id: number | string; label: string; base: string; bodyCodes: string[] };
type DetailOption = { id: number | string; name: string; engineCode: string; powerKw: number | null; powerPs: number | null; yearFrom: string; yearTo: string; label: string };

function VinLookupContent() {
  const searchParams = useSearchParams();
  const [mode, setMode] = useState<"vin" | "vehicle">("vin");
  const [vin, setVin] = useState("");
  const [mileage, setMileage] = useState("");
  const [make, setMake] = useState("");
  const [model, setModel] = useState("");
  const [year, setYear] = useState("");
  const [displacement, setDisplacement] = useState("");
  const [fuel, setFuel] = useState("");
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [selectedModelId, setSelectedModelId] = useState("");
  const [detailOptions, setDetailOptions] = useState<DetailOption[]>([]);
  const [selectedDetailId, setSelectedDetailId] = useState("");
  const [manualModel, setManualModel] = useState(false);
  const [makeCustom, setMakeCustom] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const applyCatalogPick = useCallback((pick: VehiclePick) => {
    setMakeCustom(false);
    setManualModel(!pick.model);
    setMake(pick.make);
    setModel(pick.model?.base ?? pick.manualModel ?? "");
    setModelOptions(pick.model ? [pick.model] : []);
    setSelectedModelId(pick.model ? String(pick.model.id) : "");
    setDetailOptions(pick.detail ? [pick.detail] : []);
    setSelectedDetailId(pick.detail ? String(pick.detail.id) : "");
    // Новая машина из каталога: год, объём и топливо переписываются из
    // модификации, а не остаются от предыдущего выбора.
    const detail = pick.detail;
    setDisplacement(detail ? parseDetailDisplacementCc(detail.name, detail.engineCode) : "");
    setFuel(detail ? (parseDetailFuel(detail.name, detail.engineCode) ?? "") : "");
    setYear(detail && /^\d{4}$/.test(detail.yearFrom ?? "") ? detail.yearFrom : "");
  }, []);
  const [optionsBusy, setOptionsBusy] = useState(false);
  const [result, setResult] = useState<LookupResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const loadModels = useCallback(async (makeValue: string) => {
    setModelOptions([]);
    setSelectedModelId("");
    setDetailOptions([]);
    setSelectedDetailId("");
    setManualModel(false);
    if (makeValue.trim().length < 2) return;
    setOptionsBusy(true);
    try {
      const response = await fetch(`/api/vehicles/options?make=${encodeURIComponent(makeValue.trim())}`);
      const payload = await response.json() as { models?: ModelOption[] };
      if (response.ok && payload.models?.length) setModelOptions(payload.models);
      else setManualModel(true);
    } catch {
      setManualModel(true);
    } finally {
      setOptionsBusy(false);
    }
  }, []);

  const loadDetails = useCallback(async (makeValue: string, modelIdValue: string, modelNameValue = "") => {
    setDetailOptions([]);
    setSelectedDetailId("");
    if (!modelIdValue) return;
    setOptionsBusy(true);
    try {
      const response = await fetch(`/api/vehicles/options?make=${encodeURIComponent(makeValue.trim())}&modelId=${encodeURIComponent(modelIdValue)}&model=${encodeURIComponent(modelNameValue)}`);
      const payload = await response.json() as { details?: DetailOption[] };
      if (response.ok && payload.details?.length) setDetailOptions(payload.details);
    } catch {
      // Каскад — удобство: при сбое каталога поиск продолжает работать по полям.
    } finally {
      setOptionsBusy(false);
    }
  }, []);

  const selectedModel = modelOptions.find((option) => String(option.id) === selectedModelId) ?? null;
  const selectedDetail = detailOptions.find((option) => String(option.id) === selectedDetailId) ?? null;

  const mileageValue = useCallback(() => {
    const parsed = Number(mileage.replace(/[^\d]/g, ""));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }, [mileage]);

  const lookup = useCallback(async (value: string) => {
    const normalized = value.trim().toUpperCase();
    if (normalized.length < 6) return;
    setVin(normalized);
    setBusy(true);
    setError("");
    setResult(null);
    const response = await fetch("/api/vehicles/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vin: normalized, mileageKm: mileageValue() }),
    });
    const payload = await response.json() as LookupResult;
    if (!response.ok) setError(displayNote(payload.error) || "Автомобиль не найден");
    else setResult(payload);
    setBusy(false);
  }, [mileageValue]);

  const searchVehicle = useCallback(async () => {
    const modelName = selectedModel ? selectedModel.base : model.trim();
    const effectiveYear = /^\d{4}$/.test(year.trim())
      ? year.trim()
      : selectedDetail?.yearFrom && /^\d{4}$/.test(selectedDetail.yearFrom) ? selectedDetail.yearFrom : "";
    if (make.trim().length < 2 || !modelName || !/^\d{4}$/.test(effectiveYear)) {
      setError("Выберите марку и модель, укажите год выпуска (4 цифры)");
      return;
    }
    setBusy(true);
    setError("");
    setResult(null);
    const displacementCc = Number(displacement.replace(/[^\d.,]/g, "").replace(",", "."));
    const response = await fetch("/api/vehicles/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        make: make.trim(),
        model: modelName,
        year: effectiveYear,
        engineDisplacementCc: displacementCc > 0 ? String(Math.round(displacementCc < 20 ? displacementCc * 1000 : displacementCc)) : undefined,
        engineCode: selectedDetail?.engineCode || undefined,
        bodyCode: selectedModel?.bodyCodes[0] || undefined,
        enginePowerKw: selectedDetail?.powerKw ?? undefined,
        trim: selectedDetail?.name || undefined,
        fuelType: fuel || undefined,
        mileageKm: mileageValue(),
      }),
    });
    const payload = await response.json() as SearchResult;
    if (!response.ok) setError(displayNote(payload.error) || "По марке и модели ничего не найдено");
    else setResult({ ...payload, applications: payload.applications ?? [], vehicle: payload.vehicle ?? null, query: "" } as LookupResult);
    setBusy(false);
  }, [make, model, year, displacement, fuel, mileageValue, selectedModel, selectedDetail]);

  const vinFromUrl = searchParams.get("vin")?.trim().toUpperCase() ?? "";
  useEffect(() => {
    if (vinFromUrl.length < 6) return;
    const timeout = window.setTimeout(() => void lookup(vinFromUrl), 0);
    return () => window.clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vinFromUrl]);

  return (
    <main className="app-shell lookup-theme">
      <section className="lookup-hero">
        <div>
          <span className="eyebrow">Открытые автомобильные каталоги</span>
          <h1>Подбор фильтров и масла</h1>
          <p>По VIN или по марке, модели и году — когда клиент пришёл без техпаспорта. Масляный фильтр показываем отдельно.</p>
        </div>
        <span className="lookup-hero-icon"><Filter size={42} /></span>
      </section>

      <section className="lookup-search panel">
        <div className="example-vins lookup-mode-toggle">
          <button className={mode === "vin" ? "active-mode" : ""} onClick={() => { setMode("vin"); setError(""); }}>По VIN / FRAME</button>
          <button className={mode === "vehicle" ? "active-mode" : ""} onClick={() => { setMode("vehicle"); setError(""); }}>Без VIN — марка и модель</button>
        </div>

        {mode === "vin" && <>
          <label htmlFor="vin"><Search size={18} /> VIN или FRAME</label>
          <div className="lookup-input-row">
            <input id="vin" value={vin} onChange={(event) => setVin(event.target.value.toUpperCase())} onKeyDown={(event) => { if (event.key === "Enter") void lookup(vin); }} placeholder="Например, NHW20-7837381" maxLength={20} autoComplete="off" />
            <input className="mileage-input" value={mileage} onChange={(event) => setMileage(event.target.value.replace(/[^\d]/g, ""))} placeholder="Пробег, км" maxLength={7} inputMode="numeric" title="Пробег для совета по вязкости (не обязательно)" />
            <button onClick={() => lookup(vin)} disabled={busy || vin.trim().length < 6}>
              {busy ? <><LoaderCircle className="spin" /> Ищем…</> : <>Найти <ArrowRight size={18} /></>}
            </button>
          </div>
          <div className="example-vins"><span>Проверить пример:</span>{examples.map((example) => <button key={example} onClick={() => lookup(example)}>{example}</button>)}</div>
        </>}

        {mode === "vehicle" && <>
          <VehiclePickerModal open={pickerOpen} onClose={() => setPickerOpen(false)} onPick={applyCatalogPick} />
          <label><Search size={18} /> Марка → модель → модификация</label>
          <button type="button" className="catalog-picker-button" onClick={() => setPickerOpen(true)}>
            <Filter size={16} /> Открыть каталог авто — выбрать марку, модель и двигатель в окне
          </button>
          <div className="lookup-input-row vehicle-search-grid">
            <select value={makeCustom ? "__other" : make} onChange={(event) => {
              const value = event.target.value;
              if (value === "__other") { setMakeCustom(true); setMake(""); setModel(""); setManualModel(true); setModelOptions([]); setSelectedModelId(""); setDetailOptions([]); setSelectedDetailId(""); return; }
              setMakeCustom(false);
              setMake(value);
              setModel("");
              void loadModels(value);
            }}>
              <option value="">Марка…</option>
              {SUPPORTED_BRANDS.map((brand) => <option key={brand} value={brand}>{brand}</option>)}
              <option value="__other">Другая марка…</option>
            </select>
            {(!makeCustom && modelOptions.length > 0 && !manualModel) ? (
              <select value={selectedModelId} onChange={(event) => {
                const value = event.target.value;
                if (value === "__manual") { setManualModel(true); setSelectedModelId(""); setDetailOptions([]); setSelectedDetailId(""); return; }
                setSelectedModelId(value);
                const option = modelOptions.find((item) => String(item.id) === value);
                setModel(option?.base ?? "");
                void loadDetails(make, value, option?.base || option?.label || "");
              }}>
                <option value="">{optionsBusy ? "Загружаем модели…" : "Модель…"}</option>
                {modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                <option value="__manual">Ввести модель вручную…</option>
              </select>
            ) : (
              <input value={model} onChange={(event) => setModel(event.target.value)} placeholder={optionsBusy ? "Загружаем модели…" : "Модель (X5, Camry…)"} maxLength={80} />
            )}
            <input value={year} onChange={(event) => setYear(event.target.value.replace(/[^\d]/g, ""))} placeholder="Год" maxLength={4} inputMode="numeric" title={selectedDetail ? `Выпуск модификации: ${selectedDetail.yearFrom || "…"}–${selectedDetail.yearTo || "н.в."}` : "Год выпуска машины"} />
          </div>
          {makeCustom && <div className="lookup-input-row single-column">
            <input value={make} onChange={(event) => { setMake(event.target.value); }} placeholder="Марка вручную (например, SsangYong)" maxLength={60} />
          </div>}
          {detailOptions.length > 0 && <div className="lookup-input-row single-column">
            <select value={selectedDetailId} onChange={(event) => {
              const value = event.target.value;
              setSelectedDetailId(value);
              const option = detailOptions.find((item) => String(item.id) === value);
              if (option) {
                const impliedFuel = /\b(?:TDI|CDI|CRDI|DCI|HDI|TDCI|D)\b|(?:^|\s)\d{1,3} ?d/i.test(option.name) || /^(?:B37|B47|B57|N47|N57|M57|OM)/.test(option.engineCode.replace(/\s+/g, ""))
                  ? "diesel"
                  : /\b(?:TSI|TFSI|GDI|FSI|MPI|I)\b|(?:^|\s)\d{1,3} ?i/i.test(option.name) || /^(?:N20|N55|B38|B48|B58|S55|S58)/.test(option.engineCode.replace(/\s+/g, "")) ? "gasoline" : "";
                if (impliedFuel) setFuel(impliedFuel);
                if (!year && /^\d{4}$/.test(option.yearFrom)) setYear(option.yearFrom);
              }
            }}>
              <option value="">{optionsBusy ? "Загружаем модификации…" : "Модификация (двигатель, мощность)…"}</option>
              {detailOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </div>}
          <div className="lookup-input-row vehicle-search-grid">
            <input value={displacement} onChange={(event) => setDisplacement(event.target.value)} placeholder="Объём: 2.0 или 1998 см³" maxLength={6} title="Не обязательно, но сильно уточняет модификацию" />
            <select value={fuel} onChange={(event) => setFuel(event.target.value)}>
              <option value="">Топливо: любое</option>
              <option value="gasoline">Бензин</option>
              <option value="diesel">Дизель</option>
            </select>
            <input className="mileage-input" value={mileage} onChange={(event) => setMileage(event.target.value.replace(/[^\d]/g, ""))} placeholder="Пробег, км" maxLength={7} inputMode="numeric" />
            <button onClick={() => searchVehicle()} disabled={busy}>
              {busy ? <><LoaderCircle className="spin" /> Ищем…</> : <>Найти <ArrowRight size={18} /></>}
            </button>
          </div>
        </>}

        {error && <div className="error-box"><AlertTriangle size={17} /> {error}</div>}
      </section>

      {result && <section className="lookup-results">
        <div className="source-strip">
          {result.sources.asakashi && <span className={result.sources.asakashi.ok ? "ok" : "warn"}><CheckCircle2 /> JS Asakashi</span>}
          {result.sources.nhtsa && <span className={result.sources.nhtsa.ok ? "ok" : "muted-source"}><ShieldCheck /> NHTSA VIN</span>}
          {result.sources.filters && result.sources.filters.filter((source) => source.mode === "automatic").map((source) => (
            <span key={source.id} className={source.ok ? "ok" : "muted-source"} title={source.note}><Filter /> {source.label}</span>
          ))}
          <span className={result.sources.oil.ok ? "ok" : "warn"}><Droplets /> Допуски масла: {result.sources.oil.ok ? ({ local_oem: "база OEM", ravenol: "каталог NNN Service", tecrmi: "TecRMI (резерв)", olyslager: "Olyslager" }[result.sources.oil.provider ?? "ravenol"]) : "для этой комплектации не найдены"}</span>
        </div>

        {result.vehicle && <article className="panel decoded-vehicle">
          <span className="vehicle-icon"><CarFront size={28} /></span>
          <div><span className="eyebrow">VIN расшифрован</span><h2>{result.vehicle.make} {result.vehicle.model}</h2><p>{[result.vehicle.modelYear, result.vehicle.bodyClass, result.vehicle.fuelType].filter(Boolean).join(" · ")}</p></div>
          <div className="decoded-stats">
            <span>Двигатель<strong>{result.vehicle.engine || "Не определён"}</strong></span>
            <span>Объём<strong>{result.vehicle.displacementLiters ? `${result.vehicle.displacementLiters} л` : "—"}</strong></span>
            <AspirationBadge aspiration={result.engineAspiration} />
          </div>
        </article>}

        {!result.vehicle && result.engineAspiration && result.engineAspiration.aspiration !== "unknown" && <article className="panel decoded-vehicle">
          <span className="vehicle-icon"><CarFront size={28} /></span>
          <div><span className="eyebrow">Тип двигателя</span><h2>{aspirationText[result.engineAspiration.aspiration]}</h2><p>{result.engineAspiration.reason}</p></div>
        </article>}

        {result.serviceFilters && (Object.values(result.serviceFilters).some((items) => items.length) || Object.values(result.serviceFilterNotes ?? {}).some((notes) => notes.length)) && <article className="panel oil-spec-panel">
          <div className="panel-heading"><div><span className="eyebrow">Объединённый подбор</span><h2>Фильтры из всех автоматических источников</h2></div><Filter /></div>
          <section className="other-filters">
            {mergedFilterLabels.map(([key, label]) => {
              const notes = result.serviceFilterNotes?.[key] ?? [];
              const lifeTime = notes.some((note) => /Life[ -]?Time/i.test(note));
              // Без артикула заметка — единственное, что вообще есть сказать по
              // этой категории: «фильтр несъёмный, промывается сетка», «нет по
              // конструкции», «сменный, но артикул не подобрался». Раньше всё
              // это превращалось в «нет подтверждённых данных», и экран
              // противоречил соседней панели, где тот же текст уже был виден.
              return <div className="filter-row" key={key}><span>{label}</span><div>{result.serviceFilters[key].length
                ? <>{result.serviceFilters[key].map((part) => <a href={part.url} target="_blank" rel="noreferrer" key={`${part.source}-${part.partNumber}`} title={part.source}>{part.partNumber}</a>)}{notes.length > 0 && <em title={notes.join(". ")}>конфликт источников — сверить</em>}</>
                : lifeTime ? <em title={notes.join(". ")}>несменный Life-Time, артикула нет</em>
                  : notes.length > 0 ? <em title={notes.join(". ")}>{notes.join(". ")}</em>
                    : <em>нет подтверждённых данных</em>}</div></div>;
            })}
          </section>
        </article>}

        {result.applications.map((application, index) => (
          <article className="application-result" key={`${application.engineCode}-${application.bodyCode}-${index}`}>
            <div className="application-title dark-card">
              <div><span className="eyebrow">Вариант применения {result.applications.length > 1 ? index + 1 : ""}</span><h2>{application.make} {application.model}</h2><p>{application.yearRange}</p></div>
              <div className="engine-badges"><span><CircleGauge /> {application.engineVolumeCc ? `${(application.engineVolumeCc / 1000).toLocaleString("ru-KZ")} л` : "—"}</span><span>ENG <strong>{application.engineCode || "—"}</strong></span><span>BODY <strong>{application.bodyCode || "—"}</strong></span></div>
            </div>

            <div className="fitment-grid">
              <section className="oil-filter-card panel">
                <span className="oil-filter-icon"><Cylinder size={36} /></span>
                <div><span className="eyebrow">Масляный фильтр</span><h3>{application.filters.oil.length ? application.filters.oil.map((part) => part.partNumber).join(" / ") : "Не найден"}</h3><p>Подбор JS Asakashi для этого двигателя и кузова.</p></div>
                <div className="part-links">{application.filters.oil.map((part) => <a href={part.url} target="_blank" rel="noreferrer" key={part.partNumber}>Карточка {part.partNumber} <ExternalLink size={14} /></a>)}</div>
              </section>

              <section className="panel other-filters">
                <span className="eyebrow">Остальные фильтры</span>
                {filterLabels.map(([key, label]) => <div className="filter-row" key={key}><span>{label}</span><div>{application.filters[key].length ? application.filters[key].map((part) => <a href={part.url} target="_blank" rel="noreferrer" key={part.partNumber}>{part.partNumber}</a>) : <em>нет данных</em>}</div></div>)}
              </section>
            </div>
          </article>
        ))}

        <article className="panel oil-spec-panel">
          <div className="panel-heading"><div><span className="eyebrow">Жидкость двигателя</span><h2>Масло и OEM-допуск</h2></div><Droplets /></div>
          {/* Подпись, пояснение и ссылка могут прийти из старого кэша подбора:
              имя чужого каталога и ссылку на его сайт на экран не выводим. */}
          {result.oilSpecifications.length ? result.oilSpecifications.map(displaySpecification).map((oil, index) => {
            const sourceUrl = displaySourceUrl(oil.sourceUrl);
            return <div className="oil-spec-row" key={`${oil.viscosity}-${index}`}><strong>{oil.viscosity || "Вязкость не указана"}</strong><span>{oil.capacity || "Объём не указан"}</span><small>{oil.approvals.length ? `Стандарты: ${oil.approvals.join(" · ")} · ` : ""}{oil.note}{oil.note ? " · " : ""}{sourceUrl ? <a href={sourceUrl} target="_blank" rel="noreferrer">{oil.source} <ExternalLink size={12} /></a> : oil.source}</small></div>;
          }) : <div className="oil-source-warning"><AlertTriangle /><div><strong>В локальной базе нет точного совпадения</strong><p>Система проверила официальные руководства, каталог NNN Service и подключаемые Olyslager и TecRMI. Масло нельзя назначать только по похожей модели — нужен точный кузов и двигатель.</p></div></div>}
        </article>

        <HighMileagePanel advice={result.highMileageAdvice} matches={result.highMileageMatches} />

        {result.oilSpecifications.length > 0 && <article className="panel oil-spec-panel catalog-match-panel">
          <div className="panel-heading"><div><span className="eyebrow">Сравнение с вашим складом</span><h2>Подходящие масла из каталога</h2></div><CheckCircle2 /></div>
          {result.catalogMatches?.filter((item) => item.confidence === "confirmed").length ? result.catalogMatches
            .filter((item) => item.confidence === "confirmed")
            .map((item) => <div className="catalog-match-row" key={`${item.id}-${item.component}-${item.variantCode ?? ""}`}>
              <div><span className="soft-badge green">Совпадение подтверждено</span><strong>{item.name}</strong><small>{item.component}{item.variantCode ? ` · ${item.variantCode}` : ""}</small></div>
              <div><strong>{item.viscosity}</strong><span>{item.approvals}</span></div>
              <div><strong>{(item.pricePerLiterTiyn / 100).toLocaleString("ru-KZ")} ₸/л</strong><small>{item.reason}</small></div>
            </div>) : <div className="oil-source-warning"><AlertTriangle /><div><strong>Точного совпадения в каталоге нет</strong><p>Одинаковой вязкости недостаточно: нужен совместимый API, ILSAC или OEM-допуск.</p></div></div>}
          {result.catalogMatches?.some((item) => item.confidence === "viscosity_only") && <p className="viscosity-only-note"><AlertTriangle size={15} /> Есть продукты той же вязкости, но CRM скрыла их из рекомендаций: допуск не подтверждён.</p>}
        </article>}

        {result.sources.asakashi && <div className="lookup-disclaimer"><ShieldCheck size={17} /><span><strong>Перепроверка обязательна.</strong> {result.sources.asakashi.note}</span><a href={result.sources.asakashi.url} target="_blank" rel="noreferrer">Открыть источник <ExternalLink size={14} /></a></div>}
      </section>}
    </main>
  );
}

export default function VinLookupPage() {
  return <Suspense fallback={<main className="app-shell lookup-theme"><section className="lookup-search panel">Загружаем VIN…</section></main>}><VinLookupContent /></Suspense>;
}
