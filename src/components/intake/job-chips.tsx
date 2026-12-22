"use client";

import { Check, Plus } from "lucide-react";

export type JobChipItem = {
  key: string;
  label: string;
  on: boolean;
  disabled?: boolean;
  /** Почему выключено или что входит в работу — во всплывашке и для экранного диктора. */
  hint?: string;
};

type JobChipsProps = {
  items: JobChipItem[];
  onToggle: (key: string) => void;
  /** Подпись группы для экранного диктора; видимый заголовок рисует секция. */
  label?: string;
};

/**
 * «Что делаем» — чипы-переключатели одним тапом вместо селекта «объём работ».
 * Каждый чип — настоящая кнопка с aria-pressed: включено видно и цветом, и
 * галочкой, и диктору.
 */
export function JobChips({ items, onToggle, label = "Что делаем" }: JobChipsProps) {
  return (
    <div className="ik-jobs" role="group" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          className="ik-job"
          aria-pressed={item.on}
          disabled={item.disabled}
          title={item.hint || undefined}
          onClick={() => onToggle(item.key)}
        >
          {item.on ? <Check size={16} strokeWidth={3} aria-hidden="true" /> : <Plus size={16} strokeWidth={2.5} aria-hidden="true" />}
          <span>{item.label}</span>
          {item.hint && <span className="ik-sr">. {item.hint}</span>}
        </button>
      ))}
    </div>
  );
}
