"use client";

import { productBrand } from "@/lib/product-brand";

/**
 * Рисованная тара с маслом: канистра или бочка в зависимости от объёма,
 * с реальным уровнем остатка, этикеткой бренда и вязкостью.
 *
 * Зачем рисовать, а не показывать фото: склад собирается из десятков позиций
 * разных производителей, фотографий на все нет, а подставлять чужую банку
 * вместо своей — хуже, чем честный рисунок. Тут владелец с одного взгляда
 * видит, что за масло и сколько его осталось.
 */

const BRAND_COLORS: Record<string, { body: string; cap: string; label: string }> = {
  "United Oil": { body: "#1B4D8F", cap: "#122F57", label: "#0E2440" },
  "Kroon-Oil": { body: "#0E7A54", cap: "#0A5B3E", label: "#08432E" },
  Divinol: { body: "#B02418", cap: "#7E1910", label: "#5E120C" },
  "Euro Gulf": { body: "#E08A1E", cap: "#A85F0F", label: "#7A450B" },
  "Liqui Moly": { body: "#C4161C", cap: "#8E0F14", label: "#6B0B0F" },
  Shell: { body: "#E8B10D", cap: "#B4870A", label: "#7A5B06" },
  Mobil: { body: "#0F4C9E", cap: "#0B3670", label: "#06254E" },
  Castrol: { body: "#0B7A3B", cap: "#075A2B", label: "#054020" },
  Motul: { body: "#D4232A", cap: "#9E181E", label: "#701114" },
  RAVENOL: { body: "#1E5FA8", cap: "#164679", label: "#103356" },
  TotalEnergies: { body: "#D9262C", cap: "#A31C21", label: "#761418" },
};

const DEFAULT_COLORS = { body: "#2F4B3C", cap: "#1F3428", label: "#16251C" };

/** Оттенок масла: свежее светло-янтарное, отработанное темнее. */
const OIL_TOP = "#F2B23C";
const OIL_BOTTOM = "#C9761A";

export type OilContainerArtProps = {
  productName: string;
  viscosity?: string;
  nominalMl: number;
  remainingMl: number;
  /** Компактный размер для плитки склада. */
  size?: "small" | "large";
  status?: string;
};

export function OilContainerArt({ productName, viscosity, nominalMl, remainingMl, size = "small", status }: OilContainerArtProps) {
  const brand = productBrand(productName);
  const colors = BRAND_COLORS[brand] ?? DEFAULT_COLORS;
  const ratio = nominalMl > 0 ? Math.min(1, Math.max(0, remainingMl / nominalMl)) : 0;
  const percent = Math.round(ratio * 100);
  const litres = nominalMl / 1000;
  // До 8 литров это канистра, крупнее — бочка: так владелец узнаёт тару в лицо.
  const isBarrel = litres > 8;
  const width = size === "large" ? 132 : 92;
  const height = size === "large" ? 168 : 118;
  const empty = remainingMl <= 0 || status === "empty";
  const gradientId = `oil-${brand.replace(/\W/g, "")}-${nominalMl}-${size}`;

  // Уровень жидкости внутри корпуса тары.
  const bodyTop = isBarrel ? 26 : 34;
  const bodyBottom = 152;
  const bodyHeight = bodyBottom - bodyTop;
  const fillHeight = Math.max(empty ? 0 : 4, bodyHeight * ratio);
  const fillTop = bodyBottom - fillHeight;

  return (
    <figure className={`oil-art oil-art-${size}${empty ? " is-empty" : ""}`} aria-label={`${productName}, остаток ${percent}%`}>
      <svg viewBox="0 0 120 168" width={width} height={height} role="img">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={OIL_TOP} />
            <stop offset="100%" stopColor={OIL_BOTTOM} />
          </linearGradient>
          <clipPath id={`${gradientId}-clip`}>
            {isBarrel
              ? <rect x="16" y={bodyTop} width="88" height={bodyHeight} rx="10" />
              : <path d="M22 34 h56 a10 10 0 0 1 10 10 v98 a10 10 0 0 1 -10 10 h-56 a10 10 0 0 1 -10 -10 v-98 a10 10 0 0 1 10 -10 z" />}
          </clipPath>
        </defs>

        {isBarrel ? (
          <>
            <rect x="16" y={bodyTop} width="88" height={bodyHeight} rx="10" fill={colors.body} />
            <g clipPath={`url(#${gradientId}-clip)`}>
              <rect x="16" y={fillTop} width="88" height={fillHeight} fill={`url(#${gradientId})`} opacity="0.95" />
            </g>
            {/* Рёбра жёсткости бочки */}
            <rect x="16" y="62" width="88" height="6" fill={colors.cap} opacity="0.55" />
            <rect x="16" y="112" width="88" height="6" fill={colors.cap} opacity="0.55" />
            <rect x="16" y={bodyTop} width="88" height={bodyHeight} rx="10" fill="none" stroke={colors.label} strokeWidth="3" />
            <rect x="44" y="14" width="32" height="14" rx="4" fill={colors.cap} />
          </>
        ) : (
          <>
            {/* Горловина и ручка канистры */}
            <rect x="58" y="8" width="26" height="16" rx="5" fill={colors.cap} />
            <path d="M26 20 h22 v10 h-22 a6 6 0 0 1 0 -10 z" fill={colors.cap} />
            <path d="M22 34 h56 a10 10 0 0 1 10 10 v98 a10 10 0 0 1 -10 10 h-56 a10 10 0 0 1 -10 -10 v-98 a10 10 0 0 1 10 -10 z" fill={colors.body} />
            <g clipPath={`url(#${gradientId}-clip)`}>
              <rect x="12" y={fillTop} width="76" height={fillHeight} fill={`url(#${gradientId})`} opacity="0.95" />
            </g>
            <path d="M22 34 h56 a10 10 0 0 1 10 10 v98 a10 10 0 0 1 -10 10 h-56 a10 10 0 0 1 -10 -10 v-98 a10 10 0 0 1 10 -10 z" fill="none" stroke={colors.label} strokeWidth="3" />
          </>
        )}

        {/* Этикетка с брендом и вязкостью */}
        <rect x={isBarrel ? 24 : 20} y="74" width={isBarrel ? 72 : 60} height="44" rx="6" fill="#FFFFFF" opacity="0.95" />
        <text x={isBarrel ? 60 : 50} y="92" textAnchor="middle" fontSize="11" fontWeight="800" fill={colors.label}>
          {brand.length > 11 ? `${brand.slice(0, 10)}…` : brand}
        </text>
        {viscosity ? (
          <text x={isBarrel ? 60 : 50} y="108" textAnchor="middle" fontSize="12" fontWeight="700" fill="#22331F">{viscosity}</text>
        ) : null}

        {/* Номинал тары */}
        <text x={isBarrel ? 60 : 50} y="136" textAnchor="middle" fontSize="10" fontWeight="700" fill="#FFFFFF" opacity="0.85">
          {litres >= 1 ? `${Number(litres.toFixed(litres % 1 ? 1 : 0))} л` : `${nominalMl} мл`}
        </text>
      </svg>
      <figcaption>
        <strong>{empty ? "пусто" : `${percent}%`}</strong>
        <span>{(remainingMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л</span>
      </figcaption>
    </figure>
  );
}
