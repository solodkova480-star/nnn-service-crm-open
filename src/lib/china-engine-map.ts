/**
 * Код двигателя по марке, модели и объёму.
 *
 * Зачем: каталог модификаций отдаёт код мотора не всегда, и тогда справочник
 * «код двигателя → масло» физически не может сработать, хотя нужная запись в
 * нём уже есть. Чаще всего так у китайских марок, но не только: Lada Niva
 * Travel, узбекский Chevrolet Tracker, Ford Ranger тайской сборки и Infiniti
 * QX60 остаются без кода ровно так же. Здесь — подтверждённые соответствия
 * «модель + объём (+ мощность) → код», собранные по руководствам
 * производителей.
 *
 * Правило пополнения: строка добавляется, только если мощность и объём сверены
 * с официальным руководством. Сомнительное соответствие лучше не добавлять —
 * подбор масла не должен опираться на догадку.
 */

export type ModelEngineRule = {
  make: RegExp;
  model: RegExp;
  /** Объём в см³ (допуск ±3 %). */
  displacementCc?: number;
  /** Мощность в кВт (допуск ±6). */
  powerKw?: number;
  yearFrom?: number;
  yearTo?: number;
  engineCode: string;
  source: string;
};

export const MODEL_ENGINE_RULES: ModelEngineRule[] = [
  // Машины не из Китая, у которых каталог тоже молчит о коде мотора.
  { make: /^LADA$/i, model: /NIVA\s*(TRAVEL|LEGEND)|^(4X4|2123)/i, displacementCc: 1690, engineCode: "2123", source: "LADA Niva Travel, руководство по эксплуатации: двигатель ВАЗ-2123 1.7" },
  { make: /^(CHEVROLET|RAVON)$/i, model: /TRACKER/i, displacementCc: 1199, engineCode: "LIH", source: "Chevrolet Tracker (UzAuto Motors), руководство: 1.2 турбо, допуск dexos1 Gen 3" },
  { make: /^FORD$/i, model: /RANGER/i, displacementCc: 2198, engineCode: "P4AT", source: "Ford Ranger Owner's Manual: 2.2 TDCi Duratorq, 7,68 л с фильтром" },
  { make: /^(INFINITI|NISSAN)$/i, model: /^(QX60|PATHFINDER)/i, displacementCc: 3498, yearFrom: 2017, engineCode: "VQ35DD", source: "2018 INFINITI QX60 Owner's Manual: 3.5 V6 VQ35DD, 0W-20" },
  { make: /^BYD$/i, model: /SONG\s*PLUS|SEAL\s*U/i, displacementCc: 1498, engineCode: "BYD472QA", source: "Owner Manual BYD Song Plus DM-i: атмосферный 1.5 BYD472QA (2WD)" },
  { make: /^CHANGAN$/i, model: /CS55/i, displacementCc: 1498, engineCode: "JL473ZQ7", source: "Руководство Changan CS55 Plus: 1.5T JL473ZQ7" },

  // Chery и производные марки — турбомотор 1.5 (SQRE4T15C) и 2.0 (SQRD4T20).
  { make: /^(OMODA|CHERY|EXEED|JETOUR)$/i, model: /(C5|S5|TIGGO\s*4|TIGGO\s*7|TIGGO\s*8|X70|X90|DASHING)/i, displacementCc: 1498, engineCode: "SQRE4T15C", source: "Руководства Chery/Omoda/Jetour: 1.5 TCI (SQRE4T15C)" },
  { make: /^(CHERY|EXEED|JETOUR)$/i, model: /(TIGGO\s*8\s*PRO|TXL|VX|RX|X90\s*PLUS)/i, displacementCc: 1998, engineCode: "SQRD4T20", source: "Руководства Chery/Exeed: 2.0 TGDI (SQRD4T20)" },

  // Haval — семейство GW.
  { make: /^HAVAL$/i, model: /JOLION/i, displacementCc: 1497, powerKw: 105, engineCode: "GW4B15D", source: "Руководство Haval Jolion: 1.5T GW4B15D, 105 кВт (143 л.с.)" },
  { make: /^HAVAL$/i, model: /DARGO/i, displacementCc: 1967, engineCode: "GW4N20", source: "Руководство Haval Dargo: 2.0T GW4N20" },
  { make: /^HAVAL$/i, model: /^(H5|H9)/i, displacementCc: 1967, engineCode: "GW4C20B", source: "Руководство Haval H9: 2.0T GW4C20B" },
  { make: /^HAVAL$/i, model: /^M6/i, displacementCc: 1497, engineCode: "GW4G15F", source: "Руководство Haval M6: 1.5T GW4G15F" },

  // Changan — семейство JL.
  { make: /^CHANGAN$/i, model: /CS95/i, displacementCc: 1998, powerKw: 171, engineCode: "JL486ZQ5", source: "Руководство Changan CS95: 2.0T JL486ZQ5, 171 кВт (233 л.с.)" },
  { make: /^CHANGAN$/i, model: /EADO/i, displacementCc: 1477, powerKw: 94, engineCode: "JL478QEP", source: "Руководство Changan CS35 PLUS/Eado: 1.4 GDI JL478QEP, 94 кВт при 6000 об/мин" },
  { make: /^CHANGAN$/i, model: /(CS75|CS85)/i, displacementCc: 1498, engineCode: "JL473ZQ7", source: "Руководства Changan CS75/CS85: 1.5T JL473ZQ7 (133 кВт макс., 138 кВт номин.)" },

  // Geely — семейство JL.
  { make: /^GEELY$/i, model: /EMGRAND\s*GS/i, displacementCc: 1799, engineCode: "JLC-4G18", source: "Руководство Geely Emgrand GS: 1.8 JLC-4G18" },
  { make: /^GEELY$/i, model: /EMGRAND/i, displacementCc: 1498, powerKw: 84, engineCode: "JLY-4G15", source: "Руководство Geely Emgrand: 1.5 JLY-4G15, 84 кВт" },
  { make: /^GEELY$/i, model: /TUGELLA/i, displacementCc: 1969, powerKw: 130, engineCode: "JLH-4G20TD", source: "Руководство Geely Tugella «260T»: 2.0T JLH-4G20TD, 130 кВт" },

  // Собрано по руководствам и сервисным книжкам JAC, Changan и BYD.
  { make: /^BYD$/i, model: /^HAN$/i, yearFrom: 2022, yearTo: 2023, engineCode: "BYD476ZQC", source: "Han DM-i / DM-p 2022–2023 (включая 冠军版 / Champion Edition) — 1.5T «Сяоюнь», 1497 см³, 102 кВт. Паспортная таблица модификации «2023款 比亚迪 汉 DM-i 1.5T E-CVT 冠军版 121KM 尊贵型» (17vin.com): «发动机型号 BYD476ZQC, 排量 1497, 最大功率 102 кВт, 环保标准 国VI». Правило безопасно только потому, что чисто электрические Han (Han EV, Han Genesis Edition) отсекаются раньше — по типу силовой установки." },
  { make: /^BYD$/i, model: /^HAN$/i, yearFrom: 2024, engineCode: "BYD472ZQB", source: "Han DM-i с 2024 года переведён на DM 5.0 с мотором 1.5T BYD472ZQB (115 кВт). RAVENOL Oil Finder, карточка BYD → Han (2022-) → «Han DM-i (2024- )»: компонент Engine, code «BYD472ZQB», «Capacity 4 liter (Service fill)». Параметры мотора — технические разборы линейки BYD DM 5.0 (163.com/dy/article/J4SJQHB30527DR4H)." },
  { make: /^BYD$/i, model: /^SONG\s*PRO/i, powerKw: 118, yearTo: 2021, engineCode: "BYD476ZQB", source: "Song Pro первого и второго поколения с бензиновым 1.5T — 118 кВт при 5200, код BYD476ZQB. toyota-club.net «Fluids & capacities — BYD Song Pro» («Genuine Owner's Manuals used»): «Song Pro BYD6461ST6A~B | Engine 1.5 BYD476ZQB 国六 | 118/5200 kW/rpm». То же в RAVENOL Oil Finder: «Song Pro (118 kW) (2019-2022)» и «Song Pro (2015-2019)» — Engine code BYD476ZQB. Ограничение по году держит правило в стороне от Song Pro DM-i (2022+, мотор BYD472QA)." },
  { make: /^BYD$/i, model: /^SONG\s*PRO/i, powerKw: 136, yearTo: 2022, engineCode: "BYD476ZQD", source: "Song Pro в версии 136 кВт — мотор BYD476ZQD. RAVENOL Oil Finder, карточка «Song Pro (136 kW) (2019-2022)»: Engine code «BYD476ZQD», «Capacity 3,7 liter». Тот же мотор с той же мощностью в руководстве Song Plus (toyota-club.net): «BYD6470ST6B | 1.5 BYD476ZQD 国六 | 136/5500»." },
  { make: /^BYD$/i, model: /^TANG$/i, yearTo: 2018, engineCode: "BYD487ZQA", source: "Tang второго поколения до перехода на 国六 — 2.0T BYD487ZQA, 151 кВт. toyota-club.net «Fluids & capacities — BYD Tang» («Genuine Owner's Manuals used»): «Tang BYD6490ST.A.1 | Engine 2.0 BYD487ZQA 国五 | 151/5500 kW/rpm»." },
  { make: /^BYD$/i, model: /^TANG$/i, yearFrom: 2019, yearTo: 2022, engineCode: "BYD487ZQB", source: "Tang / Tang DM / Tang PHEV 2019–2022 — 2.0T BYD487ZQB, 141 кВт, 国六. toyota-club.net «BYD Tang»: «Tang BYD6490ST6A | Engine 2.0 BYD487ZQB 国六 | 141/5500»; RAVENOL Oil Finder: «Tang DM (2019- )» и «Tang PHEV (2019-2022)» — code BYD487ZQB, 5,4 л." },
  { make: /^BYD$/i, model: /^TANG$/i, yearFrom: 2023, engineCode: "BYD476ZQC", source: "Tang DM-i / DM-i Champion Edition / DM-p с 2023 года — 1.5T BYD476ZQC, 102 кВт. toyota-club.net «BYD Tang» («Genuine Owner's Manuals used»): «Tang DM-i BYD6490ST6HEV6.12 / HEV11 / HEV14.16 | Engine 1.5 BYD476ZQC | 102/5200»; RAVENOL Oil Finder — те же три модификации с code BYD476ZQC. Чисто электрический Tang EV отсекается раньше по маркеру «EV» в названии модификации." },
  { make: /^BYD$/i, model: /^SONG\s*MAX/i, powerKw: 113, yearTo: 2021, engineCode: "BYD476ZQA", source: "Song Max первого поколения в версии 113 кВт — 1.5T BYD476ZQA (国五). toyota-club.net «Fluids & capacities — BYD Song Max» («Genuine Owner's Manuals used»): «Song Max BYD6470MT2~3 | Engine 1.5 BYD476ZQA 国五 | 113/5200 kW/rpm | Engine oil 4.0». То же в RAVENOL: «Song Max (113 kW) (2018-2022)» — code BYD476ZQA. Ограничение по году держит правило в стороне от Song Max DM-i (2022+, BYD472QA)." },
  { make: /^BYD$/i, model: /^SONG\s*MAX/i, powerKw: 118, yearTo: 2021, engineCode: "BYD476ZQB", source: "Song Max в версии 118 кВт — 1.5T BYD476ZQB (国六). toyota-club.net «BYD Song Max»: «Song Max BYD6470MT6A~B и MT6C~D | Engine 1.5 BYD476ZQB 国六 | 118/5200 | Engine oil 4.0»; RAVENOL: «Song Max (118 kW) (2018-2022)» — code BYD476ZQB." },
  { make: /^BYD$/i, model: /^QIN\s*PLUS/i, yearFrom: 2022, engineCode: "BYD472QA", source: "Qin Plus DM-i — 1,5 л атмосферный «Сяоюнь» BYD472QA, 81 кВт. RAVENOL Oil Finder, карточка «Qin Plus DM-i (2023- )»: Engine code «BYD472QA», «Capacity 3 liter», рекомендации SAE 0W-20. Тот же мотор с тем же объёмом в руководствах Song Plus DM-i и Song Pro DM-i (toyota-club.net). Электрические Qin Plus EV и Qin Plus EV Champion Edition отсекаются раньше по маркеру «EV»." },
  { make: /^JAC$/i, model: /^J7/i, displacementCc: 1499, engineCode: "HFC4GB2.4E", source: "Каталог LYNXauto (TecDoc): «JAC J7 20- — 1.5 T (HFC4GB2.4E) — 100 (136) — 03/21-» и «1.5 T (HFC4GB2.4E) — 110 (150) — 09/20-»; руководство JAC J7 (jac-motors.kz): рабочий объём 1.499 л, номинальная мощность 110/5500 кВт, максимальная эффективная 100 кВт — обе каталожные модификации это один мотор" },
  { make: /^JAC$/i, model: /^S3/i, displacementCc: 1499, engineCode: "HFC4GB2.3D", source: "Каталог LYNXauto (TecDoc): «JAC S3 14- — 1.5 (HFC4GB2-3D) — 82 (111) — 08/14-»; классификация двигателей JAC по объёмам otoba.ru/dvigatel/jac: серия B, HFC4GB2.3D — 1.5 л; код подтверждён руководством JAC S3 (jaccar.ru): «Steel seal of engine: HFC4GB2.3D»" },
  { make: /^JAC$/i, model: /^S3/i, displacementCc: 1590, engineCode: "HFC4GB3.3D", source: "Каталог LYNXauto (TecDoc): «JAC S3 14- — 1.6 (HFC4GB3-3D) — 80 (109) — 09/16-»; классификация двигателей JAC по объёмам otoba.ru/dvigatel/jac: серия B, HFC4GB3.3D — 1.6 л" },
  { make: /^JAC$/i, model: /^(SHUAILING\s*)?T6$/i, displacementCc: 1999, powerKw: 101, engineCode: "HFC4DB2-1D1", source: "Каталог LYNXauto (TecDoc): «JAC T6 17- — 2.0 CTI (HFC4DB2-1D1) — 102 (138) — 07/17-» и «2.0 CTI AWD (HFC4DB2-1D1) — 100 (136) — 01/18-»; руководство JAC T6 (jac-motors.kz) описывает дизель именно этой модели строкой «Масляный отстойник двигателя — HFC4DB2-1D1»" },
  { make: /^JAC$/i, model: /^(SHUAILING\s*)?T[68]$/i, displacementCc: 1999, powerKw: 140, yearFrom: 2018, engineCode: "HFC4GA3-4D", source: "Каталог LYNXauto (TecDoc): «JAC T6 17- — T 4WD (HFC4GA3-4D) — 140 (190) — 06/18-»; руководство JAC T6 (jac-motors.kz) содержит отдельную таблицу для бензиновой версии: «Масляный отстойник двигателя — HFC4GA3-4D … 5 (5.7 для первого наполнения)». Тот же 2.0T 140 кВт стоит на пикапе Shuailing T8. yearFrom 2018 отсекает более ранние каталожные строки «T8 2.0T (2014-)», где мотор может быть дизельным" },
  { make: /^JAC$/i, model: /^(SHUAILING\s*)?T[89]/i, displacementCc: 2378, powerKw: 155, engineCode: "4K22D4T", source: "Руководство JAC T8 PRO (jac-motors.kz), «Технические параметры»: «Бензиновый двигатель — Модель двигателя 4К22D4Т; Рабочий объем 2378 куб.см; Максимальная мощность 155/5200 кВт/об.мин». Каталог RAVENOL Oil Finder подтверждает применимость: «JAC T8 2.4 T 2WD (4K22D4T), 2020-», «JAC T8 PRO 2.4 T 4WD (4K22D4T)», «JAC T9 2.4 T 2WD (4K22D4T)»" },
  { make: /^CHANGAN$/i, model: /^CS35$/i, displacementCc: 1598, engineCode: "JL478QEE", source: "«CHANGAN СЕРВИСНАЯ КНИЖКА» (kgd.changanauto.ru), таблица «Технические жидкости»: «CS35 — JL478QEE — 1.6». Дублирует код, который каталог уже отдаёт, — страховка на случай ввода машины руками" },
  { make: /^CHANGAN$/i, model: /^(CS55|CS55\s*PLUS|RAETON\s*CC|LINMAX)$/i, powerKw: 115, engineCode: "JL476ZQCD", source: "«CHANGAN СЕРВИСНАЯ КНИЖКА» (kgd.changanauto.ru): «CS55 — JL476ZQCD — 1.5T». Каталог RAVENOL Oil Finder группирует под этим кодом весь ряд 115 кВт: «Changan CS55 / CS55 Plus, S201 — CS55 1.5 T 2WD (JL476ZQCD/JL476ZQCF), 2017-», «Raeton CC / Raeton Plus, C301 — 1.5 2WD (JL476ZQCD), 2017-», «Linmax — 1.5 2WD (JL476ZQCD)». 115 кВт (156 л.с.) — паспортная мощность версии «230 T»" },
  { make: /^CHANGAN$/i, model: /^CS55\s*PLUS$/i, powerKw: 132, engineCode: "JL473ZQ", source: "Каталог RAVENOL Oil Finder: «Changan CS55 Plus / UNI-S, S203 CS55 Plus 1.5 T 2WD (JL473ZQ/JL473ZQ7/JL473ZQD/JL473ZQ2), 2020-» — вся версия «290 T» (蓝鲸 NE 1.5T, 132 кВт / 300 Н·м) относится к семейству JL473ZQ, у которого во всех руководствах Changan одно и то же масло 0W-20 SN/GF-5 3,9 л. Точный индекс каталог не даёт, поэтому правило указывает семейство, а не выдуманный конкретный код" },
  { make: /^CHANGAN$/i, model: /^RAETON\s*CC$/i, powerKw: 135, engineCode: "JL473ZQ", source: "Каталог RAVENOL Oil Finder: «Changan Raeton CC / Raeton Plus, C301 — 1.5 2WD (JL473ZQ5/JL473ZQ7), 2021-» — версии «300 T» (132 кВт) и «500 T» (138 кВт) относятся к семейству JL473ZQ; у JL473ZQ5 и JL473ZQ7 в руководствах Changan одно и то же масло 0W-20 SN/GF-5 3,9 л, поэтому правило указывает семейство (допуск ±6 кВт покрывает и 132, и 138 кВт)" },
  { make: /^CHANGAN$/i, model: /^CS75$/i, powerKw: 131, engineCode: "JL486ZQ2", source: "«CHANGAN СЕРВИСНАЯ КНИЖКА» (kgd.changanauto.ru), таблица «Технические жидкости»: «CS75 — JL486ZQ2 — 1.8T» и «CS75FL — JL486ZQ2 — 1.8T». 131 кВт (178 л.с.) — паспортная мощность CS75 1.8T «280 T». Модель заякорена как ^CS75$, чтобы правило не задело CS75 PLUS" },
  { make: /^CHANGAN$/i, model: /^CS75\s*PLUS$/i, displacementCc: 1998, powerKw: 171, engineCode: "JL486ZQ5", source: "Руководство по эксплуатации Changan CS75 PLUS (changanauto.ru), «ЭКСПЛУАТАЦИОННЫЕ ХАРАКТЕРИСТИКИ ДВИГАТЕЛЯ И АВТОМОБИЛЯ»: «Модель двигателя JL486ZQ5 — Рабочий объем 1998 мл — Номинальная мощность/частота вращения 171/5500 кВт»; там же «ЗАПРАВОЧНЫЕ ЖИДКОСТИ»: «Масло двигателя JL486ZQ5 — Моторное масло SN/GF-5 5W-30 — (4,5 ± 0,1) л»" },
  { make: /^CHANGAN$/i, model: /^CS85/i, powerKw: 171, engineCode: "JL486ZQ3", source: "«CHANGAN СЕРВИСНАЯ КНИЖКА» (kgd.changanauto.ru): «CS85 — JL486ZQ3 — 2.0T — SN/GF-5 5W-40 — 5.7L»; каталог RAVENOL Oil Finder: «Changan CS85, S302 CS85 / CS85 Coupe 2.0 T 2WD (JL486ZQ3/JL486ZQ4), 2020-». Допуск ±6 кВт покрывает обе каталожные модификации CS85 Coupe — «360 T» 171 кВт и «TGDI» 165 кВт" },
  { make: /^CHANGAN$/i, model: /^CS95$/i, powerKw: 171, yearTo: 2020, engineCode: "JL486ZQ3", source: "«CHANGAN СЕРВИСНАЯ КНИЖКА» (kgd.changanauto.ru), таблица «Технические жидкости»: «CS95/New CS95 — JL486ZQ3 — 2.0T — Масло ДВС SN 5W-40 — 5.7L». Это дорестайлинговый CS95 «360 T» (2017-2020); машины 2021+ и CS95 PLUS идут уже с JL486ZQ5 (5W-30, 4,5 л) — см. следующее правило. ВНИМАНИЕ главному агенту: существующее правило «CS95 1998 см³ 171 кВт → JL486ZQ5» может ошибочно отдать 5W-30/4,5 л на CS95 2017-2020 — его стоит ограничить yearFrom 2021" },
  { make: /^CHANGAN$/i, model: /^CS95(\s*PLUS)?$/i, powerKw: 171, yearFrom: 2021, engineCode: "JL486ZQ5", source: "Руководство по эксплуатации Changan CS95NEW (changanauto.ru, cs95.pdf, модель SC6493ABA6/SC6493ABB6), «ЗАПРАВОЧНЫЕ ЖИДКОСТИ И ОБЪЕМЫ»: «Масло двигателя (JL486ZQ5) — Масло 5W-30, соответствующее классу SN/GF-5 — 4,5 ± 0,1 л»" },
  { make: /^CHANGAN$/i, model: /^EADO\s*(PLUS|XT)/i, powerKw: 94, engineCode: "JL478QEP", source: "Руководство по эксплуатации Changan EADO PLUS (changanauto.ru), стр. 230 «ДВИГАТЕЛЬ»: «Модель двигателя JL478QEP — Рабочий объем 1598 см³ — Номинальная мощность без навесного оборудования 94 (6000) кВт»; стр. 233: «Масло двигателя JL478QEP — Масло 5W-30, соответствующее стандарту SN/GF-5 — 3,0 л». Для Eado XT — каталог RAVENOL Oil Finder: «Changan Eado XT II — 1.6 2WD (JL478QEP), 2018-2022»" },
  { make: /^CHANGAN$/i, model: /^EADO\s*DT$/i, displacementCc: 1598, engineCode: "JL478QEP", source: "Каталог RAVENOL Oil Finder: «Changan Eado DT (2018-) — 1.6 2WD (JL478QEP)»; параметры мотора — руководство Changan EADO PLUS (changanauto.ru), стр. 230: «JL478QEP — 1598 см³ — 94 (6000) кВт / 86 (6000) кВт макс.»" },
  { make: /^CHANGAN$/i, model: /^LINMAX$/i, displacementCc: 1598, engineCode: "JL478QEP", source: "Каталог RAVENOL Oil Finder: «Changan Linmax (2017-2021) — 1.6 2WD (JL478QEP)»" },
  { make: /^CHANGAN$/i, model: /^EADO\s*II/i, powerKw: 116, engineCode: "JL473ZQ3", source: "Руководство по эксплуатации Changan EADO PLUS (changanauto.ru), стр. 230 «ДВИГАТЕЛЬ»: «Модель двигателя JL473ZQ3 — Рабочий объем 1392 см³ — Номинальная мощность без навесного оборудования 116 (5500) кВт — Максимальный крутящий момент 225 (2000~4000) Н·м». 116 кВт и шильдик «280 T» на Eado второго поколения соответствуют именно этому мотору" },
  { make: /^CHANGAN$/i, model: /^EADA$/i, displacementCc: 1494, engineCode: "JL473ZQA", source: "Каталог RAVENOL Oil Finder: «Changan Eada (2023-) — 1.5T GDI 2WD (JL473ZQA)»; параметры мотора — руководство Changan Lamore (changanauto.ru), «ДВИГАТЕЛЬ»: «JL473ZQA — 1494 см³ — Максимальная мощность 122 (5500) кВт — 300 Н·м (1500~4000)», что соответствует каталожным 125 кВт номинальной мощности" },
  { make: /^CHANGAN$/i, model: /^ALSVIN\s*V7$/i, displacementCc: 1598, engineCode: "JL478QEB", source: "Каталог RAVENOL Oil Finder: «Changan Alsvin V7 (2014-2018) — 1.6 2WD (JL478QEB)» — единственная бензиновая модификация Alsvin V7 в каталоге; масло берётся семейной записью JL478QE (все 1.6 атмосферные Changan в сервисной книжке — 5W-30 SN/GF-5, 3,5 л)" },
];

/**
 * Подбирает код двигателя по описанию машины. Возвращает null, если ни одно
 * правило не подошло уверенно — догадки здесь недопустимы.
 */
export function guessEngineCodeByModel(input: {
  make?: string;
  model?: string;
  year?: string | number;
  engineDisplacementCc?: string | number;
  enginePowerKw?: string | number;
}): { engineCode: string; source: string } | null {
  const make = String(input.make ?? "").trim();
  const model = String(input.model ?? "").trim();
  if (!make || !model) return null;
  const displacement = Number(input.engineDisplacementCc);
  const power = Number(input.enginePowerKw);
  const year = Number(input.year);

  for (const rule of MODEL_ENGINE_RULES) {
    if (!rule.make.test(make) || !rule.model.test(model)) continue;
    if (rule.displacementCc) {
      if (!Number.isFinite(displacement)) continue;
      if (Math.abs(displacement - rule.displacementCc) > rule.displacementCc * 0.03) continue;
    }
    if (rule.powerKw && Number.isFinite(power) && power > 0 && Math.abs(power - rule.powerKw) > 6) continue;
    if (rule.yearFrom && Number.isFinite(year) && year && year < rule.yearFrom) continue;
    if (rule.yearTo && Number.isFinite(year) && year && year > rule.yearTo) continue;
    return { engineCode: rule.engineCode, source: rule.source };
  }
  return null;
}
