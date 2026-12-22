/**
 * Карточка машины: что менеджер видит вверху экрана после ввода VIN.
 *
 * Собирается из трёх независимых источников, и ни один из них не обязателен:
 * открытый декодер NHTSA, разбор самого номера (завод, модельная линия, год)
 * и модификация, которую опознал каталог фильтров. Раньше карточку строил
 * только декодер, а он молчит на всех VIN корейского, японского и китайского
 * внутреннего рынка — половина машин в Казахстане. Менеджер получал
 * «автомобиль не найден» на машине, которой уже подобрано масло и фильтры.
 */

/** Ответ открытого декодера NHTSA — единственный источник, который знает кузов и коробку. */
export type DecodedVehicle = {
  make: string;
  model: string;
  modelYear: string;
  engine: string;
  displacementLiters: string;
  fuelType: string;
  bodyClass: string;
  transmission: string;
  driveType: string;
  trim: string;
  series: string;
  engineDisplacementCc: string;
  enginePowerKw: string;
  enginePowerHp: string;
  engineCylinders: string;
  turbo: string;
  errorText: string;
  /** warning — данные требуют сверки с техпаспортом, а не показаний декодера. */
  decodeConfidence: "clean" | "warning";
};

/** Модификация, на которой сошёлся каталог фильтров: часто единственный, кто знает мотор. */
export type CatalogFacts = {
  engineCode?: string;
  engineVolumeCc?: number;
  powerKw?: number;
  fuelType?: "gasoline" | "diesel";
  exact: boolean;
  source: string;
} | null | undefined;

export type VehicleCardInput = {
  /** Что вернул открытый декодер; null — он промолчал или не знает этот номер. */
  decoded: DecodedVehicle | null;
  make?: string;
  model?: string;
  year?: string;
  engineDisplacementCc?: string;
  enginePowerKw?: string;
  trim?: string;
  series?: string;
  driveType?: string;
  fuelType?: string;
  catalogFacts: CatalogFacts;
};

/** «2359» → «2.4»: карточка показывает литраж, каталоги отдают кубические сантиметры. */
export function displacementCcToLitres(cc: string | number | undefined) {
  const value = Number(cc);
  return Number.isFinite(value) && value > 0 ? (Math.round(value / 100) / 10).toFixed(1) : "";
}

export function buildVehicleCard(input: VehicleCardInput): DecodedVehicle | null {
  const { decoded, catalogFacts } = input;
  if (decoded) {
    return {
      ...decoded,
      make: input.make || decoded.make,
      model: input.model || decoded.model,
      modelYear: input.year || decoded.modelYear,
      engineDisplacementCc: input.engineDisplacementCc || decoded.engineDisplacementCc,
      enginePowerKw: input.enginePowerKw || decoded.enginePowerKw,
      trim: input.trim || decoded.trim,
      series: input.series || decoded.series,
      driveType: input.driveType || decoded.driveType,
    };
  }

  // Декодер промолчал. Карточку всё равно есть из чего собрать: марка читается
  // по коду завода в первых трёх знаках, год — по десятому, а мотор с объёмом
  // и мощностью приходит от каталога фильтров, который уже нашёл модификацию.
  const displacementCc = input.engineDisplacementCc
    || (catalogFacts?.engineVolumeCc ? String(catalogFacts.engineVolumeCc) : "");
  const powerKw = input.enginePowerKw
    || (catalogFacts?.powerKw ? String(catalogFacts.powerKw) : "");
  // Пустая карточка бесполезнее отсутствующей: она занимает место и создаёт
  // впечатление, что машина опознана. Одной марки для этого мало — код завода
  // читается у любого VIN, даже набранного с ошибкой. Нужна хотя бы модель,
  // мотор, объём или год в паре с маркой.
  const enough = Boolean(input.model) || Boolean(catalogFacts?.engineCode) || Boolean(displacementCc)
    || (Boolean(input.make) && Boolean(input.year));
  if (!enough) return null;

  return {
    make: input.make || "",
    model: input.model || "",
    modelYear: input.year || "",
    engine: catalogFacts?.engineCode || "",
    displacementLiters: displacementCcToLitres(displacementCc),
    fuelType: input.fuelType || catalogFacts?.fuelType || "",
    bodyClass: "",
    transmission: "",
    driveType: input.driveType || "",
    trim: input.trim || "",
    series: input.series || "",
    engineDisplacementCc: displacementCc,
    enginePowerKw: powerKw,
    enginePowerHp: "",
    engineCylinders: "",
    turbo: "",
    errorText: "",
    // Собрано по номеру и каталогу, а не декодером: интерфейс показывает такие
    // данные как требующие сверки с техпаспортом.
    decodeConfidence: "warning",
  };
}
