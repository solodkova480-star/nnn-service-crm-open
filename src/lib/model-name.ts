/**
 * Каталожные имена моделей (SCT/TecDoc) несут кузовные и поколенческие
 * суффиксы: «FOCUS IV Saloon», «E-CLASS T-Model», «GRAND CARAVAN Mini
 * Passenger Van». Справочники масла (RAVENOL, Olyslager) знают те же машины
 * под короткими именами («Focus», «E-class»), поэтому при пустом результате
 * поиск повторяется с упрощённым именем.
 */

const PHRASE_SUFFIXES = [
  /\bSTATION\s+WAGON\b/gi,
  /\bMINI\s+PASSENGER\s+VAN\b/gi,
  /\bSPORT\s+TURISMO\b/gi,
  /\bGRAN\s+TURISMO\b/gi,
  /\bCLOSED\s+OFF-?ROAD\s+VEHICLE\b/gi,
  /\bOPEN\s+OFF-?ROAD\s+VEHICLE\b/gi,
  /\bPLATFORM\s*\/?\s*CHASSIS\b/gi,
  /\bGRAND\s+SPORT\b/gi,
  /\bSPORTS?\s+TOURER\b/gi,
  /\bCOUNTRY\s+TOURER\b/gi,
  /\bBOX\s+BODY\b/gi,
];

const BODY_STYLE_WORDS = new Set([
  "SALOON", "SEDAN", "HATCHBACK", "LIFTBACK", "FASTBACK", "NOTCHBACK",
  "ESTATE", "KOMBI", "BREAK", "TOURER", "T-MODEL", "T-MODELL",
  "VAN", "BUS", "MPV", "MINIVAN", "PICKUP",
  "CONVERTIBLE", "CONVERTIBE", "CABRIOLET", "CABRIO", "ROADSTER", "TARGA",
  "COUPE", "COUPÉ", "SUV", "CROSSOVER",
  "OFF-ROAD", "OFFROAD", "VEHICLE", "SERIES",
  "TOUR", "LIFE", "CARGO", "COMBI", "FURGON", "HATCH", "WAGON", "TOURING",
]);

// Буквенные поколения Opel/Vauxhall («Combo D Tour», «Corsa E», «Astra J»,
// «Insignia B») — вторым словом одна буква A–K; справочники зовут модель
// без неё. Первое слово не трогается: Mercedes «E 200», BMW «X5».
const GENERATION_LETTER = /^[A-K]$/i;

// Голое «MK» — имя модели (Geely MK), поколение — только с номером (Mk2).
const GENERATION_WORD = /^(?:I|II|III|IV|V|VI|VII|VIII|IX|X|MK\d{1,2})$/i;

/**
 * «FOCUS IV Saloon» → «FOCUS». Возвращает "" когда упрощать нечего —
 * вызывающий код тогда не делает повторный поиск.
 */
export function simplifyVehicleModelName(model: string): string {
  let value = (model ?? "").trim();
  if (!value) return "";
  // «Ruiying / Rein», «Cabriolet/Speedster» — берётся первая альтернатива.
  value = value.split("/")[0];
  value = value.replace(/\([^)]*\)/g, " ");
  for (const phrase of PHRASE_SUFFIXES) value = value.replace(phrase, " ");
  const rawWords = value.split(/\s+/).filter(Boolean);
  const words = rawWords.filter((word, index) => {
    // Первое слово — всегда имя модели, даже если совпадает с кузовным
    // (Mazda MPV, Hyundai Coupe, Mercedes Coupe W111).
    if (index > 0 && BODY_STYLE_WORDS.has(word.toUpperCase())) return false;
    // Римская цифра после Mark/Model — часть имени (Toyota Mark II, Mark X),
    // а не номер поколения.
    if (GENERATION_WORD.test(word) && !/^(MARK|MODEL)$/i.test(rawWords[index - 1] ?? "")) return false;
    if (index === 1 && GENERATION_LETTER.test(word) && !/\d/.test(rawWords[0]) && rawWords[0].length > 2) return false;
    return true;
  });
  // Хвостовой платформенный код («ALLROAD C5», «A4 Allroad B8», «Corolla E12»)
  // срезается — кузов и так передаётся отдельным полем, а справочники масла
  // зовут модель без него. Первое слово не трогается (BMW «X5» — это имя).
  if (words.length > 1 && /^[A-Z]{1,2}\d{1,3}$/i.test(words[words.length - 1]) && !/\d/.test(words[words.length - 2])) {
    words.pop();
  }
  // Паспортные суффиксы исполнения: «LS 460L» → «LS 460», «E 200 D» → «E 200»,
  // «GLE 350 D 4MATIC» → «GLE 350». Каталоги зовут модель числом без буквы.
  const DRIVE_WORD = /^(?:4MATIC|4MOTION|XDRIVE|SDRIVE|QUATTRO|AWD|4WD|2WD|FWD|RWD|BLUETEC|BLUEEFFICIENCY|CGI|CDI|TDI|TSI|TFSI|HYBRID|DM-?I|4X4)$/i;
  for (let pass = 0; pass < 3 && words.length > 1; pass += 1) {
    const last = words[words.length - 1];
    if (DRIVE_WORD.test(last)) { words.pop(); continue; }
    if (/^\d{2,4}[A-Z]{1,2}$/i.test(last)) { words[words.length - 1] = last.replace(/[A-Z]+$/i, ""); break; }
    if (words.length > 2 && /^[A-Z]{1,2}$/i.test(last) && /^\d{2,4}$/.test(words[words.length - 2])) { words.pop(); continue; }
    break;
  }
  const result = words.join(" ").trim();
  if (!result || result.toUpperCase() === (model ?? "").trim().toUpperCase()) return "";
  return result;
}

/**
 * TecDoc-каталог SCT мешает мотоциклы в легковую категорию у Suzuki, Honda
 * и BMW. Явные мото-линейки скрываются из каскада выбора модели.
 */
const MOTO_MODEL_PATTERNS: Array<[RegExp, RegExp]> = [
  // Suzuki: TecDoc заводит мото-линейки голыми индексами («DL», «GS», «GZ»)
  // и именами скутеров; настоящие авто с короткими именами (Cara, Twin, X-90,
  // Cervo, Cultus, Alto) в список не входят.
  [/^SUZUKI$/i, /^(ACCESS\b|ADDRESS\b|AH$|AN$|AN\s+BURGMAN|AY$|AVENIS|B-?KING|BOULEVARD|BURGMAN|C$|CP$|DL$|DL\s?\d|DR$|DR-?Z|DR\s?\d|EPICURO|FIERO|GIXXER|GLADIUS|GN$|GN\s?\d|GR$|GS$|GSF\b|GSR\b|GSX\b|GSX-|GZ$|GZ\s?\d|HAYABUSA|HAYATE|HEAT$|INAZUMA|INTRUDER|JR$|KATANA$|KATANA\s*\(|LETS$|M$|MARAUDER|NEX$|RE\s?5$|RF$|RF\s?\d|RG$|RG\s?\d|RGV|RM-?Z|RMX|SATRIA|SHAOLIN|SIXTEEN|SKYDRIVE|SKYWAVE|SLINGSHOT|SV$|SV\s?\d|SWISH|TL$|TL\s?\d|TU$|UE$|UF$|UH$|UH\s?\d|UX$|VANVAN|V-?STROM|VL$|VS$|VX$|VZ$|YES$)/i],
  // Honda: мото и скутеры (ST1300, VF, Forza/NSS, Silver Wing/FJS, Integra/NC…).
  [/^HONDA$/i, /^(CB\b|CB[RFX]\b|CBR?\s*\(|CRF|CRM|CTX|CX$|FES$|FJS$|GL$|GL\s*\(|GOLD\s?WING|FORZA|HORNET|NC\s+INTEGRA|NES$|NPS$|NSS$|NT$|NTV$|NX$|PCX|RVF$|SES$|SH$|ST$|ST\s?11|ST\s?13|VF$|VFR|VT$|VTR|VTX|XL$|XRV|SILVER\s?WING|LEAD\b|DIO\b|WAVE\b)/i],
  // BMW Motorrad: K, R 45/R 60 и серии с индексами.
  [/^BMW$/i, /^(K$|R\s\d{2,4}\b|K\s\d{1,4}\b|S\s?1000|F\s\d{3}\b|G\s\d{3}\b|C\s\d{3}\b|C1$|CE\s?0\d|HP\d)/i],
  // Peugeot Motocycles: скутеры (Satelis, Django…); iOn/RCZ — авто.
  [/^PEUGEOT$/i, /^(SATELIS|DJANGO|KISBEE|SPEEDFIGHT|TWEET|METROPOLIS|CITYSTAR|VIVACITY|LUDIX|ELYSEO|JET\s?FORCE|GEOPOLIS|BELVILLE|PULSION|XPS)\b/i],
];

export function isMotorcycleModel(make: string, modelName: string): boolean {
  const trimmedMake = (make ?? "").trim();
  const trimmedModel = (modelName ?? "").trim();
  if (!trimmedMake || !trimmedModel) return false;
  return MOTO_MODEL_PATTERNS.some(([makePattern, modelPattern]) =>
    makePattern.test(trimmedMake) && modelPattern.test(trimmedModel));
}
