import { FLUID_VOLUME_MAX_ML } from "./extra-services.ts";
import { latinizeDoubles, latinizePlate } from "./plate.ts";

/**
 * Готов ли заказ на стойке — одним списком «не хватает», а не серой кнопкой.
 *
 * Раньше кнопку оплаты держали три условия, и два из них менеджер не видел:
 * масло и литраж в список причин не входили, а подбор по каталогам и ответ
 * RAVENOL были обязательны, хотя масло выбирает сервис. Теперь здесь только
 * то, без чего сервер приёмки заказ действительно не примет: клиент, ключ
 * машины, марка с моделью, откуда данные новой машины, масло со склада и
 * литраж больше нуля. Всё остальное — подсказки, не запреты.
 */

export type IntakeScope = "engine" | "transmission" | "both" | "filters";

export type IntakeReadinessInput = {
  scope: IntakeScope;
  name: string;
  phone: string;
  make: string;
  model: string;
  vin: string;
  plate: string;
  year: string;
  mileageKm: string;
  /** Пробег выбранной машины из карточки: ниже него сервер заказ не примет. */
  savedMileageKm?: number | null;
  dailyKm: string;
  /** Новая машина без техпаспорта и без отметки «вручную» / «со слов». */
  documentBlocked: boolean;
  /** Введённый VIN или госномер совпал с машиной из карточки клиента, но она не выбрана. */
  knownVehiclePlate?: string | null;
  /** У клиента есть машины, ни одна не выбрана и новая не введена. */
  mustPickVehicle?: boolean;
  engine: { productId: number; volumeMl: number };
  transmission: { productId: number; volumeMl: number };
  currentYear?: number;
};

/** Сколько проезжает в день, когда менеджер не спросил: та же цифра, что у записи клиента СТО без заказа. */
export const DEFAULT_DAILY_KM = 40;
const DAILY_KM_MAX = 2000;
const MILEAGE_MAX_KM = 5_000_000;

const digits = (value: string) => String(value ?? "").replace(/\D/g, "");
const isWholeNumber = (value: string) => /^\d+$/.test(String(value ?? "").replace(/\s+/g, ""));

/**
 * Ключ машины так, как его проверит сервер: VIN, а без VIN — госномер.
 * Кириллические двойники приводятся к латинице, пробелы и дефисы допустимы.
 */
export function vehicleKeyProblem(vin: string, plate: string): string {
  const typedVin = String(vin ?? "").trim();
  const typedPlate = String(plate ?? "").trim();
  if (!typedVin && !typedPlate) return "VIN или госномер";
  const key = latinizeDoubles(typedVin || typedPlate);
  const compact = key.replace(/[^A-Z0-9]/g, "");
  const valid = /^[A-Z0-9 -]+$/.test(key) && key.length <= 20 && compact.length >= 6;
  if (valid) return "";
  return typedVin
    ? "VIN / номер кузова — латиница и цифры, от 6 знаков (или сотрите его, тогда машина запишется по госномеру)"
    : "госномер — от 6 букв и цифр (или впишите VIN)";
}

export function intakeBlockers(input: IntakeReadinessInput): string[] {
  const blockers: string[] = [];
  const currentYear = input.currentYear ?? new Date().getFullYear();

  if (digits(input.phone).length < 10) blockers.push("телефон клиента");
  if (String(input.name ?? "").trim().length < 2) blockers.push("ФИО клиента");

  // Машину клиента не выбрали и новую не ввели — одна строка вместо трёх
  // («марка», «модель», «VIN или госномер»): выбор машины закрывает их все.
  if (input.mustPickVehicle) blockers.push("выберите машину клиента или введите госномер новой");
  else {
    if (input.knownVehiclePlate) blockers.push(`машина ${input.knownVehiclePlate} уже в карточке клиента — нажмите «выбрать её»`);
    if (String(input.make ?? "").trim().length < 2 || !String(input.model ?? "").trim()) blockers.push("марка и модель");
    const keyProblem = vehicleKeyProblem(input.vin, input.plate);
    if (keyProblem) blockers.push(keyProblem);
  }
  const plate = String(input.plate ?? "").trim();
  if (plate && latinizePlate(plate).replace(/[^A-Z0-9]/g, "").length < 4) blockers.push("госномер — не короче 4 знаков, либо оставьте пустым");
  const year = String(input.year ?? "").trim();
  if (year && (!/^\d{4}$/.test(year) || Number(year) < 1950 || Number(year) > currentYear + 1)) {
    blockers.push(`год выпуска — четыре цифры, 1950–${currentYear + 1}`);
  }
  const mileage = String(input.mileageKm ?? "").trim().replace(/\s+/g, "");
  if (mileage && (!isWholeNumber(mileage) || Number(mileage) > MILEAGE_MAX_KM)) blockers.push("пробег — целым числом километров");
  // Пустой пробег или 0 сервер понимает как «не назвали» и оставляет у
  // известной машины последний сохранённый — держать заказ из-за него
  // незачем. Нижняя граница — только для названной цифры.
  else if (Number(mileage) > 0 && (input.savedMileageKm ?? 0) > 0 && Number(mileage) < (input.savedMileageKm ?? 0)) {
    blockers.push(`пробег не меньше записанного в карточке (${(input.savedMileageKm ?? 0).toLocaleString("ru-KZ")} км)`);
  }
  const daily = String(input.dailyKm ?? "").trim().replace(/\s+/g, "");
  if (daily && (!isWholeNumber(daily) || Number(daily) < 1 || Number(daily) > DAILY_KM_MAX)) blockers.push(`км в день — от 1 до ${DAILY_KM_MAX} (или оставьте пустым)`);
  if (input.documentBlocked) blockers.push("откуда данные машины — загрузите техпаспорт или отметьте «ввожу вручную» / «со слов»");

  const systems: Array<["engine" | "transmission", string, string]> = [];
  if (input.scope === "engine" || input.scope === "both") systems.push(["engine", "двигатель", "двигателя"]);
  if (input.scope === "transmission" || input.scope === "both") systems.push(["transmission", "коробку", "коробки"]);
  for (const [system, into, of] of systems) {
    const item = input[system];
    // Без товара со склада списывать не из чего — это единственное условие по маслу.
    if (!(item.productId > 0)) blockers.push(`масло в ${into} — выберите любое из каталога`);
    if (!(item.volumeMl > 0)) blockers.push(`литраж ${of}`);
    else if (item.volumeMl > FLUID_VOLUME_MAX_ML) blockers.push(`литраж ${of} — не больше ${FLUID_VOLUME_MAX_ML / 1000} л`);
  }
  return blockers;
}

/**
 * Объём двигателя для сервера — целые кубические сантиметры. Менеджер пишет
 * и «1598», и «1.6», и «1,6 л»: число меньше 30 — это литры.
 */
export function displacementForServer(value: string): string {
  const text = String(value ?? "").trim().toLowerCase().replace(/\s+/g, "").replace(",", ".")
    .replace(/(?:см3|см³|cc|куб\.?см)$/, "").replace(/(?:л|l)$/, "");
  if (!text) return "";
  const number = Number(text);
  if (!Number.isFinite(number) || number <= 0) return "";
  const cc = number < 30 ? Math.round(number * 1000) : Math.round(number);
  return cc > 0 && cc <= 99_999 ? String(cc) : "";
}

/** Мощность для сервера: «110,5» → «110.5»; не число — пусто. */
export function powerForServer(value: string): string {
  const number = Number(String(value ?? "").trim().replace(/\s+/g, "").replace(",", "."));
  return Number.isFinite(number) && number > 0 ? String(Math.round(number * 10) / 10) : "";
}

/**
 * Сколько в день: названное число — оно; пусто или мусор — null («не
 * указано»). Раньше пустое поле уходило сорока километрами, и сервер не мог
 * отличить его от честно названных 40: у машины с 60 км/день в карточке
 * «теперь 40» не записывалось. Новой машине сервер сам подставит 40.
 */
export function dailyKmForServer(value: string): number | null {
  const text = String(value ?? "").trim().replace(/\s+/g, "");
  const number = Number(text);
  return text && isWholeNumber(text) && number >= 1 && number <= DAILY_KM_MAX ? number : null;
}

/** Пробег целым числом; пусто — 0 (для новой машины сервер это примет). */
export function mileageForServer(value: string): number {
  const number = Number(String(value ?? "").trim().replace(/\s+/g, ""));
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : 0;
}

/**
 * Цвет на масло не влияет, а сервер без него карточку не заведёт: пустое
 * поле уходит как «не указан», и менеджер не упирается в него у стойки.
 */
export function colorForServer(value: string): string {
  return String(value ?? "").trim() || "не указан";
}
