import type { AsakashiApplication } from "@/lib/asakashi-parser";

export type WmiIdentity = { makes: string[]; manufacturer: string };
export type ApplicationSelection = {
  applications: AsakashiApplication[];
  confidence: "exact" | "catalog" | "insufficient";
  reason: string;
  considered: number;
};

export type VehicleApplicationSignals = {
  identity?: WmiIdentity | null;
  make?: string;
  model?: string;
  trim?: string;
  year?: string;
  engineDisplacementCc?: string;
  engineCodes?: string[];
  bodyCodes?: string[];
  fuelType?: "gasoline" | "diesel";
};

const normalizedMake = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
const normalizedValue = (value: string | undefined) => (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export function filterApplicationsByWmi(applications: AsakashiApplication[], identity: WmiIdentity | null) {
  if (!identity?.makes.length) return applications;
  const allowed = identity.makes.map(normalizedMake);
  return applications.filter((application) => {
    const make = normalizedMake(application.make);
    if (!make) return false;
    return allowed.some((candidate) => make === candidate || make.includes(candidate) || candidate.includes(make));
  });
}

type YearEvidence = { score: number; matched: boolean; hardMismatch: boolean };

function compactYear(value: string) {
  const year = Number(value);
  return year >= 70 ? 1900 + year : 2000 + year;
}

function yearEvidence(value: string, requestedYear: number): YearEvidence {
  if (!requestedYear || !value) return { score: 0, matched: false, hardMismatch: false };
  const fullYears = [...value.matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((match) => Number(match[1]));
  if (fullYears.length) {
    const from = Math.min(...fullYears);
    const to = fullYears.length > 1 ? Math.max(...fullYears) : from;
    const matched = requestedYear >= from - 1 && requestedYear <= to + 1;
    return { score: matched ? 20 : -30, matched, hardMismatch: !matched };
  }

  // JS Asakashi writes production dates as MM.YY (for example
  // 01.02~06.08 = January 2002 through June 2008). The second component is
  // the year; interpreting the month as a year used to leak filters from a
  // different generation into the result.
  const compactDates = [...value.matchAll(/\b(\d{1,2})[./-](\d{2})\b/g)];
  if (compactDates.length) {
    const years = compactDates.map((match) => compactYear(match[2]));
    const from = Math.min(...years);
    const to = Math.max(...years);
    const matched = requestedYear >= from && requestedYear <= to;
    return { score: matched ? 20 : -30, matched, hardMismatch: !matched };
  }

  return { score: 0, matched: false, hardMismatch: false };
}

function applicationScore(application: AsakashiApplication, signals: VehicleApplicationSignals) {
  let score = 0;
  let exactIdentitySignal = false;
  let configurationEvidence = false;
  const expectedMake = normalizedValue(signals.make);
  const expectedModel = normalizedValue(signals.model);
  const expectedModelAndTrim = normalizedValue([signals.model, signals.trim].filter(Boolean).join(" "));
  const make = normalizedValue(application.make);
  const model = normalizedValue(application.model);
  if (expectedMake && (make === expectedMake || make.includes(expectedMake) || expectedMake.includes(make))) score += 15;
  if (expectedModelAndTrim && model === expectedModelAndTrim) { score += 90; configurationEvidence = true; }
  else if (expectedModel && model === expectedModel) { score += 55; configurationEvidence = true; }
  else if (expectedModel && (model.includes(expectedModel) || expectedModel.includes(model))) { score += 40; configurationEvidence = true; }

  const trimSuffix = normalizedValue(signals.trim).match(/\d{2,3}[A-Z]{1,3}$/)?.[0];
  if (trimSuffix && model.endsWith(trimSuffix)) { score += 45; configurationEvidence = true; }
  const requestedDrive = normalizedValue(signals.trim).match(/(?:XDRIVE|SDRIVE|4MATIC|QUATTRO|AWD|FWD|RWD)/)?.[0];
  const applicationDrive = model.match(/(?:XDRIVE|SDRIVE|4MATIC|QUATTRO|AWD|FWD|RWD)/)?.[0];
  if (requestedDrive && applicationDrive) score += requestedDrive === applicationDrive ? 20 : -10;

  const modelSuggestsDiesel = /(?:DIESEL|TDI|CDI|CRDI|\d{2,3}D)$/.test(model);
  const modelSuggestsGasoline = /(?:GASOLINE|PETROL|TSI|TFSI|GDI|MPI|\d{2,3}I)$/.test(model);
  const fuelMismatch = signals.fuelType === "diesel" ? modelSuggestsGasoline : signals.fuelType === "gasoline" ? modelSuggestsDiesel : false;
  if (signals.fuelType === "diesel" && modelSuggestsDiesel) score += 15;
  if (signals.fuelType === "gasoline" && modelSuggestsGasoline) score += 15;

  const engineCode = normalizedValue(application.engineCode);
  const bodyCode = normalizedValue(application.bodyCode);
  const engineCodes = (signals.engineCodes ?? []).map(normalizedValue).filter(Boolean);
  const bodyCodes = (signals.bodyCodes ?? []).map(normalizedValue).filter(Boolean);
  if (engineCode && engineCodes.includes(engineCode)) { score += 90; exactIdentitySignal = true; configurationEvidence = true; }
  if (bodyCode && bodyCodes.includes(bodyCode)) { score += 90; exactIdentitySignal = true; configurationEvidence = true; }

  const expectedCc = Number(signals.engineDisplacementCc);
  if (expectedCc > 0 && application.engineVolumeCc) {
    const delta = Math.abs(expectedCc - application.engineVolumeCc) / expectedCc;
    if (delta <= 0.03) { score += 35; configurationEvidence = true; }
    else if (delta <= 0.08) { score += 20; configurationEvidence = true; }
    else score -= 60;
  }
  const productionYear = yearEvidence(application.yearRange, Number(signals.year));
  score += productionYear.score;
  if (productionYear.matched) configurationEvidence = true;
  return { application, score, exactIdentitySignal, configurationEvidence, hardRejected: productionYear.hardMismatch || fuelMismatch };
}

/**
 * Select only a coherent application group. Returning no applications is safer
 * than combining filters from several engines or generations of the same model.
 */
export function selectVehicleApplications(applications: AsakashiApplication[], signals: VehicleApplicationSignals): ApplicationSelection {
  const byMake = filterApplicationsByWmi(applications, signals.identity ?? null).filter((application) => {
    if (!signals.make) return true;
    const expected = normalizedValue(signals.make);
    const actual = normalizedValue(application.make);
    return actual === expected || actual.includes(expected) || expected.includes(actual);
  });
  if (!byMake.length) return { applications: [], confidence: "insufficient", reason: "Каталог не вернул применимость для подтверждённой марки", considered: applications.length };
  const ranked = byMake
    .map((application) => applicationScore(application, signals))
    .filter((candidate) => !candidate.hardRejected)
    .sort((a, b) => b.score - a.score);
  if (!ranked.length) {
    return {
      applications: [],
      confidence: "insufficient",
      reason: "Год автомобиля не входит в диапазон применимости каталога",
      considered: byMake.length,
    };
  }
  const top = ranked[0];
  const runnerUp = ranked[1];
  // A single row returned for a make is not evidence by itself. At least one
  // vehicle-configuration field (model/year/displacement/engine/body) must
  // actually agree before the row can become even a catalogue recommendation.
  const hasStrongSignals = top.configurationEvidence
    && (top.exactIdentitySignal || top.score >= (ranked.length === 1 ? 70 : 85));
  const topEngine = normalizedValue(top.application.engineCode);
  const topSignature = [normalizedValue(top.application.model), topEngine, normalizedValue(top.application.bodyCode)].join("|");
  const runnerSignature = runnerUp
    ? [normalizedValue(runnerUp.application.model), normalizedValue(runnerUp.application.engineCode), normalizedValue(runnerUp.application.bodyCode)].join("|")
    : "";
  const sameApplication = Boolean(runnerUp && topSignature !== "||" && topSignature === runnerSignature);
  // Some catalogues split one engine/generation into regional body codes while
  // keeping the same service parts. Treat that as one powertrain group, but do
  // not upgrade it to an exact VIN/body match.
  const samePowertrain = Boolean(runnerUp && topEngine
    && normalizedValue(top.application.model) === normalizedValue(runnerUp.application.model)
    && topEngine === normalizedValue(runnerUp.application.engineCode));
  const separated = !runnerUp || top.score - runnerUp.score >= 15 || sameApplication || samePowertrain;
  if (!hasStrongSignals || !separated) {
    return {
      applications: [],
      confidence: "insufficient",
      reason: "Несколько двигателей или поколений совпали; нужен код двигателя/кузова",
      considered: byMake.length,
    };
  }

  const selected = ranked.filter((candidate) => top.score - candidate.score <= 5).map((candidate) => candidate.application);
  return {
    applications: selected,
    confidence: top.exactIdentitySignal ? "exact" : "catalog",
    reason: top.exactIdentitySignal ? "Совпали код двигателя или кузова" : "Совпали модель, год и объём двигателя",
    considered: byMake.length,
  };
}
