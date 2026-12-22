/**
 * Китайская сборка по VIN.
 *
 * Первый знак VIN «L» — завод в КНР: и китайские марки (Chery, Haval, Geely,
 * Changan…), и китайские сборки мировых марок для внутреннего рынка Китая
 * (Beijing Hyundai, Dongfeng Yueda Kia, FAW-VW, GAC-Toyota…). Такие машины
 * массово едут в Казахстан, а каталоги TecDoc (SCT, MANN, LYNX, WIX) знают
 * их не целиком: у китайской Kia Seltos мотор 1.5 MPi, которого у «мировой»
 * Seltos нет, — и подбор по «похожему» мотору подсовывал чужие фильтры.
 *
 * Здесь три вещи, которые читаются из самого номера без внешних сервисов:
 * страна сборки (по первому знаку), завод и марка (по WMI — первым трём
 * знакам, таблица ниже). Модельную линию по четвёртой позиции у китайских
 * заводов не читаем: кодировка у каждого своя и не стандартизирована.
 *
 * Таблица WMI — только проверенные заводы (источник у каждой группы). Нет
 * WMI в таблице — марка не угадывается, но «китайская сборка» всё равно
 * помечается: этого хватает, чтобы менеджер сверил фильтры по OEM-номеру.
 */

export type ChinaAssembly = {
  country: "Китай";
  wmi: string;
  /** Завод / совместное предприятие, коротко. Пусто — завод по WMI неизвестен. */
  plant: string;
  /** Марка (как пишут в техпаспорте КЗ), если завод её однозначно определяет. */
  make?: string;
  /** Несколько марок одного СП (SAIC-GM: Chevrolet, Buick, Cadillac) — уточняет техпаспорт. */
  makes?: string[];
};

type PlantEntry = { plant: string; makes: string[] };

/**
 * WMI китайских заводов. Заполняется только подтверждёнными строками —
 * см. docs/china-assembly.md (источник и дата у каждого блока).
 */
export const CHINA_WMI: Record<string, PlantEntry> = {
  // Источники: en.wikipedia «Vehicle identification number» (таблица WMI), en.wikibooks WMI,
  // vPIC NHTSA DecodeWMI, NDRC (2003/2005) и CATARC списки WMI, 17vin.com по живым VIN.
  // Проверено независимо 16.09.2026; строки без двух источников сюда не попали.
  L1N: { plant: "Xpeng Motors (Чжаоцин / Гуанчжоу)", makes: ["Xpeng"] },
  L2C: { plant: "Chery Jaguar Land Rover (Чаншу)", makes: ["Jaguar", "Land Rover"] },
  L6T: { plant: "Geely", makes: ["Geely", "Lynk & Co", "Zeekr"] },
  LB1: { plant: "Fujian Benz", makes: ["Mercedes-Benz"] },
  LB3: { plant: "Zhejiang Geely Holding", makes: ["Geely"] },
  LBE: { plant: "Beijing Hyundai (Пекин)", makes: ["Hyundai"] },
  LBV: { plant: "BMW Brilliance (Шэньян)", makes: ["BMW"] },
  LC0: { plant: "BYD Auto Industry Co.", makes: ["BYD", "Denza"] },
  LCR: { plant: "Gonow Auto (Тайчжоу)", makes: ["Gonow"] },
  LDC: { plant: "Dongfeng Peugeot-Citroën DPCA (Ухань, Чэнду)", makes: ["Peugeot", "Citroën"] },
  LDN: { plant: "South East (Fujian) Motor (Фучжоу)", makes: ["Soueast"] },
  LE4: { plant: "Beijing Benz (Пекин)", makes: ["Mercedes-Benz"] },
  LEF: { plant: "Jiangling Motors Corporation (Наньчан)", makes: ["JMC"] },
  LFB: { plant: "FAW Group", makes: ["FAW", "Hongqi", "Bestune", "Mazda"] },
  LFM: { plant: "FAW Toyota", makes: ["Toyota"] },
  LFP: { plant: "FAW Car (Чанчунь)", makes: ["FAW", "Hongqi", "Bestune", "Mazda"] },
  LFV: { plant: "FAW-Volkswagen (Чанчунь и др. площадки FAW-VW)", makes: ["Volkswagen", "Audi", "Jetta"] },
  LFZ: { plant: "Leapmotor (Цзиньхуа)", makes: ["Leapmotor"] },
  LGA: { plant: "Dongfeng Commercial Vehicle", makes: ["Dongfeng"] },
  LGB: { plant: "Dongfeng Nissan (Гуанчжоу-Хуаду и др. площадки DFL)", makes: ["Nissan", "Infiniti", "Venucia"] },
  LGG: { plant: "Dongfeng Liuzhou Motor (Лючжоу)", makes: ["Dongfeng"] },
  LGJ: { plant: "Dongfeng Passenger Vehicle (Ухань)", makes: ["Dongfeng"] },
  LGW: { plant: "Great Wall Motor (Баодин и др. площадки GWM)", makes: ["Great Wall", "Haval", "Wey", "Tank", "Ora"] },
  LGX: { plant: "BYD Auto Co., Ltd.", makes: ["BYD"] },
  LH1: { plant: "FAW Haima (Хайкоу)", makes: ["Haima"] },
  LHG: { plant: "GAC Honda (Guangzhou Honda, Гуанчжоу)", makes: ["Honda", "Acura"] },
  LHM: { plant: "Dongfeng Renault", makes: ["Renault"] },
  LJ1: { plant: "JAC (Хэфэй)", makes: ["JAC", "Sehol", "Nio"] },
  LJ8: { plant: "Zotye Auto (сборка Jiangnan Automobile)", makes: ["Zotye"] },
  LJD: { plant: "Dongfeng Yueda Kia / Yueda Kia (Яньчэн)", makes: ["Kia"] },
  LJN: { plant: "Zhengzhou Nissan", makes: ["Nissan"] },
  LJU: { plant: "Shanghai Maple (Huapu, NDRC 2003) → Kandi/Zhidou", makes: ["Lotus", "Maple", "Kandi"] },
  LJW: { plant: "Jiangling Motors Group", makes: ["Landwind"] },
  LJX: { plant: "JMC Ford", makes: ["Ford"] },
  // Второй заход исследования (17.09.2026): WMI из VIN-префиксов 17vin по строкам справочника моделей КНР.
  LET: { plant: "Jiangxi Isuzu (Наньчан)", makes: ["Isuzu"] },
  LWL: { plant: "Qingling Isuzu (Чунцин)", makes: ["Isuzu"] },
  LDP: { plant: "eGT New Energy Automotive (Шиянь) — Renault-Nissan-Dongfeng", makes: ["Renault", "Dacia"] },
  LXW: { plant: "JMC New Energy (Наньчан) — Ford Territory EV", makes: ["Ford"] },
  LK6: { plant: "SAIC-GM-Wuling (мини-электромобили, Hongguang MINI EV)", makes: ["Wuling", "Baojun"] },
  LKC: { plant: "Changhe Automobile (Цзиндэчжэнь) → BAIC commercial", makes: ["Changhe", "BAIC"] },
  LL6: { plant: "GAC Mitsubishi (Чанша)", makes: ["Mitsubishi"] },
  LLN: { plant: "Qoros Auto (Чаншу)", makes: ["Qoros"] },
  LLV: { plant: "Lifan (Чунцин) → Livan Automotive (Geely)", makes: ["Lifan", "Livan", "Maple"] },
  LM6: { plant: "SWM Motors (Chongqing Shineray, Чунцин)", makes: ["SWM"] },
  LM8: { plant: "Seres (бывш. SF Motors / Chongqing Jinkang, Чунцин)", makes: ["Seres", "Aito"] },
  LMG: { plant: "GAC Motor (Гуанчжоу)", makes: ["GAC"] },
  LMX: { plant: "Dongfeng Liuzhou Motor", makes: ["Dongfeng"] },
  LNA: { plant: "GAC Aion New Energy (Гуанчжоу)", makes: ["Aion", "Hycan"] },
  LNB: { plant: "BAIC Motor (Пекин)", makes: ["BAIC", "Senova", "Arcfox", "Xiaomi"] },
  LND: { plant: "Jiangxi Jiangling Group New Energy Vehicle", makes: ["JMEV"] },
  LNP: { plant: "Nanjing Automobile", makes: ["MG", "Fiat"] },
  LPA: { plant: "Changan PSA (Шэньчжэнь)", makes: ["DS"] },
  LPE: { plant: "BYD Auto Industry Co.", makes: ["BYD"] },
  LPS: { plant: "Polestar", makes: ["Polestar"] },
  LRB: { plant: "SAIC General Motors (экспорт, напр. Envision)", makes: ["Buick", "Cadillac"] },
  LRE: { plant: "SAIC General Motors (экспорт, CT6)", makes: ["Cadillac"] },
  LRW: { plant: "Tesla Gigafactory Shanghai", makes: ["Tesla"] },
  LS4: { plant: "Changan Automobile", makes: ["Changan"] },
  LS5: { plant: "Changan Automobile (легковые, Чунцин) и Changan Suzuki", makes: ["Changan", "Suzuki"] },
  LS6: { plant: "Changan Automobile", makes: ["Changan", "Deepal", "Avatr"] },
  LSF: { plant: "SAIC Maxus", makes: ["Maxus", "LDV", "Chevrolet"] },
  LSG: { plant: "SAIC General Motors (Шанхай и др. площадки SAIC-GM)", makes: ["Chevrolet", "Buick", "Cadillac"] },
  LSH: { plant: "SAIC Maxus", makes: ["Maxus", "LDV", "Chevrolet"] },
  LSJ: { plant: "SAIC Motor Passenger Vehicle (Шанхай, Нанкин и др.)", makes: ["MG", "Roewe", "IM", "Rising Auto"] },
  LSK: { plant: "SAIC Maxus (фургоны)", makes: ["Maxus", "LDV"] },
  LSV: { plant: "SAIC Volkswagen (Шанхай и др. площадки SAIC-VW)", makes: ["Volkswagen", "Skoda", "Audi"] },
  LSY: { plant: "Brilliance Auto (Шэньян)", makes: ["Brilliance", "Zhonghua", "Jinbei"] },
  LTA: { plant: "Zhongxing Auto (Баодин)", makes: ["ZX"] },
  LTN: { plant: "Soueast Motor", makes: ["Chrysler", "Dodge"] },
  LTV: { plant: "Tianjin FAW Toyota (Тяньцзинь)", makes: ["Toyota"] },
  LUC: { plant: "Honda Automobile (China) Co.", makes: ["Honda"] },
  LUR: { plant: "Chery Automobile (QQ Ice Cream, iCar)", makes: ["Chery", "iCar"] },
  LUX: { plant: "Dongfeng Yulon Motor (Ханчжоу)", makes: ["Luxgen"] },
  LUZ: { plant: "Zhejiang Hozon New Energy (Тунсян)", makes: ["Neta"] },
  LVA: { plant: "Beiqi Foton Motor", makes: ["Foton"] },
  LVB: { plant: "Beiqi Foton Motor", makes: ["Foton"] },
  LVF: { plant: "Changhe Suzuki (Цзиндэчжэнь)", makes: ["Suzuki"] },
  LVG: { plant: "GAC Toyota (Гуанчжоу)", makes: ["Toyota"] },
  LVH: { plant: "Dongfeng Honda (Ухань)", makes: ["Honda"] },
  LVM: { plant: "Chery Commercial Vehicle (Уху)", makes: ["Chery"] },
  LVP: { plant: "Dongfeng Sokon Motor", makes: ["DFSK", "Dongfeng"] },
  LVR: { plant: "Changan Mazda (Нанкин)", makes: ["Mazda"] },
  LVS: { plant: "Changan Ford (Чунцин, Ханчжоу, Харбин)", makes: ["Ford", "Lincoln", "Mazda"] },
  LVT: { plant: "Chery Automobile (Уху)", makes: ["Chery", "Exeed", "Jetour"] },
  LVU: { plant: "Chery Automobile (Уху)", makes: ["Chery", "Jetour", "Jaecoo"] },
  LVV: { plant: "Chery Automobile (Уху)", makes: ["Chery", "Omoda", "Jaecoo"] },
  LVX: { plant: "Jiangling Motors Landwind", makes: ["Landwind"] },
  LVY: { plant: "Volvo Car Daqing (Дацин)", makes: ["Volvo"] },
  LVZ: { plant: "Dongfeng Sokon Motor (Чунцин)", makes: ["DFSK"] },
  LW4: { plant: "Li Auto (Чанчжоу)", makes: ["Lixiang"] },
  LWV: { plant: "GAC Fiat Chrysler (Гуанчжоу, Чанша)", makes: ["Jeep", "Fiat"] },
  LXV: { plant: "Beijing Borgward Automotive (Пекин)", makes: ["Borgward"] },
  LYV: { plant: "Volvo Cars Chengdu (Чэнду) и Luqiao/Taizhou", makes: ["Volvo"] },
  LZW: { plant: "SAIC-GM-Wuling", makes: ["Wuling", "Baojun", "Chevrolet"] },
};

const DUAL_MAKE_HINT = /[A-Za-zА-Яа-я]/;

/** Марка из подсказки менеджера, если она из списка марок этого завода. */
function pickHintedMake(makes: string[], hint: string | undefined): string | undefined {
  const wanted = (hint ?? "").trim().toLowerCase();
  if (!wanted || !DUAL_MAKE_HINT.test(wanted)) return undefined;
  return makes.find((make) => make.toLowerCase() === wanted);
}

export function chinaAssembly(vin: string, hints: { make?: string } = {}): ChinaAssembly | null {
  const value = vin.trim().toUpperCase();
  if (value.length !== 17 || value[0] !== "L") return null;
  const wmi = value.slice(0, 3);
  const entry = CHINA_WMI[wmi];
  if (!entry) return { country: "Китай", wmi, plant: "" };
  const make = entry.makes.length === 1 ? entry.makes[0] : pickHintedMake(entry.makes, hints.make);
  return { country: "Китай", wmi, plant: entry.plant, make, makes: entry.makes.length > 1 ? entry.makes : undefined };
}

/** Что сказать менеджеру: коротко, без сервисных слов. */
export function describeChinaAssembly(assembly: ChinaAssembly): string {
  const plant = assembly.plant ? ` — ${assembly.plant}` : ` (завод ${assembly.wmi})`;
  return `Китайская сборка${plant}. Комплектации и моторы для рынка КНР отличаются от корейских и европейских: каталоги фильтров знают не все из них, подбор идёт строго по объёму и мощности из техпаспорта. Пусто — сверяйте по OEM-номеру снятого фильтра.`;
}
