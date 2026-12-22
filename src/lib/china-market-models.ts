/**
 * Модели мировых марок китайской сборки (внутренний рынок КНР) и их моторы.
 *
 * Каталоги TecDoc этих машин не знают: у китайской Kia Seltos мотор 1.5 MPi,
 * которого нет у «мировой» Seltos, VW Lavida в Европе не продавался вовсе, а
 * Toyota печатает у того же двигателя другой код (M20C вместо M20A). Подбор
 * масла держится на коде мотора, подбор фильтров — на модели-брате и объёме;
 * этот справочник даёт и то, и другое по данным техпаспорта: марка, модель,
 * год, см³, кВт.
 *
 * Данные — src/data/china-market-models.json (650 строк, 30 марок: Kia,
 * Hyundai, VW/Jetta, Skoda, Toyota, Honda/Acura, Nissan/Venucia/Infiniti,
 * Chevrolet, Buick, Cadillac, Ford, Lincoln, Mazda, Mercedes-Benz, BMW, Audi,
 * Mitsubishi, Peugeot, Citroën, DS, Renault, Jeep, Fiat, Land Rover, Jaguar,
 * Volvo, Suzuki, Isuzu). Собраны 16–17.09.2026 в два захода по
 * китайским таблицам параметров (pcauto/autohome 参数配置 с полем 发动机型号,
 * 17vin с VIN-префиксами), MIIT 公告 и Wikipedia, каждая строка проверена
 * вторым агентом по двум источникам. Источники каждой строки и полные
 * описания моторов — в src/data/china-market-models.sources.json (в бандл не
 * попадает). Правило наполнения то же, что у справочника масел: где код
 * мотора напечатан лишь одним источником — код пустой, а не угаданный.
 *
 * Имя модели — как на шильде и в техпаспорте («Tiguan L», «Sagitar», «K5»);
 * поколение и кузов вынесены в bodyCode/годы. Псевдонимы — второе написание
 * («KX3 Aopao» → «KX3», тримы BMW «530Li», Mercedes «C 260 L»).
 */

import rows from "../data/china-market-models.json" with { type: "json" };
import { resolveBrand } from "./brand-registry.ts";

export type ChinaMarketEngine = {
  /** Код двигателя как печатают китайские каталоги; пустой — код не подтверждён. */
  code: string;
  cc: number;
  kw: number;
  fuel: "gasoline" | "diesel" | "hybrid" | "phev" | "electric";
  family?: string;
  /** Годы выпуска именно этого мотора в модели: «2019–2022», «2023–». */
  years?: string;
  /** Мотора нет у глобального брата в TecDoc. */
  chinaOnly?: boolean;
};

export type ChinaMarketModel = {
  make: string;
  model: string;
  modelCn?: string;
  /** Другие написания латиницей, как встречаются в техпаспортах: «KX3», «Seltos KX3», «530Li». */
  aliases?: string[];
  /**
   * Глобальное имя той же машины в TecDoc: «RAV4», «Cerato / Forte»;
   * чужая марка пишется с маркой («Opel Astra J»); «—» — модель только для КНР.
   */
  globalSibling: string;
  bodyCode?: string;
  years: string;
  /** WMI завода: LJD, LSV, «LVH / LHG». */
  wmi?: string;
  engines: ChinaMarketEngine[];
};

export const CHINA_MARKET_MODELS: ChinaMarketModel[] = rows as ChinaMarketModel[];

// Диакритика снимается до сравнения: «Citroën» и «Citroen», «Škoda» и «Skoda» — одна марка.
const clean = (value: string | undefined) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "");

/**
 * Суббренды совместных предприятий: в техпаспорте марка может стоять своя,
 * а в справочнике модель лежит под материнской («Jetta VS5» у Volkswagen).
 */
const SUB_BRANDS: Record<string, string> = {
  JETTA: "Volkswagen",
  VENUCIA: "Nissan",
  HORKI: "Kia",
  ZINORO: "BMW",
  EVERUS: "Honda",
  CIIMO: "Honda",
};

/** Слова про тип привода, которых в имени модели на шильде может и не быть. */
const POWERTRAIN_WORDS = /^(EV|PHEV|HEV|BEV|EREV|HYBRID|E-POWER|ENERGI|ELECTRIC|DM-I|DMI|4MATIC|XDRIVE|SDRIVE|QUATTRO|4WD|AWD|2WD)$/i;

/** Годы «2019–2025» / «2020–» / «2016-2021» → границы; пусто — без ограничения. */
export function parseYears(value: string | undefined): { from?: number; to?: number } {
  const match = String(value ?? "").match(/(\d{4})\s*[–—-]?\s*(\d{4})?/);
  if (!match) return {};
  const from = Number(match[1]);
  const to = match[2] ? Number(match[2]) : undefined;
  return { from, to };
}

function canonicalMake(make: string | undefined): string {
  const raw = String(make ?? "").trim();
  if (!raw) return "";
  const sub = SUB_BRANDS[clean(raw)];
  if (sub) return clean(sub);
  return clean(resolveBrand(raw)?.make ?? raw);
}

/** Марки-соседи по платформе, которых нет в реестре марок сервиса, но которые встречаются у братьев. */
const FOREIGN_MAKES = new Set(["SKODA", "ŠKODA", "SEAT", "CUPRA", "DAEWOO", "DACIA", "RENAULT", "OPEL", "VAUXHALL", "HOLDEN", "PONTIAC", "SATURN", "LEXUS", "ACURA", "INFINITI", "SCION", "DATSUN", "RAVON"]);

/** Марка, если слово — известная марка; иначе пусто («Land» из «Land Cruiser» маркой не считается). */
function knownMake(word: string): string {
  const upper = String(word ?? "").trim().toUpperCase();
  if (FOREIGN_MAKES.has(upper)) return upper === "ŠKODA" ? "SKODA" : upper;
  const sub = SUB_BRANDS[clean(word)];
  if (sub) return clean(sub);
  const resolved = resolveBrand(word);
  return resolved && !resolved.impliedModel ? clean(resolved.make) : "";
}

function rowNames(row: ChinaMarketModel): string[] {
  return [row.model, ...(row.aliases ?? []), ...(row.modelCn ? [row.modelCn] : [])];
}

/**
 * Варианты запрошенного имени — от точного к общему: как есть, без слов про
 * привод («Escape PHEV» → «Escape»), затем без хвостовых слов («GLC 260 L
 * 4MATIC» → «GLC 260 L» → «GLC 260» → «GLC»). Хвост режется только когда
 * точного имени в справочнике нет: «Tiguan L» есть — до «Tiguan» дело не дойдёт.
 */
function requestVariants(model: string, subBrand?: string): string[][] {
  const tokens = String(model ?? "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const withBrand = subBrand ? [subBrand, ...tokens] : null;
  const exact: string[] = [tokens.join(" ")];
  if (withBrand) exact.push(withBrand.join(" "));
  const noPowertrain = tokens.filter((token) => !POWERTRAIN_WORDS.test(token));
  const stripped: string[] = [];
  if (noPowertrain.length && noPowertrain.length < tokens.length) {
    stripped.push(noPowertrain.join(" "));
    if (subBrand) stripped.push([subBrand, ...noPowertrain].join(" "));
  }
  const prefixes: string[] = [];
  const base = noPowertrain.length ? noPowertrain : tokens;
  for (let length = base.length - 1; length >= 1; length--) {
    prefixes.push(base.slice(0, length).join(" "));
    if (subBrand) prefixes.push([subBrand, ...base.slice(0, length)].join(" "));
  }
  return [exact, stripped, prefixes].filter((group) => group.length);
}

function yearFits(row: ChinaMarketModel, year: number | undefined): boolean {
  if (!year) return true;
  const { from, to } = parseYears(row.years);
  // Модельный год и год выпуска расходятся на единицу — допуск в год.
  if (from && year < from - 1) return false;
  if (to && year > to + 1) return false;
  return true;
}

function engineYearFits(engine: ChinaMarketEngine, year: number | undefined): boolean {
  if (!year || !engine.years) return true;
  const { from, to } = parseYears(engine.years);
  if (from && year < from - 1) return false;
  if (to && year > to + 1) return false;
  return true;
}

/** Канонические марки строк — считаются один раз, resolveBrand на 451 строке при каждом вызове не нужен. */
const ROW_MAKE = new Map<ChinaMarketModel, string>(CHINA_MARKET_MODELS.map((row) => [row, canonicalMake(row.make)]));

function matchesModel(row: ChinaMarketModel, group: string[], withAliases: boolean): boolean {
  const names = (withAliases ? rowNames(row) : [row.model, ...(row.modelCn ? [row.modelCn] : [])]).map(clean).filter(Boolean);
  return group.some((candidate) => {
    const key = clean(candidate);
    return key.length > 0 && names.includes(key);
  });
}

/**
 * Строки справочника по марке и модели (китайское или латинское имя).
 *
 * Имя известно справочнику, но ни одна строка не подходит по году — пусто,
 * а не обрезка до более общего имени: «Tayron PHEV» 2021 года не должен
 * превращаться в бензиновый «Tayron».
 */
export function chinaMarketRows(make: string | undefined, model: string | undefined, year?: number): ChinaMarketModel[] {
  const wantedMake = canonicalMake(make);
  if (!wantedMake || !model) return [];
  const subBrand = SUB_BRANDS[clean(make)] ? String(make).trim() : undefined;
  const byMake = CHINA_MARKET_MODELS.filter((row) => ROW_MAKE.get(row) === wantedMake);
  if (!byMake.length) return [];
  for (const group of requestVariants(model, subBrand)) {
    const named = byMake.filter((row) => matchesModel(row, group, true));
    if (!named.length) continue;
    return named.filter((row) => yearFits(row, year));
  }
  return [];
}

/**
 * Глобальные братья модели по справочнику — имена для поиска в каталогах
 * той же марки. Сравнение только по имени строки (не по шильдовым
 * псевдонимам: «Crown» не должен приводить к Highlander через Crown Kluger),
 * электромобили не участвуют. Братья другой марки («Opel Astra J» у Buick)
 * сюда не попадают: каталог ищет по марке машины, а не соседа по платформе.
 */
export function chinaGlobalSiblings(make: string | undefined, model: string | undefined): string[] {
  const wantedMake = canonicalMake(make);
  if (!wantedMake || !model) return [];
  const subBrand = SUB_BRANDS[clean(make)] ? String(make).trim() : undefined;
  const byMake = CHINA_MARKET_MODELS.filter((row) => ROW_MAKE.get(row) === wantedMake);
  let rows: ChinaMarketModel[] = [];
  for (const group of requestVariants(model, subBrand)) {
    rows = byMake.filter((row) => matchesModel(row, group, false));
    if (rows.length) break;
  }
  const result: string[] = [];
  for (const row of rows) {
    if (row.engines.length && row.engines.every((engine) => engine.fuel === "electric")) continue;
    const value = row.globalSibling.trim();
    if (!value || value === "—" || value === "-") continue;
    for (const part of value.split(/\s*\/\s*/)) {
      const name = part.trim();
      if (!name) continue;
      const tokens = name.split(/\s+/);
      const firstMake = tokens.length > 1 ? knownMake(tokens[0]) : "";
      if (firstMake && firstMake !== wantedMake && firstMake !== ROW_MAKE.get(row)) continue;
      const own = firstMake ? tokens.slice(1).join(" ") : name;
      if (own && !result.some((known) => clean(known) === clean(own))) result.push(own);
    }
  }
  return result;
}

export type ChinaEngineMatch = {
  /** Лучший из подходящих кодов. */
  code: string;
  /** Все коды, которые по документу не различить (тот же объём и мощность, те же годы). */
  codes: string[];
  family?: string;
  cc: number;
  kw: number;
  fuel: ChinaMarketEngine["fuel"];
  model: ChinaMarketModel;
  reason: string;
};

type Candidate = {
  engine: ChinaMarketEngine;
  row: ChinaMarketModel;
  /** Год документа внутри годов строки и мотора без допуска. */
  strictYear: boolean;
  /** Отклонение объёма от документа, доли. */
  ccDelta: number;
  /** Отклонение мощности от документа, доли; null — кВт в документе нет. */
  kwDelta: number | null;
};

const fuelClass = (fuel: ChinaMarketEngine["fuel"]) => (fuel === "hybrid" || fuel === "phev" ? "hybrid" : "ice");
const insideYears = (years: string | undefined, year: number) => {
  const { from, to } = parseYears(years);
  if (!from) return true;
  return year >= from && (to === undefined || year <= to);
};

/**
 * Мотор по техпаспорту: марка, модель, год, см³ (обязательно) и кВт (если есть).
 *
 * Отсев: объём ±3 % (округление литража), мощность ±12 %, годы строки и
 * мотора ±1 (модельный год против года выпуска). Ранжирование — от того, что
 * документ различает лучше всего: точное попадание по кВт (≤2 %) — мощность
 * переписана с китайского свидетельства, затем год строго внутри годов мотора
 * (год выпуска и модельный год плавают на единицу), затем точный объём.
 * Если нашёлся мотор с точной мощностью, остальные не рассматриваются:
 * 320Li 115 кВт и 325Li 135 кВт — разные моторы под одним объёмом. Несколько кодов отдаются вместе только когда сам документ их
 * не различает: одинаковый класс топлива (бензин против гибрида), та же
 * точность по году и объёму, мощности в пределах 5 % друг от друга — так VW
 * печатает у одного 1.5 MPI DMB и DLW по экостандарту. Мотор с пустым кодом
 * (напечатан одним источником) остаётся кандидатом: если именно он лучший
 * или неотличим от лучшего — ответа нет, а не код соседа.
 */
export function findChinaEngine(input: { make?: string; model?: string; year?: number; engineDisplacementCc?: number; enginePowerKw?: number; fuelType?: "gasoline" | "diesel" }): ChinaEngineMatch | null {
  const cc = Number(input.engineDisplacementCc);
  if (!Number.isFinite(cc) || cc < 300) return null;
  const kw = Number(input.enginePowerKw);
  const hasKw = Number.isFinite(kw) && kw > 0;
  const year = Number(input.year) || undefined;
  const rows = chinaMarketRows(input.make, input.model, year);
  const candidates: Candidate[] = [];
  for (const row of rows) {
    for (const engine of row.engines) {
      if (engine.fuel === "electric" || !engine.cc) continue;
      const ccDelta = Math.abs(engine.cc - cc) / cc;
      if (ccDelta > 0.03) continue;
      if (input.fuelType === "diesel" && engine.fuel !== "diesel") continue;
      if (input.fuelType === "gasoline" && engine.fuel === "diesel") continue;
      if (!engineYearFits(engine, year)) continue;
      const kwDelta = hasKw && engine.kw > 0 ? Math.abs(engine.kw - kw) / kw : null;
      if (kwDelta !== null && kwDelta > 0.12) continue;
      const strictYear = !year || (insideYears(row.years, year) && insideYears(engine.years, year));
      candidates.push({ engine, row, strictYear, ccDelta, kwDelta });
    }
  }
  if (!candidates.length) return null;
  // Объём в документе — точный (1999 против 1991 см³ различает M254 и M264);
  // ярусы: совпадение до ±4 см³, округление литража до 1 %, дальше — допуск.
  const ccTier = (candidate: Candidate) => (candidate.ccDelta <= 0.002 ? 0 : candidate.ccDelta <= 0.01 ? 1 : 2);
  // Мощность из документа переписана с китайского свидетельства и точна;
  // год выпуска против модельного года плавает на единицу. Поэтому точное
  // попадание по кВт (≤2 %) весит больше строгого попадания по году.
  const kwTier = (candidate: Candidate) => (candidate.kwDelta !== null && candidate.kwDelta <= 0.02 ? 0 : 1);
  // Точный объём (±4 см³) тоже переписан с свидетельства и различает
  // поколения лучше года: Sonata 1975 см³ — Smartstream G4NN, 1998 — Theta G4KH.
  candidates.sort((left, right) =>
    kwTier(left) - kwTier(right)
    || Number(ccTier(left) > 0) - Number(ccTier(right) > 0)
    || Number(right.strictYear) - Number(left.strictYear)
    || ccTier(left) - ccTier(right)
    || (left.kwDelta ?? 0) - (right.kwDelta ?? 0)
    || left.ccDelta - right.ccDelta);
  const best = candidates[0];
  // Точная мощность в документе отсекает соседей по допуску.
  const kwLimit = best.kwDelta !== null && best.kwDelta <= 0.02 ? 0.02 : 0.12;
  const tier = candidates.filter((candidate) =>
    kwTier(candidate) === kwTier(best)
    && candidate.strictYear === best.strictYear
    && ccTier(candidate) === ccTier(best)
    && fuelClass(candidate.engine.fuel) === fuelClass(best.engine.fuel)
    && (candidate.kwDelta === null || candidate.kwDelta <= kwLimit)
    && (!candidate.engine.kw || !best.engine.kw || Math.abs(candidate.engine.kw - best.engine.kw) / best.engine.kw <= 0.05));
  // Без кВт в документе моторы разного класса или разной силы не различить — не гадаем.
  if (!hasKw) {
    const others = candidates.filter((candidate) => candidate.strictYear === best.strictYear && ccTier(candidate) === ccTier(best) && !tier.includes(candidate));
    if (others.length) return null;
  }
  // Один документ — одно семейство: моторы с другим отклонением по году/объёму
  // в tier не попали, но и лучший не должен тащить за собой соседей из
  // другого яруса мощности.
  if (tier.some((candidate) => !candidate.engine.code)) return null;
  const codes: string[] = [];
  for (const candidate of tier) {
    if (!codes.some((known) => clean(known) === clean(candidate.engine.code))) codes.push(candidate.engine.code);
  }
  const { engine, row } = best;
  return {
    code: engine.code,
    codes,
    family: engine.family,
    cc: engine.cc,
    kw: engine.kw,
    fuel: engine.fuel,
    model: row,
    reason: `${row.make} ${row.model}${row.modelCn ? ` (${row.modelCn})` : ""} ${row.years}, ${engine.cc} см³${engine.kw ? ` / ${engine.kw} кВт` : ""} — ${engine.family ? `${engine.family} ` : ""}${codes.join(" / ")}`,
  };
}
