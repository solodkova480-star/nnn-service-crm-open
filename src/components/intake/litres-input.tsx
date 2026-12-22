"use client";

import { useId } from "react";
import { addLitresText, cleanLitresTyping, formatLitresText, sameLitres } from "./intake-format";

export type LitresPreset = { label: string; litres: number };

type LitresInputProps = {
  value: string;
  onChange: (value: string) => void;
  /** «4,4 сервисная», «5,3 сухая» — из карточки RAVENOL или справочника. */
  presets: LitresPreset[];
  unit?: "л";
  /** Видимая подпись поля. */
  label?: string;
  /** Шаг кнопки «+». */
  step?: number;
  id?: string;
};

/**
 * Литраж — любой. Раньше поле было только для чтения до «карандаша», с
 * min=100 мл и required, а сервер резал всё выше 20 л. Теперь: большое поле,
 * запятая или точка, быстрые кнопки из подбора и «+0,5». Никаких min/max и
 * required: сколько лить, решает менеджер, свой диапазон проверит сервер.
 */
export function LitresInput({ value, onChange, presets, unit = "л", label = "Литраж — любой", step = 0.5, id }: LitresInputProps) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-litres`;
  const stepText = formatLitresText(step);

  return (
    <div className="ik-litres">
      <label className="ik-litres-field" htmlFor={inputId}>
        <span className="ik-eyebrow">{label}</span>
        <span className="ik-litres-box">
          <input
            id={inputId}
            className="ik-num"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            enterKeyHint="done"
            value={value}
            onChange={(event) => onChange(cleanLitresTyping(event.target.value))}
            onKeyDown={(event) => {
              // Enter в поле формы отправил бы заказ. Литраж набирают и жмут
              // Enter «чтобы применить» — создавать заказ на этом нельзя.
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
          />
          <span className="ik-litres-unit" aria-hidden="true">{unit}</span>
        </span>
      </label>
      <div className="ik-litres-presets" role="group" aria-label="Быстрый литраж">
        {presets.map((preset) => (
          <button
            key={`${preset.label}-${preset.litres}`}
            type="button"
            className="ik-preset"
            aria-pressed={sameLitres(value, preset.litres)}
            onClick={() => onChange(formatLitresText(preset.litres))}
          >
            {preset.label}
          </button>
        ))}
        <button type="button" className="ik-preset" aria-label={`Добавить ${stepText} ${unit}`} onClick={() => onChange(addLitresText(value, step))}>
          +{stepText}
        </button>
      </div>
    </div>
  );
}
