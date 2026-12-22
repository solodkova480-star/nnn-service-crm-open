export type FilterFitmentCacheIdentity = {
  identifier?: string;
  make?: string;
  model?: string;
  year?: string;
  trim?: string;
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  engineCodes?: string[];
  bodyCodes?: string[];
  fuelType?: "gasoline" | "diesel";
  modificationId?: string;
  modificationLabel?: string;
};

const normalize = (value: string | undefined) => (value ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "");

export function filterFitmentCacheKey(identity: FilterFitmentCacheIdentity) {
  const identifier = normalize(identity.identifier);
  if (!identifier && (!identity.make || !identity.model || !identity.year)) return null;
  return JSON.stringify([
    "v4", identifier, normalize(identity.make), normalize(identity.model), identity.year ?? "",
    normalize(identity.trim), String(Number(identity.engineDisplacementCc) || ""),
    String(Number(identity.enginePowerKw) || ""),
    [...new Set((identity.engineCodes ?? []).map(normalize).filter(Boolean))].sort(),
    [...new Set((identity.bodyCodes ?? []).map(normalize).filter(Boolean))].sort(),
    identity.fuelType ?? "",
    normalize(identity.modificationId), normalize(identity.modificationLabel),
  ]);
}
