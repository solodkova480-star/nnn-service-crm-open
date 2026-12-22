import { resolveBrand } from "./brand-registry.ts";
import { parseDetailDisplacementCc, parseDetailFuel } from "./engine-detail-parse.ts";

/**
 * Выбор машины в подборщике RAVENOL → поля стойки. Подборщик теперь главный
 * способ завести новую машину («как на podbor.ravenol.ru»), поэтому из его
 * ответа стойка берёт марку, модель, объём и код мотора.
 *
 * Правила (владелец): ничего не выдумывать. Год выпуска у модификации — это
 * диапазон («2011 - 2018»), а не год этой машины, поэтому в поле «Год» он не
 * пишется, а показывается подсказкой. Объём — только в пустое поле: цифру из
 * техпаспорта подборщик не перебивает.
 *
 * Файл без JSX и браузерных глобалов — его гоняют node-тесты.
 */

/** Откуда берутся поля: ответ action=type плюс строка таблицы, если выбирали из неё. */
export type PodborPickSource = {
  /** «Toyota», «ВАЗ», «GWM Tank». */
  brand: string;
  /** «Camry, XV50 / XV55». */
  model: string;
  /** «Camry 2.5 16V 2WD (2AR-FE/5AR-FE) (ASV50/ASV50L/ASV50R)». */
  type: string;
  /** «2011 - 2018», «2020 - по н.в.». */
  years: string;
  engineCodes: readonly string[];
  bodyCodes?: readonly string[];
};

export type PodborVehicleFields = {
  /** Наше написание марки (реестр марок): «ВАЗ» → «Lada», «GWM Tank» → «Tank». */
  make: string;
  /** Модель без поколения и годов: «Camry, XV50 / XV55» → «Camry». */
  model: string;
  /** см³ из названия типа («2.5» → «2500»); "" — объёма в названии нет. */
  engineDisplacementCc: string;
  /** Первый код мотора модификации: «2AR-FE». */
  engineCode: string;
  bodyCodes: string[];
  fuelType: "gasoline" | "diesel" | undefined;
  /** Годы выпуска модификации — только подсказка, в поле «Год» не идут. */
  years: string;
};

const collapse = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const compact = (value: unknown) => String(value ?? "").toLowerCase().replace(/ё/g, "е").replace(/[^a-z0-9а-я]+/g, "");

/**
 * Марка в нашем написании. Подбор фильтров, дубли машин и отчёты сравнивают
 * марку строкой — «ВАЗ» из RAVENOL и «Lada» в карточке были бы двумя марками.
 * Неизвестную реестру марку оставляем как у RAVENOL: подбор попробует её так.
 */
export function podborMake(name: string): string {
  const cleaned = collapse(name);
  return resolveBrand(cleaned)?.make ?? cleaned;
}

/** «(2011 - 2018)», «2020 - по н.в.», «2004 -» — годы в названии модели не нужны. */
const YEARS_IN_NAME = /\(\s*(?:19|20)\d{2}[^)]*\)|(?:19|20)\d{2}\s*-\s*(?:(?:19|20)\d{2}|по\s*н\.?\s*в\.?)?/gi;

/**
 * Модель в том виде, в каком её пишут у нас: без поколения и годов.
 * «Camry, XV50 / XV55» → «Camry», «X5, E53» → «X5». Если у RAVENOL в одном
 * поколении две модели через «/» («X70 Pro / X70 Plus»), берём ту, что
 * названа в типе модификации, — иначе первую.
 */
export function podborModel(modelName: string, typeName = ""): string {
  const withoutYears = collapse(String(modelName ?? "").replace(YEARS_IN_NAME, " "));
  // После запятой у RAVENOL — поколение и кузов: «Camry, XV50 / XV55».
  const base = withoutYears.split(",")[0] ?? "";
  const variants = base.split("/").map(collapse).filter(Boolean);
  if (variants.length <= 1) return variants[0] ?? "";
  const type = compact(typeName);
  const named = [...variants]
    .sort((left, right) => compact(right).length - compact(left).length)
    .find((variant) => compact(variant).length >= 2 && type.includes(compact(variant)));
  return named ?? variants[0];
}

export function podborPickFields(source: PodborPickSource): PodborVehicleFields {
  const engineCode = collapse(source.engineCodes.find((code) => collapse(code)) ?? "");
  const type = collapse(source.type);
  return {
    make: podborMake(source.brand),
    model: podborModel(source.model, type),
    engineDisplacementCc: parseDetailDisplacementCc(type, engineCode),
    engineCode,
    bodyCodes: [...new Set((source.bodyCodes ?? []).map(collapse).filter(Boolean))],
    fuelType: parseDetailFuel(type, engineCode) ?? undefined,
    years: collapse(source.years),
  };
}

type VehicleFormFields = { make: string; model: string; year: string; engineDisplacementCc: string };

/**
 * Стоит ли в поле объёма цифра, которую вписал сам подборщик прошлым выбором.
 * Человек или техпаспорт её с тех пор не меняли — значит, она про прежнюю
 * модификацию, и при смене машины её можно заменить или снять.
 */
export function podborOwnsDisplacement(currentCc: string | null | undefined, filledCc: string | null | undefined): boolean {
  const filled = String(filledCc ?? "").trim();
  return Boolean(filled) && String(currentCc ?? "").trim() === filled;
}

/**
 * Что меняется в форме НОВОЙ машины после выбора в подборщике. Марку и модель
 * менеджер выбрал сам — они ставятся; год остаётся как был (пусто — значит
 * пусто); объём — в пустое поле или поверх цифры, которую подборщик вписал
 * прошлым выбором (filledCc). Без второго условия быстрая смена модификации
 * (Camry 2.5 → Corolla 1.6) оставляла в форме 2500 см³ рядом с мотором 1ZR-FE,
 * и подбор фильтров уходил с противоречивыми данными. Цифру из техпаспорта
 * или вписанную рукой подборщик по-прежнему не трогает.
 */
export function podborFormPatch(current: VehicleFormFields, fields: PodborVehicleFields, filledCc?: string | null): VehicleFormFields {
  const typed = String(current.engineDisplacementCc ?? "").trim();
  return {
    make: fields.make || current.make,
    model: fields.model || current.model,
    year: current.year,
    engineDisplacementCc: !typed || podborOwnsDisplacement(typed, filledCc) ? fields.engineDisplacementCc : current.engineDisplacementCc,
  };
}

/**
 * Какой объём подборщик вписал этим выбором (те же условия, что в
 * podborFormPatch): он и считается «своим» при следующем выборе или смене
 * модели. "" — поле заполнил не подборщик или ему нечего было вписать.
 */
export function podborFilledCc(current: Pick<VehicleFormFields, "engineDisplacementCc">, fields: Pick<PodborVehicleFields, "engineDisplacementCc">, filledCc?: string | null): string {
  const typed = String(current.engineDisplacementCc ?? "").trim();
  return !typed || podborOwnsDisplacement(typed, filledCc) ? String(fields.engineDisplacementCc ?? "").trim() : "";
}

/**
 * Ключ «марка|модель» выбранной в подборщике машины — в нашем написании и без
 * поколения. По нему стойка узнаёт, что техпаспорт или VIN принесли другую
 * машину. null — марки или модели нет.
 */
export function podborVehicleKey(make: string | null | undefined, model: string | null | undefined): string | null {
  const brand = compact(podborMake(String(make ?? "")));
  const name = compact(podborModel(String(model ?? "")));
  return brand.length >= 2 && name.length >= 1 ? `${brand}|${name}` : null;
}

/**
 * Та же ли машина, что выбрана в подборщике. Марка — строго, модель — с
 * запасом на хвост: «Camry» из подборщика и «Camry Hybrid» у декодера VIN —
 * одна машина, «Corolla» — уже другая. null — сравнивать не с чем: карточку
 * тогда не снимаем, решение за человеком.
 */
export function samePodborVehicle(pickedKey: string | null | undefined, make: string | null | undefined, model: string | null | undefined): boolean | null {
  const other = podborVehicleKey(make, model);
  if (!pickedKey || !other) return null;
  const [pickedBrand, pickedModel = ""] = pickedKey.split("|");
  const [otherBrand, otherModel = ""] = other.split("|");
  if (pickedBrand !== otherBrand) return false;
  return pickedModel === otherModel || pickedModel.startsWith(otherModel) || otherModel.startsWith(pickedModel);
}

export type PodborYears = { from: number; to: number | null };

/** «2011 - 2018» → {2011, 2018}; «2020 - по н.в.», «2004 -» → {2020, null}; мусор → null. */
export function podborYearsRange(years: string | null | undefined): PodborYears | null {
  const found = [...String(years ?? "").matchAll(/(?:19|20)\d{2}/g)].map((match) => Number(match[0]));
  if (!found.length) return null;
  const from = found[0];
  const to = found.length > 1 && found[1] >= from ? found[1] : null;
  return { from, to };
}

/** Попадает ли год в выпуск модификации; null — что-то из двух неизвестно. */
export function yearFitsPodborYears(year: string | number | null | undefined, years: string | null | undefined): boolean | null {
  const value = Number(String(year ?? "").trim());
  const range = podborYearsRange(years);
  if (!range || !Number.isInteger(value) || value < 1900) return null;
  return value >= range.from && (range.to === null || value <= range.to);
}

/**
 * Год для ЗАПРОСА подбора фильтров, не для формы. Подбор без VIN без года не
 * работает, а год машины менеджер может вписать позже: тогда фильтры ищутся
 * по началу выпуска выбранной модификации — это та же машина. В поле «Год»
 * эта цифра не попадает.
 */
export function podborLookupYear(formYear: string, years: string | null | undefined): string {
  const typed = String(formYear ?? "").trim();
  if (/^\d{4}$/.test(typed)) return typed;
  const range = podborYearsRange(years);
  return range ? String(range.from) : "";
}

/** «Toyota Camry, XV50 / XV55 · Camry 2.5 16V 2WD (2AR-FE/5AR-FE)» — для заметок стойки. */
export function podborPickLabel(source: Pick<PodborPickSource, "brand" | "model" | "type">): string {
  const head = [collapse(source.brand), collapse(source.model)].filter(Boolean).join(" ");
  return [head, collapse(source.type)].filter(Boolean).join(" · ");
}

/** «2011 - 2018» → «2011–2018», «2020 - по н.в.» → «с 2020»: подсказка в пустом поле «Год». */
export function podborYearsPlaceholder(years: string | null | undefined): string {
  const range = podborYearsRange(years);
  if (!range) return "";
  return range.to === null ? `с ${range.from}` : range.to === range.from ? String(range.from) : `${range.from}–${range.to}`;
}
