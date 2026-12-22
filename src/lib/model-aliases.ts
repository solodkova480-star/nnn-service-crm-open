/**
 * Одна и та же машина под разными именами.
 *
 * Каталоги запчастей публикуют модель под экспортным именем, а в техпаспорте
 * Казахстана стоит то, которое написано на самой машине. Hyundai Grandeur в
 * TecDoc лежит как AZERA, Kia Cerato — как FORTE, Hyundai Solaris — как ACCENT.
 * Из-за этого поиск по имени из техпаспорта возвращал пустоту, и менеджер делал
 * вывод, что машины в базе нет: по запросу «Grandeur» он видел только старые
 * поколения TG и HG, а нужного IG (2016+) не находил вовсе — тот опубликован
 * как «AZERA (IG)».
 *
 * Здесь имена связаны в группы. Правило наполнения: только подтверждённые
 * соответствия одной и той же машины, с указанием поколений — иначе синоним
 * склеит разные модели (K3 в Корее это Cerato, а глобальный K3 с 2023 года —
 * другая машина классом ниже, и масло у них разное).
 */

import { resolveBrand } from "./brand-registry.ts";
import { chinaGlobalSiblings } from "./china-market-models.ts";

/**
 * Марка — к канону реестра: «УАЗ» → «UAZ», «Мерседес» → «Mercedes-Benz»,
 * «Лада» → «Lada». Группы синонимов и правила индекса записаны латиницей, и
 * кириллическая марка (подбор передаёт в каталог марку как есть) их не
 * находила: «УАЗ 3909» оставался без «452», «Мерседес E 200» — без «E-CLASS».
 */
const canonicalMake = (make: string) => resolveBrand(make)?.make ?? make;

export type ModelAliasGroup = {
  make: string;
  /** Все имена одной машины: первое — то, что чаще пишут в техпаспорте КЗ. */
  names: string[];
  /**
   * Имена, под которыми машину держат каталоги (TecDoc, справочники масла),
   * когда names — только внутрирыночные (JDM). Группа с exportNames работает
   * в одну сторону: Vitz → Yaris, но не Yaris → Vitz — у экспортного имени
   * своих синонимов не появляется, и подбор Camry не тянет Gracia и Scepter.
   */
  exportNames?: string[];
  /** Поколения и рынки — чтобы синоним не склеил разные машины. */
  note: string;
};

export const MODEL_ALIASES: ModelAliasGroup[] = [
  { make: "Hyundai", names: ["Grandeur", "Azera"], note: "Azera — экспортное имя во всех поколениях: XG, TG, HG, IG. Именно так модель публикует TecDoc." },
  { make: "Hyundai", names: ["Elantra", "Avante"], note: "Avante — имя в Корее для всех поколений (XD, HD, MD, AD, CN7)." },
  { make: "Hyundai", names: ["Solaris", "Accent", "Verna"], note: "Один кузов RB (2010–2017) и HCR (2017+): Solaris — для рынка России, Accent — экспорт и Казахстан, Verna — Китай и Индия." },
  { make: "Hyundai", names: ["Tucson", "ix35"], note: "ix35 — ТОЛЬКО поколение LM 2009–2015 (в Корее Tucson ix). Более ранний JM и более поздние TL/NX4 везде называются Tucson." },
  { make: "Hyundai", names: ["Creta", "ix25", "Cantus"], note: "ix25 — китайское имя (Beijing Hyundai), Cantus — отдельные рынки. Кузова GS (2014–2020) и SU2 (2020+)." },
  { make: "Hyundai", names: ["Starex", "Grand Starex", "H-1", "H1", "iLoad", "iMax", "H300"], note: "H-1 — основное экспортное имя, Starex — Корея, iLoad и iMax — Австралия. Кузова A1 и TQ." },
  { make: "Hyundai", names: ["Porter", "H-100", "H100"], note: "H-100 — экспортное имя лёгкого грузовика, Porter II — имя в Корее. Кузов HR." },
  { make: "Hyundai", names: ["Sonata", "i45"], note: "i45 — только поколение YF (2009–2014) для Австралии и Новой Зеландии." },
  { make: "Hyundai", names: ["Genesis", "G80", "Genesis G80"], note: "Кузов BH (2008–2013) и DH (2013–2016) продавались как Hyundai Genesis; с 2016 та же машина DH называется Genesis G80." },
  { make: "Hyundai", names: ["Equus", "Centennial", "G90", "Genesis G90", "EQ900"], note: "Equus VI (2009–2015) и его экспортное имя Centennial — предшественники Genesis G90 (в Корее EQ900, кузов HI)." },
  { make: "Kia", names: ["Cerato", "Forte", "K3"], note: "Cerato — экспорт и Казахстан, Forte — Северная Америка, K3 — Корея с 2012 (кузова YD и BD). ВНИМАНИЕ: глобальный K3 с 2023 года — другая машина классом ниже, синоним на неё не распространяется." },
  { make: "Kia", names: ["K5", "Optima", "Magentis", "Lotze"], note: "Optima — экспортное имя до 2021, Magentis — Европа и Канада (MS/GD/MG), Lotze — Корея 2005–2010. Кузова TF, JF, DL3." },
  { make: "Kia", names: ["Rio", "Pride", "K2"], note: "Pride — имя в Корее (кузова JB и UB), K2 — Китай (Dongfeng Yueda Kia)." },
  { make: "Kia", names: ["Picanto", "Morning"], note: "Morning — имя в Корее. Кузова SA, TA, JA." },
  { make: "Kia", names: ["Carnival", "Sedona", "Grand Carnival"], note: "Sedona — Северная Америка и Европа до 2021, Carnival — Корея, СНГ, Казахстан. Кузова GQ, VQ, YP, KA4." },
  { make: "Kia", names: ["Mohave", "Borrego"], note: "Borrego — Северная Америка (модельные годы 2009–2011), Mohave — Корея, СНГ, Казахстан. Кузов HM." },
  { make: "Kia", names: ["Seltos", "KX3"], note: "KX3 — китайское имя поколения SP2." },
  { make: "Kia", names: ["Sorento", "Sorento R", "Sorento Prime"], note: "Sorento R и Sorento Prime — корейские имена кузовов XM и UM; на экспорте оба называются Sorento." },
  { make: "Kia", names: ["Sportage", "Sportage R"], note: "Sportage R — корейское имя кузова SL (на экспорте Sportage)." },
  // Китайские внутрирыночные имена мировых марок — та же машина, что в TecDoc
  // под глобальным именем (кузов и платформа те же; моторы проверяет подбор
  // по объёму/мощности, а китайские коды Toyota сводятся к глобальным в
  // engine-code-siblings.ts). Источники: Wikipedia EN/ZH и официальные сайты
  // СП, проверено 16.09.2026. Модели только для КНР (Lavida, Bora China,
  // Mistra, Lannia, Monza, KX3 1-го пок.) сюда не входят — брата у них нет.
  { make: "Kia", names: ["KX5", "Sportage"], note: "KX5 — Dongfeng Yueda Kia, кузов QL (2016–2021), тот же Sportage IV со своими бамперами. Не путать с китайским «Sportage/智跑» NP (база ix35 China) — это другая машина." },
  { make: "Hyundai", names: ["Elantra", "Lingdong", "Elantra Lingdong", "Yilante"], note: "Lingdong (领动) — Elantra AD в Китае; 伊兰特 (Yilante) — Elantra CN7 в Китае. Кузов тот же." },
  { make: "Hyundai", names: ["Tucson", "Tucson L", "Tusheng"], note: "Tucson L (途胜L) — китайская Tucson NX4 с удлинённой базой; фильтры двигателя определяет мотор (в КНР — 1.5 T-GDi G4FS)." },
  { make: "Toyota", names: ["RAV4", "RAV 4", "Wildlander"], note: "Wildlander (威兰达, GAC Toyota) — RAV4 XA50 с другим передком; платформа GA-K, те же семейства моторов (M20C ≈ M20A, A25C/A25D ≈ A25A)." },
  { make: "Toyota", names: ["Corolla Cross", "Frontlander"], note: "Frontlander (锋兰达, GAC Toyota) — Corolla Cross; GA-C, 2.0 M20C-FKS ≈ M20A-FKS." },
  { make: "Toyota", names: ["Corolla", "Levin"], note: "Levin (雷凌, GAC Toyota) — седан Corolla E210 в стиле Sporty; GA-C. Levin GT / Allion (亚洲狮) — удлинённый E210, брата LWB у TecDoc нет." },
  { make: "Toyota", names: ["C-HR", "CHR", "Izoa"], note: "Izoa (奕泽, FAW Toyota) — C-HR первого поколения AX10 с другой решёткой." },
  { make: "Toyota", names: ["Harrier", "Venza"], note: "Venza (威飒, GAC Toyota) и Harrier (凌放, FAW) — кузов XU80, тот же Harrier/Venza XU80 других рынков." },
  { make: "Toyota", names: ["Highlander", "Crown Kluger"], note: "Crown Kluger (皇冠陆放, FAW Toyota) — Highlander XU70 в версии XSE; китайский Highlander (汉兰达) — тот же XU70." },
  { make: "Honda", names: ["CR-V", "CRV", "Breeze"], note: "Breeze (皓影, GAC Honda) — CR-V RW (2019–2023) и RS (2023+) с другим передком; моторы L15BE/LFA1/LFB1 те же." },
  { make: "Honda", names: ["Accord", "Inspire"], note: "Inspire (英仕派, Dongfeng Honda) — Accord CV (10-е пок.) и CY (11-е) с другим передком. Не путать с Honda Inspire UA1–UC1 (Япония, 1990–2000-е) — там своя запись." },
  { make: "Honda", names: ["HR-V", "HRV", "Vezel", "XR-V"], note: "XR-V (Dongfeng Honda) — HR-V/Vezel: 1-е пок. RU (свои двери и передок, моторы общие), 2-е пок. RV (2023+) — HR-V RS Юго-Восточной Азии." },
  { make: "Nissan", names: ["Sentra", "Sylphy", "Pulsar"], note: "Sylphy (轩逸) — Sentra: B17 (2012–2019) и B18 (2019+, CMF-CD); Pulsar B17 — Австралия. Sylphy G11 (2006–2018, 轩逸经典) — Bluebird Sylphy / Almera G15 родня." },
  { make: "Nissan", names: ["Tiida", "Pulsar"], note: "Tiida (骐达) C12/C13 — Pulsar C12/C13 (Таиланд/Европа), перебейдж хэтчбека." },
  { make: "Volkswagen", names: ["Jetta", "Sagitar", "Suteng"], note: "Sagitar (速腾, FAW-VW) — Jetta: 2-е пок. = Jetta A6 (PQ35), 3-е пок. = Jetta A7 (MQB A1, удлинённая база, те же моторы EA211)." },
  { make: "Volkswagen", names: ["Taos", "Tharu", "Tuyue"], note: "Tharu (途岳, SAIC-VW) — Taos Америк (MQB A1, 1.4 TSI EA211). Российский Taos — короче, на базе Karoq; фильтры по мотору." },
  { make: "Volkswagen", names: ["Atlas", "Teramont", "Teramont X", "Atlas Cross Sport"], note: "Teramont (途昂, SAIC-VW) — Atlas США; Teramont X — Atlas Cross Sport. 2.0 TSI EA888; в КНР ещё 2.5 VR6 EA390, в США — 3.6 VR6." },
  { make: "Volkswagen", names: ["Tiguan Allspace", "Tiguan L", "Tiguan X"], note: "Tiguan L (途观L, SAIC-VW) — Tiguan Allspace Mk2 LWB (BW2/BJ2); Tiguan X — купе на той же базе, только КНР." },
  { make: "Volkswagen", names: ["Passat", "Magotan", "Maiteng"], note: "Magotan (迈腾, FAW-VW) — Passat B6/B7 (2007–2016) и удлинённый B8 (2017+); SAIC-VW Passat 2019+ — родственная MQB LWB." },
  { make: "Buick", names: ["Envision", "Envision S", "Envision Plus", "Angkewei"], note: "Envision (昂科威, SAIC-GM): 1-е пок. D2XX (2014–2020) — тот же Envision США 2016–2020 (собирался в Китае); Envision S/Plus (E2XX) — Envision США 2021+." },
  { make: "Mazda", names: ["Mazda6", "Mazda 6", "Atenza"], note: "Atenza (阿特兹, FAW Mazda) — Mazda6 GJ (2014–2021); Skyactiv-G 2.0 PE-VPS / 2.5 PY-VPS." },
  { make: "Mazda", names: ["Mazda3", "Mazda 3", "Axela"], note: "Axela (昂克赛拉, Changan Mazda) — Mazda3 BM (2014–2019) и BP (2019+)." },
  { make: "Mitsubishi", names: ["Outlander", "Oulande"], note: "Outlander (欧蓝德, GAC Mitsubishi) — Outlander GF (3-е пок.) и GN (4-е пок., 1.5T 4B40) — тот же кузов." },
  // Китайские марки: имя в техпаспорте ↔ имя в каталоге (SCT/LYNX, 16.09.2026).
  { make: "Haval", names: ["Dargo", "Dagou", "Big Dog"], note: "Dargo (大狗) — в SCT опубликован как «DAGOU», в LYNX — Dargo." },
  { make: "Geely", names: ["Atlas", "Emgrand X7 Sport", "Boyue"], note: "Geely Atlas (MR6453, 2016–) — в SCT «EMGRAND X7 SPORT (MR6453)», в Китае Boyue (博越)." },
  { make: "JAC", names: ["T6", "Shuailing T6"], note: "JAC T6 — в SCT «SHUAILING T6» (帅铃)." },
  { make: "JAC", names: ["T8", "Shuailing T8"], note: "JAC T8 — в SCT «SHUAILING T8»." },
  { make: "Changan", names: ["UNI-K", "UNIK", "UNI K"], note: "UNI-K — модель Changan; в техпаспорте марку иногда пишут «UNI»." },
  { make: "Changan", names: ["UNI-T", "UNIT", "UNI T"], note: "UNI-T — модель Changan." },
  { make: "Changan", names: ["UNI-V", "UNIV", "UNI V"], note: "UNI-V — модель Changan." },
  // Японский внутренний рынок (JDM) 1990–2000-х. В техпаспорте КЗ стоит имя с
  // машины (Vitz, Fielder, Chariot), а TecDoc-каталоги (SCT, MANN, WIX) и
  // справочники масла знают ту же машину под экспортным именем. Правило то
  // же: только та же машина — тот же кузов и те же моторы; JDM-модели без
  // экспортного брата (Mark II, Crown, Probox, Noah…) сюда не входят — их
  // закрывают японские каталоги (JS Asakashi, JDA, AZUMI).
  // Источники: Toyota/Nissan/Honda/Mazda/Mitsubishi «Global Newsroom» и
  // каталоги TecDoc, проверено 17.09.2026.
  { make: "Mitsubishi", names: ["Pajero Jr", "Pajero JR"], exportNames: ["Pajero Junior"], note: "Pajero Junior (H57A, 1995–1998, 1.1 4A31) — в техпаспорте сокращают до «PAJERO JR»; в SCT «PAJERO JUNIOR I». Не путать с Pajero (V2/V4) и Pajero Mini (H5_A)." },
  { make: "Mitsubishi", names: ["Pajero iO", "Pajero IO"], exportNames: ["Pajero Pinin"], note: "Pajero iO (H6_W/H7_W, 1998–2007) — в Европе Pajero Pinin, тот же кузов и моторы 4G93/4G94." },
  { make: "Mitsubishi", names: ["Chariot"], exportNames: ["Space Wagon"], note: "Chariot (D0_ 1983–1991, N3_W/N4_W 1991–1997) — экспортное имя Space Wagon. Chariot Grandis (N8_W/N9_W, 1997–2003) — Space Wagon III, отдельная группа ниже." },
  { make: "Mitsubishi", names: ["Chariot Grandis"], exportNames: ["Space Wagon"], note: "Chariot Grandis (N8_W/N9_W, 1997–2003, 2.4 4G64) — Space Wagon III (N9_W/N8_W) в Европе." },
  { make: "Mitsubishi", names: ["RVR"], exportNames: ["Space Runner"], note: "RVR (N1_W/N2_W 1991–1997, N6_W 1997–2002) — Space Runner в Европе. RVR с 2010 года (GA_W) — это ASX, отдельная группа." },
  { make: "Mitsubishi", names: ["RVR"], exportNames: ["ASX"], note: "RVR третьего поколения (GA_W, 2010+) — экспортное имя ASX (в Северной Америке Outlander Sport)." },
  { make: "Mitsubishi", names: ["Diamante"], exportNames: ["Sigma"], note: "Diamante первого поколения (F1_A/F2_A, 1990–1996) — в Европе Sigma; универсал F0_W — Sigma Station Wagon. Второе поколение Diamante (F3_A, 1995–2005) в Европу не поставлялось." },
  { make: "Mitsubishi", names: ["Legnum"], exportNames: ["Galant Estate", "Galant"], note: "Legnum (EA_W/EC_W, 1996–2002) — универсал Galant VIII, в TecDoc «GALANT VIII Estate (EA_, EC_)». Моторы 4G93/4G64/6A13 общие с седаном." },
  { make: "Mitsubishi", names: ["Airtrek"], exportNames: ["Outlander"], note: "Airtrek (CU_W, 2001–2008) — Outlander первого поколения; тот же кузов CU, моторы 4G63/4G64/4G69." },
  { make: "Mitsubishi", names: ["Lancer Cedia"], exportNames: ["Lancer"], note: "Lancer Cedia (CS_A, 2000–2003) — Lancer VII (CS) для Японии; тот же кузов CS_A/CS_W." },
  { make: "Mitsubishi", names: ["Libero"], exportNames: ["Lancer Station Wagon", "Lancer"], note: "Libero (CB_W/CD_W, 1992–2000) — универсал Lancer V, в TecDoc «LANCER V Station Wagon (CB_W, CD_W)»." },
  { make: "Mitsubishi", names: ["Delica", "Delica Space Gear"], exportNames: ["Delica / Space Gear", "Space Gear", "L400"], note: "Delica Space Gear (PD_W/PE_W, 1994–2007) — в Европе Space Gear / L400; в SCT «DELICA / SPACE GEAR»." },
  { make: "Toyota", names: ["Vitz"], exportNames: ["Yaris"], note: "Vitz — японское имя Yaris во всех трёх поколениях: XP10 (SCP10/NCP10, 1999–2005), XP90 (KSP90/NCP91/SCP90, 2005–2011), XP130 (KSP130/NSP130, 2010–2019). Моторы 1SZ/2SZ/1NZ/1KR общие." },
  { make: "Toyota", names: ["Platz"], exportNames: ["Yaris Saloon", "Echo", "Yaris"], note: "Platz (SCP11/NCP12/NCP16, 1999–2005) — седан Yaris/Echo первого поколения, в TecDoc «YARIS Saloon (_P1_)»/«ECHO»." },
  { make: "Toyota", names: ["Funcargo"], exportNames: ["Yaris Verso"], note: "Funcargo (NCP20/NCP21/NCP25, 1999–2005) — в Европе Yaris Verso (_P2_), моторы 1NZ-FE/2NZ-FE." },
  { make: "Toyota", names: ["Ractis"], exportNames: ["Verso-S", "Verso S"], note: "Ractis второго поколения (NCP120/NSP120, 2010–2016) — Verso-S в Европе. Первый Ractis (NCP100, 2005–2010) экспортного брата не имел." },
  { make: "Toyota", names: ["ist"], exportNames: ["Urban Cruiser"], note: "ist второго поколения (NCP110/NCP115/ZSP110, 2007–2016) — Urban Cruiser в Европе (1.33 1NR-FE, 1.4 D-4D 1ND-TV) и Scion xD в США. Первый ist (NCP60, 2002–2007) — Scion xA." },
  { make: "Toyota", names: ["Ipsum"], exportNames: ["Picnic", "Avensis Verso"], note: "Ipsum SXM10/SXM15 (1996–2001, 3S-FE) — Picnic (_XM10_) в Европе; Ipsum ACM21/ACM26 (2001–2009, 2AZ-FE) — Avensis Verso (_M2_). Gaia — отдельная JDM-машина, сюда не входит." },
  { make: "Toyota", names: ["Caldina"], exportNames: ["Carina E Station Wagon", "Carina E", "Avensis Estate", "Avensis"], note: "Caldina T19_ (1992–1997, 4A-FE/7A-FE/3S-FE) — универсал Carina E (_T19_); Caldina T21_ (1997–2002) — Avensis Estate (_T22_) по платформе и моторам 3S-FE/7A-FE. Caldina T24_ (2002–2007) европейского брата не имеет (в TecDoc кузов T25 — другая машина)." },
  { make: "Toyota", names: ["Corona", "Corona Premio"], exportNames: ["Carina E", "Avensis"], note: "Corona T19_ (1992–1996) — Carina E (_T19_) для Европы: тот же кузов и моторы 4A-FE/7A-FE/3S-FE/2C. Corona Premio T21_ (1996–2001) — платформа и моторы Avensis (_T22_)." },
  { make: "Toyota", names: ["Carina"], exportNames: ["Carina E"], note: "Carina T19_ (AT19_/ST19_, 1992–1996) — Carina E (_T19_): кузов и моторы общие. Carina T21_ (1996–2001) для Японии осталась под своим именем, брат — Avensis (_T22_) по платформе." },
  { make: "Toyota", names: ["Corolla Fielder", "Fielder"], exportNames: ["Corolla Estate", "Corolla Station Wagon"], note: "Corolla Fielder E12_ (NZE121G/ZZE122G, 2000–2006) — универсал Corolla IX, в TecDoc «COROLLA Estate (_E12_)». Поколения E14_/E16_ (2006+) в Европу не поставлялись — по ним только японские каталоги." },
  { make: "Toyota", names: ["Corolla Runx", "Runx", "Allex"], exportNames: ["Corolla Hatchback", "Corolla Compact"], note: "Corolla Runx и Allex (NZE121/ZZE122/ZZE123, 2001–2006) — хэтчбек Corolla IX (_E12_) для Японии." },
  { make: "Toyota", names: ["Corolla Spacio", "Spacio"], exportNames: ["Corolla Verso"], note: "Corolla Spacio второго поколения (NZE121N/ZZE122N, 2001–2007) — Corolla Verso (_E12_) первого поколения. Spacio AE111N (1997–2001) европейского брата не имел." },
  { make: "Toyota", names: ["Sprinter"], exportNames: ["Corolla"], note: "Sprinter (E9_/E10_/E11_, 1987–2000) — брат Corolla с другой облицовкой: кузова AE91/AE100/AE110, моторы 4A-FE/5A-FE/7A-FE общие. Sprinter Marino и Trueno — отдельные кузова, сюда не входят." },
  { make: "Toyota", names: ["Sprinter Carib", "Carib"], exportNames: ["Corolla Estate", "Corolla Station Wagon"], note: "Sprinter Carib AE95 (1988–1995) и AE111G/AE114G/AE115G (1995–2002) — полноприводный универсал Corolla (E9_/E11_), в TecDoc «COROLLA Estate (_E11_)»/«COROLLA Compact (_E9_)»." },
  { make: "Toyota", names: ["Estima"], exportNames: ["Previa", "Tarago"], note: "Estima широкая (TCR10/TCR20 1990–2000, ACR30/MCR30 2000–2006) — Previa (_R1_, _R2_, _R3_) в Европе и Tarago в Австралии. Estima Lucida и Emina (узкие, 2.2 D 3C-T) — отдельные машины, сюда не входят." },
  { make: "Toyota", names: ["Kluger", "Kluger V"], exportNames: ["Highlander"], note: "Kluger (ACU2_/MCU2_, 2000–2007) — Highlander первого поколения для Японии и Австралии; те же 2AZ-FE и 1MZ-FE." },
  { make: "Toyota", names: ["Vanguard"], exportNames: ["RAV4", "RAV 4"], note: "Vanguard (ACA33W/GSA33W, 2007–2013) — удлинённый RAV4 третьего поколения (XA30) для Японии; моторы 2AZ-FE и 2GR-FE как у RAV4." },
  { make: "Toyota", names: ["Hilux Surf", "Surf"], exportNames: ["4Runner", "4 Runner"], note: "Hilux Surf (N130 1989–1995, N180 1995–2002, N210 2002–2009) — 4Runner для США; моторы 3RZ-FE/5VZ-FE/1KZ-TE/1GR-FE общие." },
  { make: "Toyota", names: ["Camry Gracia", "Gracia"], exportNames: ["Camry"], note: "Camry Gracia (SXV20/MCV21, 1996–2001) — Camry XV20 для Японии (в Японии «Camry» тогда был узкий V40)." },
  { make: "Toyota", names: ["Scepter"], exportNames: ["Camry"], note: "Scepter (SXV10/VCV10, 1992–1996) — широкая Camry XV10 для Японии; моторы 5S-FE и 3VZ-FE." },
  { make: "Toyota", names: ["Cynos"], exportNames: ["Paseo"], note: "Cynos (EL44/EL54, 1991–1999) — Paseo в Европе и США; моторы 5E-FE/4E-FE." },
  { make: "Toyota", names: ["Corsa", "Corolla II"], exportNames: ["Tercel"], note: "Corsa и Corolla II (EL4_/EL5_, 1990–1999) — хэтчбеки Tercel (_L4_/_L5_) для Японии; моторы 4E-FE/5E-FE." },
  { make: "Toyota", names: ["Passo"], exportNames: ["Sirion", "Boon"], note: "Passo (KGC10/QNC10 2004–2010, KGC30 2010–2016) — брат Daihatsu Boon = Daihatsu Sirion (M3_) в Европе; моторы 1KR-FE/K3-VE/3SZ-VE. Каталоги хранят машину как Daihatsu Sirion — при подборе искать и там." },
  { make: "Toyota", names: ["Rush"], exportNames: ["Terios"], note: "Rush (J200E/J210E, 2006–2016) — брат Daihatsu Be-go, в Европе Daihatsu Terios (J2_); 1.5 3SZ-VE." },
  { make: "Toyota", names: ["Cami"], exportNames: ["Terios"], note: "Cami (J100E/J102E, 1999–2005) — брат Daihatsu Terios первого поколения (J1_); 1.3 HC-EJ/K3-VE." },
  { make: "Toyota", names: ["Duet"], exportNames: ["Storia", "Sirion"], note: "Duet (M100A/M110A, 1998–2004) — брат Daihatsu Storia, в Европе Daihatsu Sirion (M1_); 1.0 EJ-DE/EJ-VE, 1.3 K3-VE." },
  { make: "Nissan", names: ["March"], exportNames: ["Micra"], note: "March — японское имя Micra во всех поколениях: K11 (1992–2002), K12 (2002–2010), K13 (2010–2016), K14 (2017+)." },
  { make: "Nissan", names: ["Cefiro"], exportNames: ["Maxima QX", "Maxima"], note: "Cefiro A32 (1994–1998) и A33 (1998–2003) — Maxima QX (A32/A33) в Европе; моторы VQ20DE/VQ25DE/VQ30DE. Cefiro A31 (1988–1994, RB20) экспортного брата не имел." },
  { make: "Nissan", names: ["Terrano"], exportNames: ["Pathfinder"], note: "Terrano R50 (1995–2002, VG33E/QD32) — Pathfinder R50 для США; Terrano WD21 (1986–1995) — Pathfinder WD21. Европейский Terrano II (R20, 1993–2006) — другая машина (Ford Maverick), в TecDoc под своим именем." },
  { make: "Nissan", names: ["Terrano Regulus", "Regulus"], exportNames: ["Pathfinder"], note: "Terrano Regulus (JR50, 1996–2002) — люксовая версия Terrano R50 = Pathfinder R50; VG33E, QD32ETi, ZD30." },
  { make: "Nissan", names: ["Safari"], exportNames: ["Patrol"], note: "Safari (Y60 1987–1997, Y61 1997–2007) — Patrol GR для экспорта; TD42/TB42/TB45/TB48/ZD30/RD28." },
  { make: "Nissan", names: ["Caravan"], exportNames: ["Urvan"], note: "Caravan (E24 1986–2001, E25 2001–2012) — Urvan для экспорта; моторы TD27/QD32/ZD30/KA24/KA20." },
  { make: "Nissan", names: ["Dualis"], exportNames: ["Qashqai"], note: "Dualis (J10, 2007–2014) — Qashqai первого поколения для Японии; MR20DE." },
  { make: "Nissan", names: ["Bluebird Sylphy", "Sylphy"], exportNames: ["Almera Classic", "Samsung SM3"], note: "Bluebird Sylphy G10 (2000–2005, QG15DE/QG18DE) — та же машина, что Renault Samsung SM3 и Almera Classic (B10, 2006–2012, для России и Казахстана). Sylphy G11 (2005–2012) и B17 (2012+) — отдельные группы (B17 = Sentra)." },
  { make: "Nissan", names: ["Datsun", "Datsun Pickup"], exportNames: ["Pick Up", "Pickup", "NP300"], note: "Datsun (D21 1985–1997, D22 1997–2012) — пикап Pick Up (D21/D22)/Navara/NP300 для экспорта; TD25/TD27/KA24E/KA24DE/YD25." },
  { make: "Honda", names: ["Fit"], exportNames: ["Jazz"], note: "Fit — имя Jazz в Японии, США и Китае: GD (2001–2008), GE (2007–2014), GK (2013–2020), GR (2020+). Fit Aria — седан City, отдельная группа." },
  { make: "Honda", names: ["Fit Aria"], exportNames: ["City"], note: "Fit Aria (GD6–GD9, 2002–2009) — седан City (GD) азиатского рынка; L13A/L15A." },
  { make: "Honda", names: ["Torneo"], exportNames: ["Accord"], note: "Torneo (CF3–CF5/CL1/CL3, 1997–2002) — брат седана Accord VI (CF/CH/CL) с другой облицовкой; F18B/F20B/F23A/H22A." },
  { make: "Honda", names: ["Accord Wagon"], exportNames: ["Accord Aerodeck", "Accord Tourer", "Accord"], note: "Accord Wagon CF6/CF7/CH9/CL2 (1997–2002) — Accord VI Aerodeck (CH) в Европе; Accord Wagon CM1–CM3 (2002–2008) — Accord VII Tourer (CM); F23A/H23A/K20A/K24A." },
  { make: "Honda", names: ["Domani"], exportNames: ["Civic"], note: "Domani MB3–MB5 (1997–2000) — пятидверный Civic VI (MB/MC) европейской сборки для Японии; D15B/D16A/B18B. Domani MA (1992–1997) — платформа Civic V (EG/EH), брат Rover 400 первого поколения." },
  { make: "Honda", names: ["Orthia"], exportNames: ["Civic Aerodeck", "Civic"], note: "Orthia (EL1–EL3, 1996–2002) — универсал на платформе Civic VI, в Европе Civic Aerodeck (MB8/MB9, 1998–2001); B18B/B20B/D16." },
  { make: "Mazda", names: ["Demio"], exportNames: ["Mazda2", "Mazda 2", "121"], note: "Demio DW (1996–2002) — Mazda 121 (DW) в Европе; Demio DY (2002–2007), DE (2007–2014), DJ (2014+) — Mazda2 тех же поколений." },
  { make: "Mazda", names: ["Familia"], exportNames: ["323", "Protege"], note: "Familia BG (1989–1994), BH (1994–1998), BJ (1998–2003) — Mazda 323 (BG/BA/BJ) в Европе, Protegé в США; B3/B5/B6/BP/ZL/ZM/FP/FS." },
  { make: "Mazda", names: ["Capella"], exportNames: ["626"], note: "Capella GD (1987–1992), GE (1991–1997, вкл. Cronos), GF/GW (1997–2002) — Mazda 626 (GD/GE/GF/GW) в Европе; FP/FS/KL/RF." },
  { make: "Mazda", names: ["Cronos"], exportNames: ["626"], note: "Cronos (GE, 1991–1996) — седан Mazda 626 (GE) для Японии; FP/FS/KF/KL." },
  { make: "Mazda", names: ["Lantis"], exportNames: ["323 F", "323F"], note: "Lantis (BA, 1993–1997) — Mazda 323 F (BA) в Европе; BP/KF." },
  { make: "Mazda", names: ["Millenia", "Eunos 800"], exportNames: ["Xedos 9", "Xedos9"], note: "Millenia (TA, 1993–2002) — Xedos 9 в Европе и Eunos 800 в Японии до 1997; KF/KL/KJ Miller." },
  { make: "Mazda", names: ["Eunos 500"], exportNames: ["Xedos 6", "Xedos6"], note: "Eunos 500 (CA, 1992–1999) — Xedos 6 в Европе; B6/KF." },
  { make: "Mazda", names: ["Roadster", "Eunos Roadster"], exportNames: ["MX-5", "MX5", "Miata"], note: "Roadster (NA 1989–1998, NB 1998–2005, NC 2005–2015, ND 2015+) — MX-5 в Европе, Miata в США." },
  { make: "Mazda", names: ["Bongo"], exportNames: ["E-Serie", "E Serie", "E2000", "E2200"], note: "Bongo SS/SE (1983–1999) и SK (1999–2020) — фургоны E-Serie (E2000/E2200) для экспорта; F8/FE/R2/RF/WL. Bongo Friendee — отдельная машина (Ford Freda)." },
  { make: "Subaru", names: ["Legacy B4", "Legacy Touring Wagon"], exportNames: ["Legacy"], note: "Legacy B4 (седан) и Legacy Touring Wagon — японские имена Legacy BD/BG (1993–1998), BE/BH (1998–2003), BL/BP (2003–2009), BM/BR (2009–2014)." },
  { make: "Subaru", names: ["Legacy Lancaster", "Lancaster"], exportNames: ["Outback"], note: "Legacy Lancaster (BG9 1995–1998, BH9/BHE 1998–2003) — Outback (BG/BH) для экспорта; EJ25/EZ30." },
  { make: "Subaru", names: ["Traviq"], exportNames: ["Zafira"], note: "Traviq (XM, 2001–2004) — Opel/Vauxhall Zafira A (T98) тайской сборки с моторами GM Z18XE/Z22SE; каталоги держат её как Opel Zafira A." },
  { make: "Suzuki", names: ["Escudo", "Grand Escudo"], exportNames: ["Vitara", "Grand Vitara"], note: "Escudo TA/TD (1988–1998) — Vitara (ET/TA); Escudo TD5_/TL52 (1997–2005) — Grand Vitara (FT/GT); Grand Escudo (TX92, 1998–2005) — Grand Vitara XL-7; Escudo TD54/TD94 (2005–2015) — Grand Vitara (JT); Escudo YE21S (2015+) — Vitara (LY)." },
  { make: "Suzuki", names: ["Cultus"], exportNames: ["Swift", "Baleno"], note: "Cultus SF (1988–1998) — Swift II (SF) в Европе; Cultus Crescent (GA/GB, 1995–2002) — Baleno (EG). Cultus с 2017 года (Пакистан) — Celerio, сюда не входит." },
  { make: "Suzuki", names: ["Aerio"], exportNames: ["Liana"], note: "Aerio (RA/RB/RC, 2001–2007) — Liana (ER/RH) в Европе; M15A/M18A." },
  { make: "Suzuki", names: ["Solio"], exportNames: ["Wagon R+", "Wagon R Plus", "Wagon R Wide"], note: "Solio MA34S/MA64S (2000–2010) — Wagon R+ (MM, 2000–2008) в Европе; M13A/M15A." },
  { make: "Suzuki", names: ["Landy"], exportNames: ["Serena"], note: "Suzuki Landy (SC25 2007–2010, SC26 2010–2016, SC27 2016–2022) — Nissan Serena C25/C26/C27 под маркой Suzuki; MR20DE/MR20DD. Каталоги держат её как Nissan Serena." },
  { make: "Daihatsu", names: ["Mira"], exportNames: ["Cuore", "Charade"], note: "Mira L2_ (1990–1994), L5_ (1994–1998), L7_ (1998–2002), L25_ (2002–2006) — Cuore (L2/L5/L7/L25) в Европе; EF-EL/EF-VE/EJ-VE. Charade — только для Mira 2011+ (Charade L27_ — это Cuore L27_)." },
  { make: "Daihatsu", names: ["Storia"], exportNames: ["Sirion"], note: "Storia (M100/M110, 1998–2004) — Sirion (M1_) в Европе; EJ-DE/EJ-VE/K3-VE. Брат Toyota Duet." },
  { make: "Daihatsu", names: ["Boon"], exportNames: ["Sirion"], note: "Boon (M300/M310, 2004–2010) — Sirion (M3_) в Европе; 1KR-FE/K3-VE. Брат Toyota Passo. Boon M600/M700 европейского брата не имеет." },
  { make: "Daihatsu", names: ["Be-go", "Bego"], exportNames: ["Terios"], note: "Be-go (J200/J210, 2006–2016) — Terios (J2_) в Европе; 3SZ-VE. Брат Toyota Rush." },
  { make: "Daihatsu", names: ["Pyzar"], exportNames: ["Gran Move", "Grand Move"], note: "Pyzar (G3_, 1996–2002) — Gran Move (G3) в Европе; HE-EG/HD-EP." },
  { make: "Daihatsu", names: ["Rocky"], exportNames: ["Feroza", "Sportrak"], note: "Rocky F300 (1989–2002) — Feroza (F300) в Европе и Sportrak в Британии; 1.6 HD-E." },
  { make: "Isuzu", names: ["Bighorn"], exportNames: ["Trooper"], note: "Bighorn (UBS, 1981–1991 и 1991–2002) — Trooper для экспорта (Opel Monterey в Европе); 4JG2/4JX1/6VD1/6VE1." },
  { make: "Isuzu", names: ["Mu", "Wizard"], exportNames: ["Amigo", "Rodeo"], note: "Mu (короткий) и Wizard (длинный, UES 1998–2004) — Amigo/Rodeo для США и Opel Frontera B в Европе; 4JX1/6VD1. Каталоги чаще держат их как Opel Frontera B." },
  { make: "Hyundai", names: ["Grace"], exportNames: ["H-100", "H100"], note: "Grace (1986–2004) — микроавтобус H-100 для экспорта; D4BA/D4BB/D4BF. Porter — грузовик той же серии, отдельная группа." },
  { make: "Hyundai", names: ["Lavita"], exportNames: ["Matrix"], note: "Lavita (FC, 2001–2010) — Matrix в Европе; G4ED/G4GB/D4FA." },
  { make: "Hyundai", names: ["Click", "TB"], exportNames: ["Getz"], note: "Click (TB, 2002–2011) — Getz в Европе и Казахстане; G4HD/G4HG/G4EE/G4ED." },
  { make: "Hyundai", names: ["Tiburon"], exportNames: ["Coupe", "Tuscani"], note: "Tiburon (RD 1996–2001, GK 2001–2008) — Coupe в Европе, Tuscani в Корее; G4GF/G4GC/G6BA." },
  { make: "Hyundai", names: ["Atos", "Atos Prime"], exportNames: ["Atoz", "Amica", "Santro"], note: "Atos (MX, 1997–2002) и Atos Prime (MX, 1999–2008) — Atoz/Amica/Santro на разных рынках; G4HC/G4HD/G4HG." },
  { make: "Kia", names: ["Credos"], exportNames: ["Clarus"], note: "Credos (K9A, 1995–2001) — Clarus в Европе; FE-DOHC/T8D (Mazda FE)." },
  { make: "Kia", names: ["Sephia"], exportNames: ["Shuma", "Spectra", "Mentor"], note: "Sephia I (FA, 1992–1997) — Mentor; Sephia II (FB, 1997–2003) — седан Shuma/Spectra; Shuma — хэтчбек. Spectra российской сборки (2005–2011, ИжАвто) — это Sephia II; B5/T8D/TE." },
  { make: "Kia", names: ["Opirus"], exportNames: ["Amanti"], note: "Opirus (GH, 2003–2010) — Amanti в США; G6CU/G6DB." },
  { make: "Kia", names: ["Visto"], exportNames: ["Atos", "Atos Prime"], note: "Kia Visto (1999–2004) — Hyundai Atos Prime под маркой Kia; G4HC/G4HD." },
  // Комплектации и народные имена, под которыми машину пишут в техпаспорте КЗ,
  // а каталог (SCT) держит под основным именем. Проверено по дереву SCT 30.09.2026.
  { make: "Kia", names: ["Rio X-Line", "Rio X", "Rio X Line"], exportNames: ["Rio"], note: "Rio X-Line (FB, 2017+) — Rio IV хэтчбек с пластиковым обвесом; моторы G4FG/G4LC те же. В SCT «RIO IV (YB, SC, FB)»." },
  { make: "Lada", names: ["4x4", "Legend"], exportNames: ["Niva"], note: "Lada 4x4 (2019+) и Niva Legend (2021+) — это ВАЗ-2121/21214, в SCT «NIVA Closed Off-Road Vehicle (2121, 2131)». «Niva Legend» каталог находит и сам — по началу имени. Chevrolet Niva (2123) — другая машина, у неё своя марка." },
  { make: "GAZ", names: ["Gazelle Business", "Business", "3302", "33021", "33023", "2705", "3221"], exportNames: ["Gazelle"], note: "ГАЗель Бизнес (2010+) — рестайлинг ГАЗ-3302/2705/3221, в SCT «GAZELLE Bus/Van/Platform». ГАЗель Next и NN — другие машины." },
  { make: "UAZ", names: ["3909", "2206", "3741", "3303", "3962", "Bukhanka"], exportNames: ["452"], note: "УАЗ-3909/2206/3741/3303/3962 — семейство «452» (буханка), в SCT «452 Bus (2206_)»; моторы УМЗ-4213/409 общие." },
];

const clean = (value: string) => value.trim().toUpperCase().replace(/[^A-ZА-ЯЁ0-9]+/g, "");

/**
 * Хвосты, которые делают имя ДРУГОЙ моделью, а не уточнением поколения:
 * Corolla Cross — не Corolla, Tiguan L / Allspace / X — не Tiguan SWB.
 */
const DISTINCT_SUFFIXES = new Set([
  "CROSS", "L", "X", "ALLSPACE", "PLUS", "GT", "MAX", "PRO", "SPORT", "KLUGER",
  // JDM: слово после имени делает машину другой моделью — Pajero ≠ Pajero
  // Junior/iO/Mini, Legacy ≠ Legacy Lancaster (это Outback), Corolla ≠
  // Corolla Fielder/Runx/Spacio, Estima ≠ Estima Lucida/Emina.
  "JUNIOR", "JR", "IO", "MINI", "PININ", "LANCASTER", "FIELDER", "RUNX", "SPACIO", "CARIB", "MARINO", "TRUENO",
  "GRANDIS", "ARIA", "SHUTTLE", "VERSO", "REGULUS", "SYLPHY", "GRACIA", "LUCIDA", "EMINA", "SURF", "PRADO",
  "CEDIA", "FRIENDEE", "CRESCENT", "PREMIO", "ED", "EXIV", "WAGON", "VAN", "CARGO", "AERODECK", "TOURER",
  "ESTATE", "SALOON", "II", "CLASSIC", "TOURINGWAGON", "B4", "F", "ROADSTER", "PICKUP", "SPACEGEAR", "STATIONWAGON",
  // «Gazelle Business» — синоним старой ГАЗели, но «Gazelle» сама по себе не
  // должна тянуть за собой коды 3302/2705 как отдельные имена.
  "BUSINESS",
]);

/** Совпадение по началу слова: «Grandeur IG» и «GRANDEUR» — одна модель. */
function sameModel(left: string, right: string): boolean {
  const a = clean(left);
  const b = clean(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (!longer.startsWith(shorter)) return false;
  return !DISTINCT_SUFFIXES.has(longer.slice(shorter.length));
}

/**
 * Другие имена той же модели. Марку учитываем: «Genesis» у Hyundai и марка
 * Genesis — разные вещи, а «K3» у Kia не должен подтягивать чужие модели.
 */
export function modelAliases(make: string, model: string): string[] {
  const requestedMake = make ? clean(canonicalMake(make)) : "";
  const found = MODEL_ALIASES.filter((group) => {
    const groupMake = clean(group.make);
    const makeMatches = !requestedMake || groupMake === requestedMake
      // Genesis выделился в отдельную марку, но машины остались теми же.
      || (groupMake === "HYUNDAI" && requestedMake === "GENESIS")
      || (groupMake === "KIA" && requestedMake === "KIAMOTORS");
    return makeMatches && group.names.some((name) => sameModel(model, name));
  });
  // Экспортное имя — то, под которым машину держит каталог, и выкидывать его
  // как «ту же модель» нельзя. Прежняя чистка по sameModel считала «Rio» тем
  // же, что «Rio X-Line» (хвост LINE не отличительный), и синоним «Rio» у
  // Rio X-Line пропадал — запись в таблице не работала вовсе.
  const exported = new Set(found.flatMap((group) => group.exportNames ?? []).map(clean));
  const all = found.flatMap((group) => [...group.names, ...(group.exportNames ?? [])]);
  const aliases: string[] = [];
  all.forEach((name, index) => {
    const key = clean(name);
    if (key === clean(model) || aliases.some((other) => clean(other) === key)) return;
    if (!exported.has(key) && (sameModel(name, model) || all.findIndex((other) => sameModel(other, name)) !== index)) return;
    aliases.push(name);
  });
  return aliases;
}

/** Пояснение к группе — показывается менеджеру рядом с именем. */
export function modelAliasNote(make: string, model: string): string {
  const requestedMake = clean(canonicalMake(make));
  const group = MODEL_ALIASES.find((candidate) => clean(candidate.make) === requestedMake
    && candidate.names.some((name) => sameModel(model, name)));
  return group?.note ?? "";
}

/**
 * Имя модели, под которым машину держит каталог запчастей.
 *
 * У премиальных марок в техпаспорте пишут индекс модификации, а не модель:
 * «E 200», «ML 350», «320i», «RX 350». В каталоге это модификации внутри
 * класса — «E-CLASS (W212)», «M-CLASS (W166)», «3 (F30)», «RX (_L1_)». Поиск
 * по индексу не находил ничего, и машина уходила в «модель не найдена»,
 * хотя в каталоге она есть вся целиком.
 */
const CLASS_RULES: Array<{ makes: RegExp; pattern: RegExp; name: (match: RegExpMatchArray) => string }> = [
  // Mercedes: буквенный класс плюс трёхзначный индекс — «E 200», «GLC 250 d».
  {
    makes: /^(?:MERCEDES|MERCEDES-BENZ|MB)$/i,
    pattern: /^([A-Z]{1,4})[- ]?\d{2,3}\b/i,
    name: (match) => `${match[1].toUpperCase()}-CLASS`,
  },
  // ML — ещё и «M-CLASS»: так его держит SCT («M-CLASS (W164)»), и по одному
  // «ML-CLASS» ML 350 уходил в «модель не найдена».
  {
    makes: /^(?:MERCEDES|MERCEDES-BENZ|MB)$/i,
    pattern: /^ML[- ]?\d{2,3}\b/i,
    name: () => "M-CLASS",
  },
  // Mercedes-фургоны: «Sprinter 311 CDI», «Vito 111 CDI» — индекс и мотор
  // приписаны к имени модели, а каталог знает только «SPRINTER …»/«VITO …».
  {
    makes: /^(?:MERCEDES|MERCEDES-BENZ|MB)$/i,
    pattern: /^(SPRINTER|VITO|VIANO|CITAN|VARIO)\s+\d{3}\b/i,
    name: (match) => match[1].toUpperCase(),
  },
  // BMW: «320i», «530d», «X5 30d» — серия это первая цифра, X-модели остаются.
  {
    makes: /^BMW$/i,
    pattern: /^([1-8])\d{2}\s?[a-z]{0,2}\b/i,
    name: (match) => match[1],
  },
  // Lexus и Infiniti: «RX 350», «LX 570», «QX56» — модель это буквы.
  {
    makes: /^(?:LEXUS|INFINITI)$/i,
    pattern: /^([A-Z]{2,3})[- ]?\d{2,3}\b/i,
    name: (match) => match[1].toUpperCase(),
  },
  // Audi: «A6 2.0 TFSI», «Q7 3.0 TDI» — отбрасываем всё после индекса.
  {
    makes: /^AUDI$/i,
    pattern: /^([A-Z]\d)\b/i,
    name: (match) => match[1].toUpperCase(),
  },
];

/**
 * Модель, записанная кириллицей: «Камри», «Солярис», «Веста», «Патриот».
 *
 * Каталоги запчастей — латиница, и при сравнении имён кириллица вычищалась
 * целиком: от «Камри» оставалась пустая строка, и подбор отвечал «модель не
 * найдена», хотя машина в каталоге есть. Транслитерация сама по себе не
 * спасает — «Камри» даёт «Kamri», «Солярис» — «Solyaris». Поэтому ходовые на
 * рынке КЗ имена записаны словарём (по словам: «Газель Некст» → «Gazelle
 * Next»), а остальное переводится побуквенно — «Патриот», «Веста», «Приора»
 * так совпадают и без словаря.
 */
const CYRILLIC_MODEL_WORDS: Record<string, string> = {
  КАМРИ: "Camry", КОРОЛЛА: "Corolla", КАРОЛЛА: "Corolla", РАВ: "RAV", РАВ4: "RAV4", ПРАДО: "Prado", КРУЗЕР: "Cruiser", ЛЕНД: "Land", ЛАНД: "Land",
  ХАЙЛЮКС: "Hilux", ХАЙЛАКС: "Hilux", ХАЙЛЕНДЕР: "Highlander", ХАЙЛАНДЕР: "Highlander", АЛЬФАРД: "Alphard", ЭСТИМА: "Estima", ВЕНЗА: "Venza",
  СОЛЯРИС: "Solaris", АКЦЕНТ: "Accent", ЭЛАНТРА: "Elantra", СОНАТА: "Sonata", ТУКСОН: "Tucson", ТУСАН: "Tucson", ТУССАН: "Tucson",
  САНТА: "Santa", ФЕ: "Fe", КРЕТА: "Creta", СТАРЕКС: "Starex", ПОРТЕР: "Porter", ГРАНДЕР: "Grandeur", ГРАНДЕУР: "Grandeur",
  РИО: "Rio", ЦЕРАТО: "Cerato", СЕРАТО: "Cerato", СПОРТЕЙДЖ: "Sportage", СПОРТЕЖ: "Sportage", СОРЕНТО: "Sorento", ОПТИМА: "Optima",
  СЕЛТОС: "Seltos", КАРНИВАЛ: "Carnival", МОХАВЕ: "Mohave",
  КОБАЛЬТ: "Cobalt", НЕКСИЯ: "Nexia", ДЖЕНТРА: "Gentra", ЛАСЕТТИ: "Lacetti", ЛАЧЕТТИ: "Lacetti", СПАРК: "Spark", МАЛИБУ: "Malibu",
  КАПТИВА: "Captiva", ТРЕКЕР: "Tracker", ТРЭКЕР: "Tracker", ДАМАС: "Damas", МАТИЗ: "Matiz", АВЕО: "Aveo", КРУЗ: "Cruze",
  ПОЛО: "Polo", ДЖЕТТА: "Jetta", ПАССАТ: "Passat", ТИГУАН: "Tiguan", ТУАРЕГ: "Touareg", ОКТАВИЯ: "Octavia", РАПИД: "Rapid",
  ВЕСТА: "Vesta", ГРАНТА: "Granta", ПРИОРА: "Priora", КАЛИНА: "Kalina", ЛАРГУС: "Largus", НИВА: "Niva", ИКСРЕЙ: "XRAY",
  ПАТРИОТ: "Patriot", ХАНТЕР: "Hunter", БУХАНКА: "Bukhanka", ГАЗЕЛЬ: "Gazelle", СОБОЛЬ: "Sobol", НЕКСТ: "Next", БИЗНЕС: "Business",
  АУТЛЕНДЕР: "Outlander", АУТЛАНДЕР: "Outlander", ПАДЖЕРО: "Pajero", ЛАНСЕР: "Lancer", КАШКАЙ: "Qashqai", АЛЬМЕРА: "Almera",
  ТЕАНА: "Teana", ЖУК: "Juke", ПАТРОЛ: "Patrol", ТЕРРАНО: "Terrano", ФОРЕСТЕР: "Forester", АУТБЕК: "Outback", ЦИВИК: "Civic",
  АККОРД: "Accord", ДАСТЕР: "Duster", ЛОГАН: "Logan", КАПТУР: "Kaptur", ФОКУС: "Focus", ТИГГО: "Tiggo", ДЖОЛИОН: "Jolion",
  КУЛРЕЙ: "Coolray", АТЛАС: "Atlas", МОНЖАРО: "Monjaro", ТУГЕЛЛА: "Tugella", ПРО: "Pro", ПЛЮС: "Plus", МАКС: "Max",
  Х: "X", ИКС: "X", ТРЕЙЛ: "Trail",
};
const CYRILLIC_LETTERS: Record<string, string> = {
  А: "A", Б: "B", В: "V", Г: "G", Д: "D", Е: "E", Ё: "E", Ж: "ZH", З: "Z", И: "I", Й: "Y", К: "K", Л: "L", М: "M", Н: "N", О: "O",
  П: "P", Р: "R", С: "S", Т: "T", У: "U", Ф: "F", Х: "KH", Ц: "TS", Ч: "CH", Ш: "SH", Щ: "SCH", Ъ: "", Ы: "Y", Ь: "", Э: "E", Ю: "YU", Я: "YA",
};

/** Латинское написание кириллической модели; для латиницы — null. */
export function latinModelName(model: string): string | null {
  const value = String(model ?? "").trim();
  if (!/[А-ЯЁа-яё]/.test(value)) return null;
  const words = value.toUpperCase().split(/([\s\-/]+)/);
  const latin = words.map((word) => {
    if (!/[А-ЯЁ]/.test(word)) return word;
    const known = CYRILLIC_MODEL_WORDS[word];
    if (known) return known;
    const plain = [...word].map((letter) => CYRILLIC_LETTERS[letter] ?? letter).join("");
    return plain.charAt(0) + plain.slice(1).toLowerCase();
  }).join("").trim();
  return latin && latin !== value ? latin : null;
}

export type CatalogModelCandidate = {
  name: string;
  /**
   * own — имя из техпаспорта (или оно же латиницей), class — класс по индексу
   * («E 200» → «E-CLASS»), alias — синоним другого рынка. Синоним каталог
   * держит под своим именем, и когда в каталоге есть и то и другое («TEANA II»
   * и синоним «ALTIMA»), своё имя должно побеждать.
   */
  kind: "own" | "class" | "alias";
};

/**
 * Имена, под которыми стоит искать модель в каталоге, с пометкой, откуда
 * каждое взялось. Порядок — от точного к общему.
 */
export function catalogModelCandidateKinds(rawMake: string, model: string): CatalogModelCandidate[] {
  const requested = String(model ?? "").trim();
  if (!requested) return [];
  const make = canonicalMake(String(rawMake ?? "").trim());
  const latin = latinModelName(requested);
  const base = latin ?? requested;
  const candidates: CatalogModelCandidate[] = [{ name: requested, kind: "own" }];
  if (latin) candidates.push({ name: latin, kind: "own" });
  // Китайская модель мировой марки → её глобальный брат в TecDoc (справочник
  // рынка КНР): Wildlander → RAV4, Sagitar → Jetta. Только где кузов тот же.
  for (const name of [...modelAliases(make, base), ...chinaGlobalSiblings(make, base)]) candidates.push({ name, kind: "alias" });
  for (const rule of CLASS_RULES) {
    if (!rule.makes.test(make)) continue;
    const match = base.match(rule.pattern);
    if (match) candidates.push({ name: rule.name(match), kind: "class" });
  }
  return candidates.filter((candidate, index, all) => candidate.name && all.findIndex((other) => other.name === candidate.name) === index);
}

/**
 * Имена, под которыми стоит искать модель в каталоге: своё, классовое и
 * экспортные синонимы. Порядок — от точного к общему.
 */
export function catalogModelCandidates(make: string, model: string): string[] {
  return catalogModelCandidateKinds(make, model).map((candidate) => candidate.name);
}
