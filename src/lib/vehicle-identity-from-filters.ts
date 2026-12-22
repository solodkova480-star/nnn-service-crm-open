import type { ServiceFilterRecommendations } from "@/lib/vehicle-lookup";

/**
 * Фильтровые каталоги почти всегда находят машину точнее, чем справочники
 * масла: они опознают конкретную модификацию и пишут её прямо в ссылку на
 * артикул. У WIX Europe это `engType=2C-T&cc=1975&kw=65`, у LYNXauto —
 * `modification=2.0 TD (CT190_) (2C-T)`, у SCT — текст заметки.
 *
 * Отсюда достаётся код двигателя, кузов, объём и топливо, чтобы повторить
 * подбор масла уже со знанием мотора. Именно так лечится случай, когда
 * фильтры для машины найдены, а масло — нет.
 */

export type VehicleIdentityHint = {
  engineCode?: string;
  bodyCode?: string;
  engineVolumeCc?: number;
  powerKw?: number;
  fuelType?: "gasoline" | "diesel";
  source: string;
};

/** Код двигателя: латиница, цифры и дефисы, 3–12 символов (2C-T, 3S-FE, 1KZ-TE). */
const ENGINE_CODE = /^[A-Z0-9]{1,6}(?:-[A-Z0-9]{1,6}){0,2}$/;

function cleanCode(value: string | null | undefined): string | undefined {
  const code = (value ?? "").trim().toUpperCase().replace(/\s+/g, "");
  if (!code || code.length < 3 || code.length > 14) return undefined;
  if (!ENGINE_CODE.test(code)) return undefined;
  // Отсекаем «коды», которые на самом деле объём или мощность.
  if (/^\d+$/.test(code)) return undefined;
  return code;
}

function positiveNumber(value: string | null | undefined, max: number): number | undefined {
  const parsed = Number((value ?? "").replace(",", "."));
  return Number.isFinite(parsed) && parsed > 0 && parsed <= max ? Math.round(parsed) : undefined;
}

/** Дизель по маркерам модификации: «2.0 TD», «TDI», «D-4D», «CRDi», «dCi». */
function fuelFromText(text: string): "gasoline" | "diesel" | undefined {
  const upper = text.toUpperCase();
  if (/\b(TD|TDI|TDCI|HDI|CDI|CRDI|DCI|D-?4D|JTD|DIESEL|TURBODIESEL|BLUEHDI|SKYACTIV-?D|DTI)\b/.test(upper)) return "diesel";
  if (/\b(TSI|TFSI|GDI|MPI|VTEC|VVT-?I|PETROL|GASOLINE|BENZIN|ECOBOOST)\b/.test(upper)) return "gasoline";
  return undefined;
}

function fromWixEurope(url: URL): VehicleIdentityHint | null {
  const engineCode = cleanCode(url.searchParams.get("engType"));
  const submodel = url.searchParams.get("vehicleSubmodel") ?? "";
  const hint: VehicleIdentityHint = {
    engineCode,
    engineVolumeCc: positiveNumber(url.searchParams.get("cc"), 12_000),
    powerKw: positiveNumber(url.searchParams.get("kw"), 1_500),
    fuelType: fuelFromText(submodel),
    source: "WIX Europe",
  };
  return hint.engineCode || hint.engineVolumeCc ? hint : null;
}

function fromLynx(url: URL): VehicleIdentityHint | null {
  // modification=«2.0 TD (CT190_)  (2C-T)» — в скобках сначала кузов, затем мотор.
  const modification = url.searchParams.get("modification") ?? "";
  const groups = [...modification.matchAll(/\(([^)]+)\)/g)].map((match) => match[1].trim());
  let engineCode: string | undefined;
  let bodyCode: string | undefined;
  for (const group of groups) {
    const code = cleanCode(group.replace(/_+$/, ""));
    if (!code) continue;
    // Кузовной код у японцев заканчивается подчёркиванием или цифрой серии.
    if (!engineCode && /-/.test(group)) engineCode = code;
    else if (!bodyCode) bodyCode = code;
  }
  if (!engineCode && groups.length) engineCode = cleanCode(groups[groups.length - 1]);
  const power = url.searchParams.get("power_engine") ?? "";
  const hint: VehicleIdentityHint = {
    engineCode,
    bodyCode,
    engineVolumeCc: (() => {
      const litres = modification.match(/(\d)[.,](\d)/);
      return litres ? Number(`${litres[1]}.${litres[2]}`) * 1000 : undefined;
    })(),
    powerKw: positiveNumber(power.split(/[^\d]/)[0], 1_500),
    fuelType: fuelFromText(modification),
    source: "LYNXauto",
  };
  return hint.engineCode || hint.bodyCode ? hint : null;
}

/** Заметка источника вида «модификация «2.0 TD (CT190G)»» — оттуда кузов и топливо. */
function fromNote(note: string, source: string): VehicleIdentityHint | null {
  const quoted = note.match(/«([^»]+)»/g)?.map((part) => part.slice(1, -1)) ?? [];
  for (const candidate of quoted) {
    const inner = candidate.match(/\(([^)]+)\)/)?.[1];
    const code = cleanCode(inner);
    if (code) {
      return { bodyCode: code, engineVolumeCc: (() => {
        const litres = candidate.match(/(\d)[.,](\d)/);
        return litres ? Number(`${litres[1]}.${litres[2]}`) * 1000 : undefined;
      })(), fuelType: fuelFromText(candidate), source };
    }
  }
  return null;
}

function merge(target: VehicleIdentityHint, extra: VehicleIdentityHint): VehicleIdentityHint {
  return {
    engineCode: target.engineCode ?? extra.engineCode,
    bodyCode: target.bodyCode ?? extra.bodyCode,
    engineVolumeCc: target.engineVolumeCc ?? extra.engineVolumeCc,
    powerKw: target.powerKw ?? extra.powerKw,
    fuelType: target.fuelType ?? extra.fuelType,
    source: target.source === extra.source ? target.source : `${target.source} + ${extra.source}`,
  };
}

/**
 * Собирает признаки машины из уже найденных фильтров. Возвращает null, если
 * ни один источник не опознал модификацию.
 */
export function identifyVehicleFromFilters(
  filters: ServiceFilterRecommendations,
  notes: Array<{ note?: string; label?: string }> = [],
): VehicleIdentityHint | null {
  let result: VehicleIdentityHint | null = null;
  for (const items of Object.values(filters)) {
    for (const item of items ?? []) {
      const raw = (item as { url?: string }).url ?? "";
      if (!raw) continue;
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        continue;
      }
      const host = url.hostname.toLowerCase();
      const hint = host.includes("wixeurope") ? fromWixEurope(url)
        : host.includes("lynxauto") ? fromLynx(url)
        : null;
      if (hint) result = result ? merge(result, hint) : hint;
    }
  }
  for (const source of notes) {
    const hint = fromNote(source.note ?? "", source.label ?? "каталог");
    if (hint) result = result ? merge(result, hint) : hint;
  }
  return result;
}
