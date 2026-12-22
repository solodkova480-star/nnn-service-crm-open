export function normalizeVehicleIdentifier(value: string) {
  // ISO VIN excludes I/O/Q, but regional frame/chassis numbers are not ISO VINs.
  // Keep every latin letter so JDM, Chinese and other market identifiers do not
  // collapse into the same database key merely because they contain I, O or Q.
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}
