/**
 * Разрыв покрытия фильтра коробки: какие модели каталога SCT не имеют ни одной
 * записи в TRANSMISSION_FILTER_CATALOG. Запуск:
 *   node --experimental-strip-types scripts/transmission-filter-gaps.ts > gaps.json
 */
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const projectRoot = path.resolve(import.meta.dirname, "..");
const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.join(projectRoot, "src", target)).href;
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { SUPPORTED_BRANDS } = await import("../src/lib/brand-registry.ts");
const { sctBrands, sctModels, findSctBrand, parseSctModelName } = await import("../src/lib/sct-filter.server.ts");
const { TRANSMISSION_FILTER_CATALOG } = await import("../src/lib/transmission-filter-catalog.server.ts");
const { findVerifiedTransmissionFilters } = await import("../src/lib/transmission-filter-verified.server.ts");

const clean = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
const covered = new Map<string, Set<string>>();
for (const entry of TRANSMISSION_FILTER_CATALOG) {
  const set = covered.get(clean(entry.make)) ?? new Set<string>();
  set.add(clean(entry.model));
  covered.set(clean(entry.make), set);
}

const brands = await sctBrands();
const report: Array<{ make: string; total: number; coveredCount: number; missing: string[] }> = [];
for (const make of SUPPORTED_BRANDS) {
  const brand = findSctBrand(brands, make);
  if (!brand) { report.push({ make, total: 0, coveredCount: 0, missing: ["<нет в SCT>"] }); continue; }
  const models = await sctModels(brand.id).catch(() => []);
  const bases = [...new Set(models.map((model) => parseSctModelName(model.name || model.name_de || "").base).filter(Boolean))];
  const known = covered.get(clean(make)) ?? new Set<string>();
  const missing = bases.filter((base) => {
    const key = clean(base);
    if (!key) return false;
    for (const item of known) if (item === key || item.includes(key) || key.includes(item)) return false;
    // Проверенный справочник по семействам коробок закрывает модель, если
    // хоть одна его запись подходит по имени без учёта года и объёма.
    if (findVerifiedTransmissionFilters({ make, model: base }).length) return false;
    return true;
  });
  report.push({ make, total: bases.length, coveredCount: bases.length - missing.length, missing: missing.sort() });
  process.stderr.write(`${make}: ${bases.length - missing.length}/${bases.length}\n`);
}
process.stdout.write(JSON.stringify(report, null, 2));
