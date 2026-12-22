import type { CatalogOilProduct } from "@/lib/oil-catalog-match";

/**
 * Каталог United Oil — то, чем сервис заливает машины.
 *
 * Прайс поставщика приходит таблицей, и допуски в нём записаны кратко или не
 * записаны вовсе: у половины позиций в базе стоит одна строка вроде «GL-4
 * 75w-90 Unigear». А подбор сверяет именно допуски: только они доказывают, что
 * канистра со склада подходит машине, а не просто совпала по вязкости.
 *
 * Здесь — данные с сайта производителя (united-oil.kz): полный список
 * допусков, доступные классы вязкости и ссылка на технический паспорт, который
 * механик может открыть прямо за стойкой. Сверено с прайсом по названию.
 */

export type UnitedOilProduct = {
  name: string;
  category: string;
  viscosities: string[];
  approvals: string[];
  /** Технический паспорт (PDS) на сайте производителя. */
  datasheet: string;
};

export const UNITED_OIL_CATALOG: UnitedOilProduct[] = [
  { name: "UNITED UX180", category: "UX", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-ux180-rev1.pdf" },
  { name: "UNITED UNICOAT ST 55", category: "Антикоррозионное масло", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1697012024_united-unicoat-st-55.pdf" },
  { name: "UNITED UNICOAT DWF A12", category: "Антикоррозионное масло", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-unicoat-dwf-a12.pdf" },
  { name: "UNITED UNICOAT DWF A20", category: "Антикоррозионное масло", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462252685_unicoat-dwf-a20-d40-.pdf" },
  { name: "UNITED UNICOAT DWF AT20", category: "Антикоррозионное масло", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-unicoat-dwf-at20.pdf" },
  { name: "UNITED GLYCOL ANTIFREEZE", category: "Антифриз", viscosities: [], approvals: ["ЗЕЛЕНЫЙ"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-glycol-antifreeze-green-9925.pdf" },
  { name: "UNITED GLYCOL G-12+ ANTIFREEZE COOLANT", category: "Антифриз", viscosities: [], approvals: ["-45°C", "-30°C", "-15°C"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-glycol-g12-antifreeze-coolant-9925rev3.pdf" },
  { name: "UNITED GLYCOL G-11 ANTIFREEZE COOLANT", category: "Антифриз", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1710814610_united-glycol-g11-antifreeze-coolant.pdf" },
  { name: "UNITED COOLANT CONCENTRATE", category: "Антифриз", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-coolant-concentrate-rev1.pdf" },
  { name: "UNITED XTG-P", category: "Гидроочищенное", viscosities: ["10W-40", "15W-40", "25W-50", "5W-30"], approvals: ["API SP", "ILSAC GF-6"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1696911115_united-xtg-p-1.pdf" },
  { name: "UNITED XTG 5", category: "Гидроочищенное", viscosities: [], approvals: ["API SF/CF"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-xtg-5-4160rev0.pdf" },
  { name: "UNITED XTG 7", category: "Гидроочищенное", viscosities: ["10W-30", "10W-40", "15W-40", "20W-50"], approvals: ["API SG/CD", "JASO MA"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-xtg-7-4117.pdf" },
  { name: "UNITED XTG-L", category: "Гидроочищенное", viscosities: ["15W-40"], approvals: ["API SL/CF", "JASO MA"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-xtg-l-1.pdf" },
  { name: "UNITED XTG Q", category: "Гидроочищенное", viscosities: ["10W-40", "5W-30"], approvals: ["API SQ-RC", "ILSAC GF-7A"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-xtg-q-51574166rev0.pdf" },
  { name: "UNITED ECO-MAX", category: "Гидроочищенное", viscosities: ["10W-30", "10W-40", "15W-40"], approvals: ["API CK-4/SN", "ACEA E7/E9"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709694820_united-eco-max-5142-1-1.pdf" },
  { name: "UNITED HYDRO 800", category: "Гидроочищенное", viscosities: ["10W-30", "15W-40"], approvals: ["API CJ-4/SN", "ACEA E7/E9"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1536566672_united-hydro-800-.pdf" },
  { name: "UNITED HYDRO 600 (SHPD)", category: "Гидроочищенное", viscosities: ["15W-40", "15W-50", "20W-50"], approvals: ["API CI-4/SL", "ACEA E7"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-hydro-600-shpd.pdf" },
  { name: "UNITED HYDRO 400", category: "Гидроочищенное", viscosities: ["15W-40", "15W-50", "20W-50"], approvals: ["API CH-4/SJ", "ACEA E5"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1616029367_united-hydro-400.pdf" },
  { name: "UNITED HYDRO 200", category: "Гидроочищенное", viscosities: ["10W-30", "15W-40", "20W-50"], approvals: ["API CF-4/CF2/CF/SG", "ACEA E1/E2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-hydro-200-4160artwork.pdf" },
  { name: "UNITED HYDRO 150", category: "Гидроочищенное", viscosities: ["10W-40", "15W-40", "20W-50"], approvals: ["API CF/SF", "ACEA E2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-hydro-150-4160rev1.pdf" },
  { name: "UNITED MX SUPER 4T", category: "Гидроочищенное", viscosities: ["10W-30", "15W-40", "20W-40", "20W-50"], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mx-super-4t.pdf" },
  { name: "UNITED MX 2T OUTBOARD", category: "Гидроочищенное", viscosities: [], approvals: ["НММА TC-W3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mx-2t-outboard-tcw.pdf" },
  { name: "UNITED RECREATIONAL WATERCRAFT (PAO) 4T", category: "Гидроочищенное", viscosities: ["10W-40"], approvals: ["API SM", "NMMA FC-W"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-recreational-watercraft-pao-4t-5121.pdf" },
  { name: "UNITED LSD UNIGEAR S5", category: "Гидроочищенное", viscosities: ["75W-90", "80W-90", "85W-14"], approvals: ["API GL-5 / MT-1"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-lsd-unigear-s5.pdf" },
  { name: "UNITED POWER STEERING FLUID", category: "Гидроочищенное", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709794187_united-power-steering-fluid-5391rev0.pdf" },
  { name: "UNITED X-MATIC MOTOR GEAR OIL", category: "Гидроочищенное", viscosities: [], approvals: ["API GL-5"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-x-matic-motor-gear-oil.pdf" },
  { name: "UNITED UNIGEAR S5", category: "Гидроочищенное", viscosities: ["80W-90", "85W-14", "85W-90"], approvals: ["API GL-5"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-unigear-s5.pdf" },
  { name: "UNITED SUPERIOR BRAKE FLUID DOT 5.1", category: "Гидроочищенное", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462241490_superior-brake-fluid-dot-5.1.pdf" },
  { name: "UNITED ENGINE FLUSH", category: "Гидроочищенное", viscosities: [], approvals: ["БЕЗ РАСТВОРИТЕЛЯ"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-engine-flush-no-solvent.pdf" },
  { name: "UNITED GLYCOL COOLANT", category: "Гидроочищенное", viscosities: [], approvals: ["-6° C", "ЗАЩИТА РАДИАТОРА"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1710813525_united-glycol-coolant-9925.pdf" },
  { name: "UNITED GLYCOL BRAKE FLUID DOT 4", category: "Гидроочищенное", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1708418362_united-glycol-brake-fluid-dot-4.pdf" },
  { name: "UNITED ONE 0W-40", category: "Другое", viscosities: [], approvals: ["API SQ", "ACEA A3/B4"], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-one.pdf" },
  { name: "UNITED GX PLUS 5W-40", category: "Другое", viscosities: ["10W-40", "5W-40"], approvals: ["5W-40", "API SP"], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-gx-plus-41635178.pdf" },
  { name: "UNITED XTG-PLUS", category: "Другое", viscosities: ["10W-40", "15W-50"], approvals: ["API SP", "API SN/CF"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-xtg-plus.pdf" },
  { name: "UNITED GOLD VX", category: "Другое", viscosities: ["5W-30"], approvals: ["API SN", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-gold-vx-5045075122rev2.pdf" },
  { name: "UNITED ONE", category: "Другое", viscosities: ["0W-40"], approvals: ["API SP", "ACEA A3/B4"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-one-5176rev0-1.pdf" },
  { name: "UNITED MAX PROTECTION", category: "Другое", viscosities: [], approvals: ["API SL", "ACEA A5/B5"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-max-protection-5176rev0-1.pdf" },
  { name: "UNITED ALLINONE TRACTOR OIL", category: "Другое", viscosities: ["10W-30", "15W-40", "5W-30"], approvals: ["API CG-4", "ACEA E3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1456734066_united-allinone-tractor-oil.pdf" },
  { name: "UNITED DH-2", category: "Другое", viscosities: ["10W-30", "15W-40"], approvals: ["JASO DH"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1456734207_united-dh-2.pdf" },
  { name: "UNITED HYDRO VESTA CIRCULATING OIL", category: "Другое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-hydro-vesta-circulating-oil-9288rev0.pdf" },
  { name: "UNITED CHAIN AND BAR OIL", category: "Другое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462236488_united-chain-and-bar-oil.pdf" },
  { name: "SILVER ARROW X3000 OIL TREATMENT", category: "Другое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/silver-arrow-x3000-oil-treatment-3.pdf" },
  { name: "UNITED ENGINE FLUSH FLUID", category: "Другое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-engine-flush-9286rev1.pdf" },
  { name: "SILVER ARROW ENGINE FLUSH", category: "Другое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/silver-arrow-engine-flush-9286rev1.pdf" },
  { name: "SILVER ARROW INJECTOR CLEANER (DIESEL)", category: "Другое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709693889_silver-arrow-injector-cleaner-diesel.pdf" },
  { name: "UNITED HYDRO 600 PLUS", category: "Масло для дизельных двигателей", viscosities: ["10W-30", "10W-40", "15W-40"], approvals: ["API CI-4/SL", "ACEA E7"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-hydro-600-plus-shpd-1-1.pdf" },
  { name: "UNITED HYDRO 800 PLUS", category: "Масло для дизельных двигателей", viscosities: [], approvals: ["API CJ-4/SN", "ACEA E7/E9"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-hydro-800-plus.pdf" },
  { name: "UNITED FISHING OIL", category: "Масло для дизельных двигателей", viscosities: [], approvals: ["API CF-4/SG"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-fishing-oil-4160rev0.pdf" },
  { name: "UNITED SYN EPSILON", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-syn-epsilon-heat-transfer-oil-1.pdf" },
  { name: "UNITED UNIMAR TBN 5", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462243070_united-unimar-tbn-5.pdf" },
  { name: "UNITED UNIMAR TBN 8", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462243044_united-unimar-tbn-8.pdf" },
  { name: "UNITED UNIMAR TBN 12", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462243016_united-unimar-tbn-12.pdf" },
  { name: "UNITED UNIMAR TBN 15", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462242989_united-unimar-tbn-15.pdf" },
  { name: "UNITED UNIMAR TBN 20", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462242955_united-unimar-tbn-20.pdf" },
  { name: "UNITED UNIMAR TBN 30", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462242924_united-unimar-tbn-30.pdf" },
  { name: "UNITED UNIMAR TBN 40", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1578553298_united-unimar-tbn-40-mdcl.pdf" },
  { name: "UNITED UNIMAR TBN 70", category: "Морские и железнодорожные смазки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1462242784_united-unimar-tbn-70.pdf" },
  { name: "UNITED DURASYN DX-1", category: "Моторное масло для легковых автомобилей", viscosities: ["0W-20"], approvals: ["API SP", "ILSAC GF-6"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-durasyn-dx-1-rev0-2.pdf" },
  { name: "UNITED GOLD VX 0W-20", category: "Моторное масло для легковых автомобилей", viscosities: ["0W-20"], approvals: ["API SP-RC", "ACEA C5/C6"], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-gold-vx-5085095126rev0.pdf" },
  { name: "UNITED CLASSIC KING", category: "Моторное масло для легковых автомобилей", viscosities: ["5W-40"], approvals: ["API SQ", "ACEA A3/B4"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-classic-king.pdf" },
  { name: "UNITED MTA ULTRA 4T", category: "Мотоцикл / подвесной мотор", viscosities: ["10W-40"], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mta-ultra-4t-6120.pdf" },
  { name: "UNITED ACTIVE MCO 2T", category: "Мотоцикл / подвесной мотор", viscosities: [], approvals: ["зелёный", "ароматизированный"], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-active-mco-2t.pdf" },
  { name: "UNITED MTB RACING SCOOTER", category: "Мотоцикл / подвесной мотор", viscosities: ["10W-30", "10W-40"], approvals: ["API SP", "JASO MB"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1609983640_united-mtb-scooter.pdf" },
  { name: "UNITED MTB SCOOTER", category: "Мотоцикл / подвесной мотор", viscosities: ["10W-30", "10W-40"], approvals: ["API SL", "JASO MB"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1609984003_united-mtb-scooter-api-sl.pdf" },
  { name: "UNITED MTX ULTIMATE 4T", category: "Мотоцикл / подвесной мотор", viscosities: ["10W-40", "10W-60", "15W-50"], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mtx-ultimate-6120rev3.pdf" },
  { name: "UNITED SUPER RACING 4T", category: "Мотоцикл / подвесной мотор", viscosities: ["10W-30", "10W-40", "15W-40", "20W-40", "20W-50"], approvals: ["API SL", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1683792577_united-mx-super-4t-api-sl-ua4117.pdf" },
  { name: "UNITED MX RACING 2T", category: "Мотоцикл / подвесной мотор", viscosities: [], approvals: ["API TC", "JASO FC"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mx-racing-2t.pdf" },
  { name: "UNITED MTX ULTIMATE", category: "Мотоцикл / подвесной мотор", viscosities: [], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mtx-ultimate.pdf" },
  { name: "UNITED ECO-ELITE", category: "Полностью синтетическое", viscosities: ["0W-16", "0W-20", "0W-30", "10W-30", "5W-20", "5W-30"], approvals: ["API SQ-RC", "ILSAC GF-7A"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-eco-elite-5157rev0.pdf" },
  { name: "UNITED ECO-ELITE LONG LIFE", category: "Полностью синтетическое", viscosities: ["0W-20", "0W-30"], approvals: ["API SQ-RC", "ILSAC GF-7A"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-eco-elite-long-life-5157rev1.pdf" },
  { name: "UNITED ES PRIME", category: "Полностью синтетическое", viscosities: ["0W-30", "5W-30", "5W-40"], approvals: ["API SQ", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-es-prime.pdf" },
  { name: "UNITED GOLD", category: "Полностью синтетическое", viscosities: ["5W-30", "5W-40", "5W-50"], approvals: ["API SP", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-gold-5170rev2.pdf" },
  { name: "UNITED GX", category: "Полностью синтетическое", viscosities: ["10W-40", "5W-40", "5W-50"], approvals: ["API SP"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1711077140_united-gx.pdf" },
  { name: "UNITED LEGACY", category: "Полностью синтетическое", viscosities: [], approvals: ["API SQ", "ACEA A3/B4"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-legacy.pdf" },
  { name: "UNITED MS PRIME", category: "Полностью синтетическое", viscosities: ["0W-20"], approvals: ["API SQ", "ACEA C5"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-ms-prime.pdf" },
  { name: "UNITED PLATINUM XTREME", category: "Полностью синтетическое", viscosities: ["5W-30", "5W-40"], approvals: ["API CK-4", "ACEA E7/E9"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709704008_united-platinum-xtreme-5143.pdf" },
  { name: "UNITED TITANIUM EURO", category: "Полностью синтетическое", viscosities: [], approvals: ["API CK-4", "ACEA E8/E11"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-titanium-euro.pdf" },
  { name: "UNITED PLATINUM EURO", category: "Полностью синтетическое", viscosities: ["10W-40", "5W-30"], approvals: ["API CK-4", "ACEA E8/E11"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-platinum-euro-4144rev3.pdf" },
  { name: "UNITED PLATINUM DRIVE", category: "Полностью синтетическое", viscosities: [], approvals: ["API CF", "ACEA E4/E7"], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-platinum-drive.pdf" },
  { name: "UNITED DL1", category: "Полностью синтетическое", viscosities: [], approvals: ["JASO DL-1"], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-dl1.pdf" },
  { name: "UNITED MT ULTIMATE", category: "Полностью синтетическое", viscosities: [], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mt-ultimate.pdf" },
  { name: "UNITED MX RACING 4T", category: "Полностью синтетическое", viscosities: ["10W-30", "10W-40", "5W-40", "5W-50"], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mx-racing-4t-6120.pdf" },
  { name: "UNITED ATF 9HP", category: "Полностью синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-9hp.pdf" },
  { name: "UNITED LSD UNIGEAR FE", category: "Полностью синтетическое", viscosities: ["75W-14", "75W-85", "75W-90", "80W-90"], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-lsd-unigear-fe-4410rev3.pdf" },
  { name: "UNITED ATF 9HP LONG LIFE", category: "Полностью синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-9hp-long-life-5392rev0.pdf" },
  { name: "UNITED H-PSF", category: "Полностью синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1591699715_united-h-psf.pdf" },
  { name: "UNITED ATF MV 99", category: "Полностью синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-mv-99-6812rev0.pdf" },
  { name: "UNITED ATF MULTI", category: "Полностью синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-multi.pdf" },
  { name: "UNITED ATF MV 88", category: "Полностью синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-mv-88.pdf" },
  { name: "UNITED ULTRAGEAR", category: "Полностью синтетическое", viscosities: ["75W-80", "75W-90"], approvals: ["API GL-5 / MT-1"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-ultragear-6415rev0.pdf" },
  { name: "UNITED ATF MV 66", category: "Полностью синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-mv-66-rev5.pdf" },
  { name: "UNITED ECO-FLOW", category: "Премиум", viscosities: [], approvals: ["API SQ-RC", "JASO GLV-1"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-eco-flow.pdf" },
  { name: "UNITED ECO-GNOSIS", category: "Премиум", viscosities: ["0W-20"], approvals: ["API SP", "ACEA C5/C6"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-eco-gnosis5170rev3.pdf" },
  { name: "UNITED ECO-RITTER", category: "Премиум", viscosities: ["0W-30"], approvals: ["API SP", "ACEA C2/C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-eco-ritter-rev1upcoming.pdf" },
  { name: "UNITED F1 EXPERIENCE", category: "Премиум", viscosities: ["5W-30"], approvals: ["API SP", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-f1-experience-5170rev1.pdf" },
  { name: "UNITED GD 2", category: "Премиум", viscosities: ["5W-50"], approvals: ["API SP", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1655709091_united-gd-2-ua5170.pdf" },
  { name: "UNITED GD1", category: "Премиум", viscosities: ["5W-40"], approvals: ["API SP", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-gd1-5170.pdf" },
  { name: "UNITED GX RACING", category: "Премиум", viscosities: [], approvals: ["API SP", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709705456_united-gx-racing.pdf" },
  { name: "UNITED LX PRESTIGE", category: "Премиум", viscosities: ["5W-50"], approvals: ["API SN", "ACEA A3/B4"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1456709517_united-lx-prestige.pdf" },
  { name: "UNITED MTA RACING 4T", category: "Премиум", viscosities: ["10W-40", "5W-40"], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mta-racing-4t-api-sp.pdf" },
  { name: "UNITED MTA SUPER 4T", category: "Премиум", viscosities: ["10W-30", "10W-40", "15W-40", "20W-40", "20W-50"], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mta-super-4t.pdf" },
  { name: "UNITED M1 PREMIUM", category: "Премиум", viscosities: ["10W-40"], approvals: ["API SN", "JASO MA"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1614216964_united-m1-premium.pdf" },
  { name: "UNITED MWF SLIDEWAY OIL NT", category: "Прочее", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mwf-slideway-oil-nt.pdf" },
  { name: "UNITED ECO-ELITE PLUS", category: "Синтетическое", viscosities: ["0W-20", "10W-30", "5W-20", "5W-30"], approvals: ["API SQ-RC", "ILSAC GF-7A"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-eco-elite-plus-5157rev0.pdf" },
  { name: "UNITED ES MAX", category: "Синтетическое", viscosities: ["5W-30"], approvals: ["API SQ", "ACEA C3"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-es-max-5173rev2.pdf" },
  { name: "UNITED GX PLUS", category: "Синтетическое", viscosities: ["10W-30", "5W-20", "5W-30"], approvals: ["API SP", "ILSAC GF-6"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1697706729_united-gx-plus-gf6-5178.pdf" },
  { name: "UNITED PLUS", category: "Синтетическое", viscosities: ["10W-30", "10W-40"], approvals: ["API SP", "ACEA A3/B4"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-plus.pdf" },
  { name: "UNITED HYDRO 600 PLUS (SHPD)", category: "Синтетическое", viscosities: [], approvals: ["API CI-4/SL", "ACEA E7"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-hydro-600-plus-shpd-1.pdf" },
  { name: "UNITED ECO-MAX PLUS", category: "Синтетическое", viscosities: ["10W-40", "15W-40"], approvals: ["API CK-4/SN", "ACEA E7/E9"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709703549_united-eco-max-plus-5142rev1-1.pdf" },
  { name: "UNITED MX ULTRA 4T", category: "Синтетическое", viscosities: ["10W-30", "10W-40", "15W-40", "15W-50", "20W-50"], approvals: ["API SP", "JASO MA2"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-mx-ultra-4t-api-sp-6120rev2.pdf" },
  { name: "UNITED ATF IIIH", category: "Синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709793962_united-atf.pdf" },
  { name: "UNITED ATF LT", category: "Синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-lt-4801.pdf" },
  { name: "UNITED ATF Z-1", category: "Синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-z-1-4807rev0.pdf" },
  { name: "UNITED ATF SP-III", category: "Синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709693605_united-atf-sp-iii-rev1-1-1.pdf" },
  { name: "UNITED ATF T-IV", category: "Синтетическое", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-atf-t-iv-4807rev0.pdf" },
  { name: "UNITED UNIGEAR S4", category: "Синтетическое", viscosities: [], approvals: ["API GL-4"], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-unigear-s4-synthetic-9413rev0.pdf" },
  { name: "UNITED UX250", category: "Смазка", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1697011265_united-ux250.pdf" },
  { name: "UNITED UC110", category: "Смазка", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-uc110-calcium-grease.pdf" },
  { name: "UNITED UNIGRIND S2", category: "Смазочно-охлаждающие жидкости для металлообработки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1718679423_united-unigrind-s2.pdf" },
  { name: "UNITED UNINET 88 CP", category: "Смазочно-охлаждающие жидкости для металлообработки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-uninet-88-cp.pdf" },
  { name: "UNITED UNIFORM SS 65", category: "Смазочно-охлаждающие жидкости для металлообработки", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-uniform-ss-65.pdf" },
  { name: "SILVER ARROW INJECTOR CLEANER (GASOLINE)", category: "Специализированное масло", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1709693995_silver-arrow-injector-cleaner-gasoline-1.pdf" },
  { name: "UNITED GLYCOL BRAKE FLUID DOT 4 LV", category: "Специализированное масло", viscosities: [], approvals: ["ISO 4925-2020"], datasheet: "https://united-oil.kz/wp-content/uploads/2026/06/united-glycol-brake-fluid-dot-4-lv.pdf" },
  { name: "UNITED GLYCOL BRAKE FLUID DOT 3", category: "Специализированное масло", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1708415609_united-glycol-brake-fluid-dot-3.pdf" },
  { name: "UNITED ATF WS", category: "Трансмиссионная жидкость", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1515053959_united-atf-ws-1-1.pdf" },
  { name: "UNITED CVTF NS-3", category: "Трансмиссионная жидкость", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-cvtf-ns-3-5800rev3.pdf" },
  { name: "UNITED CVTF NS-2", category: "Трансмиссионная жидкость", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/1719986766_united-cvtf-ns-2-5800rev2.pdf" },
  { name: "UNITED CVTF LINEARTRONICS", category: "Трансмиссионная жидкость", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-cvtf-lineartronic-5800rev2-1.pdf" },
  { name: "UNITED CVTF 100", category: "Трансмиссионная жидкость", viscosities: [], approvals: [], datasheet: "https://united-oil.kz/wp-content/uploads/2025/12/united-cvtf-100.pdf" },
];

/** Ключ для сопоставления: убираем слово United и класс вязкости из названия. */
function catalogKey(value: string): string {
  return value
    .replace(/united\s*oil|united/gi, " ")
    .replace(/\d{1,2}w-?\d{2}/gi, " ")
    .replace(/[^a-zA-Z0-9]+/g, "")
    .toLowerCase();
}

/**
 * Находит позицию производителя по названию товара со склада.
 *
 * Названия в прайсе и на сайте расходятся: «United Oil GX PLUS 5w-30» против
 * «UNITED GX PLUS 5W-40». Сопоставляем по основе имени, без вязкости — класс
 * у одной линейки бывает разный, а допуски общие.
 */
export function findUnitedOilProduct(productName: string): UnitedOilProduct | null {
  const key = catalogKey(productName);
  if (key.length < 3) return null;
  const exact = UNITED_OIL_CATALOG.find((item) => catalogKey(item.name) === key);
  if (exact) return exact;
  return UNITED_OIL_CATALOG.find((item) => {
    const itemKey = catalogKey(item.name);
    return itemKey.length >= 4 && (key.includes(itemKey) || itemKey.includes(key));
  }) ?? null;
}

/**
 * Дополняет допуски товара тем, что публикует производитель.
 *
 * Своё не затираем: в прайсе бывают допуски, которых нет на сайте, — их пишет
 * поставщик по паспорту партии.
 */
export function enrichWithUnitedOil(product: CatalogOilProduct): CatalogOilProduct & { datasheet?: string } {
  const found = findUnitedOilProduct(product.name);
  if (!found) return product;
  const own = String(product.approvals ?? "")
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
  const ownUpper = own.map((item) => item.toUpperCase());
  const added = found.approvals.filter((item) => {
    const value = item.toUpperCase();
    return !ownUpper.some((existing) => existing.includes(value) || value.includes(existing));
  });
  if (!added.length && !found.datasheet) return product;
  return {
    ...product,
    approvals: [...own, ...added].join("; "),
    datasheet: found.datasheet || undefined,
  };
}
