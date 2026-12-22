"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, Download, FileSpreadsheet, LoaderCircle, RefreshCw } from "lucide-react";

import { formatMoney } from "@/lib/format";
import { describeRequestError, fetchForScreen } from "@/lib/http-timeout";
import type { CashSummary } from "@/lib/accounting";

type Preset = "month" | "lastMonth" | "quarter" | "lastQuarter" | "half1" | "half2" | "year" | "lastYear" | "custom";

type Summary = {
  cash: CashSummary;
  facts: {
    salesGoodsTiyn: number; salesServicesTiyn: number; unpaidTiyn: number; writtenOffTiyn: number;
    stoFreeJobs: number; stoFreeLitres: number; warrantyJobs: number; openJobsPaidTiyn: number; purchasesTiyn: number;
  };
  counts: { sales: number; refunds: number; purchases: number; stock: number; days: number; documents: number };
  warnings: string[];
};

/** Сегодня по Алматы (UTC+5) — «2026-10-08»: границы периода считаем по точке, а не по поясу браузера. */
function almatyToday(): string {
  return new Date(Date.now() + 5 * 60 * 60_000).toISOString().slice(0, 10);
}
const pad = (value: number) => String(value).padStart(2, "0");
const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const minDay = (left: string, right: string) => (left < right ? left : right);

function periodFor(preset: Preset, custom: { from: string; to: string }): { from: string; to: string; label: string } {
  const today = almatyToday();
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const range = (y: number, m1: number, m2: number) => ({ from: `${y}-${pad(m1)}-01`, to: minDay(`${y}-${pad(m2)}-${pad(lastDayOf(y, m2))}`, today) });
  const quarter = Math.floor((month - 1) / 3);
  switch (preset) {
    case "lastMonth": {
      const y = month === 1 ? year - 1 : year; const m = month === 1 ? 12 : month - 1;
      return { ...range(y, m, m), label: "прошлый месяц" };
    }
    case "quarter": return { ...range(year, quarter * 3 + 1, quarter * 3 + 3), label: `${quarter + 1}-й квартал ${year}` };
    case "lastQuarter": {
      const q = quarter === 0 ? 3 : quarter - 1; const y = quarter === 0 ? year - 1 : year;
      return { ...range(y, q * 3 + 1, q * 3 + 3), label: `${q + 1}-й квартал ${y}` };
    }
    case "half1": return { ...range(year, 1, 6), label: `1-е полугодие ${year}` };
    case "half2": return { ...range(year, 7, 12), label: `2-е полугодие ${year}` };
    case "year": return { ...range(year, 1, 12), label: `${year} год` };
    case "lastYear": return { ...range(year - 1, 1, 12), label: `${year - 1} год` };
    case "custom": return { from: custom.from || today, to: custom.to || today, label: "свой период" };
    default: return { ...range(year, month, month), label: "этот месяц" };
  }
}

const PRESETS: Array<{ id: Preset; label: string }> = [
  { id: "month", label: "Этот месяц" }, { id: "lastMonth", label: "Прошлый месяц" },
  { id: "quarter", label: "Квартал" }, { id: "lastQuarter", label: "Прошлый квартал" },
  { id: "half1", label: "1-е полугодие" }, { id: "half2", label: "2-е полугодие" },
  { id: "year", label: "Этот год" }, { id: "lastYear", label: "Прошлый год" }, { id: "custom", label: "Свой период" },
];

/** Полночь дня по Алматы и конец дня — как ISO для сервера. */
const startOf = (day: string) => new Date(`${day}T00:00:00+05:00`).toISOString();
const endOf = (day: string) => new Date(new Date(`${day}T00:00:00+05:00`).getTime() + 24 * 60 * 60_000 - 1).toISOString();
const ru = (day: string) => day.split("-").reverse().join(".");

/**
 * Бухгалтерия: касса за период по способам оплаты и книга Excel для
 * бухгалтера — касса, касса по дням, реестр продаж, возвраты, поступления,
 * движение склада. Деньги — как в «Обзоре и финансах», до тенге.
 */
export function AccountingPanel({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [preset, setPreset] = useState<Preset>("lastMonth");
  const [custom, setCustom] = useState({ from: `${almatyToday().slice(0, 8)}01`, to: almatyToday() });
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState("");
  const period = useMemo(() => periodFor(preset, custom), [preset, custom]);
  const query = useMemo(() => new URLSearchParams({ from: startOf(period.from), to: endOf(period.to) }).toString(), [period.from, period.to]);
  // Кабинет перерисовывается часто и передаёт новую функцию каждый раз: в
  // зависимостях загрузки она перезапрашивала бы отчёт на каждую перерисовку.
  const sessionExpired = useRef(onSessionExpired);
  useEffect(() => { sessionExpired.current = onSessionExpired; }, [onSessionExpired]);

  const load = useCallback(async () => {
    setBusy(true); setFail("");
    try {
      const response = await fetchForScreen(`/api/owner/accounting?${query}`, { cache: "no-store" });
      if (response.status === 401) { sessionExpired.current(); return; }
      const payload = await response.json().catch(() => ({})) as Summary & { error?: string };
      if (!response.ok || !payload.cash) throw new Error(payload.error ?? "Отчёт не загрузился");
      setSummary(payload);
    } catch (cause) {
      setFail(describeRequestError(cause, "Отчёт не загрузился — повторите"));
    } finally {
      setBusy(false);
    }
  }, [query]);

  // Загрузка сводки при смене периода — это и есть синхронизация с внешним источником.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  const total = summary?.cash.total;
  const facts = summary?.facts;
  return (
    <section className="panel" id="owner-accounting" style={{ marginBottom: 22 }}>
      <div className="panel-heading">
        <div><span className="eyebrow">Для бухгалтера</span><h2>Касса и продажи за период</h2></div>
        <FileSpreadsheet />
      </div>
      <p className="subtle" style={{ marginTop: 0 }}>
        Выберите период и скачайте один файл Excel: касса по способам оплаты и по дням, реестр продаж по строкам
        (масло в литрах, детали в штуках, работы отдельно), возвраты, поступления по накладным и движение склада.
        Деньги считаются так же, как в «Обзоре и финансах».
      </p>

      <div className="owner-period-switch" role="group" aria-label="Период" style={{ flexWrap: "wrap", marginBottom: 12 }}>
        {PRESETS.map((item) => (
          <button key={item.id} type="button" aria-pressed={preset === item.id} className={preset === item.id ? "period-chip active" : "period-chip"}
            onClick={() => setPreset(item.id)}>{item.label}</button>
        ))}
        <button type="button" className="refresh-button" disabled={busy} onClick={() => void load()} aria-label="Обновить">
          {busy ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
        </button>
      </div>
      {preset === "custom" && (
        <div className="field-grid" style={{ marginBottom: 12 }}>
          <label>С<input id="accounting-from" type="date" value={custom.from} max={custom.to || undefined} onChange={(event) => setCustom((value) => ({ ...value, from: event.target.value }))} /></label>
          <label>По<input id="accounting-to" type="date" value={custom.to} min={custom.from || undefined} onChange={(event) => setCustom((value) => ({ ...value, to: event.target.value }))} /></label>
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", marginBottom: 14 }}>
        <strong>{period.label[0].toUpperCase() + period.label.slice(1)}: {ru(period.from)} — {ru(period.to)}</strong>
        <a className="primary-button" href={`/api/owner/accounting?${query}&format=xlsx`} download style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <Download size={16} /> Скачать Excel для бухгалтера
        </a>
      </div>

      {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
      {!summary && !fail && <div className="empty-state"><LoaderCircle className="spin" size={17} /> Считаем…</div>}

      {summary && total && facts && <>
        {summary.cash.rows.length === 0
          ? <div className="empty-state"><CircleAlert /> За этот период денег в кассе не было</div>
          : <div className="table-wrap">
            <table>
              <thead><tr><th scope="col">Способ оплаты</th><th scope="col">Поступило</th><th scope="col">Возвраты</th><th scope="col">Итого</th></tr></thead>
              <tbody>
                {summary.cash.rows.map((row) => (
                  <tr key={row.method}><td>{row.label}</td><td>{formatMoney(row.inTiyn)}</td><td>{row.refundsTiyn ? `− ${formatMoney(row.refundsTiyn)}` : "—"}</td><td><strong>{formatMoney(row.netTiyn)}</strong></td></tr>
                ))}
                <tr><td><strong>Всего</strong></td><td><strong>{formatMoney(total.inTiyn)}</strong></td><td><strong>{total.refundsTiyn ? `− ${formatMoney(total.refundsTiyn)}` : "—"}</strong></td><td><strong>{formatMoney(total.netTiyn)}</strong></td></tr>
              </tbody>
            </table>
          </div>}
        <ul className="subtle" style={{ margin: "12px 0 0", paddingLeft: 18, display: "grid", gap: 4 }}>
          <li>Товары: {formatMoney(facts.salesGoodsTiyn)} · услуги: {formatMoney(facts.salesServicesTiyn)}</li>
          {facts.purchasesTiyn > 0 && <li>Поступило товара по закупке: {formatMoney(facts.purchasesTiyn)}</li>}
          {facts.unpaidTiyn > 0 && <li>Продано в долг и не оплачено (опт СТО, детали): {formatMoney(facts.unpaidTiyn)} — в кассу не входит</li>}
          {facts.writtenOffTiyn > 0 && <li>Списан долг СТО: {formatMoney(facts.writtenOffTiyn)}</li>}
          {facts.stoFreeJobs > 0 && <li>Заказы СТО без оплаты: {facts.stoFreeJobs} шт., масла {facts.stoFreeLitres.toLocaleString("ru-KZ")} л</li>}
          {facts.warrantyJobs > 0 && <li>Переделки по гарантии: {facts.warrantyJobs} шт.</li>}
          {facts.openJobsPaidTiyn > 0 && <li>Оплачено, работа ещё не закрыта: {formatMoney(facts.openJobsPaidTiyn)} (в кассе уже есть)</li>}
          <li>В файле: строк продаж — {summary.counts.sales}, возвратов — {summary.counts.refunds}, поступлений — {summary.counts.purchases}, накладных — {summary.counts.documents}, позиций склада — {summary.counts.stock}</li>
          <li>Сканы накладных за период — архивом: <a href="/storage?view=docs">Склад → Накладные</a></li>
        </ul>
        {summary.warnings.length > 0 && <div className="warning-box" role="status" style={{ marginTop: 12 }}><CircleAlert size={17} /><div>{summary.warnings.map((warning) => <small key={warning}>{warning}</small>)}</div></div>}
      </>}
    </section>
  );
}
