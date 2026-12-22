import { findChinaEngine } from "./china-market-models.ts";

export type VehicleProfileSignals = {
  bodyCodes: string[];
  engineCodes?: string[];
  enginePowerKw?: string;
  fuelType?: "gasoline" | "diesel";
  market?: "eu" | "rus" | "usa" | "mex" | "asia";
  confidence: "high" | "medium" | "low";
  reason: string;
};

const normalized = (value: string | undefined) => (value ?? "").trim().toUpperCase();

export function inferVehicleProfile(input: { vin?: string; make?: string; model?: string; year?: string; engineDisplacementCc?: string; enginePowerKw?: string; fuelType?: "gasoline" | "diesel" }): VehicleProfileSignals {
  const vin = normalized(input.vin).replace(/[^A-Z0-9]/g, "");
  const make = normalized(input.make);
  const model = normalized(input.model);
  const year = Number(input.year);
  const displacement = Number(input.engineDisplacementCc);
  const bodyCodes: string[] = [];

  // Japanese domestic vehicles commonly have a frame/chassis number rather
  // than an ISO 3779 VIN. UA1-xxxxxxx and UA1xxxxxxx are equivalent here.
  if (/^UA1\d{7,}$/.test(vin) && make.includes("HONDA") && /INSPIRE|SABER/.test(model)
    && year >= 1994 && year <= 1998 && displacement >= 1900 && displacement <= 2050) {
    return {
      bodyCodes: ["UA1"],
      engineCodes: ["G20A"],
      enginePowerKw: input.enginePowerKw || "118",
      fuelType: "gasoline",
      market: "asia",
      confidence: "high",
      reason: "FRAME UA1, Honda Inspire/Saber 1994–1998 и двигатель 2,0 л",
    };
  }

  // 4S4 is Subaru of Indiana's passenger-vehicle WMI. On the fourth-generation
  // Outback the first two VDS characters are the catalogue body family (BR).
  // Keep this rule deliberately narrow: VDS positions are manufacturer-specific
  // and must never be copied to an unrelated WMI or Subaru model.
  if (/^4S4[A-HJ-NPR-Z0-9]{14}$/.test(vin) && make.includes("SUBARU")) {
    const vdsBodyCode = vin.slice(3, 5);
    const isOutbackBr = model.includes("OUTBACK") && vdsBodyCode === "BR";
    return {
      bodyCodes: isOutbackBr ? ["BR"] : [],
      enginePowerKw: input.enginePowerKw || undefined,
      fuelType: input.fuelType,
      market: "usa",
      confidence: isOutbackBr ? "high" : "medium",
      reason: isOutbackBr
        ? "WMI 4S4 (рынок USA) и кузов BR из VDS Subaru Outback"
        : "WMI 4S4 определяет Subaru американского рынка; код кузова не подтверждён",
    };
  }

  if (/VOLKSWAGEN|\bVW\b/.test(make) && /^(?:XW8|WVW|3VW)/.test(vin) && vin.length === 17) {
    const platform = vin.slice(6, 8);
    if (!platform.includes("Z")) bodyCodes.push(platform, `${platform}2`);
  }

  // XW8 Jetta 1K of this production period was the Russian-market 1.6 MPI
  // configuration. The VIN supplies the 1K platform while the registration
  // document supplies the displacement; together they exclude TDI/MultiFuel.
  if (vin.startsWith("XW8") && model.includes("JETTA") && bodyCodes.includes("1K") && year >= 2008 && year <= 2010 && displacement >= 1550 && displacement <= 1620) {
    return {
      bodyCodes,
      enginePowerKw: input.enginePowerKw || "75",
      fuelType: "gasoline",
      market: "rus",
      confidence: "high",
      reason: "VIN XW8, платформа 1K, 2010 год и двигатель 1,6 л",
    };
  }

  // Smartstream G1.5 MPi (1 497 см³, 84 кВт): единственный мотор такого объёма у
  // Kia Seltos/KX3 и Hyundai Creta/ix25 2020+ (Индия и Китай). Каталоги TecDoc
  // его не знают — на китайскую Seltos подставлялись фильтры от 1.6 MPi (G4FG),
  // а масло бралось от чужого мотора. Код даёт справочник «двигатель → масло»
  // (0W-20 API SP) и запрещает каталогам подменять мотор.
  const power = Number(input.enginePowerKw);
  if (/KIA|HYUNDAI/.test(make) && /SELTOS|KX3|CRETA|IX25/.test(model) && year >= 2019
    && displacement >= 1490 && displacement <= 1500 && (!Number.isFinite(power) || power === 0 || (power >= 80 && power <= 88))
    && input.fuelType !== "diesel") {
    return {
      bodyCodes,
      engineCodes: ["G4FL"],
      enginePowerKw: input.enginePowerKw || "84",
      fuelType: "gasoline",
      market: vin.startsWith("L") ? "asia" : undefined,
      confidence: "high",
      reason: `${make.includes("KIA") ? "Kia" : "Hyundai"} ${model.charAt(0)}${model.slice(1).toLowerCase()} ${year}, 1 497 см³ — Smartstream G1.5 MPi (G4FL)${vin.startsWith("L") ? ", китайская сборка" : ""}`,
    };
  }

  // Китайская сборка мировой марки: мотор — по справочнику моделей рынка КНР
  // (марка, модель, год, см³, кВт). Только для VIN на «L» или модели, которой
  // вне Китая нет (Lavida, Mistra…): корейскому или европейскому близнецу — и
  // машине без VIN — китайский мотор не приписываем. Код кузова строки в
  // профиль не идёт: каталоги TecDoc/JDA обозначают кузова иначе, а строгий
  // фильтр по кузову отбрасывал верную модификацию.
  const chinaEngine = findChinaEngine({ make: input.make, model: input.model, year: year || undefined, engineDisplacementCc: displacement, enginePowerKw: Number(input.enginePowerKw) || undefined, fuelType: input.fuelType });
  if (chinaEngine && (vin.startsWith("L") || chinaEngine.model.globalSibling.trim() === "—")) {
    return {
      bodyCodes,
      engineCodes: chinaEngine.codes,
      enginePowerKw: input.enginePowerKw || (chinaEngine.kw ? String(chinaEngine.kw) : undefined),
      fuelType: chinaEngine.fuel === "diesel" ? "diesel" : "gasoline",
      market: "asia",
      confidence: "high",
      reason: `Китайская сборка: ${chinaEngine.reason}`,
    };
  }

  return {
    bodyCodes,
    enginePowerKw: input.enginePowerKw || undefined,
    fuelType: input.fuelType,
    market: vin.startsWith("XW8") ? "rus" : vin.startsWith("3VW") ? "mex" : vin.startsWith("WVW") ? "eu" : undefined,
    confidence: bodyCodes.length ? "medium" : "low",
    reason: bodyCodes.length ? `Платформа ${bodyCodes[0]} определена из VIN` : "Недостаточно признаков для точного профиля",
  };
}
