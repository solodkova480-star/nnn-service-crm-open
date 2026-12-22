import type { OilSpecification } from "@/lib/oil-provider-chain";

import { manufacturerMeetsFor } from "./oil-approvals.ts";

export type CatalogOilProduct = {
  id: number;
  name: string;
  viscosity: string;
  approvals: string;
  pricePerLiterTiyn: number;
  /** «Соответствует требованиям» по техлисту производителя — если не передано, берётся из справочника по имени. */
  meets?: string;
};

export type CatalogOilMatch = CatalogOilProduct & {
  component: string;
  variantCode?: string;
  confidence: "confirmed" | "viscosity_only";
  /**
   * Допуск официально не подтверждён, но производитель масла в техлисте
   * заявляет соответствие требованию машины. Уровень между «подходит по
   * допуску» и «только вязкость»: заливать можно осознанно, обещать — нельзя.
   */
  meetsRequirement?: boolean;
  reason: string;
};

/** Строка «соответствует требованиям» масла: своя или из справочника по имени. */
export function productMeets(product: Pick<CatalogOilProduct, "name" | "meets">): string {
  return product.meets ?? manufacturerMeetsFor(product.name);
}

const normalize = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
const apiGasolineRanks = ["SA", "SB", "SC", "SD", "SE", "SF", "SG", "SH", "SJ", "SL", "SM", "SN", "SP", "SQ"];
const apiDieselRanks = ["CA", "CB", "CC", "CD", "CE", "CF", "CF4", "CG4", "CH4", "CI4", "CJ4", "CK4", "FA4"];

/**
 * Каталоги пишут родственные допуски одной строкой через косую черту:
 * «VW 502.00/505.00», «MB 229.5/229.3/226.5», «ACEA C2/C3». При сравнении это
 * была одна строка целиком, поэтому требование «VW 502.00» с ней не сходилось,
 * и механик читал «допуск нужно подтвердить» на масле, у которого этот допуск
 * есть. Перечисление разворачивается: общее начало подставляется каждому коду,
 * исходная строка тоже остаётся.
 */
function expandSlashList(item: string): string[] {
  const match = item.match(/^(.*?[A-Za-z])\s+([A-Za-z0-9.\-]+(?:\s*\/\s*[A-Za-z0-9.\-]+)+)$/);
  if (!match) return [item];
  const codes = match[2]!.split("/").map((code) => code.trim()).filter(Boolean);
  return [item, ...codes.map((code) => `${match[1]} ${code}`)];
}

/**
 * Допуски, записанные «как на канистре»: «SN/CF», «SP/GF-6A», «A3/B4», «C3»,
 * «GF-5» — без слов API, ILSAC, ACEA. Так пишут накладные и так их заводит
 * приход; подбор же ищет «API SN» и «ILSAC GF-6A» и на голых классах молчал:
 * масло со всеми нужными допусками показывалось как «допуск не подтверждён».
 * Здесь каждому голому классу дописывается семейство; уже подписанные
 * («API SN», «ACEA C3») не трогаются. Порядок важен: ILSAC → ACEA → API, чтобы
 * «SP/GF-6A» стало «API SP; ILSAC GF-6A», а не «API SP/IL…».
 */
export function canonicalizeApprovals(text: string): string {
  const raw = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  return raw.split(/([·,;|])/).map((segment) => {
    if (/^[·,;|]$/.test(segment)) return segment;
    let part = segment.trim();
    if (!part) return segment;
    // ILSAC: GF-6A, GF6, GF 5 → ILSAC GF-6A
    part = part.replace(/(?<!ILSAC )(?<![A-Z0-9-])GF[-\s]?(\d)([AB]?)(?![A-Z0-9])/gi, (_, generation: string, suffix: string) => `ILSAC GF-${generation}${(suffix || "").toUpperCase()}`);
    // ACEA: A3/B4, A5/B5, C2, C3, C5, E6/E9 → ACEA …; «C30» у Porsche и «C913» у Ford не задеваются.
    part = part.replace(/(?<!ACEA )(?<![A-Z0-9.\-])(?<!\/)((?:A\d\/B\d)|(?:E\d(?:\/E\d)*)|(?:C\d(?:\/C\d)*))(?![0-9.A-Z])/g, "ACEA $1");
    // API: SN, SP, SL, SQ, CF, CF-4, CI-4, CK-4 и списки через косую «SN/CF», «SP PLUS» → API …
    part = part.replace(/(?<!API )(?<![A-Z0-9-])(?<!\/)((?:S[A-Q]|C[A-K](?:-\d)?)(?:\s*\/\s*(?:S[A-Q]|C[A-K](?:-\d)?))*)(\s*(?:PLUS|\+))?(?![A-Z0-9-])/g, (_, classes: string, plus: string | undefined) => `API ${classes.replace(/\s+/g, "")}${plus ? " PLUS" : ""}`);
    // Косая между разными семействами — это два допуска, а не список одного.
    part = part.replace(/(API [A-Z]{2}(?:-\d)?(?:\/[A-Z]{2}(?:-\d)?)*(?: PLUS)?)\s*\/\s*(?=ILSAC|ACEA)/g, "$1; ");
    return part;
  }).join("");
}

function offeredStandards(value: string) {
  // «MB 229.51 / ACEA C3» — косая с пробелами разделяет два разных допуска;
  // «VW 502.00/505.00» без пробелов — список кодов одного семейства.
  return canonicalizeApprovals(value).split(/[·,;|]+/).flatMap((item) => item.split(/\s+\/\s+/)).map((item) => item.trim()).filter(Boolean).flatMap(expandSlashList);
}

function normalizedStandard(value: string) {
  // Manufacturer wording differs between catalogues: "MB-Approval 229.5",
  // "MB-Freigabe 229.5" and "MB 229.5" are the same approval. Remove only
  // the label, then compare the complete code so 229.5 never equals 229.51.
  return normalize(value).replace(/(?:FREIGABE|APPROVAL|APPROVED)/g, "");
}

function apiClasses(value: string) {
  return [...canonicalizeApprovals(value).toUpperCase().matchAll(/API\s+([A-Z]{2}(?:-\d)?(?:\s*\/\s*[A-Z]{2}(?:-\d)?)*)/g)]
    .flatMap((match) => match[1].split("/").map((item) => normalize(item)));
}

function apiRank(serviceClass: string) {
  const gasoline = apiGasolineRanks.indexOf(serviceClass);
  if (gasoline >= 0) return { family: "gasoline", rank: gasoline } as const;
  const diesel = apiDieselRanks.indexOf(serviceClass);
  if (diesel >= 0) return { family: "diesel", rank: diesel } as const;
  return null;
}

function ilsacClasses(value: string) {
  return [...canonicalizeApprovals(value).toUpperCase().matchAll(/ILSAC\s+GF-(\d)([AB]?)/g)].map((match) => ({
    generation: Number(match[1]),
    suffix: match[2] || "A",
  }));
}

function ilsacRequirementSatisfied(required: string, offeredText: string) {
  if (!/^ILSAC\b/i.test(required.trim())) return false;
  const offered = ilsacClasses(offeredText);
  const requiredClass = ilsacClasses(required)[0];
  if (!requiredClass) return offered.length > 0;
  return offered.some((candidate) => {
    if (requiredClass.suffix === "B") return candidate.suffix === "B" && candidate.generation >= requiredClass.generation;
    // Narrow GF-xB grades are not backwards compatible with the normal A sequence.
    return candidate.suffix !== "B" && candidate.generation >= requiredClass.generation;
  });
}

function viscosityMatches(specification: OilSpecification, product: CatalogOilProduct) {
  const required = normalize(specification.viscosity);
  const offered = normalize(product.viscosity);
  if (!required || !offered) return false;
  const productIdentity = `${product.name} ${product.viscosity} ${product.approvals}`;
  if (specification.system === "engine" && !isPassengerEngineOilCandidate(product)) return false;
  if (specification.system === "transmission" && (/\bCVT\b/i.test(specification.component) || required.includes("CVT"))) {
    return /\bCVT(?:F)?\b/i.test(productIdentity);
  }
  if (specification.system === "transmission" && (/\bDCT\b/i.test(specification.component) || required.includes("DCT"))) {
    return /\bDCT\b|dual[ -]clutch/i.test(productIdentity);
  }
  if (specification.system === "transmission" && offered === "ATF") return required.includes("ATF") || required.includes("DEXRON");
  return required.includes(offered);
}

/**
 * Passenger-car engine selection must never quietly mix in motorcycle, marine
 * or fleet-only formulations merely because their SAE grade happens to match.
 * It is shared with the manager's manual selector so unsafe products are not
 * offered as an easy-to-click fallback either.
 */
export function isPassengerEngineOilCandidate(product: Pick<CatalogOilProduct, "name" | "viscosity" | "approvals">) {
  const identity = `${product.name} ${product.viscosity} ${product.approvals}`;
  return !(
    /\b(?:2T|4T|SNOW\s*PRO|OUTBOARD)\b|МОТОЦИКЛ|МОПЕД|СНЕГОХОД|ЗАБОРТН/i.test(identity)
    || /\b(?:CUMMINS|CATERPILLAR|MACK|DETROIT\s+DIESEL|GLOBAL\s+DHD)\b|ACEA\s*E\d/i.test(identity)
  );
}

function approvalFamily(value: string) {
  const normalized = value.toUpperCase().trim();
  if (/^API\b/.test(normalized)) return "API";
  if (/^ILSAC\b/.test(normalized)) return "ILSAC";
  if (/^ACEA\b/.test(normalized)) return "ACEA";
  const knownPrefix = normalized.match(/^(MB|BMW|VW|PORSCHE|FORD|GM|DEXOS|HONDA|TOYOTA|NISSAN|SUBARU|JASO|DEXRON|MERCON|ALLISON|ZF|MAN|VOLVO|RENAULT|PSA|FIAT|CHRYSLER)\b/)?.[1];
  return knownPrefix ?? normalizedStandard(value).slice(0, 12);
}

export function singleApprovalMatches(rawRequiredApproval: string, productApprovals: string) {
  // Требование тоже бывает голым («SN», «GF-5») — из справочников и заметок.
  const requiredApproval = canonicalizeApprovals(rawRequiredApproval);
  const offered = offeredStandards(productApprovals);
  if (offered.some((standard) => normalizedStandard(standard) === normalizedStandard(requiredApproval))) return true;

  const offeredApi = apiClasses(productApprovals).map(apiRank).filter((item): item is NonNullable<ReturnType<typeof apiRank>> => Boolean(item));
  const requiredApi = apiClasses(requiredApproval).map(apiRank).find(Boolean);
  if (requiredApi) {
    const needsFuelEconomyMark = /ENERGY\s*CONSERVING|RESOURCE\s*CONSERVING/i.test(requiredApproval);
    if (needsFuelEconomyMark && !/ILSAC|ENERGY\s*CONSERVING|RESOURCE\s*CONSERVING/i.test(productApprovals)) return false;
    return offeredApi.some((offered) => offered.family === requiredApi.family && offered.rank >= requiredApi.rank);
  }

  if (ilsacRequirementSatisfied(requiredApproval, productApprovals)) return true;
  return false;
}

/**
 * Совпадают ли допуски масла с требованием производителя — без учёта вязкости.
 * Нужно ручному подбору: клиент просит 5W-40 вместо штатного 5W-30, и механику
 * важно видеть, что допуски (API/ACEA/OEM) при этом сходятся.
 */
export function approvalMatches(requiredApprovals: string[], productApprovals: string) {
  const families = new Map<string, string[]>();
  for (const approval of requiredApprovals) {
    const family = approvalFamily(approval);
    families.set(family, [...(families.get(family) ?? []), approval]);
  }
  // Requirements from different standard families are cumulative (for example
  // API + ILSAC, or ACEA + BMW). Alternatives/synonyms inside one family remain
  // OR choices, such as Honda Z1 / Honda ATF-Z1.
  return [...families.values()].every((alternatives) => alternatives.some((approval) => singleApprovalMatches(approval, productApprovals)));
}

export function matchCatalogOils(specifications: OilSpecification[], products: CatalogOilProduct[]): CatalogOilMatch[] {
  const matches: CatalogOilMatch[] = [];
  for (const specification of specifications) {
    for (const product of products) {
      if (!viscosityMatches(specification, product)) continue;
      // A recommended brand product may carry many unrelated OEM approvals. It is
      // evidence for viscosity, not proof that every approval on its PDS is required
      // by this exact vehicle. Only explicit vehicle requirements can confirm a match.
      const confirmed = specification.approvals.length > 0 && approvalMatches(specification.approvals, product.approvals);
      const meets = !confirmed && specification.approvals.length > 0 && approvalMatches(specification.approvals, productMeets(product));
      matches.push({
        ...product,
        component: specification.component,
        variantCode: specification.variantCode,
        confidence: confirmed ? "confirmed" : "viscosity_only",
        ...(meets ? { meetsRequirement: true } : {}),
        reason: confirmed
          ? `Совпали вязкость и требование автомобиля: ${specification.viscosity}; ${specification.approvals.join(" / ")}`
          : meets
            ? `Совпала вязкость ${specification.viscosity}; производитель масла заявляет соответствие ${specification.approvals.join(" / ")} без официального одобрения — подтвердите выбор`
            : `Совпала только вязкость ${specification.viscosity}; допуск автомобиля нужно подтвердить`,
      });
    }
  }
  return matches.filter((match, index, all) => all.findIndex((item) => item.id === match.id && item.component === match.component && item.variantCode === match.variantCode) === index);
}
