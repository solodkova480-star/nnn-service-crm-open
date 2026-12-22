export function parseFluidVolumeMl(capacity: string) {
  const normalized = capacity.replace(",", ".");
  const unitEnd = "(?=$|\\s|[),;:])";
  const milliliters = normalized.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:мл|ml|millilit(?:er|re)s?|миллилитр(?:а|ов)?)${unitEnd}`, "i"));
  if (milliliters) return Math.round(Number(milliliters[1]));
  const liters = normalized.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:л|l|ltr|lt|lit(?:er|re)s?|литр(?:а|ов)?)${unitEnd}`, "i"));
  return liters ? Math.round(Number(liters[1]) * 1000) : 0;
}
