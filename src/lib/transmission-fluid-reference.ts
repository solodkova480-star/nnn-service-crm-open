/**
 * Справочник «машина → жидкость коробки».
 *
 * Зачем отдельный справочник. Мировые каталоги масла уверенно отвечают про
 * двигатель, а про коробку выдают голое «ATF» — класс, а не допуск. Для
 * двигателя ошибка в вязкости обходится повышенным расходом; для коробки
 * ошибка в допуске обходится самой коробкой. Toyota WS вместо T-IV, NS-2
 * вместо NS-3, обычный ATF вместо CVT-жидкости — это не «чуть хуже», это
 * гидроблок и ремонт на пару миллионов тенге.
 *
 * Поэтому здесь хранится то, чего в каталогах нет: точное имя заводской
 * спецификации, тип агрегата, с чем её нельзя смешивать и есть ли у коробки
 * сменный фильтр вообще. Справочник работает и как отдельный источник, и как
 * обогатитель — дописывает допуск к тому, что нашли внешние каталоги.
 *
 * Правило наполнения то же, что у справочника двигателей: только заводские
 * спецификации из руководств и сервисной документации, никаких «по аналогии».
 * Где данных нет — записи нет, и менеджер видит честное «уточнить», а не
 * выдуманный допуск.
 */

export type GearboxKind = "automatic" | "cvt" | "dct" | "manual";

export type TransmissionFilterKind =
  /** Фильтр меняется отдельно: снимается поддон, ставится новый. */
  | "replaceable"
  /** Фильтр несъёмный: залит в поддон или меняется вместе с ним в сборе. */
  | "integrated"
  /** Фильтра нет по конструкции (сухие роботы, часть МКПП). */
  | "none";

export type TransmissionFluidReference = {
  make: string;
  /** Модели, к которым относится запись. Пусто — вся марка. */
  models?: string[];
  yearFrom?: number;
  yearTo?: number;
  kind: GearboxKind;
  /** Заводское обозначение агрегата, если оно определяет жидкость. */
  gearboxCode?: string;
  /** Как жидкость называется в заказе: «ATF WS», «CVT NS-3», «75W-85 GL-4». */
  fluid: string;
  /** Заводские спецификации — по ним подбирается аналог в каталоге сервиса. */
  approvals: string[];
  /** Объём частичной замены (слив-залив) и полный объём агрегата, литры. */
  drainRefillLitres?: number;
  totalLitres?: number;
  serviceIntervalKm?: number;
  filter: TransmissionFilterKind;
  /** Чего делать нельзя. Попадает механику в задание отдельной строкой. */
  warning?: string;
  note?: string;
  source: string;
};

const clean = (value: string) => value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * «Land Cruiser Prado 150» должен сойтись с записью «Prado», но «Camry» —
 * не с «Camry Hybrid»: у гибрида другой агрегат и другая жидкость. Поэтому
 * совпадение только в одну сторону — реальное имя модели должно содержать
 * эталон записи, а не наоборот.
 */
function modelMatches(reference: string, candidate: string): boolean {
  const left = clean(reference);
  const right = clean(candidate);
  if (!left || !right) return false;
  return right.includes(left);
}

/**
 * Массовые для Казахстана марки. Порядок значения не имеет: выбирается запись
 * с самым узким совпадением (модель важнее марки, годы важнее «всех лет»).
 */
export const TRANSMISSION_FLUID_REFERENCE: TransmissionFluidReference[] = [
  // ── Toyota / Lexus ────────────────────────────────────────────────────────
  {
    make: "Toyota", kind: "automatic", yearFrom: 2005,
    fluid: "ATF WS", approvals: ["Toyota Genuine ATF WS", "JWS 3324"],
    drainRefillLitres: 3.5, totalLitres: 7.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "ATF WS и ATF T-IV несовместимы: WS — низковязкая жидкость для коробок без щупа. Заливка T-IV в WS-коробку даёт пинки и перегрев гидроблока.",
    note: "Коробки Aisin U660E/U760E/UA80 и родственные. Щупа нет — уровень выставляется по контрольной пробке при 40-45 °C.",
    source: "Toyota Service Information: Automatic Transaxle Fluid, ATF WS (JWS 3324)",
  },
  {
    make: "Toyota", kind: "automatic", yearTo: 2006,
    fluid: "ATF T-IV", approvals: ["Toyota Genuine ATF Type T-IV", "JWS 3309"],
    drainRefillLitres: 3.0, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Не заливать ATF WS: у T-IV другая вязкость и фрикционные свойства.",
    note: "Коробки Aisin U140E/U240E/A340 и родственные, до перехода на WS.",
    source: "Toyota Service Information: Automatic Transaxle Fluid, ATF Type T-IV (JWS 3309)",
  },
  {
    make: "Toyota", models: ["Corolla", "C-HR", "Auris", "Yaris", "Vitz", "Allion", "Premio", "Fielder"],
    kind: "cvt", yearFrom: 2010,
    fluid: "CVT Fluid FE", approvals: ["Toyota Genuine CVT Fluid FE", "Toyota Genuine CVT Fluid TC"],
    drainRefillLitres: 3.6, totalLitres: 6.9, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Вариатору нужна только CVT-жидкость Toyota. Любой ATF (в том числе WS) убивает ремень и конус.",
    note: "Вариаторы K111/K120/K313. Фильтр вариатора меняется вместе с жидкостью, у части машин их два — внешний и в поддоне.",
    source: "Toyota Service Information: Continuously Variable Transaxle Fluid FE",
  },
  {
    make: "Toyota", kind: "manual",
    fluid: "75W-85 GL-4", approvals: ["API GL-4", "Toyota Genuine Gear Oil LV 75W"],
    drainRefillLitres: 2.2, serviceIntervalKm: 80_000, filter: "none",
    warning: "GL-5 в синхронизированную коробку не лить: сернистые присадки разъедают синхронизаторы из жёлтого металла.",
    source: "Toyota Service Information: Manual Transaxle Oil",
  },
  {
    make: "Lexus", kind: "automatic", yearFrom: 2005,
    fluid: "ATF WS", approvals: ["Toyota Genuine ATF WS", "JWS 3324"],
    drainRefillLitres: 4.0, totalLitres: 9.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "ATF WS и T-IV несовместимы. Уровень — по контрольной пробке в температурном окне.",
    source: "Lexus Service Information: Automatic Transmission Fluid WS",
  },
  {
    // Поколение до перехода на WS. Записана по моделям, а не на всю марку:
    // марочная запись накрыла бы и гибридный RX 400h, и IS 250 с GS 300, у
    // которых уже WS, — и предупреждение «не заливать WS» встало бы ровно на
    // те машины, которым WS и положен. Эти четыре модели ездят до сих пор и
    // приезжают на замену: у всех фильтр в поддоне и меняется вместе с
    // жидкостью.
    make: "Lexus", models: ["RX 300", "RX300", "RX 330", "RX330", "GX 470", "GX470", "LX 470", "LX470"],
    kind: "automatic", yearTo: 2009,
    fluid: "ATF T-IV", approvals: ["Toyota Genuine ATF Type T-IV", "JWS 3309"],
    drainRefillLitres: 3.5, totalLitres: 8.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Не заливать ATF WS: у T-IV другая вязкость и фрикционные свойства. У этих коробок есть щуп — уровень проверяется по нему, а не по контрольной пробке.",
    note: "Коробки Aisin U140E/U151E (RX 300/330) и A750F/A343F (GX 470, LX 470).",
    source: "Lexus Service Information: Automatic Transmission Fluid Type T-IV (JWS 3309)",
  },
  {
    make: "Toyota", models: ["Prius", "Camry Hybrid", "Corolla Hybrid", "RAV4 Hybrid", "Highlander Hybrid", "Alphard Hybrid", "Aqua"],
    kind: "cvt", fluid: "ATF WS (гибридный трансэксл)", approvals: ["Toyota Genuine ATF WS", "JWS 3324"],
    drainRefillLitres: 3.6, serviceIntervalKm: 60_000, filter: "integrated",
    warning: "Гибридный трансэксл eCVT — планетарный редуктор с электромоторами, ремня и конусов нет. Заливается ATF WS, а не CVT-жидкость.",
    note: "Название «вариатор» здесь условное: обслуживается как автомат, фильтр не меняется.",
    source: "Toyota Service Information: Hybrid Transaxle Fluid",
  },
  {
    make: "Lexus", models: ["RX 450h", "NX 300h", "UX 250h", "ES 300h", "CT 200h"],
    kind: "cvt", fluid: "ATF WS (гибридный трансэксл)", approvals: ["Toyota Genuine ATF WS", "JWS 3324"],
    drainRefillLitres: 3.6, serviceIntervalKm: 60_000, filter: "integrated",
    note: "Гибридный трансэксл eCVT: планетарный редуктор с электромоторами, вариаторного ремня нет. Заливается ATF WS, фильтр не обслуживается.",
    source: "Toyota Service Information: Hybrid Transaxle Fluid",
  },

  // ── Nissan / Infiniti ─────────────────────────────────────────────────────
  {
    make: "Nissan", models: ["Qashqai", "X-Trail", "Juke", "Murano", "Teana", "Altima", "Sentra", "Serena", "Note", "Tiida", "Rogue", "Pathfinder"],
    kind: "cvt", yearFrom: 2013,
    fluid: "CVT NS-3", approvals: ["Nissan CVT Fluid NS-3"],
    drainRefillLitres: 5.0, totalLitres: 8.3, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "NS-3 и NS-2 не смешивать и не заменять друг другом: разные пакеты присадок, вариатор идёт вразнос. Обычный ATF — гарантированная смерть коробки.",
    note: "Вариаторы JF016E/JF017E (Jatco CVT8). Фильтров два: внешний в контуре охлаждения и сетчатый в поддоне.",
    source: "Nissan Service Manual: CVT Fluid NS-3 (Jatco JF016E/JF017E)",
  },
  {
    make: "Nissan", models: ["Qashqai", "X-Trail", "Juke", "Teana", "Tiida", "Note", "Serena", "Micra", "Almera"],
    kind: "cvt", yearTo: 2012,
    fluid: "CVT NS-2", approvals: ["Nissan CVT Fluid NS-2"],
    drainRefillLitres: 4.5, totalLitres: 7.6, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Заливать только NS-2. NS-3 в старый вариатор не годится, обычный ATF убивает конус и ремень.",
    note: "Вариаторы JF011E/JF010E (Jatco CVT7/CVT8 первого поколения).",
    source: "Nissan Service Manual: CVT Fluid NS-2 (Jatco JF011E)",
  },
  {
    make: "Nissan", models: ["Patrol", "Pathfinder", "Navara", "Terrano", "Armada", "Titan"],
    kind: "automatic",
    fluid: "ATF Matic-S", approvals: ["Nissan Matic Fluid S", "Nissan Matic Fluid J"],
    drainRefillLitres: 4.5, totalLitres: 9.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Классическая гидромеханика — CVT-жидкость сюда не заливать.",
    source: "Nissan Service Manual: Automatic Transmission Fluid Matic-S",
  },
  {
    make: "Nissan", kind: "manual",
    fluid: "75W-80 GL-4", approvals: ["API GL-4"],
    drainRefillLitres: 2.3, serviceIntervalKm: 90_000, filter: "none",
    warning: "GL-5 разъедает синхронизаторы — только GL-4.",
    source: "Nissan Service Manual: Manual Transaxle Oil",
  },

  // ── Hyundai / Kia ─────────────────────────────────────────────────────────
  {
    make: "Hyundai", kind: "automatic", yearFrom: 2010,
    fluid: "ATF SP-IV", approvals: ["Hyundai/Kia ATF SP-IV", "MS 11736"],
    drainRefillLitres: 4.0, totalLitres: 7.8, serviceIntervalKm: 60_000, filter: "integrated",
    warning: "SP-III и SP-IV не взаимозаменяемы. У 8-ступенчатых коробок своя SP-IV RR — сверить по мануалу.",
    note: "Коробки A6GF/A6MF/A6LF. Фильтр в поддоне несъёмный: меняется поддон в сборе либо промывается сетка.",
    source: "Hyundai Service Manual: Automatic Transaxle Fluid SP-IV (MS 11736)",
  },
  {
    make: "Kia", kind: "automatic", yearFrom: 2010,
    fluid: "ATF SP-IV", approvals: ["Hyundai/Kia ATF SP-IV", "MS 11736"],
    drainRefillLitres: 4.0, totalLitres: 7.8, serviceIntervalKm: 60_000, filter: "integrated",
    warning: "SP-III и SP-IV не взаимозаменяемы. У 8-ступенчатых коробок своя SP-IV RR — сверить по мануалу.",
    note: "Коробки A6GF/A6MF/A6LF. Фильтр в поддоне несъёмный.",
    source: "Kia Service Manual: Automatic Transaxle Fluid SP-IV (MS 11736)",
  },
  {
    make: "Hyundai", kind: "automatic", yearTo: 2011,
    fluid: "ATF SP-III", approvals: ["Hyundai/Kia ATF SP-III", "MS 11734"],
    drainRefillLitres: 3.5, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "SP-III нельзя заменить на SP-IV: у SP-IV ниже вязкость.",
    source: "Hyundai Service Manual: Automatic Transaxle Fluid SP-III (MS 11734)",
  },
  {
    make: "Kia", kind: "automatic", yearTo: 2011,
    fluid: "ATF SP-III", approvals: ["Hyundai/Kia ATF SP-III", "MS 11734"],
    drainRefillLitres: 3.5, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "SP-III нельзя заменить на SP-IV.",
    source: "Kia Service Manual: Automatic Transaxle Fluid SP-III (MS 11734)",
  },
  {
    make: "Kia", models: ["Rio", "Ceed", "Cerato", "Seltos", "Soul", "Stonic", "K3"],
    kind: "cvt", yearFrom: 2019,
    fluid: "CVT SP-CVT1", approvals: ["Hyundai/Kia CVT Fluid SP-CVT1"],
    drainRefillLitres: 4.0, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Вариатор (IVT): обычный ATF, включая SP-IV, заливать нельзя.",
    note: "Бесступенчатая IVT собственной разработки Hyundai/Kia.",
    source: "Kia Service Manual: IVT Fluid SP-CVT1",
  },
  {
    make: "Hyundai", models: ["Creta", "Elantra", "Kona", "Venue", "i20", "i30", "Accent", "Solaris"],
    kind: "cvt", yearFrom: 2019,
    fluid: "CVT SP-CVT1", approvals: ["Hyundai/Kia CVT Fluid SP-CVT1"],
    drainRefillLitres: 4.0, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Вариатор (IVT): обычный ATF, включая SP-IV, заливать нельзя.",
    source: "Hyundai Service Manual: IVT Fluid SP-CVT1",
  },
  {
    // N-версии убраны отсюда осознанно: у них другой агрегат. Оставлять их в
    // записи сухого 7DCT значило выдать механику 70W GL-4 на мокрую коробку.
    make: "Hyundai", models: ["i30", "i20", "Kona", "Veloster", "Tucson", "Creta", "Bayon"],
    kind: "dct", yearFrom: 2016,
    fluid: "DCTF 70W", approvals: ["API GL-4", "Hyundai/Kia DCTF 70W"],
    drainRefillLitres: 1.8, totalLitres: 2, serviceIntervalKm: 60_000, filter: "none",
    warning: "Сухой 7DCT: жидкость только в редукторной части, полный объём 1,6–2,0 л — «полной замены вдвое больше» здесь не бывает. На версиях N стоит мокрый 8DCT с другой жидкостью, эта запись к ним не относится.",
    note: "D7GF1 (1.0/1.4/1.5 T-GDI) — 1,6–1,7 л; D7UF1 (1.6 T-GDI) — 1,9–2,0 л.",
    source: "Hyundai Service Manual: Dual Clutch Transmission (D7GF1/D7UF1), раздел Specifications",
  },
  {
    // Отдельная запись: 8DCT мокрого типа с двумя независимыми контурами.
    // Жидкости разные, и обычный DCTF 70W GL-4 сюда заливать нельзя.
    make: "Hyundai", models: ["i30 N", "Kona N", "Veloster N", "Elantra N"],
    kind: "dct", yearFrom: 2019,
    fluid: "Wet DCT Fluid (редуктор) + Wet DCT Hydraulic Oil (гидроуправление)",
    approvals: ["Hyundai/Kia WDCTF HD G", "Hyundai/Kia WDCTF HD H"],
    drainRefillLitres: 3.3, totalLitres: 5.7, serviceIntervalKm: 60_000, filter: "none",
    warning: "Мокрый 8DCT, два раздельных контура: редуктор 3,2–3,4 л и гидроуправление 2,44–2,50 л — это РАЗНЫЕ жидкости. Сухой DCTF 70W GL-4 от обычных i30 и Kona сюда не подходит.",
    note: "Общий объём двух контуров около 5,7 л. Заливать раздельно по мануалу N-версии.",
    source: "Hyundai Owner's Manual Elantra N / i30 N: Recommended lubricants and capacities",
  },
  {
    make: "Kia", models: ["Ceed", "ProCeed", "XCeed", "Rio GT", "Stonic", "Seltos", "Sportage", "Soul GT"],
    kind: "dct", yearFrom: 2016,
    fluid: "DCTF 70W", approvals: ["API GL-4", "Hyundai/Kia DCTF 70W"],
    drainRefillLitres: 1.8, totalLitres: 2, serviceIntervalKm: 60_000, filter: "none",
    warning: "Сухой 7DCT: жидкость только в редукторной части, полный объём 1,6–2,0 л. Обычный ATF в этот агрегат заливать нельзя — нужен DCTF 70W API GL-4.",
    note: "Seltos, Stonic, Rio GT, Sportage NQ5 1.6T — 1,6–1,7 л; Ceed GT, ProCeed GT, Soul GT (D7UF1) — 1,9–2,0 л.",
    source: "Kia Owner's Manual: Recommended lubricants and capacities; Kia Service Manual, DCT System",
  },
  {
    make: "Hyundai", kind: "manual",
    fluid: "75W-85 GL-4", approvals: ["API GL-4", "Hyundai MTF 75W-85"],
    drainRefillLitres: 1.9, serviceIntervalKm: 90_000, filter: "none",
    warning: "Только GL-4.",
    source: "Hyundai Service Manual: Manual Transaxle Oil",
  },
  {
    make: "Kia", kind: "manual",
    fluid: "75W-85 GL-4", approvals: ["API GL-4", "Kia MTF 75W-85"],
    drainRefillLitres: 1.9, serviceIntervalKm: 90_000, filter: "none",
    warning: "Только GL-4.",
    source: "Kia Service Manual: Manual Transaxle Oil",
  },

  // ── Volkswagen / Audi / Skoda / SEAT ──────────────────────────────────────
  {
    make: "Volkswagen", kind: "dct", gearboxCode: "DQ250",
    fluid: "DSG G 052 182", approvals: ["VW G 052 182", "VW G 052 182 A2"],
    drainRefillLitres: 5.5, totalLitres: 7, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Мокрый 6-ступенчатый DSG. Жидкость только по допуску G 052 182 — обычный ATF выводит из строя пакеты сцеплений.",
    note: "DQ250 ставится на моторы от 1.8 TSI и дизели. Сухой DQ200 (моторы 1.2-1.6) требует другого масла и меньшего объёма — какой агрегат стоит, смотрят по буквенному коду коробки на табличке.",
    source: "VW Service: Doppelkupplungsgetriebe DQ250, ATF G 052 182",
  },
  {
    make: "Volkswagen", kind: "dct", gearboxCode: "DQ200",
    fluid: "DSG G 052 512", approvals: ["VW G 052 512 A2"],
    drainRefillLitres: 1.7, totalLitres: 1.7, serviceIntervalKm: 60_000, filter: "none",
    warning: "Сухой 7-ступенчатый DSG: масло только в редукторе, сцепления сухие. Заливать масло мокрого DSG нельзя. Объём строго 1,7 л — ровно столько, сколько слили: мануал запрещает и больше, и меньше.",
    note: "DQ200 ставится на моторы 1.2-1.6. Какой агрегат стоит — смотрят по буквенному коду коробки на табличке.",
    source: "VW Service: Doppelkupplungsgetriebe DQ200, Getriebeöl G 052 512",
  },
  {
    make: "Volkswagen", kind: "automatic",
    fluid: "ATF G 055 025", approvals: ["VW G 055 025 A2", "VW G 060 162 A2"],
    drainRefillLitres: 4.0, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Гидромеханика Aisin/ZF. Допуск VW обязателен: универсальный ATF не держит фрикционные характеристики.",
    note: "Коробки 09G/09M (Aisin TF-60SN) и 0BK/0D5 (ZF 8HP). Фильтр обычно совмещён с поддоном.",
    source: "VW Service: Automatikgetriebe ATF G 055 025 / G 060 162",
  },
  {
    make: "Volkswagen", kind: "manual",
    fluid: "75W-80 GL-4", approvals: ["VW G 052 171", "API GL-4"],
    drainRefillLitres: 2.0, serviceIntervalKm: 120_000, filter: "none",
    source: "VW Service: Schaltgetriebeöl G 052 171",
  },
  {
    make: "Audi", kind: "dct", gearboxCode: "DL501",
    fluid: "S tronic G 052 529", approvals: ["VW G 052 529 A2"],
    drainRefillLitres: 6.7, totalLitres: 7.5,
    note: "Контур ATF: заводская заправка 7,0–7,5 л, замена 6,7 л. Отдельно есть второй контур — трансмиссионное масло 4,35 л, залито на весь срок.", serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Мокрый 7-ступенчатый S tronic (DL501). Жидкость строго по допуску, фильтр меняется вместе с ней.",
    source: "Audi Service: S tronic DL501, ATF G 052 529",
  },
  {
    make: "Audi", kind: "automatic",
    fluid: "ATF G 060 162", approvals: ["VW G 060 162 A2", "ZF LifeguardFluid 8"],
    drainRefillLitres: 4.5, totalLitres: 9.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "ZF 8HP: только оригинальная жидкость ZF/VAG.",
    source: "Audi Service: Automatikgetriebe ZF 8HP, ATF G 060 162",
  },
  {
    make: "Audi", kind: "cvt", gearboxCode: "Multitronic",
    fluid: "CVT G 052 180", approvals: ["VW G 052 180 A2", "VW G 052 516 A2"],
    drainRefillLitres: 5.0, totalLitres: 7.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Multitronic — цепной вариатор. Жидкость только своя, ATF категорически нельзя. Объёмы даны для первого поколения (01J/0AN) на G 052 180; у 0AW с 2008 года другая жидкость G 052 516 и заправка около 8 л.",
    source: "Audi Service: Multitronic, CVT-Öl G 052 180",
  },
  {
    make: "Skoda", kind: "dct", gearboxCode: "DQ200",
    fluid: "DSG G 052 512", approvals: ["VW G 052 512 A2"],
    drainRefillLitres: 1.7, totalLitres: 1.7, serviceIntervalKm: 60_000, filter: "none",
    warning: "Сухой 7DSG: масло только в редукторе, вся заправка 1,7 л. Гидравлика мехатроника — отдельный контур на другой жидкости, её при замене масла не трогают.",
    source: "Skoda Service: DQ200, Getriebeöl G 052 512",
  },
  {
    make: "Skoda", kind: "automatic",
    fluid: "ATF G 055 025", approvals: ["VW G 055 025 A2"],
    drainRefillLitres: 4.0, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "Skoda Service: Automatikgetriebe ATF G 055 025",
  },
  {
    make: "Skoda", kind: "manual",
    fluid: "75W-80 GL-4", approvals: ["VW G 052 171", "API GL-4"],
    drainRefillLitres: 2.0, serviceIntervalKm: 120_000, filter: "none",
    source: "Skoda Service: Schaltgetriebeöl G 052 171",
  },

  // ── BMW ───────────────────────────────────────────────────────────────────
  {
    make: "BMW", kind: "automatic", yearFrom: 2009,
    fluid: "ATF ZF LifeguardFluid 8", approvals: ["ZF LifeguardFluid 8", "BMW 83 22 2 289 720"],
    drainRefillLitres: 5.0, totalLitres: 9.0, serviceIntervalKm: 80_000, filter: "replaceable",
    warning: "ZF 8HP: жидкость и фильтр только оригинальные, фильтр совмещён с поддоном.",
    note: "«Заправлено на весь срок службы» — маркетинг; при пробегах Казахстана меняется по регламенту сервиса.",
    source: "ZF Service Information: 8HP, LifeguardFluid 8",
  },
  {
    make: "BMW", kind: "automatic", yearTo: 2012,
    fluid: "ATF ZF LifeguardFluid 6", approvals: ["ZF LifeguardFluid 6", "BMW ATF 3+"],
    drainRefillLitres: 5.0, totalLitres: 9.5, serviceIntervalKm: 80_000, filter: "replaceable",
    warning: "ZF 6HP: LifeguardFluid 6, не 8.",
    source: "ZF Service Information: 6HP, LifeguardFluid 6",
  },
  {
    make: "BMW", kind: "manual",
    fluid: "MTF-LT-5", approvals: ["BMW MTF-LT-5", "BMW MTF-LT-4"],
    drainRefillLitres: 1.5, serviceIntervalKm: 100_000, filter: "none",
    source: "BMW Service Information: Manual Transmission Fluid MTF-LT-5",
  },

  // ── Mercedes-Benz ─────────────────────────────────────────────────────────
  {
    make: "Mercedes-Benz", kind: "automatic", yearFrom: 2014, gearboxCode: "725.0",
    fluid: "ATF MB 236.17", approvals: ["MB-Approval 236.17"],
    drainRefillLitres: 6.0, totalLitres: 9.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "9G-Tronic: только 236.17. Жидкости 236.14/236.15 от 7G сюда не подходят.",
    source: "Mercedes-Benz Betriebsstoff-Vorschriften 236.17",
  },
  {
    make: "Mercedes-Benz", kind: "automatic", yearFrom: 2004, yearTo: 2016, gearboxCode: "722.9",
    fluid: "ATF MB 236.15", approvals: ["MB-Approval 236.15", "MB-Approval 236.14"],
    drainRefillLitres: 6.0, totalLitres: 9.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "7G-Tronic 722.9: 236.14/236.15. Красная 236.12 от 722.6 не подходит.",
    source: "Mercedes-Benz Betriebsstoff-Vorschriften 236.14/236.15",
  },
  {
    make: "Mercedes-Benz", kind: "automatic", yearTo: 2008, gearboxCode: "722.6",
    fluid: "ATF MB 236.12", approvals: ["MB-Approval 236.12", "MB-Approval 236.10"],
    drainRefillLitres: 5.5, totalLitres: 8.5, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "Mercedes-Benz Betriebsstoff-Vorschriften 236.10/236.12",
  },
  {
    make: "Mercedes-Benz", kind: "manual",
    fluid: "MB 235.10", approvals: ["MB-Approval 235.10", "MB-Approval 235.11"],
    drainRefillLitres: 1.6, serviceIntervalKm: 120_000, filter: "none",
    source: "Mercedes-Benz Betriebsstoff-Vorschriften 235.10",
  },

  // ── Honda ─────────────────────────────────────────────────────────────────
  {
    make: "Honda", kind: "automatic",
    fluid: "ATF DW-1", approvals: ["Honda ATF DW-1", "Honda ATF-Z1 (заменена на DW-1)"],
    drainRefillLitres: 3.0, totalLitres: 6.5, serviceIntervalKm: 60_000, filter: "integrated",
    warning: "Только Honda DW-1. Универсальные ATF дают вибрацию гидротрансформатора. Фильтр внутренний, не обслуживается.",
    source: "Honda Service Information: Automatic Transmission Fluid DW-1",
  },
  {
    make: "Honda", models: ["CR-V", "Civic", "Accord", "HR-V", "Vezel", "Fit", "Jazz", "Freed", "Shuttle"],
    kind: "cvt", yearFrom: 2013,
    fluid: "CVT HCF-2", approvals: ["Honda HCF-2"],
    drainRefillLitres: 3.5, totalLitres: 6.0, serviceIntervalKm: 40_000, filter: "replaceable",
    warning: "HCF-2 и старая HMMF не взаимозаменяемы. ATF в вариатор Honda заливать нельзя.",
    source: "Honda Service Information: CVT Fluid HCF-2",
  },
  {
    make: "Honda", kind: "cvt", yearTo: 2012,
    fluid: "CVT HMMF", approvals: ["Honda HMMF"],
    drainRefillLitres: 3.5, serviceIntervalKm: 40_000, filter: "replaceable",
    warning: "Старые вариаторы Honda: только HMMF.",
    source: "Honda Service Information: Honda Multi Matic Fluid (HMMF)",
  },
  {
    make: "Honda", kind: "manual",
    fluid: "MTF 75W-80 GL-4", approvals: ["Honda MTF-3", "API GL-4"],
    drainRefillLitres: 1.8, serviceIntervalKm: 80_000, filter: "none",
    source: "Honda Service Information: Manual Transmission Fluid",
  },

  {
    // Pilot четвёртого поколения: десятиступенчатый автомат собственной
    // разработки Honda. Марочная запись отдаёт всем автоматам DW-1, а этой
    // коробке положена Type 2.0 — жидкости разные, и запись перекрывает
    // марочную по моделям и году.
    make: "Honda", models: ["Pilot"], yearFrom: 2023,
    kind: "automatic", gearboxCode: "10AT",
    fluid: "ATF Type 2.0", approvals: ["Honda ATF Type 2.0"],
    serviceIntervalKm: 60_000, filter: "integrated",
    warning: "Только ATF Type 2.0. DW-1 с прошлых Pilot и Type 3.1 от девятиступенчатой ZF этой коробке не подходят.",
    note: "Все комплектации, включая TrailSport. Фильтр внутренний, отдельно не обслуживается — объём заливки брать из руководства.",
    source: "Honda Service Information: 10-Speed Automatic Transmission, Honda ATF Type 2.0; руководство Honda Pilot 2023+, раздел «Specifications»",
  },

  // ── Mazda ─────────────────────────────────────────────────────────────────
  {
    make: "Mazda", kind: "automatic", yearFrom: 2012,
    fluid: "ATF FZ", approvals: ["Mazda ATF FZ"],
    drainRefillLitres: 4.0, totalLitres: 7.5, serviceIntervalKm: 60_000, filter: "integrated",
    warning: "Skyactiv-Drive: только ATF FZ, жидкость M-V от старых коробок не подходит.",
    source: "Mazda Service Information: ATF FZ (Skyactiv-Drive)",
  },
  {
    make: "Mazda", kind: "automatic", yearTo: 2012,
    fluid: "ATF M-V", approvals: ["Mazda ATF M-V", "JWS 3309"],
    drainRefillLitres: 3.5, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "Mazda Service Information: ATF M-V",
  },
  {
    make: "Mazda", kind: "manual",
    fluid: "75W-80 GL-4", approvals: ["API GL-4", "Mazda MTF"],
    drainRefillLitres: 2.0, serviceIntervalKm: 90_000, filter: "none",
    source: "Mazda Service Information: Manual Transaxle Oil",
  },

  // ── Subaru ────────────────────────────────────────────────────────────────
  {
    make: "Subaru", kind: "cvt", yearFrom: 2010,
    fluid: "CVTF Lineartronic", approvals: ["Subaru CVTF", "Subaru CVTF-II (High Torque)"],
    drainRefillLitres: 5.5, totalLitres: 11.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Lineartronic: только жидкость Subaru нужного типа. Обычная CVTF и CVTF-II не взаимозаменяемы, ATF недопустим.",
    note: "У вариатора два фильтра: внешний картридж и сетка в поддоне.",
    source: "Subaru Service Manual: Lineartronic CVT Fluid",
  },
  {
    make: "Subaru", kind: "automatic", yearTo: 2012,
    fluid: "ATF HP", approvals: ["Subaru ATF HP", "Subaru ATF"],
    drainRefillLitres: 4.0, totalLitres: 9.0, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "Subaru Service Manual: Automatic Transmission Fluid HP",
  },
  {
    make: "Subaru", kind: "manual",
    fluid: "75W-90 GL-5", approvals: ["API GL-5", "Subaru Extra MT"],
    drainRefillLitres: 3.5, serviceIntervalKm: 60_000, filter: "none",
    note: "У Subaru МКПП и главная передача в общем картере — здесь допустим GL-5.",
    source: "Subaru Service Manual: Manual Transmission Gear Oil",
  },

  // ── Mitsubishi ────────────────────────────────────────────────────────────
  {
    // Вариаторы Jatco появились у Lancer X и Outlander XL раньше, чем Mitsubishi
    // перешла на J4. Без этой записи машина 2008 года подхватывала автоматную
    // строку с ATF SP-III — то самое, от чего страхует предупреждение «ATF в
    // вариатор нельзя», только стояло оно на записи, до которой машина не
    // доезжала. Годы закрыты с обеих сторон, поэтому запись точнее общей и
    // перекрытия с ней не даёт.
    make: "Mitsubishi", models: ["Outlander", "ASX", "Lancer", "RVR", "Delica"],
    kind: "cvt", yearFrom: 2007, yearTo: 2011,
    fluid: "CVTF-J1", approvals: ["Mitsubishi Diamond CVTF-J1"],
    drainRefillLitres: 4.5, totalLitres: 7.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Заливается только J1. ATF в вариатор нельзя ни при каких условиях, а J4 обратной совместимости с J1 не гарантирует.",
    note: "Вариаторы Jatco JF011E на Lancer X и Outlander XL до перехода марки на CVTF-J4.",
    source: "Mitsubishi Service Manual: Diamond CVTF-J1",
  },
  {
    make: "Mitsubishi", models: ["Outlander", "ASX", "Lancer", "Eclipse Cross", "RVR", "Delica"],
    kind: "cvt", yearFrom: 2012,
    fluid: "CVTF-J4", approvals: ["Mitsubishi Diamond CVTF-J4", "Mitsubishi CVTF-J1"],
    drainRefillLitres: 4.5, totalLitres: 7.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "J4 пришла на смену J1 и обратной совместимости не гарантирует — сверить по мануалу. ATF в вариатор нельзя.",
    source: "Mitsubishi Service Manual: Diamond CVTF-J4",
  },
  {
    make: "Mitsubishi", kind: "automatic",
    fluid: "ATF SP-III", approvals: ["Mitsubishi Diamond ATF SP-III"],
    drainRefillLitres: 3.5, totalLitres: 7.5, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "Mitsubishi Service Manual: Diamond ATF SP-III",
  },
  {
    make: "Mitsubishi", kind: "manual",
    fluid: "75W-85 GL-4", approvals: ["API GL-4"],
    drainRefillLitres: 2.2, serviceIntervalKm: 90_000, filter: "none",
    source: "Mitsubishi Service Manual: Manual Transaxle Oil",
  },

  // ── GM: Chevrolet / Opel / Ravon / Cadillac ───────────────────────────────
  {
    make: "Chevrolet", kind: "automatic", yearFrom: 2006,
    fluid: "ATF Dexron VI", approvals: ["GM Dexron VI"],
    drainRefillLitres: 4.0, totalLitres: 7.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Dexron III заменять на VI можно, обратно — нет.",
    note: "Коробки 6T30/6T40/6T45 и Aisin AF-40.",
    source: "GM Service Information: Dexron VI Automatic Transmission Fluid",
  },
  {
    // Aveo и Cobalt убраны: вариатора у них не было вовсе — механика и
    // обычный автомат. Запись предлагала им жидкость несуществующего агрегата.
    make: "Chevrolet", models: ["Spark", "Onix", "Malibu", "Tracker", "Monza"],
    kind: "cvt", yearFrom: 2019,
    fluid: "CVT Dexron", approvals: ["GM Dexron CVT"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Вариатор: только CVT-жидкость GM, Dexron VI не подходит.",
    source: "GM Service Information: Dexron CVT Fluid",
  },
  {
    make: "Chevrolet", kind: "manual",
    fluid: "75W-90 GL-4", approvals: ["API GL-4", "GM Synchromesh"],
    drainRefillLitres: 2.0, serviceIntervalKm: 90_000, filter: "none",
    source: "GM Service Information: Manual Transmission Fluid",
  },
  {
    make: "Ravon", kind: "automatic",
    fluid: "ATF Dexron VI", approvals: ["GM Dexron VI"],
    drainRefillLitres: 3.5, totalLitres: 6.5, serviceIntervalKm: 60_000, filter: "replaceable",
    note: "Платформа GM Uzbekistan: агрегаты и жидкости Chevrolet.",
    source: "GM Service Information: Dexron VI Automatic Transmission Fluid",
  },
  {
    make: "Ravon", kind: "manual",
    fluid: "75W-90 GL-4", approvals: ["API GL-4"],
    drainRefillLitres: 2.0, serviceIntervalKm: 90_000, filter: "none",
    source: "GM Service Information: Manual Transmission Fluid",
  },

  // ── Renault / Dacia / Lada ────────────────────────────────────────────────
  {
    // Logan и Sandero убраны: они шли с механикой и автоматом DP0/DP8,
    // вариатора у них не было.
    make: "Renault", models: ["Duster", "Kaptur", "Arkana", "Fluence", "Megane"],
    kind: "cvt", yearFrom: 2015,
    fluid: "CVT NS-3", approvals: ["Nissan CVT Fluid NS-3", "Renault CVT Fluid"],
    drainRefillLitres: 5.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Вариатор Jatco JF015E/JF016E: только NS-3. ATF заливать нельзя.",
    source: "Renault Service: Boîte CVT Jatco, fluide NS-3",
  },
  {
    make: "Renault", kind: "automatic",
    fluid: "ATF Matic D3 SYN", approvals: ["Elf Renaultmatic D3 SYN", "Dexron III"],
    drainRefillLitres: 3.5, totalLitres: 6.5, serviceIntervalKm: 60_000, filter: "replaceable",
    note: "Коробки DP0/DP2/AL4 и родственные.",
    source: "Renault Service: Boîte automatique DP0/AL4",
  },
  {
    make: "Renault", kind: "manual",
    fluid: "75W-80 GL-4+", approvals: ["API GL-4", "Elf Tranself NFJ 75W-80"],
    drainRefillLitres: 2.5, serviceIntervalKm: 90_000, filter: "none",
    source: "Renault Service: Boîte manuelle JR5/JH3",
  },
  {
    make: "Lada", models: ["Vesta", "XRAY", "Largus", "Granta"],
    kind: "automatic",
    fluid: "ATF Matic-S", approvals: ["Nissan Matic Fluid S", "Jatco JF414E"],
    drainRefillLitres: 3.5, totalLitres: 6.0, serviceIntervalKm: 60_000, filter: "replaceable",
    note: "АКПП Jatco JF414E ставится на Vesta и Granta.",
    source: "Руководство по эксплуатации LADA: автоматическая коробка Jatco",
  },
  {
    make: "Lada", kind: "manual",
    fluid: "75W-85 GL-4", approvals: ["API GL-4", "СТО ААИ 003 ТМ4"],
    drainRefillLitres: 2.2, serviceIntervalKm: 75_000, filter: "none",
    warning: "Только GL-4: GL-5 разъедает синхронизаторы.",
    source: "Руководство по эксплуатации LADA: механическая коробка передач",
  },

  // ── Китайские марки ───────────────────────────────────────────────────────
  {
    make: "Chery", kind: "cvt",
    fluid: "CVT Fluid (оригинал Chery)", approvals: ["Chery CVT Fluid", "Punch VT2/VT3 CVT Fluid"],
    drainRefillLitres: 4.5, totalLitres: 7.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Вариатор Punch: только оригинальная жидкость Chery. Универсальный CVT-концентрат и ATF не подходят — обязательно сверить артикул по VIN у дилера.",
    source: "Chery Service Manual: CVT Fluid specification",
  },
  {
    make: "Chery", kind: "dct",
    fluid: "DCT Fluid (оригинал Chery)", approvals: ["Chery DCT Fluid", "Getrag DCT Fluid"],
    drainRefillLitres: 4.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Мокрый робот Getrag: жидкость строго оригинальная, артикул уточнить у дилера по VIN.",
    source: "Chery Service Manual: DCT Fluid specification",
  },
  {
    make: "Chery", kind: "automatic",
    fluid: "ATF Aisin AW-1", approvals: ["Aisin AW-1", "GM Dexron VI"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    note: "Гидромеханика Aisin 6AT. Тип агрегата обязательно сверить: часть моделей идёт с вариатором.",
    source: "Aisin Service Information: AW-1 Automatic Transmission Fluid",
  },
  {
    make: "Geely", kind: "dct",
    fluid: "DCT Fluid (оригинал Geely)", approvals: ["Geely DCTF"],
    drainRefillLitres: 4.3, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Мокрый 7DCT: только оригинальная жидкость, артикул уточнить у дилера по VIN.",
    source: "Geely Service Manual: DCT Fluid specification",
  },
  {
    make: "Geely", kind: "automatic",
    fluid: "ATF Aisin AW-1", approvals: ["Aisin AW-1", "GM Dexron VI"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    note: "Гидромеханика Aisin 6AT (Atlas, Emgrand).",
    source: "Aisin Service Information: AW-1 Automatic Transmission Fluid",
  },
  {
    make: "Haval", kind: "dct",
    fluid: "DCT Fluid (оригинал GWM)", approvals: ["Great Wall DCT Fluid"],
    drainRefillLitres: 4.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Мокрый 7DCT собственной разработки GWM: жидкость только оригинальная, артикул уточнить у дилера по VIN.",
    source: "GWM Service Manual: 7DCT Fluid specification",
  },
  {
    make: "Haval", kind: "automatic",
    fluid: "ATF Dexron VI", approvals: ["GM Dexron VI", "Aisin AW-1"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    note: "Гидромеханика 6AT. Тип коробки сверить: большинство Jolion идёт с 7DCT.",
    source: "GWM Service Manual: Automatic Transmission Fluid",
  },
  {
    make: "Changan", kind: "automatic",
    fluid: "ATF Aisin AW-1", approvals: ["Aisin AW-1", "GM Dexron VI"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    note: "Гидромеханика Aisin 6AT.",
    source: "Aisin Service Information: AW-1 Automatic Transmission Fluid",
  },
  {
    make: "Changan", kind: "cvt",
    fluid: "CVT Fluid (оригинал Changan)", approvals: ["Changan CVT Fluid"],
    drainRefillLitres: 4.5, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Вариатор: только оригинальная жидкость, артикул уточнить у дилера по VIN.",
    source: "Changan Service Manual: CVT Fluid specification",
  },
  {
    make: "BYD", kind: "dct",
    fluid: "DCT Fluid (оригинал BYD)", approvals: ["BYD DCT Fluid"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Мокрый робот BYD: только оригинальная жидкость.",
    source: "BYD Service Manual: DCT Fluid specification",
  },

  // ── Infiniti ──────────────────────────────────────────────────────────────
  {
    // Вариатор второго поколения QX50 (кузов J55, мотор VC-Turbo). Записана
    // только эта машина: QX50 до 2017 года — совсем другой автомобиль, с
    // семиступенчатым автоматом, и жидкости у них несовместимы.
    make: "Infiniti", models: ["QX50"], yearFrom: 2019,
    kind: "cvt", fluid: "CVT NS-3",
    approvals: ["Nissan CVT Fluid NS-3", "Genuine NISSAN CVT Fluid NS-3"],
    serviceIntervalKm: 96_000, filter: "replaceable",
    warning: "Только NS-3, смешивать с другими жидкостями руководство запрещает; ATF, в том числе Matic S с прошлого QX50, в этот вариатор лить нельзя. Интервал 96 000 км — заводской предел с проверкой состояния жидкости, а не рекомендация тянуть до него: в пыли и жаре менять раньше.",
    note: "Фильтры сменные, оба есть в оригинальном каталоге: 31726-28X0A и сетка-маслоприёмник 31728-28X0A. Заправочный объём Infiniti не публикует — в таблице ёмкостей прочерк.",
    source: "2020 Infiniti QX50 Owner's Manual, «Recommended fluids/lubricants and capacities» и раздел регламента, NOTE (2); каталог оригинальных деталей Infiniti",
  },

  // ── JAC ───────────────────────────────────────────────────────────────────
  {
    // Механика S5 идёт в двух исполнениях с разным объёмом заливки, поэтому
    // записи две: числовое поле объёма читает механик, и одна цифра на обе
    // коробки означала бы недолив у половины машин.
    make: "JAC", models: ["S5"], yearFrom: 2015, yearTo: 2021,
    kind: "manual", gearboxCode: "6MT",
    fluid: "75W-90 GL-4", approvals: ["API GL-4", "JAC GEAPARD X4 75W90"],
    drainRefillLitres: 3.0, filter: "none",
    warning: "Только GL-4: сернистые присадки GL-5 разъедают синхронизаторы из жёлтого металла.",
    note: "Модификации 2.0T и 1.5T GDI. Сменного фильтра нет по конструкции.",
    source: "Руководство по эксплуатации JAC S5, раздел «Параметры мощности»; документ JAC «Требования к техническим жидкостям»",
  },
  {
    make: "JAC", models: ["S5"], yearFrom: 2015, yearTo: 2021,
    kind: "manual", gearboxCode: "5MT",
    fluid: "75W-90 GL-4", approvals: ["API GL-4", "JAC GEAPARD X4 75W90"],
    drainRefillLitres: 2.1, filter: "none",
    warning: "Только GL-4: сернистые присадки GL-5 разъедают синхронизаторы из жёлтого металла.",
    note: "Модификация 2.0 VVT. Сменного фильтра нет по конструкции.",
    source: "Руководство по эксплуатации JAC S5, раздел «Параметры мощности»; документ JAC «Требования к техническим жидкостям»",
  },

  // ── Прочие массовые ───────────────────────────────────────────────────────
  {
    make: "Ford", kind: "automatic",
    fluid: "ATF Mercon LV", approvals: ["Ford Mercon LV", "Ford WSS-M2C938-A"],
    drainRefillLitres: 4.0, totalLitres: 8.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Mercon LV и Mercon V не взаимозаменяемы.",
    source: "Ford Service Information: Mercon LV Automatic Transmission Fluid",
  },
  {
    // Под именем PowerShift у Ford две разные коробки. Одной записью их крыть
    // нельзя: на Mondeo механику показывали 1,9 л вместо 7,3 — недолив в
    // четыре раза.
    make: "Ford", models: ["Fiesta", "Focus", "EcoSport", "B-MAX"],
    kind: "dct", gearboxCode: "6DCT250",
    fluid: "Ford 75W FE (DCT Fluid)", approvals: ["Ford WSS-M2C200-D2"],
    drainRefillLitres: 1.8, totalLitres: 1.8, serviceIntervalKm: 60_000, filter: "none",
    warning: "Сухой PowerShift: жидкость только в редукторе, вся заправка 1,8 л. Слив-залив здесь и есть полная замена — «вдвое больше» заливать некуда.",
    source: "Ford Service Information: 6DCT250 (DPS6) Transmission Fluid",
  },
  {
    make: "Ford", models: ["Mondeo", "Kuga", "S-MAX", "Galaxy"],
    kind: "dct", gearboxCode: "6DCT450",
    fluid: "Ford BO-DC DCT Fluid", approvals: ["Ford WSS-M2C936-A"],
    drainRefillLitres: 5.5, totalLitres: 7.3, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Мокрый PowerShift: другая жидкость, чем у сухого 6DCT250 с Fiesta и Focus, и объём вчетверо больше. Ford 75W FE сюда не подходит.",
    source: "Ford Service Information: 6DCT450 (MPS6) Transmission Fluid",
  },
  {
    make: "Peugeot", kind: "automatic",
    fluid: "ATF Aisin AW-1", approvals: ["Aisin AW-1", "PSA 9736.22"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "PSA Service: Boîte automatique Aisin, fluide AW-1",
  },
  {
    make: "Suzuki", kind: "automatic",
    fluid: "ATF 3317", approvals: ["Suzuki ATF 3317", "JWS 3309"],
    drainRefillLitres: 3.0, totalLitres: 6.0, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "Suzuki Service Manual: Automatic Transmission Fluid 3317",
  },
  {
    make: "Suzuki", kind: "cvt",
    fluid: "CVT Green 2", approvals: ["Suzuki CVT Fluid Green 2", "Suzuki CVT Fluid Green 1"],
    drainRefillLitres: 4.0, serviceIntervalKm: 60_000, filter: "replaceable",
    warning: "Green 1 и Green 2 не взаимозаменяемы.",
    source: "Suzuki Service Manual: CVT Fluid Green 2",
  },
  {
    make: "Land Rover", kind: "automatic",
    fluid: "ATF ZF LifeguardFluid 8", approvals: ["ZF LifeguardFluid 8", "Land Rover TYK500050"],
    drainRefillLitres: 5.0, totalLitres: 9.0, serviceIntervalKm: 80_000, filter: "replaceable",
    source: "ZF Service Information: 8HP, LifeguardFluid 8",
  },
  {
    make: "Volvo", kind: "automatic",
    fluid: "ATF Aisin AW-1", approvals: ["Aisin AW-1", "Volvo 31256774"],
    drainRefillLitres: 4.0, totalLitres: 7.7, serviceIntervalKm: 60_000, filter: "replaceable",
    source: "Aisin Service Information: AW-1 Automatic Transmission Fluid",
  },
];

/** Насколько узко запись описывает машину: чем больше, тем точнее совпадение. */
/**
 * Насколько точно запись описывает конкретную машину.
 *
 * Одних только «есть список моделей» и «есть годы» мало: «i30 N» подходит и
 * записи «i30 N», и записи «i30» — обе со списком моделей и годом, ранг
 * одинаковый, и механику прилетали обе. А это разные коробки: у гражданской
 * сухой 7DCT, у N — мокрый 8DCT на другой жидкости. Поэтому к рангу
 * добавляется длина совпавшего имени модели: чем длиннее эталон, который
 * сошёлся, тем точнее запись. Ранг умножен на сто, чтобы длина имени решала
 * только при равенстве остальных признаков.
 */
function specificity(entry: TransmissionFluidReference, model?: string): number {
  const base = (entry.models?.length ? 4 : 0) + (entry.yearFrom ? 2 : 0) + (entry.yearTo ? 2 : 0)
    + (entry.gearboxCode ? 1 : 0);
  const matched = model && entry.models?.length
    ? entry.models.filter((candidate) => modelMatches(candidate, model))
      .reduce((longest, candidate) => Math.max(longest, clean(candidate).length), 0)
    : 0;
  return base * 100 + Math.min(matched, 99);
}

export type TransmissionLookupQuery = {
  make?: string;
  model?: string;
  year?: number;
  /** Тип коробки, если он уже известен: сузит выбор до нужного агрегата. */
  kind?: GearboxKind;
};

/**
 * Все записи, подходящие машине, от самой точной к самой общей. Возвращается
 * список, потому что у одной машины бывает и АКПП, и раздатка, и МКПП в разных
 * комплектациях — какая именно стоит, решает менеджер.
 */
export function findTransmissionFluids(query: TransmissionLookupQuery): TransmissionFluidReference[] {
  const make = (query.make ?? "").trim();
  if (!make) return [];
  const model = (query.model ?? "").trim();
  const year = Number(query.year) || undefined;

  const matches = TRANSMISSION_FLUID_REFERENCE.filter((entry) => {
    if (clean(entry.make) !== clean(make)) return false;
    if (query.kind && entry.kind !== query.kind) return false;
    if (entry.models?.length) {
      if (!model) return false;
      if (!entry.models.some((candidate) => modelMatches(candidate, model))) return false;
    }
    if (year) {
      if (entry.yearFrom && year < entry.yearFrom) return false;
      if (entry.yearTo && year > entry.yearTo) return false;
    }
    return true;
  });

  // По каждому типу агрегата оставляем самые точные записи: иначе менеджеру
  // прилетают две «АКПП» — общая по марке и точная по модели и годам.
  //
  // Но если у марки несколько разных агрегатов одного типа (сухой DQ200 и
  // мокрый DQ250 — оба «робот», а жидкости несовместимы), выбирать за
  // менеджера нельзя: показываем все и пусть решает тот, у кого машина перед
  // глазами.
  const byKind = new Map<GearboxKind, TransmissionFluidReference[]>();
  for (const entry of matches) {
    const current = byKind.get(entry.kind) ?? [];
    const best = current.length ? specificity(current[0], model) : -1;
    const score = specificity(entry, model);
    if (score > best) byKind.set(entry.kind, [entry]);
    else if (score === best) byKind.set(entry.kind, [...current, entry]);
  }
  return [...byKind.values()].flat().sort((left, right) => specificity(right, model) - specificity(left, model));
}

export const KIND_LABELS: Record<GearboxKind, string> = {
  automatic: "АКПП",
  cvt: "Вариатор CVT",
  dct: "Робот DCT",
  manual: "МКПП",
};

export const FILTER_LABELS: Record<TransmissionFilterKind, string> = {
  replaceable: "фильтр меняется вместе с жидкостью",
  integrated: "фильтр несъёмный: меняется поддон в сборе или промывается сетка",
  none: "сменного фильтра нет по конструкции",
};

export function transmissionReferenceSize(): number {
  return TRANSMISSION_FLUID_REFERENCE.length;
}
