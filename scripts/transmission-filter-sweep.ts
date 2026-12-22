/**
 * Прогон фильтра коробки по всему каталогу машин — ярусами источников.
 *
 *   1. SCT — по каждой модификации напрямую (товары модификации);
 *   2. JS Asakashi — только там, где SCT про коробку молчит;
 *   3. остальной веер (LYNX, MANN, AZUMI, Sakura, JDA) — где молчат оба.
 *
 * Результат складывается в чекпоинт (JSON) и по команде `--emit` превращается в
 * src/lib/transmission-filter-catalog.server.ts. Прежние записи, которых новый
 * прогон не подтвердил (источник лежал), сохраняются — они были найдены честно.
 *
 * Запуск:
 *   node --experimental-strip-types scripts/transmission-filter-sweep.ts            # прогон с чекпоинтом
 *   node --experimental-strip-types scripts/transmission-filter-sweep.ts --emit     # собрать TS из чекпоинта
 *   переменные: SWEEP_MAKES=Toyota,Kia  SWEEP_STAGE=1|2|3  SWEEP_CHECKPOINT=путь
 */
import fs from "node:fs";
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
const sct = await import("../src/lib/sct-filter.server.ts");
const fallbacks = await import("../src/lib/filter-fallbacks.server.ts");
const { TRANSMISSION_FILTER_CATALOG } = await import("../src/lib/transmission-filter-catalog.server.ts");

type Part = { part: string; source: string; exact: boolean };
type Combo = {
  key: string; make: string; model: string; sctModel: string; modelId: number; brandId: number;
  cc: number | null; yearFrom: number; yearTo: number;
  /** Модификации для опроса SCT: по одной на код мотора, не больше четырёх. */
  detailIds: number[]; detailNames: string[]; engineCodes: string[]; fuel: "gasoline" | "diesel" | "";
};
type Result = { parts: Part[]; tier: 0 | 1 | 2 | 3; note?: string };
type Checkpoint = { builtAt: string; combos: Combo[]; results: Record<string, Result> };

const args = new Set(process.argv.slice(2));
const checkpointPath = process.env.SWEEP_CHECKPOINT || path.join(projectRoot, "data", "transmission-filter-sweep.json");
const onlyMakes = (process.env.SWEEP_MAKES || "").split(",").map((item) => item.trim()).filter(Boolean);
const stageLimit = Number(process.env.SWEEP_STAGE || 3);
const CURRENT_YEAR = 2026;
const MIN_YEAR = 1998;

const log = (message: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
const yearOf = (value: string | undefined) => Number(String(value ?? "").slice(0, 4)) || 0;
const uniqueParts = (parts: Part[]) => [...new Map(parts.map((part) => [part.part.toUpperCase().replace(/\s+/g, ""), part])).values()];

async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await worker(items[index], index);
    }
  }));
  return out;
}

function loadCheckpoint(): Checkpoint | null {
  if (!fs.existsSync(checkpointPath)) return null;
  return JSON.parse(fs.readFileSync(checkpointPath, "utf8")) as Checkpoint;
}
function saveCheckpoint(checkpoint: Checkpoint) {
  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint));
}

/** Каскад SCT: марки → модели → модификации, свёрнутые в сочетания «модель × объём». */
async function enumerate(): Promise<Combo[]> {
  const brands = await sct.sctBrands();
  const combos = new Map<string, Combo>();
  for (const make of SUPPORTED_BRANDS) {
    if (onlyMakes.length && !onlyMakes.includes(make)) continue;
    const catalogBrands = sct.findSctBrands(brands, make);
    for (const brand of catalogBrands) {
      const models = await sct.sctModels(brand.id).catch(() => []);
      const details = await mapLimit(models, 6, async (model) => ({ model, details: await sct.sctVehicleDetails(brand.id, model.id).catch(() => []) }));
      for (const { model, details: list } of details) {
        const name = model.name || model.name_de || "";
        const base = sct.parseSctModelName(name).base || name;
        for (const detail of list) {
          const start = yearOf(detail.date_start);
          const end = yearOf(detail.date_end) || CURRENT_YEAR;
          if (end < MIN_YEAR) continue;
          const cc = sct.detailDisplacementCc(detail);
          const key = `${make}|${model.id}|${cc ?? ""}`;
          const engine = String(detail.code_engine ?? "").trim().toUpperCase();
          const fuel: Combo["fuel"] = /D-4D|TDI|CRDI|CDTI|HDI|DCI|TDCI|\bD\b|DIESEL/i.test(String(detail.name ?? "")) ? "diesel" : "";
          const combo = combos.get(key) ?? {
            key, make, model: base.toUpperCase(), sctModel: name, modelId: model.id, brandId: brand.id, cc,
            yearFrom: start || end, yearTo: end, detailIds: [], detailNames: [], engineCodes: [], fuel,
          };
          combo.yearFrom = Math.min(combo.yearFrom, start || end);
          combo.yearTo = Math.max(combo.yearTo, end);
          if (engine && !combo.engineCodes.includes(engine)) combo.engineCodes.push(engine);
          // Одна модификация на код мотора — фильтр коробки от мощности не зависит.
          const seenEngine = combo.detailNames.some((known) => engine && known.endsWith(`#${engine}`));
          if (combo.detailIds.length < 4 && !(engine && seenEngine)) {
            combo.detailIds.push(Number(detail.id));
            combo.detailNames.push(`${String(detail.name ?? "").trim()}#${engine}`);
          }
          combos.set(key, combo);
        }
      }
    }
    log(`${make}: сочетаний накоплено ${combos.size}`);
  }
  return [...combos.values()];
}

/** Ярус 1: товары модификаций SCT — только категория коробки. */
async function stageSct(combo: Combo): Promise<Part[]> {
  const groups = await Promise.allSettled(combo.detailIds.map((id) => sct.sctProducts(id)));
  const parts: Part[] = [];
  for (const group of groups) {
    if (group.status !== "fulfilled") continue;
    for (const link of group.value) {
      if (sct.productCategory(link) !== "transmission") continue;
      const part = String(link.product?.code_name ?? "").trim();
      if (part) parts.push({ part, source: "SCT Germany Catalogue", exact: true });
    }
  }
  return uniqueParts(parts);
}

function queryOf(combo: Combo) {
  const year = String(Math.min(combo.yearTo, Math.max(combo.yearFrom, Math.round((combo.yearFrom + combo.yearTo) / 2))));
  return {
    make: combo.make, model: combo.model, year,
    engineDisplacementCc: combo.cc ? String(combo.cc) : undefined,
    engineCodes: combo.engineCodes.length ? combo.engineCodes : undefined,
    fuelType: combo.fuel || undefined,
  };
}

/** Ярус 2: JS Asakashi по марке, модели, году и объёму. */
async function stageAsakashi(combo: Combo): Promise<Part[]> {
  const filters = await fallbacks.lookupAsakashiByVehicle(queryOf(combo));
  return uniqueParts(filters.transmission.map((item) => ({ part: item.partNumber, source: "JS Asakashi", exact: item.confidence === "exact" })));
}

/** Ярус 3: остальной веер без SCT, Asakashi и американских каталогов. */
const emptyFilters = () => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });
async function stageOthers(combo: Combo): Promise<Part[]> {
  const result = await fallbacks.lookupFilterFallbacks(queryOf(combo), {
    sct: async () => ({ filters: emptyFilters(), source: { id: "sct" as const, label: "SCT Germany Catalogue" as const, url: "", ok: true, note: "" }, identity: null }),
    asakashi: async () => emptyFilters(),
    rockauto: async () => ({ filters: emptyFilters(), source: { id: "rockauto" as const, label: "RockAuto", url: "", ok: true, note: "" } }) as never,
    wix: async () => ({ filters: emptyFilters(), source: { id: "wix" as const, label: "WIX", url: "", ok: true, note: "" } }) as never,
    wixUsa: async () => ({ filters: emptyFilters(), source: { id: "wix-usa" as const, label: "WIX USA Catalogue", url: "", ok: true, note: "" } }) as never,
  });
  return uniqueParts(result.filters.transmission
    // Наши же справочники в прогон не попадают — их источник и так известен.
    .filter((item) => !/таблица CRM|справочник CRM|Ручная база/i.test(item.source))
    .map((item) => ({ part: item.partNumber, source: item.source.split(" · ")[0], exact: item.confidence === "exact" })));
}

async function run() {
  let checkpoint = loadCheckpoint();
  if (!checkpoint || (onlyMakes.length && !checkpoint.combos.some((combo) => onlyMakes.includes(combo.make)))) {
    log("перечисляю каталог SCT…");
    const combos = await enumerate();
    checkpoint = { builtAt: new Date().toISOString(), combos: [...(checkpoint?.combos.filter((combo) => !combos.some((fresh) => fresh.key === combo.key)) ?? []), ...combos], results: checkpoint?.results ?? {} };
    saveCheckpoint(checkpoint);
    log(`сочетаний: ${checkpoint.combos.length}`);
  }
  const combos = checkpoint.combos.filter((combo) => !onlyMakes.length || onlyMakes.includes(combo.make));
  const results = checkpoint.results;
  let done = 0;
  const flush = () => saveCheckpoint(checkpoint!);

  // Ярус 1 — SCT по всем.
  const pending1 = combos.filter((combo) => !results[combo.key]);
  log(`ярус 1 (SCT): ${pending1.length} сочетаний`);
  await mapLimit(pending1, 6, async (combo) => {
    const parts = await stageSct(combo).catch(() => [] as Part[]);
    results[combo.key] = parts.length ? { parts, tier: 1 } : { parts: [], tier: 0, note: "sct:none" };
    if (++done % 200 === 0) { flush(); log(`  SCT ${done}/${pending1.length}`); }
  });
  flush();
  if (stageLimit < 2) return;

  // Ярус 2 — Asakashi там, где SCT молчит.
  const pending2 = combos.filter((combo) => results[combo.key]?.tier === 0 && results[combo.key].note === "sct:none");
  log(`ярус 2 (JS Asakashi): ${pending2.length} сочетаний`);
  done = 0;
  await mapLimit(pending2, 3, async (combo) => {
    const parts = await stageAsakashi(combo).catch(() => [] as Part[]);
    results[combo.key] = parts.length ? { parts, tier: 2 } : { parts: [], tier: 0, note: "sct:none;asakashi:none" };
    if (++done % 100 === 0) { flush(); log(`  Asakashi ${done}/${pending2.length}`); }
  });
  flush();
  if (stageLimit < 3) return;

  // Ярус 3 — остальные, где молчат оба.
  const pending3 = combos.filter((combo) => results[combo.key]?.tier === 0 && results[combo.key].note === "sct:none;asakashi:none");
  log(`ярус 3 (остальной веер): ${pending3.length} сочетаний`);
  done = 0;
  await mapLimit(pending3, 4, async (combo) => {
    const parts = await stageOthers(combo).catch(() => [] as Part[]);
    results[combo.key] = parts.length ? { parts, tier: 3 } : { parts: [], tier: 0, note: "none" };
    if (++done % 50 === 0) { flush(); log(`  остальные ${done}/${pending3.length}`); }
  });
  flush();
  const found = Object.values(results).filter((result) => result.parts.length).length;
  log(`готово: артикул найден у ${found} из ${Object.keys(results).length} сочетаний`);
}

/** Собрать TS-таблицу из чекпоинта, сохранив прежние записи, которых прогон не подтвердил. */
function emit() {
  const checkpoint = loadCheckpoint();
  if (!checkpoint) throw new Error("чекпоинта нет — сначала прогон");
  type Entry = { make: string; model: string; yearFrom: number; yearTo: number; ccFrom: number | null; ccTo: number | null; parts: Part[]; sctModel?: string };
  const entries: Entry[] = [];
  const stats = { combos: checkpoint.combos.length, sct: 0, asakashi: 0, others: 0, kept: 0 };
  for (const combo of checkpoint.combos) {
    const result = checkpoint.results[combo.key];
    if (!result?.parts.length) continue;
    if (result.tier === 1) stats.sct += 1; else if (result.tier === 2) stats.asakashi += 1; else stats.others += 1;
    entries.push({ make: combo.make, model: combo.model, yearFrom: combo.yearFrom, yearTo: combo.yearTo, ccFrom: combo.cc, ccTo: combo.cc, parts: result.parts, sctModel: combo.sctModel });
  }
  // Прежние записи: оставляем те, у кого нет свежей записи с той же маркой,
  // моделью и объёмом — их источник тогда мог лежать, а найдены они честно.
  const clean = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const fresh = new Set(entries.map((entry) => `${clean(entry.make)}|${clean(entry.model)}|${entry.ccFrom ?? ""}`));
  for (const old of TRANSMISSION_FILTER_CATALOG) {
    const key = `${clean(old.make)}|${clean(old.model)}|${old.ccFrom ?? ""}`;
    if (fresh.has(key)) continue;
    stats.kept += 1;
    entries.push({ make: old.make, model: old.model, yearFrom: old.yearFrom, yearTo: old.yearTo, ccFrom: old.ccFrom, ccTo: old.ccTo, parts: old.parts });
  }
  // Два поколения с одним именем, годами и объёмом (два SCT-ида одной
  // машины) сливаются в одну запись с объединённым набором артикулов;
  // артикулы — в верхнем регистре, как их держит остальная таблица.
  const merged = new Map<string, Entry>();
  for (const entry of entries) {
    const key = `${entry.make}|${entry.model}|${entry.yearFrom}|${entry.yearTo}|${entry.ccFrom ?? ""}`;
    const parts = entry.parts.map((part) => ({ ...part, part: part.part.toUpperCase() }));
    const known = merged.get(key);
    if (!known) { merged.set(key, { ...entry, parts }); continue; }
    for (const part of parts) if (!known.parts.some((item) => item.part === part.part)) known.parts.push(part);
  }
  const unique = [...merged.values()];
  unique.sort((left, right) => left.make.localeCompare(right.make) || left.model.localeCompare(right.model) || (left.ccFrom ?? 0) - (right.ccFrom ?? 0) || left.yearFrom - right.yearFrom);
  const lines = unique.map((entry) => `  { make: ${JSON.stringify(entry.make)}, model: ${JSON.stringify(entry.model)}, yearFrom: ${entry.yearFrom}, yearTo: ${entry.yearTo}, ccFrom: ${entry.ccFrom ?? "null"}, ccTo: ${entry.ccTo ?? "null"}, parts: [${entry.parts.map((part) => `{ part: ${JSON.stringify(part.part)}, source: ${JSON.stringify(part.source)}, exact: ${part.exact} }`).join(", ")}] },`);
  const target = path.join(projectRoot, "src/lib/transmission-filter-catalog.server.ts");
  const current = fs.readFileSync(target, "utf8");
  const start = current.indexOf("export const TRANSMISSION_FILTER_CATALOG: TransmissionFilterEntry[] = [");
  const end = current.indexOf("\n];", start) + 3;
  const header = current.slice(0, start)
    .replace(/Прогон обошёл[\s\S]*?каталогах нет\.\n \*\n/, `Прогон ${checkpoint.builtAt.slice(0, 10)} прошёл каскад SCT ярусами источников: сначала товары
 * модификации в SCT, где SCT про коробку молчит — JS Asakashi, где молчат оба —
 * остальной веер (LYNX, MANN, AZUMI, Sakura, JDA). Сочетаний «модель × объём»
 * ${stats.combos}; артикул нашёлся у ${stats.sct + stats.asakashi + stats.others}
 * (SCT ${stats.sct}, Asakashi ${stats.asakashi}, остальные ${stats.others}); ещё ${stats.kept}
 * записей сохранены с прошлого прогона — их источник в этот раз не ответил.
 * Годы — реальные границы модификаций каталога, объём — точный.
 *\n`);
  const body = `export const TRANSMISSION_FILTER_CATALOG: TransmissionFilterEntry[] = [\n${lines.join("\n")}\n];`;
  fs.writeFileSync(target, header + body + current.slice(end), "utf8");
  log(`записано ${unique.length} записей (${JSON.stringify(stats)}) → ${path.relative(projectRoot, target)}`);
}

if (args.has("--emit")) emit(); else await run();
