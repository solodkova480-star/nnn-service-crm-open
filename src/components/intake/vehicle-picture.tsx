"use client";

// Глобальный css прямо из компонента, как у подборщика: классы с префиксом
// ik-carpic и больше нигде не встречаются.
import "./vehicle-picture.css";

import { useState } from "react";
import { useVehicleImage } from "./use-vehicle-image";

type VehiclePictureProps = {
  src: string | null;
  /** Пусто — картинка декоративная: рядом уже написано название машины. */
  alt?: string;
  /** card — крупно в тёмной карточке машины; chip — миниатюра в чипе машины клиента. */
  variant?: "card" | "chip";
};

/** Размеры атрибутами: браузер знает пропорцию заранее, и строка не прыгает, пока грузится картинка. */
const SIZE = { card: { width: 480, height: 320 }, chip: { width: 72, height: 48 } } as const;

/**
 * Картинка машины «как на podbor.ravenol.ru». Коробка фиксированного размера,
 * картинка вписана (object-fit: contain) — у RAVENOL картинки разной
 * пропорции, и ни одна не должна обрезаться или раздвигать карточку. Нет
 * картинки или она не загрузилась — силуэт машины в той же коробке.
 */
export function VehiclePicture({ src, alt = "", variant = "card" }: VehiclePictureProps) {
  // Ошибка помнится для конкретного адреса: сменилась машина — новая картинка
  // грузится с нуля, без эффекта-сброса и без силуэта от прошлой.
  const [failedSrc, setFailedSrc] = useState("");
  const shown = src && failedSrc !== src ? src : null;
  const size = SIZE[variant];
  return (
    <span className={`ik-carpic is-${variant}`} data-empty={shown ? undefined : "true"}>
      {shown
        // next/image не нужен: адрес — наш кэширующий прокси RAVENOL или data:-картинка из ответа.
        // eslint-disable-next-line @next/next/no-img-element
        ? <img key={shown} src={shown} alt={alt} width={size.width} height={size.height} decoding="async" loading={variant === "chip" ? "lazy" : "eager"} onError={() => setFailedSrc(shown)} />
        : <CarSilhouette className="ik-carpic-silhouette" />}
    </span>
  );
}

/** Миниатюра в чипе машины клиента: тот же кэш и та же очередь поисков, что у карточки. */
export function VehicleChipPicture({ make, model, year, preferred }: { make: string; model: string; year?: number | string | null; preferred?: string | null }) {
  const src = useVehicleImage(make, model, year, preferred);
  return <VehiclePicture src={src} variant="chip" />;
}

/** Силуэт легковушки — заглушка, пока картинки нет. Цвет берёт от текста коробки. */
export function CarSilhouette({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 120 64" aria-hidden focusable="false">
      <path d="M8 44c0-5 2-9 7-11l12-4 13-12c3-3 7-4 11-4h24c5 0 9 2 12 5l10 11 10 2c6 1 9 5 9 10v5c0 2-1 3-3 3H11c-2 0-3-1-3-3z" fill="currentColor" opacity=".18" />
      <path d="M45 19h15v12H33zm20 0h17c3 0 5 1 7 3l8 9H65z" fill="currentColor" opacity=".16" />
      <circle cx="33" cy="49" r="8" fill="currentColor" opacity=".38" />
      <circle cx="91" cy="49" r="8" fill="currentColor" opacity=".38" />
      <circle cx="33" cy="49" r="3.2" fill="var(--surface, #fff)" />
      <circle cx="91" cy="49" r="3.2" fill="var(--surface, #fff)" />
    </svg>
  );
}
