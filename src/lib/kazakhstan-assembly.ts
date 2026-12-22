/**
 * Казахстанская сборка по VIN.
 *
 * ISO 3780 закрепил за Казахстаном двухзнаковый диапазон «MX» (регион J–R —
 * Азия; MA–ME Индия, MF–MK Индонезия, ML–MR Таиланд, MX Казахстан). Все
 * действующие заводы страны выдают VIN на «MX?», плюс два исторических кода из
 * «советского» диапазона: XWW («Азия Авто», Усть-Каменогорск, 2003–2021) и Z76
 * (СемАЗ, Семей). Открытый декодер NHTSA этих кодов не знает — машина
 * приходила как «VIN не декодирован», хотя завод читается по первым трём
 * знакам.
 *
 * Для подбора важно одно: казахстанская сборка — это донор из другой страны,
 * собранный из комплектов (SKD/CKD). Chevrolet из Костаная — узбекская
 * спецификация UzAuto (Cobalt, Nexia, Tracker, Onix, Malibu), Kia и Hyundai —
 * корейская для СНГ (Sportage, Sorento, Accent = Solaris/Verna), JAC и Changan
 * — китайская. Масло и фильтры — как у донора; марку и модель читаем по
 * техпаспорту, а не по VIN: у СарыаркаАвтоПром один код MX1 на все марки.
 *
 * Источники (проверено 17.09.2026): реестр сертификатов СТ-KZ (ba.prg.kz) с
 * реальными VIN — MX1AM8NZ2SD300004 (Skoda Superb, СарыаркаАвтоПром),
 * MXRRH81DDTY005742 (Kia Sorento, Kia Qazaqstan), MXMASE2EXSK008113 (Changan
 * CS55 Plus, Astana Motors Manufacturing Kazakhstan), MX2Y07VDLSA011485
 * (Hyundai Mighty, Hyundai Trans Auto), MX3T02MCLSA013856 (Golden Dragon);
 * справочник WMI carinfo.kiev.ua («MX1 — SaryarkaAvtoProm LLP (KZ)», «XWW —
 * АЗИЯ АВТО АО (KZ)»); Wikibooks «Vehicle Identification Numbers (VIN codes)/
 * World Manufacturer Identifier» (MX3 Hyundai Trans Auto, MXL QazTehna, MXV
 * IMZ-Ural, Z76 SemAZ); drive2 — VIN Kia Sportage NQ5 «MX1PV81DDRK006227» и
 * Hyundai Tucson NX4 «MXH…» (отличается от корейского KMH… только первыми
 * тремя знаками и одиннадцатым).
 */

export type KazakhstanAssembly = {
  country: "Казахстан";
  wmi: string;
  /** Завод, коротко. Пусто — код в диапазоне MX, но завод по нему неизвестен. */
  plant: string;
  city: string;
  /** Марка, если завод её однозначно определяет (MXH — Hyundai, MXR — Kia, MXC — JAC). */
  make?: string;
  /** Несколько марок одного завода — уточняет техпаспорт. */
  makes?: string[];
  /** Чья спецификация у машины — откуда комплекты. */
  donor: string;
  /** Легковой ли завод: автобусы и грузовики маслосервису не встречаются. */
  passenger: boolean;
};

type PlantEntry = { plant: string; city: string; makes: string[]; donor: string; passenger: boolean };

/**
 * Первые три знака VIN → завод.
 *
 * Подтверждено реальными VIN из реестра СТ-KZ (ba.prg.kz) и/или двумя
 * независимыми справочниками: MX1, MXC, MXH, MX2, MX3, MXR, MXM, XWW, MXV.
 * Только по одному справочнику (реального VIN не найдено): MXB, MXL, Z76 —
 * это автобусы и грузовики, для маслосервиса не встречаются; помечены в plant.
 * Не внесены: MX5, MX0, MX9 (только строка в ru.wikipedia) — они всё равно
 * читаются как «Казахстан» по диапазону MX.
 */
export const KAZAKHSTAN_WMI: Record<string, PlantEntry> = {
  MX1: {
    plant: "СарыаркаАвтоПром (Allur)", city: "Костанай",
    makes: ["Chevrolet", "Kia", "Skoda", "Hyundai", "Toyota", "Lada", "UAZ", "Peugeot", "SsangYong", "Jetour", "Hongqi", "Geely", "ZAZ"],
    donor: "Chevrolet — узбекская спецификация UzAuto (Cobalt, Tracker, TrailBlazer, Onix, Malibu, Damas/Labo); Kia 2021–2025 — до 2022 российская спецификация (комплекты Автотор), с 2022 корейские комплекты (Sportage NQ5, Cerato BD, Rio FB, Seltos, K5, Sorento, Carnival, Soul); Hyundai 2015–2021 — российская HMMR (Accent HC = Solaris, Creta GS) и корейская (Tucson TL, Elantra AD, Sonata, Santa Fe); Skoda 2019–2022 и 2023+ — чешская (Kodiaq, Karoq, Octavia, Superb, второй VIN TMB…); Toyota Fortuner 2014–2017 — тайская; Peugeot 2013–2016; SsangYong 2012–2018; Lada Granta/Niva, Chevrolet Niva, UAZ — российская; Jetour (Chery) 2023+ и Hongqi 2023–2024 — китайская",
    passenger: true,
  },
  MXC: { plant: "СарыаркаАвтоПром (Allur), линия JAC", city: "Костанай", makes: ["JAC"], donor: "JAC китайской спецификации (S3, J7, JS4, JS6, T6, T8, T9, фургон M3): Refine S3 = S3, J7 = Jiayue A5, T6 = Shuailing T6, JS4 = Sehol X4", passenger: true },
  MXB: { plant: "СарыаркаАвтоПром (Allur), автобусы (по справочнику Wikibooks, VIN не найден)", city: "Костанай", makes: ["Ankai", "Iveco"], donor: "автобусы Ankai и Iveco", passenger: false },
  MXH: { plant: "Hyundai Trans Kazakhstan (Astana Motors)", city: "Алматы", makes: ["Hyundai", "Genesis"], donor: "Hyundai корейской спецификации для СНГ (VIN повторяет корейский KMH… кроме первых трёх знаков и одиннадцатого): Accent HC (= Solaris/Verna, комплекты HMMR), Elantra CN7, Sonata DN8, Tucson NX4, Santa Fe TM, Creta, Palisade, i30 PD, Bayon BC3, Staria", passenger: true },
  MX2: { plant: "Hyundai Trans Auto (Astana Motors), коммерческие", city: "Алматы", makes: ["Hyundai"], donor: "грузовики и фургоны Hyundai (Mighty EX9, HD, H100)", passenger: false },
  MX3: { plant: "Hyundai Trans Auto (Astana Motors), автобусы", city: "Алматы", makes: ["Golden Dragon"], donor: "автобусы Golden Dragon XML6125/XML6185", passenger: false },
  MXR: { plant: "Kia Qazaqstan (Kia Corporation + Allur)", city: "Костанай", makes: ["Kia"], donor: "Kia корейской спецификации, CKD с 2025 года (Sorento MQ4 подтверждён по реестру СТ-KZ; Sportage NQ5, Cerato)", passenger: true },
  MXM: { plant: "Astana Motors Manufacturing Kazakhstan", city: "Алматы", makes: ["Changan", "Chery", "Haval", "Tank"], donor: "китайская спецификация: Changan CS55 Plus подтверждён по реестру СТ-KZ; Chery Tiggo 2 Pro / Tiggo 7 и 8 PHEV, Haval Jolion, Tank 300 — тот же завод с 2025 года", passenger: true },
  MXL: { plant: "QazTehna (Yutong) (по справочнику Wikibooks, VIN не найден)", city: "Сарань", makes: ["Yutong"], donor: "автобусы Yutong", passenger: false },
  MXV: { plant: "IMZ-Ural", city: "Петропавловск", makes: ["Ural"], donor: "мотоциклы Урал", passenger: false },
  XWW: {
    plant: "Азия Авто (БИПЭК)", city: "Усть-Каменогорск",
    makes: ["Lada", "Kia", "Skoda", "Chevrolet", "Cadillac", "UAZ"],
    donor: "SKD 2003–2021: Lada (4x4/Niva, Granta, Kalina, Priora, Vesta, Largus — российская спецификация АвтоВАЗ), Kia 2011–2021 (Rio, Cerato, Sportage, Sorento, Soul — корейская для СНГ), Skoda (Rapid, Octavia, Yeti, Superb, Kodiaq — чешская), Chevrolet (Cruze, Aveo, Captiva, Epica, Lacetti — GM Korea), UAZ; Cadillac заявлен, объёмы не подтверждены",
    passenger: true,
  },
  Z76: { plant: "СемАЗ / Daewoo Bus Kazakhstan (по справочникам, VIN не найден)", city: "Семей", makes: [], donor: "грузовики и автобусы (ГАЗ, Урал, Shacman, Daewoo)", passenger: false },
};

function pickHintedMake(makes: string[], hint: string | undefined): string | undefined {
  const wanted = (hint ?? "").trim().toUpperCase();
  if (!wanted) return undefined;
  return makes.find((make) => make.toUpperCase() === wanted || wanted.startsWith(make.toUpperCase()));
}

/** Казахстанская ли сборка по VIN: диапазон MX плюс XWW и Z76. */
export function kazakhstanAssembly(vin: string, hints: { make?: string } = {}): KazakhstanAssembly | null {
  const value = vin.trim().toUpperCase();
  if (value.length !== 17) return null;
  const wmi = value.slice(0, 3);
  const entry = KAZAKHSTAN_WMI[wmi];
  if (!entry) {
    // Весь диапазон MX закреплён за Казахстаном: неизвестный завод — всё
    // равно казахстанская сборка, марку и модель читаем по техпаспорту.
    if (!wmi.startsWith("MX")) return null;
    return { country: "Казахстан", wmi, plant: "", city: "", donor: "", passenger: true };
  }
  const make = entry.makes.length === 1 ? entry.makes[0] : pickHintedMake(entry.makes, hints.make);
  return {
    country: "Казахстан", wmi, plant: entry.plant, city: entry.city,
    make, makes: entry.makes.length > 1 ? entry.makes : undefined,
    donor: entry.donor, passenger: entry.passenger,
  };
}

/** Что сказать менеджеру: коротко, без сервисных слов. */
export function describeKazakhstanAssembly(assembly: KazakhstanAssembly): string {
  const plant = assembly.plant ? ` — ${assembly.plant}, ${assembly.city}` : ` (завод по коду ${assembly.wmi} неизвестен, диапазон MX — Казахстан)`;
  const donor = assembly.donor ? ` Комплекты донора: ${assembly.donor}.` : "";
  return `Казахстанская сборка${plant}.${donor} Масло и фильтры — как у донорской версии; марку и модель берём из техпаспорта, открытые VIN-декодеры казахстанские коды не читают. Если на стойке двери есть второй, донорский VIN (KMH…, KNA…, TMB…, XWB…) — по нему подбор точнее.`;
}
