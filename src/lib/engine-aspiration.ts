/**
 * Определение типа наддува двигателя: турбированный или атмосферный.
 * Порядок доверия: явное поле VIN-декодера → известный код двигателя (списки
 * и заводские схемы кодировки: Toyota «-FTS», Nissan «DET», Renault «t»,
 * Opel «NET», Changan/BYD «ZQ») → маркетинговые обозначения в комплектации →
 * удельная мощность (кВт на литр) → эпоха бренда (у Toyota/Lexus/Honda/Nissan
 * до середины 2010-х бензиновые моторы без турбо-маркера атмосферные) →
 * дизель. «unknown» остаётся только когда нет вообще никаких данных.
 */

import { engineCodeFitsDisplacement } from "./engine-displacement.ts";
import { parseModificationLabel } from "./modification-label.ts";

export type EngineAspiration = "turbocharged" | "naturally_aspirated" | "unknown";

export type AspirationSignals = {
  /** Поле Turbo из NHTSA vPIC ("Yes" / ""). */
  nhtsaTurbo?: string;
  engineCodes?: string[];
  engineDescription?: string;
  trim?: string;
  /**
   * Текст из каталогов: заметки справочника масла, подписи модификаций.
   *
   * Из него берутся только коды моторов. Маркетинговые правила по нему не
   * работают: в заметке справочника перечисляются соседние модификации и
   * рынки, и одного слова «TD» в чужой строке хватало, чтобы атмосферная
   * узбекская Nexia 1.5 объявлялась турбированной.
   */
  catalogText?: string;
  series?: string;
  make?: string;
  model?: string;
  fuelType?: "gasoline" | "diesel";
  year?: string;
  engineDisplacementCc?: string | number;
  enginePowerKw?: string | number;
};

export type AspirationResult = {
  aspiration: EngineAspiration;
  confidence: "high" | "medium" | "low";
  reason: string;
};

// Кодовые серии, у которых наддув однозначен. Сюда попадают только семейства,
// где обозначение целиком определяет конструкцию, а не отдельные модификации.
const TURBO_ENGINE_PATTERNS: RegExp[] = [
  /^(?:N13|N20|N26|N4[57]|N5[457]|N63|N74|B3[678]|B4[678]|B5[78]|S5[58]|S6[38]|M4[17]|M57)/, // BMW турбо и дизели
  /^(?:M13[39]|M17[46]|M25[0-6]|M26[0-4]|M27[0148]|OM6[4-6]\d|OM62[0-9]|OM61[0-9]|OM64|OM65|OM66)/, // Mercedes турбо-эры и современные дизели
  // VW Group TSI/TFSI по кодам EA111/EA211/EA888 (CAXA 1.4 TSI, CJZA 1.2 TSI, CZCA/CZDA 1.4 TSI, DADA 1.5 TSI, CJSA 1.8 TSI, CCZA/CJXA/DNKA/DLBA 2.0 TSI, BWA/BPY 2.0 TFSI) и дизели TDI (CAY/CLH/CRK/DFB/CFF/CBA/BKD/BXE/CUN/DBG/DTS/CRL).
  /^(?:EA111TSI|EA211|EA888|EA839|EA825|CJX|CZP|DNK|DKZ|CHH|CZD|CZE|CZT|BWA|BPY|CAW|CCZ|CCT|CAX|CBZ|CDA|CPT|DAD|DJH|DPB|DPC|CJZ|CZC|CMB|CHP|CJS|CPR|CNC|CUL|DLB|DKT|DNP|DNF|DNU|DPA|DTR|CBF|CAE|CDN|CJE|CPM|CYR|CAY|CLH|CRK|CRL|DFB|CFF|CBA|BKD|BXE|BLS|BMM|BRT|CBD|CUN|DBG|DTS|DFG|CRM|CRB|CUV|DCX|DEZ)/, // VW Group TSI/TFSI/TDI (префиксы семейств EA111/EA211/EA888/EA288)
  /^(?:8AR-?FTS|8NR-?FTS|1KD|2KD|1GD|2GD|17A-?FTS|V35A-?FTS|T24A-?FTS|M20A-?FTS|1HD-?FTE|2L-?TE|1CD-?FTV|1AD|2AD|1ND|1WW|2WW)/, // Toyota турбо и дизели
  /^(?:G4KH|G4KF|G4FJ|G4FP|G4FT|G4FU|G4LD|G4LH|G3LC|G3LE|G3LF|G4KL|G4KP|G6DP|G6DR|G4EA|G4EM|D4H|D4F|D4C|D4E|D3E|D4B)/, // Hyundai/Kia T-GDI (Gamma/Smartstream) и CRDi
  /^(?:L15B[7ADEZ]|L15C[7A]|L15BE|K20C[14]|N16A|N22|N22B|R9M)/, // Honda VTEC Turbo и i-DTEC
  /^(?:4B40|4N1[345]|4M4[01]|4D56T|4G63T|4G64T)/, // Mitsubishi
  /^(?:MR16DDT|KR20DDET|VC-?T|VR30DDTT|VR38DETT|S[Rr]20DET|HR12DDT|YD2[25]|ZD30|M9R|K9K|R9M|M9T|YS23)/, // Nissan/Renault турбо и дизели
  /^(?:FA20F|FA24F|EJ20[5-8XYK]|EJ25[57]|FA20DIT|EE20)/, // Subaru турбо
  /^(?:ECOBOOST|GTDI|LTG|LSY|L3T|LUJ|LUV|LE2|LHU|LNF|LDK|LFV|LTG)/, // Ford EcoBoost, GM Ecotec турбо
  /^(?:JLH-?3G15TD|JLH-?4G20TD|BHE15|SQRE4T15|SQRF4J16|SQRF4J20|SQRD4T20|SQRD4T15|E4T15|4C20|GW4G15[BK]|GW4B15|GW4C20|GW4D20|GW4N20|GW4G15T|4G15T|JL473ZQ|JL476ZQ|JL486ZQ|BYD476ZQ|BYD487ZQ|476ZQ|487ZQ|472ZQ|HFC4GC|HFC4GA3-4)/, // китайские TD
  /^(?:EP6[CF]?DT|EP6[CF]?DTX|EB2A?DT|EB2DTS|DV[456]|DW1[02]|DW8|EP3)/, // PSA THP/PureTech turbo и HDi
  // Renault: семейства, которые выпускались ТОЛЬКО с наддувом. Завод пишет их
  // с маленькой «t» на конце (H5Ht, H5Ft, M5Mt), но каталоги запчастей суффикс
  // отбрасывают и отдают «H5H 460». Без этой строки правило «код без t —
  // атмосферный» уверенно записывало 1.3 TCe в атмосферные.
  /^(?:H5H|H5F|M5M|M5P)/, // Renault 1.3 TCe / 1.2 TCe / 2.0 TCe
  /^(?:PY-?VPTS|SH-?VPT[RS]|L3-?VDT|R2AA|Y6\d\d)/, // Mazda 2.5T, Mazdaspeed, Skyactiv-D
];

const ATMO_ENGINE_PATTERNS: RegExp[] = [
  /^(?:1NZ|2NZ|1ZZ|2ZZ|3ZZ|4ZZ|1AZ|2AZ|1AR|2AR|2ZR|3ZR|1NR-FE|2NR|M20A-FKS|M20A-FXS|A25A|2GR|3GR|4GR|5GR|1GR|2UZ|3UZ|1UR|2UR|3UR|1MZ|3MZ|1FZ|1HZ|2TR|1TR|3RZ|5VZ|1KR|2SZ|3SZ|1SZ|4A-FE|7A-FE|5A-FE|3S-FE|5S-FE|1JZ-GE|2JZ-GE|1G-FE)(?!.*T)/, // Toyota NA
  /^(?:G4F[ACDGLM]|G4N[ABCHL]|G4K[ADEJMN]|G6D[ABCEFGHJMN]|G6E[AB]|G4E[CDE]|G4G[CF]|G4J[PS]|G4H[EG]|G4L[AC]|G3L[AD]|GAMMA|NU|THETA(?!.*T))/, // Hyundai/Kia MPI/GDI (Smartstream G1.6 MPI G4FM, G2.0 MPI G4NL, G2.5 GDi G4KN)
  /^(?:K20A|K20Z|K24[AWVYZ]|R18[AZ]|R20[AZ]|L13[AZ]|L15[AZ]|L15B(?![7ADEZ])|J30A|J35|J37|D1[5-7]|B1[68]|B20|F2[0-3]|H2[2-3]|C3[0-5]|SOHC|VTEC(?!.*TURBO))/, // Honda NA
  /^(?:MR20D[DE]|MR18DE|HR1[56]DE|HR15|QR20DE|QR25DE|VQ2[0-5]|VQ3[57]|VQ40|KA24|VK4[56]|VK5[06]|CR1[024]|GA1[56]|SR20DE(?!T)|RB2[05]DE(?!T)|VG3[03]E(?!T))/, // Nissan NA
  /^(?:EJ20[123]|EJ25[123]|FB16|FB20|FB25|FA20D|FA24D|EZ30|EZ36|EL15|EN07)/, // Subaru NA
  /^(?:M4[0-4]|M5[0-4]|N4[0-6]|N5[123]|S5[04]|S6[25]|S85|M6[02]|M73|M70)/, // BMW NA
  // M276 — атмосферный 3.5 V6 (ML 350, E 350, S 350): раньше он попадал под
  // диапазон M270-278 турбированных и записывался в наддув. Турбо в этом ряду
  // M270, M271 (компрессор), M274, M278.
  /^(?:M11[1-3]|M10[4-6]|M27[236]|M15[0-9]|M13[7-8]|M16[6-8]|M26[6]|M27[1](?!.*T))/, // Mercedes NA
  /^(?:PE-?VPS|P5-?VPS|PY-?VPS|L3-?VE|LF-?[DV]E|L8|Z6|ZJ|ZY|SKYACTIV-?G|FS-?[DZ]E|KL-?[DZ]E|AJ-?V6)/, // Mazda NA (кроме 2.5T)
  // VW Group атмосферные MPI/FSI: BSE/BSF/BGU/CCSA (1.6 MPI), CFNA/CFNB/CLSA/CLRA/CWVA/CWVB (1.6 MPI), CHYA/CHYB (1.0 MPI), BUD/CGGA/CGGB/CMAA (1.4 MPI), BLR/BVY/BVZ/BLX/AXW (2.0 FSI), CBTA/CBUA (2.5 США), CDVA (3.6 FSI NA? нет — R36 без наддува), AZM/APK/AQY (2.0 8V).
  /^(?:BSE|BSF|BGU|BFQ|CCSA|CFN[AB]|CLS[A]?|CLR[A]?|CWV[AB]|CHY[AB]|BUD|CGG[AB]|CMA[A]?|BLR|BVY|BVZ|BLX|BLY|AXW|CBT[A]?|CBU[A]?|AZM|APK|AQY|AVU|BFQ|ALZ|CDV[A]?|BUB|BMY|EA211MPI)$/, // VW Group MPI/FSI без наддува
  /^(?:4G1[3589](?!T)|4G6[3479](?!T)|4G9[23]|4A9[01]|4B1[012](?!T)|6B31|6G7[2-5]|4J1[01]|3A9[01])/, // Mitsubishi NA
  /^(?:2111[0-9]|2112[0-9]|2117[0-9]|2170[0-9]|11182|11183|11186|11194|21083|2103|2106|2108|2110)/, // Lada
  /^(?:SQR47[37]F?|SQR48[14]F|SQRE4G1[56]|SQR372|SQR473|SQRE3T?10(?!T)|JL4G1[58]|JLC-?4G18|JLD-?4G2[04]|JL478Q|JL474Q|JL475Q|JL473Q(?!ZQ)|473QB|473QA|472QA|483QB|488QA|GW4G15(?![BKT])|HFC4GB|HFC4GA3-3|HFC4DA)/, // китайские атмосферники
  /^(?:EP6(?!.*T)|EP6C(?!.*T)|TU[135]|EW1[02]|ES9|EB2(?!.*DT)|EB2F|EC5|ET3|XU[57]|DV(?!\d))/, // PSA VTi/MPI
  // Узбекская сборка GM: B12D1/B12D2 (Spark 1.2), B15D2 (Cobalt, Nexia, Gentra
  // 1.5) и L2C — атмосферные, турбоверсий этих индексов не существует.
  /^(?:LFX|LGX|LLT|LY7|LE[59]|LEA|LZ4|LAT|L4[0-9]|LS[1-9]|LT1|L8[2-6]|LV[1-3]|LMG|L98|L59|LGZ|LFW|LCV|LUW|L2W|L2C|LXV|B1[25]D[12]|A1[2468]X|B1[46]X|Z1[2468]X|Z1[68]XE[PR]?)/, // GM/Opel NA (ECOTEC XER/XEP)
];

const TURBO_TEXT = /\b(?:TURBO|BITURBO|BI-TURBO|TWIN\s*TURBO|TWINPOWER|T-?GDI|TSI|TFSI|TDI|CRDI|CDI|DCI|D-?4D|ECOBOOST|GDIT|SIDI\s*TURBO|VC-?TURBO|S\/C|SUPERCHARGED|KOMPRESSOR|THP|PURETECH\s*1[13]0|TCE|DIG-?T|VTEC\s+TURBO|MULTIAIR\s+TURBO|JTS?D|HDI|TDCI|JTD|MJT|CDTI|DTEC|VGT|TCI|TGDI|TDS?|TURBODIESEL|КОМПРЕССОР|ТУРБО|ТУРБИРОВАНН\w*|ДИЗЕЛЬ\w*)\b/i;
// Числовые шильдики современных турбо-линеек: "35 TFSI", "250e", "M340i" не сюда —
// только маркетинговые пары «объём+T»: 1.5T, 2.0T, 1.6TD.
const DISPLACEMENT_TURBO = /\b\d(?:[.,]\d)?\s*T[DI]?\b/i;
const ATMO_TEXT = /\b(?:MPI|ATMO|ATMOSPHERIC|NATURALLY\s+ASPIRATED|АТМОСФЕРНЫЙ|АТМО)\b/i;

const compact = (value: string | undefined) => (value ?? "").toUpperCase().replace(/[^A-Z0-9-]/g, "");

/**
 * Заводские схемы кодировки, из которых наддув читается по структуре кода,
 * а не по списку: возвращает null, когда схема не распознана.
 *
 * Схемы привязаны к маркам.
 *
 * Схема читает наддув по одной букве суффикса, и без привязки к марке это
 * било по чужим машинам: у Honda «2.0i-VTEC» из каталога вырезался огрызок
 * «0I-VTEC», подходил под шаблон Toyota, буква T в «VTEC» объявляла мотор
 * турбированным — и так все Honda с i-VTEC. Обратная сторона той же ошибки:
 * «1.6T-GDI» без пробела давал «6T-GDI», суффикс «GDI» буквы T не содержит,
 * и турбомотор Kia объявлялся атмосферным с высшей уверенностью.
 */
const CODE_SCHEME_MAKES = {
  toyota: /^(?:TOYOTA|LEXUS|DAIHATSU|SCION)$/,
  nissan: /^(?:NISSAN|INFINITI|DATSUN)$/,
  mitsubishi: /^(?:MITSUBISHI|DODGE|CHRYSLER)$/,
  // Мотор H4M стоит и в Renault, и в Lada Vesta, и в Nissan Terrano — схема
  // общая для всего альянса.
  renault: /^(?:RENAULT|DACIA|LADA|NISSAN|DATSUN|INFINITI)$/,
  opel: /^(?:OPEL|VAUXHALL|CHEVROLET|BUICK|SAAB)$/,
  china: /^(?:CHANGAN|BYD|GEELY|CHERY|JAC|HAVAL|GREAT\s?WALL|EXEED|OMODA|JETOUR|LIFAN|BRILLIANCE|FAW|DONGFENG)$/,
} as const;

/** Схема применяется, когда марка неизвестна или входит в список схемы. */
const schemeAllows = (pattern: RegExp, make: string | null) => make === null || pattern.test(make);

/** make = null — код назван каталогом или техпаспортом, схему применяем без оглядки на марку. */
function aspirationByCodeScheme(code: string, make: string | null): { aspiration: EngineAspiration; scheme: string } | null {
  // Toyota / Lexus / Daihatsu: «1UR-FSE», «8AR-FTS», «2JZ-GTE», «1KD-FTV».
  // Буква T в суффиксе — турбина, Z — компрессор (4A-GZE).
  const toyota = schemeAllows(CODE_SCHEME_MAKES.toyota, make)
    ? code.match(/^(\d[A-Z]{1,3}|[A-Z]\d{2}[A-Z])-([A-Z]{2,4})$/)
    : null;
  if (toyota) {
    const suffix = toyota[2];
    if (/T/.test(suffix)) return { aspiration: "turbocharged", scheme: "Toyota: T в суффиксе кода — турбина" };
    if (/Z/.test(suffix)) return { aspiration: "turbocharged", scheme: "Toyota: Z в суффиксе кода — приводной компрессор" };
    return { aspiration: "naturally_aspirated", scheme: "Toyota: суффикс без T/Z — атмосферный" };
  }
  // Nissan / Infiniti: «VQ35DE», «VR30DDTT», «MR16DDT», «YD25DDTI».
  const nissan = schemeAllows(CODE_SCHEME_MAKES.nissan, make)
    ? code.match(/^([A-Z]{2}\d{2})([A-Z]{2,5})$/)
    : null;
  if (nissan) {
    const suffix = nissan[2];
    if (/T/.test(suffix)) return { aspiration: "turbocharged", scheme: "Nissan: T в суффиксе кода — турбина" };
    return { aspiration: "naturally_aspirated", scheme: "Nissan: суффикс без T — атмосферный" };
  }
  // Mitsubishi: «4G63T», «4B11T» — турбо, «4G63», «4B12» — атмо.
  // Кей-мотор 4A30 (Pajero Mini, Toppo BJ) шёл и атмосферным, и с турбиной
  // под одним и тем же кодом без буквы T: по коду наддув не читается.
  const mitsubishi = schemeAllows(CODE_SCHEME_MAKES.mitsubishi, make) && code !== "4A30" ? code.match(/^(4[A-Z]\d{2})([A-Z]*)$/) : null;
  if (mitsubishi) {
    if (/T/.test(mitsubishi[2])) return { aspiration: "turbocharged", scheme: "Mitsubishi: T после индекса — турбина" };
    if (/^4[A-Z]\d{2}$/.test(code) && !/^4[DMN]/.test(code)) return { aspiration: "naturally_aspirated", scheme: "Mitsubishi: индекс без T — атмосферный" };
  }
  // Renault / Dacia / Lada Vesta 1.6 H4M: «H5FT», «M5MT», «F4RT» — турбо (t в конце), «K4M», «F4R», «H4M» — атмо.
  const renault = schemeAllows(CODE_SCHEME_MAKES.renault, make) ? code.match(/^([A-Z]\d[A-Z])([A-Z]?)$/) : null;
  if (renault) {
    if (renault[2] === "T") return { aspiration: "turbocharged", scheme: "Renault: t в конце кода — TCe" };
    if (/^[KMFR]9/.test(code)) return { aspiration: "turbocharged", scheme: "Renault: дизельная серия 9 — dCi" };
    if (renault[2] === "") return { aspiration: "naturally_aspirated", scheme: "Renault: код без t — атмосферный" };
  }
  // Opel / Chevrolet Europe: «A14NET», «A20NFT», «B16LET» — турбо; «A16XER», «Z18XER» — атмо; «A20DTH» — дизель.
  const opel = schemeAllows(CODE_SCHEME_MAKES.opel, make) ? code.match(/^([ABZ]\d{2})([A-Z]{3,4})$/) : null;
  if (opel) {
    if (/T/.test(opel[2])) return { aspiration: "turbocharged", scheme: "Opel: T в суффиксе — турбина" };
    if (/^X/.test(opel[2])) return { aspiration: "naturally_aspirated", scheme: "Opel: X-серия ECOTEC — атмосферный" };
  }
  if (!schemeAllows(CODE_SCHEME_MAKES.china, make)) return null;
  // Changan / BYD / Geely: «JL476ZQ», «BYD476ZQA», «476ZQA» — ZQ = турбо; «JL478QEE», «473QB» — атмо.
  if (/^(?:JL|BYD)?\d{3}ZQ/.test(code)) return { aspiration: "turbocharged", scheme: "Changan/BYD: ZQ в коде — турбина" };
  if (/^(?:JL|BYD)?\d{3}Q[A-Z]*$/.test(code)) return { aspiration: "naturally_aspirated", scheme: "Changan/BYD: Q без Z — атмосферный" };
  // Chery: «SQRE4T15» — T = турбо; «SQRE4G16», «SQR481F» — атмо; F4J — 1.6T/2.0T.
  if (/^SQR[A-Z]?\d?T\d{2}/.test(code) || /^SQRF4J/.test(code) || /^SQRD4T/.test(code)) return { aspiration: "turbocharged", scheme: "Chery: T/F4J в коде — турбина" };
  if (/^SQR(?:E4G|4\d{2}F?|D4G)/.test(code)) return { aspiration: "naturally_aspirated", scheme: "Chery: G-серия — атмосферный" };
  // Great Wall / Haval: GW4G15 — атмо; GW4G15B/K, GW4B15, GW4C20, GW4D20 — турбо.
  if (/^GW4(?:G15[BKT]|B15|C20|D20|N20)/.test(code)) return { aspiration: "turbocharged", scheme: "Great Wall: серии B15/C20/G15B — турбина" };
  if (/^GW4G1[35]$/.test(code)) return { aspiration: "naturally_aspirated", scheme: "Great Wall: GW4G13/15 — атмосферный" };
  return null;
}

/**
 * Хвосты рекламных обозначений, которые кодом двигателя не являются.
 *
 * В строке каталога «CR-V 2.0i-VTEC 2WD» шаблон кода находит «0I-VTEC»: цифра
 * литража, буква впрыска и техбуквы. Такой огрызок ничего не значит, но
 * попадал в схемы кодировки и решал судьбу мотора.
 */
const MARKETING_SUFFIX = /-(?:VTEC|GDI|TGDI|TSI|TFSI|TDI|CRDI|MPI|GDCI|VVT|VVTI|MIVEC|DOHC|SOHC|SKYACTIV|BLUEHDI)$/;

/** Из свободного текста (комплектация, заметка Olyslager) вынимаются похожие на коды моторов токены. */
function extractEngineCodeTokens(text: string): string[] {
  const upper = (text ?? "").toUpperCase();
  const found = new Set<string>();
  for (const match of upper.matchAll(/\b(\d[A-Z]{1,3}-[A-Z]{2,4}|[A-Z]{2}\d{2}[A-Z]{2,5}|4[A-Z]\d{2}T?|[A-Z]\d[A-Z]T?|[ABZ]\d{2}[A-Z]{3,4}|(?:JL|BYD)?\d{3}Z?Q[A-Z0-9]*|SQR[A-Z0-9]{3,8}|GW4[A-Z0-9]{3,6}|JLH-?\d[A-Z]\d{2}TD|G4[A-Z]{2}|G6[A-Z]{2}|D4[A-Z]{2}|[NBSM]\d{2}[A-Z]?\d?|OM\d{3}|EP6[A-Z]*|EB2[A-Z]*|DV\d[A-Z]*|DW1[02]|EA\d{3}|[KMR]9[KMRT]|H[45][A-Z]T?|F4R[T]?|K4M|M4R|L15[A-Z]\d?|K2[04][A-Z]\d?|R1[68][A-Z]|FA2[04][A-Z]|FB2[05]|EJ2[05]\d)\b/g)) {
    const token = match[1];
    // Огрызок литража: «2.0i-VTEC» → «0I-VTEC», «1.6T-GDI» → «6T-GDI».
    // Отсекаем и по десятичной точке слева, и по рекламному хвосту справа.
    const beforeIndex = (match.index ?? 0) - 1;
    const precededByDecimal = beforeIndex >= 1 && /[.,]/.test(upper[beforeIndex]) && /\d/.test(upper[beforeIndex - 1]);
    if (precededByDecimal || MARKETING_SUFFIX.test(token)) continue;
    found.add(token);
  }
  return [...found];
}

const POWER_DENSITY_TURBO_KW_PER_L = 78;
const POWER_DENSITY_ATMO_KW_PER_L = 60;

export function detectEngineAspiration(signals: AspirationSignals): AspirationResult {
  if (/^yes$/i.test(signals.nhtsaTurbo?.trim() ?? "")) {
    return { aspiration: "turbocharged", confidence: "high", reason: "VIN-декодер NHTSA явно указывает Turbo" };
  }

  // Текст, который писал человек или производитель на шильдике: по нему можно
  // судить о наддуве. Каталожные заметки сюда не попадают — только в codeText.
  const marketingText = [signals.engineDescription, signals.trim, signals.series, signals.model]
    .filter(Boolean)
    .join(" ");
  const codeText = [marketingText, signals.catalogText].filter(Boolean).join(" ");
  // Код, названный каталогом или техпаспортом, и код, выдранный из рекламной
  // строки, — разного качества. Первому схема кодировки верит при любой марке:
  // «1UR-FSE» ни на что другое не похож. Второму — только когда марка сходится
  // со схемой, иначе хвост чужого обозначения решает судьбу мотора.
  const namedCodes = (signals.engineCodes ?? []).map(compact).filter(Boolean);
  const textCodes = extractEngineCodeTokens(codeText).map(compact).filter((code) => code && !namedCodes.includes(code));
  // Код, противоречащий объёму из техпаспорта, отбрасывается до всех выводов.
  // Механик видел «Код двигателя 1JZ-GE» на машине с 4292 см³ — рядную
  // «шестёрку» 2,5 л вместо V8 4,3. Тип наддува при этом угадывался верно, но
  // человек верит подписи целиком и по ней же сверяет объём заливки.
  const codes = [...namedCodes, ...textCodes]
    .filter((code) => engineCodeFitsDisplacement(code, signals.engineDisplacementCc));
  for (const code of codes) {
    if (TURBO_ENGINE_PATTERNS.some((pattern) => pattern.test(code))) {
      return { aspiration: "turbocharged", confidence: "high", reason: `Код двигателя ${code} — турбированная серия` };
    }
    if (ATMO_ENGINE_PATTERNS.some((pattern) => pattern.test(code))) {
      return { aspiration: "naturally_aspirated", confidence: "high", reason: `Код двигателя ${code} — атмосферная серия` };
    }
  }
  const makeName = (signals.make ?? "").trim().toUpperCase();
  for (const code of codes) {
    // Названный код читается по любой схеме, вытащенный из текста — только по
    // схеме своей марки.
    // Названный код читается любой схемой, только когда марка неизвестна:
    // иначе ниссановская схема объясняла бы мотор Chevrolet, и менеджер
    // видел бы верный ответ с чужим обоснованием. Код из свободного текста
    // всегда сверяется с маркой.
    const byScheme = aspirationByCodeScheme(code, namedCodes.includes(code) && !makeName ? null : makeName);
    if (!byScheme) continue;
    // Написанное в обозначении надёжнее вывода по одной букве суффикса: если
    // схема говорит «атмосферный», а в комплектации стоит T-GDI или TSI —
    // верим обозначению. Схема читает код, который каталоги регулярно
    // обрезают, а «T-GDI» человек или каталог написал целиком.
    if (byScheme.aspiration === "naturally_aspirated" && TURBO_TEXT.test(marketingText)) {
      return {
        aspiration: "turbocharged",
        confidence: "medium",
        reason: "В обозначении двигателя указан наддув (TSI/T-GDI/TDI и подобные)",
      };
    }
    // Схемы кодировки читают наддув по суффиксу, а каталоги запчастей суффикс
    // регулярно обрезают: «H5Ht 460» приходит как «H5H». Если по коду вышло
    // «атмосферный», а мотор выдаёт турбированную удельную мощность, верим
    // физике — литр атмосферного бензинового мотора столько не даёт.
    if (byScheme.aspiration === "naturally_aspirated") {
      const litres = Number(signals.engineDisplacementCc) / 1000;
      const kw = Number(signals.enginePowerKw);
      if (signals.fuelType !== "diesel" && Number.isFinite(litres) && litres >= 0.6 && Number.isFinite(kw) && kw > 0
        && kw / litres >= POWER_DENSITY_TURBO_KW_PER_L) {
        return {
          aspiration: "turbocharged",
          confidence: "medium",
          reason: `Удельная мощность ${Math.round(kw / litres)} кВт/л — наддув, хотя код ${code} записан без суффикса турбины (каталоги его обрезают)`,
        };
      }
    }
    return { aspiration: byScheme.aspiration, confidence: "high", reason: `Код двигателя ${code} — ${byScheme.scheme}` };
  }

  if (TURBO_TEXT.test(marketingText) || DISPLACEMENT_TURBO.test(marketingText)) {
    return { aspiration: "turbocharged", confidence: "medium", reason: "Обозначение комплектации указывает на наддув (TSI/TFSI/T-GDI/…)" };
  }
  if (ATMO_TEXT.test(marketingText)) {
    return { aspiration: "naturally_aspirated", confidence: "medium", reason: "Обозначение комплектации указывает на атмосферный впуск (MPI)" };
  }

  const year = Number(signals.year);
  const make = (signals.make ?? "").trim().toUpperCase();
  const diesel = signals.fuelType === "diesel";
  if (diesel && (!Number.isFinite(year) || year >= 1995)) {
    return { aspiration: "turbocharged", confidence: "medium", reason: "Дизель после 1995 года практически всегда турбированный" };
  }

  // Удельная мощность: атмосферные бензиновые моторы редко выдают больше
  // 60 кВт/л, турбированные — редко меньше 78 кВт/л.
  const displacementL = Number(signals.engineDisplacementCc) / 1000;
  const powerKw = Number(signals.enginePowerKw);
  if (!diesel && Number.isFinite(displacementL) && displacementL >= 0.6 && Number.isFinite(powerKw) && powerKw > 0) {
    const density = powerKw / displacementL;
    if (density >= POWER_DENSITY_TURBO_KW_PER_L) {
      return { aspiration: "turbocharged", confidence: "medium", reason: `Удельная мощность ${Math.round(density)} кВт/л — характерна для наддува` };
    }
    if (density <= POWER_DENSITY_ATMO_KW_PER_L) {
      return { aspiration: "naturally_aspirated", confidence: "medium", reason: `Удельная мощность ${Math.round(density)} кВт/л — характерна для атмосферного мотора` };
    }
    // Спорная зона 60–78 кВт/л у европейской марки: малые бензиновые моторы
    // там давно все с наддувом — TSI, EcoBoost, THP, SIDI. Ограничение по
    // литражу обязательно: крупные атмосферники вроде Mercedes M276 3.5
    // выдают ту же удельную мощность, и записывать их в турбо нельзя.
    const make = (signals.make ?? "").trim().toUpperCase();
    if (displacementL <= 2.5 && Number.isFinite(year) && year >= 2013
      && /^(?:VOLKSWAGEN|SKODA|SEAT|AUDI|OPEL|VAUXHALL|FORD|PEUGEOT|CITROEN|RENAULT|ALFA\s?ROMEO|FIAT|CHEVROLET|CADILLAC|JEEP|CHERY|HAVAL|GREAT\s?WALL|GEELY|CHANGAN|JAC|EXEED|OMODA|JETOUR|BYD|FAW|DONGFENG)$/.test(make)) {
      return {
        aspiration: "turbocharged",
        confidence: "low",
        reason: `Удельная мощность ${Math.round(density)} кВт/л на ${displacementL.toFixed(1)} л: у этой марки такие моторы идут с наддувом`,
      };
    }
  }

  // Эпоха бренда: у японских марок до середины 2010-х бензиновые моторы без
  // турбо-маркера — атмосферные (исключения перечислены явно).
  const model = (signals.model ?? "").trim().toUpperCase();
  const eraRules: Array<{ makes: RegExp; until: number; exceptions: RegExp; label: string }> = [
    { makes: /^(?:TOYOTA|LEXUS|SCION|DAIHATSU)$/, until: 2016, exceptions: /\b(?:SUPRA|GR\b|CELICA\s+GT-?FOUR|MR2\s+TURBO|CHASER|MARK\s+II\s+TOURER\s+V|SOARER|ARISTO|CRESTA|1JZ|2JZ|GT-?T|TWIN\s*TURBO)/, label: "Toyota/Lexus до 2016 года турбобензиновых моторов не ставили" },
    { makes: /^(?:HONDA|ACURA)$/, until: 2014, exceptions: /\b(?:RDX|TYPE\s*R|CIVIC\s+TURBO)/, label: "Honda/Acura до 2015 года: бензиновые моторы атмосферные" },
    { makes: /^(?:NISSAN|INFINITI)$/, until: 2015, exceptions: /\b(?:GT-?R|JUKE|SKYLINE\s+GT|300ZX|Z32|SILVIA|S1[345]|180SX|200SX|STAGEA|CEDRIC|GLORIA|Y3[34]|Q50|Q60)/, label: "Nissan/Infiniti до 2016 года: бензиновые моторы атмосферные" },
    { makes: /^(?:MAZDA)$/, until: 2015, exceptions: /\b(?:CX-?7|MAZDASPEED|MPS|RX-?7|MILLENIA|2\.5\s*T)/, label: "Mazda до 2016 года: бензиновые моторы атмосферные (кроме CX-7/MPS)" },
    { makes: /^(?:HYUNDAI|KIA)$/, until: 2010, exceptions: /\b(?:GENESIS\s+COUPE|VELOSTER)/, label: "Hyundai/Kia до 2011 года: бензиновые моторы атмосферные" },
    { makes: /^(?:LADA|VAZ|ВАЗ|UAZ|GAZ|ГАЗ)$/, until: 2100, exceptions: /^$/, label: "Lada/UAZ/GAZ: бензиновые моторы атмосферные" },
    { makes: /^(?:CHEVROLET|RAVON|DAEWOO|UZ-?DAEWOO)$/, until: 2012, exceptions: /\b(?:CRUZE\s+1\.4|CORVETTE|CAMARO\s+ZL1|COBALT\s+SS|HHR\s+SS|SS\b)/, label: "Chevrolet/Daewoo до 2013 года: бензиновые моторы атмосферные" },
  ];
  if (!diesel && make) {
    const rule = eraRules.find((entry) => entry.makes.test(make));
    if (rule && (!Number.isFinite(year) || year <= rule.until) && !rule.exceptions.test(`${model} ${marketingText}`)) {
      return { aspiration: "naturally_aspirated", confidence: "medium", reason: rule.label };
    }
  }

  // Последняя ступень: крупный бензиновый мотор японской или корейской марки
  // без единого признака наддува. У этих производителей турбо ставят на
  // моторы до 1,8 литра и всегда подписывают его в обозначении — T-GDI, TSI,
  // Turbo, VC-Turbo, — а двухлитровые и больше идут атмосферными. Правило
  // грубое и потому отдаётся с низкой уверенностью, но «атмосферный,
  // предположительно» полезнее приёмщику, чем «не определён»: от типа
  // двигателя зависит совет по вязкости при большом пробеге.
  const litres = Number(signals.engineDisplacementCc) / 1000;
  // Немецкие премиум-марки: с середины десятых атмосферных бензиновых моторов
  // у них практически не осталось — весь ряд перешёл на наддув. Ошибка в эту
  // сторону безопасна: турбомотору советник вязкость не загущает, а вот
  // атмосферный, принятый за турбо, просто не получит подсказки про пробег.
  if (!diesel && make && Number.isFinite(year) && year >= 2013
    && /^(?:MERCEDES(?:-BENZ)?|BMW|AUDI|VOLVO|PORSCHE|MINI)$/.test(make)) {
    return {
      aspiration: "turbocharged",
      confidence: "low",
      reason: "У этой марки с середины десятых бензиновые моторы идут с наддувом",
    };
  }
  // Год обязателен и ограничен: с начала двадцатых японцы и корейцы ставят
  // наддув и на средние объёмы — Camry 2024 2.4 уже турбированная (T24A-FTS).
  // Для машин тех лет правило молчит, и это верно: лучше «не определён», чем
  // уверенное «атмосферный» на турбомоторе.
  if (!diesel && make && Number.isFinite(litres) && litres >= 1.8
    && Number.isFinite(year) && year <= 2021
    && /^(?:TOYOTA|LEXUS|SCION|DAIHATSU|HONDA|ACURA|NISSAN|INFINITI|MAZDA|MITSUBISHI|SUBARU|SUZUKI|HYUNDAI|KIA|GENESIS)$/.test(make)
    && !TURBO_TEXT.test(marketingText) && !DISPLACEMENT_TURBO.test(marketingText)) {
    return {
      aspiration: "naturally_aspirated",
      confidence: "low",
      reason: `Мотор ${litres.toFixed(1)} л без обозначения наддува: у этой марки турбо ставят на моторы поменьше и подписывают в названии`,
    };
  }

  return { aspiration: "unknown", confidence: "low", reason: "Недостаточно данных: нужен код двигателя, мощность или комплектация" };
}

export function aspirationLabel(aspiration: EngineAspiration): string {
  if (aspiration === "turbocharged") return "Турбированный";
  if (aspiration === "naturally_aspirated") return "Атмосферный";
  return "Не определён";
}

/**
 * Строка «Тип двигателя» для кабинета менеджера.
 *
 * К выводу о наддуве приклеивалась заметка справочника масла целиком — а она
 * бывает в тысячу знаков: перечисление рынков, кузовов, интервалов замены.
 * Менеджер за стойкой видел вместо ответа простыню и переставал её читать.
 * Оставляем сам вывод и короткое название модификации, по которой он сделан:
 * у одной модели бывают и атмосферная, и турбоверсия, и знать, о какой речь,
 * действительно нужно.
 */
export function aspirationReason(reason: string, modificationNote: string | undefined): string {
  const note = (modificationNote ?? "").trim();
  // Заметка справочника — не всегда строка каталога: там бывает и служебное
  // «Подобрано по коду двигателя … (MANN-FILTER): …». Приклеиваем хвост,
  // только когда каталог назвал именно модификацию — годы выпуска отличают
  // её от служебного текста надёжнее всего.
  const parts = note ? parseModificationLabel(note) : null;
  if (!parts?.years) return reason.trim();
  const label = [parts.title, parts.years].filter(Boolean).join(" · ");
  const short = label.length <= 60 ? label : `${label.slice(0, 60).replace(/[\s·,]+\S*$/, "")}…`;
  return `${reason.trim()} · модификация: ${short}`;
}
