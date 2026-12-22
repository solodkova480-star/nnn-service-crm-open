export function normalizePhone(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  if (digits.length === 10) return `+7${digits}`;
  if (digits.length === 11 && digits.startsWith("8")) return `+7${digits.slice(1)}`;
  return `+${digits}`;
}

export function phoneSearchSuffix(value: string): string | null {
  const normalized = normalizePhone(value);
  if (!normalized) return null;
  return normalized.replace(/\D/g, "").slice(-10);
}
