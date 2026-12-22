import type { OilSpecification } from "./oil-provider-chain.ts";
import {
  FILTER_LABELS,
  findTransmissionFluids,
  KIND_LABELS,
  type GearboxKind,
  type TransmissionFluidReference,
} from "./transmission-fluid-reference.ts";

/**
 * Допуск коробки поверх того, что нашли каталоги.
 *
 * Мировые каталоги отвечают про коробку одним словом — «ATF». Для двигателя
 * такой ответ ещё как-то работает (вязкость всё-таки названа), а для коробки он
 * пустой: ATF WS, T-IV, NS-3, SP-IV и Dexron VI — это пять разных жидкостей,
 * и путать их нельзя. Здесь ответ каталога дополняется заводской
 * спецификацией из локального справочника, а если каталог про коробку смолчал
 * вовсе — справочник отвечает сам.
 */

function specificationText(specification: OilSpecification): string {
  return `${specification.component} ${specification.variantCode ?? ""} ${specification.viscosity} ${specification.approvals.join(" ")} ${specification.note ?? ""}`;
}

/**
 * Каталог часто называет агрегат прямо: «DSG 0AM (DQ200) 7/1», «722.9».
 * Это сильнее любого угадывания по типу: у одной марки бывает сухой и мокрый
 * робот с несовместимыми жидкостями, и путать их нельзя.
 */
function matchByGearboxCode(
  specification: OilSpecification,
  references: TransmissionFluidReference[],
): TransmissionFluidReference | undefined {
  const text = specificationText(specification).toUpperCase().replace(/[^A-Z0-9]/g, "");
  return references.find((entry) => {
    if (!entry.gearboxCode) return false;
    const code = entry.gearboxCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
    return code.length >= 4 && text.includes(code);
  });
}

function kindFromSpecification(specification: OilSpecification): GearboxKind | null {
  // Тип агрегата определяется по названию, коду и допускам — по тому, что
  // каталог утверждает о самой коробке. Свободная заметка сюда не идёт: в ней
  // перечисляются соседние модификации и рынки, и одного слова «CVT» в таком
  // перечислении хватало, чтобы автомат Chery опознался вариатором, а строка
  // про его собственную коробку исчезла с экрана.
  const text = [specification.component, specification.variantCode ?? "", specification.viscosity, specification.approvals.join(" ")].join(" ");
  if (/\bCVT\b|вариатор|lineartronic|multitronic|xtronic/i.test(text)) return "cvt";
  if (/\bDCT\b|\bDSG\b|dual[- ]?clutch|powershift|s[- ]?tronic|робот/i.test(text)) return "dct";
  if (/\bATF\b|\bDEXRON\b|\bMERCON\b|автомат|акпп/i.test(text)) return "automatic";
  if (/\bGL[- ]?[45]\b|\bMTF\b|механич|мкпп|\b\d{2}W[- ]?\d{2}\b/i.test(text)) return "manual";
  if (specification.transmissionType === "manual") return "manual";
  if (specification.transmissionType === "automatic") return "automatic";
  return null;
}

function referenceToSpecification(entry: TransmissionFluidReference): OilSpecification {
  const capacity = entry.drainRefillLitres
    ? `${entry.drainRefillLitres} л при частичной замене${entry.totalLitres ? ` (${entry.totalLitres} л полный объём)` : ""}`
    : entry.totalLitres ? `${entry.totalLitres} л полный объём` : "";
  return {
    component: KIND_LABELS[entry.kind],
    system: "transmission",
    variantCode: entry.gearboxCode ? `${KIND_LABELS[entry.kind]} · ${entry.gearboxCode}` : KIND_LABELS[entry.kind],
    transmissionType: entry.kind === "manual" ? "manual" : "automatic",
    viscosity: entry.fluid,
    approvals: entry.approvals,
    capacity,
    note: [entry.note, entry.warning, FILTER_LABELS[entry.filter]].filter(Boolean).join(" · "),
    source: entry.source,
    serviceInterval: entry.serviceIntervalKm ? `Замена каждые ${entry.serviceIntervalKm.toLocaleString("ru-KZ")} км` : undefined,
    referenceProducts: [],
  };
}

export type TransmissionEnrichmentQuery = { make?: string; model?: string; year?: number };

/**
 * Дополняет список спецификаций данными по коробке.
 *
 * Каталожная запись остаётся на месте — к ней дописываются заводские допуски,
 * объём частичной замены, интервал и предупреждение о несовместимости. Типы
 * агрегатов, про которые каталог не сказал ничего, добавляются отдельными
 * строками: у машины с вариатором менеджер должен видеть слово «вариатор», а
 * не безликое «Коробка передач».
 */
export function enrichTransmissionSpecifications(
  specifications: OilSpecification[],
  query: TransmissionEnrichmentQuery,
): OilSpecification[] {
  const references = findTransmissionFluids(query);
  if (!references.length) return specifications;

  const covered = new Set<GearboxKind>();
  const enriched = specifications.map((specification) => {
    if (specification.system !== "transmission") return specification;
    // Сначала по названию агрегата, и только потом по типу: «DSG DQ200» и
    // «DSG DQ250» — оба робот, но масло у них разное и невзаимозаменяемое.
    const kind = kindFromSpecification(specification);
    const entry = matchByGearboxCode(specification, references)
      ?? (kind ? references.find((candidate) => candidate.kind === kind) : undefined);
    if (!entry) return specification;
    covered.add(entry.kind);

    // Каталог назвал класс жидкости, справочник — конкретный допуск. Вязкость
    // каталога сохраняем, если она содержательнее одного слова «ATF».
    const catalogueViscosity = specification.viscosity.trim();
    const viscosity = catalogueViscosity && !/^(?:ATF|CVT|DCT|DSG|MTF)$/i.test(catalogueViscosity)
      ? catalogueViscosity
      : entry.fluid;
    const approvals = [...new Set([...specification.approvals, ...entry.approvals])];

    return {
      ...specification,
      component: specification.component || KIND_LABELS[entry.kind],
      viscosity,
      approvals,
      // Полный объём нужен так же, как частичный: сервис, который делает
      // полную замену, по одной цифре «3,5 л» зальёт вдвое меньше нужного.
      capacity: specification.capacity || (entry.drainRefillLitres
        ? `${entry.drainRefillLitres} л при частичной замене${entry.totalLitres ? ` (${entry.totalLitres} л полный объём)` : ""}`
        : entry.totalLitres ? `${entry.totalLitres} л полный объём` : ""),
      serviceInterval: specification.serviceInterval
        ?? (entry.serviceIntervalKm ? `Замена каждые ${entry.serviceIntervalKm.toLocaleString("ru-KZ")} км` : undefined),
      note: [specification.note, entry.warning, FILTER_LABELS[entry.filter]].filter(Boolean).join(" · "),
    };
  });

  const missing = references.filter((entry) => !covered.has(entry.kind));
  const combined = [...enriched, ...missing.map(referenceToSpecification)];

  // Позиция коробки без вязкости и без допусков менеджеру бесполезна: он
  // видит строку «Коробка передач» и не знает, что заливать. Если справочник
  // по этой машине что-то знает, такие пустышки только мешают выбрать.
  const meaningful = combined.filter((specification) => {
    if (specification.system !== "transmission") return true;
    return Boolean(specification.viscosity.trim() || specification.approvals.length);
  });

  // Каталоги нередко отдают одну и ту же коробку дважды (разные рынки, разные
  // строки прайса). После дописывания допуска такие строки становятся
  // неотличимы — оставляем одну.
  const seen = new Set<string>();
  return meaningful.filter((specification) => {
    if (specification.system !== "transmission") return true;
    const key = [specification.viscosity.trim().toLowerCase(), [...specification.approvals].sort().join("|").toLowerCase()].join("::");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Что сказать про фильтр коробки, когда артикул не подобрался.
 *
 * Пустая строка «фильтр АКПП: не найден» отправляет механика искать деталь,
 * которой у половины коробок нет вовсе: у сухих роботов фильтра нет по
 * конструкции, у части автоматов он несъёмный и меняется поддоном в сборе.
 * Ответ «искать нечего» экономит полчаса на каждой такой машине, а честное
 * «фильтр сменный, артикул не подобрался» говорит механику, что деталь всё же
 * нужна и её надо найти по каталогу вручную.
 */
export function transmissionFilterNotes(
  query: TransmissionEnrichmentQuery,
  foundFilters: number,
  specifications: OilSpecification[] = [],
): string[] {
  const references = findTransmissionFluids(query);
  if (!references.length) {
    // Справочник про эту машину не знает ничего. Пока карточка фильтра коробки
    // была скрыта, молчание никому не мешало; теперь менеджер видит пустую
    // карточку и не понимает, фильтра нет или его не нашли. Говорим прямо —
    // но только когда и артикулов нет: с артикулами карточка и так понятна.
    return foundFilters ? [] : ["По коробке этой машины у CRM нет заводских данных — сверьте тип фильтра по руководству, случайный артикул подставлять нельзя."];
  }

  // У марки в справочнике бывает несколько агрегатов: у Corolla и автомат, и
  // вариатор, у Polo два разных робота. На карточке машины это превращалось в
  // три строки подряд, из которых к ней относится одна, а какая именно —
  // менеджеру решать самому. Поэтому сначала смотрим, какой агрегат для этой
  // машины назвал каталог: если он ответил, говорим только про него.
  //
  // Важно, какие именно спецификации сюда передают: те, что пришли от
  // каталогов, а не те, что справочник дописал сам. Справочник добавляет
  // строку на каждый свой тип агрегата, и по дописанному набору «подобранным»
  // оказывается всё подряд — сужение не сработало бы ни разу.
  //
  // Каталог промолчал — показываем всё, что знаем: лишняя строка лучше, чем
  // молчание про несъёмный фильтр.
  const picked = new Set<GearboxKind>();
  const pickedEntries = new Set<TransmissionFluidReference>();
  for (const specification of specifications) {
    if (specification.system !== "transmission") continue;
    const kind = kindFromSpecification(specification);
    if (kind) picked.add(kind);
    // Название агрегата в спецификации сильнее его типа: у Polo и сухой робот
    // DQ200, и мокрый DQ250 — оба «робот», но фильтр есть только у второго.
    const byCode = matchByGearboxCode(specification, references);
    if (byCode) pickedEntries.add(byCode);
  }

  const notes: string[] = [];
  const ambiguous = new Set<GearboxKind>();
  // Механику обычно пропускаем: у машины с автоматом строка про неё лишняя,
  // сервис меняет жидкость в автомате. Но когда других агрегатов у машины нет
  // вовсе — старые Lada, Niva, Samara — молчать нельзя: менеджер видел пустую
  // карточку и не понимал, фильтра нет или его просто не нашли.
  const onlyManual = references.every((entry) => entry.kind === "manual");
  for (const entry of references) {
    if (entry.kind === "manual" && !onlyManual) continue;
    if (entry.kind === "manual") {
      // Осторожно с формулировкой. То, что в справочнике по этой машине есть
      // только механика, не значит, что автомата у неё не бывало: у старых
      // Sunny и Bluebird он был, просто заводских данных по нему у нас нет.
      // Обещать «фильтра нет» в таком случае нельзя — механик поверит и не
      // станет искать деталь, которая в его машине есть.
      notes.push(`${KIND_LABELS.manual}: фильтра коробки нет по конструкции. Если у машины автомат или вариатор — заводских данных по нему у CRM нет, сверьте по коробке.`);
      continue;
    }
    if (pickedEntries.size ? !pickedEntries.has(entry) : picked.size && !picked.has(entry.kind)) continue;
    // Когда у типа несколько агрегатов (сухой и мокрый робот), в заметке
    // нужен код: иначе две строки про «робот» противоречат друг другу.
    const sameKind = references.filter((candidate) => candidate.kind === entry.kind).length;
    const label = sameKind > 1 && entry.gearboxCode
      ? `${KIND_LABELS[entry.kind]} ${entry.gearboxCode}`
      : KIND_LABELS[entry.kind];
    // Записи одного типа без различающего кода и с разным видом фильтра.
    // Такое даёт перекрытие годов: у Hyundai и Kia границей 2010-2011 идут
    // «АКПП, фильтр несъёмный» и «АКПП, фильтр сменный», и обе подходят машине
    // 2011 года. Две одинаково подписанные строки, противоположные по смыслу,
    // хуже одной честной: механик всё равно пойдёт смотреть на коробку, но
    // сначала потратит время на выбор между ними. Полу с кодами агрегата это
    // не касается: там строки различимы и обе верны.
    if (!entry.gearboxCode && references.some((candidate) =>
      candidate !== entry && candidate.kind === entry.kind && !candidate.gearboxCode && candidate.filter !== entry.filter)) {
      ambiguous.add(entry.kind);
      continue;
    }
    if (entry.filter === "none") {
      notes.push(`${label}: сменного фильтра нет по конструкции — искать не нужно.`);
    } else if (entry.filter === "integrated") {
      notes.push(`${label}: фильтр несъёмный. Меняется поддон в сборе либо промывается сетка — отдельного артикула фильтра нет.`);
    } else if (!foundFilters) {
      notes.push(`${label}: фильтр меняется вместе с жидкостью, но артикул по этой машине не подобрался — подберите по каталогу вручную.`);
    } else {
      // Артикул есть, и фильтр действительно сменный. Сказать об этом надо
      // прямо: у соседних машин той же марки фильтр бывает несъёмным, и
      // механик, привыкший к промывке сетки, должен видеть, что здесь другой
      // случай — деталь заказывается и ставится новая.
      notes.push(`${label}: фильтр сменный — меняется вместе с жидкостью.`);
    }
  }
  for (const kind of ambiguous) {
    notes.push(`${KIND_LABELS[kind]}: по годам выпуска подходят два разных агрегата — у одного фильтр сменный, у другого несъёмный. Сверьте по коробке, прежде чем заказывать деталь.`);
  }
  return [...new Set(notes)];
}
