/**
 * Тип силовой установки: электромобилю моторное масло, масляный и воздушный
 * фильтры не нужны — обслуживается только салонный фильтр. Гибриды (HEV,
 * PHEV, BYD DM-i, EREV Li Auto) — это ДВС, им нужно всё. «EV» в названии
 * не доказательство: Seal U DM-i, MX-30 R-EV и BMW i8 — гибриды, поэтому
 * маркеры гибрида проверяются первыми.
 */

export type Powertrain = "electric" | "hybrid" | "ice" | "unknown";

export type PowertrainSignals = {
  make?: string;
  model?: string;
  /** Имя модификации / комплектации («Recharge Pure Electric», «2.0 TDI»). */
  trim?: string;
  /** Сырой тип топлива источника: NHTSA «Electric», Castrol «Petrol+Electric (Hybrid)». */
  fuelType?: string;
  engineDisplacementCc?: string | number;
  engineCode?: string;
};

export type PowertrainResult = { powertrain: Powertrain; reason: string };

const HYBRID_MARKERS = /\b(?:HYBRID|HEV|PHEV|MHEV|PLUG-?IN|DM-?I|DM-?P|\bDM\b|EREV|E-?TECH\s+HYBRID|EQ\s?POWER|EQ\s?BOOST|R-?EV|RANGE\s+EXTENDER|ГИБРИД)\b/i;
const ELECTRIC_MARKERS = /\b(?:BEV|ELECTRIC|ELECTRIFIED|PURE\s+ELECTRIC|E-?TECH\s+ELECTRIC|ELEKTRO|ЭЛЕКТРО|E-?TRON|MIEV|E-?ROCK|FCEV|FUEL\s?CELL|ВОДОРОД|\d{2,3}\s?KWH)\b|\bEV\b|\bEV\d{1,3}\b|E:FCEV/i;

/** Чисто электрические модели по маркам — на случай, когда в имени модификации маркера нет. */
const ELECTRIC_MODELS: Array<[RegExp, RegExp]> = [
  // Найдено прогоном каталога: у этих машин двигателя внутреннего сгорания нет,
  // но в названии модификации маркера тоже нет — каталоги масла на них
  // ошибочно отдавали моторное масло.
  [/^HONDA$/i, /^CLARITY(?!.*(?:PLUG|PHEV))/i],
  [/^HONDA$/i, /CR-?V\s*E:?\s*FCEV/i],
  [/^BYD$/i, /^(?:HAN(?!\s*DM)|QIN\s*(?:EV|PRO\s*EV)|YUAN\s*(?:EV|PRO|PLUS)|SONG\s*EV|E[1-6]\b|DOLPHIN|SEAGULL)/i],
  [/^CHANGAN$/i, /E-?ROCK|EV\d{3}/i],

  [/^BYD$/i, /^(?:E[1-6]\b|ETP3|T3\b|K[6-9]\b|DOLPHIN|SEAGULL|SEAL(?!\s*(?:U|DM))|ATTO\s*[23]\b|SEALION\s*7(?!\s*DM)|YUAN\s*(?:PLUS|UP)\b(?!\s*DM))/i],
  [/^LIXIANG$/i, /^MEGA\b/i],
  [/^HYUNDAI$/i, /^(?:IONIQ\s*[56]\b|KONA\s+ELECTRIC|CASPER\s+ELECTRIC|INSTER)/i],
  [/^KIA$/i, /^(?:EV[3569]\b|NIRO\s+EV|SOUL\s+EV)/i],
  [/^GENESIS$/i, /^(?:GV60|ELECTRIFIED)/i],
  [/^NISSAN$/i, /^(?:LEAF|ARIYA)\b/i],
  [/^HONDA$/i, /^(?:E|E:NY1|E:NS1|PROLOGUE)$/i],
  [/^TOYOTA$/i, /^(?:BZ4X|BZ3|BZ)\b/i],
  [/^LEXUS$/i, /^(?:RZ|UX\s*300E)\b/i],
  [/^SUBARU$/i, /^SOLTERRA\b/i],
  [/^MITSUBISHI$/i, /^I-?MIEV\b/i],
  [/^VOLKSWAGEN$/i, /^(?:ID\.?\s?\d|ID\.?\s?BUZZ|E-GOLF|E-UP)/i],
  // Свежая волна электромобилей: прогон по каталогу показал, что для них
  // подбор просто не находил масло, вместо того чтобы сказать, что масла
  // тут нет вовсе. Менеджер видел пустой экран и звал владельца.
  [/^VOLVO$/i, /^(?:EX\d{2}|EC\d{2}|ES\d{2}|C40\s*RECHARGE|XC40\s*RECHARGE)\b/i],
  [/^HYUNDAI$/i, /^IONIQ\s*9\b/i],
  [/^AUDI$/i, /^(?:Q4(?!.*TFSI)|Q6\s*E-?TRON|Q8\s*E-?TRON|E-?TRON)\b/i],
  [/^CADILLAC$/i, /^(?:VISTIQ|LYRIQ|OPTIQ|CELESTIQ|ESCALADE\s*IQ)\b/i],
  [/^CHEVROLET$/i, /^(?:BOLT|BLAZER\s*EV|EQUINOX\s*EV|MENLO)\b/i],
  [/^MERCEDES(?:-BENZ)?$/i, /^(?:EQ[ABCESV]\b|EQ\s|G\s*580)/i],
  [/^BMW$/i, /^(?:I[3457X]\b|IX\b)/i],
  [/^SKODA$/i, /^(?:ENYAQ|ELROQ)\b/i],
  [/^PORSCHE$/i, /^(?:TAYCAN|MACAN\s*(?:4|TURBO)\s*ELECTRIC)\b/i],
  [/^JEEP$/i, /^(?:AVENGER\s*ELECTRIC|WAGONEER\s*S)\b/i],
  [/^GEELY$/i, /^(?:GEOMETRY|EX\d|PANDA\s*MINI)\b/i],
  [/^JAC$/i, /^(?:IEV|E-?JS|E-?J7)\b/i],
  [/^SKODA$/i, /^(?:ENYAQ|ELROQ)\b/i],
  [/^AUDI$/i, /^(?:E-TRON|Q4\s*E-TRON|Q6\s*E-TRON|Q8\s*E-TRON|A6\s*E-TRON)/i],
  [/^PORSCHE$/i, /^(?:TAYCAN|MACAN\s+ELECTRIC)/i],
  [/^BMW$/i, /^(?:I3|I4|I5|I7|IX\b|IX1|IX2|IX3)\b/i],
  [/^MERCEDES(?:-BENZ)?$/i, /^EQ[ABCESTV]\b/i],
  [/^OPEL$/i, /^(?:CORSA-E|MOKKA-E|AMPERA-E|ASTRA\s+ELECTRIC|COMBO-E)/i],
  [/^PEUGEOT$/i, /^E-(?:208|2008|308|3008|5008|RIFTER|TRAVELLER|EXPERT|PARTNER)\b/i],
  [/^RENAULT$/i, /^(?:ZOE|MEGANE\s+E-TECH|SCENIC\s+E-TECH|TWINGO\s+E-TECH|KANGOO\s+E-TECH|5\s+E-TECH)\b/i],
  [/^VOLVO$/i, /^(?:EX30|EX90|C40)\b/i],
  [/^FORD$/i, /^(?:MUSTANG\s+MACH-E|F-150\s+LIGHTNING|EXPLORER\s+EV|CAPRI\s+EV)/i],
  [/^CHEVROLET$/i, /^(?:BOLT|BLAZER\s+EV|EQUINOX\s+EV|SILVERADO\s+EV)\b/i],
  [/^CADILLAC$/i, /^(?:LYRIQ|OPTIQ|ESCALADE\s+IQ)\b/i],
  [/^CHERY$/i, /^EQ\d?\b/i],
  [/^OMODA$/i, /^E5\b/i],
  [/^GEELY$/i, /^(?:GEOMETRY|EX[25]\b|PANDA\s+MINI|EV\b)/i],
  [/^CHANGAN$/i, /^(?:LUMIN|BENNI\s+E-STAR|NEVO)\b/i],
  [/^JAC$/i, /^(?:IEV|E-JS|E-S)/i],
  [/^LADA$/i, /^E-LARGUS\b/i],
  [/^SUZUKI$/i, /^EVX\b/i],
];

export function detectPowertrain(signals: PowertrainSignals): PowertrainResult {
  const make = (signals.make ?? "").trim();
  const model = (signals.model ?? "").trim();
  const trim = (signals.trim ?? "").trim();
  const fuel = (signals.fuelType ?? "").trim();
  const text = [model, trim].filter(Boolean).join(" ");

  // 1. Гибрид перекрывает любые электро-маркеры: масло нужно.
  if (HYBRID_MARKERS.test(text) || HYBRID_MARKERS.test(fuel)) {
    return { powertrain: "hybrid", reason: "Гибрид: двигатель внутреннего сгорания есть — масло и фильтры нужны" };
  }
  if (/^BMW$/i.test(make) && /^I8\b/i.test(model)) {
    return { powertrain: "hybrid", reason: "BMW i8 — подзаряжаемый гибрид с ДВС" };
  }
  if (/^VOLVO$/i.test(make) && /RECHARGE\s+T\d/i.test(text)) {
    return { powertrain: "hybrid", reason: "Volvo Recharge T-серии — подзаряжаемый гибрид" };
  }

  // 2. Явное топливо от декодера/каталога.
  if (/^electric$/i.test(fuel) || (/electric/i.test(fuel) && !/petrol|gasoline|diesel|hybrid/i.test(fuel))) {
    return { powertrain: "electric", reason: "Тип топлива по данным источника: электрический" };
  }
  if (/diesel|gasoline|petrol|бензин|дизел/i.test(fuel)) {
    return { powertrain: "ice", reason: "Тип топлива по данным источника: ДВС" };
  }

  // 3. Электро-маркеры в имени модификации/модели.
  if (ELECTRIC_MARKERS.test(text)) {
    return { powertrain: "electric", reason: `Электромобиль по обозначению модификации: ${trim || model}` };
  }

  // 4. Известные чисто электрические модели марки.
  const known = ELECTRIC_MODELS.find(([makePattern, modelPattern]) => makePattern.test(make) && modelPattern.test(model));
  if (known) {
    return { powertrain: "electric", reason: `${make} ${model} выпускается только как электромобиль` };
  }

  // 5. Признаки ДВС: объём двигателя или код мотора.
  const displacement = Number(signals.engineDisplacementCc);
  if (Number.isFinite(displacement) && displacement >= 500) {
    return { powertrain: "ice", reason: "Указан объём двигателя внутреннего сгорания" };
  }
  if ((signals.engineCode ?? "").trim().length >= 3) {
    return { powertrain: "ice", reason: "Указан код двигателя внутреннего сгорания" };
  }
  return { powertrain: "unknown", reason: "Тип силовой установки не определён" };
}

export const ELECTRIC_SERVICE_NOTE = "Электромобиль: моторного масла, масляного и воздушного фильтров двигателя нет — обслуживается салонный фильтр (и по регламенту дилера: масло редуктора, тормозная жидкость, охлаждение батареи)";
