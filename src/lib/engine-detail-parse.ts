/**
 * Разбор строк модификации каталога SCT: «xDrive 20 i» + «N20 B20 A», «2.0 TDI».
 * Объём и топливо вытаскиваются из названия и кода двигателя, чтобы форма
 * автозаполнялась после выбора модификации.
 */

const compact = (value: string | undefined) => (value ?? "").toUpperCase().replace(/\s+/g, "");

/** Объём в см³ из названия модификации или кода двигателя; "" когда не определить. */
export function parseDetailDisplacementCc(name: string | undefined, engineCode: string | undefined): string {
  const fromName = (name ?? "").match(/(?:^|[^\d.])(\d{1,2})[.,](\d)(?!\d)/);
  if (fromName) {
    const litres = Number(`${fromName[1]}.${fromName[2]}`);
    if (litres >= 0.5 && litres <= 10) return String(Math.round(litres * 1000));
  }
  // Часть каталога пишет объём сразу в кубических сантиметрах: «1800 4WD»,
  // «2500 TD (PD5W)», «2000 GT 16V». Десятичной формы там нет, поэтому
  // отдельно ищем круглое число в разумном для мотора диапазоне.
  const asCubicCentimetres = (name ?? "").match(/(?:^|[^\d.,])(\d{3,4})(?![\d.,])/);
  if (asCubicCentimetres) {
    const cc = Number(asCubicCentimetres[1]);
    if (cc >= 600 && cc <= 8000 && cc % 50 === 0) return String(cc);
  }
  // BMW/Mercedes-стиль кода: N20 B20 A, B47 D20 A, M54 B30 — вторая группа
  // «буква топлива + две цифры» кодирует объём в децилитрах.
  const fromCode = compact(engineCode).match(/^[A-Z]{1,2}\d{2,3}[BD](\d{2})/);
  if (fromCode) {
    const litres = Number(fromCode[1]) / 10;
    if (litres >= 0.5 && litres <= 10) return String(Math.round(litres * 1000));
  }
  return "";
}

/** Топливо из названия модификации или кода двигателя; null когда не определить. */
export function parseDetailFuel(name: string | undefined, engineCode: string | undefined): "gasoline" | "diesel" | null {
  const text = (name ?? "").toUpperCase();
  const code = compact(engineCode);
  if (/\b(?:TDI|CDI|CRDI|DCI|HDI|TDCI|JTD|D-?4D|SDI|DIESEL|ECOBLUE|DURATORQ|BLUEHDI|SKYACTIV-?D|BITURBO\s?D|DI-?D|MZR-?CD|CI-?TD|DI-?TD)\b/.test(text)
    || /(?:^|\s)\d{1,3}\s?D[SX]?\b/.test(text)
    || /^(?:B37|B47|B57|N47|N57|M57|M67|OM\d)/.test(code)) return "diesel";
  if (/\b(?:TSI|TFSI|T-?GDI|GDI|FSI|MPI|VTEC|PETROL|GASOLINE|DURATEC|ECOBOOST|TCE|VTI|MULTIAIR|SKYACTIV-?G|T-?JET)\b/.test(text)
    || /(?:^|\s)\d{1,3}\s?I[SX]?\b/.test(text)
    || /^(?:N13|N20|N26|N52|N54|N55|N63|B38|B48|B58|S55|S58|S63|M5[0-6])/.test(code)) return "gasoline";
  return null;
}
