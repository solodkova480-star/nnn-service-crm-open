/**
 * Контракт правки карточки клиента и его машин — общий для окна в разделе
 * «Клиенты» и серверных роутов. Без server-only: окно импортирует отсюда типы
 * и адреса, сервер — те же типы, чтобы ответ и форма не разъехались.
 *
 * Правка частичная: поле, которого нет во входе, не трогается. Пустая строка
 * у необязательного текста (цвет, код мотора) — «стереть», null у числа —
 * «не знаем». Пробег здесь не правится: у него своё «исправление пробега» с
 * причиной и журналом (/api/manager/mileage-correction).
 */
import { latinizeDoubles } from "@/lib/plate";
import { normalizeVehicleIdentifier } from "@/lib/vehicle-identifier";
import { isoVinChecksumValid, looksLikeIsoVin } from "@/lib/vin-similarity";

export type CustomerEditInput = {
  customerId: number;
  name?: string;
  phone?: string;
  /** СТО-партнёр, через которое пришёл клиент (wholesale_buyers.id); null — наш клиент. */
  workshopId?: number | null;
};

export type VehicleEditInput = {
  vehicleId: number;
  /** Пусто — машина без номера (транзит, из салона); у машины без VIN госномер обязателен. */
  plate?: string;
  /**
   * Пусто — VIN не записан, машина узнаётся по госномеру (так её и заводит
   * приёмка без техпаспорта). Стереть VIN у машины с VIN — перевести её на
   * госномер; сервер предупредит.
   */
  vin?: string;
  make?: string;
  model?: string;
  year?: number | null;
  color?: string;
  engineDisplacementCc?: number | null;
  enginePowerKw?: number | null;
  engineCode?: string;
  estimatedDailyKm?: number | null;
};

/** Карточка клиента после сохранения — окно перерисовывает строку списка. */
export type EditedCustomer = {
  id: number;
  name: string;
  phone: string;
  workshopId: number | null;
  workshopName: string | null;
};

/** Машина после сохранения. vin пустой, если машина заведена по госномеру. */
export type EditedVehicle = {
  id: number;
  customerId: number;
  plate: string;
  vin: string;
  make: string;
  model: string;
  year: number | null;
  color: string;
  engineDisplacementCc: number | null;
  enginePowerKw: number | null;
  engineCode: string;
  estimatedDailyKm: number | null;
  mileageKm: number;
};

export type EditConflict = {
  kind: "phone" | "vin" | "plate";
  /**
   * phone: номер у этого живого клиента — окно показывает кнопку «Открыть ту
   * карточку» (объединяет карточки владелец, раздел «Дубли»). vin/plate:
   * владелец той машины; если это тот же клиент — машина заведена дважды,
   * перенос не нужен. У служебной карточки «Бывшие владельцы» не заполняется:
   * открывать там нечего.
   */
  otherCustomerId?: number;
  /**
   * Только у конфликта по VIN с машиной другой карточки: одинаковый VIN — это
   * точно одна машина, и окно предлагает перенести ту запись сюда
   * (vehicle-transfer). Госномер переставляют с машины на машину, поэтому по
   * номеру перенос не предлагается никогда.
   */
  otherVehicleId?: number;
  /** Готовый текст для человека (тот же, что в error). */
  label: string;
};

/**
 * Пределы полей машины — те же, что у приёмки (intake/route.ts, схема
 * формы). Приёмка подставляет данные машины из карточки в форму и при
 * сохранении проверяет их своей схемой: правка шире её пределов ломала бы
 * следующую приёмку отказом «Модель: не больше 80». Меняются вместе.
 */
export const VEHICLE_LIMITS = {
  plateMax: 16,
  /** Сырой ввод, как у приёмки: до латинизации с пробелами. */
  vinInputMax: 24,
  /** После перевода кириллических двойников в латиницу — предел приёмки. */
  vinMax: 20,
  makeMin: 2,
  makeMax: 60,
  modelMax: 80,
  colorMax: 60,
  engineCodeMax: 60,
} as const;

export type EditResult =
  | { ok: true; changed: boolean; warnings: string[]; customer?: EditedCustomer; vehicle?: EditedVehicle }
  | { ok: false; error: string; conflict?: EditConflict };

/** СТО-партнёр для выпадающего списка «клиент от СТО». */
export type EditWorkshopOption = { id: number; name: string; active: boolean };

/**
 * GET CUSTOMER_EDIT_API?customerId=N — всё, что нужно окну для открытия:
 * текущая карточка, её машины и список СТО. Неактивное СТО в списке есть,
 * только если к нему уже привязан этот клиент (иначе отметка «пропала бы»).
 */
export type CustomerEditCard =
  | {
    ok: true;
    customer: EditedCustomer;
    vehicles: EditedVehicle[];
    workshops: EditWorkshopOption[];
    /** Колонок customers.workshop_id ещё нет на бою — поле СТО не показывать. */
    workshopEditable: boolean;
  }
  | { ok: false; error: string };

export const CUSTOMER_EDIT_API = "/api/manager/customer-edit";
export const VEHICLE_EDIT_API = "/api/manager/vehicle-edit";

/**
 * Мягкая проверка VIN — предупреждения, а не отказ. Японские номера кузова
 * (FRAME) короче 17 знаков, у корейских и японских машин внутреннего рынка
 * контрольный разряд не считается: отказывать по формату значит не дать
 * записать настоящий номер. А вот O вместо 0 или пропущенный знак — частая
 * опечатка, из-за которой приёмка потом не узнаёт машину. Та же функция
 * стоит и в окне (подсказка до сохранения), и на сервере (в ответе).
 */
export function vinFormatWarnings(value: string): string[] {
  const key = normalizeVehicleIdentifier(latinizeDoubles(value));
  if (!key) return [];
  const warnings: string[] = [];
  if (key.length === 17 && /[IOQ]/.test(key)) {
    warnings.push("В VIN не бывает букв I, O и Q — скорее всего это цифры 1 и 0");
  } else if (looksLikeIsoVin(key) && !isoVinChecksumValid(key)) {
    warnings.push("VIN не сходится по контрольному разряду — сверьте с техпаспортом (у корейских и японских машин внутреннего рынка разряд не считается — тогда всё верно)");
  }
  if (key.length >= 15 && key.length <= 19 && key.length !== 17) {
    warnings.push(`В VIN ${key.length} знаков, а не 17 — проверьте, не пропущен ли знак или не лишний ли`);
  }
  if (key.length < 10) {
    warnings.push("Слишком короткий для VIN/FRAME — если это госномер, впишите его в поле госномера, а VIN оставьте пустым");
  }
  return warnings;
}
