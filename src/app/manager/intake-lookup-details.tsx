import { AlertTriangle, ExternalLink, Gauge, Info, ListPlus, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { displayNote, displaySource, displaySourceUrl } from "@/lib/display-source";

/**
 * «Подробнее о подборе» на стойке приёмки: всё, что подбор знает сверх
 * главного, — источник требования к маслу, совет по большому пробегу, второе
 * мнение ИИ по китайской сборке и какие каталоги фильтров проверены.
 *
 * Раньше это стояло на главном пути приёмки, между клиентом и оплатой, и за
 * стойкой было непонятно, куда смотреть. Данные на месте, но свёрнуты: заказ
 * оформляется, не открывая их. Типы ответа подбора, которые нужны только
 * здесь и в разборе ответа, живут рядом с разметкой.
 */

/** Каталог фильтров, который подбор опросил: ответил, нет позиций или резерв. */
export type FilterSource = { id: string; label: string; url: string; mode: "automatic" | "manual" | "commercial"; ok: boolean; note: string };
export type HighMileageAdviceEntry = {
  specificationIndex: number;
  component: string;
  advice: { level: "keep" | "consider" | "recommend"; baseViscosity: string; suggestedViscosities: string[]; approvedByManual: boolean; reason: string; warnings: string[] };
};
export type AiOpinionFilter = { oem: string; note: string; sourceUrl: string; sourceHost: string; crosses: string[]; verified: boolean };
type AiOpinionRow = { key: "oil" | "air" | "cabin" | "transmission" | "engineOil"; label: string; verdict: "match" | "differs" | "ai_only" | "crm_only" | "none"; crm: string[]; ai: string[]; detail: string };
export type AiOpinion = {
  status: "ok" | "empty" | "unavailable"; provider: string;
  filters: Record<"oil" | "air" | "cabin" | "transmission", AiOpinionFilter[]>;
  engineOil: { viscosity: string; approvals: string[]; capacity: string; source: string; sourceUrl: string } | null;
  rows: AiOpinionRow[]; summary: { match: number; differs: number; aiOnly: number; crmOnly: number }; note: string;
};
type AiFilterCategory = "oil" | "air" | "cabin" | "transmission";

const VERDICT: Record<AiOpinionRow["verdict"], { label: string; cls: string }> = {
  match: { label: "✓ совпало", cls: "is-match" }, differs: { label: "⚠ расходится", cls: "is-differs" },
  ai_only: { label: "только ИИ", cls: "is-ai" }, crm_only: { label: "только CRM", cls: "is-crm" }, none: { label: "— нет данных", cls: "is-none" },
};

function filterSourceState(source: { ok: boolean; note: string }) {
  if (source.ok) return " · найдено";
  if (/недоступен|не ответил|ошибка|таймаут|превышено время/i.test(source.note)) return " · не ответил";
  if (/не публикует|нет в каталоге|не найден|недостаточно данных/i.test(source.note)) return " · нет позиций";
  return " · проверено";
}

type LookupDetailsProps = {
  oilSpecifications: Array<{ component: string; variantCode?: string; source?: string; sourceUrl?: string; note?: string }>;
  oilDisclaimer: string;
  highMileageAdvice: HighMileageAdviceEntry[];
  highMileageMatches: Array<{ id: number; name?: string }>;
  mileageKm: number;
  aspiration?: "turbocharged" | "naturally_aspirated" | "unknown";
  aiOpinion?: AiOpinion | null;
  /** «В подбор» у артикула ИИ: артикул уходит в карточки фильтров первым. */
  onAdoptAiFilter: (category: AiFilterCategory, item: AiOpinionFilter, partNumber: string) => void;
  filterSources?: FilterSource[];
  /** Выбранный мотор китайской сборки — когда выбирать его уже не нужно. */
  chinaEnginePick?: ReactNode;
};

export function LookupDetails({ oilSpecifications, oilDisclaimer, highMileageAdvice, highMileageMatches, mileageKm, aspiration, aiOpinion, onAdoptAiFilter, filterSources, chinaEnginePick }: LookupDetailsProps) {
  const mileageAdvice = highMileageAdvice.filter((item) => item.advice.level !== "keep" || item.advice.warnings.length);
  // Источник, ссылка и пояснения приходят с сервера (и из старого черновика):
  // имя внешнего каталога и ссылки на его сайты на экран не попадают.
  const oilSource = displaySource(oilSpecifications[0]?.source) || "Официальное руководство";
  const oilSourceUrl = displaySourceUrl(oilSpecifications[0]?.sourceUrl);
  const disclaimer = displayNote(oilDisclaimer);
  return <details className="ik-details">
    <summary>Подробнее о подборе — источники{mileageAdvice.length ? ", большой пробег" : ""}{aiOpinion ? ", ИИ против CRM" : ""}</summary>
    <div className="ik-details-body">
      {oilSpecifications.length > 0 && <div className="oil-evidence">
        <div className="oil-evidence-head"><div><span className="source-kicker">Источник требования к маслу</span><strong>{oilSource}</strong></div>{oilSourceUrl && <a href={oilSourceUrl} target="_blank" rel="noreferrer">Открыть источник ↗</a>}</div>
        {/* Индекс в ключе: у двух коробок бывает одинаковая пара «АКПП · АКПП» (карточка RAVENOL + справочник) — React ругался на дубль ключа. */}
        {oilSpecifications.filter((spec) => spec.note).map((spec, index) => <p key={`${index}-${spec.component}-${spec.variantCode ?? "engine"}`}><Info size={15} /> {spec.component}{spec.variantCode ? ` · ${spec.variantCode}` : ""}: {displayNote(spec.note)}</p>)}
        {disclaimer && <p><AlertTriangle size={15} /> {disclaimer}</p>}
      </div>}
      {mileageAdvice.length > 0 && <div className="high-mileage-card">
        <div className="manager-filters-title"><Gauge /><div><span className="source-kicker">Большой пробег · {mileageKm.toLocaleString("ru-KZ")} км</span><strong>Корректировка вязкости</strong></div></div>
        {mileageAdvice.map((item) => <article key={`${item.specificationIndex}-${item.component}`}>
          <strong>{item.advice.level === "keep"
            ? `Оставляем штатное: ${item.advice.baseViscosity}`
            : `По руководству подходит ${item.advice.baseViscosity} — из-за пробега заливать ${item.advice.suggestedViscosities.join(" / ")}`}</strong>
          <span>{item.advice.reason}{item.advice.approvedByManual ? " · вязкость из списка допустимых у производителя" : ""}</span>
          {aspiration === "turbocharged" && <small><AlertTriangle size={13} /> Турбомотор: строго в пределах допусков руководства — густое масло душит подачу к турбине</small>}
          {aspiration === "naturally_aspirated" && item.advice.level !== "keep" && <small>Атмосферный двигатель: повышение на одну ступень безопасно и снижает угар</small>}
          {item.advice.warnings.length > 0 && <small><AlertTriangle size={13} /> {item.advice.warnings.join(" · ")}</small>}
        </article>)}
        {highMileageMatches.length > 0 && <p className="high-mileage-stock">Под повышенную вязкость на складе: {[...new Map(highMileageMatches.map((item) => [item.id, item])).values()].slice(0, 4).map((item) => item.name).filter(Boolean).join(" · ")}. Подставить — кнопка «Вязкость по пробегу» у пробега.</p>}
      </div>}
      {chinaEnginePick}
      {aiOpinion && <div className="ai-opinion" role="region" aria-label="Второе мнение ИИ по китайской сборке">
        <div className="ai-opinion-head">
          <Sparkles size={17} />
          <div><strong>ИИ против CRM</strong><small>{aiOpinion.provider} · заводские номера сверены с SCT</small></div>
          <div className="ai-opinion-summary">
            <span className="is-match">✓ {aiOpinion.summary.match}</span>
            <span className="is-differs">⚠ {aiOpinion.summary.differs}</span>
            <span className="is-ai">ИИ {aiOpinion.summary.aiOnly}</span>
            <span className="is-crm">CRM {aiOpinion.summary.crmOnly}</span>
          </div>
        </div>
        {aiOpinion.status !== "ok" && <div className="fluid-caution"><AlertTriangle size={16} />{aiOpinion.status === "unavailable" ? (displayNote(aiOpinion.note) || "ИИ не ответил — попробуйте «Подобрать» ещё раз.") : "ИИ по этой машине заводских номеров не нашёл — остаётся подбор CRM."}</div>}
        <div className="table-wrap">
          <table className="ai-opinion-table">
            <thead><tr><th>Позиция</th><th>CRM</th><th>ИИ</th><th>Итог</th></tr></thead>
            <tbody>
              {aiOpinion.rows.map((row) => {
                const items = row.key === "engineOil" ? [] : aiOpinion.filters[row.key];
                return <tr key={row.key}>
                  <td><strong>{row.label}</strong></td>
                  <td>{row.crm.length ? row.crm.slice(0, 4).map((token) => <code key={token}>{token}</code>) : <small>—</small>}</td>
                  <td>
                    {row.key === "engineOil"
                      ? (aiOpinion.engineOil
                        ? <><code>{aiOpinion.engineOil.viscosity}</code>{aiOpinion.engineOil.approvals.slice(0, 3).map((approval) => <code key={approval}>{approval}</code>)}{displaySourceUrl(aiOpinion.engineOil.sourceUrl) && <a href={displaySourceUrl(aiOpinion.engineOil.sourceUrl) ?? undefined} target="_blank" rel="noreferrer"><ExternalLink size={12} /></a>}</>
                        : <small>—</small>)
                      : items.length
                        ? items.map((item) => <div className="ai-opinion-item" key={item.oem}>
                          <code>{item.oem}</code>
                          {item.crosses.map((cross) => <code key={cross} className="cross">{cross}</code>)}
                          {item.note && <small>{displayNote(item.note)}</small>}
                          {item.sourceHost && displaySourceUrl(item.sourceUrl) && <a href={item.sourceUrl} target="_blank" rel="noreferrer" title={item.sourceUrl}>{item.sourceHost} <ExternalLink size={11} /></a>}
                          {!item.verified && <small className="ai-unverified">SCT не знает</small>}
                          {row.verdict !== "match" && row.key !== "engineOil" && <button type="button" className="ai-adopt" onClick={() => onAdoptAiFilter(row.key as AiFilterCategory, item, item.crosses[0] ?? item.oem)}>
                            <ListPlus size={13} /> В подбор
                          </button>}
                        </div>)
                        : <small>—</small>}
                  </td>
                  <td><span className={`ai-verdict ${VERDICT[row.verdict].cls}`}>{VERDICT[row.verdict].label}</span><small>{row.detail}</small></td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </div>}
      {filterSources?.length ? <div className="filter-reserve-sources"><span>Проверены источники фильтров:</span>{filterSources.map((source) => <a href={source.url} target="_blank" rel="noreferrer" key={source.id} title={source.note} className={source.mode === "automatic" && source.ok ? "active" : source.mode === "commercial" ? "commercial" : ""}>{source.label}{source.mode === "automatic" ? filterSourceState(source) : source.mode === "commercial" ? " · API" : " · резерв"}<ExternalLink size={12} /></a>)}</div> : null}
    </div>
  </details>;
}
