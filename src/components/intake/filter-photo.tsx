"use client";

import { useCallback, useState } from "react";
import { partPhotoUrl } from "./intake-format";

type FilterPhotoProps = {
  code: string;
  brand?: string;
  /** Пустая строка — фото декоративное (например, внутри кнопки, где артикул уже написан текстом). */
  alt: string;
  /** Квадрат в пикселях. Без размера фото заполняет родителя. */
  size?: number;
};

/**
 * Фото фильтра по артикулу. Картинку отдаёт /api/parts/photo, на неизвестный
 * артикул — 404. Пока грузится — ровный фон без значка, картинка проявляется
 * по загрузке; при ошибке на том же месте встаёт нарисованный фильтр. Так ни
 * битая иконка браузера, ни заглушка на долю секунды перед фото не мелькают.
 */
export function FilterPhoto({ code, brand, alt, size }: FilterPhotoProps) {
  const cleanCode = String(code ?? "").trim();
  const src = cleanCode ? partPhotoUrl(cleanCode, brand) : "";
  // Состояние привязано к адресу: сменился артикул — новое фото грузится с
  // нуля без эффектов-сбросов и без старой картинки на месте новой.
  const [loadedSrc, setLoadedSrc] = useState("");
  const [failedSrc, setFailedSrc] = useState("");
  const failed = !src || failedSrc === src;
  const loaded = !failed && loadedSrc === src;

  // Картинка из кэша успевает загрузиться до гидрации, и onLoad React уже не
  // увидит — тогда она осталась бы прозрачной. Проверяем готовность сами.
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (!image || !image.complete) return;
    if (image.naturalWidth > 0) setLoadedSrc(image.getAttribute("src") ?? "");
    else setFailedSrc(image.getAttribute("src") ?? "");
  }, []);

  const decorative = !alt;
  const boxStyle = size ? { width: size, height: size } : undefined;

  if (failed) {
    return (
      <span className="ik-photo is-missing" style={boxStyle} {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": `${alt} — фото нет` })}>
        <FilterGlyph />
      </span>
    );
  }

  return (
    <span className={loaded ? "ik-photo is-loaded" : "ik-photo"} style={boxStyle}>
      {/* eslint-disable-next-line @next/next/no-img-element -- фото с нашего API, размеры неизвестны заранее; next/image здесь только мешает */}
      <img
        key={src}
        ref={imageRef}
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        width={size}
        height={size}
        onLoad={() => setLoadedSrc(src)}
        onError={() => setFailedSrc(src)}
      />
    </span>
  );
}

/** Рисованный фильтр вместо фото: корпус с гофрой и резьбовой крышкой. */
function FilterGlyph() {
  return (
    <svg viewBox="0 0 48 48" width="44" height="44" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <ellipse cx="24" cy="10" rx="13" ry="4" />
      <path d="M11 10v26c0 2.2 5.8 4 13 4s13-1.8 13-4V10" />
      <path d="M17 15.5v20M22 16.5v21M27 16.5v21M32 15.5v20" opacity=".55" />
      <ellipse cx="24" cy="10" rx="5" ry="1.6" />
    </svg>
  );
}
