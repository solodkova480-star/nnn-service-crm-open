import "server-only";

import type { ServiceFilterRecommendations } from "@/lib/vehicle-lookup";
import type { TransmissionFilterKind } from "@/lib/transmission-fluid-reference";
import { resolveBrand } from "./brand-registry.ts";

/**
 * Фильтр коробки: проверенный справочник по семействам агрегатов.
 *
 * Прогон по каталогам (`transmission-filter-catalog.server.ts`) закрыл 1427
 * из 2942 моделей каталога SCT. Оставшиеся дыры — не случайные: живые
 * каталоги фильтров плохо знают американские и корейские автоматы, китайские
 * роботы, вариаторы Jatco и поддоны ZF, потому что там деталь идёт не как
 * «фильтр», а как OEM-номер производителя. Здесь эти семейства собраны руками:
 * один агрегат — одна запись, а машины перечислены регулярным выражением по
 * имени модели каталога.
 *
 * Правило то же, что у справочника жидкостей: только подтверждённые номера
 * (OEM-каталог, магазин запчастей с применимостью, разбор владельцев с
 * фотографией детали). Где номер не подтвердился — записи нет, и подбор честно
 * молчит. Каждая запись несёт `source` — откуда номер.
 *
 * Для несъёмных фильтров (ZF 6HP/8HP, Hyundai A8LR1) записан поддон в сборе —
 * это и есть деталь, которую механик заказывает.
 */

export type VerifiedTransmissionFilter = {
  make: string;
  /** Марки, у которых тот же агрегат под другим именем модели — например Kia к Hyundai. */
  alsoMakes?: string[];
  /** Имя модели каталога (SCT/TecDoc, верхний регистр), любое совпадение подходит. */
  models: RegExp;
  yearFrom?: number;
  yearTo?: number;
  /** Объём двигателя, см³ — когда у соседних моторов разные коробки. */
  ccFrom?: number;
  ccTo?: number;
  gearbox: string;
  kind: TransmissionFilterKind;
  parts: Array<{ part: string; brand: string; role?: "filter" | "strainer" | "pan" | "kit" }>;
  source: string;
  note?: string;
  /** Кто и когда занёс запись — для карточки «подтверждено NNN Service». */
  verifiedBy?: string;
  verifiedAt?: string;
};

const SOURCE = "Проверенный справочник CRM";

/** Регулярное выражение моделей — в читаемый список для карточки. */
export function describeModels(models: RegExp): string {
  return models.source
    .replace(/\\b|\^|\$/g, "")
    .replace(/^\((.*)\)$/, "$1")
    .split("|")
    .map((part) => part.replace(/[\\()?]/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 14)
    .join(", ");
}

export const VERIFIED_TRANSMISSION_FILTERS: VerifiedTransmissionFilter[] = [
  // ── Hyundai / Kia — вариатор IVT (C0GF1) ─────────────────────────────────
  // Smartstream 1.5 MPi (G4FL) и 1.4 MPi (G4LC) в КНР/Индии ставятся только с
  // IVT или механикой: Seltos/KX3, Sonet, K3, Creta/ix25, Elantra, Verna, KX1.
  // Каталоги по имени модели вели на SG 1728 — фильтр 6AT A6GF1 глобального
  // 1.6 — и он не встал (Seltos 1.5, Алматы, 17.09.2026). В вариатор идёт
  // 48148-2H000 = SCT SG 1738 = JS Asakashi JT622K.
  {
    make: "Kia", alsoMakes: ["Hyundai"],
    models: /^(SELTOS|KX3|KX1|SONET|K3|CERATO|FORTE|CARENS|K4|CRETA|IX25|ELANTRA|AVANTE|LINGDONG|VERNA|ACCENT|VENUE|STARGAZER)\b/,
    yearFrom: 2017, ccFrom: 1360, ccTo: 1500,
    gearbox: "Hyundai/Kia IVT C0GF1 (вариатор, Smartstream 1.4–1.5 MPi)", kind: "replaceable",
    parts: [
      { part: "SG 1738", brand: "SCT Germany", role: "filter" },
      { part: "48148-2H000", brand: "Hyundai/Kia Mobis", role: "filter" },
      { part: "JT622K", brand: "JS Asakashi", role: "filter" },
      { part: "SG 1737", brand: "SCT Germany", role: "filter" },
      { part: "48197-2H000", brand: "Hyundai/Kia Mobis", role: "filter" },
    ],
    source: "SCT Germany Catalogue: Creta (SU2) 1.5 MPi 85 кВт → SG 1738; SCT productsSearch 48148-2H000 → SG 1738, 48197-2H000 → SG 1737; hyundaipartsdeal.com fitment 48148-2H000 (Accent 2018–22, Elantra 2019–, Venue 2020–, Kona 2024–) и 48197-2H000 «Filter-Pressure» (Accent 2018–22, Elantra 2019–, Venue 2020–); JS Asakashi JT622K (fitinpart.sg): C0GF1 CVT — Creta/ix25, Seltos, KX3, K3, Sonet, Soul, Rio, Carens, K4; 48148-2H000 подтверждён на Kia Seltos 1.5 MPi китайской сборки в сервисе 17.09.2026",
    note: "У вариатора два фильтра: 48148-2H000 (SG 1738) — фильтр гидроблока, 48197-2H000 (SG 1737, «Filter-Pressure») — фильтр давления; при замене жидкости меняют оба. 1.4 турбо (G4LD, 1353 см³) — робот 7DCT, сюда не относится. Механика — фильтра нет.",
    verifiedBy: "Баука (механик) — 48148-2H000 встал на машину; занёс Claude по фото коробки",
    verifiedAt: "17.09.2026",
  },
  {
    make: "Kia", alsoMakes: ["Hyundai"],
    models: /^(SELTOS|FORTE|ELANTRA|AVANTE|KONA)\b/,
    yearFrom: 2019, ccFrom: 1990, ccTo: 2010,
    gearbox: "Hyundai/Kia IVT C0GF1 (вариатор, 2.0 MPi)", kind: "replaceable",
    parts: [
      { part: "SG 1738", brand: "SCT Germany", role: "filter" },
      { part: "48148-2H000", brand: "Hyundai/Kia Mobis", role: "filter" },
      { part: "JT622K", brand: "JS Asakashi", role: "filter" },
      { part: "SG 1737", brand: "SCT Germany", role: "filter" },
      { part: "48197-2H000", brand: "Hyundai/Kia Mobis", role: "filter" },
    ],
    source: "SCT Germany Catalogue: Elantra VII (CN7) 2.0 117 кВт → SG 1738, Seltos 2.0 MPi → SG 1737; SCT productsSearch 48197-2H000 → SG 1737; hyundaipartsdeal.com fitment 48148-2H000 (Elantra 2019–, Kona 2024–) и 48197-2H000 «Filter-Pressure» (Accent 2018–22, Elantra 2019–, Kona 2022–, Venue 2020–); JS Asakashi JT622K: Seltos, Forte, Soul, Elantra, Kona (C0GF1)",
    note: "Seltos 2.0, Elantra CN7 2.0, Forte BD 2.0 и Kona 2.0 идут только с IVT. Cerato/K3 2.0 и Soul 2.0 для России — 6AT: там фильтр другой, запись их не трогает.",
    verifiedBy: "Claude по каталогам SCT / Hyundai / JS Asakashi",
    verifiedAt: "17.09.2026",
  },
  // ── GM / Chevrolet / Daewoo / Ravon ──────────────────────────────────────
  {
    make: "Chevrolet", alsoMakes: ["Daewoo", "Ravon"],
    models: /^(AVEO|KALOS|NEXIA|GENTRA)\b|^AVEO \/ KALOS/, yearFrom: 2003,
    gearbox: "Aisin AW81-40LE (4AT)", kind: "replaceable",
    parts: [{ part: "93741509", brand: "GM", role: "filter" }],
    source: "gm-city.ru: фильтр АКПП Aisin для Aveo T200/T250/T255, Lacetti",
  },
  {
    make: "Chevrolet", alsoMakes: ["Daewoo"],
    models: /^(LACETTI|NUBIRA|OPTRA)\b/, yearFrom: 2008, ccFrom: 1300, ccTo: 1650,
    gearbox: "Aisin AW81-40LE (4AT)", kind: "replaceable",
    parts: [{ part: "93741509", brand: "GM", role: "filter" }],
    source: "gm-city.ru: фильтр АКПП Aisin для Lacetti 1.6 (с 2008 — Aisin вместо ZF 4HP16)",
    note: "У 1.8/2.0 и ранних 1.6 стоит ZF 4HP16 — другой фильтр, артикул сверить по коробке.",
  },
  {
    make: "Changan",
    models: /^CS35\b(?! PLUS)/, yearFrom: 2013, yearTo: 2019,
    gearbox: "Aisin AW81-40LE (4AT)", kind: "replaceable",
    parts: [{ part: "H160235240", brand: "Changan", role: "filter" }, { part: "93741509", brand: "GM", role: "filter" }],
    source: "DRIVE2 (Changan CS35 1.6 2016): фильтр АКПП H160235240; тот же Aisin 81-40LE, что у Aveo",
  },
  {
    make: "Chevrolet", alsoMakes: ["Ravon", "Opel", "Holden", "Buick"],
    models: /^(COBALT|AVEO|ORLANDO|CRUZE|TRAX|TRACKER|MALIBU|SONIC|CAPTIVA|MOKKA|ASTRA J|INSIGNIA|ZAFIRA TOURER|MERIVA B|R4)\b/, yearFrom: 2011, yearTo: 2019, ccFrom: 1200, ccTo: 2500,
    gearbox: "GM 6T30 / 6T40 / 6T45 (6AT, поколения 1–2)", kind: "replaceable",
    parts: [{ part: "24237508", brand: "GM", role: "filter" }, { part: "20011098", brand: "Fortluft", role: "kit" }],
    source: "DRIVE2 parts GM 24237508 (Aveo/Cobalt/Cruze 2011–), fortluft.ru 20011098 — фильтр с прокладкой",
    note: "Malibu 2.0 Turbo, Captiva 3.0 и Equinox V6 — 6T70, комплект 24223670.",
  },
  {
    make: "Chevrolet", alsoMakes: ["Opel", "Holden", "Saab", "Volvo", "Renault", "Nissan", "Cadillac", "Fiat"],
    models: /^(EPICA|CAPTIVA|ANTARA|VECTRA C|SIGNUM|9-3|9-5|S60|V70|S80|XC70|S40|V50|C30|C70|ESPACE IV|VEL SATIS|MAXIMA|BLS|CROMA)\b/, yearFrom: 1999, yearTo: 2012, ccFrom: 1900, ccTo: 3600,
    gearbox: "Aisin AW55-50SN / AW55-51SN (AF33, RE5F22A, 5AT)", kind: "replaceable",
    parts: [{ part: "5164553", brand: "GM / Saab", role: "filter" }],
    source: "chinaspare.ru / akpp.com.ua: фильтр AW55-50SN/51SN (AF33) 1999–; агрегат один у Volvo, Saab, Opel, Chevrolet, Renault",
    note: "Единый фильтр Aisin; у Volvo и Renault свой OEM-номер — сверить по машине. XC90 T6 2.9 — не эта коробка (GM 4T65E-GT).",
  },
  {
    make: "Chevrolet", alsoMakes: ["GMC", "Cadillac", "Hummer"],
    models: /^(TAHOE|SUBURBAN|SILVERADO|AVALANCHE|EXPRESS|ESCALADE|YUKON|SIERRA|SAVANA|CAMARO|CORVETTE|CTS|STS|SRX|H2|COLORADO|CANYON)\b/, yearFrom: 2006, yearTo: 2022, ccFrom: 2800,
    gearbox: "GM 6L45 / 6L50 / 6L80 / 6L90 (6AT, задний/полный привод)", kind: "replaceable",
    parts: [{ part: "24236933", brand: "GM / ACDelco", role: "filter" }, { part: "24236517", brand: "GM / ACDelco", role: "filter" }, { part: "24238229", brand: "GM", role: "kit" }],
    source: "Raybestos 515709 (24236517/24236933 — 6L80/6L90), ACDelco: Tahoe 2007–2020, Silverado 2007–2021, Escalade, SRX, STS, Camaro",
    note: "У Tahoe/Silverado с 2015 и V8 6.2 может стоять 8L90 или 10L80 — сверить по табличке коробки.",
  },
  {
    make: "Chevrolet", alsoMakes: ["Buick", "Pontiac", "Oldsmobile", "Volvo"],
    models: /^(IMPALA|MONTE CARLO|LUMINA|VENTURE|TRANS SPORT|ALERO|GRAND PRIX|REGAL|LESABRE|BONNEVILLE|XC90|UPLANDER|MALIBU)\b/, yearFrom: 1997, yearTo: 2011, ccFrom: 2900, ccTo: 3900,
    gearbox: "GM 4T65E (4AT)", kind: "replaceable",
    parts: [{ part: "24208576", brand: "GM / ACDelco", role: "filter" }],
    source: "ACDelco 24208576 — фильтр 4T65E (Impala, Monte Carlo, Lumina 3.4/3.5/3.8, Volvo XC90 T6 2.9)",
  },
  {
    make: "Chevrolet", alsoMakes: ["Cadillac", "Buick", "GMC", "Saturn", "Pontiac", "Ford", "Lincoln"],
    models: /^(MALIBU|EQUINOX|TRAVERSE|IMPALA|CAPTIVA|ANTARA|SRX|XTS|ENCLAVE|LACROSSE|ACADIA|TERRAIN|TORRENT|OUTLOOK|EDGE|TAURUS|EXPLORER|FLEX|MKX|MKT|MKS)\b/, yearFrom: 2007, yearTo: 2019, ccFrom: 1950, ccTo: 3700,
    gearbox: "GM 6T70 / 6T75 / Ford 6F50 / 6F55 (6AT, поперечный V6)", kind: "replaceable",
    parts: [{ part: "24223670", brand: "GM / ACDelco", role: "kit" }],
    source: "Комплект фильтра 6T70/6T75 OEM 24223670: Malibu, Equinox, Traverse, SRX, Acadia; Ford 6F50 — тот же агрегат",
    note: "V6 3.0/3.6 и Malibu 2.0 Turbo — 6T70; на 2.4 и меньше стоит 6T40/6T45 с фильтром 24237508.",
  },

  // ── Chrysler / Dodge / Jeep / Ram ────────────────────────────────────────
  {
    make: "Dodge", alsoMakes: ["Chrysler", "Ram", "Fiat", "Lancia", "Volkswagen"],
    models: /^(JOURNEY|AVENGER|GRAND CARAVAN|CARAVAN|TOWN & COUNTRY|TOWN AND COUNTRY|200\b|SEBRING|PACIFICA|PROMASTER|FREEMONT|VOYAGER|ROUTAN)/, yearFrom: 2007, ccFrom: 2600,
    gearbox: "Chrysler 62TE (6AT)", kind: "replaceable",
    parts: [{ part: "68018555AA", brand: "Mopar", role: "kit" }, { part: "58128", brand: "WIX", role: "filter" }],
    source: "Mopar 68018555AA — 62TE: Avenger 2008–2014, Journey 2009–2019, Grand Caravan 2008–2020, 200, ProMaster, Freemont",
    note: "Journey и Avenger с мотором 2.4 — 4-ступенчатая 41TE, фильтр 4864505AB.",
  },
  {
    make: "Dodge", alsoMakes: ["Chrysler", "Plymouth"],
    models: /^(CARAVAN|GRAND CARAVAN|VOYAGER|GRAND VOYAGER|TOWN & COUNTRY|STRATUS|CIRRUS|SEBRING|NEON|NEON II|PT CRUISER|AVENGER|JOURNEY|BREEZE)\b/, yearFrom: 1996, yearTo: 2014, ccFrom: 1900, ccTo: 3900,
    gearbox: "Chrysler 41TE / 41TES / A604 (4AT)", kind: "replaceable",
    parts: [{ part: "4864505AB", brand: "Mopar", role: "kit" }, { part: "4504048", brand: "Mopar", role: "filter" }],
    source: "Mopar 4864505AB — 41TE: Caravan, Voyager, Stratus, Sebring, PT Cruiser, Neon 4AT, Journey/Avenger 2.4",
    note: "На Journey/Avenger с V6 стоит 62TE — фильтр 68018555AA.",
  },
  {
    make: "Jeep", alsoMakes: ["Dodge", "Ram", "Chrysler"],
    models: /^(GRAND CHEROKEE|COMMANDER|RAM 1500|RAM 2500|RAM|DURANGO|DAKOTA|ASPEN)\b/, yearFrom: 1999, yearTo: 2018, ccFrom: 3600, ccTo: 6500,
    gearbox: "Chrysler 45RFE / 545RFE / 65RFE / 66RFE (4–6AT)", kind: "replaceable",
    parts: [{ part: "4799662AB", brand: "Mopar", role: "filter" }, { part: "5013470AA", brand: "Mopar", role: "filter" }],
    source: "Mopar: основной фильтр 4799662AB + фильтр обратки охладителя 5013470AA — RFE: Grand Cherokee WJ/WK 4.7, Commander, Ram 1500 4.7/5.7, Durango",
    note: "Меняются оба фильтра. Grand Cherokee WK2 с 2014 и Ram с 2013 (8HP70) — поддон ZF, см. запись 8HP.",
  },

  // ── ZF ───────────────────────────────────────────────────────────────────
  {
    make: "BMW", alsoMakes: ["Jaguar", "Land Rover", "Jeep", "Dodge", "Ram", "Chrysler", "Maserati", "Rolls-Royce", "Aston Martin", "Volkswagen", "Toyota", "Haval", "Great Wall", "Iveco", "Alfa Romeo"],
    models: /^(1 \(F2|2 \(F22|2 \(F87|2 \(G42|3 \(F3|3 \(G2|4 \(F3|4 \(G2|5 \(F1|5 \(G3|6 \(F0|6 \(F1|6 \(G32|7 \(F0|7 \(G1|8 \(G1|X1 \(E84|X3 \(F25|X3 \(G01|X4|X5 \(F15|X5 \(G05|X6|X7|Z4 \(G29|XF|XJ|XE|F-PACE|E-PACE|DISCOVERY [45]|DISCOVERY V|RANGE ROVER|RANGE ROVER SPORT|RANGE ROVER VELAR|DEFENDER|GRAND CHEROKEE|WRANGLER|GLADIATOR|CHARGER|CHALLENGER|DURANGO|300\b|RAM 1500|RAM\b|GHIBLI|QUATTROPORTE|LEVANTE|AMAROK|SUPRA|H9|POER|GIULIA|STELVIO|DAILY)/, yearFrom: 2009,
    gearbox: "ZF 8HP45 / 8HP50 / 8HP70 / 8HP75 (8AT)", kind: "integrated",
    parts: [{ part: "1087 298 247", brand: "ZF", role: "pan" }, { part: "1087 298 364", brand: "ZF", role: "pan" }, { part: "68225344AA", brand: "Mopar", role: "pan" }, { part: "LR023294", brand: "Land Rover", role: "pan" }],
    source: "ZF 1087298247 / 1087298364 — поддон со встроенным фильтром 8HP45–8HP75 (BMW, Jaguar, Land Rover); Jeep/Ram — глубокий поддон Mopar 68225344AA",
    note: "Фильтр встроен в пластиковый поддон — меняется поддон в сборе с прокладкой и болтами. Вариантов поддона несколько (глубина, заборник) — сверить по коробке.",
  },
  {
    make: "BMW", alsoMakes: ["Audi", "Jaguar", "Land Rover", "Hyundai", "Kia", "Maserati", "Ford"],
    models: /^(3 \(E9|5 \(E6|6 \(E6|7 \(E6|X3 \(E83|X5 \(E70|X6 \(E71|Z4 \(E8|1 \(E8|A4 B7|A4 B8|A5|A6 C6|A6 C7|A8 D3|A8 D4|Q5|Q7|XF|XJ|XK|S-TYPE|DISCOVERY [34]|DISCOVERY III|DISCOVERY IV|RANGE ROVER SPORT|RANGE ROVER|GENESIS|MOHAVE|BORREGO|EQUUS|QUATTROPORTE|FALCON)/, yearFrom: 2002, yearTo: 2015,
    gearbox: "ZF 6HP19 / 6HP21 / 6HP26 / 6HP28 (6AT)", kind: "integrated",
    parts: [{ part: "0501 216 244", brand: "ZF", role: "pan" }, { part: "0501 216 243", brand: "ZF", role: "pan" }],
    source: "transakpp.ru / akpp.guru: при замене жидкости 6HP меняется поддон со встроенным фильтром ZF 0501216244 (6HP19/21, Audi 09L, BMW GA6HP19Z); 6HP26/28 — 0501216243",
    note: "Фильтр несъёмный, в поддоне. У Audi заборник 70 мм, у BMW X5/Land Rover глубокий поддон с заборником 90 мм — поддоны не взаимозаменяемы, сверить по агрегату.",
  },
  {
    make: "Audi", alsoMakes: ["Volkswagen", "BMW", "Porsche", "Skoda"],
    models: /^(A4 B5|A4 B6|A6 C5|A8 D2|PASSAT B5|PASSAT VARIANT B5|3 \(E46|5 \(E39|Z3|911|BOXSTER|SUPERB I)/, yearFrom: 1996, yearTo: 2005, ccFrom: 1700, ccTo: 3200,
    gearbox: "ZF 5HP19 (Audi/VW 01V, BMW A5S 325Z, 5AT)", kind: "replaceable",
    parts: [{ part: "01V 325 429", brand: "Audi / VW", role: "filter" }, { part: "1060 298 046", brand: "ZF", role: "filter" }],
    source: "OEM VAG 01V325429 = ZF 1060298046 — фильтр 5HP19: A4 B5/B6 и A6 C5 quattro, Passat B5 2.8, BMW E39/E46 6-цилиндровые до 2003",
    note: "У переднеприводных A4/A6/Passat B5 с 4AT — коробка 01N, фильтр 01N 325 429.",
  },
  {
    make: "Audi", alsoMakes: ["BMW", "Jaguar", "Land Rover", "Volkswagen"],
    models: /^(A6 C5|A8 D2|A8 D3|7 \(E38|5 \(E39|X5 \(E53|XJ|XK|S-TYPE|RANGE ROVER|PHAETON)/, yearFrom: 1996, yearTo: 2006, ccFrom: 3600, ccTo: 4600,
    gearbox: "ZF 5HP24 (Audi 01L, BMW A5S 440Z, 5AT)", kind: "replaceable",
    parts: [{ part: "01L 325 429", brand: "Audi", role: "filter" }, { part: "1058 298 047", brand: "ZF", role: "filter" }],
    source: "OEM Audi 01L325429 = ZF 1058298047 — фильтр 5HP24: A6 4.2, A8 3.7/4.2, BMW 540i/740i E39/E38, X5 4.4, Range Rover L322 4.4",
  },

  // ── VAG ──────────────────────────────────────────────────────────────────
  {
    make: "Audi", alsoMakes: ["Volkswagen", "Skoda"],
    models: /^(A4 B5|A4 B6|A6 C5|PASSAT B5|PASSAT VARIANT B5|SUPERB I)/, yearFrom: 1995, yearTo: 2005, ccFrom: 1500, ccTo: 2000,
    gearbox: "VAG 01N (4AT, передний привод)", kind: "replaceable",
    parts: [{ part: "01N 325 429", brand: "Audi / VW", role: "filter" }],
    source: "OEM VAG 01N325429 — фильтр 4-ступенчатой 01N: A4 B5/B6, A6 C5, Passat B5/B5.5 1.6–2.0 FWD, Superb I",
  },
  {
    make: "Audi",
    models: /^(A4 B6|A4 B7|A4 B8|A5|A6 C5|A6 C6|A6 C7|A7)/, yearFrom: 2001, yearTo: 2016, ccFrom: 1700, ccTo: 3200,
    gearbox: "Audi Multitronic 01J / 0AN / 0AW (вариатор, передний привод)", kind: "replaceable",
    parts: [{ part: "01J 301 517 B", brand: "Audi", role: "filter" }],
    source: "OEM Audi 01J301517B — фильтр вариатора Multitronic (A4 B6/B7/B8, A6 C5/C6/C7 FWD); ставится при замене масла",
    note: "Только передний привод с вариатором; quattro на этих же моделях — tiptronic (ZF) или S tronic.",
  },
  {
    make: "Volkswagen", alsoMakes: ["Skoda", "Audi", "Seat"],
    models: /^(GOLF V|GOLF VI|GOLF VII|GOLF PLUS|JETTA III|JETTA IV|JETTA V|JETTA VI|PASSAT B6|PASSAT B7|PASSAT CC|CC\b|TIGUAN|TOURAN|SCIROCCO|EOS|SHARAN|CADDY III|CADDY IV|OCTAVIA II|OCTAVIA III|SUPERB II|SUPERB III|YETI|KODIAQ|A3 \(8P|A3 \(8V|TT \(8J|Q3 \(8U|LEON|ALTEA|ALHAMBRA)/, yearFrom: 2003, yearTo: 2020, ccFrom: 1750, ccTo: 3600,
    gearbox: "VW DSG DQ250 (02E, 6-ступенчатый робот с мокрыми сцеплениями)", kind: "replaceable",
    parts: [{ part: "02E 305 051 C", brand: "VW / Audi", role: "filter" }],
    source: "OEM VAG 02E305051C — фильтр DQ250: 2.0 TSI/TDI, 1.8 TSI 4Motion, 3.2/3.6 VR6 (Golf GTI/R, Passat, Tiguan, Octavia RS, Superb, A3, TT, Q3)",
    note: "Сухой 7-ступенчатый DQ200 (0AM/0CW) на 1.2–1.6 фильтра не имеет — не путать по числу ступеней.",
  },
  {
    make: "Volkswagen", alsoMakes: ["Skoda", "Audi", "Seat", "Cupra"],
    models: /^(GOLF VII|GOLF VIII|TIGUAN|TIGUAN ALLSPACE|PASSAT B8|ARTEON|ARTEON SHOOTING BRAKE|T-ROC|TAOS|TERAMONT|ATLAS|MULTIVAN|TRANSPORTER T5|TRANSPORTER T6|CARAVELLE|CALIFORNIA|AMAROK|KODIAQ|KAROQ|OCTAVIA III|OCTAVIA IV|SUPERB III|A3 \(8V|A3 \(8Y|Q2|Q3 \(F3|TT \(8S|RS3|RS Q3|TT RS|LEON|ATECA|TARRACO|FORMENTOR)/, yearFrom: 2010, ccFrom: 1750, ccTo: 2600,
    gearbox: "VW DSG DQ381 (0GC) / DQ500 (0BH, 0BT) — 7-ступенчатые роботы с мокрыми сцеплениями", kind: "replaceable",
    parts: [{ part: "0GC 325 183 A", brand: "VW / Audi", role: "filter" }, { part: "0GC 325 183 D", brand: "VW / Audi", role: "filter" }],
    source: "part-box.com / ngpracing: OEM 0GC325183A (и новее 0GC325183D) — фильтр DQ381 и DQ500: Golf 7/8 GTI/R, Tiguan AD, Arteon, Taos, Kodiaq/Karoq 2.0 4x4, A3 8V/8Y, Q2/Q3 2.0, T5/T6 DSG, RS3/TT RS",
    note: "DQ381 стоит на 2.0 TSI/TDI с 2017 (у 1.5 TSI — сухой DQ200 без фильтра). DQ500 — на T5/T6 Multivan, Tiguan 2.0 TDI 190–240 л.с., RS-моделях Audi. Taos 1.4 TSI с передним приводом — Aisin 09G (фильтр 09G 325 429), DSG только у 4Motion.",
  },
  {
    make: "Audi",
    models: /^(A4 B8|A4 B8 Avant|A4 Allroad|A5|A5 Sportback|A6 C7|A6 C7 Avant|A6 Allroad|A7|Q5 \(8R|Q5 Sportback)/, yearFrom: 2008, yearTo: 2018, ccFrom: 1750, ccTo: 3200,
    gearbox: "Audi S tronic DL501 (0B5, 7-ступенчатый робот, quattro)", kind: "replaceable",
    parts: [{ part: "0B5 325 330 A", brand: "Audi", role: "filter" }],
    source: "OEM Audi 0B5325330A — фильтр DL501: A4 B8 / A5 8T 2.0 TFSI quattro и 3.0 TDI, A6/A7 C7 quattro, Q5 8R (2008–2017)",
    note: "Передний привод тех же моделей — Multitronic (фильтр 01J 301 517 B); tiptronic quattro 3.0 TFSI — ZF 8HP (поддон).",
  },
  {
    make: "Volkswagen", alsoMakes: ["Skoda", "Audi", "Seat"],
    models: /^(GOLF V|GOLF VI|GOLF VII|GOLF PLUS|JETTA V|JETTA VI|POLO|POLO SEDAN|VENTO|PASSAT B7|PASSAT NMS|BEETLE|TOURAN|CADDY III|CADDY IV|TAOS|OCTAVIA II|OCTAVIA III|RAPID|FABIA II|FABIA III|YETI|ROOMSTER|A3 \(8P|A1|IBIZA|LEON|TOLEDO)/, yearFrom: 2003, yearTo: 2021, ccFrom: 1150, ccTo: 2600,
    gearbox: "Aisin TF-60SN / VW 09G (6AT)", kind: "replaceable",
    parts: [{ part: "09G 325 429", brand: "VW / Audi", role: "filter" }],
    source: "OEM VAG 09G325429 — фильтр 09G (Aisin TF-60SN): Polo Sedan 1.6, Golf/Jetta 1.4–1.6 и 2.5 (США), Octavia/Rapid/Fabia 1.6 MPI, A3 8P 1.6",
  },
  {
    make: "Volkswagen", alsoMakes: ["Porsche", "Audi"],
    models: /^(TOUAREG|CAYENNE|Q7)/, yearFrom: 2002, yearTo: 2010, ccFrom: 2400, ccTo: 6100,
    gearbox: "Aisin TR-60SN / VW 09D (6AT)", kind: "replaceable",
    parts: [{ part: "09D 325 429", brand: "VW / Audi / Porsche", role: "filter" }],
    source: "OEM VAG 09D325429 — фильтр 09D (Aisin TR-60SN): Touareg 7L 3.2/3.6/4.2/2.5 TDI/3.0 TDI, Cayenne 955/957 Tiptronic, Q7 4L 3.0 TDI/3.6/4.2 до 2010",
    note: "Touareg NF, Cayenne 958 и Q7 4L с 2010 (8-ступенчатая Aisin TR-80SD, код 0C8) — другой фильтр.",
  },

  // ── Mercedes-Benz ────────────────────────────────────────────────────────
  {
    make: "Mercedes-Benz", alsoMakes: ["Chrysler", "Dodge", "Jeep", "Ssangyong"],
    models: /\((W|S|C|A|R|V|X)?(202|203|208|209|210|211|215|219|220|163|170|171|463|638|639|901|902|903|904|905|906)\)|^(CROSSFIRE|300C|300 \(LX|CHARGER|MAGNUM|REXTON|KYRON|ACTYON|RODIUS|CHAIRMAN|MUSSO)/, yearFrom: 1996, yearTo: 2013,
    gearbox: "Mercedes 722.6 (5G-Tronic, NAG1)", kind: "replaceable",
    parts: [{ part: "A 140 277 00 95", brand: "Mercedes-Benz", role: "filter" }, { part: "52108325AA", brand: "Mopar", role: "filter" }, { part: "H 182 KIT", brand: "MANN-FILTER", role: "kit" }],
    source: "OEM A1402770095 — фильтр 722.6 (marketstar.kz, avtgr.ru); Mopar 52108325AA — та же NAG1 у Chrysler 300C/Charger/Grand Cherokee 3.0 CRD; MANN H 182 KIT",
    note: "Запись по кодам кузова: W202/203/210/211/220, W163, W208/209, R170/171, W463 до 2012, Vito 638/639, Sprinter 901–906. Ssangyong с 5-ступенчатым автоматом Mercedes — тот же фильтр.",
  },
  {
    make: "Mercedes-Benz", alsoMakes: ["Ssangyong"],
    models: /\((W|S|C|A|R|V|X)?(204|205|207|212|213|216|217|218|221|222|231|164|166|167|251|253|292|204|172|463|447|906|907|470)\)|^(REXTON|STAVIC|KORANDO|MUSSO|TORRES|X-KLASSE)/, yearFrom: 2004, yearTo: 2021,
    gearbox: "Mercedes 722.9 (7G-Tronic / 7G-Tronic Plus)", kind: "replaceable",
    parts: [{ part: "A 222 277 20 00", brand: "Mercedes-Benz", role: "filter" }, { part: "A 221 277 00 95", brand: "Mercedes-Benz", role: "filter" }],
    source: "OEM A2222772000 (новый номер) / A2211770095 — фильтр 722.9: C W204/W205, E W212, S W221, ML/GLE W166, GL/GLS X166, GLK; Ssangyong Rexton G4/Stavic с 722.9 (dvsavto.ru)",
    note: "Запись по кодам кузова: W204/205/212/213/221/222, W164/166, X164/166, X204, C218, R172, W463 с 2012, Vito 447, Sprinter 906 с 2013 и 907. С 2014 на многих моделях 9G-Tronic 725.0 — другой фильтр, здесь не подтверждён; сверить по табличке коробки.",
  },

  // ── Hyundai / Kia / Mitsubishi ───────────────────────────────────────────
  {
    make: "Hyundai", alsoMakes: ["Kia"],
    models: /^(ACCENT|VERNA|GETZ|CLICK|ELANTRA|LANTRA|AVANTE|MATRIX|LAVITA|RIO|PRIDE)/, yearFrom: 2000, yearTo: 2010, ccFrom: 1300, ccTo: 2000,
    gearbox: "Hyundai A4AF3 / A4BF3 (4AT)", kind: "replaceable",
    parts: [{ part: "46321-22731", brand: "Hyundai / Kia (Mobis)", role: "filter" }],
    source: "Mobis 46321-22731 — A4AF3/A4BF3: Accent LC/MC, Getz, Elantra XD, Matrix, Rio JB (atpshop.ru, exist.ua, drive2)",
  },
  {
    make: "Hyundai", alsoMakes: ["Kia"],
    models: /^(ACCENT|SOLARIS|VERNA|ELANTRA|AVANTE|I20|I30|IX20|VELOSTER|RIO|CERATO|CERATO KOUP|FORTE|CEED|CEE'D|CEE´D|PRO CEE'D|SOUL|VENGA|CARENS)/, yearFrom: 2006, yearTo: 2018, ccFrom: 1350, ccTo: 2050,
    gearbox: "Hyundai A4CF1 / A4CF2 (4AT)", kind: "replaceable",
    parts: [{ part: "46321-23000", brand: "Hyundai / Kia (Mobis)", role: "filter" }, { part: "46321-23001", brand: "Hyundai / Kia (Mobis)", role: "filter" }],
    source: "Mobis 46321-23000 / 46321-23001 — A4CF1/A4CF2: Solaris и Rio 1.4/1.6 2011–2017, Elantra HD, i30 FD, i20, Cerato TD, Ceed ED, Soul AM, Venga (avto.pro, drive2)",
    note: "Те же модели с 6AT (A6GF1, 2011–) — фильтр в поддоне несъёмный.",
  },
  {
    make: "Hyundai", alsoMakes: ["Kia", "Mitsubishi"],
    models: /^(SONATA|SANTA FE|SANTA FÉ|TUCSON|TRAJET|XG|GRANDEUR|AZERA|COUPE|COUPÉ|TIBURON|ELANTRA|TERRACAN|MAGENTIS|OPTIMA|SPORTAGE|CERATO|CARNIVAL|SEDONA|OPIRUS|AMANTI|GALANT|LANCER|OUTLANDER|SPACE WAGON|SPACE STAR|GRANDIS|CARISMA|ECLIPSE|DION|AIRTREK|PAJERO PININ|CHARIOT)/, yearFrom: 1997, yearTo: 2012, ccFrom: 1550, ccTo: 3900,
    gearbox: "Hyundai/Mitsubishi F4A41 / F4A42 / F4A51 / F5A51 / A5GF1 / A5HF1 (4–5AT)", kind: "replaceable",
    parts: [{ part: "46321-39010", brand: "Hyundai / Kia (Mobis)", role: "filter" }, { part: "MD758684", brand: "Mitsubishi", role: "filter" }],
    source: "Mobis 46321-39010 — F4A41/F4A42/F4A51/F5A51/A5GF1/A5HF1 1997–2011 (autoshift, Cobra Transmission, plentycar): Sonata EF/NF, Santa Fe SM/CM, Tucson JM, Trajet, XG, Grandeur TG, Coupe GK, Magentis, Sportage JE, Carnival; Mitsubishi — то же семейство INVECS-II",
    note: "Terracan 2.9 CRDi, Sorento BL и Grand Starex — коробка Jatco A5SR1, другой фильтр (см. RE5R05A). Mitsubishi с 4-ступенчатым INVECS-II: OEM MD758684 — сверить по коробке.",
  },
  {
    make: "Hyundai", alsoMakes: ["Kia", "Genesis"],
    models: /^(SANTA FE|SANTA FÉ|SORENTO|SPORTAGE|PALISADE|GRANDEUR|AZERA|K5|OPTIMA|CARNIVAL|SEDONA|SONATA|TUCSON|TELLURIDE|STARIA|GV70|GV80)/, yearFrom: 2018, ccFrom: 1950, ccTo: 3600,
    gearbox: "Hyundai A8LF1 / A8MF1 / A8MF2 (8AT, передний/полный привод)", kind: "replaceable",
    parts: [{ part: "46321-4G100", brand: "Hyundai / Kia (Mobis)", role: "filter" }],
    source: "Mobis 46321-4G100 — выносной фильтр A8LF1/A8MF1/A8MF2: Santa Fe TM, Sorento UM/MQ4, Sportage QL/NQ5, Palisade (avtgr.ru, avto.pro)",
    note: "Только 8-ступенчатые; 6AT (A6LF/A6MF) — фильтр несъёмный.",
  },
  {
    make: "Genesis", alsoMakes: ["Hyundai", "Kia"],
    models: /^(G70|G80|G90|GV80|GENESIS|EQUUS|STINGER|K900|K9|QUORIS|MOHAVE|BORREGO)/, yearFrom: 2012,
    gearbox: "Hyundai A8LR1 / A8TR1 (8AT, задний привод)", kind: "integrated",
    parts: [{ part: "45280-4F320", brand: "Hyundai / Kia (Mobis)", role: "pan" }],
    source: "DRIVE2 (Маркет АТ): поддон-фильтр 45280-4F320 для 8-ступенчатых A8LR1/A8TR1 — Genesis, Stinger, K900, Mohave",
    note: "Фильтр несъёмный, меняется поддон в сборе.",
  },

  // ── Toyota / Lexus ───────────────────────────────────────────────────────
  {
    make: "Toyota", alsoMakes: ["Lexus"],
    models: /^(LAND CRUISER|LAND CRUISER PRADO|PRADO|HILUX|HILUX SURF|4 RUNNER|4RUNNER|TACOMA|TUNDRA|SEQUOIA|SUPRA|SOARER|MARK II|CHASER|CRESTA|CROWN|ARISTO|GS\b|GS 300|SC\b|SC 300|LS 400|LX 470|GX 470|T100|FJ CRUISER)/, yearFrom: 1990, yearTo: 2004, ccFrom: 2000, ccTo: 4800,
    gearbox: "Toyota / Aisin A340E / A340F / A343F / A341E (4AT)", kind: "replaceable",
    parts: [{ part: "35330-30070", brand: "Toyota", role: "strainer" }],
    source: "Toyota 35330-30070 — фильтр A340E/A340F/A343F (autocode.ru, everest-avto): Prado 90/120 2.7/3.4, Hilux Surf, 4Runner N180, Tacoma 3.4, Supra, Mark II/Chaser, Land Cruiser 80/100 до 2003",
  },
  {
    make: "Toyota", alsoMakes: ["Lexus"],
    models: /^(LAND CRUISER PRADO|PRADO|LAND CRUISER|HILUX|FORTUNER|4 RUNNER|4RUNNER|FJ CRUISER|TACOMA|TUNDRA|SEQUOIA|GX 460|GX 470|GX\b|LX 470|LX\b)/, yearFrom: 2003, ccFrom: 2600, ccTo: 4800,
    gearbox: "Toyota / Aisin A750E / A750F / A760F (5–6AT)", kind: "replaceable",
    parts: [{ part: "35330-60050", brand: "Toyota", role: "strainer" }, { part: "337010A", brand: "Transakpp (неоригинал)", role: "strainer" }],
    source: "Toyota 35330-60050 — A750E/A750F: Prado 120/150 4.0 и 2.7, Land Cruiser 100 4.7 (2003–2007), Fortuner, Hilux, 4Runner, FJ Cruiser, GX 470/460, LX 470 (toyota-piter.ru, suntransmissions)",
    note: "Land Cruiser 200 и LX 570 — 6-ступенчатая AB60F с фильтром 35330-60070.",
  },
  {
    make: "Toyota", alsoMakes: ["Lexus"],
    models: /^(LAND CRUISER 200|LAND CRUISER|LX 570|LX\b|TUNDRA|SEQUOIA)/, yearFrom: 2007, yearTo: 2021, ccFrom: 4500, ccTo: 5800,
    gearbox: "Toyota / Aisin AB60E / AB60F (6AT)", kind: "replaceable",
    parts: [{ part: "35330-60070", brand: "Toyota", role: "strainer" }],
    source: "Toyota 35330-60070 — фильтр АКПП Land Cruiser 200 (4.6/4.7/5.7) и Lexus LX 570 (planetavto.ru, market.yandex)",
  },
  {
    make: "Toyota", alsoMakes: ["Lexus"],
    models: /^(CAMRY|AURION|AVALON|RAV 4|RAV4|HIGHLANDER|KLUGER|VENZA|SIENNA|ALPHARD|VELLFIRE|ES\b|ES 350|RX\b|RX 350|RX 270|HARRIER)/, yearFrom: 2006, yearTo: 2019, ccFrom: 2450, ccTo: 3600,
    gearbox: "Toyota / Aisin U660E / U660F / U760E / U760F (6AT)", kind: "replaceable",
    parts: [{ part: "35330-08010", brand: "Toyota", role: "strainer" }],
    source: "Toyota 35330-08010 — U660E/U760E: Camry XV40/XV50 2.5/3.5, RAV4 2.5, Highlander 2.7/3.5, Venza, Sienna, ES 350, RX 350 (transakpp.ru, akpphelp.ru, avto-life.kz)",
    note: "Camry XV70 2.5 (2018–) — 8-ступенчатая UB80E, другой фильтр. RAV4 2.4/2.5 до 2012 — 4-ступенчатая U241E, не эта запись.",
  },
  {
    make: "Toyota", alsoMakes: ["Lexus", "Scion"],
    models: /^(CAMRY|SOLARA|CAMRY SOLARA)/, yearFrom: 2002, yearTo: 2011, ccFrom: 2300, ccTo: 2500,
    gearbox: "Toyota / Aisin U250E (5AT)", kind: "replaceable",
    parts: [{ part: "35330-06010", brand: "Toyota", role: "strainer" }],
    source: "Toyota 35330-06010 — фильтр U250E: Camry XV30/XV40 2.4 и Solara 2.4 (2002–2011)",
  },
  {
    make: "Toyota", alsoMakes: ["Scion"],
    models: /^(COROLLA|COROLLA VERSO|AURIS|YARIS|VITZ|ECHO|PLATZ|BELTA|AVENSIS|PREMIO|ALLION|WISH|ISIS|CELICA|MATRIX|CALDINA|TC\b|XA\b|XB\b)/, yearFrom: 2000, yearTo: 2014, ccFrom: 1250, ccTo: 1850,
    gearbox: "Toyota / Aisin U340E / U341E / U341F (4AT)", kind: "replaceable",
    parts: [{ part: "35330-0W020", brand: "Toyota", role: "strainer" }, { part: "35330-20020", brand: "Toyota", role: "strainer" }, { part: "343010", brand: "Transakpp (неоригинал)", role: "strainer" }],
    source: "Toyota 35330-0W020 / 35330-20020 — фильтр U340E/F, U341E/F с 2000 г. (transakpp.ru 343010): Corolla E120/E150 1.4–1.8, Yaris/Vitz, Auris, Avensis 1.8, Premio/Allion, Wish, Celica",
  },
  {
    make: "Toyota",
    models: /^(COROLLA|AURIS|AVENSIS|VERSO|RAV 4|RAV4|PREMIO|ALLION|WISH|ISIS|VANGUARD|NOAH|VOXY)/, yearFrom: 2007, yearTo: 2019, ccFrom: 1550, ccTo: 2450,
    gearbox: "Toyota / Aisin CVT K110 / K111 / K112 (вариатор)", kind: "replaceable",
    parts: [{ part: "35330-0W040", brand: "Toyota", role: "strainer" }, { part: "35330-0W090", brand: "Toyota", role: "strainer" }, { part: "35168-20010", brand: "Toyota", role: "kit" }],
    source: "jatco.su / DRIVE2: фильтр поддона 35330-0W040 (= 35330-0W090) и прокладка 35168-20010 — CVT K110/K111/K112: Corolla E160/E180 1.6/1.8, Auris E180, Avensis T27 1.8, RAV4 XA40 2.0 (3ZR-FE), Verso, Premio/Allion, Wish",
    note: "Avensis 2.0 и часть RAV4 — вариатор K114 с другим фильтром (35330-28020). У Corolla/Auris 1.6 сверить код вариатора на табличке: K111 или компактный K311.",
  },
  {
    make: "Toyota", alsoMakes: ["Lexus"],
    models: /^(AVENSIS|HARRIER|CAMRY|NX\b|NX 200)/, yearFrom: 2009, yearTo: 2021, ccFrom: 1950, ccTo: 2050,
    gearbox: "Toyota / Aisin CVT K114 (вариатор, моторы 2.0)", kind: "replaceable",
    parts: [{ part: "35330-28020", brand: "Toyota", role: "strainer" }, { part: "35330-58020", brand: "Toyota", role: "strainer" }, { part: "JT544K", brand: "JS Asakashi", role: "kit" }, { part: "35168-28020", brand: "Toyota", role: "kit" }],
    source: "jatco.su / DRIVE2: фильтр поддона 35330-28020 (= 35330-58020), прокладка 35168-28020, комплект JS Asakashi JT544K — CVT K114/K115: Avensis 2.0, Harrier 2.0, Alphard/Vellfire 2.5, Lexus NX 200",
    note: "Фильтры K111/K112 и K114/K115 не взаимозаменяемы — сверить код вариатора на табличке.",
  },
  {
    make: "Toyota",
    models: /^(ALPHARD|VELLFIRE|ESTIMA)/, yearFrom: 2015, ccFrom: 2450, ccTo: 2550,
    gearbox: "Toyota / Aisin CVT K115 (вариатор, моторы 2.5)", kind: "replaceable",
    parts: [{ part: "35330-28020", brand: "Toyota", role: "strainer" }, { part: "35168-28020", brand: "Toyota", role: "kit" }, { part: "JT544K", brand: "JS Asakashi", role: "kit" }],
    source: "jatco.su / DRIVE2: Alphard/Vellfire 30 и Estima 50 с мотором 2.5 (2AR-FE) — вариатор K115, фильтр 35330-28020 и прокладка 35168-28020",
  },

  // ── Nissan / Infiniti / Renault / Lada / Mitsubishi (Jatco) ──────────────
  {
    make: "Lada", alsoMakes: ["Nissan", "Datsun", "Suzuki"],
    models: /^(GRANTA|KALINA II|KALINA|ALMERA|ALMERA G15|ON-DO|MI-DO|MARCH|MICRA|NOTE|AD\b|WINGROAD|SWIFT|SPLASH)/, yearFrom: 2012, yearTo: 2019, ccFrom: 1150, ccTo: 1650,
    gearbox: "Jatco JF414E / RE4F03C (4AT)", kind: "replaceable",
    parts: [{ part: "31728-3MX0A", brand: "Nissan (Lada, Datsun)", role: "strainer" }, { part: "31728-31X01", brand: "Nissan", role: "strainer" }, { part: "31397-3MX0A", brand: "Nissan", role: "kit" }],
    source: "marstlt.ru / detalmarket.ru / granves-shop: фильтр АКПП Jatco JF414E 31728-3MX0A (он же 31728-31X01) с прокладкой 31397-3MX0A — Lada Granta и Kalina 2 с автоматом, Datsun on-DO/mi-DO, Nissan Almera G15",
  },
  {
    make: "Nissan", alsoMakes: ["Renault", "Mitsubishi", "Jeep", "Dodge", "Peugeot", "Citroen", "Suzuki", "Infiniti"],
    models: /^(QASHQAI|QASHQAI\+2|X-TRAIL|TEANA|ALTIMA|SENTRA|ROGUE|SERENA|LAFESTA|BLUEBIRD SYLPHY|SYLPHY|KOLEOS|FLUENCE|MEGANE III|MÉGANE III|SCENIC III|SCÉNIC III|GRAND SCENIC III|GRAND SCÉNIC III|LATITUDE|SAMSUNG|OUTLANDER|LANCER|ASX|RVR|DELICA|GALANT FORTIS|COMPASS|PATRIOT|CALIBER|4007|C-CROSSER|KIZASHI|SX4|JX\b)/, yearFrom: 2005, yearTo: 2016, ccFrom: 1750, ccTo: 2600,
    gearbox: "Jatco JF011E / RE0F10A / F1CJA / W1CJA (вариатор CVT7)", kind: "replaceable",
    parts: [{ part: "31726-1XF00", brand: "Nissan / Renault", role: "filter" }, { part: "2824A006", brand: "Mitsubishi / Chrysler", role: "filter" }, { part: "226708", brand: "Peugeot / Citroen", role: "filter" }, { part: "FS22001", brand: "JS Asakashi", role: "filter" }, { part: "31728-1XZ0A", brand: "Nissan", role: "strainer" }, { part: "JT-406K", brand: "JS Asakashi", role: "strainer" }],
    source: "DRIVE2 (Jatco JF011E, каталожные номера): фильтр тонкой очистки 31726-1XF00 = 2824A006 = 226708 (JS Asakashi FS22001), фильтр грубой очистки в поддоне 31728-1XZ0A (JS Asakashi JT-406K) — X-Trail T31, Qashqai J10, Teana J32, Outlander XL, Lancer X 1.8/2.0, ASX, Koleos I, Fluence 2.0, Jeep Compass/Patriot, Peugeot 4007",
    note: "Меняются оба: картридж охладителя и сетка в поддоне. Заборник сетки бывает 12 и 30 мм — сверить по коробке.",
  },
  {
    make: "Nissan", alsoMakes: ["Renault", "Lada", "Mitsubishi", "Suzuki", "Chevrolet", "Datsun"],
    models: /^(JUKE|NOTE|MICRA|MARCH|SENTRA|TIIDA|VERSA II|QASHQAI|CUBE|LATIO|KICKS|KAPTUR|ARKANA|FLUENCE|MEGANE IV|MÉGANE IV|LOGAN II|SANDERO II|SANDERO\/STEPWAY II|XRAY|VESTA|LANCER|MIRAGE|SPACE STAR|ATTRAGE|SWIFT|WAGON R|SPACIA|SOLIO|SPARK)/, yearFrom: 2010, ccFrom: 900, ccTo: 1850,
    gearbox: "Jatco JF015E / RE0F11A / DK0 (вариатор CVT7 с планетарным рядом)", kind: "replaceable",
    parts: [{ part: "31728-3JX0A", brand: "Nissan / Renault / Lada", role: "strainer" }, { part: "31728-3JX0B", brand: "Nissan", role: "strainer" }, { part: "31726-3JX0A", brand: "Nissan", role: "filter" }],
    source: "jatco.su / DRIVE2 / Яндекс Маркет: фильтр вариатора JF015E 31728-3JX0A (взаимозаменяем с -3JX0B/-3JX0C) — Juke F15, Note E12, Sentra B17, Qashqai J11 1.2, Renault Kaptur и Fluence 1.6 CVT, Lada XRAY и Vesta CVT, Lancer X 1.5/1.6, Chevrolet Spark M400",
    note: "На моделях с мотором 2.0 и больше стоит JF011E/JF016E — другие фильтры.",
  },
  {
    make: "Nissan", alsoMakes: ["Renault", "Mitsubishi", "Infiniti"],
    models: /^(X-TRAIL|QASHQAI|ROGUE|TEANA|ALTIMA|MAXIMA|PATHFINDER|MURANO|KOLEOS II|KOLEOS|ARKANA|TALISMAN|OUTLANDER|ECLIPSE CROSS|ASX|RVR|DELICA D:5|QX60|QX50|JX)/, yearFrom: 2012, ccFrom: 1300, ccTo: 3600,
    gearbox: "Jatco JF016E / JF017E / RE0F10D / W1CJC (вариатор CVT8)", kind: "replaceable",
    parts: [{ part: "31726-1XF00", brand: "Nissan / Renault", role: "filter" }, { part: "2824A006", brand: "Mitsubishi", role: "filter" }, { part: "2824A028", brand: "Mitsubishi", role: "filter" }, { part: "FS22001", brand: "JS Asakashi", role: "filter" }, { part: "31728-1XF02", brand: "Nissan", role: "strainer" }, { part: "2824A007", brand: "Mitsubishi", role: "strainer" }, { part: "JT-406K", brand: "JS Asakashi", role: "strainer" }],
    source: "DRIVE2 (Jatco JF016E, CVT-8): фильтр тонкой очистки 31726-1XF00 / 2824A006 (2824A028), фильтр грубой очистки 31728-1XF02 / 2824A007, аналоги JS Asakashi FS22001 и JT-406K — X-Trail T32, Qashqai J11 2.0, Teana L33, Pathfinder R52, Murano Z52, Koleos II, Outlander III, Eclipse Cross",
    note: "Меняются оба фильтра. Arkana 1.3 TCe с CVT — этот же CVT8; 1.6 — JF015E.",
  },
  {
    make: "Nissan", alsoMakes: ["Infiniti"],
    models: /^(TERRANO|TERRANO II|TERRANO I|PATHFINDER|PATROL|NAVARA|PICK UP|PICKUP|KING CAB|SKYLINE|LAUREL|CEDRIC|GLORIA|STAGEA|SILVIA|200SX|240SX|300ZX|CEFIRO|LEOPARD|MISTRAL|QX4|J30|M30|Q45)/, yearFrom: 1988, yearTo: 2010, ccFrom: 1950, ccTo: 4900,
    gearbox: "Jatco RE4R01A / RE4R03A / RL4R01A (4AT, задний/полный привод)", kind: "replaceable",
    parts: [{ part: "31728-41X02", brand: "Nissan", role: "strainer" }, { part: "31728-41X00", brand: "Nissan", role: "strainer" }],
    source: "trap.parts / Amazon (комплекты RE4R01A/RE4R03A): фильтр 31728-41X02 (ранее 31728-41X00) — Terrano/Pathfinder R50, Patrol Y61 4.5/4.8, Navara D22, Skyline R33/R34, Cedric Y33, Stagea, Silvia, 200SX/240SX, Infiniti QX4",
  },
  {
    make: "Nissan", alsoMakes: ["Infiniti", "Hyundai", "Kia"],
    models: /^(PATHFINDER|NAVARA|FRONTIER|XTERRA|PATROL|TITAN|ARMADA|350Z|370Z|FAIRLADY|SKYLINE|FUGA|CIMA|STAGEA|ELGRAND|FX\b|FX35|FX45|FX50|G35|G37|M35|M45|EX\b|EX35|EX37|Q45|QX56|QX70|QX80|TERRACAN|SORENTO|SORENTO I|GRAND STAREX|H-1|H-1 TRAVEL|H-1 CARGO|STAREX|I800|GENESIS COUPE)/, yearFrom: 2002, yearTo: 2015, ccFrom: 2400, ccTo: 5600,
    gearbox: "Jatco RE5R05A / JR507E / Hyundai A5SR1 (5AT, задний/полный привод)", kind: "replaceable",
    parts: [{ part: "31728-97X00", brand: "Nissan", role: "strainer" }, { part: "31728-90X00", brand: "Nissan", role: "strainer" }, { part: "46240-4C000", brand: "Hyundai / Kia (Mobis)", role: "strainer" }],
    source: "akpphelp.ru / autocurier.ru: фильтр RE5R05A 31728-97X00 (также 31728-90X00) — Pathfinder R51, Navara D40, Patrol Y61 3.0/4.8 с 5AT, Xterra, Titan, QX56, FX35/45, M35, 350Z; Mobis 46240-4C000 — та же коробка у Sorento BL, Grand Starex, Terracan 2.9 (DRIVE2 parts)",
    note: "Infiniti с 7AT RE7R01A (Q50, QX70 2013+, M37, EX37, QX56 Z62) — другой фильтр, здесь не подтверждён.",
  },
  {
    make: "Renault", alsoMakes: ["Dacia", "Nissan", "Peugeot", "Citroen", "Lada", "DS"],
    models: /^(TERRANO III|TERRANO|LOGAN|LOGAN II|SANDERO|SANDERO\/STEPWAY|SANDERO\/STEPWAY I|SANDERO\/STEPWAY II|DUSTER|KAPTUR|CLIO II|CLIO III|SYMBOL|THALIA|THALIA I|THALIA II|THALIA III|MEGANE II|MÉGANE II|MEGANE III|MÉGANE III|SCENIC II|SCÉNIC II|SCENIC III|SCÉNIC III|GRAND SCENIC II|GRAND SCÉNIC II|GRAND SCENIC III|GRAND SCÉNIC III|FLUENCE|KANGOO|LAGUNA II|MODUS|ALMERA G15|ALMERA|206|207|301|307|308|3008 MPV|3008 Van|5008 I\b|5008 I Van|406|407|408\b(?! II)|2008|PARTNER|PARTNER TEPEE|C3|C4|C5|XSARA|XSARA PICASSO|BERLINGO|C-ELYSEE|C-ELYSÉE|DS3|DS4|DS5)/, yearFrom: 1997, yearTo: 2022, ccFrom: 1350, ccTo: 2050,
    gearbox: "Renault DP0 / DP2 / DP8 = PSA AL4 / AT8 (4AT)", kind: "replaceable",
    parts: [{ part: "8201219252", brand: "Renault / PSA", role: "filter" }],
    source: "francecar.ru: фильтр АКПП PSA/Renault AL4/DP# OEM 8201219252 — Logan/Sandero 1.6 4AT, Duster и Kaptur 2.0 4AT, Megane II/III, Scenic, Fluence, Clio, Almera G15 (DP2), Peugeot 206/207/307/308/407/3008 1.6, Citroen C3/C4/C5/Berlingo с AL4",
    note: "Фильтр меняется вместе с прокладкой поддона; на этой коробке критичен точный уровень и температура при заливке. Peugeot 3008/5008 II и 408 II — Aisin EAT6/EAT8 с несъёмным фильтром; Clio IV/Captur — робот EDC без фильтра.",
  },

  // ── Subaru ───────────────────────────────────────────────────────────────
  {
    make: "Subaru",
    models: /^(FORESTER|IMPREZA|LEGACY|OUTBACK|BAJA|EXIGA)/, yearFrom: 1998, yearTo: 2008, ccFrom: 1450, ccTo: 2550,
    gearbox: "Subaru 4EAT (TZ1, 4AT)", kind: "replaceable",
    parts: [{ part: "31728-AA050", brand: "Subaru", role: "kit" }],
    source: "DRIVE2 parts: фильтр АКПП 31728-AA050 с прокладкой — Forester SF/SG 1997–2008, Impreza GD 2000–2007, Legacy B4 (BE/BH)",
  },
  {
    make: "Subaru",
    models: /^(FORESTER|LEGACY|OUTBACK|TRIBECA|B9 TRIBECA|EXIGA|IMPREZA)/, yearFrom: 2003, yearTo: 2014, ccFrom: 1950, ccTo: 3700,
    gearbox: "Subaru 4EAT (поздний) / 5EAT (TG5, 5AT)", kind: "replaceable",
    parts: [{ part: "31728-AA130", brand: "Subaru", role: "kit" }],
    source: "DRIVE2 parts: фильтр АКПП 31728-AA130 — Forester SH, Outback BP, Legacy BL/BP (4EAT и 5EAT), Tribeca 3.0/3.6",
    note: "Записи 4EAT 1998–2008 и 2003–2014 пересекаются на Legacy/Outback 2003–2008: у 2.0/2.5 4EAT — AA050, у 3.0 5EAT — AA130; сверить по коробке.",
  },
  {
    make: "Subaru",
    models: /^(FORESTER|IMPREZA|XV|CROSSTREK|LEGACY|OUTBACK|LEVORG|ASCENT|WRX)/, yearFrom: 2009, ccFrom: 1550, ccTo: 2550,
    gearbox: "Subaru Lineartronic TR580 (вариатор)", kind: "replaceable",
    parts: [{ part: "31728-AA180", brand: "Subaru", role: "kit" }, { part: "31728-AA141", brand: "Subaru", role: "kit" }],
    source: "DRIVE2 (обновлённые фильтры TR580): до 07.2015 — 31728-AA141, после — 31728-AA180 (Levorg VM, Forester SJ/SK, Outback BS, Impreza GP/GT, XV)",
    note: "Двигатели 2.5 на Legacy/Outback BM/BR и WRX 2.0T — усиленный TR690 с фильтром 31728-AA121.",
  },
  {
    make: "Subaru",
    models: /^(LEGACY|OUTBACK|WRX|LEVORG|FORESTER)/, yearFrom: 2009, ccFrom: 1950, ccTo: 3700,
    gearbox: "Subaru Lineartronic TR690 (вариатор, усиленный)", kind: "replaceable",
    parts: [{ part: "31728-AA121", brand: "Subaru", role: "kit" }, { part: "31728-AA120", brand: "Subaru", role: "kit" }],
    source: "DRIVE2 / Amazon (комплекты TR690 2010–2022): фильтр 31728-AA121 (ранее -AA120) — Legacy/Outback BM/BR 2.5 и 3.6R, WRX VA 2.0T, Levorg 2.0T",
    note: "У Forester SJ 2.0/2.5 и Outback BS 2.5 — TR580, фильтр 31728-AA180.",
  },

  // ── Volvo / Ford (Getrag Powershift) ─────────────────────────────────────
  {
    make: "Volvo", alsoMakes: ["Ford"],
    models: /^(S40 II|V50|C30|C70 II|S60 II|V60|V40 II|V40 CROSS COUNTRY|XC60|S80 II|V70 III|XC70 II|MONDEO IV|MONDEO V|GALAXY|S-MAX|KUGA|KUGA II|FOCUS III|C-MAX II|GRAND C-MAX)/, yearFrom: 2007, yearTo: 2019, ccFrom: 1550, ccTo: 2500,
    gearbox: "Getrag Powershift 6DCT450 / Volvo MPS6 (робот с мокрыми сцеплениями)", kind: "replaceable",
    parts: [{ part: "31256837", brand: "Volvo", role: "filter" }],
    source: "77volvo.ru: 31256837 — фильтр масляный КПП MPS6 в сборе (S40, S60, V70 и др.); тот же Getrag 6DCT450 стоит на Ford Mondeo IV/Galaxy/S-Max/Kuga 2.0 TDCi Powershift",
    note: "Только мокрый Powershift на дизелях 2.0/2.2 и бензине 2.0T/2.5T; сухой DPS6 на Focus/Fiesta 1.6 фильтра не имеет. Ford-номер сверить по VIN.",
  },

  // ── Ford ─────────────────────────────────────────────────────────────────
  {
    make: "Ford", alsoMakes: ["Lincoln", "Mercury"],
    models: /^(FOCUS III|FOCUS IV|MONDEO IV|MONDEO V|FUSION|KUGA|KUGA II|KUGA III|ESCAPE|EDGE|EXPLORER|TAURUS|TRANSIT CONNECT|TOURNEO CONNECT|ECOSPORT|C-MAX II|GRAND C-MAX|MKC|MKZ|MKX|MILAN)/, yearFrom: 2009, ccFrom: 1450, ccTo: 2600,
    gearbox: "Ford 6F35 (6AT, поперечный)", kind: "replaceable",
    parts: [{ part: "9L8Z-7A098-D", brand: "Ford / Motorcraft FT-190", role: "filter" }, { part: "BB5Z-7A098-A", brand: "Ford", role: "filter" }],
    source: "carscom.pro: Motorcraft FT-190 = 9L8Z-7A098-D (Escape/Kuga 2009–2012, 6F35); part4usa.ru: BB5Z-7A098-A — 6F35 Explorer/Edge с 2012 (2.0 EcoBoost), Focus III 2.0, Mondeo, Fusion 2.5, Ecosport 2.0",
    note: "У V6 3.5/3.7 на Edge/Explorer/Taurus — 6F50/6F55, фильтр как у GM 6T70 (комплект 24223670). Transit/Tourneo Connect 1.5 EcoBlue с 8AT (2018–) — другая коробка.",
  },
  {
    make: "Ford", alsoMakes: ["Mazda"],
    models: /^(FOCUS|FOCUS II|FOCUS C-MAX|C-MAX|FIESTA V|FIESTA VI|FUSION|MONDEO III|ESCAPE|MAVERICK|3\b|3 \(BK|3 \(BL|6 \(GG|6 \(GY|5\b|5 \(CR|2 \(DE|PREMACY|AXELA|ATENZA|TRIBUTE)/, yearFrom: 1999, yearTo: 2012, ccFrom: 1350, ccTo: 2350,
    gearbox: "Ford 4F27E / Mazda FN4A-EL (4AT)", kind: "replaceable",
    parts: [{ part: "XS4Z-7A098-DA", brand: "Ford", role: "filter" }, { part: "FN01-21-500", brand: "Mazda", role: "filter" }],
    source: "OEM Ford XS4Z-7A098-DA = Mazda FN01-21-500 — фильтр 4F27E/FN4A-EL: Focus I/II, Fiesta, Fusion (Европа), C-Max 1.8/2.0, Mazda 3 BK/BL, Mazda 6 GG 1.8/2.0, Mazda 5, Tribute 2.3",
  },

  // ── Китайские марки ──────────────────────────────────────────────────────
  {
    make: "Chery", alsoMakes: ["Exeed", "Omoda", "Jaecoo", "Jetour"],
    models: /^(TIGGO 7 PRO|TIGGO 7|TIGGO 8|TIGGO 8 PRO|TIGGO 8 PRO MAX|TIGGO 9|ARRIZO 8|TXL|VX|RX|LX|C5|C7|J7|J8|X70|X70 PLUS|X90|X90 PLUS|DASHING|T2)/, yearFrom: 2019, ccFrom: 1550, ccTo: 2050,
    gearbox: "Chery / Getrag 7DCT (DCT380, 7-ступенчатый робот с мокрыми сцеплениями)", kind: "replaceable",
    parts: [{ part: "CRT1040", brand: "Carville Racing", role: "filter" }],
    source: "carville.racing: фильтр АКПП CRT1040 для Chery Tiggo 8 Pro (21-)/Pro Max (22-)/9, Exeed RX/TXL/VX, Jetour X90 Plus [DCT380]",
    note: "Только 1.6T/2.0T с 7DCT; Tiggo 4/7 с мотором 1.5 и вариатором CVT25 — другой фильтр, здесь не подтверждён.",
  },
  {
    make: "Haval", alsoMakes: ["Great Wall", "GWM", "Wey"],
    models: /^(JOLION|F7|F7X|H6|H6S|H6 COUPE|DARGO|DAGOU|M6|H3|H4|H5|F5|VV5|VV6|VV7|COFFEE|TANK 300)/, yearFrom: 2019, ccFrom: 1450, ccTo: 2050,
    gearbox: "Great Wall 7DCT450 / 7DCT300S / GW7DCT (7-ступенчатый робот с мокрыми сцеплениями)", kind: "replaceable",
    parts: [{ part: "151100002", brand: "Great Wall / Haval", role: "filter" }, { part: "151100008", brand: "Great Wall / Haval", role: "kit" }],
    source: "DRIVE2 (замена масла в роботе 7DCT Haval Jolion 2021–2023, F7x 2.0): фильтр 151100002 и его корпус 151100008, продаются комплектом",
    note: "Haval H9 2.0T с 8AT — ZF 8HP, поддон в сборе (см. запись ZF 8HP).",
  },
];

const EMPTY = (): ServiceFilterRecommendations["transmission"] => [];

const normalizeMake = (value: string | undefined) => (resolveBrand(value ?? "")?.make ?? value ?? "").trim().toUpperCase();

/** Подходящие записи справочника для машины — от самой узкой (годы, объём) к широкой. */
export function findVerifiedTransmissionFilters(query: {
  make?: string; model?: string; year?: string | number; engineDisplacementCc?: string | number;
}): VerifiedTransmissionFilter[] {
  const make = normalizeMake(query.make);
  const model = (query.model ?? "").trim().toUpperCase();
  if (!make || !model) return [];
  const year = Number(query.year) || 0;
  const cc = Number(query.engineDisplacementCc) || 0;
  const fits = (entry: VerifiedTransmissionFilter, slack: number) => {
    const makes = [entry.make, ...(entry.alsoMakes ?? [])].map((item) => normalizeMake(item));
    if (!makes.includes(make)) return false;
    if (!entry.models.test(model)) return false;
    if (year && entry.yearFrom && year < entry.yearFrom - slack) return false;
    if (year && entry.yearTo && year > entry.yearTo + slack) return false;
    if (cc && entry.ccFrom && cc < entry.ccFrom) return false;
    if (cc && entry.ccTo && cc > entry.ccTo) return false;
    return true;
  };
  // Сначала записи, куда год попадает строго. Только если таких нет — с
  // запасом в год: границы поколений у каталогов разъезжаются, но запись
  // соседнего поколения не должна обгонять свою.
  const strict = VERIFIED_TRANSMISSION_FILTERS.filter((entry) => fits(entry, 0));
  const matches = strict.length ? strict : VERIFIED_TRANSMISSION_FILTERS.filter((entry) => fits(entry, 1));
  // Уже по объёму и годам — первой; при равенстве — та, что новее.
  const width = (entry: VerifiedTransmissionFilter) =>
    ((entry.ccTo ?? 9000) - (entry.ccFrom ?? 0)) + ((entry.yearTo ?? 2030) - (entry.yearFrom ?? 1980)) * 10;
  return matches.sort((left, right) => (width(left) - width(right)) || ((right.yearFrom ?? 0) - (left.yearFrom ?? 0)));
}

/**
 * Артикулы для подбора — как их ждёт остальной код. Первая (самая узкая)
 * запись задаёт список; у совпавших шире добавляются только новые номера,
 * чтобы у машины с двумя возможными коробками механик видел оба варианта с
 * пояснением, а не один наугад.
 */
export function verifiedTransmissionFiltersFor(query: Parameters<typeof findVerifiedTransmissionFilters>[0]): ServiceFilterRecommendations["transmission"] {
  const entries = findVerifiedTransmissionFilters(query);
  if (!entries.length) return EMPTY();
  const seen = new Set<string>();
  const out: ServiceFilterRecommendations["transmission"] = [];
  for (const entry of entries) {
    for (const part of entry.parts) {
      if (seen.has(part.part)) continue;
      seen.add(part.part);
      const role = part.role === "pan" ? "поддон в сборе с фильтром" : part.role === "strainer" ? "фильтр-сетка поддона" : part.role === "kit" ? "комплект" : "фильтр";
      out.push({
        partNumber: part.part,
        url: "",
        source: `${SOURCE} · ${entry.gearbox} · ${part.brand} · ${role}`,
        confidence: "catalog" as const,
        evidence: {
          by: entry.verifiedBy ?? "NNN Service CRM · справочник коробок",
          at: entry.verifiedAt ?? "15.09.2026",
          fits: `${[entry.make, ...(entry.alsoMakes ?? [])].join(" / ")}: ${describeModels(entry.models)}${entry.yearFrom ? `, ${entry.yearFrom}–${entry.yearTo ?? "н.в."}` : ""}${entry.ccFrom || entry.ccTo ? `, ${entry.ccFrom ?? "…"}–${entry.ccTo ?? "…"} см³` : ""} · ${entry.gearbox}`,
          basis: entry.source,
          note: entry.note,
        },
      });
    }
  }
  return out;
}

/** Пояснение по коробке для карточки: агрегат, тип фильтра, оговорки. */
export function verifiedTransmissionNotes(query: Parameters<typeof findVerifiedTransmissionFilters>[0]): string[] {
  return findVerifiedTransmissionFilters(query).slice(0, 2).map((entry) => {
    const kind = entry.kind === "integrated" ? "фильтр несъёмный — меняется поддон в сборе" : entry.kind === "none" ? "сменного фильтра нет" : "фильтр сменный";
    return `${entry.gearbox}: ${kind}.${entry.note ? ` ${entry.note}` : ""}`;
  });
}

export function verifiedTransmissionFilterSize(): number {
  return VERIFIED_TRANSMISSION_FILTERS.length;
}
