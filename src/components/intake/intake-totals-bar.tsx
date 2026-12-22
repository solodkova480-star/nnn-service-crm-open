"use client";

import { ChevronDown, LoaderCircle } from "lucide-react";
import { useId, useState } from "react";
import { missingText } from "./intake-format";
import { SegmentedChoice } from "./segmented-choice";

type IntakeTotalsBarProps = {
  /** Строки состава: «Масло United 0W-20 · 4,4 л × 6 500 ₸ + работа = …». */
  lines: string[];
  totalText: string;
  payments: Array<{ key: string; label: string }>;
  payment: string;
  onPayment: (key: string) => void;
  submitLabel: string;
  submitDisabled: boolean;
  /** Чего не хватает до заказа — показывается над кнопкой, а не прячется за серым цветом. */
  missing?: string[];
  /**
   * Отказ оформления или сбой подбора — над кнопкой: ошибка раньше
   * появлялась только в начале страницы, за краем экрана, и менеджер слышал
   * звук ошибки, но не видел ни её, ни поля причины.
   */
  error?: string;
  busy?: boolean;
};

/**
 * Тёмная полоса в конце формы: состав, способ оплаты, итог и «Создать заказ».
 * Не липкая: висящая внизу экрана, она закрывала масла и фильтры, пока
 * менеджер листал приёмку, — до неё долистывают, когда всё выбрано. Если
 * кнопка недоступна, над ней сказано почему — раньше была серая кнопка без
 * объяснений. На телефоне состав сворачивается в одну строку.
 *
 * Полоса — часть формы: кнопка type="submit", отправку ведёт форма стойки.
 */
export function IntakeTotalsBar({
  lines, totalText, payments, payment, onPayment, submitLabel, submitDisabled, missing, error, busy = false,
}: IntakeTotalsBarProps) {
  const [linesOpen, setLinesOpen] = useState(false);
  const baseId = useId();
  const linesId = `${baseId}-lines`;
  const missingId = `${baseId}-missing`;
  const errorId = `${baseId}-error`;
  const missingLine = missingText(missing);
  const errorLine = String(error ?? "").trim();
  const cleanLines = lines.filter((line) => line.trim());

  const describedBy = [errorLine ? errorId : "", missingLine ? missingId : ""].filter(Boolean).join(" ") || undefined;

  return (
    <div className="ik-totals" data-lines={linesOpen ? "open" : "closed"} role="region" aria-label="Итог заказа">
      {/* Обёртка нужна container-запросам: полоса раскладывается по своей
          ширине, а не по ширине окна — слева может стоять меню кабинета. */}
      <div className="ik-totals-inner">
        <div className="ik-totals-summary">
          {cleanLines.length > 0 && (
            <button type="button" className="ik-totals-toggle" aria-expanded={linesOpen} aria-controls={linesId} onClick={() => setLinesOpen((value) => !value)}>
              Состав заказа · {cleanLines.length}
              <ChevronDown size={16} aria-hidden="true" />
            </button>
          )}
          <ul id={linesId} className="ik-totals-lines">
            {cleanLines.length > 0
              ? cleanLines.map((line, index) => <li key={`${index}-${line}`} className="ik-num">{line}</li>)
              : <li>Ничего не выбрано — отметьте работы выше</li>}
          </ul>
        </div>

        {payments.length > 0 && (
          <SegmentedChoice className="ik-totals-pay" label="Оплата" tone="dark" options={payments} value={payment} onChange={onPayment} />
        )}

        <div className="ik-totals-sum">
          <span className="ik-eyebrow">Итого</span>
          <strong className="ik-num" aria-live="polite">{totalText}</strong>
        </div>

        <div className="ik-totals-submit">
          {/* Обе строки урезаны до двух строк текста (title — полный текст):
              высота полосы ограничена, а диктор читает абзац целиком. */}
          {errorLine && <p id={errorId} className="ik-totals-error" role="alert" title={errorLine}>{errorLine}</p>}
          {missingLine && <p id={missingId} className="ik-totals-missing" title={missingLine}>{missingLine}</p>}
          <button
            type="submit"
            className="ik-submit"
            disabled={submitDisabled || busy}
            aria-busy={busy}
            aria-describedby={describedBy}
          >
            {busy && <LoaderCircle size={18} className="ik-spin" aria-hidden="true" />}
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
