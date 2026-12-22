export type RavenolMatchCandidate = {
  label: string;
  make: string;
  yearFrom: number | null;
  yearTo: number | null;
  score: number;
};

export type RavenolMatchQuery = {
  make?: string;
  model?: string;
  year?: string;
  /** VIN: по нему видно сборку СНГ, где старое поколение выпускали дольше. */
  vin?: string;
  bodyCodes?: string[];
  engineCodes?: string[];
  engineDisplacementCc?: string | number;
  enginePowerKw?: string | number;
  trim?: string;
  series?: string;
  driveType?: string;
  fuelType?: "gasoline" | "diesel";
  market?: "eu" | "rus" | "usa" | "mex" | "asia";
};

const words = (value: string) => value.toUpperCase().replace(/[^A-ZА-ЯЁ0-9]+/g, " ").trim().split(/\s+/).filter((item) => item.length > 1);
const compact = (value: string) => value.toUpperCase().replace(/[^A-ZА-ЯЁ0-9]+/g, "");

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasIdentityCode(label: string, code: string) {
  const compactCode = (code.toUpperCase().match(/[A-ZА-ЯЁ0-9]+/g) ?? []).join("");
  if (compactCode.length < 2) return false;
  // Catalogues write the same identity both as 1ZZFE and 1ZZ-FE (or W204 / W 204).
  // Permit separators inside the code, but retain token boundaries so a short body
  // code such as BR cannot accidentally match the word BRILLIANCE.
  const pattern = [...compactCode].map(escapeRegExp).join("[^A-ZА-ЯЁ0-9]*");
  return new RegExp(`(^|[^A-ZА-ЯЁ0-9])${pattern}(?=$|[^A-ZА-ЯЁ0-9])`, "i").test(label);
}

function parseEngineLabel(label: string) {
  const displacementCc = [
    ...[...label.matchAll(/(?:^|[^0-9])(\d{1,2}[.,]\d{1,2})(?!\d)/g)]
      .map((match) => Number(match[1].replace(",", ".")) * 1000),
    ...[...label.matchAll(/(?:^|[^0-9])(\d{3,5})\s*(?:CC|CM3|CM³)\b/gi)]
      .map((match) => Number(match[1])),
  ].filter((value) => Number.isFinite(value) && value >= 500 && value <= 10_000);

  let fuel: "gasoline" | "diesel" | undefined;
  if (/\b(?:DIESEL|TDI|CDI|CRDI|DCI|HDI|TDCI|D-4D|ECOBLUE|DURATORQ|BLUEHDI|SKYACTIV-?D)\b|\b(?:SDRIVE|XDRIVE|M)?\d{2,3}D\b|\b\d{1,2}[.,]\d{1,2}\s*D\b/i.test(label)) fuel = "diesel";
  else if (/\b(?:PETROL|GASOLINE|TSI|TFSI|T-?GDI|GDI|MPI|DURATEC|ECOBOOST|TCE|VTI|MULTIAIR|SKYACTIV-?G|T-?JET)\b|\b(?:SDRIVE|XDRIVE)?\d{2,3}I\b|\b\d{1,2}[.,]\d{1,2}\s*I\b/i.test(label)) fuel = "gasoline";

  return { displacementCc, fuel };
}

/** Публичная проверка «в лейбле кандидата упомянут этот объём» — для диагностики. */
export function labelMatchesDisplacement(label: string, requestedCc: string | number | undefined) {
  return matchesDisplacement(label, requestedCc);
}

function matchesDisplacement(label: string, requestedCc: string | number | undefined) {
  const expectedCc = Number(requestedCc);
  // Number(undefined) = NaN проскакивает сравнения — объём «неизвестен»
  // не должен превращаться в штраф несовпадения каждому кандидату.
  if (!Number.isFinite(expectedCc) || expectedCc < 500 || expectedCc > 10_000) return false;
  return parseEngineLabel(label).displacementCc.some((candidateCc) => {
    const toleranceCc = Math.max(50, expectedCc * 0.03);
    return Math.abs(candidateCc - expectedCc) <= toleranceCc;
  });
}

export function displacementEvidence(label: string, requestedCc: string | number | undefined) {
  const expectedCc = Number(requestedCc);
  if (!Number.isFinite(expectedCc) || expectedCc < 500 || expectedCc > 10_000) return "unknown" as const;
  const offered = parseEngineLabel(label).displacementCc;
  if (!offered.length) return "unknown" as const;
  return matchesDisplacement(label, requestedCc) ? "match" as const : "mismatch" as const;
}

function driveFamily(value: string) {
  if (/SDRIVE/i.test(value)) return "sdrive";
  if (/XDRIVE/i.test(value)) return "xdrive";
  if (/ALL[- ]?WHEEL|\bAWD\b|\b4WD\b|\b4X4\b/i.test(value)) return "awd";
  if (/REAR[- ]?WHEEL|\bRWD\b|\b4X2\b/i.test(value)) return "rwd";
  if (/FRONT[- ]?WHEEL|\bFWD\b/i.test(value)) return "fwd";
  return "";
}

function sameDriveFamily(requested: string, offered: string) {
  if (requested === offered) return true;
  return (requested === "rwd" && offered === "sdrive")
    || (requested === "sdrive" && offered === "rwd")
    || (requested === "awd" && offered === "xdrive")
    || (requested === "xdrive" && offered === "awd");
}

export function scoreRavenolCandidate(candidate: RavenolMatchCandidate, query: RavenolMatchQuery) {
  let score = 0;
  const haystack = candidate.label.toUpperCase();
  const compactHaystack = compact(candidate.label);
  const year = Number(query.year);
  if (year && candidate.yearFrom && candidate.yearTo) {
    if (year >= candidate.yearFrom && year <= candidate.yearTo) {
      score += 120;
      if (candidate.yearFrom === year && candidate.yearTo === year) score += 45;
    } else {
      // Модельный год может расходиться с календарным на ±1, но дальше —
      // другое поколение: Camaro 5.7L (1973-1981) не должен набирать баллы
      // по объёму при запросе 2013 года.
      const distance = year < candidate.yearFrom ? candidate.yearFrom - year : year - candidate.yearTo;
      score -= distance <= 1 ? 100 : 1000;
    }
  }
  for (const word of words(query.make ?? "")) if (haystack.includes(word)) score += 8;
  for (const word of words(query.model ?? "")) if (haystack.includes(word)) score += 12;
  // Якорь модели: если НИ ОДИН токен запрошенной модели не встречается в
  // лейбле (включая односимвольные «3»/«6», которые words() отбрасывает),
  // это другая модель — совпавший объём не должен перетягивать Mazda «3»
  // на кандидатов Mazda 6. Объёмы моторов и kW вычищаются, чтобы «2.0» не
  // давал ложный токен «2».
  const modelTokens = (query.model ?? "").toUpperCase().replace(/[^A-ZА-ЯЁ0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (modelTokens.length) {
    const anchorHaystack = candidate.label.toUpperCase()
      .replace(/\d+[.,]\d+/g, " ")
      .replace(/\(\s*\d{2,3}\s*KW\s*\)/g, " ");
    const anchorTokens = new Set(anchorHaystack.replace(/[^A-ZА-ЯЁ0-9]+/g, " ").trim().split(/\s+/).filter(Boolean));
    const compactLabel = compact(candidate.label);
    const compactModel = compact(query.model ?? "");
    const anchored = modelTokens.some((token) => anchorTokens.has(token))
      // Слитное написание («100NX» против «100 NX») — только для имён от
      // 3 символов: короткие «2»/«X5» находятся в годах и кодах случайно.
      || (compactModel.length >= 3 && compactLabel.includes(compactModel));
    if (!anchored) score -= 800;
  }
  for (const code of [...(query.bodyCodes ?? []), ...(query.engineCodes ?? [])]) if (code && hasIdentityCode(candidate.label, code)) score += 90;

  const trim = compact(query.trim ?? "");
  if (trim.length >= 3) {
    if (compactHaystack.includes(trim)) score += 360;
    else {
      const requestedDrive = driveFamily(query.trim ?? "");
      const offeredDrive = driveFamily(candidate.label);
      if (requestedDrive && offeredDrive && !sameDriveFamily(requestedDrive, offeredDrive)) score -= 260;
    }
  }
  const series = compact(query.series ?? "");
  if (series.length >= 2 && compactHaystack.includes(series)) score += 150;

  const requestedDrive = driveFamily(query.driveType ?? query.trim ?? "");
  const offeredDrive = driveFamily(candidate.label);
  if (requestedDrive && offeredDrive) score += sameDriveFamily(requestedDrive, offeredDrive) ? 160 : -260;

  const displacement = displacementEvidence(candidate.label, query.engineDisplacementCc);
  if (displacement === "match") score += 130;
  // An explicitly stated engine size is stronger than a nearby power figure.
  // Without this veto a 1.2 TSI 77 kW could outrank a 1.6 75 kW registration.
  else if (displacement === "mismatch") score -= 320;

  const powerKw = Number(query.enginePowerKw);
  const offeredPowers = [...candidate.label.matchAll(/\((\d{2,3})\s*kW\)/gi)].map((match) => Number(match[1]));
  if (powerKw > 0 && offeredPowers.length) {
    const difference = Math.min(...offeredPowers.map((value) => Math.abs(value - powerKw)));
    if (difference <= 5) score += 190;
    else if (difference <= 12) score += 80;
    else if (difference >= Math.max(20, powerKw * 0.15)) score -= 110;
  }

  const offeredFuel = parseEngineLabel(candidate.label).fuel;
  if (query.fuelType && offeredFuel) score += query.fuelType === offeredFuel ? 140 : -400;
  if (query.fuelType === "gasoline" && /MULTIFUEL|E85|CNG/i.test(candidate.label)) score -= 120;

  if (query.market === "rus") {
    if (/\(EU\)/i.test(candidate.make)) score += 70;
    if (/FAW|SHANGHAI|BRA|MEX|USA|CAN/i.test(candidate.make)) score -= 260;
  }
  if (query.market === "usa") {
    if (/\b(?:USA|CAN)\b/i.test(candidate.make)) score += 110;
    else if (/\(EU|RUS|MEX|BRA|CHN|JPN\)/i.test(candidate.make)) score -= 25;
  }
  if (/\((EU|RUS)\)/i.test(candidate.make)) score += 8;
  return score;
}

function strongEvidence(candidate: { label?: string }, query: RavenolMatchQuery) {
  const label = candidate.label ?? "";
  const compactLabel = compact(label);
  const exactCode = [...(query.bodyCodes ?? []), ...(query.engineCodes ?? [])]
    .some((code) => code && hasIdentityCode(label, code));
  let count = 0;
  const trim = compact(query.trim ?? "");
  if (trim.length >= 3 && compactLabel.includes(trim)) count += 1;
  const series = compact(query.series ?? "");
  if (series.length >= 2 && compactLabel.includes(series)) count += 1;
  if (matchesDisplacement(label, query.engineDisplacementCc)) count += 1;
  const powerKw = Number(query.enginePowerKw);
  const powers = [...label.matchAll(/\((\d{2,3})\s*kW\)/gi)].map((match) => Number(match[1]));
  if (powerKw > 0 && powers.some((power) => Math.abs(power - powerKw) <= 12)) count += 1;
  const requestedDrive = driveFamily(query.driveType ?? query.trim ?? "");
  const offeredDrive = driveFamily(label);
  if (requestedDrive && offeredDrive && sameDriveFamily(requestedDrive, offeredDrive)) count += 1;
  const offeredFuel = parseEngineLabel(label).fuel;
  if (query.fuelType && offeredFuel && query.fuelType === offeredFuel) count += 1;
  return { exactCode, count };
}

export function canAutoSelectRavenol(
  candidates: Array<{ score: number; label?: string; yearFrom?: number | null; yearTo?: number | null }>,
  query: RavenolMatchQuery = {},
) {
  const top = candidates[0];
  const next = candidates[1];
  if (!top || top.score < 100) return false;
  const requestedYear = Number(query.year);
  // Без года выпуска авто-выбор запрещён: поколения делят имя модели, а
  // совпадение объёма может увести в классику полувековой давности.
  if (!requestedYear) return false;
  // A strong engine/trim similarity is not enough when the catalogue row has
  // no verifiable production interval. Generations often share model names
  // while requiring different fluids and capacities.
  if (!top.yearFrom || !top.yearTo) return false;
  if (requestedYear < top.yearFrom || requestedYear > top.yearTo) return false;
  const evidence = strongEvidence(top, query);
  if (displacementEvidence(top.label ?? "", query.engineDisplacementCc) === "mismatch") return false;
  if (!evidence.exactCode && evidence.count < 2) return false;
  if (!next || top.score - next.score >= 30) return true;
  const trim = compact(query.trim ?? "");
  return trim.length >= 3
    && compact(top.label ?? "").includes(trim)
    && compact(next.label ?? "").includes(trim);
}

/**
 * Отсев модификаций, которые противоречат уже введённым данным.
 *
 * Каталог отвечает на «Toyota Corolla» списком из семидесяти с лишним строк —
 * все поколения с 1966 года и все моторы. Менеджер при этом уже написал год и
 * объём, то есть сам список ему не нужен: нужна одна строка. Раньше эти данные
 * работали только на сортировку, и подходящий вариант стоял первым среди
 * семидесяти — выбирать всё равно приходилось глазами, на каждой машине.
 *
 * Здесь те же данные работают на отсев: строка, чей интервал выпуска не
 * покрывает год, или чей объём прямо другой, до менеджера не доходит.
 * Модификации без указанного объёма (в лейбле его просто нет) остаются —
 * отсутствие данных не повод прятать вариант.
 *
 * Если после отсева не осталось ничего, возвращается исходный список: пустой
 * экран хуже длинного, а расхождение с годом бывает и в самом каталоге.
 */
/**
 * Мощность из лейбла модификации: «Corolla 1.6 VVT-i (90 kW)», «(132 hp)».
 * Возвращает киловатты; лошадиные силы переводятся (1 л.с. = 0.7355 кВт).
 */
function labelPowerKw(label: string): number[] {
  const kw = [...label.matchAll(/(\d{2,4})\s*(?:kw|кВт)\b/gi)].map((match) => Number(match[1]));
  const hp = [...label.matchAll(/(\d{2,4})\s*(?:hp|ps|л\.?с\.?)\b/gi)].map((match) => Math.round(Number(match[1]) * 0.7355));
  return [...kw, ...hp].filter((value) => Number.isFinite(value) && value >= 20 && value <= 1200);
}

/**
 * Мощность отличает соседние строки одного объёма: у Corolla 1.6 это 90 и
 * 97 кВт — разные модификации с разным маслом.
 */
function powerEvidence(label: string, requestedKw: string | number | undefined) {
  const expected = Number(requestedKw);
  if (!Number.isFinite(expected) || expected < 20 || expected > 1200) return "unknown" as const;
  const offered = labelPowerKw(label);
  if (!offered.length) return "unknown" as const;
  // Допуск узкий: мощность менеджер берёт из техпаспорта, а соседние версии
  // одного объёма различаются как раз на 7-10 кВт (Corolla 1.6: 90 и 97 кВт).
  // Запас 6 % закрывает перевод из лошадиных сил и разницу нетто/брутто.
  return offered.some((value) => Math.abs(value - expected) <= Math.max(4, expected * 0.06))
    ? "match" as const
    : "mismatch" as const;
}

export type RavenolNarrowResult<T> = {
  /** Что показывать менеджеру. */
  candidates: T[];
  /** Сколько строк убрал год. */
  droppedByYear: number;
  /** Сколько строк убрал объём двигателя. */
  droppedByDisplacement: number;
  /** Сколько строк убрала мощность. */
  droppedByPower: number;
  /** Отсев действительно сработал (иначе показан исходный список). */
  narrowed: boolean;
  /**
   * Объём из документа не совпал ни с одной строкой, у которой объём указан:
   * такого мотора в каталоге нет. Список пуст намеренно — выбирать «ближайший»
   * нельзя (Monza 1.5 L2B при строках 1.0/1.3/1.8/2.0 получала 1.0T и его объём заливки).
   */
  noEngineMatch: boolean;
  /** Какие объёмы у модели в каталоге есть (для подсказки менеджеру), л. */
  offeredDisplacements: string[];
};

/**
 * Сборка в России и СНГ по первым знакам VIN.
 *
 * Стандарт отдаёт странам блоки: X3–X0 и XS–XW — Россия (сюда же «Автотор»
 * X4X, АвтоВАЗ XTA, VW Калуга XW8, UzAuto XWB), Z3–Z0 — тоже Россия (Nissan
 * Z8N, Hyundai Z94), Y3–Y0 — Беларусь и Украина. Для таких машин каталожные
 * годы европейского поколения не указ: старую платформу собирали ещё
 * несколько лет — Sportage первого поколения в Калининграде до 2006-го при
 * европейском 2003-м.
 */
export function isCisAssembledVin(vin: string | undefined | null): boolean {
  const code = String(vin ?? "").trim().toUpperCase();
  if (code.length < 3) return false;
  const first = code[0];
  const second = code[1];
  if (first === "X") return /[S-W0-9]/.test(second);
  if (first === "Z") return /[0-9]/.test(second);
  if (first === "Y") return /[0-9]/.test(second);
  return false;
}

/** На сколько лет старое поколение могло пережить каталожный интервал. */
const CIS_LATE_YEARS = 3;

export function narrowRavenolCandidates<T extends { label?: string; yearFrom?: number | null; yearTo?: number | null }>(
  candidates: T[],
  query: RavenolMatchQuery = {},
): RavenolNarrowResult<T> {
  const requestedYear = Number(query.year);
  const hasYear = Number.isFinite(requestedYear) && requestedYear >= 1950 && requestedYear <= 2100;
  const lateYears = isCisAssembledVin(query.vin) ? CIS_LATE_YEARS : 0;
  let droppedByYear = 0;
  let droppedByDisplacement = 0;
  let droppedByPower = 0;

  const kept = candidates.filter((candidate) => {
    // Год: отсеиваем только строки с известным интервалом выпуска. У строки
    // без дат поколение неизвестно, и молча её прятать нельзя.
    if (hasYear && candidate.yearFrom && candidate.yearTo
      && (requestedYear < candidate.yearFrom || requestedYear > candidate.yearTo + lateYears)) {
      droppedByYear += 1;
      return false;
    }
    if (displacementEvidence(candidate.label ?? "", query.engineDisplacementCc) === "mismatch") {
      droppedByDisplacement += 1;
      return false;
    }
    if (powerEvidence(candidate.label ?? "", query.enginePowerKw) === "mismatch") {
      droppedByPower += 1;
      return false;
    }
    return true;
  });

  // Объём назван, у каждой строки с объёмом он другой — мотора в каталоге нет.
  // Раньше такой отсев «не срабатывал» и список показывался целиком, а ИИ
  // выбирал из него ближайшую строку и придумывал ей объяснение.
  const withDisplacement = candidates.filter((candidate) => displacementEvidence(candidate.label ?? "", query.engineDisplacementCc) !== "unknown");
  const noEngineMatch = withDisplacement.length > 0 && withDisplacement.length === candidates.length
    && withDisplacement.every((candidate) => displacementEvidence(candidate.label ?? "", query.engineDisplacementCc) === "mismatch");
  const offeredDisplacements = [...new Set(candidates.flatMap((candidate) => parseEngineLabel(candidate.label ?? "").displacementCc.map((cc) => (cc / 1000).toLocaleString("ru-KZ", { minimumFractionDigits: 1, maximumFractionDigits: 1 }))))].sort();
  if (noEngineMatch) {
    return { candidates: [], droppedByYear, droppedByDisplacement: withDisplacement.length, droppedByPower: 0, narrowed: true, noEngineMatch: true, offeredDisplacements };
  }
  if (!kept.length || kept.length === candidates.length) {
    return { candidates, droppedByYear: 0, droppedByDisplacement: 0, droppedByPower: 0, narrowed: false, noEngineMatch: false, offeredDisplacements };
  }
  return { candidates: kept, droppedByYear, droppedByDisplacement, droppedByPower, narrowed: true, noEngineMatch: false, offeredDisplacements };
}
