"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, LoaderCircle, RefreshCw, Store } from "lucide-react";

import { formatLiters } from "@/lib/format";
import { describeRequestError, fetchForScreen } from "@/lib/http-timeout";
import type { StoUsageReport } from "@/lib/sto-usage";

type Preset = "today" | "yesterday" | "week" | "month" | "lastMonth" | "30days" | "90days" | "custom";

const PRESETS: Array<{ id: Preset; label: string }> = [
  { id: "today", label: "Сегодня" },
  { id: "yesterday", label: "Вчера" },
  { id: "week", label: "7 дней" },
  { id: "month", label: "Этот месяц" },
  { id: "lastMonth", label: "Прошлый месяц" },
  { id: "30days", label: "30 дней" },
  { id: "90days", label: "3 месяца" },
  { id: "custom", label: "Свой период" },
];

/** Сегодня по Алматы (UTC+5) — «2026-10-03»: границы дня считаем по точке, а не по часовому поясу браузера. */
function almatyToday(): string {
  return new Date(Date.now() + 5 * 60 * 60_000).toISOString().slice(0, 10);
}
function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
/** Полночь дня по Алматы как ISO для сервера. */
const startOf = (day: string) => new Date(`${day}T00:00:00+05:00`).toISOString();
const endOf = (day: string) => new Date(new Date(`${day}T00:00:00+05:00`).getTime() + 24 * 60 * 60_000 - 1).toISOString();

function periodFor(preset: Preset, custom: { from: string; to: string }): { from: string; to: string; label: string } {
  const today = almatyToday();
  if (preset === "yesterday") { const day = shiftDay(today, -1); return { from: day, to: day, label: "вчера" }; }
  if (preset === "week") return { from: shiftDay(today, -6), to: today, label: "за 7 дней" };
  if (preset === "month") return { from: `${today.slice(0, 8)}01`, to: today, label: "с начала месяца" };
  if (preset === "lastMonth") {
    const lastDay = shiftDay(`${today.slice(0, 8)}01`, -1);
    return { from: `${lastDay.slice(0, 8)}01`, to: lastDay, label: "в прошлом месяце" };
  }
  if (preset === "30days") return { from: shiftDay(today, -29), to: today, label: "за 30 дней" };
  if (preset === "90days") return { from: shiftDay(today, -89), to: today, label: "за 3 месяца" };
  if (preset === "custom") return { from: custom.from || today, to: custom.to || today, label: `с ${custom.from || today} по ${custom.to || today}` };
  return { from: today, to: today, label: "сегодня" };
}

const litres = (ml: number) => formatLiters(ml);
const dayLabel = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("ru-RU", { day: "numeric", month: "long", weekday: "short", timeZone: "UTC" });
const timeLabel = (iso: string) => new Date(iso).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Almaty" });

/**
 * Масло для СТО «без цены»: сколько, какого и каким СТО залито за период.
 * Цену по таким заказам менеджер выбивает мимо CRM, поэтому денег здесь нет —
 * только литры, машины и масла: по СТО, по маслу и по дням.
 */
export function StoUsageView({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [preset, setPreset] = useState<Preset>("today");
  const [custom, setCustom] = useState({ from: almatyToday(), to: almatyToday() });
  const [report, setReport] = useState<StoUsageReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState("");
  const period = useMemo(() => periodFor(preset, custom), [preset, custom]);
  // Склад передаёт новую функцию на каждой перерисовке — в зависимостях загрузки она гоняла бы запросы по кругу.
  const sessionExpired = useRef(onSessionExpired);
  useEffect(() => { sessionExpired.current = onSessionExpired; }, [onSessionExpired]);

  const load = useCallback(async () => {
    setBusy(true); setFail("");
    try {
      const query = new URLSearchParams({ from: startOf(period.from), to: endOf(period.to) });
      const response = await fetchForScreen(`/api/storage/sto-usage?${query}`);
      if (response.status === 401) { sessionExpired.current(); return; }
      const payload = await response.json().catch(() => ({})) as { report?: StoUsageReport; error?: string };
      if (!response.ok || !payload.report) throw new Error(payload.error ?? "Отчёт по СТО не загрузился");
      setReport(payload.report);
    } catch (cause) {
      setFail(describeRequestError(cause, "Отчёт по СТО не загрузился — повторите"));
    } finally {
      setBusy(false);
    }
  }, [period.from, period.to]);

  // Загрузка отчёта при смене периода — синхронизация с сервером, а не производное состояние.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  const total = report?.total;
  return (
    <section className="panel">
      <div className="panel-heading">
        <div><span className="eyebrow">Масло для СТО без цены</span><h2>Сколько и какого масла брали СТО</h2></div>
        <Store />
      </div>
      <p className="field-hint" style={{ marginTop: 0 }}>
        Заказы с отметкой «СТО — масло без цены» на приёмке: масло списано со склада, цену менеджер выбивает сам.
        Литры — по факту заливки; ещё не залитое показано отдельно.
      </p>

      <div className="stock-chips" role="group" aria-label="Период" style={{ marginBottom: 12 }}>
        {PRESETS.map((item) => (
          <button key={item.id} type="button" className="refresh-button" aria-pressed={preset === item.id}
            style={preset === item.id ? { background: "var(--ink)", color: "var(--surface)" } : undefined}
            onClick={() => setPreset(item.id)}>{item.label}</button>
        ))}
        <button type="button" className="refresh-button" disabled={busy} onClick={() => void load()} aria-label="Обновить">
          {busy ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
        </button>
      </div>
      {preset === "custom" && (
        <div className="field-grid" style={{ marginBottom: 12 }}>
          <label>С<input type="date" value={custom.from} max={custom.to || undefined} onChange={(event) => setCustom((value) => ({ ...value, from: event.target.value }))} /></label>
          <label>По<input type="date" value={custom.to} min={custom.from || undefined} onChange={(event) => setCustom((value) => ({ ...value, to: event.target.value }))} /></label>
        </div>
      )}

      {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
      {!report && !fail && <div className="empty-state"><LoaderCircle className="spin" size={17} /> Считаем…</div>}

      {report && total && (total.cars === 0
        ? <div className="empty-state"><CircleAlert /> {`СТО ${period.label} масла без цены не брали`}</div>
        : <>
          <div className="field-grid" style={{ marginBottom: 14 }}>
            <div className="soft-badge"><span>Машин</span> <strong>{total.cars}</strong></div>
            <div className="soft-badge"><span>Залито</span> <strong>{litres(total.volumeMl)}</strong></div>
            <div className="soft-badge"><span>из них обкаточное</span> <strong>{litres(total.breakInMl)}</strong></div>
            {total.pendingMl > 0 && <div className="soft-badge"><span>ждёт заливки</span> <strong>{litres(total.pendingMl)}</strong></div>}
            <div className="soft-badge"><span>СТО</span> <strong>{total.workshops}</strong></div>
          </div>

          <h3>По СТО</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th scope="col">СТО</th><th scope="col">Машин</th><th scope="col">Залито</th><th scope="col">Обкаточное</th><th scope="col">Какое масло</th></tr></thead>
              <tbody>
                {report.byWorkshop.map((workshop) => (
                  <tr key={workshop.key}>
                    <td><strong>{workshop.label}</strong></td>
                    <td>{workshop.cars}</td>
                    <td>{litres(workshop.volumeMl)}{workshop.pendingMl > 0 ? ` (+${litres(workshop.pendingMl)} ждёт)` : ""}</td>
                    <td>{workshop.breakInMl > 0 ? litres(workshop.breakInMl) : "—"}</td>
                    <td>{workshop.oils.map((oil) => `${oil.label} — ${litres(oil.volumeMl + oil.pendingMl)}`).join("; ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3>По маслу</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th scope="col">Масло</th><th scope="col">Машин</th><th scope="col">Залито</th><th scope="col">Обкаточное</th></tr></thead>
              <tbody>
                {report.byOil.map((oil) => (
                  <tr key={oil.key}><td>{oil.label}</td><td>{oil.cars}</td>
                    <td>{litres(oil.volumeMl)}{oil.pendingMl > 0 ? ` (+${litres(oil.pendingMl)} ждёт)` : ""}</td>
                    <td>{oil.breakInMl > 0 ? litres(oil.breakInMl) : "—"}</td></tr>
                ))}
              </tbody>
            </table>
          </div>

          {report.byDay.length > 1 && <>
            <h3>По дням</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th scope="col">День</th><th scope="col">Машин</th><th scope="col">Залито</th><th scope="col">Обкаточное</th></tr></thead>
                <tbody>
                  {report.byDay.map((day) => (
                    <tr key={day.key}><td>{dayLabel(day.key)}</td><td>{day.cars}</td>
                      <td>{litres(day.volumeMl)}{day.pendingMl > 0 ? ` (+${litres(day.pendingMl)} ждёт)` : ""}</td>
                      <td>{day.breakInMl > 0 ? litres(day.breakInMl) : "—"}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>}

          <h3>Все заливки</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th scope="col">Когда</th><th scope="col">СТО</th><th scope="col">Масло</th><th scope="col">Литры</th><th scope="col">Машина</th><th scope="col">Заказ</th></tr></thead>
              <tbody>
                {report.rows.map((row) => (
                  <tr key={row.itemId}>
                    <td>{timeLabel(row.at)}</td>
                    <td>{row.workshopName}</td>
                    <td>{row.productName}{row.system === "transmission" ? " · коробка" : ""}{row.breakIn ? " · обкаточное" : ""}</td>
                    <td>{litres(row.volumeMl)}{row.done ? "" : " · ждёт заливки"}</td>
                    <td>{[row.car, row.plate].filter(Boolean).join(" · ") || "—"}</td>
                    <td>{row.jobCode}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>)}
    </section>
  );
}
