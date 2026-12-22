"use client";

import { useRef, type KeyboardEvent } from "react";
import { nextRadioIndex } from "./intake-format";

export type SegmentedOption = { key: string; label: string; disabled?: boolean };

type SegmentedChoiceProps = {
  /** Подпись группы для диктора: «Оплата», «Откуда льём». */
  label: string;
  options: SegmentedOption[];
  value: string;
  onChange: (key: string) => void;
  /** dark — на тёмной полосе итога. */
  tone?: "light" | "dark";
  className?: string;
};

/**
 * Переключатель из 2–4 вариантов: бочка/канистра, способ оплаты. Настоящая
 * радио-группа: Tab попадает на выбранный вариант, стрелки переключают — как
 * у обычных radio, только крупно и одним тапом.
 */
export function SegmentedChoice({ label, options, value, onChange, tone = "light", className }: SegmentedChoiceProps) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = options.map((option, index) => ({ option, index })).filter((item) => !item.option.disabled);
  const checkedIndex = options.findIndex((option) => option.key === value && !option.disabled);
  const tabIndexOwner = checkedIndex >= 0 ? checkedIndex : enabled[0]?.index ?? -1;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const position = enabled.findIndex((item) => item.index === checkedIndex);
    const next = nextRadioIndex(position, event.key, enabled.length);
    if (next === null) return;
    event.preventDefault();
    const target = enabled[next];
    onChange(target.option.key);
    buttons.current[target.index]?.focus();
  }

  return (
    <div
      className={["ik-seg", tone === "dark" ? "is-dark" : "", className ?? ""].filter(Boolean).join(" ")}
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
    >
      {options.map((option, index) => (
        <button
          key={option.key}
          ref={(node) => { buttons.current[index] = node; }}
          type="button"
          role="radio"
          aria-checked={option.key === value}
          tabIndex={index === tabIndexOwner ? 0 : -1}
          disabled={option.disabled}
          onClick={() => onChange(option.key)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
