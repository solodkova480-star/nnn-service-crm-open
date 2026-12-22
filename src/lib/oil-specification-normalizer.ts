import type { OilSpecification } from "@/lib/oil-provider-chain";

type JsonRecord = Record<string, unknown>;

const RESULT_KEYS = [
  "oilSpecifications",
  "recommendations",
  "fluids",
  "lubricants",
  "maintenanceItems",
  "items",
  "results",
  "data",
];

const COMPONENT_KEYS = [
  "component",
  "item",
  "name",
  "fluidType",
  "application",
  "assembly",
  "group",
  "systemName",
  "ItemMPText",
];

const REQUIRED_APPROVAL_KEYS = [
  "requiredApprovals",
  "requiredSpecifications",
  "requiredStandards",
  "oemRequirements",
  "manufacturerRequirements",
  "oemApprovals",
  "manufacturerApprovals",
  "manufacturerSpecifications",
  "approvalsRequired",
];

const APPROVAL_KEYS = [
  "approvals",
  "specifications",
  "standards",
  "approval",
  "qualityRequirements",
  "norms",
];

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function valueFrom(record: JsonRecord, aliases: string[]): unknown {
  for (const alias of aliases) {
    if (Object.prototype.hasOwnProperty.call(record, alias)) return record[alias];
  }
  const byLowerCase = new Map(Object.keys(record).map((key) => [key.toLowerCase(), key]));
  for (const alias of aliases) {
    const actualKey = byLowerCase.get(alias.toLowerCase());
    if (actualKey) return record[actualKey];
  }
  return undefined;
}

function valuesFrom(record: JsonRecord, aliases: string[]): unknown[] {
  const aliasesLower = new Set(aliases.map((alias) => alias.toLowerCase()));
  return Object.entries(record)
    .filter(([key, value]) => aliasesLower.has(key.toLowerCase()) && value !== null && value !== undefined && value !== "")
    .map(([, value]) => value);
}

/**
 * Ссылка на источник — только http(s). ИИ иногда вместо адреса пишет
 * «руководство по эксплуатации»: такая строка не откроется по клику, а в базе
 * заказов CHECK пропускает лишь пустую строку или http(s) — весь заказ падал.
 */
export function httpUrlOrEmpty(value: unknown): string {
  const candidate = typeof value === "string" ? value.trim() : "";
  return /^https?:\/\/\S+$/i.test(candidate) && candidate.length <= 500 ? candidate : "";
}

function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(", ");
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (!isRecord(value)) return "";
  return text(valueFrom(value, ["text", "label", "name", "description", "code", "value", "number"]));
}

function ownScalarFields(record: JsonRecord): JsonRecord {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => !Array.isArray(value) && !isRecord(value)));
}

function records(payload: unknown, inherited: JsonRecord = {}): JsonRecord[] {
  if (Array.isArray(payload)) return payload.flatMap((item) => records(item, inherited));
  if (!isRecord(payload)) return [];

  const context = { ...inherited, ...ownScalarFields(payload) };
  for (const key of RESULT_KEYS) {
    const nested = valueFrom(payload, [key]);
    if (nested === undefined || nested === payload) continue;
    const result = records(nested, context);
    if (result.length) return result;
  }
  return [{ ...inherited, ...payload }];
}

function splitStandards(value: string): string[] {
  return value
    .split(/[\r\n;,|•·]+|\s+\/\s+/)
    .map((part) => part.replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, "").replace(/\s+/g, " ").trim())
    .filter((part) => part.length > 1);
}

function standardEntries(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(standardEntries);
  if (typeof value === "string" || typeof value === "number") return splitStandards(String(value));
  if (!isRecord(value)) return [];

  const family = text(valueFrom(value, ["family", "type", "standardName", "approvalName", "name", "label"]));
  const code = text(valueFrom(value, ["code", "number", "value", "grade", "specification", "standard"]));
  if (family || code) {
    const combined = family && code && !family.toUpperCase().includes(code.toUpperCase())
      ? `${family} ${code}`
      : family || code;
    return splitStandards(combined);
  }

  return Object.entries(value).flatMap(([key, nested]) => {
    if (/^(?:id|key|order|sort|language|country)$/i.test(key)) return [];
    if (typeof nested === "string" || typeof nested === "number") {
      const nestedText = String(nested).trim();
      if (!nestedText) return [];
      return splitStandards(/^(?:api|acea|ilsac|vw|mb|bmw|gm|ford|psa|renault|dexron|mercon|jaso)$/i.test(key)
        ? `${key.toUpperCase()} ${nestedText}`
        : nestedText);
    }
    return standardEntries(nested);
  });
}

function uniqueStandards(sourceValues: unknown[]): string[] {
  const seen = new Set<string>();
  return sourceValues.flatMap(standardEntries).filter((entry) => {
    const key = entry.toUpperCase().replace(/[^A-ZА-Я0-9]+/g, "");
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function requiredApprovals(record: JsonRecord): string[] {
  // Generic `standards`/`specifications` fields commonly describe the PDS of a
  // recommended brand product. Only fields whose schema explicitly identifies
  // a vehicle/OEM requirement are allowed to confirm a catalogue match.
  return uniqueStandards(valuesFrom(record, REQUIRED_APPROVAL_KEYS));
}

function referenceProducts(record: JsonRecord, source: string, viscosity: string): OilSpecification["referenceProducts"] {
  const standards = uniqueStandards(valuesFrom(record, APPROVAL_KEYS));
  if (!standards.length) return undefined;
  const productName = text(valueFrom(record, [
    "productName",
    "recommendedProduct",
    "recommendationName",
    "tradeName",
    "brandProduct",
  ])) || `${source} · справочная рекомендация`;
  const code = text(valueFrom(record, ["productCode", "articleNumber", "sku", "materialNumber", "productId"]));
  const sourceUrl = httpUrlOrEmpty(text(valueFrom(record, ["sourceUrl", "url", "referenceUrl"]))) || undefined;
  return [{ code, name: productName, viscosity, standards, sourceUrl }];
}

function formatLiters(value: number): string {
  return Number(value.toFixed(3)).toLocaleString("ru-KZ", { maximumFractionDigits: 3, useGrouping: false });
}

function normalizeCapacityUnits(value: string, separateUnit: string): string {
  let result = value.trim();
  const unit = separateUnit.trim();
  const hasKnownUnit = /(?:\b(?:millilit(?:er|re)s?|ml|ccm)\b|мл|\b(?:lit(?:er|re)s?|ltr|lt|l)\b|л)/i.test(result);
  if (result && unit && !hasKnownUnit) result = `${result} ${unit}`;

  const number = String.raw`\d+(?:[.,]\d+)?`;
  const mlUnit = String.raw`(?:ml|millilit(?:er|re)s?|мл)`;
  result = result.replace(new RegExp(`(${number})\\s*[-–—]\\s*(${number})\\s*${mlUnit}\\.?`, "gi"), (_, min: string, max: string) => {
    return `${formatLiters(Number(min.replace(",", ".")) / 1000)}-${formatLiters(Number(max.replace(",", ".")) / 1000)} л`;
  });
  result = result.replace(new RegExp(`(${number})\\s*${mlUnit}\\.?`, "gi"), (_, amount: string) => {
    return `${formatLiters(Number(amount.replace(",", ".")) / 1000)} л`;
  });
  result = result.replace(new RegExp(`(${number})\\s*[-–—]\\s*(${number})\\s*(?:lit(?:er|re)s?|ltr|lt|l|л)\\.?`, "gi"), (_, min: string, max: string) => {
    return `${formatLiters(Number(min.replace(",", ".")))}-${formatLiters(Number(max.replace(",", ".")))} л`;
  });
  result = result.replace(new RegExp(`(${number})\\s*(?:lit(?:er|re)s?|ltr|lt|l|л)\\.?`, "gi"), (_, amount: string) => {
    return `${formatLiters(Number(amount.replace(",", ".")))} л`;
  });
  return result.replace(/\s+/g, " ").trim();
}

function capacity(record: JsonRecord): string {
  const raw = valueFrom(record, ["capacity", "quantity", "volume", "fillQuantity", "serviceFill", "ValueText"]);
  let capacityValue = text(raw);
  let capacityUnit = text(valueFrom(record, ["capacityUnit", "quantityUnit", "volumeUnit", "unit", "unitText", "ADQuantityTextStr"]));

  if (isRecord(raw)) {
    const minimum = text(valueFrom(raw, ["minimum", "min", "from"]));
    const maximum = text(valueFrom(raw, ["maximum", "max", "to"]));
    capacityValue = minimum && maximum
      ? `${minimum}-${maximum}`
      : text(valueFrom(raw, ["value", "amount", "quantity", "volume", "text", "label"]));
    capacityUnit ||= text(valueFrom(raw, ["unit", "unitText", "uom"]));
  }
  return normalizeCapacityUnits(capacityValue, capacityUnit);
}

function explicitSystem(record: JsonRecord): string {
  return text(valueFrom(record, ["system", "systemType", "componentType", "fluidSystem", "maintenanceGroup", "ItemMPType"]));
}

function inferSystem(record: JsonRecord, component: string, viscosity: string, requiredApprovals: string[]): OilSpecification["system"] | null {
  const explicit = explicitSystem(record);
  const categoryText = `${explicit} ${component}`;
  if (/cool(?:ant|ing)|antifreeze|brake fluid|clutch fluid|power steering|steering hydraulic|adblue|air conditioning|refrigerant|охлажд|антифриз|тормозн|гидроусил/i.test(categoryText)) return null;
  if (/differential|final drive|transfer case|axle oil|раздат|дифференциал|главн(?:ая|ой) передач/i.test(categoryText)) return null;
  if (/engine|motor oil|crankcase|двигател|моторн/i.test(categoryText)) return "engine";
  if (/transmission|transaxle|gearbox|gear oil|automatic\s+(?:gear|trans)|manual\s+(?:gear|trans)|\bATF\b|\bCVT\b|\bDCT\b|\bDSG\b|короб|трансмисс|вариатор|акпп|мкпп/i.test(categoryText)) return "transmission";

  const evidence = `${viscosity} ${requiredApprovals.join(" ")}`;
  if (/\b(?:ATF|CVT|DCT|DSG|MTF|DEXRON|MERCON)\b|\b(?:70|75|80|85|90)W(?:[- ]?\d{2,3})?\b|\bGL[- ]?[345]\b/i.test(evidence)) return "transmission";
  if (/\b(?:0|5|10|15|20|25)W[- ]?(?:8|12|16|20|30|40|50|60)\b|\b(?:API\s+[SCK]|ACEA|ILSAC)\b/i.test(evidence)) return "engine";
  return null;
}

function inferTransmissionType(record: JsonRecord, signal: string): "manual" | "automatic" | undefined {
  const explicit = text(valueFrom(record, ["transmissionType", "gearboxType", "transaxleType", "shiftType", "subType"]));
  const evidence = `${explicit} ${signal}`;
  if (/automatic|semi[- ]?automatic|auto\.?\s*trans|\bATF\b|\bCVT\b|\bDCT\b|\bDSG\b|dual[- ]clutch|powershift|tiptronic|steptronic|автомат|вариатор|робот|акпп/i.test(evidence)) return "automatic";
  if (/manual|standard transmission|\bMTF\b|механич|ручн|мкпп/i.test(evidence)) return "manual";
  if (/\b(?:70|75|80|85|90)W(?:[- ]?\d{2,3})?\b|\bGL[- ]?[345]\b/i.test(evidence)) return "manual";
  return undefined;
}

function cleanVariant(value: string): string {
  return value.replace(/\s+/g, " ").replace(/^[\s·:,-]+|[\s·:,-]+$/g, "").slice(0, 80);
}

function transmissionVariant(record: JsonRecord, component: string, viscosity: string, transmissionType: "manual" | "automatic" | undefined): string {
  const explicit = text(valueFrom(record, [
    "variantCode",
    "transmissionCode",
    "gearboxCode",
    "transaxleCode",
    "assemblyCode",
    "unitCode",
    "componentCode",
    "ItemMPCode",
  ]));
  if (explicit && !/^\d+$/.test(explicit)) return cleanVariant(explicit);

  const code = `${component} ${text(valueFrom(record, ["note", "notes", "description", "AddTextStr"]))}`.match(
    /\b(?:\d{1,2}HP\d{2,3}|722\.\d+|[A-Z]{1,4}\d{2,4}[A-Z0-9.-]*|\d{2,3}[A-Z]{1,3})\b/i,
  )?.[0];
  if (code) return cleanVariant(code.toUpperCase());

  const typeLabel = transmissionType === "automatic" ? "АКПП" : transmissionType === "manual" ? "МКПП" : "КПП";
  const detail = viscosity || component.replace(/^(?:transmission|transaxle|gearbox|gear oil|коробка передач)\s*[-:·,]?\s*/i, "");
  return cleanVariant(detail ? `${typeLabel} · ${detail}` : typeLabel);
}

/**
 * Converts licensed Olyslager/TecRMI response variants into the CRM's stable
 * two-system contract. Only engine and gearbox records are returned: other
 * service fluids must never be offered as engine/transmission oil.
 */
export function normalizeOilSpecifications(payload: unknown, source: string): OilSpecification[] {
  return records(payload).flatMap((item) => {
    const componentText = text(valueFrom(item, COMPONENT_KEYS));
    const viscosity = text(valueFrom(item, ["viscosity", "sae", "grade", "fluidGrade", "quality", "QualColTextStr"]));
    const approvals = requiredApprovals(item);
    const normalizedCapacity = capacity(item);
    const system = inferSystem(item, componentText, viscosity, approvals);
    if (!system || (!viscosity && !approvals.length && !normalizedCapacity)) return [];

    const note = text(valueFrom(item, ["note", "notes", "description", "additionalText", "AddTextStr"]));
    const transmissionType = system === "transmission"
      ? inferTransmissionType(item, `${componentText} ${viscosity} ${approvals.join(" ")}`)
      : undefined;
    const component = componentText || (system === "engine" ? "Двигатель" : "Коробка передач");

    return [{
      component,
      system,
      variantCode: system === "transmission" ? transmissionVariant(item, component, viscosity, transmissionType) : undefined,
      transmissionType,
      viscosity,
      approvals,
      capacity: normalizedCapacity,
      note,
      source,
      sourceUrl: httpUrlOrEmpty(text(valueFrom(item, ["sourceUrl", "url", "referenceUrl"]))) || undefined,
      serviceInterval: text(valueFrom(item, ["serviceInterval", "changeInterval", "interval"])) || undefined,
      referenceProducts: referenceProducts(item, source, viscosity),
    }];
  });
}
