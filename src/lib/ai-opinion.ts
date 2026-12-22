/**
 * Второе мнение по китайской сборке: что нашёл ИИ с поиском и что дала CRM,
 * и где они совпали.
 *
 * Тимур: «давай китайские машины подбирать через ИИ, и чтобы был выбор —
 * информация от ИИ и от нашей CRM, что совпало, а что нет». Каталоги TecDoc
 * китайских внутрирыночных модификаций не знают, поэтому для VIN на «L» ИИ
 * спрашивается всегда, параллельно с каталогами, а его заводские номера
 * сверяются с SCT. Здесь — только сравнение: чистая функция, без сети.
 */

import type { AiOemCandidate } from "./ai-filters.server.ts";
import type { OilSpecification } from "./oil-provider-chain.ts";
import type { ServiceFilterRecommendations } from "./vehicle-lookup.ts";

export type AiOpinionCategory = "oil" | "air" | "cabin" | "transmission";
export type AiOpinionVerdict = "match" | "differs" | "ai_only" | "crm_only" | "none";

export type AiOpinionFilter = {
  oem: string;
  note: string;
  sourceUrl: string;
  sourceHost: string;
  /** Артикулы SCT, под которыми каталог знает этот OEM; пусто — SCT номер не подтвердил. */
  crosses: string[];
  verified: boolean;
};

export type AiOpinionRow = {
  key: AiOpinionCategory | "engineOil";
  label: string;
  verdict: AiOpinionVerdict;
  crm: string[];
  ai: string[];
  detail: string;
};

export type AiOpinion = {
  status: "ok" | "empty" | "unavailable";
  provider: string;
  filters: Record<AiOpinionCategory, AiOpinionFilter[]>;
  engineOil: { viscosity: string; approvals: string[]; capacity: string; source: string; sourceUrl: string } | null;
  rows: AiOpinionRow[];
  /** Совпало / расходится / только у одного — для шапки панели. */
  summary: { match: number; differs: number; aiOnly: number; crmOnly: number };
  note: string;
};

const CATEGORIES: AiOpinionCategory[] = ["oil", "air", "cabin", "transmission"];
const LABELS: Record<AiOpinionRow["key"], string> = {
  oil: "Масляный фильтр", air: "Воздушный фильтр", cabin: "Салонный фильтр", transmission: "Фильтр коробки", engineOil: "Моторное масло",
};

export const normalizePart = (value: string) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const normalizeViscosity = (value: string) => String(value ?? "").toUpperCase().replace(/\s+/g, "").replace(/W-?/, "W-");

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

/** Номера, которые CRM показывает механику: артикулы плюс OEM из подписей источников. */
function crmTokens(items: ServiceFilterRecommendations[AiOpinionCategory]): string[] {
  const tokens: string[] = [];
  for (const item of items) {
    tokens.push(item.partNumber);
    for (const match of String(item.source ?? "").matchAll(/OEM\s+([A-Z0-9][A-Z0-9\-\/. ]{3,24}?)(?=\s*(?:\(|·|$))/gi)) tokens.push(match[1].trim());
  }
  return [...new Set(tokens.filter(Boolean))];
}

function verdictFor(crm: string[], ai: string[]): AiOpinionVerdict {
  if (!crm.length && !ai.length) return "none";
  if (!crm.length) return "ai_only";
  if (!ai.length) return "crm_only";
  const crmSet = new Set(crm.map(normalizePart));
  return ai.some((token) => crmSet.has(normalizePart(token))) ? "match" : "differs";
}

export function buildAiOpinion(input: {
  status: AiOpinion["status"];
  provider?: string;
  candidates: AiOemCandidate[];
  /** Артикулы SCT по каждому OEM-номеру ИИ (после сверки). */
  crossesByOem: Record<string, string[]>;
  aiOil: OilSpecification[];
  crmFilters: ServiceFilterRecommendations;
  crmOil: OilSpecification[];
  note?: string;
}): AiOpinion {
  const filters: AiOpinion["filters"] = { oil: [], air: [], cabin: [], transmission: [] };
  for (const candidate of input.candidates) {
    const category = candidate.category as AiOpinionCategory;
    if (!CATEGORIES.includes(category)) continue;
    const crosses = input.crossesByOem[normalizePart(candidate.oem)] ?? [];
    filters[category].push({
      oem: candidate.oem, note: candidate.note, sourceUrl: candidate.sourceUrl, sourceHost: hostOf(candidate.sourceUrl),
      crosses, verified: crosses.length > 0,
    });
  }
  const aiEngineOil = input.aiOil.find((spec) => (spec.system ?? "engine") === "engine" && spec.viscosity) ?? null;
  const crmEngineOil = input.crmOil.find((spec) => (spec.system ?? "engine") === "engine" && spec.viscosity) ?? null;

  const rows: AiOpinionRow[] = CATEGORIES.map((category) => {
    const crm = crmTokens(input.crmFilters[category] ?? []);
    const ai = filters[category].flatMap((item) => [item.oem, ...item.crosses]);
    const verdict = verdictFor(crm, ai);
    const unverified = filters[category].filter((item) => !item.verified).length;
    const detail = verdict === "match"
      ? "Номер ИИ совпал с подбором CRM"
      : verdict === "differs"
        ? "Разные номера — сверьте по снятому фильтру, прежде чем заказывать"
        : verdict === "ai_only"
          ? `CRM по каталогам ничего не нашла; ИИ даёт номер${unverified ? ", SCT его не подтвердил" : ", SCT подтвердил"}`
          : verdict === "crm_only"
            ? "ИИ номера не нашёл — остаётся подбор CRM"
            : "Ни CRM, ни ИИ ничего не нашли";
    return { key: category, label: LABELS[category], verdict, crm, ai, detail };
  });

  const crmVisc = crmEngineOil ? [crmEngineOil.viscosity] : [];
  const aiVisc = aiEngineOil ? [aiEngineOil.viscosity] : [];
  let oilVerdict: AiOpinionVerdict = "none";
  if (crmVisc.length && aiVisc.length) oilVerdict = normalizeViscosity(crmVisc[0]) === normalizeViscosity(aiVisc[0]) ? "match" : "differs";
  else if (aiVisc.length) oilVerdict = "ai_only";
  else if (crmVisc.length) oilVerdict = "crm_only";
  const sharedApprovals = crmEngineOil && aiEngineOil
    ? crmEngineOil.approvals.filter((approval) => aiEngineOil.approvals.some((other) => normalizePart(other) === normalizePart(approval)))
    : [];
  rows.push({
    key: "engineOil", label: LABELS.engineOil, verdict: oilVerdict,
    crm: crmEngineOil ? [crmEngineOil.viscosity, ...crmEngineOil.approvals.slice(0, 3)] : [],
    ai: aiEngineOil ? [aiEngineOil.viscosity, ...aiEngineOil.approvals.slice(0, 3)] : [],
    detail: oilVerdict === "match"
      ? `Вязкость совпала${sharedApprovals.length ? `, общие допуски: ${sharedApprovals.join(", ")}` : ""}`
      : oilVerdict === "differs"
        ? `CRM: ${crmVisc[0]} (${crmEngineOil?.source ?? "справочник"}), ИИ: ${aiVisc[0]}${aiEngineOil?.sourceUrl ? ` (${hostOf(aiEngineOil.sourceUrl)})` : ""} — заливать по документу производителя, не по ИИ`
        : oilVerdict === "ai_only" ? "У CRM спецификации нет; ИИ нашёл — проверьте источник" : oilVerdict === "crm_only" ? "ИИ спецификацию не нашёл" : "Спецификации нет ни у кого",
  });

  const summary = rows.reduce((acc, row) => {
    if (row.verdict === "match") acc.match += 1;
    else if (row.verdict === "differs") acc.differs += 1;
    else if (row.verdict === "ai_only") acc.aiOnly += 1;
    else if (row.verdict === "crm_only") acc.crmOnly += 1;
    return acc;
  }, { match: 0, differs: 0, aiOnly: 0, crmOnly: 0 });

  return {
    status: input.status,
    provider: input.provider ?? "ИИ с веб-поиском (Perplexity Sonar через OpenRouter)",
    filters,
    engineOil: aiEngineOil ? { viscosity: aiEngineOil.viscosity, approvals: aiEngineOil.approvals, capacity: aiEngineOil.capacity, source: aiEngineOil.source, sourceUrl: aiEngineOil.sourceUrl ?? "" } : null,
    rows,
    summary,
    note: input.note ?? "",
  };
}
