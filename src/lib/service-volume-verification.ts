export type ParsedServiceCapacity = {
  minimumMl: number;
  maximumMl: number;
  exactServiceFill: boolean;
  /**
   * Источник назвал полную или сухую заправку. При обычной замене входит
   * меньше — снизу такой объём ничем не ограничен.
   */
  dryOrTotalFill: boolean;
};

export type ServiceVolumeVerification = {
  serverCapacityMl: number | null;
  serverCapacityRangeMl: [number, number] | null;
  volumeVerified: boolean;
  /**
   * Введённый норматив расходится со сверенной ёмкостью больше, чем на рабочий
   * допуск. Это уже не «неточность источника», а промах разрядом: такой заказ
   * нельзя оформлять молча.
   */
  capacityConflict: boolean;
  warning: string | null;
};

const UNIT = "(?:мл|ml|millilit(?:er|re)s?|л|l|ltr|lt|lit(?:er|re)s?)";

/**
 * Допуск на отклонение факта от норматива: десятая часть объёма, но не меньше
 * 300 мл — на мелких объёмах процент вырождается в неразличимые граммы.
 */
export function serviceVolumeToleranceMl(referenceVolumeMl: number) {
  return Math.max(Math.round(referenceVolumeMl * 0.1), 300);
}

function toMilliliters(value: string, unit: string) {
  const amount = Number(value.replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return /^(?:мл|ml|milli)/i.test(unit) ? Math.round(amount) : Math.round(amount * 1000);
}

/**
 * «4.2 л с фильтром (3.9 л без фильтра)» — это не диапазон, а два разных
 * ответа на два разных вопроса. При замене масла фильтр меняют всегда, поэтому
 * сервисный объём здесь ровно один: тот, что с фильтром. Без этого разбора
 * каждый нормальный заказ по руководству Toyota помечался как «объём требует
 * ручной сверки» — и на фоне этой надписи настоящая ошибка (20 л вместо 5,3 л)
 * выглядела точно так же.
 */
function withFilterCapacityMl(normalized: string) {
  const match = normalized.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT})\\s*(?:с\\s+фильтром|with(?:\\s+\\w+)?\\s+filter)`, "i"));
  return match ? toMilliliters(match[1], match[2]) : 0;
}

export function parseServiceCapacity(capacity: string | undefined): ParsedServiceCapacity | null {
  if (!capacity?.trim()) return null;
  const normalized = capacity.replace(/,/g, ".").replace(/[–—]/g, "-");
  const dryOrTotalFill = /\b(?:dry|total)\b|сух|общ(?:ий|ая)\s+объ[её]м/i.test(normalized);
  const withFilterMl = withFilterCapacityMl(normalized);
  if (withFilterMl) return { minimumMl: withFilterMl, maximumMl: withFilterMl, exactServiceFill: !dryOrTotalFill, dryOrTotalFill };
  const range = normalized.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT})?\\s*(?:-|to|до)\\s*(\\d+(?:\\.\\d+)?)\\s*(${UNIT})`, "i"));
  if (range) {
    const first = toMilliliters(range[1], range[2] || range[4]);
    const second = toMilliliters(range[3], range[4]);
    if (first && second) {
      return { minimumMl: Math.min(first, second), maximumMl: Math.max(first, second), exactServiceFill: false, dryOrTotalFill };
    }
  }

  const values = [...normalized.matchAll(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT})`, "gi"))]
    .map((match) => toMilliliters(match[1], match[2]))
    .filter((value) => value > 0);
  if (!values.length) return null;
  const minimumMl = Math.min(...values);
  const maximumMl = Math.max(...values);
  return {
    minimumMl,
    maximumMl,
    exactServiceFill: minimumMl === maximumMl && !dryOrTotalFill,
    dryOrTotalFill,
  };
}

export function verifyServiceVolume(expectedVolumeMl: number, capacity: string | undefined): ServiceVolumeVerification {
  const parsed = parseServiceCapacity(capacity);
  if (!parsed) {
    return {
      serverCapacityMl: null,
      serverCapacityRangeMl: null,
      volumeVerified: false,
      capacityConflict: false,
      warning: "источник не указал проверяемый сервисный объём",
    };
  }
  if (!parsed.exactServiceFill) {
    // Точной цифры нет — объём выбирает менеджер по конкретному двигателю.
    // Но границы известны, и норматив, вылетевший за них на порядок, это уже
    // не выбор модификации, а промах разрядом.
    //
    // Снизу порог намеренно мягкий — половина от минимального объёма. Слили не
    // всё, справочник дал объём для другой модификации, у полной и сухой
    // заправки при частичной замене входит меньше: всё это рабочие случаи, и
    // жёсткая граница отбивала бы честные заказы. Промах разрядом (450 вместо
    // 4 500) кратен десяти и мимо половины не проходит.
    const belowMl = Math.round(parsed.minimumMl / 2);
    const aboveMl = parsed.maximumMl + serviceVolumeToleranceMl(parsed.maximumMl);
    return {
      serverCapacityMl: null,
      serverCapacityRangeMl: [parsed.minimumMl, parsed.maximumMl],
      volumeVerified: false,
      capacityConflict: expectedVolumeMl > aboveMl || (!parsed.dryOrTotalFill && expectedVolumeMl < belowMl),
      warning: `источник указал диапазон или полный/сухой объём ${parsed.minimumMl}-${parsed.maximumMl} мл; сервисный объём требует ручной сверки`,
    };
  }

  const serverCapacityMl = parsed.minimumMl;
  const toleranceMl = Math.max(50, Math.round(serverCapacityMl * 0.01));
  const gapMl = Math.abs(expectedVolumeMl - serverCapacityMl);
  const volumeVerified = gapMl <= toleranceMl;
  return {
    serverCapacityMl,
    serverCapacityRangeMl: null,
    volumeVerified,
    capacityConflict: gapMl > serviceVolumeToleranceMl(serverCapacityMl),
    warning: volumeVerified ? null : `введено ${expectedVolumeMl} мл, источник указывает ${serverCapacityMl} мл`,
  };
}
