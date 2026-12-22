/**
 * Справочник моделей рынка КНР в каскаде «марка → модель → модификация» и в
 * выборе мотора на приёмке.
 *
 * Каталоги TecDoc китайских внутрирыночных машин не знают, поэтому менеджер
 * выбирал ближайшую «мировую» модель и получал чужой мотор. Здесь те же
 * строки, что и в автоподборе (china-market-models.json), но как обычные
 * позиции каталога: модель с годами и китайским именем, модификация — мотор с
 * кодом, объёмом и мощностью. Идентификаторы с префиксом loc:cn: — по ним
 * маршрут /api/vehicles/options понимает, откуда брать модификации.
 */

import { CHINA_MARKET_MODELS, chinaMarketRows, findChinaEngine, type ChinaMarketEngine, type ChinaMarketModel } from "./china-market-models.ts";
import { resolveBrand } from "./brand-registry.ts";

const clean = (value: string | undefined) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "");
const FUEL_LABEL: Record<ChinaMarketEngine["fuel"], string> = { gasoline: "бензин", diesel: "дизель", hybrid: "гибрид", phev: "PHEV", electric: "электро" };

function yearsOf(value: string | undefined): { from: string; to: string } {
  const match = String(value ?? "").match(/(\d{4})\s*[–—-]?\s*(\d{4})?/);
  if (!match) return { from: "", to: "" };
  return { from: match[1], to: match[2] ?? (/[–—-]\s*$/.test(String(value)) ? "" : match[1]) };
}

/** Модель каскада — одна строка справочника (модель + поколение). */
export type ChinaCatalogModel = { id: string; label: string; base: string; bodyCodes: string[] };

export function chinaCatalogModels(make: string): ChinaCatalogModel[] {
  const wanted = clean(resolveBrand(make)?.make ?? make);
  if (!wanted) return [];
  const result: ChinaCatalogModel[] = [];
  CHINA_MARKET_MODELS.forEach((row, index) => {
    if (clean(resolveBrand(row.make)?.make ?? row.make) !== wanted) return;
    // Электромобили сервису замены масла не нужны.
    if (row.engines.length && row.engines.every((engine) => engine.fuel === "electric")) return;
    if (!row.engines.some((engine) => engine.code)) return;
    result.push({
      id: `loc:cn:${index}`,
      label: `${row.model} · Китай ${row.years}${row.modelCn ? ` · ${row.modelCn}` : ""}`,
      base: row.model,
      // Коды кузовов рынка КНР каталогам TecDoc/JDA ничего не говорят — в подбор не идут.
      bodyCodes: [],
    });
  });
  return result.sort((left, right) => left.label.localeCompare(right.label, "en", { numeric: true }));
}

/** Модификация каскада — мотор строки справочника. */
export type ChinaCatalogDetail = {
  id: string; name: string; engineCode: string; powerKw: number | null; powerPs: number | null;
  yearFrom: string; yearTo: string; engineVolumeCc: number | null; label: string;
};

function detailOf(row: ChinaMarketModel, engine: ChinaMarketEngine, id: string): ChinaCatalogDetail {
  const years = yearsOf(engine.years ?? row.years);
  const litres = (engine.cc / 1000).toFixed(1);
  const name = `${litres} ${FUEL_LABEL[engine.fuel]}${engine.family ? ` · ${engine.family}` : ""} · Китай`;
  const ps = engine.kw ? Math.round(engine.kw * 1.35962) : null;
  return {
    id,
    name,
    engineCode: engine.code,
    powerKw: engine.kw || null,
    powerPs: ps,
    yearFrom: years.from,
    yearTo: years.to,
    engineVolumeCc: engine.cc || null,
    label: [name, engine.code, engine.kw ? `${engine.kw} кВт (${ps} л.с.)` : "", years.from || years.to ? `${years.from || "…"}–${years.to || "н.в."}` : ""].filter(Boolean).join(" · "),
  };
}

export function chinaCatalogDetails(modelId: string): ChinaCatalogDetail[] {
  const match = modelId.match(/^loc:cn:(\d+)$/);
  if (!match) return [];
  const row = CHINA_MARKET_MODELS[Number(match[1])];
  if (!row) return [];
  const seen = new Set<string>();
  return row.engines
    .filter((engine) => engine.code && engine.fuel !== "electric" && engine.cc >= 300)
    .map((engine, index) => detailOf(row, engine, `${modelId}:${index}`))
    // Один мотор в двух периодах или с двумя мощностями — разные модификации; полный дубль — один раз.
    .filter((detail) => { const key = detail.label; if (seen.has(key)) return false; seen.add(key); return true; })
    .sort((left, right) => (left.engineVolumeCc ?? 0) - (right.engineVolumeCc ?? 0) || (left.powerKw ?? 0) - (right.powerKw ?? 0) || left.yearFrom.localeCompare(right.yearFrom));
}

/** Вариант мотора для выбора на приёмке. */
export type ChinaEngineOption = {
  key: string;
  code: string;
  cc: number;
  kw: number;
  fuel: ChinaMarketEngine["fuel"];
  fuelLabel: string;
  family: string;
  years: string;
  model: string;
  modelCn: string;
  modelYears: string;
  globalSibling: string;
  chinaOnly: boolean;
  selected: boolean;
};

export type ChinaEngineChoice = {
  /** selected — мотор определён по документу; choose — есть варианты, документ их не различает; none — модель есть, моторов под документ нет. */
  status: "selected" | "choose" | "none";
  options: ChinaEngineOption[];
  note: string;
};

/**
 * Варианты мотора по справочнику КНР для приёмки. Строки — по марке, модели
 * и году; моторы — с кодом, не электро, по объёму документа ±3 % (без объёма
 * — все). Выбранный — тот, который автоподбор уже поставил, или тот, что
 * менеджер назвал сам (hint). Нужен, когда документ моторы не различает:
 * менеджер видит список и жмёт нужный вместо того, чтобы получить пусто.
 */
export function chinaEngineChoice(input: {
  make?: string; model?: string; year?: number; engineDisplacementCc?: number; enginePowerKw?: number;
  fuelType?: "gasoline" | "diesel"; chosenCode?: string; autoCodes?: string[];
}): ChinaEngineChoice | null {
  const rows = chinaMarketRows(input.make, input.model, input.year);
  if (!rows.length) return null;
  const cc = Number(input.engineDisplacementCc) || 0;
  const chosen = clean(input.chosenCode);
  const auto = new Set((input.autoCodes ?? []).map(clean).filter(Boolean));
  const seen = new Set<string>();
  const options: ChinaEngineOption[] = [];
  for (const row of rows) {
    row.engines.forEach((engine, index) => {
      if (!engine.code || engine.fuel === "electric" || engine.cc < 300) return;
      if (cc > 0 && Math.abs(engine.cc - cc) / cc > 0.03) return;
      if (input.fuelType === "diesel" && engine.fuel !== "diesel") return;
      if (input.fuelType === "gasoline" && engine.fuel === "diesel") return;
      const key = `${row.make}|${row.model}|${row.years}|${engine.code}|${engine.kw}|${engine.years ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      options.push({
        key: `${CHINA_MARKET_MODELS.indexOf(row)}:${index}`,
        code: engine.code, cc: engine.cc, kw: engine.kw, fuel: engine.fuel, fuelLabel: FUEL_LABEL[engine.fuel],
        family: engine.family ?? "", years: engine.years ?? row.years, model: row.model, modelCn: row.modelCn ?? "",
        modelYears: row.years, globalSibling: row.globalSibling, chinaOnly: row.globalSibling.trim() === "—",
        selected: chosen ? clean(engine.code) === chosen : auto.has(clean(engine.code)),
      });
    });
  }
  // Ближе к мощности документа — выше.
  const kw = Number(input.enginePowerKw) || 0;
  options.sort((left, right) => Number(right.selected) - Number(left.selected) || (kw ? Math.abs(left.kw - kw) - Math.abs(right.kw - kw) : 0) || left.cc - right.cc);
  if (!options.length) {
    return { status: "none", options, note: `Модель ${rows[0].model} в справочнике КНР есть, но мотора на ${cc ? `${cc} см³` : "такие данные"} у неё нет — проверьте объём в техпаспорте.` };
  }
  const selected = options.some((option) => option.selected);
  if (selected) {
    const pick = options.find((option) => option.selected)!;
    return { status: "selected", options, note: chosen ? `Мотор ${pick.code} выбран менеджером.` : `Мотор определён по техпаспорту: ${pick.code}${pick.family ? ` (${pick.family})` : ""}.` };
  }
  const auto2 = findChinaEngine({ make: input.make, model: input.model, year: input.year, engineDisplacementCc: cc || undefined, enginePowerKw: kw || undefined, fuelType: input.fuelType });
  if (auto2) {
    for (const option of options) option.selected = auto2.codes.some((code) => clean(code) === clean(option.code));
    return { status: "selected", options, note: `Мотор определён по техпаспорту: ${auto2.codes.join(" / ")}.` };
  }
  const distinct = new Set(options.map((option) => clean(option.code))).size;
  return {
    status: "choose",
    options,
    note: distinct > 1
      ? `Китайская сборка: по документу подходят ${distinct} мотора — выберите по мощности и году.`
      : "Китайская сборка: подтвердите мотор из справочника КНР.",
  };
}
