"use client";

import { Check, ExternalLink } from "lucide-react";
import { FilterPhoto } from "./filter-photo";
import { filterConfidenceText } from "./intake-format";

export type FilterAlternative = { partNumber: string; sourceLabel: string; url?: string };

type FilterPhotoCardProps = {
  /** «Масляный», «Воздушный», «Салонный», «Фильтр коробки». */
  categoryLabel: string;
  partNumber: string;
  /** Откуда артикул: «SCT», «MANN-FILTER», «Подтверждено NNN». */
  sourceLabel: string;
  confidence: "exact" | "catalog" | string;
  selected: boolean;
  onToggle: () => void;
  stockText?: string;
  priceText?: string;
  alternatives?: FilterAlternative[];
  /** Страница артикула в каталоге производителя. */
  url?: string;
  /** Бренд для поиска фото, если артикул неоднозначен между производителями. */
  photoBrand?: string;
};

/**
 * Карточка фильтра: фото сверху — чтобы механик и клиент сразу видели, что
 * это за деталь, — и один тап «меняем / не меняем» по всей карточке. Аналоги
 * и ссылка на каталог стоят вне кнопки: вложенные кнопки и ссылки внутри
 * кнопки браузер и диктор не понимают.
 */
export function FilterPhotoCard({
  categoryLabel, partNumber, sourceLabel, confidence, selected, onToggle,
  stockText, priceText, alternatives, url, photoBrand,
}: FilterPhotoCardProps) {
  const exact = confidence === "exact";
  const alts = (alternatives ?? []).filter((item) => item.partNumber && item.partNumber !== partNumber);

  return (
    <article className="ik-filter" data-selected={selected ? "true" : "false"}>
      <button type="button" className="ik-filter-toggle" aria-pressed={selected} onClick={onToggle}>
        <span className="ik-filter-photo">
          <FilterPhoto code={partNumber} brand={photoBrand} alt="" />
        </span>
        <span className="ik-filter-top">
          <span className="ik-eyebrow">{categoryLabel}</span>
          <span className="ik-filter-badge">
            {selected ? <><Check size={13} strokeWidth={3} aria-hidden="true" /> меняем</> : "не меняем"}
          </span>
        </span>
        <span className="ik-filter-code">{partNumber}</span>
        <span className="ik-filter-source" data-exact={exact ? "true" : "false"}>
          {[sourceLabel, filterConfidenceText(confidence)].filter(Boolean).join(" · ")}
        </span>
        {(stockText || priceText) && (
          <span className="ik-filter-meta">
            <span>{stockText}</span>
            <span className="ik-num">{priceText}</span>
          </span>
        )}
      </button>

      {(alts.length > 0 || url) && (
        <div className="ik-filter-extra">
          {alts.length > 0 && (
            <details className="ik-filter-alts">
              <summary>Аналоги ({alts.length})</summary>
              <ul>
                {alts.map((item) => (
                  <li key={`${item.sourceLabel}-${item.partNumber}`}>
                    {item.url
                      ? <a href={item.url} target="_blank" rel="noreferrer">{item.partNumber}</a>
                      : <strong>{item.partNumber}</strong>}
                    <span>{item.sourceLabel}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {url && (
            <a className="ik-filter-link" href={url} target="_blank" rel="noreferrer" aria-label={`Открыть ${partNumber} в каталоге (новая вкладка)`}>
              В каталоге <ExternalLink size={14} aria-hidden="true" />
            </a>
          )}
        </div>
      )}
    </article>
  );
}
