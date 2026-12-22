import "server-only";

import { getDb } from "@/lib/db";
import type { OilLookupQuery, OilSpecification } from "@/lib/oil-provider-chain";

type OilRow = {
  model: string;
  body_code: string;
  engine_code: string;
  recommended_viscosity: string;
  allowed_viscosities: string | string[];
  approvals: string | string[];
  capacity_without_filter_l: number;
  capacity_with_filter_l: number;
  market: string;
  source_url: string;
  source_last_modified: string | null;
};

function stringArray(value: string | string[]) {
  return Array.isArray(value) ? value : JSON.parse(value) as string[];
}

const normalize = (value: string) => value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
const placeholders = (values: string[]) => values.map(() => "?").join(", ");

const NISSAN_N15_MANUAL = "https://doksi.net/en/get.php?lid=39709";
const TOYOTA_COROLLA_2002_MANUAL = "https://assets.sia.toyota.com/publications/en/om-s/OM12743U/pdf/OM12743U.pdf";
const MERCEDES_GL500_X164_ARCHIVE = "https://mercedes-benz-publicarchive.com/marsClassic/en/instance/ko/GL-500-4MATIC-2006---2009.xhtml?oid=191486613";
const MERCEDES_GL500_X166_ARCHIVE = "https://mercedes-benz-publicarchive.com/marsClassic/en/instance/ko/GL-500-4MATIC-BlueEFFICIENCY-2012---2015-from-approx-052013-GL-500-4MATIC.xhtml?oid=192715576";
const HONDA_INSPIRE_UA1_ARCHIVE = "https://www.honda.co.jp/auto-archive/inspire/1998/20g_sy.html";
const HONDA_INSPIRE_UA1_RAVENOL = "https://podbor.ravenol.ru/1-cars/235-honda/200507-inspire-ii-/203463-20-ua1-g20a/";

function curatedSpecifications(query: OilLookupQuery): OilSpecification[] {
  const bodies = (query.bodyCodes ?? []).map(normalize);
  const engines = (query.engineCodes ?? []).map(normalize);
  const make = normalize(query.make ?? "");
  const model = normalize(query.model ?? "");
  const year = Number(query.modelYear);
  const identifier = normalize(query.vin);
  // Lixiang (Li Auto) нет ни в одном мировом каталоге (TecDoc, Olyslager,
  // RAVENOL). Все модели с ДВС — последовательные гибриды (EREV) с одним
  // бензиновым генератором; Mega — чистый электромобиль без моторного масла.
  const isLixiang = /^(LIXIANG|LIAUTO|LIXIANGAUTO|ЛИСЯН)$/.test(make);
  if (isLixiang && /^(ONE|L6|L7|L8|L9)/.test(model)) {
    const isOne = model.startsWith("ONE");
    return [{
      component: "Масло двигателя (range extender)",
      system: "engine",
      viscosity: "0W-20",
      approvals: ["API SP", "ILSAC GF-6A"],
      capacity: "",
      note: `Li Auto ${isOne ? "One, генератор 1.2T" : "L-серия, генератор 1.5T (L2E15M)"}. Масло меняется по наработке ДВС-генератора, а не по общему пробегу. Объём заправки Li Auto публично не публикует — заливать по щупу/электронному уровню по дилерской процедуре. Свежие партии допускают 0W-16 (API SQ) — сверить с сервисной книжкой конкретного авто.`,
      source: "Сервисные данные Li Auto (ручная запись CRM)",
      referenceProducts: [],
    }];
  }
  const isHondaInspireUa1 = make.includes("HONDA")
    && (model.includes("INSPIRE") || model.includes("SABER"))
    && (identifier.startsWith("UA1") || bodies.includes("UA1"))
    && (!year || (year >= 1994 && year <= 1998));
  if (isHondaInspireUa1) {
    return [
      {
        component: "Масло двигателя",
        system: "engine",
        viscosity: "SAE 5W-30 / 5W-40 / 10W-30 / 10W-40",
        approvals: ["API SL"],
        capacity: "4,0 л при сервисной замене",
        note: "Honda Inspire/Saber UA1, двигатель G20A. 5,2 л в архиве Honda — полная ёмкость системы, не объём обычной замены; итоговый уровень проверить щупом.",
        source: "Honda Archive + RAVENOL legacy Oil Finder",
        sourceUrl: HONDA_INSPIRE_UA1_RAVENOL,
        referenceProducts: [{ code: "RAVENOL-FO-5W30", name: "RAVENOL FO 5W-30", viscosity: "5W-30", standards: ["API SL"], sourceUrl: HONDA_INSPIRE_UA1_RAVENOL }],
      },
      {
        component: "Жидкость автоматической коробки",
        system: "transmission",
        transmissionType: "automatic",
        variantCode: "4AT · Honda UA1",
        viscosity: "ATF",
        approvals: ["Honda ATF-Z1", "Honda Z1"],
        capacity: "2,9 л при сливе и заправке",
        note: `Только жидкость с явной совместимостью Honda ATF-Z1/DW-1. Конфигурация G20A/4AT подтверждена Honda: ${HONDA_INSPIRE_UA1_ARCHIVE}`,
        source: "RAVENOL legacy Oil Finder",
        sourceUrl: HONDA_INSPIRE_UA1_RAVENOL,
        referenceProducts: [{ code: "RAVENOL-ATF-Z1", name: "RAVENOL ATF Type Z1", viscosity: "ATF", standards: ["Honda ATF-Z1"], sourceUrl: HONDA_INSPIRE_UA1_RAVENOL }],
      },
    ];
  }
  const isMercedesGl500 = (make.includes("MERCEDES") || query.vin.startsWith("WDC"))
    && (model.includes("GL500") || model.includes("GL550"));
  const mercedesSeries = query.vin.slice(3, 6);
  if (isMercedesGl500 && ((year >= 2006 && year <= 2009) || mercedesSeries === "164")) {
    return [{
      component: "Масло двигателя",
      system: "engine",
      viscosity: "SAE 5W-30 / 5W-40",
      approvals: ["MB-Approval 229.5"],
      capacity: "9,0 л с фильтром",
      note: "Mercedes-Benz GL 500 4MATIC X164, M273.963. Уровень обязательно проверить штатной процедурой после заправки.",
      source: "Mercedes-Benz Public Archive",
      sourceUrl: MERCEDES_GL500_X164_ARCHIVE,
    }];
  }
  if (isMercedesGl500 && ((year >= 2012 && year <= 2015) || mercedesSeries === "166")) {
    return [{
      component: "Масло двигателя",
      system: "engine",
      viscosity: "SAE 5W-30 / 5W-40",
      approvals: ["MB-Approval 229.5"],
      capacity: "8,5 л с фильтром",
      note: "Mercedes-Benz GL 500 4MATIC X166, M278.928. Уровень обязательно проверить штатной процедурой после заправки.",
      source: "Mercedes-Benz Public Archive",
      sourceUrl: MERCEDES_GL500_X166_ARCHIVE,
    }];
  }
  const isToyotaCorolla1zz = normalize(query.make ?? "") === "TOYOTA"
    && normalize(query.model ?? "").includes("COROLLA")
    && bodies.some((code) => code.startsWith("ZZE13"))
    && engines.some((code) => code === "1ZZFE")
    && (!query.modelYear || query.modelYear === "2002");

  if (isToyotaCorolla1zz) {
    const common = { source: "Официальное руководство Toyota Corolla 2002", sourceUrl: TOYOTA_COROLLA_2002_MANUAL };
    return [
      {
        ...common,
        component: "Масло двигателя",
        system: "engine",
        viscosity: "SAE 5W-30",
        approvals: ["API SJ Energy Conserving", "ILSAC"],
        capacity: "3,7 л с фильтром (3,5 л без фильтра)",
        note: query.modelYear === "2002"
          ? "Двигатель 1ZZ-FE, модельный год 2002. Итоговый уровень проверить щупом после запуска и выдержки."
          : "Данные официального руководства Corolla 2002 для 1ZZ-FE. Год этого VIN не подтверждён декодером — перед работой сверить техпаспорт.",
      },
      {
        ...common,
        component: "Масло механической коробки",
        system: "transmission",
        transmissionType: "manual",
        variantCode: "МКПП 5-ступ.",
        viscosity: "SAE 75W-90",
        approvals: ["API GL-4", "API GL-5"],
        capacity: "1,9 л",
        note: "Выберите только после подтверждения, что на автомобиле установлена механическая коробка.",
      },
      {
        ...common,
        component: "Жидкость автоматической коробки",
        system: "transmission",
        transmissionType: "automatic",
        variantCode: "АКПП 4-ступ.",
        viscosity: "ATF D-II / Dexron III",
        approvals: ["DEXRON III", "DEXRON II"],
        capacity: "до 3,1 л при сливе и заправке",
        note: "Это сервисный объём, а не полная сухая ёмкость. Тип коробки нужно подтвердить.",
      },
      {
        ...common,
        component: "Жидкость автоматической коробки",
        system: "transmission",
        transmissionType: "automatic",
        variantCode: "АКПП 3-ступ.",
        viscosity: "ATF D-II / Dexron III",
        approvals: ["DEXRON III", "DEXRON II"],
        capacity: "до 2,5 л + 1,4 л дифференциал",
        note: "Трёхступенчатая АКПП имеет отдельный объём дифференциала; тип коробки нужно подтвердить.",
      },
    ];
  }

  const isNissanAlmeraN15 = normalize(query.make ?? "") === "NISSAN"
    && normalize(query.model ?? "").includes("ALMERA")
    && bodies.some((code) => code === "N15")
    && engines.some((code) => code === "GA16DE");

  if (!isNissanAlmeraN15) return [];

  const common = {
    source: "Заводской сервис-мануал Nissan Almera N15",
    sourceUrl: NISSAN_N15_MANUAL,
  };
  return [
    {
      ...common,
      component: "Масло двигателя",
      system: "engine",
      viscosity: "SAE 10W-30",
      approvals: ["API SG", "API SH"],
      capacity: "3,2 л с фильтром (2,8 л без фильтра)",
      note: "Двигатель GA16DE. 10W-30 предпочтительно при температуре выше −20 °C; итоговый уровень проверить щупом.",
    },
    ...[
      ["RS5F30A", "2,8–3,0 л"],
      ["RS5F31A", "2,9–3,2 л"],
      ["RS5F32A", "3,7–3,9 л"],
    ].map(([variantCode, capacity]) => ({
      ...common,
      component: "Масло механической коробки",
      system: "transmission" as const,
      transmissionType: "manual" as const,
      variantCode,
      viscosity: "SAE 75W-90 / 80W-90",
      approvals: ["API GL-4"],
      capacity,
      note: "Точный код коробки нужно сверить по маркировке агрегата перед заливкой.",
    })),
    {
      ...common,
      component: "Жидкость автоматической коробки",
      system: "transmission",
      transmissionType: "automatic",
      variantCode: "RL4F03A",
      viscosity: "Nissan ATF или эквивалент",
      approvals: ["DEXRON-type ATF по мануалу"],
      capacity: "7,0 л — полная заправочная ёмкость",
      note: "При частичной замене фактически войдёт меньше. Объём фиксировать по слитой жидкости и процедуре проверки уровня.",
    },
  ];
}

async function rowsFor(query: OilLookupQuery): Promise<OilRow[]> {
  const db = getDb();
  const bodyCodes = [...new Set([
    ...(query.bodyCodes ?? []),
    query.vin.includes("-") ? query.vin.split("-")[0] : "",
  ].map(normalize).filter(Boolean))];
  const engineCodes = [...new Set((query.engineCodes ?? []).map(normalize).filter(Boolean))];

  if (bodyCodes.length && engineCodes.length) {
    return await db.prepare(`SELECT * FROM oil_specifications
      WHERE replace(replace(upper(body_code), '-', ''), ' ', '') IN (${placeholders(bodyCodes)})
        AND replace(replace(upper(engine_code), '-', ''), ' ', '') IN (${placeholders(engineCodes)})
      ORDER BY source_last_modified DESC`).all(...bodyCodes, ...engineCodes) as OilRow[];
  }

  const model = query.model?.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (model && engineCodes.length) {
    return await db.prepare(`SELECT * FROM oil_specifications
      WHERE replace(replace(lower(model_slug), '-', ''), ' ', '') = ?
        AND replace(replace(upper(engine_code), '-', ''), ' ', '') IN (${placeholders(engineCodes)})
      ORDER BY source_last_modified DESC`).all(model, ...engineCodes) as OilRow[];
  }
  return [];
}

export async function lookupLocalOemOil(query: OilLookupQuery): Promise<OilSpecification[]> {
  const curated = curatedSpecifications(query);
  if (curated.length) return curated;
  const seen = new Set<string>();
  const result: OilSpecification[] = [];
  for (const row of await rowsFor(query)) {
    const key = [row.body_code, row.engine_code, row.recommended_viscosity, row.capacity_with_filter_l].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    const allowed = stringArray(row.allowed_viscosities);
    const lastModified = row.source_last_modified ? `, редакция ${row.source_last_modified}` : "";
    result.push({
      component: "Моторное масло",
      system: "engine",
      viscosity: row.recommended_viscosity,
      approvals: stringArray(row.approvals),
      capacity: `${row.capacity_with_filter_l} л с фильтром (${row.capacity_without_filter_l} л без фильтра)`,
      note: `Toyota ${row.model}, ${row.body_code || "кузов не указан"}, ${row.engine_code || "двигатель не указан"}; допустимые вязкости: ${allowed.join(", ")}; рынок ${row.market}${lastModified}`,
      source: "Официальное руководство Toyota",
      sourceUrl: row.source_url,
    });
    if (result.length >= 8) break;
  }
  return result;
}
