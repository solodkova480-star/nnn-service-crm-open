/**
 * Старый вход в разбор техпаспорта. Вся работа переехала в
 * tech-passport-fields.ts: там разбор идёт несколькими независимыми способами
 * (по номеру поля, по подписи словами, по форме значения), чинит типичные
 * ошибки распознавания и отдаёт уверенность по каждому полю.
 *
 * Здесь остались тонкие обёртки — ровно с той же сигнатурой, что и раньше,
 * чтобы вызывающие (страница менеджера, регистрация клиента, оба серверных
 * маршрута) не пришлось трогать одним махом. Кому нужна уверенность и разбор
 * целиком — берите parseTechPassport напрямую.
 *
 * Где живут примитивы. Латинизация, ремонт госномера и VIN, распознание
 * служебных номеров и номинальный литраж — в tech-passport-fields.ts (они
 * пробрасываются и отсюда, см. список ниже), контрольный разряд VIN — в
 * vin-similarity.ts. Это единственные их экземпляры, и заводить рядом свой не
 * надо ни при каких обстоятельствах: ровно так в модуле оценки качества и в
 * ИИ-дочитывании завелись вторые таблицы кириллических двойников и второй
 * список слов-подписей с оборота карточки. Они разошлись с разбором молча —
 * один и тот же документ читался по-разному в зависимости от того, кто
 * спрашивал.
 */

import { parseTechPassport, type TechPassportValues } from "./tech-passport-fields.ts";

export {
  parseTechPassport,
  latinizeStrict,
  looksLikeFrameNumber,
  looksLikeServiceNumber,
  nominalEngineLiters,
  repairPlate,
  repairVin,
  vinModelYears,
} from "./tech-passport-fields.ts";

export type {
  DocumentKind,
  FieldConfidence,
  FieldOrigin,
  ParsedField,
  ParseOptions,
  PlateRepair,
  TechPassportExtras,
  TechPassportFieldKey,
  TechPassportFields,
  TechPassportParseResult,
  TechPassportValues,
  VinRepair,
} from "./tech-passport-fields.ts";

function values(text: string): TechPassportValues {
  return parseTechPassport(text).values;
}

export function extractVin(text: string) {
  return values(text).vin;
}

export function extractPlate(text: string) {
  return values(text).plate;
}

export function extractYear(text: string) {
  return values(text).year;
}

export function extractEngineDisplacementCc(text: string) {
  return values(text).engineDisplacementCc;
}

export function extractEnginePowerKw(text: string) {
  return values(text).enginePowerKw;
}

export function extractColor(text: string) {
  return values(text).color;
}

export function extractOwnerName(text: string) {
  return values(text).ownerName;
}

export function extractMakeModel(text: string) {
  const parsed = values(text);
  return { make: parsed.make, model: parsed.model };
}

/**
 * Прежний плоский результат: девять строк, пустая строка вместо «не нашли».
 * Форма приёмки заполняется именно отсюда.
 */
export function parseTechPassportText(text: string): TechPassportValues {
  return values(text);
}
