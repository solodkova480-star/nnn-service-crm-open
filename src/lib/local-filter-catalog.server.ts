import "server-only";

import type { ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
import type { FilterLookupQuery } from "./filter-fallbacks.server.ts";
import { resolveBrand } from "./brand-registry.ts";

/**
 * Ручная база кросс-номеров для машин, которых нет ни в одном автоматическом
 * каталоге (свежие китайцы вне TecDoc). Номера собраны по OEM-каталогам и
 * подтверждённым кросс-референсам; помечаются как «кандидат» (confidence
 * catalog) — перед продажей менеджер сверяет по машине.
 */

type CuratedEntry = {
  make: string;
  modelPattern: RegExp;
  yearFrom?: number;
  yearTo?: number;
  /** Только для этого мотора: код или объём. Без кода/объёма в запросе запись с такими условиями не срабатывает. */
  engineCodes?: RegExp;
  ccFrom?: number;
  ccTo?: number;
  note: string;
  filters: Partial<Record<keyof ServiceFilterRecommendations, string[]>>;
  /** Кто и когда занёс — для карточки «подтверждено NNN Service». */
  addedBy?: string;
  addedAt?: string;
};

const SOURCE = "Ручная база CRM · OEM кросс-номера";

const CURATED: CuratedEntry[] = [
  // ── Hyundai / Kia Smartstream G1.5 MPi (G4FL) — КНР и Индия ───────────────
  // Каталоги TecDoc мотора не знают и по имени модели подставляли SM 121 —
  // накручиваемый фильтр 1.6 MPi; на Seltos 1.5 он не встал (Алматы, 16.09.2026).
  // Smartstream (G4FL 1.5, G4FM 1.6, G4FP 1.6T) — картридж 26350-2M000:
  // SCT → SH 4109 P (Elantra VII 1.6 G4FM), продавцы OEM указывают Elantra 1.5 / K3.
  // Прямого каталога Kia China по G4FL нет — поэтому не «exact»: сверить по снятому.
  {
    make: "Kia",
    modelPattern: /^(SELTOS|KX3|K3|CERATO|SONET|CARENS)\b/,
    yearFrom: 2019,
    engineCodes: /^G4FL$/i, ccFrom: 1490, ccTo: 1500,
    note: "Smartstream G1.5 MPi (G4FL): картридж 26350-2M000 — по семейству Smartstream, сверьте по снятому фильтру",
    filters: { oil: ["SH 4109 P", "26350-2M000"] },
    addedBy: "Claude по кроссам SCT (26350-2M000 → SH 4109 P) и листингам OEM для Elantra 1.5 / K3; накручиваемый SM 121 на Seltos 1.5 не встал (Баука, 16.09.2026)",
    addedAt: "17.09.2026",
  },
  {
    make: "Hyundai",
    modelPattern: /^(CRETA|IX25|ELANTRA|LINGDONG|VERNA|ACCENT|STARGAZER)\b/,
    yearFrom: 2019,
    engineCodes: /^G4FL$/i, ccFrom: 1490, ccTo: 1500,
    note: "Smartstream G1.5 MPi (G4FL): картридж 26350-2M000 — по семейству Smartstream, сверьте по снятому фильтру",
    filters: { oil: ["SH 4109 P", "26350-2M000"] },
    addedBy: "Claude по кроссам SCT и семейству Smartstream",
    addedAt: "17.09.2026",
  },
  // Кузов SP2 (Seltos / KX3 Aopao): воздушный и салонный — по кузову, мотор
  // не влияет. SCT: Seltos 2.0/1.6T → SB 2395 / SB 2420 (OEM 28113-Q5000),
  // салонный SA 1338 / SAK 338 (OEM 97133-J9000). Китайский SP2c — тот же кузов.
  {
    make: "Kia",
    modelPattern: /^(SELTOS|KX3)\b/,
    yearFrom: 2019,
    note: "Кузов SP2/SP2c (Seltos, KX3 Aopao): те же, что SCT даёт для Seltos 2.0/1.6T — воздушный 28113-Q5000, салонный 97133-J9000",
    filters: { air: ["SB 2395", "28113-Q5000"], cabin: ["SA 1338", "97133-J9000"] },
    addedBy: "Claude по каталогу SCT (Seltos SP2 2.0 MPi / 1.6 T-GDi) и кроссам OEM → SCT",
    addedAt: "17.09.2026",
  },
  {
    make: "BYD",
    modelPattern: /^YUAN\b/,
    yearFrom: 2016,
    yearTo: 2019,
    note: "BYD Yuan 1.5 (двигатель 473QA/476ZQA, платформа F3)",
    filters: {
      oil: ["473QA-1017010", "487ZQA1017100"],
      cabin: ["BYD476ZQA"],
    },
  },
  // Масляные фильтры BYD по семействам моторов (подтверждено: masuma.ru,
  // kalininauto.ru, mahina.in.ua). Салонный DM-i-семейства — по дилерским
  // наборам ТО.
  {
    make: "BYD",
    modelPattern: /^(SONG PRO|SONG MAX|SONG PLUS|SONG L|QIN PLUS|QIN PRO|QIN\b|HAN\b|TANG\b|SEAL U|SEAL DM|SEAL DM-I|DESTROYER|FRIGATE|LEOPARD|SEALION 0?[56]|SEALION 7 DM|YUAN PLUS DM)/,
    yearFrom: 2018,
    note: "BYD с моторами 1.5 BYD472QA (DM-i) / 1.5T BYD476ZQA / 2.0T BYD487ZQA — масляный по семейству, салонный DM-i",
    filters: {
      oil: ["476ZQA-1017100", "472ZQA-1017100", "487ZQA1017100"],
      air: ["TA5-1109210"],
      cabin: ["SA2FC-8121211-E1"],
    },
  },
  {
    make: "BYD",
    modelPattern: /^(S6|S7)\b/,
    yearFrom: 2011,
    yearTo: 2019,
    note: "BYD S6 / S7 — салонный 10513433-00 (mahina, hot-parts)",
    filters: { cabin: ["10513433-00"] },
  },
  {
    make: "BYD",
    modelPattern: /^(F3|F3R|G3|G3R|L3|F5|SU RUI|SURUI)\b/,
    yearFrom: 2005,
    yearTo: 2019,
    note: "BYD F3 / F3R (и G3 / L3 / F5 на платформе F3) — салонный BYDF3-8121001 / 10143998-00 (kitaec, autocraft)",
    filters: { cabin: ["BYDF3-8121001", "10143998-00"] },
  },
  {
    make: "BYD",
    modelPattern: /^(S6|S7|S8|M6|G5|G6|F6|F0|SU RUI|SURUI|L3|G3R?|F5|SONG\b|SONG PRO|YUAN\b)/,
    yearFrom: 2008,
    yearTo: 2019,
    note: "BYD с моторами 1.5 473QB / 1.5T 476ZQA / 2.0 483QB — масляный по семейству",
    filters: { oil: ["476ZQA-1017100", "473QA-1017010", "487ZQA1017100"] },
  },
  {
    make: "JAC",
    modelPattern: /^(S3|S4|JS4|S5|S7|J7|JS6|JS8|J5|J6|T6|T8|SHUAILING|REFINE|SEI|X4|X7|X8|A5|J7 PLUS)\b/,
    yearFrom: 2013,
    note: "JAC с моторами HFC4GB2.3/2.4 (1.5/1.6) и 1.5T HFC4GC1.6D / 2.0T HFC4GA3-4D — масляный по семейству",
    filters: { oil: ["1017110GH030"] },
  },
  {
    make: "JAC",
    modelPattern: /^(T6|T8|T8 PRO|T9|SHUAILING T6|SHUAILING T8|SHUAILING|FRISON|HUNTER)\b/,
    yearFrom: 2015,
    note: "JAC T6 / T8 / T8 Pro / T9 — салонный 8104102P3010 (rem.ru, texkom); масляный дизеля 1.9 TCI 1010320FD020",
    filters: { cabin: ["8104102P3010", "8104102P306AA"], oil: ["1010320FD020"] },
  },
  {
    make: "JAC",
    modelPattern: /^(S3|S2|J7|JS4|S4|JS3|S3 PRO|J4|HEYUE)\b/,
    yearFrom: 2014,
    note: "JAC S3 / J7 / JS4 (Москвич 3) — салонный 8126100U8510-25 (угольный 8114010U8520), воздушный 1109120U2210 (zakazauto.kz, avtoall)",
    filters: { air: ["1109120U2210"], cabin: ["8126100U8510-25", "8114010U8520"] },
  },
  {
    make: "Geely",
    modelPattern: /^(CK|CK2|MK|MK CROSS|EC7|EMGRAND\b(?!\s*(?:X7|GT|GS|GL|7\b))|EMGRAND EC7|FREE CRUISER|ZIYOUJIAN|KING ?KONG|JINGYING|JY)\b/,
    yearFrom: 2005,
    yearTo: 2018,
    note: "Geely CK / MK / Emgrand EC7 — салонный 1018002773 (autopiter, avtoall)",
    filters: { cabin: ["1018002773"] },
  },
  {
    make: "Geely",
    modelPattern: /^(MK|MK CROSS|GC6|KING ?KONG|JINGANG|JINGYING|JY)\b/,
    yearFrom: 2005,
    yearTo: 2018,
    note: "Geely MK / MK Cross / GC6 — воздушный 1016000577 (akgs.market, planetavto)",
    filters: { air: ["1016000577"] },
  },
  {
    make: "Geely",
    modelPattern: /^(FC|VISION|YUANJIN|YJ|SC7|SL|GC7|GC6|SOLANO|EC7|EC8|EMGRAND EC7|EMGRAND EC8|EMGRAND\b(?!\s*(?:X7|GT|GS|GL|7\b))|SC|SC5|SC5-RV|SC3)\b/,
    yearFrom: 2006,
    yearTo: 2020,
    note: "Geely Vision / FC / SC7 / GC7 / Emgrand EC7/EC8 (JL4G15/JL4G18) — воздушный 1064000180 (yurbel, autocraft)",
    filters: { air: ["1064000180"] },
  },
  {
    make: "Geely",
    modelPattern: /^(GX2|LC|LC CROSS|PANDA|GC2)\b/,
    yearFrom: 2009,
    yearTo: 2018,
    note: "Geely LC / Panda / GC2 / GX2 (LC Cross) — воздушный 1016003787, салонный 1017008095 (mahina, kitaychik)",
    filters: { air: ["1016003787"], cabin: ["1017008095"] },
  },
  {
    make: "Geely",
    modelPattern: /^(GS|GL|EMGRAND GS|EMGRAND GL)\b/,
    yearFrom: 2015,
    note: "Geely Emgrand GS / GL 1.3T/1.4T/1.8 — воздушный 2032009600",
    filters: { air: ["2032009600"] },
  },
  {
    make: "Changan",
    modelPattern: /^(ALSVIN|ALSVIN V\d|ALSVIN SALOON)\b/,
    yearFrom: 2018,
    note: "Changan Alsvin (2018+) 1.5 JL473QF — воздушный 1109190-BS01, салонный 8119030-BS01, масляный 1012010-H01 (дилерский каталог)",
    filters: { oil: ["1012010-H01"], air: ["1109190-BS01"], cabin: ["8119030-BS01"] },
  },
  {
    make: "Changan",
    modelPattern: /^(EADO PLUS|EADO XT|EADO DT|EADO ET|EADO II|EADO\b)/,
    yearFrom: 2018,
    note: "Changan Eado Plus / XT (2018+) — воздушный C201014-0101 (1109190BS01), салонный C211F280103-2303-AA (8119030BS01) (changan-shop.ru)",
    filters: { air: ["C201014-0101", "1109190BS01"], cabin: ["C211F280103-2303-AA", "8119030BS01"] },
  },
  {
    make: "Changan",
    modelPattern: /^(CS75|CS75 PLUS|CS85|CS85 COUPE|CS95|CS95 PLUS|UNI-K|UNI-T|UNI-V|RAETON CC)\b/,
    yearFrom: 2018,
    note: "Changan 1.5T JL476ZQCF / 1.8T / 2.0T JL486ZQ3 — масляный 1012010A02AB (кросс LUZAR LOF 3014, K003-2300)",
    filters: { oil: ["1012010A02AB", "K003-2300"] },
  },
  {
    make: "Changan",
    modelPattern: /^(CS35|CS35 PLUS|EADO|EADO PLUS|CS55|CS55 PLUS|CS15)\b/,
    yearFrom: 2013,
    note: "Changan 1.5/1.6 JL478QEE / 1.4T JL473ZQ — масляный H15002-1000-AB",
    filters: { oil: ["H15002-1000-AB"] },
  },
  {
    make: "Jetour",
    modelPattern: /^X90\b/,
    yearFrom: 2021,
    note: "Jetour X90 / X90 Plus (платформа Chery, двигатели SQRF4J16/SQRF4J20/E4T15)",
    filters: {
      oil: ["JX0706A3", "480-1012010", "473H1012010"],
      air: ["F08-1109111HD"],
      cabin: ["8025530200", "F188107041"],
    },
  },
  {
    make: "Jetour",
    modelPattern: /^X70\b/,
    yearFrom: 2018,
    note: "Jetour X70 / X70 Plus (платформа Chery T1D)",
    filters: {
      oil: ["480-1012010", "473H1012010"],
      cabin: ["8025530200", "F018107048AB"],
    },
  },
  {
    make: "Lixiang",
    modelPattern: /^(ONE|L6|L7|L8|L9)\b/,
    yearFrom: 2019,
    note: "Li Auto EREV — фильтры генератора 1.2T/1.5T, только оригинал Li Auto",
    filters: {
      // Официальных кросс-номеров в открытых каталогах нет; масляный
      // оригинал L-серии по дилерскому EPC.
      oil: ["S1015100"],
    },
  },
  {
    make: "Lixiang",
    modelPattern: /^(L7|L6)\b/,
    yearFrom: 2022,
    note: "Li L7 / L6 — салонный X0390000206 (275×239×35)",
    filters: { cabin: ["X0390000206"] },
  },
  {
    make: "Lixiang",
    modelPattern: /^(L8|L9)\b/,
    yearFrom: 2022,
    note: "Li L8 / L9 — салонный X0190000044 (270×250×30), воздушный генератора X0129150063",
    filters: { air: ["X0129150063"], cabin: ["X0190000044"] },
  },
  {
    make: "Jetour",
    modelPattern: /^(T2|T1|DASHING|T-?2)\b/,
    yearFrom: 2022,
    note: "Jetour T2 / Dashing — салонный F018107048AB / F018107048AC / F188107041 (nordfil, kitzapchasti)",
    filters: { cabin: ["F018107048AB", "F018107048AC", "F188107041"] },
  },
  // Масляный фильтр привязан к семейству двигателя, а у китайских марок их
  // немного. Старые Chery (Acteco SQR477/481/484, 1.5–2.0) и малолитражки
  // (473, 1.1–1.3) — OEM-номера по семейству; каталоги эти модели знают
  // только по воздушному/салонному.
  {
    make: "Chery",
    modelPattern: /^(A3|M11|M12|SKIN|A5|FORA|ELARA|CHANCE|NICHE|A15|AMULET|B11|EASTAR|BOSS|B14|CROSSEASTAR|CROSS|TIGGO T11|TIGGO\b(?!\s*[2-9])|T11|J11|RUIHU|TENGO|KARRY|OVE|ALVE|CIELO|V5|ORIENTAL SON|A21|A11|WINDCLOUD|COWIN|E5|ARRIZO 7|ARRIZO 3|AURORA|DESTINY)\b/,
    yearFrom: 2003,
    yearTo: 2019,
    note: "Chery с двигателями Acteco 1.5–2.0 (SQR477F/481F/484F/E4G16) — масляный фильтр общий для семейства",
    filters: { oil: ["481H-1012010"] },
  },
  {
    make: "Chery",
    modelPattern: /^(TIGGO\s*[2-9]|TIGGO\s*(?:4|7|8)\s*PRO|ARRIZO\s*(?:5|6|8)|ARRIZO\s*(?:M7|GX|5 PLUS)|FX|OMODA|EXEED)\b/,
    yearFrom: 2016,
    note: "Chery с двигателями 1.5T SQRE4T15B/C, 1.6T SQRF4J16, 2.0T SQRF4J20 — масляный по семейству (JX0706A3 для 1.6T/2.0T, 480-1012010/473H1012010 для 1.5T)",
    filters: { oil: ["480-1012010", "473H1012010", "JX0706A3"] },
  },
  {
    make: "Chery",
    modelPattern: /^(B11|EASTAR|BOSS|B14|CROSSEASTAR|CROSS|EASTAR CROSS|DESTINY)\b/,
    yearFrom: 2004,
    yearTo: 2016,
    note: "Chery Eastar/CrossEastar с двигателями Mitsubishi 4G63/4G64 (2.0/2.4) — масляный фильтр Mitsubishi",
    filters: { oil: ["MD360935", "MD356000", "481H-1012010"] },
  },
  {
    make: "Chery",
    modelPattern: /^(A1|KIMO|QQ|QQ3|QQ6|JAGGI|J1|S11|S12|S21|A13|BONUS|VERY|A113|CELER|E3|FULWIN|FENGYUN|STORM|S18|INDIS|X1|BEAT|SWEET|FACE|FRESH|RIICH|EGO|V2)\b/,
    yearFrom: 2003,
    yearTo: 2021,
    note: "Chery с малолитражными двигателями 473/477 (1.1–1.5) — масляный фильтр общий для семейства",
    filters: { oil: ["473H-1012010", "481H-1012010"] },
  },
  // Воздушный и салонный старых Chery: каталоги (TecDoc/LYNX) знают только
  // масляный, OEM-номера кузовных фильтров подтверждены по дилерским
  // каталогам (shop.chery.ru, autoasia, relines).
  {
    make: "Chery",
    modelPattern: /^(A5|FORA|ELARA|CHANCE|NICHE|CIELO|A21|TENGO)\b/,
    yearFrom: 2006,
    yearTo: 2015,
    note: "Chery Fora / A5 / Elara (кузов A21, SQR481F/484F)",
    filters: { air: ["A21-1109111"], cabin: ["A21-8107910"] },
  },
  {
    make: "Chery",
    modelPattern: /^(TIGGO T11|TIGGO\b(?!\s*[2-9])|T11|RUIHU|J11)\b/,
    yearFrom: 2005,
    yearTo: 2016,
    note: "Chery Tiggo T11 (1.6/1.8/2.0 — A21-1109111, 2.4 — T11-1109111)",
    filters: { air: ["A21-1109111", "T11-1109111"], cabin: ["T11-8107910"] },
  },
  {
    make: "Chery",
    modelPattern: /^(A15|AMULET|COWIN|QIYUN|KARRY|A11|WINDCLOUD)\b/,
    yearFrom: 2003,
    yearTo: 2014,
    note: "Chery Amulet / A15 / Cowin / Karry (кузов A11, SQR480)",
    filters: { air: ["A11-1109111AB"], cabin: ["A11-5300640AB"] },
  },
  {
    make: "Chery",
    modelPattern: /^(A3|M11|M12|SKIN|TENGO)\b/,
    yearFrom: 2008,
    yearTo: 2015,
    note: "Chery A3 / M11 (SQR481F/484F)",
    filters: { air: ["M11-1109111"], cabin: ["M11-8107915"] },
  },
  {
    make: "Chery",
    modelPattern: /^(B11|EASTAR|BOSS|B14|CROSSEASTAR|CROSS|EASTAR CROSS|V5|DESTINY)\b/,
    yearFrom: 2004,
    yearTo: 2016,
    note: "Chery Eastar / CrossEastar / V5 (кузов B11/B14)",
    filters: { air: ["B11-1109111"], cabin: ["B11-8107915"] },
  },
  {
    make: "Chery",
    modelPattern: /^(QQ|QQ3|S11|J1|SWEET)\b/,
    yearFrom: 2003,
    yearTo: 2014,
    note: "Chery QQ / QQ3 (S11, 0.8–1.1) — салонный фильтр конструкцией не предусмотрен",
    filters: { air: ["S11-1109111"] },
  },
  {
    make: "Chery",
    modelPattern: /^(A1|KIMO|S12|QQ6|JAGGI|S21|FACE|V2)\b/,
    yearFrom: 2006,
    yearTo: 2015,
    note: "Chery A1 / Kimo / QQ6 / Jaggi / Riich V2 (S12/S21, SQR473F)",
    filters: { air: ["S21-1109111"] },
  },
  {
    make: "Chery",
    modelPattern: /^(S18|INDIS|X1|BEAT)\b/,
    yearFrom: 2010,
    yearTo: 2016,
    note: "Chery IndiS / X1 / Beat (S18D)",
    filters: { air: ["S18D-1109111"] },
  },
  {
    make: "Chery",
    modelPattern: /^(A13|VERY|BONUS|FULWIN\s?2|FENGYUN\s?2|STORM\s?2|CELER|A113|E3)\b/,
    yearFrom: 2008,
    yearTo: 2019,
    note: "Chery Very / Bonus / Fulwin 2 (A13) — номер по семейству, сверить по машине",
    filters: { air: ["A13-1109111"] },
  },
  {
    make: "Haval",
    modelPattern: /^(H1|H2|H2S|H6|H6S|M6|F7|F7X|JOLION|DARGO|BIG DOG|DAGOU|KUGOU|CHITU|XIAOLONG|RAPTOR|BEAST|SHENSHOU|H6 NATIONAL TIDE|HAVAL )/,
    yearFrom: 2011,
    note: "Haval с двигателями GW4G15/GW4G15B/GW4B15/GW4C20 — масляный фильтр общий для семейства",
    filters: { oil: ["1017100-EG01", "1017100XED95"] },
  },
  {
    make: "Geely",
    modelPattern: /^(EMGRAND|EC7|EC8|GC6|GC9|MK|CK|FC|SL|VISION|COOLRAY|BINYUE|ATLAS|BOYUE|GS|GL|SC7|CROSS|X7)\b/,
    yearFrom: 2006,
    note: "Geely с двигателями JL4G15/JL4G18/JLC-4G18 и 1.5T JLH-3G15TD — масляный фильтр общий для семейства",
    filters: { oil: ["1136000118", "1106013221"] },
  },
];

const EMPTY_FILTERS = (): ServiceFilterRecommendations => ({ oil: [], air: [], fuel: [], cabin: [], transmission: [] });

export function lookupCuratedFilters(query: FilterLookupQuery): ServiceFilterRecommendations {
  const make = (resolveBrand(query.make ?? "")?.make ?? query.make ?? "").trim().toUpperCase();
  const model = (query.model ?? "").trim().toUpperCase();
  const year = Number(query.year);
  const filters = EMPTY_FILTERS();
  if (!make || !model) return filters;
  for (const entry of CURATED) {
    if (entry.make.toUpperCase() !== make) continue;
    if (!entry.modelPattern.test(model)) continue;
    if (year && entry.yearFrom && year < entry.yearFrom - 1) continue;
    if (year && entry.yearTo && year > entry.yearTo + 1) continue;
    // Запись «под мотор» срабатывает только когда мотор известен и это он.
    if (entry.engineCodes || entry.ccFrom || entry.ccTo) {
      const codes = (query.engineCodes ?? []).map((code) => String(code).trim()).filter(Boolean);
      const cc = Number(query.engineDisplacementCc) || 0;
      const byCode = entry.engineCodes ? codes.some((code) => entry.engineCodes!.test(code)) : false;
      const byCc = cc > 0 && (!entry.ccFrom || cc >= entry.ccFrom) && (!entry.ccTo || cc <= entry.ccTo);
      if (!(byCode || (!codes.length && entry.ccFrom && byCc))) continue;
    }
    for (const [category, partNumbers] of Object.entries(entry.filters) as Array<[keyof ServiceFilterRecommendations, string[]]>) {
      filters[category] = partNumbers.map((partNumber) => ({
        partNumber,
        url: "",
        source: `${SOURCE} · ${entry.note}`,
        confidence: "catalog" as const,
        evidence: {
          by: entry.addedBy ?? "NNN Service CRM · ручная база кросс-номеров",
          at: entry.addedAt ?? "",
          fits: `${entry.make}: ${entry.modelPattern.source.replace(/\\b|\^|\$/g, "").replace(/^\((.*)\)$/, "$1").split("|").map((part) => part.replace(/[\\()?]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 14).join(", ")}${entry.yearFrom ? `, ${entry.yearFrom}–${entry.yearTo ?? "н.в."}` : ""}${entry.engineCodes ? `, мотор ${entry.engineCodes.source.replace(/[\^$\\]/g, "")}` : ""}${entry.ccFrom ? `, ${entry.ccFrom}–${entry.ccTo ?? "…"} см³` : ""}`,
          basis: entry.note,
        },
      }));
    }
  }
  return filters;
}
