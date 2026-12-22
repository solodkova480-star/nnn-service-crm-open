/**
 * Категория товара на складе жидкостей.
 *
 * Склад начинался как склад масла, и у каждой позиции была «вязкость». Потом
 * по тем же накладным поехали антифриз, тормозная жидкость и жидкость ГУР —
 * у них вязкости нет, зато есть тип («Super Long Life», «DOT 4», «PSF»). Тара
 * у них та же: канистра или бочка, литры, закупка за литр. Поэтому это тот же
 * склад и тот же справочник, только с категорией: подбор масла к машине видит
 * лишь масла, а поле «вязкость» у остальных подписано «тип».
 */
export const PRODUCT_CATEGORIES = ["oil", "antifreeze", "brake_fluid", "psf", "other"] as const;
export type ProductCategory = (typeof PRODUCT_CATEGORIES)[number];

export const PRODUCT_CATEGORY_LABEL: Record<ProductCategory, string> = {
  oil: "Масло",
  antifreeze: "Антифриз",
  brake_fluid: "Тормозная жидкость",
  psf: "Жидкость ГУР",
  other: "Другая жидкость",
};

/** Подпись поля «вязкость» для категории: у масла — вязкость, у остальных — тип. */
export function specLabel(category: ProductCategory | string | null | undefined): string {
  return normalizeProductCategory(category) === "oil" ? "Вязкость" : "Тип";
}

export function normalizeProductCategory(value: unknown): ProductCategory {
  return PRODUCT_CATEGORIES.includes(value as ProductCategory) ? (value as ProductCategory) : "oil";
}

/** Категория позиции каталога поставщика: по названию, а если оно молчит — по классу жидкости («DOT-4», «PSF», «CHF»). */
export function catalogProductCategory(name: string, viscosity: string): ProductCategory {
  const byName = guessProductCategory(name);
  if (byName !== "oil") return byName;
  const spec = viscosity.trim().toUpperCase();
  if (/^DOT[ -]?[345]/.test(spec)) return "brake_fluid";
  if (spec === "PSF" || spec === "CHF") return "psf";
  return "oil";
}

/** Категория по названию позиции накладной: антифриз, тормозная, ГУР — иначе масло. */
export function guessProductCategory(name: string): ProductCategory {
  const text = name.toLowerCase();
  if (/antifreeze|антифриз|coolant|охлаждающ|тосол/.test(text)) return "antifreeze";
  if (/brake\s*fluid|dot\s*-?\s*[345](?![0-9])|тормозн|glycol brake/.test(text)) return "brake_fluid";
  if (/power\s*steering|\bpsf\b|\bchf\b|гидроусилител|гур(?![a-zа-я])/.test(text)) return "psf";
  if (/washer|омывател|стеклоомыв|grease|смазк/.test(text)) return "other";
  return "oil";
}

/**
 * «Тип» для жидкости без вязкости — из названия: «Super Long Life», «G12+»,
 * «DOT 4», «концентрат». Пусто, если ничего характерного нет.
 */
export function guessFluidType(name: string, category: ProductCategory): string {
  if (category === "oil") return "";
  const text = name.replace(/\s+/g, " ");
  if (category === "brake_fluid") {
    const dot = /dot\s*-?\s*([345](?:\.1)?)/i.exec(text);
    return dot ? `DOT-${dot[1]}` : "DOT-4";
  }
  if (category === "antifreeze") {
    const grade = /\b(G1[123]\+?\+?|G05|SLL|LLC|OAT|HOAT|Si-OAT)\b/i.exec(text);
    const life = /(super\s+long\s+life|long\s+life|extended\s+life)/i.exec(text);
    const form = /(концентрат|concentrate|готов\w*|ready[- ]?mix|-40)/i.exec(text);
    const parts = [grade?.[1]?.toUpperCase(), life?.[1], form?.[1]].filter(Boolean);
    return parts.length ? parts.join(" · ") : "универсальный";
  }
  if (category === "psf") {
    if (/\bchf\b/i.test(text)) return "CHF";
    return "PSF";
  }
  return "—";
}

/**
 * Тип жидкости к одному написанию: «DOT 4», «dot-4», «DOT4» → «DOT-4»; PSF/CHF —
 * заглавными; остальное — trim и один пробел. Иначе ручной ввод и накладная
 * заводят два товара с одним названием, и остаток разъезжается по двум карточкам.
 */
export function canonicalFluidType(value: string, category: ProductCategory): string {
  const text = value.trim().replace(/\s+/g, " ");
  if (category === "oil" || !text) return text;
  const dot = /^dot\s*-?\s*([345](?:\.1)?)$/i.exec(text);
  if (dot) return `DOT-${dot[1]}`;
  if (category === "psf" && /^(psf|chf)$/i.test(text)) return text.toUpperCase();
  return text;
}
