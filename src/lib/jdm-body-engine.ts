/**
 * Японский номер кузова (FRAME, 車台番号) → код двигателя.
 *
 * Зачем. У праворульной японской машины нет VIN: в техпаспорте стоит номер
 * кузова — «H57A0029434» или «NZE121-3012345». Его первая часть — заводской
 * код кузова, и у многих кузовов мотор ровно один: Pajero Junior H57A — только
 * 4A31, Corolla NZE121 — только 1NZ-FE. Каталоги модификаций такие машины
 * знают не всегда (Pajero Junior 1996 в SCT есть, но без продуктов), а запрос
 * к ИИ по VIN долгий — 18.09 приёмка H57A упёрлась в потолок времени. Таблица
 * отдаёт код сразу и без сети.
 *
 * Правила таблицы:
 * - только кузова, у которых мотор единственный в пределах японского рынка;
 *   если под кодом кузова было два мотора (JZX100 — 1JZ-GE и 1JZ-GTE, ZRT260 —
 *   2ZR-FE до 2010 и 2ZR-FAE после), строки нет — лучше «не знаю», чем чужой
 *   объём масла;
 * - у каждой строки источник: спецификации производителя, таблицы по
 *   оригинальным руководствам (toyota-club.net), Википедия;
 * - объём из источника сверяется с техпаспортом (±5 %): ошибка в таблице или
 *   опечатка в номере не превратятся в чужой мотор, ответ будет «не знаю»;
 * - только номер кузова, не VIN: у экспортных машин с 17-значным VIN под тем
 *   же кодом бывают другие моторы (Fit GD1 в Европе — 1.2 L12A);
 * - кузов, у которого под одним кодом мотора шли атмосферная и турбо-версия с
 *   разной заправкой (Airtrek CU2W: 4G63 SOHC и 4G63 Turbo-R), в таблицу не
 *   входит — код мотора есть, а масло по нему выйдет от другой версии. По
 *   этому правилу убраны кей-кары eK H81W/H82W, Toppo H82A (3G83 атмо и
 *   интеркулер-турбо: турбо руководство запрещает 5W-30, а запись 3G83 даёт
 *   его основным), eK B11W и i HA1W (3B20 атмо и турбо);
 * - если запись справочника масел по коду мотора собрана по руководствам
 *   других моделей, а для этого кузова заводского документа нет (4A30 у
 *   Toppo BJ H41A/H46A и Pajero Mini H51A/H56A), у строки стоит
 *   `oilUnconfirmed`: мотор по кузову называется, а масло по нему подбор
 *   подписывает «по сторонним каталогам, подтвердить».
 *
 * Таблица серверная: её подключают подбор по VIN (vehicle-lookup.ts), ручной
 * подбор по марке и модели (api/vehicles/search — мотор по модели для моделей,
 * покрытых таблицей целиком) и веер фильтров (список моделей японского рынка);
 * в клиентский бандл приёмки она не попадает.
 */

export type JdmMake = "Mitsubishi" | "Toyota" | "Honda" | "Nissan" | "Suzuki" | "Mazda";

export type JdmBodyEngineRow = {
  /** Код кузова так, как он стоит в номере кузова перед серийным номером: H57A, NZE121, GD1, JB23W. */
  body: string;
  make: JdmMake;
  engineCode: string;
  /** Рабочий объём по источнику, литры: сверка с техпаспортом. */
  liters: number;
  fuel: "gasoline" | "diesel";
  hybrid?: boolean;
  /** Модели и годы — подпись для менеджера. */
  models: string;
  /** Годы, если мотор кузова менялся по годам: вне диапазона строка не применяется. */
  yearFrom?: number;
  yearTo?: number;
  source: string;
  /** Одна или несколько ссылок через пробел. */
  sourceUrl: string;
  /**
   * Масло по коду мотора для этого кузова не заводское: запись справочника
   * опирается на руководства других моделей с тем же кодом, а исполнение
   * мотора у кузова своё (4A30 DOHC 20V турбо у Pajero Mini H51A/H56A).
   * Текст — пояснение для менеджера, почему масло нужно подтвердить.
   */
  oilUnconfirmed?: string;
};

/**
 * Сколько цифр в серийном номере после кода кузова. Нужно, когда номер
 * записан без дефиса: «NCP1001234567» — это NCP100 и семь цифр, а не NCP10.
 */
const SERIAL_DIGITS: Record<JdmMake, number> = {
  Toyota: 7, Mitsubishi: 7, Honda: 7, Nissan: 6, Suzuki: 6, Mazda: 6,
};

/** Допуск сверки объёма с техпаспортом: 1.4 и 1.5 л ещё различаются, 1090 и 1094 см³ — нет. */
const DISPLACEMENT_TOLERANCE = 0.05;

const TC = "toyota-club.net «Fluids & capacities», японская версия: таблица «кузов — мотор — объём — привод» (составлена по оригинальным руководствам владельца)";

export const JDM_BODY_ENGINE: JdmBodyEngineRow[] = [
  // --- Mitsubishi: кей-кары и JDM-модели (19; Airtrek CU2W убран — атмо и Turbo-R под одним кодом 4G63;
  // eK H81W/H82W/B11W, Toppo H82A, i HA1W убраны — атмо и турбо под одним кодом 3G83/3B20) ---
  { body: "CU4W", make: "Mitsubishi", engineCode: "4G64", liters: 2.4, fuel: "gasoline", models: "Airtrek 2001–2003", source: "nextage.jp «エアトレック型式：TA-CU2W»; каталоги по кузову: CU2W — 4G63 (атмо SOHC и турбо DOHC), CU4W — 4G64, CU5W — 4G69 MIVEC", sourceUrl: "https://www.nextage.jp/carcatalog/mitsubishi/airtrek/ta-cu2w/" },
  { body: "CU5W", make: "Mitsubishi", engineCode: "4G69", liters: 2.4, fuel: "gasoline", models: "Airtrek 2004–2005", source: "nextage.jp «エアトレック型式：TA-CU2W»; каталоги по кузову: CU2W — 4G63 (атмо SOHC и турбо DOHC), CU4W — 4G64, CU5W — 4G69 MIVEC", sourceUrl: "https://www.nextage.jp/carcatalog/mitsubishi/airtrek/ta-cu2w/" },
  { body: "H41A", make: "Mitsubishi", engineCode: "4A30", liters: 0.66, fuel: "gasoline", models: "Toppo BJ 1998–2002 (турбо), 2WD", source: "carused.jp (Toppo BJ): H41A/H46A — 4A30 659 cc; nextage.jp «トッポＢＪ型式：GF-H41A»; Википедия (ja) «三菱・トッポBJ»: 4A30 снят в 09.2002", sourceUrl: "https://carused.jp/engine/mitsubishi-toppo-bj", oilUnconfirmed: "Руководства на Toppo BJ H41A/H46A (4A30 DOHC 20V турбо, SOHC турбо и атмо) в справочнике нет: масло по коду 4A30 — из руководств Nissan Kix H59A и Pajero Mini H53A/H58A" },
  { body: "H42A", make: "Mitsubishi", engineCode: "3G83", liters: 0.66, fuel: "gasoline", models: "Minica / Toppo BJ 1998–2011, 2WD", source: "Википедия (ja) «三菱・トッポBJ», сноска: «3G83搭載車はH42A(2WD/乗用)、H47V(4WD/バン)等と形式名と仕様の関係も含めミニカのそれと同一»; carused.jp (Minica, Toppo BJ): H42A/H42V/H47A/H47V — 3G83 657 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%88%E3%83%83%E3%83%9DBJ" },
  { body: "H42V", make: "Mitsubishi", engineCode: "3G83", liters: 0.66, fuel: "gasoline", models: "Minica Van / Toppo BJ Van 1998–2011, 2WD", source: "Википедия (ja) «三菱・トッポBJ», сноска: «3G83搭載車はH42A(2WD/乗用)、H47V(4WD/バン)等と形式名と仕様の関係も含めミニカのそれと同一»; carused.jp (Minica, Toppo BJ): H42A/H42V/H47A/H47V — 3G83 657 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%88%E3%83%83%E3%83%9DBJ" },
  { body: "H43A", make: "Mitsubishi", engineCode: "4A31", liters: 1.1, fuel: "gasoline", models: "Toppo BJ Wide 1999–2001, 2WD", source: "Википедия (ja) «三菱・トッポBJ»: BJ Wide — «4A31型 SOHC16バルブ» 1,100 cc; carused.jp: H43A/H48A — 4A31 1,094 cc; goo-net «GF-H43A»", sourceUrl: "https://carused.jp/engine/mitsubishi-toppo-bj-wide" },
  { body: "H46A", make: "Mitsubishi", engineCode: "4A30", liters: 0.66, fuel: "gasoline", models: "Toppo BJ 1998–2002 (турбо), 4WD", source: "carused.jp (Toppo BJ): H41A/H46A — 4A30 659 cc; nextage.jp «トッポＢＪ型式：GF-H41A»; Википедия (ja) «三菱・トッポBJ»: 4A30 снят в 09.2002", sourceUrl: "https://carused.jp/engine/mitsubishi-toppo-bj", oilUnconfirmed: "Руководства на Toppo BJ H41A/H46A (4A30 DOHC 20V турбо, SOHC турбо и атмо) в справочнике нет: масло по коду 4A30 — из руководств Nissan Kix H59A и Pajero Mini H53A/H58A" },
  { body: "H47A", make: "Mitsubishi", engineCode: "3G83", liters: 0.66, fuel: "gasoline", models: "Minica / Toppo BJ 1998–2011, 4WD", source: "Википедия (ja) «三菱・トッポBJ», сноска: «3G83搭載車はH42A(2WD/乗用)、H47V(4WD/バン)等と形式名と仕様の関係も含めミニカのそれと同一»; carused.jp (Minica, Toppo BJ): H42A/H42V/H47A/H47V — 3G83 657 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%88%E3%83%83%E3%83%9DBJ" },
  { body: "H47V", make: "Mitsubishi", engineCode: "3G83", liters: 0.66, fuel: "gasoline", models: "Minica Van / Toppo BJ Van 1998–2011, 4WD", source: "Википедия (ja) «三菱・トッポBJ», сноска: «3G83搭載車はH42A(2WD/乗用)、H47V(4WD/バン)等と形式名と仕様の関係も含めミニカのそれと同一»; carused.jp (Minica, Toppo BJ): H42A/H42V/H47A/H47V — 3G83 657 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%88%E3%83%83%E3%83%9DBJ" },
  { body: "H48A", make: "Mitsubishi", engineCode: "4A31", liters: 1.1, fuel: "gasoline", models: "Toppo BJ Wide 1999–2001, 4WD", source: "Википедия (ja) «三菱・トッポBJ»: BJ Wide — «4A31型 SOHC16バルブ» 1,100 cc; carused.jp: H43A/H48A — 4A31 1,094 cc; goo-net «GF-H43A»", sourceUrl: "https://carused.jp/engine/mitsubishi-toppo-bj-wide" },
  { body: "H51A", make: "Mitsubishi", engineCode: "4A30", liters: 0.66, fuel: "gasoline", models: "Pajero Mini 1994–1998, 2WD", source: "Википедия (ja) «三菱・パジェロミニ»: 初代 «H51/56A型», мотор только 4A30 659 cc (SOHC 16V и DOHC 20V турбо); carused.jp: H51A/H56A — 4A30", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%91%E3%82%B8%E3%82%A7%E3%83%AD%E3%83%9F%E3%83%8B", oilUnconfirmed: "Руководства на Pajero Mini H51A/H56A (4A30 DOHC 20V турбо и SOHC) в справочнике нет: масло по коду 4A30 — из руководств Nissan Kix H59A и Pajero Mini H53A/H58A" },
  { body: "H53A", make: "Mitsubishi", engineCode: "4A30", liters: 0.66, fuel: "gasoline", models: "Pajero Mini 1998–2012, 2WD", source: "Википедия (ja) «三菱・パジェロミニ»: 2代目 «H53/58A型», мотор только 4A30 659 cc (NA и турбо); carused.jp: H53A/H58A — 4A30", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%91%E3%82%B8%E3%82%A7%E3%83%AD%E3%83%9F%E3%83%8B" },
  { body: "H56A", make: "Mitsubishi", engineCode: "4A30", liters: 0.66, fuel: "gasoline", models: "Pajero Mini 1994–1998, 4WD", source: "Википедия (ja) «三菱・パジェロミニ»: 初代 «H51/56A型», мотор только 4A30 659 cc (SOHC 16V и DOHC 20V турбо); carused.jp: H51A/H56A — 4A30", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%91%E3%82%B8%E3%82%A7%E3%83%AD%E3%83%9F%E3%83%8B", oilUnconfirmed: "Руководства на Pajero Mini H51A/H56A (4A30 DOHC 20V турбо и SOHC) в справочнике нет: масло по коду 4A30 — из руководств Nissan Kix H59A и Pajero Mini H53A/H58A" },
  { body: "H57A", make: "Mitsubishi", engineCode: "4A31", liters: 1.1, fuel: "gasoline", models: "Pajero Junior 1995–1998", source: "Википедия (ja) «三菱・パジェロジュニア»: инфобокс «H57A型», «4A31 1,094cc 直列4気筒 SOHC 16バルブ», единственный мотор модели; carused.jp: H57A — 4A31 1,094 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%91%E3%82%B8%E3%82%A7%E3%83%AD%E3%82%B8%E3%83%A5%E3%83%8B%E3%82%A2" },
  { body: "H58A", make: "Mitsubishi", engineCode: "4A30", liters: 0.66, fuel: "gasoline", models: "Pajero Mini 1998–2012, 4WD", source: "Википедия (ja) «三菱・パジェロミニ»: 2代目 «H53/58A型», мотор только 4A30 659 cc (NA и турбо); carused.jp: H53A/H58A — 4A30", sourceUrl: "https://ja.wikipedia.org/wiki/%E4%B8%89%E8%8F%B1%E3%83%BB%E3%83%91%E3%82%B8%E3%82%A7%E3%83%AD%E3%83%9F%E3%83%8B" },
  { body: "H66W", make: "Mitsubishi", engineCode: "4G93", liters: 1.8, fuel: "gasoline", models: "Pajero iO 1998–2007 (3 двери)", source: "nextage.jp «パジェロイオ型式：GF-H76W» — все комплектации 1,834 cc (4G93); поиск по каталогам: H66W/H76W — 4G93, H67W/H77W — 4G94", sourceUrl: "https://www.nextage.jp/carcatalog/mitsubishi/pajero_io/gf-h76w/" },
  { body: "H67W", make: "Mitsubishi", engineCode: "4G94", liters: 2, fuel: "gasoline", models: "Pajero iO 2000–2007 (3 двери)", source: "nextage.jp «パジェロイオ型式：GH-H77W» — 1,999 cc (4G94); H67W/H77W — 4G94", sourceUrl: "https://www.nextage.jp/carcatalog/mitsubishi/pajero_io/gh-h77w/" },
  { body: "H76W", make: "Mitsubishi", engineCode: "4G93", liters: 1.8, fuel: "gasoline", models: "Pajero iO 1998–2007 (5 дверей)", source: "nextage.jp «パジェロイオ型式：GF-H76W» — все комплектации 1,834 cc (4G93); поиск по каталогам: H66W/H76W — 4G93, H67W/H77W — 4G94", sourceUrl: "https://www.nextage.jp/carcatalog/mitsubishi/pajero_io/gf-h76w/" },
  { body: "H77W", make: "Mitsubishi", engineCode: "4G94", liters: 2, fuel: "gasoline", models: "Pajero iO 2000–2007 (5 дверей)", source: "nextage.jp «パジェロイオ型式：GH-H77W» — 1,999 cc (4G94); H67W/H77W — 4G94", sourceUrl: "https://www.nextage.jp/carcatalog/mitsubishi/pajero_io/gh-h77w/" },
  // --- Toyota: у Toyota буквы перед номером кузова — семейство мотора (NZ, ZZ, AZ…), а номер без буквы кузова G/W/V (291) ---
  { body: "ACA20", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "RAV4 2000–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/rav4_20j.htm" },
  { body: "ACA21", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "RAV4 2000–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/rav4_20j.htm" },
  { body: "ACA31", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "RAV4 2006–2016, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/rav4_30j.htm" },
  { body: "ACA36", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "RAV4 2006–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/rav4_30j.htm" },
  { body: "ACM10", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Gaia 1998–2004, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/gaia.htm" },
  { body: "ACM15", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Gaia 1998–2004, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/gaia.htm" },
  { body: "ACM21", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Ipsum 2001–2009, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ipsum_20.htm" },
  { body: "ACM26", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Ipsum 2001–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ipsum_20.htm" },
  { body: "ACN10", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Nadia 1998–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/nadia.htm" },
  { body: "ACN15", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Nadia 1998–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/nadia.htm" },
  { body: "ACR30", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Estima 1999–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_30.htm" },
  { body: "ACR40", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Estima 1999–2006, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_30.htm" },
  { body: "ACR50", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Estima 2006–2019, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_50.htm" },
  { body: "ACR55", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Estima 2006–2019, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_50.htm" },
  { body: "ACT15", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Opa 2000–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/opa.htm" },
  { body: "ACU10", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Harrier 2000–2003, 2WD", source: "Википедия (ja) «トヨタ・ハリアー»: 初代 «SXU1#W/ACU1#W/MCU1#W型», моторы 5S-FE 2.2 → 2AZ-FE 2.4 и 1MZ-FE 3.0; буквы перед номером у Toyota — семейство мотора (SX — S, AC — AZ, MC — MZ), объёмы разные и сверяются с техпаспортом", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%83%AA%E3%82%A2%E3%83%BC" },
  { body: "ACU15", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Harrier 2000–2003, 4WD", source: "Википедия (ja) «トヨタ・ハリアー»: 初代 «SXU1#W/ACU1#W/MCU1#W型», моторы 5S-FE 2.2 → 2AZ-FE 2.4 и 1MZ-FE 3.0; буквы перед номером у Toyota — семейство мотора (SX — S, AC — AZ, MC — MZ), объёмы разные и сверяются с техпаспортом", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%83%AA%E3%82%A2%E3%83%BC" },
  { body: "ACU20", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Kluger 2000–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/kluger.htm" },
  { body: "ACU25", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Kluger 2000–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/kluger.htm" },
  { body: "ACU30", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Harrier 2003–2013, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_30.htm" },
  { body: "ACU35", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Harrier 2003–2013, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_30.htm" },
  { body: "ACV30", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Camry 2001–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_30j.htm" },
  { body: "ACV35", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Camry 2001–2006, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_30j.htm" },
  { body: "ACV40", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Camry 2006–2011, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_40j.htm" },
  { body: "ACV45", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Camry 2006–2011, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_40j.htm" },
  { body: "ANE10", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Wish 2003–2009, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/wish_10.htm" },
  { body: "ANE11", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Wish 2003–2009, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/wish_10.htm" },
  { body: "ANH10", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Alphard 2002–2008, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_10.htm" },
  { body: "ANH15", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Alphard 2002–2008, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_10.htm" },
  { body: "ANH20", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Alphard/Vellfire 2008–2015, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_20.htm" },
  { body: "ANH25", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Alphard/Vellfire 2008–2015, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_20.htm" },
  { body: "ANM10", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Isis 2004–2017, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/isis.htm" },
  { body: "ANM15", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Isis 2004–2017, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/isis.htm" },
  { body: "ASU60", make: "Toyota", engineCode: "8AR-FTS", liters: 2, fuel: "gasoline", models: "Harrier 2013–2020, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_60.htm" },
  { body: "ASU65", make: "Toyota", engineCode: "8AR-FTS", liters: 2, fuel: "gasoline", models: "Harrier 2013–2020, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_60.htm" },
  { body: "AT191", make: "Toyota", engineCode: "7A-FE", liters: 1.8, fuel: "gasoline", models: "Caldina Wagon 1992–1997, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_190.htm" },
  { body: "AT211", make: "Toyota", engineCode: "7A-FE", liters: 1.8, fuel: "gasoline", models: "Caldina 1997–2002; Carina 1996–2001; Corona 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_210.htm https://toyota-club.net/files/techdata/ttx/carina_210.htm https://toyota-club.net/files/techdata/ttx/corona_210.htm" },
  { body: "AT212", make: "Toyota", engineCode: "5A-FE", liters: 1.5, fuel: "gasoline", models: "Carina 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/carina_210.htm" },
  { body: "ATH20", make: "Toyota", engineCode: "2AZ-FXE", liters: 2.4, fuel: "gasoline", hybrid: true, models: "Alphard/Vellfire 2008–2015, e4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_20.htm" },
  { body: "AVU65", make: "Toyota", engineCode: "2AR-FXE", liters: 2.5, fuel: "gasoline", hybrid: true, models: "Harrier 2013–2020, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_60.htm" },
  { body: "AVV50", make: "Toyota", engineCode: "2AR-FXE", liters: 2.5, fuel: "gasoline", hybrid: true, models: "Camry 2011–2017, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_50j.htm" },
  { body: "AZE154", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Blade 2007–2012, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/blade.htm" },
  { body: "AZE156", make: "Toyota", engineCode: "2AZ-FE", liters: 2.4, fuel: "gasoline", models: "Blade 2007–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/blade.htm" },
  { body: "AZR60", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Noah/Voxy 2001–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/noah_60.htm" },
  { body: "AZR65", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Noah/Voxy 2001–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/noah_60.htm" },
  { body: "AZT240", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Allion/Premio 2001–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/premio_240.htm" },
  { body: "AZT241", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Caldina 2002–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_240.htm" },
  { body: "AZT246", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Caldina 2002–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_240.htm" },
  { body: "AZT250", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Avensis 2003–2008, FWD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/avensis_250j.htm" },
  { body: "AZT251", make: "Toyota", engineCode: "2AZ-FSE", liters: 2.4, fuel: "gasoline", models: "Avensis 2003–2008, FWD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/avensis_250j.htm" },
  { body: "AZT255", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Avensis 2003–2008, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/avensis_250j.htm" },
  { body: "AZV50", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Vista 1998–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vista_50.htm" },
  { body: "AZV55", make: "Toyota", engineCode: "1AZ-FSE", liters: 2, fuel: "gasoline", models: "Vista 1998–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vista_50.htm" },
  { body: "CE121", make: "Toyota", engineCode: "3C-E", liters: 2.2, fuel: "diesel", models: "Corolla 2000–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/corolla_120.htm" },
  { body: "CT210", make: "Toyota", engineCode: "2C-T", liters: 2, fuel: "diesel", models: "Carina 1996–2001; Corona 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/carina_210.htm https://toyota-club.net/files/techdata/ttx/corona_210.htm" },
  { body: "CT211", make: "Toyota", engineCode: "3C-TE", liters: 2.2, fuel: "diesel", models: "Carina 1996–2001; Corona 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/carina_210.htm https://toyota-club.net/files/techdata/ttx/corona_210.htm" },
  { body: "CT215", make: "Toyota", engineCode: "2C-T", liters: 2, fuel: "diesel", models: "Carina 1996–2001; Corona 1996–2001, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/carina_210.htm https://toyota-club.net/files/techdata/ttx/corona_210.htm" },
  { body: "CT216", make: "Toyota", engineCode: "3C-TE", liters: 2.2, fuel: "diesel", models: "Caldina 1997–2002; Carina 1996–2001; Corona 1996–2001, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_210.htm https://toyota-club.net/files/techdata/ttx/carina_210.htm https://toyota-club.net/files/techdata/ttx/corona_210.htm" },
  { body: "CXM10", make: "Toyota", engineCode: "3C-TE", liters: 2.2, fuel: "diesel", models: "Gaia 1998–2004; Ipsum 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/gaia.htm https://toyota-club.net/files/techdata/ttx/ipsum_10.htm" },
  { body: "EXZ10", make: "Toyota", engineCode: "5E-FE", liters: 1.5, fuel: "gasoline", models: "Raum 1997–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/raum_10.htm" },
  { body: "EXZ15", make: "Toyota", engineCode: "5E-FE", liters: 1.5, fuel: "gasoline", models: "Raum 1997–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/raum_10.htm" },
  { body: "GDJ150", make: "Toyota", engineCode: "1GD-FTV", liters: 2.8, fuel: "diesel", models: "Land Cruiser Prado 2009–2024, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_150j.htm" },
  { body: "GDJ151", make: "Toyota", engineCode: "1GD-FTV", liters: 2.8, fuel: "diesel", models: "Land Cruiser Prado 2009–2024, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_150j.htm" },
  { body: "GGH20", make: "Toyota", engineCode: "2GR-FE", liters: 3.5, fuel: "gasoline", models: "Alphard/Vellfire 2008–2015, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_20.htm" },
  { body: "GGH25", make: "Toyota", engineCode: "2GR-FE", liters: 3.5, fuel: "gasoline", models: "Alphard/Vellfire 2008–2015, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_20.htm" },
  { body: "GRE156", make: "Toyota", engineCode: "2GR-FE", liters: 3.5, fuel: "gasoline", models: "Blade 2007–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/blade.htm" },
  { body: "GRJ120", make: "Toyota", engineCode: "1GR-FE", liters: 4, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "GRJ121", make: "Toyota", engineCode: "1GR-FE", liters: 4, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "GRJ150", make: "Toyota", engineCode: "1GR-FE", liters: 4, fuel: "gasoline", models: "Land Cruiser Prado 2009–2024, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_150j.htm" },
  { body: "GRJ151", make: "Toyota", engineCode: "1GR-FE", liters: 4, fuel: "gasoline", models: "Land Cruiser Prado 2009–2024, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_150j.htm" },
  { body: "GRN215", make: "Toyota", engineCode: "1GR-FE", liters: 4, fuel: "gasoline", models: "Hilux Surf 2002–2009", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N210系 — 5VZ-FE, 3RZ-FE, 2TR-FE, 1GR-FE, 1KD-FTV (2UZ-FE только Северная Америка, там VIN); буквы перед номером — семейство мотора (TR, GR, VZ, KD)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "GRS180", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Crown 2003–2008, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_180.htm" },
  { body: "GRS181", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Crown 2003–2008, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_180.htm" },
  { body: "GRS182", make: "Toyota", engineCode: "3GR-FSE", liters: 3, fuel: "gasoline", models: "Crown 2003–2008, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_180.htm" },
  { body: "GRS183", make: "Toyota", engineCode: "3GR-FSE", liters: 3, fuel: "gasoline", models: "Crown 2003–2008, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_180.htm" },
  { body: "GRS184", make: "Toyota", engineCode: "2GR-FSE", liters: 3.5, fuel: "gasoline", models: "Crown 2003–2008, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_180.htm" },
  { body: "GRS200", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Crown 2008–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_200.htm" },
  { body: "GRS201", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Crown 2008–2012, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_200.htm" },
  { body: "GRS202", make: "Toyota", engineCode: "3GR-FSE", liters: 3, fuel: "gasoline", models: "Crown 2008–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_200.htm" },
  { body: "GRS203", make: "Toyota", engineCode: "3GR-FSE", liters: 3, fuel: "gasoline", models: "Crown 2008–2012, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_200.htm" },
  { body: "GRS204", make: "Toyota", engineCode: "2GR-FSE", liters: 3.5, fuel: "gasoline", models: "Crown 2008–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_200.htm" },
  { body: "GRX120", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Mark X 2004–2009, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_120.htm" },
  { body: "GRX121", make: "Toyota", engineCode: "3GR-FSE", liters: 3, fuel: "gasoline", models: "Mark X 2004–2009, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_120.htm" },
  { body: "GRX125", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Mark X 2004–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_120.htm" },
  { body: "GRX130", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Mark X 2009–2019, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_130.htm" },
  { body: "GRX133", make: "Toyota", engineCode: "2GR-FSE", liters: 3.5, fuel: "gasoline", models: "Mark X 2009–2019, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_130.htm" },
  { body: "GRX135", make: "Toyota", engineCode: "4GR-FSE", liters: 2.5, fuel: "gasoline", models: "Mark X 2009–2019, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_130.htm" },
  { body: "GS171", make: "Toyota", engineCode: "1G-FE", liters: 2, fuel: "gasoline", models: "Crown 1999–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "GSR50", make: "Toyota", engineCode: "2GR-FE", liters: 3.5, fuel: "gasoline", models: "Estima 2006–2019, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_50.htm" },
  { body: "GSR55", make: "Toyota", engineCode: "2GR-FE", liters: 3.5, fuel: "gasoline", models: "Estima 2006–2019, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_50.htm" },
  { body: "GWS204", make: "Toyota", engineCode: "2GR-FSE", liters: 3.5, fuel: "gasoline", hybrid: true, models: "Crown 2008–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_200.htm" },
  { body: "GX100", make: "Toyota", engineCode: "1G-FE", liters: 2, fuel: "gasoline", models: "Mark II / Chaser / Cresta 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark2_100.htm" },
  { body: "GX105", make: "Toyota", engineCode: "1G-FE", liters: 2, fuel: "gasoline", models: "Mark II / Chaser / Cresta 1996–2001, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark2_100.htm" },
  { body: "GX110", make: "Toyota", engineCode: "1G-FE", liters: 2, fuel: "gasoline", models: "Mark II 2000–2004; Verossa 2001–2004, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_110.htm https://toyota-club.net/files/techdata/ttx/verossa.htm" },
  { body: "GX115", make: "Toyota", engineCode: "1G-FE", liters: 2, fuel: "gasoline", models: "Mark II 2000–2004; Verossa 2001–2004, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_110.htm https://toyota-club.net/files/techdata/ttx/verossa.htm" },
  { body: "GXE10", make: "Toyota", engineCode: "1G-FE", liters: 2, fuel: "gasoline", models: "Altezza 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/altezza.htm" },
  // Японский Land Cruiser 100 с дизелем — «KG-HDJ101K», «KR-HDJ101K»; в
  // номере кузова буквы K нет: «HDJ101-0012345». HDJ100 — не японский код.
  { body: "HDJ101", make: "Toyota", engineCode: "1HD-FTE", liters: 4.2, fuel: "diesel", models: "Land Cruiser 100 1998–2007, 4WD", source: `${TC}; код кузова — каталог goo-net «KG-HDJ101K», «KR-HDJ101K» (HDJ100 в Японии не было)`, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_100j.htm https://www.goo-net.com/catalog/TOYOTA/LAND_CRUISER_100/" },
  { body: "JCG10", make: "Toyota", engineCode: "1JZ-FSE", liters: 2.5, fuel: "gasoline", models: "Brevis 2001–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/brevis.htm" },
  { body: "JCG11", make: "Toyota", engineCode: "2JZ-FSE", liters: 3, fuel: "gasoline", models: "Brevis 2001–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/brevis.htm" },
  { body: "JCG15", make: "Toyota", engineCode: "1JZ-FSE", liters: 2.5, fuel: "gasoline", models: "Brevis 2001–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/brevis.htm" },
  { body: "JKS175", make: "Toyota", engineCode: "2JZ-FSE", liters: 3, fuel: "gasoline", hybrid: true, models: "Crown 1999–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "JZS160", make: "Toyota", engineCode: "2JZ-GE", liters: 3, fuel: "gasoline", models: "Aristo 1997–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/aristo_160.htm" },
  { body: "JZS161", make: "Toyota", engineCode: "2JZ-GTE", liters: 3, fuel: "gasoline", models: "Aristo 1997–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/aristo_160.htm" },
  { body: "JZS173", make: "Toyota", engineCode: "1JZ-GE", liters: 2.5, fuel: "gasoline", models: "Crown 1999–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "JZS175", make: "Toyota", engineCode: "2JZ-FSE", liters: 3, fuel: "gasoline", models: "Crown 1999–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "JZS177", make: "Toyota", engineCode: "2JZ-FSE", liters: 3, fuel: "gasoline", models: "Crown 1999–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "JZS179", make: "Toyota", engineCode: "2JZ-GE", liters: 3, fuel: "gasoline", models: "Crown 1999–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "JZX101", make: "Toyota", engineCode: "2JZ-GE", liters: 3, fuel: "gasoline", models: "Mark II / Chaser / Cresta 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark2_100.htm" },
  { body: "JZX105", make: "Toyota", engineCode: "1JZ-GE", liters: 2.5, fuel: "gasoline", models: "Mark II / Chaser / Cresta 1996–2001, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark2_100.htm" },
  { body: "JZX115", make: "Toyota", engineCode: "1JZ-GE", liters: 2.5, fuel: "gasoline", models: "Mark II 2000–2004, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark_110.htm" },
  { body: "KDJ120", make: "Toyota", engineCode: "1KD-FTV", liters: 3, fuel: "diesel", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "KDJ121", make: "Toyota", engineCode: "1KD-FTV", liters: 3, fuel: "diesel", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "KDJ125", make: "Toyota", engineCode: "1KD-FTV", liters: 3, fuel: "diesel", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "KDJ95", make: "Toyota", engineCode: "1KD-FTV", liters: 3, fuel: "diesel", models: "Land Cruiser Prado 1996–2002, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_090j.htm" },
  { body: "KDN185", make: "Toyota", engineCode: "1KD-FTV", liters: 3, fuel: "diesel", models: "Hilux Surf 2000–2002", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N180系 — 5VZ-FE, 3RZ-FE, 1KZ-TE, 1KD-FTV; буквы перед номером у Toyota — семейство мотора (VZ, RZ, KZ, KD), в поколении у каждого семейства один мотор", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "KDN215", make: "Toyota", engineCode: "1KD-FTV", liters: 3, fuel: "diesel", models: "Hilux Surf 2002–2009", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N210系 — 5VZ-FE, 3RZ-FE, 2TR-FE, 1GR-FE, 1KD-FTV (2UZ-FE только Северная Америка, там VIN); буквы перед номером — семейство мотора (TR, GR, VZ, KD)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "KGC10", make: "Toyota", engineCode: "1KR-FE", liters: 1, fuel: "gasoline", models: "Passo 2004–2010, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/passo_10.htm" },
  { body: "KGC15", make: "Toyota", engineCode: "1KR-FE", liters: 1, fuel: "gasoline", models: "Passo 2004–2010, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/passo_10.htm" },
  { body: "KGC30", make: "Toyota", engineCode: "1KR-FE", liters: 1, fuel: "gasoline", models: "Passo 2010–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/passo_30.htm" },
  { body: "KGC35", make: "Toyota", engineCode: "1KR-FE", liters: 1, fuel: "gasoline", models: "Passo 2010–2016, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/passo_30.htm" },
  { body: "KSP130", make: "Toyota", engineCode: "1KR-FE", liters: 1, fuel: "gasoline", models: "Vitz 2010–2020, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_130.htm" },
  { body: "KSP90", make: "Toyota", engineCode: "1KR-FE", liters: 1, fuel: "gasoline", models: "Vitz 2005–2010, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_90.htm" },
  { body: "KSP92", make: "Toyota", engineCode: "1KR-FE", liters: 1, fuel: "gasoline", models: "Belta 2005–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/belta.htm" },
  { body: "KZH100", make: "Toyota", engineCode: "1KZ-TE", liters: 3, fuel: "diesel", models: "HiAce/RegiusAce 1989–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/hiace_100j.htm" },
  { body: "KZH106", make: "Toyota", engineCode: "1KZ-TE", liters: 3, fuel: "diesel", models: "HiAce/RegiusAce 1989–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/hiace_100j.htm" },
  { body: "KZH110", make: "Toyota", engineCode: "1KZ-TE", liters: 3, fuel: "diesel", models: "HiAce/RegiusAce 1989–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/hiace_100j.htm" },
  { body: "KZH116", make: "Toyota", engineCode: "1KZ-TE", liters: 3, fuel: "diesel", models: "HiAce/RegiusAce 1989–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/hiace_100j.htm" },
  { body: "KZH120", make: "Toyota", engineCode: "1KZ-TE", liters: 3, fuel: "diesel", models: "HiAce/RegiusAce 1989–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/hiace_100j.htm" },
  { body: "KZJ95", make: "Toyota", engineCode: "1KZ-TE", liters: 3, fuel: "diesel", models: "Land Cruiser Prado 1996–2002, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_090j.htm" },
  { body: "KZN185", make: "Toyota", engineCode: "1KZ-TE", liters: 3, fuel: "diesel", models: "Hilux Surf 1995–2002", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N180系 — 5VZ-FE, 3RZ-FE, 1KZ-TE, 1KD-FTV; буквы перед номером у Toyota — семейство мотора (VZ, RZ, KZ, KD), в поколении у каждого семейства один мотор", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "LX100", make: "Toyota", engineCode: "2L-TE", liters: 2.4, fuel: "diesel", models: "Mark II / Chaser / Cresta 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark2_100.htm" },
  { body: "MCR30", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Estima 1999–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_30.htm" },
  { body: "MCR40", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Estima 1999–2006, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/estima_30.htm" },
  { body: "MCU10", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Harrier 1997–2003, 2WD", source: "Википедия (ja) «トヨタ・ハリアー»: 初代 «SXU1#W/ACU1#W/MCU1#W型», моторы 5S-FE 2.2 → 2AZ-FE 2.4 и 1MZ-FE 3.0; буквы перед номером у Toyota — семейство мотора (SX — S, AC — AZ, MC — MZ), объёмы разные и сверяются с техпаспортом", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%83%AA%E3%82%A2%E3%83%BC" },
  { body: "MCU15", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Harrier 1997–2003, 4WD", source: "Википедия (ja) «トヨタ・ハリアー»: 初代 «SXU1#W/ACU1#W/MCU1#W型», моторы 5S-FE 2.2 → 2AZ-FE 2.4 и 1MZ-FE 3.0; буквы перед номером у Toyota — семейство мотора (SX — S, AC — AZ, MC — MZ), объёмы разные и сверяются с техпаспортом", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%83%AA%E3%82%A2%E3%83%BC" },
  { body: "MCU20", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Kluger 2000–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/kluger.htm" },
  { body: "MCU25", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Kluger 2000–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/kluger.htm" },
  { body: "MCU30", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Harrier 2003–2013, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_30.htm" },
  { body: "MCU31", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Harrier 2003–2013, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_30.htm" },
  { body: "MCU35", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Harrier 2003–2013, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_30.htm" },
  { body: "MCU36", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Harrier 2003–2013, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_30.htm" },
  { body: "MCV21", make: "Toyota", engineCode: "2MZ-FE", liters: 2.5, fuel: "gasoline", models: "Camry 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_20j.htm" },
  { body: "MCV30", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Windom 2001–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/windom_30.htm" },
  { body: "MHU28", make: "Toyota", engineCode: "3MZ-FE", liters: 3.3, fuel: "gasoline", models: "Kluger 2000–2007, e4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/kluger.htm" },
  { body: "MHU38", make: "Toyota", engineCode: "3MZ-FE", liters: 3.3, fuel: "gasoline", hybrid: true, models: "Harrier 2003–2013, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_30.htm" },
  { body: "MNH10", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Alphard 2002–2008, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_10.htm" },
  { body: "MNH15", make: "Toyota", engineCode: "1MZ-FE", liters: 3, fuel: "gasoline", models: "Alphard 2002–2008, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/alphard_10.htm" },
  { body: "NCP10", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Vitz 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_10.htm" },
  { body: "NCP100", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ractis 2005–2010, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ractis_100.htm" },
  { body: "NCP105", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ractis 2005–2010, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ractis_100.htm" },
  { body: "NCP110", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ist 2007–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ist_110.htm" },
  { body: "NCP115", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ist 2007–2016, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ist_110.htm" },
  { body: "NCP12", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Platz 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/platz.htm" },
  { body: "NCP120", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ractis 2010–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ractis_120.htm" },
  { body: "NCP125", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ractis 2010–2016, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ractis_120.htm" },
  { body: "NCP13", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Vitz 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_10.htm" },
  { body: "NCP131", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Vitz 2010–2020, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_130.htm" },
  { body: "NCP15", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Vitz 1999–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_10.htm" },
  { body: "NCP16", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Platz 1999–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/platz.htm" },
  { body: "NCP175", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Sienta 2015–2022, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/sienta_170.htm" },
  { body: "NCP19", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Will Vi 2000–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/will_vi.htm" },
  { body: "NCP20", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Funcargo 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/funcargo.htm" },
  { body: "NCP21", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Funcargo 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/funcargo.htm" },
  { body: "NCP25", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Funcargo 1999–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/funcargo.htm" },
  { body: "NCP30", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Bb 2000–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/bb_30.htm" },
  { body: "NCP31", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Bb 2000–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/bb_30.htm" },
  { body: "NCP35", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Bb 2000–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/bb_30.htm" },
  { body: "NCP50", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Probox/Succeed 2002–2014, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/probox_50.htm" },
  { body: "NCP51", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Probox/Succeed 2002–2014, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/probox_50.htm" },
  { body: "NCP55", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Probox/Succeed 2002–2014, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/probox_50.htm" },
  { body: "NCP58", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Probox/Succeed 2002–2014, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/probox_50.htm" },
  { body: "NCP59", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Probox/Succeed 2002–2014, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/probox_50.htm" },
  { body: "NCP60", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Ist 2002–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ist_60.htm" },
  { body: "NCP61", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ist 2002–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ist_60.htm" },
  { body: "NCP65", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Ist 2002–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ist_60.htm" },
  { body: "NCP70", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Will Cypha 2002–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/will_cypha.htm" },
  { body: "NCP75", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Will Cypha 2002–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/will_cypha.htm" },
  { body: "NCP81", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Sienta 2004–2015, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/sienta_80.htm" },
  { body: "NCP85", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Sienta 2004–2015, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/sienta_80.htm" },
  { body: "NCP91", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Vitz 2005–2010, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_90.htm" },
  { body: "NCP95", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Vitz 2005–2010, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_90.htm" },
  { body: "NCP96", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Belta 2005–2012, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/belta.htm" },
  { body: "NCZ20", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Raum 2003–2011, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/raum_20.htm" },
  { body: "NCZ25", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Raum 2003–2011, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/raum_20.htm" },
  { body: "NGC30", make: "Toyota", engineCode: "1NR-FE", liters: 1.3, fuel: "gasoline", models: "Passo 2010–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/passo_30.htm" },
  { body: "NHP10", make: "Toyota", engineCode: "1NZ-FXE", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Aqua 2011–2021, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/aqua.htm" },
  { body: "NHP130", make: "Toyota", engineCode: "1NZ-FXE", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Vitz 2010–2020, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_130.htm" },
  { body: "NHP170", make: "Toyota", engineCode: "1NZ-FXE", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Sienta 2015–2022, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/sienta_170.htm" },
  { body: "NHW20", make: "Toyota", engineCode: "1NZ-FXE", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Prius 2003–2011, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/prius_20j.htm" },
  { body: "NKE165", make: "Toyota", engineCode: "1NZ-FXE", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Corolla Axio / Fielder Hybrid 2013–", source: "carused.jp (Fielder, Axio): NZE161/NZE164 — 1NZ-FE, NRE160 — 1NR-FE, NRE161 — 2NR-FKE, ZRE162 — 2ZR-FAE, NKE165 — 1NZ-FXE; Википедия (ja) «トヨタ・カローラフィールダー»: 2ZR-FAE с 05.2012", sourceUrl: "https://carused.jp/engine/toyota-corolla-fielder" },
  { body: "NLP50", make: "Toyota", engineCode: "1ND-TV", liters: 1.4, fuel: "diesel", models: "Probox/Succeed 2002–2014, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/probox_50.htm" },
  { body: "NNP10", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Porte 2004–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/porte_10.htm" },
  { body: "NNP11", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Porte 2004–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/porte_10.htm" },
  { body: "NRE160", make: "Toyota", engineCode: "1NR-FE", liters: 1.3, fuel: "gasoline", models: "Corolla Axio 2012–, 2WD", source: "carused.jp (Fielder, Axio): NZE161/NZE164 — 1NZ-FE, NRE160 — 1NR-FE, NRE161 — 2NR-FKE, ZRE162 — 2ZR-FAE, NKE165 — 1NZ-FXE; Википедия (ja) «トヨタ・カローラフィールダー»: 2ZR-FAE с 05.2012", sourceUrl: "https://carused.jp/engine/toyota-corolla-fielder" },
  { body: "NRE161", make: "Toyota", engineCode: "2NR-FKE", liters: 1.5, fuel: "gasoline", models: "Corolla Axio / Fielder 2015–, 2WD", source: "carused.jp (Fielder, Axio): NZE161/NZE164 — 1NZ-FE, NRE160 — 1NR-FE, NRE161 — 2NR-FKE, ZRE162 — 2ZR-FAE, NKE165 — 1NZ-FXE; Википедия (ja) «トヨタ・カローラフィールダー»: 2ZR-FAE с 05.2012", sourceUrl: "https://carused.jp/engine/toyota-corolla-fielder" },
  { body: "NRE185", make: "Toyota", engineCode: "8NR-FTS", liters: 1.2, fuel: "gasoline", models: "Auris 2012–2018, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/auris_180.htm" },
  { body: "NSP122", make: "Toyota", engineCode: "1NR-FKE", liters: 1.3, fuel: "gasoline", models: "Ractis 2010–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ractis_120.htm" },
  { body: "NSP135", make: "Toyota", engineCode: "1NR-FE", liters: 1.3, fuel: "gasoline", models: "Vitz 2010–2020, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_130.htm" },
  { body: "NSP170", make: "Toyota", engineCode: "2NR-FKE", liters: 1.5, fuel: "gasoline", models: "Sienta 2015–2022, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/sienta_170.htm" },
  { body: "NSP172", make: "Toyota", engineCode: "2NR-FKE", liters: 1.5, fuel: "gasoline", models: "Sienta 2015–2022, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/sienta_170.htm" },
  { body: "NZE120", make: "Toyota", engineCode: "2NZ-FE", liters: 1.3, fuel: "gasoline", models: "Corolla 2000–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/corolla_120.htm" },
  { body: "NZE121", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Corolla Runx / Allex 2001–2006; Corolla 2000–2006; Corolla Fielder 2000–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/allex.htm https://toyota-club.net/files/techdata/ttx/corolla_120.htm" },
  { body: "NZE124", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Corolla Runx / Allex 2001–2006; Corolla 2000–2006; Corolla Fielder 2000–2006, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/allex.htm https://toyota-club.net/files/techdata/ttx/corolla_120.htm" },
  { body: "NZE127", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Will VS 2001–2004, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/willvs.htm" },
  { body: "NZE141", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Corolla Axio / Fielder 2006–2012, 2WD", source: "Википедия (ja) «トヨタ・カローラアクシオ» / «トヨタ・カローラフィールダー» (E140: NZE141/144 — 1NZ-FE; ZRE142/144 — 2ZR-FE до 10.2009, затем 2ZR-FAE — поэтому ZRE142/144 в таблицу не взяты); carused.jp (Fielder, Axio): NZE141/NZE144 — 1NZ-FE", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%82%AB%E3%83%AD%E3%83%BC%E3%83%A9%E3%82%A2%E3%82%AF%E3%82%B7%E3%82%AA" },
  { body: "NZE144", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Corolla Axio / Fielder 2006–2012, 4WD", source: "Википедия (ja) «トヨタ・カローラアクシオ» / «トヨタ・カローラフィールダー» (E140: NZE141/144 — 1NZ-FE; ZRE142/144 — 2ZR-FE до 10.2009, затем 2ZR-FAE — поэтому ZRE142/144 в таблицу не взяты); carused.jp (Fielder, Axio): NZE141/NZE144 — 1NZ-FE", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%82%AB%E3%83%AD%E3%83%BC%E3%83%A9%E3%82%A2%E3%82%AF%E3%82%B7%E3%82%AA" },
  { body: "NZE151", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Auris 2006–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/auris_150.htm" },
  { body: "NZE154", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Auris 2006–2012, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/auris_150.htm" },
  { body: "NZE161", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Corolla Axio / Fielder 2012–2015, 2WD", source: "carused.jp (Fielder, Axio): NZE161/NZE164 — 1NZ-FE, NRE160 — 1NR-FE, NRE161 — 2NR-FKE, ZRE162 — 2ZR-FAE, NKE165 — 1NZ-FXE; Википедия (ja) «トヨタ・カローラフィールダー»: 2ZR-FAE с 05.2012", sourceUrl: "https://carused.jp/engine/toyota-corolla-fielder" },
  { body: "NZE164", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Corolla Axio / Fielder 2012–, 4WD", source: "carused.jp (Fielder, Axio): NZE161/NZE164 — 1NZ-FE, NRE160 — 1NR-FE, NRE161 — 2NR-FKE, ZRE162 — 2ZR-FAE, NKE165 — 1NZ-FXE; Википедия (ja) «トヨタ・カローラフィールダー»: 2ZR-FAE с 05.2012", sourceUrl: "https://carused.jp/engine/toyota-corolla-fielder" },
  { body: "NZE181", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Auris 2012–2018, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/auris_180.htm" },
  { body: "NZE184", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Auris 2012–2018, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/auris_180.htm" },
  { body: "NZT240", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Allion/Premio 2001–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/premio_240.htm" },
  { body: "NZT260", make: "Toyota", engineCode: "1NZ-FE", liters: 1.5, fuel: "gasoline", models: "Allion/Premio 2007–2021, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/allion_260.htm" },
  { body: "QNC10", make: "Toyota", engineCode: "K3-VE", liters: 1.3, fuel: "gasoline", models: "Passo 2004–2010, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/passo_10.htm" },
  { body: "QNC20", make: "Toyota", engineCode: "K3-VE", liters: 1.3, fuel: "gasoline", models: "Bb 2006–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/bb_20.htm" },
  { body: "QNC21", make: "Toyota", engineCode: "3SZ-VE", liters: 1.5, fuel: "gasoline", models: "Bb 2006–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/bb_20.htm" },
  { body: "QNC25", make: "Toyota", engineCode: "K3-VE", liters: 1.3, fuel: "gasoline", models: "Bb 2006–2016, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/bb_20.htm" },
  { body: "RZJ120", make: "Toyota", engineCode: "3RZ-FE", liters: 2.7, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "RZJ125", make: "Toyota", engineCode: "3RZ-FE", liters: 2.7, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "RZJ95", make: "Toyota", engineCode: "3RZ-FE", liters: 2.7, fuel: "gasoline", models: "Land Cruiser Prado 1996–2002, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_090j.htm" },
  { body: "RZN185", make: "Toyota", engineCode: "3RZ-FE", liters: 2.7, fuel: "gasoline", models: "Hilux Surf 1995–2002", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N180系 — 5VZ-FE, 3RZ-FE, 1KZ-TE, 1KD-FTV; буквы перед номером у Toyota — семейство мотора (VZ, RZ, KZ, KD), в поколении у каждого семейства один мотор", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "SCP100", make: "Toyota", engineCode: "2SZ-FE", liters: 1.3, fuel: "gasoline", models: "Ractis 2005–2010, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ractis_100.htm" },
  { body: "SCP11", make: "Toyota", engineCode: "1SZ-FE", liters: 1, fuel: "gasoline", models: "Platz 1999–2005; Vitz 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/platz.htm https://toyota-club.net/files/techdata/ttx/vitz_10.htm" },
  { body: "SCP13", make: "Toyota", engineCode: "2SZ-FE", liters: 1.3, fuel: "gasoline", models: "Vitz 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_10.htm" },
  { body: "SCP90", make: "Toyota", engineCode: "2SZ-FE", liters: 1.3, fuel: "gasoline", models: "Vitz 2005–2010, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vitz_90.htm" },
  { body: "SCP92", make: "Toyota", engineCode: "2SZ-FE", liters: 1.3, fuel: "gasoline", models: "Belta 2005–2012, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/belta.htm" },
  { body: "ST190", make: "Toyota", engineCode: "4S-FE", liters: 1.8, fuel: "gasoline", models: "Caldina Wagon 1992–1997, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_190.htm" },
  { body: "ST191", make: "Toyota", engineCode: "3S-FE", liters: 2, fuel: "gasoline", models: "Caldina Wagon 1992–1997, 2WD/4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_190.htm" },
  { body: "ST246", make: "Toyota", engineCode: "3S-GTE", liters: 2, fuel: "gasoline", models: "Caldina 2002–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_240.htm" },
  { body: "SV50", make: "Toyota", engineCode: "3S-FSE", liters: 2, fuel: "gasoline", models: "Vista 1998–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vista_50.htm" },
  { body: "SV55", make: "Toyota", engineCode: "3S-FE", liters: 2, fuel: "gasoline", models: "Vista 1998–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vista_50.htm" },
  { body: "SX100", make: "Toyota", engineCode: "4S-FE", liters: 1.8, fuel: "gasoline", models: "Mark II / Chaser / Cresta 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/mark2_100.htm" },
  { body: "SXE10", make: "Toyota", engineCode: "3S-GE", liters: 2, fuel: "gasoline", models: "Altezza 1999–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/altezza.htm" },
  { body: "SXM10", make: "Toyota", engineCode: "3S-FE", liters: 2, fuel: "gasoline", models: "Gaia 1998–2004; Ipsum 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/gaia.htm https://toyota-club.net/files/techdata/ttx/ipsum_10.htm" },
  { body: "SXM15", make: "Toyota", engineCode: "3S-FE", liters: 2, fuel: "gasoline", models: "Gaia 1998–2004; Ipsum 1996–2001, 2WD/4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/gaia.htm https://toyota-club.net/files/techdata/ttx/ipsum_10.htm" },
  { body: "SXN15", make: "Toyota", engineCode: "3S-FE", liters: 2, fuel: "gasoline", models: "Nadia 1998–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/nadia.htm" },
  { body: "SXU10", make: "Toyota", engineCode: "5S-FE", liters: 2.2, fuel: "gasoline", models: "Harrier 1997–2003, 2WD", source: "Википедия (ja) «トヨタ・ハリアー»: 初代 «SXU1#W/ACU1#W/MCU1#W型», моторы 5S-FE 2.2 → 2AZ-FE 2.4 и 1MZ-FE 3.0; буквы перед номером у Toyota — семейство мотора (SX — S, AC — AZ, MC — MZ), объёмы разные и сверяются с техпаспортом", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%83%AA%E3%82%A2%E3%83%BC" },
  { body: "SXU15", make: "Toyota", engineCode: "5S-FE", liters: 2.2, fuel: "gasoline", models: "Harrier 1997–2003, 4WD", source: "Википедия (ja) «トヨタ・ハリアー»: 初代 «SXU1#W/ACU1#W/MCU1#W型», моторы 5S-FE 2.2 → 2AZ-FE 2.4 и 1MZ-FE 3.0; буквы перед номером у Toyota — семейство мотора (SX — S, AC — AZ, MC — MZ), объёмы разные и сверяются с техпаспортом", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%83%AA%E3%82%A2%E3%83%BC" },
  { body: "SXV20", make: "Toyota", engineCode: "5S-FE", liters: 2.2, fuel: "gasoline", models: "Camry 1996–2001, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_20j.htm" },
  { body: "SXV25", make: "Toyota", engineCode: "5S-FE", liters: 2.2, fuel: "gasoline", models: "Camry 1996–2001, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/camry_20j.htm" },
  { body: "TRJ120", make: "Toyota", engineCode: "2TR-FE", liters: 2.7, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "TRJ125", make: "Toyota", engineCode: "2TR-FE", liters: 2.7, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "TRJ150", make: "Toyota", engineCode: "2TR-FE", liters: 2.7, fuel: "gasoline", models: "Land Cruiser Prado 2009–2024, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_150j.htm" },
  { body: "TRN215", make: "Toyota", engineCode: "2TR-FE", liters: 2.7, fuel: "gasoline", models: "Hilux Surf 2002–2009", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N210系 — 5VZ-FE, 3RZ-FE, 2TR-FE, 1GR-FE, 1KD-FTV (2UZ-FE только Северная Америка, там VIN); буквы перед номером — семейство мотора (TR, GR, VZ, KD)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "UZJ100", make: "Toyota", engineCode: "2UZ-FE", liters: 4.7, fuel: "gasoline", models: "Land Cruiser 100 1998–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_100j.htm" },
  { body: "UZS171", make: "Toyota", engineCode: "1UZ-FE", liters: 4, fuel: "gasoline", models: "Crown 1999–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "UZS173", make: "Toyota", engineCode: "1UZ-FE", liters: 4, fuel: "gasoline", models: "Crown 1999–2003, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "UZS175", make: "Toyota", engineCode: "1UZ-FE", liters: 4, fuel: "gasoline", models: "Crown 1999–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/crown_170.htm" },
  { body: "VZJ120", make: "Toyota", engineCode: "5VZ-FE", liters: 3.4, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "VZJ121", make: "Toyota", engineCode: "5VZ-FE", liters: 3.4, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "VZJ125", make: "Toyota", engineCode: "5VZ-FE", liters: 3.4, fuel: "gasoline", models: "Land Cruiser Prado 2002–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_120j.htm" },
  { body: "VZJ95", make: "Toyota", engineCode: "5VZ-FE", liters: 3.4, fuel: "gasoline", models: "Land Cruiser Prado 1996–2002, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/lc_090j.htm" },
  { body: "VZN185", make: "Toyota", engineCode: "5VZ-FE", liters: 3.4, fuel: "gasoline", models: "Hilux Surf 1995–2002", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N180系 — 5VZ-FE, 3RZ-FE, 1KZ-TE, 1KD-FTV; буквы перед номером у Toyota — семейство мотора (VZ, RZ, KZ, KD), в поколении у каждого семейства один мотор", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "VZN215", make: "Toyota", engineCode: "5VZ-FE", liters: 3.4, fuel: "gasoline", models: "Hilux Surf 2002–2004", source: "Википедия (ja) «トヨタ・ハイラックスサーフ»: N210系 — 5VZ-FE, 3RZ-FE, 2TR-FE, 1GR-FE, 1KD-FTV (2UZ-FE только Северная Америка, там VIN); буквы перед номером — семейство мотора (TR, GR, VZ, KD)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%88%E3%83%A8%E3%82%BF%E3%83%BB%E3%83%8F%E3%82%A4%E3%83%A9%E3%83%83%E3%82%AF%E3%82%B9%E3%82%B5%E3%83%BC%E3%83%95" },
  { body: "ZCA25", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "RAV4 2000–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/rav4_20j.htm" },
  { body: "ZCA26", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "RAV4 2000–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/rav4_20j.htm" },
  { body: "ZCT10", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Opa 2000–2005, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/opa.htm" },
  { body: "ZCT15", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Opa 2000–2005, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/opa.htm" },
  { body: "ZGM10", make: "Toyota", engineCode: "2ZR-FAE", liters: 1.8, fuel: "gasoline", models: "Isis 2004–2017, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/isis.htm" },
  { body: "ZGM11", make: "Toyota", engineCode: "3ZR-FAE", liters: 2, fuel: "gasoline", models: "Isis 2004–2017, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/isis.htm" },
  { body: "ZGM15", make: "Toyota", engineCode: "2ZR-FAE", liters: 1.8, fuel: "gasoline", models: "Isis 2004–2017, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/isis.htm" },
  { body: "ZNE10", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Wish 2003–2009, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/wish_10.htm" },
  { body: "ZNE14", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Wish 2003–2009, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/wish_10.htm" },
  { body: "ZNM10", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Isis 2004–2017, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/isis.htm" },
  { body: "ZRE162", make: "Toyota", engineCode: "2ZR-FAE", liters: 1.8, fuel: "gasoline", models: "Corolla Fielder 2012–, 2WD", source: "carused.jp (Fielder, Axio): NZE161/NZE164 — 1NZ-FE, NRE160 — 1NR-FE, NRE161 — 2NR-FKE, ZRE162 — 2ZR-FAE, NKE165 — 1NZ-FXE; Википедия (ja) «トヨタ・カローラフィールダー»: 2ZR-FAE с 05.2012", sourceUrl: "https://carused.jp/engine/toyota-corolla-fielder" },
  { body: "ZRE186", make: "Toyota", engineCode: "2ZR-FAE", liters: 1.8, fuel: "gasoline", models: "Auris 2012–2018, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/auris_180.htm" },
  { body: "ZRR80", make: "Toyota", engineCode: "3ZR-FAE", liters: 2, fuel: "gasoline", models: "Noah/Voxy/Esquire 2014–2022, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/noah_80.htm" },
  { body: "ZRR85", make: "Toyota", engineCode: "3ZR-FAE", liters: 2, fuel: "gasoline", models: "Noah/Voxy/Esquire 2014–2022, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/noah_80.htm" },
  { body: "ZRT261", make: "Toyota", engineCode: "3ZR-FAE", liters: 2, fuel: "gasoline", models: "Allion/Premio 2007–2021, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/allion_260.htm" },
  { body: "ZSP110", make: "Toyota", engineCode: "2ZR-FE", liters: 1.8, fuel: "gasoline", models: "Ist 2007–2016, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/ist_110.htm" },
  { body: "ZSU60", make: "Toyota", engineCode: "3ZR-FAE", liters: 2, fuel: "gasoline", models: "Harrier 2013–2020, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_60.htm" },
  { body: "ZSU65", make: "Toyota", engineCode: "3ZR-FAE", liters: 2, fuel: "gasoline", models: "Harrier 2013–2020, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/harrier_60.htm" },
  { body: "ZVW30", make: "Toyota", engineCode: "2ZR-FXE", liters: 1.8, fuel: "gasoline", hybrid: true, models: "Prius 2009–2015, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/prius_30j.htm" },
  { body: "ZWE186", make: "Toyota", engineCode: "2ZR-FXE", liters: 1.8, fuel: "gasoline", hybrid: true, models: "Auris 2012–2018, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/auris_180.htm" },
  { body: "ZWR80", make: "Toyota", engineCode: "2ZR-FXE", liters: 1.8, fuel: "gasoline", hybrid: true, models: "Noah/Voxy/Esquire 2014–2022, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/noah_80.htm" },
  { body: "ZZE122", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Corolla Runx / Allex 2001–2006; Corolla 2000–2006; Corolla Fielder 2000–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/allex.htm https://toyota-club.net/files/techdata/ttx/corolla_120.htm" },
  { body: "ZZE123", make: "Toyota", engineCode: "2ZZ-GE", liters: 1.8, fuel: "gasoline", models: "Corolla Runx / Allex 2001–2006; Corolla Fielder 2000–2006, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/allex.htm" },
  { body: "ZZE124", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Corolla Runx / Allex 2001–2006; Corolla 2000–2006; Corolla Fielder 2000–2006, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/allex.htm https://toyota-club.net/files/techdata/ttx/corolla_120.htm" },
  { body: "ZZE127", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Will VS 2001–2004, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/willvs.htm" },
  { body: "ZZE128", make: "Toyota", engineCode: "2ZZ-GE", liters: 1.8, fuel: "gasoline", models: "Will VS 2001–2004, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/willvs.htm" },
  { body: "ZZE129", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Will VS 2001–2004, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/willvs.htm" },
  { body: "ZZE136", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Voltz 2002–2004, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/voltz.htm" },
  { body: "ZZE137", make: "Toyota", engineCode: "2ZZ-GE", liters: 1.8, fuel: "gasoline", models: "Voltz 2002–2004, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/voltz.htm" },
  { body: "ZZE138", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Voltz 2002–2004, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/voltz.htm" },
  // Celica T230: в таблице toyota-club кузов записан как «ZZE230/ZZE231» —
  // опечатка; японское обозначение ZZT230 (1ZZ-FE) и ZZT231 (2ZZ-GE):
  // goo-net «GH-ZZT230 / TA-ZZT230», «GH-ZZT231 / TA-ZZT231».
  { body: "ZZT230", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Celica 1999–2005, 2WD", source: `${TC}; код кузова — каталог goo-net «GH-ZZT230», «TA-ZZT230» (в таблице toyota-club опечатка «ZZE230»)`, sourceUrl: "https://toyota-club.net/files/techdata/ttx/celica_230j.htm https://www.goo-net.com/catalog/TOYOTA/CELICA/" },
  { body: "ZZT231", make: "Toyota", engineCode: "2ZZ-GE", liters: 1.8, fuel: "gasoline", models: "Celica 1999–2005, 2WD", source: `${TC}; код кузова — каталог goo-net «GH-ZZT231», «TA-ZZT231» (в таблице toyota-club опечатка «ZZE231»)`, sourceUrl: "https://toyota-club.net/files/techdata/ttx/celica_230j.htm https://www.goo-net.com/catalog/TOYOTA/CELICA/" },
  { body: "ZZT240", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Allion/Premio 2001–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/premio_240.htm" },
  { body: "ZZT241", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Caldina 2002–2007, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/caldina_240.htm" },
  { body: "ZZT245", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Allion/Premio 2001–2007, 4WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/premio_240.htm" },
  { body: "ZZV50", make: "Toyota", engineCode: "1ZZ-FE", liters: 1.8, fuel: "gasoline", models: "Vista 1998–2003, 2WD", source: TC, sourceUrl: "https://toyota-club.net/files/techdata/ttx/vista_50.htm" },
  // --- Honda (101) ---
  { body: "ES1", make: "Honda", engineCode: "D15B", liters: 1.5, fuel: "gasoline", models: "Civic Ferio 2000–2005, 2WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "ES2", make: "Honda", engineCode: "D15B", liters: 1.5, fuel: "gasoline", models: "Civic Ferio 2000–2005, 4WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "ES3", make: "Honda", engineCode: "D17A", liters: 1.7, fuel: "gasoline", models: "Civic Ferio 2000–2005, 2WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "ET2", make: "Honda", engineCode: "D17A", liters: 1.7, fuel: "gasoline", models: "Civic Ferio 2000–2005, 4WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "EU1", make: "Honda", engineCode: "D15B", liters: 1.5, fuel: "gasoline", models: "Civic 2000–2005, 2WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "EU2", make: "Honda", engineCode: "D15B", liters: 1.5, fuel: "gasoline", models: "Civic 2000–2005, 4WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "EU3", make: "Honda", engineCode: "D17A", liters: 1.7, fuel: "gasoline", models: "Civic 2000–2005, 2WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "EU4", make: "Honda", engineCode: "D17A", liters: 1.7, fuel: "gasoline", models: "Civic 2000–2005, 4WD", source: "carused.jp (Civic, Civic Ferio): EU1/EU2/ES1/ES2 — D15B 1,493 cc, EU3/EU4/ES3/ET2 — D17A 1,668 cc", sourceUrl: "https://carused.jp/engine/honda-civic-ferio" },
  { body: "GA3", make: "Honda", engineCode: "D13B", liters: 1.3, fuel: "gasoline", models: "Logo 1996–2001, 2WD", source: "Википедия (ja) «ホンダ・ロゴ»: GA3/5型 — D13B 1.3L (SOHC 8V и 16V); carused.jp: GA3/GA5 — D13B", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%AD%E3%82%B4" },
  { body: "GA4", make: "Honda", engineCode: "D15B", liters: 1.5, fuel: "gasoline", models: "Capa 1998–2002, 2WD", source: "Википедия (ja) «ホンダ・キャパ»: GA4/6型 — «D15B型 1.5L» (единственный мотор); carused.jp: GA4/GA6 — D15B", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AD%E3%83%A3%E3%83%91" },
  { body: "GA5", make: "Honda", engineCode: "D13B", liters: 1.3, fuel: "gasoline", models: "Logo 1996–2001, 4WD", source: "Википедия (ja) «ホンダ・ロゴ»: GA3/5型 — D13B 1.3L (SOHC 8V и 16V); carused.jp: GA3/GA5 — D13B", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%AD%E3%82%B4" },
  { body: "GA6", make: "Honda", engineCode: "D15B", liters: 1.5, fuel: "gasoline", models: "Capa 1998–2002, 4WD", source: "Википедия (ja) «ホンダ・キャパ»: GA4/6型 — «D15B型 1.5L» (единственный мотор); carused.jp: GA4/GA6 — D15B", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AD%E3%83%A3%E3%83%91" },
  { body: "GB1", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Mobilio 2001–2008, 2WD", source: "Википедия (ja) «ホンダ・モビリオ»: GB1/2型, мотор только L15A (i-DSI и VTEC); Wikipedia (en) «Honda Mobilio»; carused.jp: GB1/GB2 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%A2%E3%83%93%E3%83%AA%E3%82%AA" },
  { body: "GB2", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Mobilio 2001–2008, 4WD", source: "Википедия (ja) «ホンダ・モビリオ»: GB1/2型, мотор только L15A (i-DSI и VTEC); Wikipedia (en) «Honda Mobilio»; carused.jp: GB1/GB2 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%A2%E3%83%93%E3%83%AA%E3%82%AA" },
  { body: "GB3", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Freed 2008–2016, 2WD", source: "Википедия (ja) «ホンダ・フリード»: GB3/4/GP3型 — L15A (бензин), LEA (гибрид GP3); carused.jp: GB3/GB4 — L15A, GP3 — LEA", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%83%AA%E3%83%BC%E3%83%89" },
  { body: "GB4", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Freed 2008–2016, 4WD", source: "Википедия (ja) «ホンダ・フリード»: GB3/4/GP3型 — L15A (бензин), LEA (гибрид GP3); carused.jp: GB3/GB4 — L15A, GP3 — LEA", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%83%AA%E3%83%BC%E3%83%89" },
  { body: "GB5", make: "Honda", engineCode: "L15B", liters: 1.5, fuel: "gasoline", models: "Freed 2016–2024, 2WD", source: "Википедия (ja) «ホンダ・フリード»: GB5/6/7/8型 — L15B (бензин), LEB (гибрид); carused.jp: GB5/GB6 — L15B, GB7/GB8 — LEB", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%83%AA%E3%83%BC%E3%83%89" },
  { body: "GB6", make: "Honda", engineCode: "L15B", liters: 1.5, fuel: "gasoline", models: "Freed 2016–2024, 4WD", source: "Википедия (ja) «ホンダ・フリード»: GB5/6/7/8型 — L15B (бензин), LEB (гибрид); carused.jp: GB5/GB6 — L15B, GB7/GB8 — LEB", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%83%AA%E3%83%BC%E3%83%89" },
  { body: "GB7", make: "Honda", engineCode: "LEB", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Freed Hybrid 2016–2024, 2WD", source: "Википедия (ja) «ホンダ・フリード»: GB5/6/7/8型 — L15B (бензин), LEB (гибрид); carused.jp: GB5/GB6 — L15B, GB7/GB8 — LEB", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%83%AA%E3%83%BC%E3%83%89" },
  { body: "GB8", make: "Honda", engineCode: "LEB", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Freed Hybrid 2016–2024, 4WD", source: "Википедия (ja) «ホンダ・フリード»: GB5/6/7/8型 — L15B (бензин), LEB (гибрид); carused.jp: GB5/GB6 — L15B, GB7/GB8 — LEB", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%83%AA%E3%83%BC%E3%83%89" },
  { body: "GD1", make: "Honda", engineCode: "L13A", liters: 1.3, fuel: "gasoline", models: "Fit 2001–2007, 2WD", source: "Wikipedia (en) «Honda Fit (first generation)»: «GD1: 1.3 L L13A i-DSI 2WD; GD2: 1.3 L L13A 4WD; GD3: 1.5 L L15A VTEC 2WD»; Википедия (ja) «ホンダ・フィット» (GD1/2/3/4, L13A/L15A; L12A — только Европа, у неё VIN); carused.jp: GD1–GD4", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Fit_(first_generation)" },
  { body: "GD2", make: "Honda", engineCode: "L13A", liters: 1.3, fuel: "gasoline", models: "Fit 2001–2007, 4WD", source: "Wikipedia (en) «Honda Fit (first generation)»: «GD1: 1.3 L L13A i-DSI 2WD; GD2: 1.3 L L13A 4WD; GD3: 1.5 L L15A VTEC 2WD»; Википедия (ja) «ホンダ・フィット» (GD1/2/3/4, L13A/L15A; L12A — только Европа, у неё VIN); carused.jp: GD1–GD4", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Fit_(first_generation)" },
  { body: "GD3", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Fit 2002–2007, 2WD", source: "Wikipedia (en) «Honda Fit (first generation)»: «GD1: 1.3 L L13A i-DSI 2WD; GD2: 1.3 L L13A 4WD; GD3: 1.5 L L15A VTEC 2WD»; Википедия (ja) «ホンダ・フィット» (GD1/2/3/4, L13A/L15A; L12A — только Европа, у неё VIN); carused.jp: GD1–GD4", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Fit_(first_generation)" },
  { body: "GD4", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Fit 2002–2007, 4WD", source: "Wikipedia (en) «Honda Fit (first generation)»: «GD1: 1.3 L L13A i-DSI 2WD; GD2: 1.3 L L13A 4WD; GD3: 1.5 L L15A VTEC 2WD»; Википедия (ja) «ホンダ・フィット» (GD1/2/3/4, L13A/L15A; L12A — только Европа, у неё VIN); carused.jp: GD1–GD4", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Fit_(first_generation)" },
  { body: "GD6", make: "Honda", engineCode: "L13A", liters: 1.3, fuel: "gasoline", models: "Fit Aria 2002–2005, 2WD", source: "Википедия (ja) «ホンダ・フィットアリア»: GD6/7/8/9, моторы L13A и L15A; carused.jp (Fit Aria): GD6/GD7 — L13A 1,339 cc, GD8/GD9 — L15A 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88%E3%82%A2%E3%83%AA%E3%82%A2" },
  { body: "GD7", make: "Honda", engineCode: "L13A", liters: 1.3, fuel: "gasoline", models: "Fit Aria 2002–2005, 4WD", source: "Википедия (ja) «ホンダ・フィットアリア»: GD6/7/8/9, моторы L13A и L15A; carused.jp (Fit Aria): GD6/GD7 — L13A 1,339 cc, GD8/GD9 — L15A 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88%E3%82%A2%E3%83%AA%E3%82%A2" },
  { body: "GD8", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Fit Aria 2002–2009, 2WD", source: "Википедия (ja) «ホンダ・フィットアリア»: GD6/7/8/9, моторы L13A и L15A; carused.jp (Fit Aria): GD6/GD7 — L13A 1,339 cc, GD8/GD9 — L15A 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88%E3%82%A2%E3%83%AA%E3%82%A2" },
  { body: "GD9", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Fit Aria 2002–2009, 4WD", source: "Википедия (ja) «ホンダ・フィットアリア»: GD6/7/8/9, моторы L13A и L15A; carused.jp (Fit Aria): GD6/GD7 — L13A 1,339 cc, GD8/GD9 — L15A 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88%E3%82%A2%E3%83%AA%E3%82%A2" },
  { body: "GE6", make: "Honda", engineCode: "L13A", liters: 1.3, fuel: "gasoline", models: "Fit 2007–2013, 2WD", source: "Википедия (ja) «ホンダ・フィット»: 2代目 GE6/7/8/9 — L13A и L15A (L12B не для Японии); carused.jp: GE6/GE7 — L13A, GE8/GE9 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GE7", make: "Honda", engineCode: "L13A", liters: 1.3, fuel: "gasoline", models: "Fit 2007–2013, 4WD", source: "Википедия (ja) «ホンダ・フィット»: 2代目 GE6/7/8/9 — L13A и L15A (L12B не для Японии); carused.jp: GE6/GE7 — L13A, GE8/GE9 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GE8", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Fit 2007–2013, 2WD", source: "Википедия (ja) «ホンダ・フィット»: 2代目 GE6/7/8/9 — L13A и L15A (L12B не для Японии); carused.jp: GE6/GE7 — L13A, GE8/GE9 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GE9", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Fit 2007–2013, 4WD", source: "Википедия (ja) «ホンダ・フィット»: 2代目 GE6/7/8/9 — L13A и L15A (L12B не для Японии); carused.jp: GE6/GE7 — L13A, GE8/GE9 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GH1", make: "Honda", engineCode: "D16A", liters: 1.6, fuel: "gasoline", models: "HR-V 1998–2006 (3 двери), 2WD", source: "Википедия (ja) «ホンダ・HR-V»: GH1/2/3/4型 — D16A 1.6L (SOHC и VTEC), единственный мотор; carused.jp: GH1–GH4 — D16A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBHR-V" },
  { body: "GH2", make: "Honda", engineCode: "D16A", liters: 1.6, fuel: "gasoline", models: "HR-V 1998–2006 (3 двери), 4WD", source: "Википедия (ja) «ホンダ・HR-V»: GH1/2/3/4型 — D16A 1.6L (SOHC и VTEC), единственный мотор; carused.jp: GH1–GH4 — D16A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBHR-V" },
  { body: "GH3", make: "Honda", engineCode: "D16A", liters: 1.6, fuel: "gasoline", models: "HR-V 1999–2006 (5 дверей), 2WD", source: "Википедия (ja) «ホンダ・HR-V»: GH1/2/3/4型 — D16A 1.6L (SOHC и VTEC), единственный мотор; carused.jp: GH1–GH4 — D16A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBHR-V" },
  { body: "GH4", make: "Honda", engineCode: "D16A", liters: 1.6, fuel: "gasoline", models: "HR-V 1999–2006 (5 дверей), 4WD", source: "Википедия (ja) «ホンダ・HR-V»: GH1/2/3/4型 — D16A 1.6L (SOHC и VTEC), единственный мотор; carused.jp: GH1–GH4 — D16A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBHR-V" },
  { body: "GJ1", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Airwave 2005–2010, 2WD", source: "Википедия (ja) «ホンダ・エアウェイブ»: GJ1/2型, «L15A型 1.5L» — единственный мотор; carused.jp: GJ1/GJ2 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%A8%E3%82%A2%E3%82%A6%E3%82%A7%E3%82%A4%E3%83%96" },
  { body: "GJ2", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Airwave 2005–2010, 4WD", source: "Википедия (ja) «ホンダ・エアウェイブ»: GJ1/2型, «L15A型 1.5L» — единственный мотор; carused.jp: GJ1/GJ2 — L15A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%A8%E3%82%A2%E3%82%A6%E3%82%A7%E3%82%A4%E3%83%96" },
  { body: "GK1", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Mobilio Spike 2002–2008, 2WD", source: "carused.jp (Mobilio Spike): GK1/GK2 — L15A 1,496 cc", sourceUrl: "https://carused.jp/engine/honda-mobilio-spike" },
  { body: "GK2", make: "Honda", engineCode: "L15A", liters: 1.5, fuel: "gasoline", models: "Mobilio Spike 2002–2008, 4WD", source: "carused.jp (Mobilio Spike): GK1/GK2 — L15A 1,496 cc", sourceUrl: "https://carused.jp/engine/honda-mobilio-spike" },
  { body: "GK3", make: "Honda", engineCode: "L13B", liters: 1.3, fuel: "gasoline", models: "Fit 2013–2020, 2WD", source: "Википедия (ja) «ホンダ・フィット»: 3代目 GK3/4/5/6 — L13B и L15B; carused.jp: GK3/GK4 — L13B 1,317 cc, GK5/GK6 — L15B 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GK4", make: "Honda", engineCode: "L13B", liters: 1.3, fuel: "gasoline", models: "Fit 2013–2020, 4WD", source: "Википедия (ja) «ホンダ・フィット»: 3代目 GK3/4/5/6 — L13B и L15B; carused.jp: GK3/GK4 — L13B 1,317 cc, GK5/GK6 — L15B 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GK5", make: "Honda", engineCode: "L15B", liters: 1.5, fuel: "gasoline", models: "Fit 2013–2020, 2WD", source: "Википедия (ja) «ホンダ・フィット»: 3代目 GK3/4/5/6 — L13B и L15B; carused.jp: GK3/GK4 — L13B 1,317 cc, GK5/GK6 — L15B 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GK6", make: "Honda", engineCode: "L15B", liters: 1.5, fuel: "gasoline", models: "Fit 2013–2020, 4WD", source: "Википедия (ja) «ホンダ・フィット»: 3代目 GK3/4/5/6 — L13B и L15B; carused.jp: GK3/GK4 — L13B 1,317 cc, GK5/GK6 — L15B 1,496 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%82%A3%E3%83%83%E3%83%88" },
  { body: "GP1", make: "Honda", engineCode: "LDA", liters: 1.3, fuel: "gasoline", hybrid: true, models: "Fit Hybrid 2010–2013", source: "carused.jp (Fit): GP1 — LDA 1,339 cc (Fit Hybrid)", sourceUrl: "https://carused.jp/engine/honda-fit" },
  { body: "GP3", make: "Honda", engineCode: "LEA", liters: 1.5, fuel: "gasoline", hybrid: true, models: "Freed Hybrid 2011–2016", source: "Википедия (ja) «ホンダ・フリード»: GB3/4/GP3型 — L15A (бензин), LEA (гибрид GP3); carused.jp: GB3/GB4 — L15A, GP3 — LEA", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%83%95%E3%83%AA%E3%83%BC%E3%83%89" },
  { body: "RA1", make: "Honda", engineCode: "F22B", liters: 2.2, fuel: "gasoline", models: "Odyssey 1994–1997, 2WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RA1–RA5 — F22B, F23A, J30A; carused.jp: RA1/RA2 — F22B 2,156 cc, RA3/RA4 — F23A 2,253 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RA2", make: "Honda", engineCode: "F22B", liters: 2.2, fuel: "gasoline", models: "Odyssey 1994–1997, 4WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RA1–RA5 — F22B, F23A, J30A; carused.jp: RA1/RA2 — F22B 2,156 cc, RA3/RA4 — F23A 2,253 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RA3", make: "Honda", engineCode: "F23A", liters: 2.3, fuel: "gasoline", models: "Odyssey 1997–1999, 2WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RA1–RA5 — F22B, F23A, J30A; carused.jp: RA1/RA2 — F22B 2,156 cc, RA3/RA4 — F23A 2,253 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RA4", make: "Honda", engineCode: "F23A", liters: 2.3, fuel: "gasoline", models: "Odyssey 1997–1999, 4WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RA1–RA5 — F22B, F23A, J30A; carused.jp: RA1/RA2 — F22B 2,156 cc, RA3/RA4 — F23A 2,253 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RA6", make: "Honda", engineCode: "F23A", liters: 2.3, fuel: "gasoline", models: "Odyssey 1999–2003, 2WD", source: "Wikipedia (en) «Honda Odyssey (international)»: «F23A in RA6 (2WD) and RA7 (4WD)», J30A — RA8/RA9; Википедия (ja) «ホンダ・オデッセイ» RA6/7/8/9; carused.jp", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Odyssey_(international)" },
  { body: "RA7", make: "Honda", engineCode: "F23A", liters: 2.3, fuel: "gasoline", models: "Odyssey 1999–2003, 4WD", source: "Wikipedia (en) «Honda Odyssey (international)»: «F23A in RA6 (2WD) and RA7 (4WD)», J30A — RA8/RA9; Википедия (ja) «ホンダ・オデッセイ» RA6/7/8/9; carused.jp", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Odyssey_(international)" },
  { body: "RA8", make: "Honda", engineCode: "J30A", liters: 3, fuel: "gasoline", models: "Odyssey 1999–2003, 2WD", source: "Wikipedia (en) «Honda Odyssey (international)»: «F23A in RA6 (2WD) and RA7 (4WD)», J30A — RA8/RA9; Википедия (ja) «ホンダ・オデッセイ» RA6/7/8/9; carused.jp", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Odyssey_(international)" },
  { body: "RA9", make: "Honda", engineCode: "J30A", liters: 3, fuel: "gasoline", models: "Odyssey 1999–2003, 4WD", source: "Wikipedia (en) «Honda Odyssey (international)»: «F23A in RA6 (2WD) and RA7 (4WD)», J30A — RA8/RA9; Википедия (ja) «ホンダ・オデッセイ» RA6/7/8/9; carused.jp", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Odyssey_(international)" },
  { body: "RB1", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Odyssey 2003–2008, 2WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RB1/2型 и RB3/4型 — «K24A型 2.4L» (единственный мотор); carused.jp: RB1–RB4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RB2", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Odyssey 2003–2008, 4WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RB1/2型 и RB3/4型 — «K24A型 2.4L» (единственный мотор); carused.jp: RB1–RB4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RB3", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Odyssey 2008–2013, 2WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RB1/2型 и RB3/4型 — «K24A型 2.4L» (единственный мотор); carused.jp: RB1–RB4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RB4", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Odyssey 2008–2013, 4WD", source: "Википедия (ja) «ホンダ・オデッセイ»: RB1/2型 и RB3/4型 — «K24A型 2.4L» (единственный мотор); carused.jp: RB1–RB4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%AA%E3%83%87%E3%83%83%E3%82%BB%E3%82%A4" },
  { body: "RD1", make: "Honda", engineCode: "B20B", liters: 2, fuel: "gasoline", models: "CR-V 1995–2001, 4WD", source: "Википедия (ja) «ホンダ・CR-V»: RD1/2型 — «B20B型 2.0L» (единственный мотор); carused.jp: RD1/RD2 — B20B", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RD2", make: "Honda", engineCode: "B20B", liters: 2, fuel: "gasoline", models: "CR-V 1995–2001, 2WD", source: "Википедия (ja) «ホンダ・CR-V»: RD1/2型 — «B20B型 2.0L» (единственный мотор); carused.jp: RD1/RD2 — B20B", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RD4", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "CR-V 2001–2004, 2WD", source: "Википедия (ja) «ホンダ・CR-V»: RD4/5/7 — K20A (2001–2004), K24A (2004–2006); carused.jp: RD4/RD5 — K20A 1,998 cc, RD6/RD7 — K24A 2,354 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RD5", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "CR-V 2001–2004, 4WD", source: "Википедия (ja) «ホンダ・CR-V»: RD4/5/7 — K20A (2001–2004), K24A (2004–2006); carused.jp: RD4/RD5 — K20A 1,998 cc, RD6/RD7 — K24A 2,354 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RD6", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "CR-V 2004–2006, 2WD", source: "Википедия (ja) «ホンダ・CR-V»: RD4/5/7 — K20A (2001–2004), K24A (2004–2006); carused.jp: RD4/RD5 — K20A 1,998 cc, RD6/RD7 — K24A 2,354 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RD7", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "CR-V 2004–2006, 4WD", source: "Википедия (ja) «ホンダ・CR-V»: RD4/5/7 — K20A (2001–2004), K24A (2004–2006); carused.jp: RD4/RD5 — K20A 1,998 cc, RD6/RD7 — K24A 2,354 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RE3", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "CR-V 2006–2011, 2WD", source: "Википедия (ja) «ホンダ・CR-V»: RE3/4型 — «K24A型 2.4L» (единственный мотор); carused.jp: RE3/RE4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RE4", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "CR-V 2006–2011, 4WD", source: "Википедия (ja) «ホンダ・CR-V»: RE3/4型 — «K24A型 2.4L» (единственный мотор); carused.jp: RE3/RE4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RF1", make: "Honda", engineCode: "B20B", liters: 2, fuel: "gasoline", models: "Stepwgn 1996–2001, 2WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF1/2型 — «B20B型 2L» (единственный мотор); Wikipedia (en) «Honda Stepwgn»", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RF2", make: "Honda", engineCode: "B20B", liters: 2, fuel: "gasoline", models: "Stepwgn 1996–2001, 4WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF1/2型 — «B20B型 2L» (единственный мотор); Wikipedia (en) «Honda Stepwgn»", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RF3", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stepwgn 2001–2005, 2WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF3–RF8 — K20A и K24A; Honda auto-archive «ステップ ワゴン スパーダ 主要諸元» (2005): RF3/RF4/RF5/RF6 — K20A, RF7/RF8 — K24A", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/spada/2005/shogen.html" },
  { body: "RF4", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stepwgn 2001–2005, 4WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF3–RF8 — K20A и K24A; Honda auto-archive «ステップ ワゴン スパーダ 主要諸元» (2005): RF3/RF4/RF5/RF6 — K20A, RF7/RF8 — K24A", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/spada/2005/shogen.html" },
  { body: "RF5", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stepwgn 2003–2005, 2WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF3–RF8 — K20A и K24A; Honda auto-archive «ステップ ワゴン スパーダ 主要諸元» (2005): RF3/RF4/RF5/RF6 — K20A, RF7/RF8 — K24A", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/spada/2005/shogen.html" },
  { body: "RF6", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stepwgn 2003–2005, 4WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF3–RF8 — K20A и K24A; Honda auto-archive «ステップ ワゴン スパーダ 主要諸元» (2005): RF3/RF4/RF5/RF6 — K20A, RF7/RF8 — K24A", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/spada/2005/shogen.html" },
  { body: "RF7", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Stepwgn Spada 2003–2005, 2WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF3–RF8 — K20A и K24A; Honda auto-archive «ステップ ワゴン スパーダ 主要諸元» (2005): RF3/RF4/RF5/RF6 — K20A, RF7/RF8 — K24A", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/spada/2005/shogen.html" },
  { body: "RF8", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Stepwgn Spada 2003–2005, 4WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RF3–RF8 — K20A и K24A; Honda auto-archive «ステップ ワゴン スパーダ 主要諸元» (2005): RF3/RF4/RF5/RF6 — K20A, RF7/RF8 — K24A", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/spada/2005/shogen.html" },
  { body: "RG1", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stepwgn 2005–2009, 2WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RG1/2/3/4型 — K20A и K24A; Honda auto-archive «ステップ ワゴン 主要諸元» (2007): RG1/RG2 — K20A 1,998 cc, RG3/RG4 — K24A 2,354 cc", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/normal/2007/spec/" },
  { body: "RG2", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stepwgn 2005–2009, 4WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RG1/2/3/4型 — K20A и K24A; Honda auto-archive «ステップ ワゴン 主要諸元» (2007): RG1/RG2 — K20A 1,998 cc, RG3/RG4 — K24A 2,354 cc", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/normal/2007/spec/" },
  { body: "RG3", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Stepwgn 2005–2009, 2WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RG1/2/3/4型 — K20A и K24A; Honda auto-archive «ステップ ワゴン 主要諸元» (2007): RG1/RG2 — K20A 1,998 cc, RG3/RG4 — K24A 2,354 cc", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/normal/2007/spec/" },
  { body: "RG4", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "Stepwgn 2005–2009, 4WD", source: "Википедия (ja) «ホンダ・ステップワゴン»: RG1/2/3/4型 — K20A и K24A; Honda auto-archive «ステップ ワゴン 主要諸元» (2007): RG1/RG2 — K20A 1,998 cc, RG3/RG4 — K24A 2,354 cc", sourceUrl: "https://www.honda.co.jp/auto-archive/stepwgn/normal/2007/spec/" },
  { body: "RK1", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stepwgn / Spada 2009–2015", source: "Википедия (ja) «ホンダ・ステップワゴン»: 4代目 RK1–RK7 — «R20A型 2.0L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RK2", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stepwgn / Spada 2009–2015", source: "Википедия (ja) «ホンダ・ステップワゴン»: 4代目 RK1–RK7 — «R20A型 2.0L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RK3", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stepwgn / Spada 2009–2015", source: "Википедия (ja) «ホンダ・ステップワゴン»: 4代目 RK1–RK7 — «R20A型 2.0L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RK4", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stepwgn / Spada 2009–2015", source: "Википедия (ja) «ホンダ・ステップワゴン»: 4代目 RK1–RK7 — «R20A型 2.0L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RK5", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stepwgn / Spada 2009–2015", source: "Википедия (ja) «ホンダ・ステップワゴン»: 4代目 RK1–RK7 — «R20A型 2.0L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RK6", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stepwgn / Spada 2009–2015", source: "Википедия (ja) «ホンダ・ステップワゴン»: 4代目 RK1–RK7 — «R20A型 2.0L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RK7", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stepwgn / Spada 2009–2015", source: "Википедия (ja) «ホンダ・ステップワゴン»: 4代目 RK1–RK7 — «R20A型 2.0L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BB%E3%82%B9%E3%83%86%E3%83%83%E3%83%97%E3%83%AF%E3%82%B4%E3%83%B3" },
  { body: "RM1", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "CR-V 2011–2016, 2WD", source: "Википедия (ja) «ホンダ・CR-V»: RM1/4型 — R20A 2.0 и K24A 2.4; carused.jp: RM1 — R20A, RM4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RM4", make: "Honda", engineCode: "K24A", liters: 2.4, fuel: "gasoline", models: "CR-V 2011–2016, 4WD", source: "Википедия (ja) «ホンダ・CR-V»: RM1/4型 — R20A 2.0 и K24A 2.4; carused.jp: RM1 — R20A, RM4 — K24A", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9B%E3%83%B3%E3%83%80%E3%83%BBCR-V" },
  { body: "RN1", make: "Honda", engineCode: "D17A", liters: 1.7, fuel: "gasoline", models: "Stream 2000–2006, 2WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN2", make: "Honda", engineCode: "D17A", liters: 1.7, fuel: "gasoline", models: "Stream 2000–2006, 4WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN3", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stream 2000–2006, 2WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN4", make: "Honda", engineCode: "K20A", liters: 2, fuel: "gasoline", models: "Stream 2000–2006, 4WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN5", make: "Honda", engineCode: "K20B", liters: 2, fuel: "gasoline", models: "Stream 2003–2006 (непосредственный впрыск)", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN6", make: "Honda", engineCode: "R18A", liters: 1.8, fuel: "gasoline", models: "Stream 2006–2014, 2WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN7", make: "Honda", engineCode: "R18A", liters: 1.8, fuel: "gasoline", models: "Stream 2006–2014, 4WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN8", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stream 2006–2014, 2WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "RN9", make: "Honda", engineCode: "R20A", liters: 2, fuel: "gasoline", models: "Stream 2006–2014, 4WD", source: "Wikipedia (en) «Honda Stream»: «D17 (RN1/2)», «K20A (RN3/4)», «K20B (RN5)», RN6–RN9; carused.jp: RN6/RN7 — R18A, RN8/RN9 — R20A", sourceUrl: "https://en.wikipedia.org/wiki/Honda_Stream" },
  { body: "UA1", make: "Honda", engineCode: "G20A", liters: 2, fuel: "gasoline", models: "Inspire / Saber 1995–1998", source: "carused.jp (Inspire, Saber): UA1 — G20A, UA2 — G25A, UA3 — C32A, UA4 — J25A, UA5 — J32A; для UA1 то же правило уже есть в vehicle-profile.ts (JDA: «INSPIRE2000 G20A E-UA1»)", sourceUrl: "https://carused.jp/engine/honda-inspire" },
  { body: "UA2", make: "Honda", engineCode: "G25A", liters: 2.5, fuel: "gasoline", models: "Inspire / Saber 1995–1998", source: "carused.jp (Inspire, Saber): UA1 — G20A, UA2 — G25A, UA3 — C32A, UA4 — J25A, UA5 — J32A; для UA1 то же правило уже есть в vehicle-profile.ts (JDA: «INSPIRE2000 G20A E-UA1»)", sourceUrl: "https://carused.jp/engine/honda-inspire" },
  { body: "UA3", make: "Honda", engineCode: "C32A", liters: 3.2, fuel: "gasoline", models: "Inspire / Saber 1996–1998", source: "carused.jp (Inspire, Saber): UA1 — G20A, UA2 — G25A, UA3 — C32A, UA4 — J25A, UA5 — J32A; для UA1 то же правило уже есть в vehicle-profile.ts (JDA: «INSPIRE2000 G20A E-UA1»)", sourceUrl: "https://carused.jp/engine/honda-inspire" },
  { body: "UA4", make: "Honda", engineCode: "J25A", liters: 2.5, fuel: "gasoline", models: "Inspire / Saber 1998–2003", source: "carused.jp (Inspire, Saber): UA1 — G20A, UA2 — G25A, UA3 — C32A, UA4 — J25A, UA5 — J32A; для UA1 то же правило уже есть в vehicle-profile.ts (JDA: «INSPIRE2000 G20A E-UA1»)", sourceUrl: "https://carused.jp/engine/honda-inspire" },
  { body: "UA5", make: "Honda", engineCode: "J32A", liters: 3.2, fuel: "gasoline", models: "Inspire / Saber 1998–2003", source: "carused.jp (Inspire, Saber): UA1 — G20A, UA2 — G25A, UA3 — C32A, UA4 — J25A, UA5 — J32A; для UA1 то же правило уже есть в vehicle-profile.ts (JDA: «INSPIRE2000 G20A E-UA1»)", sourceUrl: "https://carused.jp/engine/honda-inspire" },
  // --- Nissan (23) ---
  { body: "AK12", make: "Nissan", engineCode: "CR12DE", liters: 1.2, fuel: "gasoline", models: "March 2002–2010", source: "Nissan, официальный архив каталога «マーチ 諸元表» (history.nissan.co.jp, K12 2005.08): K12 — CR10DE 997 cc, AK12 — CR12DE 1,240 cc, BK12/BNK12 — CR14DE 1,386 cc, YK12 — HR15DE 1,498 cc", sourceUrl: "https://history.nissan.co.jp/MARCH/K12/0508/GRADE/main3.html" },
  { body: "ANZ10", make: "Nissan", engineCode: "CGA3DE", liters: 1.3, fuel: "gasoline", models: "Cube 2000–2002, 4WD", source: "Википедия (ja) «日産・キューブ»: Z10型 — CG13DE 1,274 cc и CGA3DE 1,348 cc; carused.jp: Z10 — CG13DE, AZ10/ANZ10 — CGA3DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "AZ10", make: "Nissan", engineCode: "CGA3DE", liters: 1.3, fuel: "gasoline", models: "Cube 2000–2002, 2WD", source: "Википедия (ja) «日産・キューブ»: Z10型 — CG13DE 1,274 cc и CGA3DE 1,348 cc; carused.jp: Z10 — CG13DE, AZ10/ANZ10 — CGA3DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "BK12", make: "Nissan", engineCode: "CR14DE", liters: 1.4, fuel: "gasoline", models: "March 2002–2010, 2WD", source: "Nissan, официальный архив каталога «マーチ 諸元表» (history.nissan.co.jp, K12 2005.08): K12 — CR10DE 997 cc, AK12 — CR12DE 1,240 cc, BK12/BNK12 — CR14DE 1,386 cc, YK12 — HR15DE 1,498 cc", sourceUrl: "https://history.nissan.co.jp/MARCH/K12/0508/GRADE/main3.html" },
  { body: "BNK12", make: "Nissan", engineCode: "CR14DE", liters: 1.4, fuel: "gasoline", models: "March 2002–2010, e-4WD", source: "Nissan, официальный архив каталога «マーチ 諸元表» (history.nissan.co.jp, K12 2005.08): K12 — CR10DE 997 cc, AK12 — CR12DE 1,240 cc, BK12/BNK12 — CR14DE 1,386 cc, YK12 — HR15DE 1,498 cc", sourceUrl: "https://history.nissan.co.jp/MARCH/K12/0508/GRADE/main3.html" },
  { body: "BNZ11", make: "Nissan", engineCode: "CR14DE", liters: 1.4, fuel: "gasoline", models: "Cube / Cube Cubic 2002–2008, e-4WD", source: "Википедия (ja) «日産・キューブ»: Z11型 — CR14DE 1,386 cc и HR15DE 1,498 cc; carused.jp: BZ11/BNZ11 — CR14DE, YZ11 — HR15DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "BZ11", make: "Nissan", engineCode: "CR14DE", liters: 1.4, fuel: "gasoline", models: "Cube / Cube Cubic 2002–2008, 2WD", source: "Википедия (ja) «日産・キューブ»: Z11型 — CR14DE 1,386 cc и HR15DE 1,498 cc; carused.jp: BZ11/BNZ11 — CR14DE, YZ11 — HR15DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "C11", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "Tiida 2004–2012, 2WD", source: "Википедия (ja) «日産・ティーダ»: C11型 — HR15DE и MR18DE, «MR18DE型…搭載車（JC11型）を追加» (пресс-релиз Nissan 2005); carused.jp: C11/NC11 — HR15DE, JC11 — MR18DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%83%86%E3%82%A3%E3%83%BC%E3%83%80" },
  { body: "DNT31", make: "Nissan", engineCode: "M9R", liters: 2, fuel: "diesel", models: "X-Trail 20GT 2008–2013", source: "Википедия (ja) «日産・エクストレイル»: T31/NT31/TNT31/DNT31型 — MR20DE, QR25DE, M9R («型式はDNT31» у дизеля); nextage.jp «DBA-T31», «DBA-NT31», «CBA-TNT31», «LDA-DNT31»", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%A8%E3%82%AF%E3%82%B9%E3%83%88%E3%83%AC%E3%82%A4%E3%83%AB" },
  { body: "E11", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "Note 2005–2012, 2WD", source: "Википедия (ja) «日産・ノート»: E11/NE11型 — HR15DE и HR16DE; carused.jp: E11/NE11 — HR15DE 1,498 cc, ZE11 — HR16DE 1,597 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%83%8E%E3%83%BC%E3%83%88" },
  { body: "JC11", make: "Nissan", engineCode: "MR18DE", liters: 1.8, fuel: "gasoline", models: "Tiida 2005–2012", source: "Википедия (ja) «日産・ティーダ»: C11型 — HR15DE и MR18DE, «MR18DE型…搭載車（JC11型）を追加» (пресс-релиз Nissan 2005); carused.jp: C11/NC11 — HR15DE, JC11 — MR18DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%83%86%E3%82%A3%E3%83%BC%E3%83%80" },
  { body: "K12", make: "Nissan", engineCode: "CR10DE", liters: 1, fuel: "gasoline", models: "March 2002–2010", source: "Nissan, официальный архив каталога «マーチ 諸元表» (history.nissan.co.jp, K12 2005.08): K12 — CR10DE 997 cc, AK12 — CR12DE 1,240 cc, BK12/BNK12 — CR14DE 1,386 cc, YK12 — HR15DE 1,498 cc", sourceUrl: "https://history.nissan.co.jp/MARCH/K12/0508/GRADE/main3.html" },
  { body: "NC11", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "Tiida 2004–2012, 4WD", source: "Википедия (ja) «日産・ティーダ»: C11型 — HR15DE и MR18DE, «MR18DE型…搭載車（JC11型）を追加» (пресс-релиз Nissan 2005); carused.jp: C11/NC11 — HR15DE, JC11 — MR18DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%83%86%E3%82%A3%E3%83%BC%E3%83%80" },
  { body: "NE11", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "Note 2005–2012, e-4WD", source: "Википедия (ja) «日産・ノート»: E11/NE11型 — HR15DE и HR16DE; carused.jp: E11/NE11 — HR15DE 1,498 cc, ZE11 — HR16DE 1,597 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%83%8E%E3%83%BC%E3%83%88" },
  { body: "NT31", make: "Nissan", engineCode: "MR20DE", liters: 2, fuel: "gasoline", models: "X-Trail 2007–2013, 4WD", source: "Википедия (ja) «日産・エクストレイル»: T31/NT31/TNT31/DNT31型 — MR20DE, QR25DE, M9R («型式はDNT31» у дизеля); nextage.jp «DBA-T31», «DBA-NT31», «CBA-TNT31», «LDA-DNT31»", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%A8%E3%82%AF%E3%82%B9%E3%83%88%E3%83%AC%E3%82%A4%E3%83%AB" },
  { body: "NZ12", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "Cube 2008–2020, 4WD", source: "Википедия (ja) «日産・キューブ»: Z12/NZ12型 — HR15DE (MR18DE только на экспорт, там VIN); carused.jp: Z12/NZ12 — HR15DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "T31", make: "Nissan", engineCode: "MR20DE", liters: 2, fuel: "gasoline", models: "X-Trail 2007–2013, 2WD", source: "Википедия (ja) «日産・エクストレイル»: T31/NT31/TNT31/DNT31型 — MR20DE, QR25DE, M9R («型式はDNT31» у дизеля); nextage.jp «DBA-T31», «DBA-NT31», «CBA-TNT31», «LDA-DNT31»", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%A8%E3%82%AF%E3%82%B9%E3%83%88%E3%83%AC%E3%82%A4%E3%83%AB" },
  { body: "TNT31", make: "Nissan", engineCode: "QR25DE", liters: 2.5, fuel: "gasoline", models: "X-Trail 2007–2013, 4WD", source: "Википедия (ja) «日産・エクストレイル»: T31/NT31/TNT31/DNT31型 — MR20DE, QR25DE, M9R («型式はDNT31» у дизеля); nextage.jp «DBA-T31», «DBA-NT31», «CBA-TNT31», «LDA-DNT31»", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%A8%E3%82%AF%E3%82%B9%E3%83%88%E3%83%AC%E3%82%A4%E3%83%AB" },
  { body: "YK12", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "March 2005–2010", source: "Nissan, официальный архив каталога «マーチ 諸元表» (history.nissan.co.jp, K12 2005.08): K12 — CR10DE 997 cc, AK12 — CR12DE 1,240 cc, BK12/BNK12 — CR14DE 1,386 cc, YK12 — HR15DE 1,498 cc", sourceUrl: "https://history.nissan.co.jp/MARCH/K12/0508/GRADE/main3.html" },
  { body: "YZ11", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "Cube / Cube Cubic 2005–2008", source: "Википедия (ja) «日産・キューブ»: Z11型 — CR14DE 1,386 cc и HR15DE 1,498 cc; carused.jp: BZ11/BNZ11 — CR14DE, YZ11 — HR15DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "Z10", make: "Nissan", engineCode: "CG13DE", liters: 1.3, fuel: "gasoline", models: "Cube 1998–2000", source: "Википедия (ja) «日産・キューブ»: Z10型 — CG13DE 1,274 cc и CGA3DE 1,348 cc; carused.jp: Z10 — CG13DE, AZ10/ANZ10 — CGA3DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "Z12", make: "Nissan", engineCode: "HR15DE", liters: 1.5, fuel: "gasoline", models: "Cube 2008–2020, 2WD", source: "Википедия (ja) «日産・キューブ»: Z12/NZ12型 — HR15DE (MR18DE только на экспорт, там VIN); carused.jp: Z12/NZ12 — HR15DE", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%82%AD%E3%83%A5%E3%83%BC%E3%83%96" },
  { body: "ZE11", make: "Nissan", engineCode: "HR16DE", liters: 1.6, fuel: "gasoline", models: "Note 16RX / Rider 2005–2012", source: "Википедия (ja) «日産・ノート»: E11/NE11型 — HR15DE и HR16DE; carused.jp: E11/NE11 — HR15DE 1,498 cc, ZE11 — HR16DE 1,597 cc", sourceUrl: "https://ja.wikipedia.org/wiki/%E6%97%A5%E7%94%A3%E3%83%BB%E3%83%8E%E3%83%BC%E3%83%88" },
  // --- Suzuki (20) ---
  { body: "JB23W", make: "Suzuki", engineCode: "K6A", liters: 0.66, fuel: "gasoline", models: "Jimny 1998–2018", source: "Википедия (ja) «スズキ・ジムニー»: JB23型 — K6A 658 cc, JB33型 — G13B 1,298 cc, JB43型 — M13A 1,328 cc, JB64型 — R06A 658 cc, JB74型 — K15B 1,460 cc (по одному мотору на кузов)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B8%E3%83%A0%E3%83%8B%E3%83%BC" },
  { body: "JB33W", make: "Suzuki", engineCode: "G13B", liters: 1.3, fuel: "gasoline", models: "Jimny Wide 1998–2000", source: "Википедия (ja) «スズキ・ジムニー»: JB23型 — K6A 658 cc, JB33型 — G13B 1,298 cc, JB43型 — M13A 1,328 cc, JB64型 — R06A 658 cc, JB74型 — K15B 1,460 cc (по одному мотору на кузов)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B8%E3%83%A0%E3%83%8B%E3%83%BC" },
  { body: "JB43W", make: "Suzuki", engineCode: "M13A", liters: 1.3, fuel: "gasoline", models: "Jimny Sierra 2000–2018", source: "Википедия (ja) «スズキ・ジムニー»: JB23型 — K6A 658 cc, JB33型 — G13B 1,298 cc, JB43型 — M13A 1,328 cc, JB64型 — R06A 658 cc, JB74型 — K15B 1,460 cc (по одному мотору на кузов)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B8%E3%83%A0%E3%83%8B%E3%83%BC" },
  { body: "JB64W", make: "Suzuki", engineCode: "R06A", liters: 0.66, fuel: "gasoline", models: "Jimny 2018–", source: "Википедия (ja) «スズキ・ジムニー»: JB23型 — K6A 658 cc, JB33型 — G13B 1,298 cc, JB43型 — M13A 1,328 cc, JB64型 — R06A 658 cc, JB74型 — K15B 1,460 cc (по одному мотору на кузов)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B8%E3%83%A0%E3%83%8B%E3%83%BC" },
  { body: "JB74W", make: "Suzuki", engineCode: "K15B", liters: 1.5, fuel: "gasoline", models: "Jimny Sierra 2018–", source: "Википедия (ja) «スズキ・ジムニー»: JB23型 — K6A 658 cc, JB33型 — G13B 1,298 cc, JB43型 — M13A 1,328 cc, JB64型 — R06A 658 cc, JB74型 — K15B 1,460 cc (по одному мотору на кузов)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B8%E3%83%A0%E3%83%8B%E3%83%BC" },
  { body: "TA74W", make: "Suzuki", engineCode: "M16A", liters: 1.6, fuel: "gasoline", models: "Escudo 1.6 2006–2008", source: "Каталоги по кузову (monster-sport.com, oildata «エスクード»): TD54W — J20A, TDA4W — J24B, TD94W — H27A, TA74W — M16A; Википедия (ja) «スズキ・エスクード»: «2.4 L車はTDA4W型、3.2 L車はTDB4W型»", sourceUrl: "https://www.monster-sport.com/product/car/suzuki/escudo/escude_1-2.html" },
  { body: "TD54W", make: "Suzuki", engineCode: "J20A", liters: 2, fuel: "gasoline", models: "Escudo 2005–2008", source: "Каталоги по кузову (monster-sport.com, oildata «エスクード»): TD54W — J20A, TDA4W — J24B, TD94W — H27A, TA74W — M16A; Википедия (ja) «スズキ・エスクード»: «2.4 L車はTDA4W型、3.2 L車はTDB4W型»", sourceUrl: "https://www.monster-sport.com/product/car/suzuki/escudo/escude_1-2.html" },
  { body: "TD94W", make: "Suzuki", engineCode: "H27A", liters: 2.7, fuel: "gasoline", models: "Escudo 2005–2008", source: "Каталоги по кузову (monster-sport.com, oildata «エスクード»): TD54W — J20A, TDA4W — J24B, TD94W — H27A, TA74W — M16A; Википедия (ja) «スズキ・エスクード»: «2.4 L車はTDA4W型、3.2 L車はTDB4W型»", sourceUrl: "https://www.monster-sport.com/product/car/suzuki/escudo/escude_1-2.html" },
  { body: "TDA4W", make: "Suzuki", engineCode: "J24B", liters: 2.4, fuel: "gasoline", models: "Escudo 2008–2017", source: "Каталоги по кузову (monster-sport.com, oildata «エスクード»): TD54W — J20A, TDA4W — J24B, TD94W — H27A, TA74W — M16A; Википедия (ja) «スズキ・エスクード»: «2.4 L車はTDA4W型、3.2 L車はTDB4W型»", sourceUrl: "https://www.monster-sport.com/product/car/suzuki/escudo/escude_1-2.html" },
  { body: "TDB4W", make: "Suzuki", engineCode: "N32A", liters: 3.2, fuel: "gasoline", models: "Escudo 2008–2012", source: "Каталоги по кузову (monster-sport.com, oildata «エスクード»): TD54W — J20A, TDA4W — J24B, TD94W — H27A, TA74W — M16A; Википедия (ja) «スズキ・エスクード»: «2.4 L車はTDA4W型、3.2 L車はTDB4W型»", sourceUrl: "https://www.monster-sport.com/product/car/suzuki/escudo/escude_1-2.html" },
  { body: "ZC11S", make: "Suzuki", engineCode: "M13A", liters: 1.3, fuel: "gasoline", models: "Swift 2004–2010, 2WD", source: "Википедия (ja) «スズキ・スイフト»: ZC11S/ZD11S/ZC21S/ZD21S/ZC71S — M13A, M15A, K12B; справочник greeco-channel «2代目スイフトまとめ»: M13A — ZC11S/ZD11S, M15A — ZC21S/ZD21S, K12B — ZC71S", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZC21S", make: "Suzuki", engineCode: "M15A", liters: 1.5, fuel: "gasoline", models: "Swift 2004–2010, 2WD", source: "Википедия (ja) «スズキ・スイフト»: ZC11S/ZD11S/ZC21S/ZD21S/ZC71S — M13A, M15A, K12B; справочник greeco-channel «2代目スイフトまとめ»: M13A — ZC11S/ZD11S, M15A — ZC21S/ZD21S, K12B — ZC71S", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZC31S", make: "Suzuki", engineCode: "M16A", liters: 1.6, fuel: "gasoline", models: "Swift Sport 2005–2010", source: "Википедия (ja) «スズキ・スイフト»: Swift Sport ZC31S и ZC32S — M16A 1.6 L, ZC33S — K14C 1,371 cc турбо", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZC32S", make: "Suzuki", engineCode: "M16A", liters: 1.6, fuel: "gasoline", models: "Swift Sport 2011–2016", source: "Википедия (ja) «スズキ・スイフト»: Swift Sport ZC31S и ZC32S — M16A 1.6 L, ZC33S — K14C 1,371 cc турбо", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZC33S", make: "Suzuki", engineCode: "K14C", liters: 1.4, fuel: "gasoline", models: "Swift Sport 2017–", source: "Википедия (ja) «スズキ・スイフト»: Swift Sport ZC31S и ZC32S — M16A 1.6 L, ZC33S — K14C 1,371 cc турбо", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZC71S", make: "Suzuki", engineCode: "K12B", liters: 1.2, fuel: "gasoline", models: "Swift 2007–2010", source: "Википедия (ja) «スズキ・スイフト»: ZC11S/ZD11S/ZC21S/ZD21S/ZC71S — M13A, M15A, K12B; справочник greeco-channel «2代目スイフトまとめ»: M13A — ZC11S/ZD11S, M15A — ZC21S/ZD21S, K12B — ZC71S", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZC72S", make: "Suzuki", engineCode: "K12B", liters: 1.2, fuel: "gasoline", models: "Swift 2010–2017, 2WD", source: "Википедия (ja) «スズキ・スイフト»: ZC72S/ZD72S型 — «K12B型 1.2 L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZD11S", make: "Suzuki", engineCode: "M13A", liters: 1.3, fuel: "gasoline", models: "Swift 2004–2010, 4WD", source: "Википедия (ja) «スズキ・スイフト»: ZC11S/ZD11S/ZC21S/ZD21S/ZC71S — M13A, M15A, K12B; справочник greeco-channel «2代目スイフトまとめ»: M13A — ZC11S/ZD11S, M15A — ZC21S/ZD21S, K12B — ZC71S", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZD21S", make: "Suzuki", engineCode: "M15A", liters: 1.5, fuel: "gasoline", models: "Swift 2004–2010, 4WD", source: "Википедия (ja) «スズキ・スイフト»: ZC11S/ZD11S/ZC21S/ZD21S/ZC71S — M13A, M15A, K12B; справочник greeco-channel «2代目スイフトまとめ»: M13A — ZC11S/ZD11S, M15A — ZC21S/ZD21S, K12B — ZC71S", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  { body: "ZD72S", make: "Suzuki", engineCode: "K12B", liters: 1.2, fuel: "gasoline", models: "Swift 2010–2017, 4WD", source: "Википедия (ja) «スズキ・スイフト»: ZC72S/ZD72S型 — «K12B型 1.2 L» (единственный мотор)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%82%B9%E3%82%BA%E3%82%AD%E3%83%BB%E3%82%B9%E3%82%A4%E3%83%95%E3%83%88" },
  // --- Mazda (4) ---
  { body: "DY3R", make: "Mazda", engineCode: "ZJ-VE", liters: 1.3, fuel: "gasoline", models: "Demio 2002–2007, 4WD", source: "Википедия (ja) «マツダ・デミオ»: 2代目 DY3W/DY3R/DY5W/DY5R — ZJ-VE 1.3L и ZY-VE 1.5L (цифра в коде — объём, сверяется с техпаспортом)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9E%E3%83%84%E3%83%80%E3%83%BB%E3%83%87%E3%83%9F%E3%82%AA" },
  { body: "DY3W", make: "Mazda", engineCode: "ZJ-VE", liters: 1.3, fuel: "gasoline", models: "Demio 2002–2007, 2WD", source: "Википедия (ja) «マツダ・デミオ»: 2代目 DY3W/DY3R/DY5W/DY5R — ZJ-VE 1.3L и ZY-VE 1.5L (цифра в коде — объём, сверяется с техпаспортом)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9E%E3%83%84%E3%83%80%E3%83%BB%E3%83%87%E3%83%9F%E3%82%AA" },
  { body: "DY5R", make: "Mazda", engineCode: "ZY-VE", liters: 1.5, fuel: "gasoline", models: "Demio 2002–2007, 4WD", source: "Википедия (ja) «マツダ・デミオ»: 2代目 DY3W/DY3R/DY5W/DY5R — ZJ-VE 1.3L и ZY-VE 1.5L (цифра в коде — объём, сверяется с техпаспортом)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9E%E3%83%84%E3%83%80%E3%83%BB%E3%83%87%E3%83%9F%E3%82%AA" },
  { body: "DY5W", make: "Mazda", engineCode: "ZY-VE", liters: 1.5, fuel: "gasoline", models: "Demio 2002–2007, 2WD", source: "Википедия (ja) «マツダ・デミオ»: 2代目 DY3W/DY3R/DY5W/DY5R — ZJ-VE 1.3L и ZY-VE 1.5L (цифра в коде — объём, сверяется с техпаспортом)", sourceUrl: "https://ja.wikipedia.org/wiki/%E3%83%9E%E3%83%84%E3%83%80%E3%83%BB%E3%83%87%E3%83%9F%E3%82%AA" },
];

const BY_BODY = new Map<string, JdmBodyEngineRow[]>();
for (const row of JDM_BODY_ENGINE) {
  const list = BY_BODY.get(row.body) ?? [];
  list.push(row);
  BY_BODY.set(row.body, list);
}

const MAKE_ALIASES: Record<string, JdmMake> = {
  MITSUBISHI: "Mitsubishi", "МИЦУБИСИ": "Mitsubishi", "МИТСУБИСИ": "Mitsubishi",
  TOYOTA: "Toyota", "ТОЙОТА": "Toyota",
  HONDA: "Honda", "ХОНДА": "Honda",
  NISSAN: "Nissan", "НИССАН": "Nissan",
  SUZUKI: "Suzuki", "СУЗУКИ": "Suzuki",
  MAZDA: "Mazda", "МАЗДА": "Mazda",
};

/** Марка из техпаспорта: «MITSUBISHI MOTORS» и «Mitsubishi» — одна марка; незнакомая — null. */
function documentMake(value: string | null | undefined): JdmMake | "other" | null {
  const text = String(value ?? "").trim().toUpperCase();
  if (!text) return null;
  const head = text.split(/[\s-]+/)[0] ?? "";
  return MAKE_ALIASES[head] ?? "other";
}

function documentDisplacementCc(value: string | number | null | undefined): number | null {
  const parsed = Number(String(value ?? "").replace(",", ".").replace(/[^\d.]/g, ""));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  // «1.1» — литры, «1090» — кубические сантиметры.
  const cc = parsed < 30 ? parsed * 1000 : parsed;
  return cc >= 300 ? cc : null;
}

export type JdmFrameEngine = {
  body: string;
  serial: string;
  engineCode: string;
  make: JdmMake;
  fuel: "gasoline" | "diesel";
  hybrid: boolean;
  models: string;
  source: string;
  sourceUrl: string;
  /**
   * Код кузова в номере совпадает с кодом модели в каталогах. У Toyota — нет:
   * в номере «NZE121», а модель «NZE121G», и строгий фильтр кузова JDA такую
   * модификацию отбросил бы. Для Toyota код кузова в подбор не передаём.
   */
  bodyIsModelCode: boolean;
  /** Модель для подбора, когда в документе её нет: «Pajero Junior», «Toppo BJ». */
  model: string;
  /** Подпись для менеджера: «Мотор по кузову H57A: 4A31». */
  label: string;
  /**
   * Масло по коду мотора для этого кузова не заводское (см. поле строки):
   * подбор подписывает его «по сторонним каталогам, подтвердить» и не даёт
   * ему перебить каталог масел. null — запись справочника к кузову подходит.
   */
  oilUnconfirmed: string | null;
};

/**
 * Имя модели из подписи строки: «Pajero Junior 1995–1998» → «Pajero Junior»,
 * «Mark II / Chaser / Cresta 1996–2001, 2WD» → «Mark II», «Probox/Succeed
 * 2002–2014» → «Probox». Нужно только когда техпаспорт модель не назвал:
 * каталогам фильтров без модели искать нечего.
 */
export function jdmModelName(models: string): string {
  const head = String(models ?? "").split(";")[0] ?? "";
  const beforeYears = head.split(/\s+(?:19|20)\d{2}/)[0] ?? head;
  const first = beforeYears.split("/")[0] ?? beforeYears;
  return first.replace(/\s*\([^)]*\)?\s*$/, "").replace(/[,\s]+$/, "").trim();
}

/**
 * Код двигателя по японскому номеру кузова. null — если номер не японский,
 * кузова нет в таблице, марка или объём из техпаспорта не сходятся либо под
 * номер подходят разные моторы.
 */
export function engineByJdmFrame(input: {
  frame?: string | null;
  make?: string | null;
  engineDisplacementCc?: string | number | null;
  year?: string | number | null;
}): JdmFrameEngine | null {
  const frame = String(input.frame ?? "").toUpperCase().replace(/\s+/g, "");
  // Семнадцать знаков — VIN: под тем же кодом у экспортной машины бывает другой мотор.
  if (frame.length < 5 || frame.length > 16) return null;

  const candidates: Array<{ row: JdmBodyEngineRow; serial: string }> = [];
  const dash = frame.lastIndexOf("-");
  if (dash > 0) {
    const body = frame.slice(0, dash).replace(/-/g, "");
    const serial = frame.slice(dash + 1);
    if (!/^\d{4,8}$/.test(serial)) return null;
    for (const row of BY_BODY.get(body) ?? []) candidates.push({ row, serial });
  } else {
    const plain = frame.replace(/[^A-Z0-9]/g, "");
    for (const [body, rows] of BY_BODY) {
      if (!plain.startsWith(body)) continue;
      const serial = plain.slice(body.length);
      if (!/^\d+$/.test(serial)) continue;
      for (const row of rows) if (serial.length === SERIAL_DIGITS[row.make]) candidates.push({ row, serial });
    }
  }
  if (!candidates.length) return null;

  const make = documentMake(input.make);
  const cc = documentDisplacementCc(input.engineDisplacementCc);
  const year = Number(input.year);
  const fitting = candidates.filter(({ row }) => {
    if (make && make !== row.make) return false;
    if (Number.isFinite(year) && year > 1900) {
      if (row.yearFrom && year < row.yearFrom) return false;
      if (row.yearTo && year > row.yearTo) return false;
    }
    if (cc) {
      const expected = row.liters * 1000;
      if (Math.abs(cc - expected) > expected * DISPLACEMENT_TOLERANCE) return false;
    }
    return true;
  });
  const engines = new Set(fitting.map(({ row }) => row.engineCode));
  if (engines.size !== 1) return null;
  const { row, serial } = fitting[0];
  return {
    body: row.body,
    serial,
    engineCode: row.engineCode,
    make: row.make,
    fuel: row.fuel,
    hybrid: Boolean(row.hybrid),
    models: row.models,
    source: row.source,
    sourceUrl: row.sourceUrl,
    bodyIsModelCode: row.make !== "Toyota",
    model: jdmModelName(row.models),
    label: `Мотор по кузову ${row.body}: ${row.engineCode}`,
    // Строки с одним мотором, но разной пометкой — осторожнее: хоть одна
    // «не заводская» делает не заводским и ответ.
    oilUnconfirmed: fitting.find((item) => item.row.oilUnconfirmed)?.row.oilUnconfirmed ?? null,
  };
}

export function jdmBodyEngineSize(): number {
  return JDM_BODY_ENGINE.length;
}

/** Имя модели для сравнения: «PAJERO JR», «Pajero-Jr» и «pajero jr.» — одно и то же. */
const modelKey = (value: string | null | undefined) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Имена моделей только японского рынка. Под этими именами машина в США не
 * продавалась, и каталог США (RockAuto ищет по марке, модели и году) заведомо
 * отвечает «модели нет» — после шести серийных запросов с паузами. Список
 * намеренно короткий, только имена, в которых нет сомнений: незнакомое имя
 * каталог США спрашивает как раньше. Имена с общим корнем у японской и
 * американской версии (Cube, Crown, Land Cruiser, Odyssey, Fit) сюда не входят.
 */
const JAPAN_ONLY_MODELS: Record<JdmMake, string[]> = {
  Mitsubishi: [
    "Pajero Junior", "Pajero Jr", "Pajero Mini", "Pajero iO", "Toppo", "Toppo BJ", "Toppo BJ Wide", "Minica",
    "eK", "eK Wagon", "eK Sport", "eK Custom", "eK Classic", "eK Space", "Town Box", "Town Box Wide", "Minicab",
    "Pistachio", "Airtrek", "Chariot", "Chariot Grandis", "Legnum", "Lancer Cedia", "Dion", "Dingo",
  ],
  Toyota: [
    "Mark II", "Mark X", "Chaser", "Cresta", "Verossa", "Caldina", "Carina", "Corona", "Corona Premio", "Gaia",
    "Nadia", "Ipsum", "Opa", "Isis", "Wish", "Noah", "Voxy", "Estima", "Alphard", "Vellfire", "Harrier", "Kluger",
    "Allion", "Premio", "Brevis", "Progres", "Raum", "Vista", "Vista Ardeo", "Blade", "Probox", "Succeed",
    "Funcargo", "Platz", "Vitz", "ist", "Passo", "bB", "Ractis", "Porte", "Spade", "Sienta", "Altezza", "Aristo",
    "Celsior", "Crown Majesta", "Windom", "Hilux Surf", "Land Cruiser Prado", "Corolla Fielder", "Corolla Axio",
    "Corolla Runx", "Allex", "Corolla Spacio", "Sprinter", "Sprinter Carib",
  ],
  Honda: [
    "Stepwgn", "Stream", "Inspire", "Saber", "Avancier", "Torneo", "Orthia", "Partner", "Capa", "Logo", "Mobilio",
    "Airwave", "Freed", "Life", "N-Box", "N-WGN", "Vamos", "Acty", "Zest", "Lagreat", "Elysion", "Crossroad", "Edix",
    "Vezel", "Shuttle", "Grace",
  ],
  Nissan: [
    "March", "Tiida", "Tiida Latio", "Note", "X-Trail", "Serena", "Elgrand", "Teana", "Bluebird", "Bluebird Sylphy",
    "Sylphy", "Sunny", "AD", "Wingroad", "Presage", "Liberty", "Bassara", "Cedric", "Gloria", "Fuga", "Stagea",
    "Laurel", "Cefiro", "Avenir", "Rasheen", "Safari", "Moco", "Otti", "Dayz", "Roox", "Cube Cubic", "Lafesta", "Dualis",
  ],
  Suzuki: [
    "Jimny", "Jimny Sierra", "Jimny Wide", "Escudo", "Wagon R", "Alto", "Every", "Carry", "Hustler", "Spacia", "Lapin",
    "MR Wagon", "Palette", "Kei", "Solio", "Cervo",
  ],
  Mazda: [
    "Demio", "Bongo", "Bongo Friendee", "Premacy", "Familia", "Capella", "Axela", "Atenza", "Verisa", "Biante", "Scrum",
    "AZ-Wagon", "Carol", "Flair",
  ],
};

const JAPAN_ONLY_KEYS = new Map<JdmMake, Set<string>>(
  (Object.entries(JAPAN_ONLY_MODELS) as Array<[JdmMake, string[]]>).map(([make, names]) => [make, new Set(names.map(modelKey))]),
);

/**
 * Модель только японского рынка. Сравнивается имя целиком или его начало до
 * пробела: «ALPHARD HYBRID» и «TOPPO BJ» — японские, «CUBE» — нет (Cube
 * продавался в США).
 */
export function isJapanOnlyModel(make: string | null | undefined, model: string | null | undefined): boolean {
  const jdmMake = documentMake(make);
  if (!jdmMake || jdmMake === "other") return false;
  const keys = JAPAN_ONLY_KEYS.get(jdmMake);
  const words = String(model ?? "").trim().toUpperCase().split(/[\s/]+/).filter(Boolean);
  // «PAJERO JR», «PAJERO JUNIOR 1.1», «TOPPO BJ WIDE»: каждое начало имени по словам.
  for (let length = words.length; length >= 1; length -= 1) {
    if (keys?.has(modelKey(words.slice(0, length).join(" ")))) return true;
  }
  return false;
}

/**
 * Модели, которые таблица покрывает целиком: все японские кузова модели в ней
 * есть, и у всех один мотор. Только для них мотор называется по модели без
 * номера кузова. У остальных часть кузовов в таблицу намеренно не вошла
 * (Mark II JZX100 — 1JZ-GE и 1JZ-GTE, Harrier — 3ZR-FAE и 8AR-FTS по 2.0),
 * и «у всех строк модели один мотор» было бы неправдой.
 */
const MODELS_FULLY_COVERED: Array<{ make: JdmMake; names: string[]; bodies: string[] }> = [
  { make: "Mitsubishi", names: ["Pajero Junior", "Pajero Jr"], bodies: ["H57A"] },
  { make: "Mitsubishi", names: ["Toppo BJ Wide"], bodies: ["H43A", "H48A"] },
  { make: "Mitsubishi", names: ["Pajero Mini"], bodies: ["H51A", "H53A", "H56A", "H58A"] },
];

/** Годы выпуска из подписи строки: «Pajero Junior 1995–1998» → [1995, 1998], «Jimny 2018–» → [2018, ∞). */
function rowYears(row: JdmBodyEngineRow): { from: number; to: number } {
  const match = row.models.match(/((?:19|20)\d{2})\s*[–-]\s*((?:19|20)\d{2})?/);
  return {
    from: row.yearFrom ?? (match ? Number(match[1]) : 0),
    to: row.yearTo ?? (match?.[2] ? Number(match[2]) : Number.POSITIVE_INFINITY),
  };
}

export type JdmModelEngine = {
  engineCode: string;
  make: JdmMake;
  fuel: "gasoline" | "diesel";
  /** Кузова модели, подошедшие по году и объёму. */
  bodies: string[];
  /** Код кузова совпадает с кодом модели в каталогах (у Toyota — нет). */
  bodyIsModelCode: boolean;
  models: string;
  source: string;
  sourceUrl: string;
  /** Подпись для менеджера: «Мотор по модели Pajero Junior: 4A31». */
  label: string;
  oilUnconfirmed: string | null;
};

/**
 * Мотор по марке и модели — для подбора без номера кузова (клиент без
 * техпаспорта, модель введена руками). Только для моделей, которые таблица
 * покрывает целиком; год (±1 — год регистрации бывает позже выпуска) и
 * объём из документа (±5 %) обязаны сойтись, иначе null.
 */
export function engineByJdmModel(input: {
  make?: string | null;
  model?: string | null;
  year?: string | number | null;
  engineDisplacementCc?: string | number | null;
}): JdmModelEngine | null {
  const make = documentMake(input.make);
  if (!make || make === "other") return null;
  const key = modelKey(input.model);
  const coverage = MODELS_FULLY_COVERED.find((item) => item.make === make && item.names.some((name) => modelKey(name) === key));
  if (!coverage) return null;
  const cc = documentDisplacementCc(input.engineDisplacementCc);
  const year = Number(input.year);
  const fitting = coverage.bodies
    .flatMap((body) => BY_BODY.get(body) ?? [])
    .filter((row) => {
      if (row.make !== make) return false;
      if (Number.isFinite(year) && year > 1900) {
        const span = rowYears(row);
        if (year < span.from - 1 || year > span.to + 1) return false;
      }
      if (cc) {
        const expected = row.liters * 1000;
        if (Math.abs(cc - expected) > expected * DISPLACEMENT_TOLERANCE) return false;
      }
      return true;
    });
  const engines = new Set(fitting.map((row) => row.engineCode));
  if (engines.size !== 1) return null;
  const row = fitting[0];
  const name = jdmModelName(row.models);
  return {
    engineCode: row.engineCode,
    make: row.make,
    fuel: row.fuel,
    bodies: fitting.map((item) => item.body),
    bodyIsModelCode: row.make !== "Toyota",
    models: row.models,
    source: row.source,
    sourceUrl: row.sourceUrl,
    label: `Мотор по модели ${name}: ${row.engineCode}`,
    oilUnconfirmed: fitting.find((item) => item.oilUnconfirmed)?.oilUnconfirmed ?? null,
  };
}
