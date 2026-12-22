"use client";

import { useEffect, useState } from "react";

import { APP_VERSION_PATH, isNewerBuild, readVersion } from "@/lib/app-version";

/**
 * Плашка «Вышла новая версия» (06.11.2026). Открытая вкладка живёт на той
 * сборке, с которой её открыли, — после выкатки менеджер до вечера видел
 * старую приёмку и думал, что ничего не поменялось. Теперь вкладка раз в
 * три минуты (и когда к ней возвращаются) спрашивает у сервера номер сборки;
 * сменился — просит обновить страницу.
 *
 * Сама страницу не перезагружает: у стойки может быть наполовину заполненная
 * приёмка. «Позже» прячет плашку на полчаса.
 */

const CHECK_EVERY_MS = 3 * 60_000;
/** Возврат на вкладку и фокус окна идут пачкой — не чаще раза в минуту. */
const MIN_GAP_MS = 60_000;
const SNOOZE_MS = 30 * 60_000;

export function UpdateBanner() {
  const [stale, setStale] = useState(false);
  const [snoozed, setSnoozed] = useState(false);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    let seen: string | null = null;
    let lastCheck = 0;
    let done = false;

    const check = async (first = false) => {
      if (done) return;
      // Первую проверку делаем и в фоновой вкладке: это точка отсчёта — сборка, на которой вкладку открыли.
      if (!first && (document.hidden || Date.now() - lastCheck < MIN_GAP_MS)) return;
      lastCheck = Date.now();
      try {
        const response = await fetch(APP_VERSION_PATH, { cache: "no-store" });
        if (!response.ok) return;
        const current = readVersion(await response.json());
        if (!seen) { seen = current; return; }
        if (isNewerBuild(seen, current)) { done = true; setStale(true); }
      } catch {
        // Нет связи — это не новость для человека: проверим в следующий раз.
      }
    };

    void check(true);
    const timer = window.setInterval(() => void check(), CHECK_EVERY_MS);
    const onBack = () => { if (!document.hidden) void check(); };
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    return () => {
      done = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
    };
  }, []);

  useEffect(() => {
    if (!snoozed) return;
    const timer = window.setTimeout(() => setSnoozed(false), SNOOZE_MS);
    return () => window.clearTimeout(timer);
  }, [snoozed]);

  if (!stale || snoozed) return null;
  return (
    <div className="update-banner" role="status" aria-live="polite">
      <div>
        <strong>Вышла новая версия</strong>
        <span>Обновите страницу, чтобы работать на свежей. Начатую приёмку сначала сохраните — при обновлении форма сбросится.</span>
      </div>
      <div className="update-banner-actions">
        <button type="button" className="update-banner-reload" onClick={() => window.location.reload()}>Обновить</button>
        <button type="button" className="update-banner-later" onClick={() => setSnoozed(true)}>Позже</button>
      </div>
    </div>
  );
}
