"use client";

import { ArrowLeft, ArrowRight, CarFront, Check, LoaderCircle, Search, X } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";
import { SUPPORTED_BRANDS } from "@/lib/brand-registry";
import { useDialogA11y } from "./use-dialog-a11y";

export type PickerModelOption = { id: number | string; label: string; base: string; bodyCodes: string[] };
export type PickerDetailOption = {
  id: number | string;
  name: string;
  engineCode: string;
  powerKw: number | null;
  powerPs: number | null;
  yearFrom: string;
  yearTo: string;
  /** Точный объём, когда каталог его знает (справочник КНР): 1497, а не «1.5 → 1500». */
  engineVolumeCc?: number | null;
  label: string;
};

export type VehiclePick = {
  make: string;
  model: PickerModelOption | null;
  /** Свободный ввод модели, когда каталог марку не знает. */
  manualModel: string;
  detail: PickerDetailOption | null;
};

type Step = "make" | "model" | "detail";

/**
 * Модальный каталог «марка → модель → модификация» поверх страницы.
 * Данные — /api/vehicles/options (дерево SCT). Выбор модификации не
 * обязателен: кнопка «Только модель» отдаёт марку и модель без неё.
 */
type VehiclePickerModalProps = {
  open: boolean;
  onClose: () => void;
  onPick: (pick: VehiclePick) => void;
};

export function VehiclePickerModal(props: VehiclePickerModalProps) {
  return props.open ? <VehiclePickerContent {...props} /> : null;
}

function VehiclePickerContent({ open, onClose, onPick }: VehiclePickerModalProps) {
  const [step, setStep] = useState<Step>("make");
  const [filter, setFilter] = useState("");
  const [make, setMake] = useState("");
  const [models, setModels] = useState<PickerModelOption[]>([]);
  const [model, setModel] = useState<PickerModelOption | null>(null);
  const [details, setDetails] = useState<PickerDetailOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const titleId = useId();
  const { dialogRef, searchRef } = useDialogA11y(open);

  const chooseMake = useCallback(async (value: string) => {
    setMake(value);
    setFilter("");
    setModel(null);
    setDetails([]);
    setBusy(true);
    setNote("");
    try {
      const response = await fetch(`/api/vehicles/options?make=${encodeURIComponent(value)}`);
      const payload = await response.json() as { models?: PickerModelOption[]; note?: string };
      if (response.ok && payload.models?.length) {
        setModels(payload.models);
        setStep("model");
      } else {
        setModels([]);
        setNote(payload.note ?? "Каталог не знает эту марку: введите модель вручную в форме");
        setStep("model");
      }
    } catch {
      setModels([]);
      setNote("Каталог временно недоступен: введите модель вручную в форме");
      setStep("model");
    } finally {
      setBusy(false);
    }
  }, []);

  const chooseModel = useCallback(async (option: PickerModelOption) => {
    setModel(option);
    setFilter("");
    setBusy(true);
    setNote("");
    try {
      const response = await fetch(`/api/vehicles/options?make=${encodeURIComponent(make)}&modelId=${encodeURIComponent(option.id)}&model=${encodeURIComponent(option.base || option.label)}`);
      const payload = await response.json() as { details?: PickerDetailOption[] };
      setDetails(response.ok ? payload.details ?? [] : []);
      setStep("detail");
    } catch {
      setDetails([]);
      setStep("detail");
    } finally {
      setBusy(false);
    }
  }, [make]);

  const normalizedFilter = filter.trim().toUpperCase();
  const visibleBrands = useMemo(
    () => SUPPORTED_BRANDS.filter((brand) => !normalizedFilter || brand.toUpperCase().includes(normalizedFilter)),
    [normalizedFilter],
  );
  // Поиск модели терпим к паспортному написанию: «LS 460L», «LS460», «Camry 50»
  // находят «LS (F4)» / «CAMRY» — сравниваются сжатые до букв и цифр строки,
  // и запрос может быть длиннее имени модели (паспорт добавляет объём/исполнение).
  const compactText = (value: string) => value.toUpperCase().replace(/[^A-Z0-9А-Я]+/g, "");
  const compactFilter = compactText(normalizedFilter);
  const visibleModels = useMemo(
    () => models.filter((option) => {
      if (!normalizedFilter) return true;
      const label = option.label.toUpperCase();
      if (label.includes(normalizedFilter)) return true;
      const base = compactText(option.base || option.label.replace(/\([^)]*\)/g, ""));
      const full = compactText(option.label);
      return Boolean(compactFilter) && (full.includes(compactFilter) || (base.length >= 2 && compactFilter.startsWith(base)));
    }),
    [models, normalizedFilter, compactFilter],
  );
  const visibleDetails = useMemo(
    () => details.filter((option) => !normalizedFilter || option.label.toUpperCase().includes(normalizedFilter)),
    [details, normalizedFilter],
  );

  if (!open) return null;

  const stepIndex = ["make", "model", "detail"].indexOf(step);
  const resultCount = step === "make" ? visibleBrands.length : step === "model" ? visibleModels.length : visibleDetails.length;
  const clearSearch = () => { setFilter(""); searchRef.current?.focus(); };

  return (
    <dialog ref={dialogRef} className="vehicle-picker-overlay" aria-labelledby={titleId} aria-modal="true"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="vehicle-picker" onClick={(event) => event.stopPropagation()}>
        <header>
          {step !== "make"
            ? <button type="button" className="picker-nav" disabled={busy} onClick={() => { clearSearch(); setNote(""); setStep(step === "detail" ? "model" : "make"); }} aria-label={step === "detail" ? "Назад к моделям" : "Назад к маркам"}><ArrowLeft size={18} /></button>
            : <span className="picker-title-icon"><CarFront size={23} /></span>}
          <div>
            <span className="eyebrow">Каталог автомобилей</span>
            <h3 id={titleId}>{step === "make" ? "Выберите марку" : step === "model" ? `Модели ${make}` : `${make} ${model?.base ?? ""}`}</h3>
          </div>
          <button type="button" className="picker-nav" onClick={onClose} aria-label="Закрыть выбор автомобиля" title="Закрыть · Esc"><X size={19} /></button>
        </header>

        <ol className="picker-steps" aria-label="Этапы выбора автомобиля">
          {(["make", "model", "detail"] as const).map((value, index) => (
            <li key={value} className={index < stepIndex ? "is-complete" : step === value ? "is-current" : ""} aria-current={step === value ? "step" : undefined}>
              <span>{index < stepIndex ? <Check size={13} /> : index + 1}</span>{["Марка", "Модель", "Модификация"][index]}
            </li>
          ))}
        </ol>

        <div className="picker-search">
          <Search size={19} />
          <input
            ref={searchRef}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            // Never submit the manager form when Enter is pressed in the catalog.
            onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
            placeholder={step === "make" ? "Поиск марки…" : step === "model" ? "Поиск модели…" : "Двигатель, мощность…"}
            aria-label={step === "make" ? "Поиск марки автомобиля" : step === "model" ? "Поиск модели автомобиля" : "Поиск модификации по двигателю или мощности"}
            autoComplete="off"
          />
          {filter && <button type="button" className="picker-clear" onClick={clearSearch} aria-label="Очистить поиск"><X size={17} /></button>}
        </div>

        <div className="picker-results-meta" role="status" aria-live="polite">
          <span>{busy ? <><LoaderCircle size={15} className="spin" /> Загружаем каталог…</> : <>Найдено: <strong>{resultCount}</strong></>}</span>
          <span>{step === "detail" ? "Модификацию можно пропустить" : "Выберите вариант из списка"}</span>
        </div>
        {note && <p className="picker-note picker-notice">{note}</p>}

        <div className="picker-scroll" aria-busy={busy}>
          {step === "make" && <div className="picker-grid brands">
            {visibleBrands.map((brand) => (
              <button type="button" key={brand} disabled={busy} onClick={() => void chooseMake(brand)}>
                <CarFront size={18} /><span>{brand}</span><ArrowRight size={15} className="picker-option-arrow" />
              </button>
            ))}
            {!visibleBrands.length && <div className="picker-empty"><Search size={28} /><strong>Такой марки не найдено</strong><p>Попробуйте изменить название или очистить поиск.</p><button type="button" className="ghost-button" onClick={clearSearch}>Показать все марки</button></div>}
          </div>}

          {step === "model" && <div className="picker-grid models">
            {visibleModels.map((option) => (
              <button type="button" key={option.id} disabled={busy} onClick={() => void chooseModel(option)}><span>{option.label}</span><ArrowRight size={15} className="picker-option-arrow" /></button>
            ))}
            {!busy && models.length > 0 && !visibleModels.length && <div className="picker-empty"><Search size={28} /><strong>Модель не найдена</strong><p>Попробуйте более короткое название.</p><button type="button" className="ghost-button" onClick={clearSearch}>Показать все модели</button></div>}
            {!busy && !models.length && <button type="button" className="picker-secondary" onClick={() => { onPick({ make, model: null, manualModel: "", detail: null }); onClose(); }}>
              Взять марку «{make}» и ввести модель вручную
            </button>}
          </div>}

          {step === "detail" && <div className="picker-list">
            {visibleDetails.map((option) => (
              <button type="button" key={option.id} onClick={() => { onPick({ make, model, manualModel: "", detail: option }); onClose(); }}>
                <strong>{option.name || "Модификация"}</strong>
                <span>{[option.engineCode, option.powerKw ? `${option.powerKw} кВт (${option.powerPs} л.с.)` : "", option.yearFrom || option.yearTo ? `${option.yearFrom || "…"}–${option.yearTo || "н.в."}` : ""].filter(Boolean).join(" · ")}</span>
              </button>
            ))}
            {!busy && !details.length && <p className="picker-note">Модификации не найдены — можно продолжить без них.</p>}
            {!busy && details.length > 0 && !visibleDetails.length && <div className="picker-empty"><Search size={28} /><strong>Модификация не найдена</strong><p>Измените запрос или выберите только марку и модель.</p><button type="button" className="ghost-button" onClick={clearSearch}>Очистить поиск</button></div>}
          </div>}
        </div>

        <footer className="picker-footer">
          <span className="picker-keyboard-hint"><kbd>Tab</kbd> переход · <kbd>Esc</kbd> закрыть</span>
          {step === "detail"
            ? <button type="button" className="picker-secondary" onClick={() => { onPick({ make, model, manualModel: "", detail: null }); onClose(); }}>Только марка и модель</button>
            : <button type="button" className="picker-secondary" onClick={onClose}>Отмена</button>}
        </footer>
      </div>
    </dialog>
  );
}
