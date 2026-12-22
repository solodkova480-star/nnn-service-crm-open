"use client";

import { Share, X } from "lucide-react";
import { useEffect, useState } from "react";

const DISMISS_KEY = "nnn.ios-install-hint";

/**
 * Подсказка «добавьте на экран Домой» для айфонов.
 *
 * Приложения для iOS у нас нет, а Safari не показывает системное предложение
 * установки — про этот жест человек просто не знает. Показываем один раз и
 * только там, где это работает: iPhone/iPad в Safari и ещё не установлено.
 */
export function IosInstallHint() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent)
      // iPad с iPadOS 13+ представляется как Mac, отличаем по тач-экрану.
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const standalone = window.matchMedia("(display-mode: standalone)").matches
      || (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
    let dismissed = false;
    try { dismissed = window.localStorage.getItem(DISMISS_KEY) === "1"; } catch { dismissed = false; }
    if (!isIos || standalone || dismissed) return;
    // Показ откладываем на микрозадачу — состояние не меняем прямо в эффекте.
    void Promise.resolve().then(() => setVisible(true));
  }, []);

  if (!visible) return null;

  return <div className="ios-install-hint">
    <Share size={20} />
    <div>
      <strong>Добавьте кабинет на экран «Домой»</strong>
      <small>Нажмите «Поделиться» внизу Safari, затем «На экран «Домой»». Кабинет откроется как обычное приложение — без адресной строки и без повторного входа.</small>
    </div>
    <button type="button" aria-label="Скрыть подсказку" onClick={() => {
      setVisible(false);
      try { window.localStorage.setItem(DISMISS_KEY, "1"); } catch { /* приватный режим — просто не запомним */ }
    }}><X size={16} /></button>
  </div>;
}
