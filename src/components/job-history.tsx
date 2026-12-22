"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, LoaderCircle } from "lucide-react";

import { formatMoney } from "@/lib/format";
import { describeRequestError, fetchWithTimeout } from "@/lib/http-timeout";

/**
 * История выполненных работ с разбором по дням.
 *
 * Один и тот же список нужен двоим: механику — чтобы видеть свои машины за
 * день, неделю и месяц, владельцу — чтобы видеть то же самое по любому
 * механику или по всему сервису. Поэтому панель общая, а кто именно её
 * смотрит, решает сервер по входу.
 */

type HistoryJob = {
  jobId: number;
  code: string;
  completedAt: string;
  serviceScope: string;
  customerName: string;
  make: string;
  model: string;
  plate: string;
  year: number | null;
  mechanicName: string;
  litres: number;
  earningsTiyn: number;
  items: Array<{ system: string; productName: string; viscosity: string; volumeMl: number }>;
};

type HistoryPage = {
  period: "day" | "week" | "month";
  from: string;
  to: string;
  page: number;
  pageSize: number;
  total: number;
  totals: { jobs: number; vehicles: number; litres: number; earningsTiyn: number };
  jobs: HistoryJob[];
};

const PERIOD_LABELS: Array<{ id: HistoryPage["period"]; label: string }> = [
  { id: "day", label: "День" },
  { id: "week", label: "Неделя" },
  { id: "month", label: "Месяц" },
];

const SCOPE_LABELS: Record<string, string> = {
  engine: "Двигатель",
  transmission: "Коробка",
  both: "Двигатель и коробка",
  filters: "Только фильтры",
};

function moment(value: string) {
  const stamp = new Date(value);
  if (Number.isNaN(stamp.getTime())) return value;
  return new Intl.DateTimeFormat("ru-KZ", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
    .format(stamp);
}

function dayLabel(value: string) {
  const stamp = new Date(value);
  if (Number.isNaN(stamp.getTime())) return value;
  return new Intl.DateTimeFormat("ru-KZ", { day: "2-digit", month: "long" }).format(stamp);
}

/** Сегодняшний день в том виде, в каком его принимает поле выбора даты. */
function todayInput() {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60_000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 10);
}

export function JobHistoryPanel({ title, mechanicId, showMechanic = false }: {
  title: string;
  /** Чью историю смотрим. Пусто у владельца — значит весь сервис. */
  mechanicId?: number;
  showMechanic?: boolean;
}) {
  const [period, setPeriod] = useState<HistoryPage["period"]>("day");
  const [day, setDay] = useState(todayInput());
  const [page, setPage] = useState(0);
  const [data, setData] = useState<HistoryPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ period, day, page: String(page) });
      if (mechanicId) params.set("mechanicId", String(mechanicId));
      const response = await fetchWithTimeout(`/api/mechanic/history?${params.toString()}`, { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      // Вход кончился — про это скажет сам кабинет, когда механик возьмётся за
      // работу. Дублировать сообщение в истории незачем.
      if (response.status === 401) return;
      if (!response.ok) throw new Error(String(payload?.error ?? "История не загрузилась"));
      setData(payload as HistoryPage);
    } catch (cause) {
      setError(describeRequestError(cause, "История не загрузилась — попробуйте ещё раз"));
    } finally {
      setLoading(false);
    }
  }, [period, day, page, mechanicId]);

  // Состояние меняется в колбэке сетевого ответа, а не в теле эффекта:
  // правило ловит сам вызов async-функции и здесь ошибается.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  const pageCount = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <section className="panel" style={{ marginTop: 18 }}>
      <div className="panel-heading">
        <div>
          <span className="eyebrow">История работ</span>
          <h2>{title}</h2>
        </div>
        <CalendarDays />
      </div>

      <div className="stock-chips" style={{ marginBottom: 12 }}>
        {PERIOD_LABELS.map((item) => (
          <button key={item.id} type="button"
            className={`refresh-button${period === item.id ? " is-active" : ""}`}
            onClick={() => { setPeriod(item.id); setPage(0); }}>{item.label}</button>
        ))}
        <label className="stock-chip" style={{ gap: 6 }}>
          <span>Дата</span>
          <input type="date" value={day} max={todayInput()}
            onChange={(event) => { setDay(event.target.value || todayInput()); setPage(0); }}
            style={{ border: "none", background: "transparent", font: "inherit", color: "inherit" }} />
        </label>
      </div>

      {error && <div className="error-box">{error}</div>}

      {data && (
        <>
          <p style={{ fontSize: 13, margin: "0 0 10px", color: "var(--muted)" }}>
            {period === "day" ? dayLabel(data.from) : `${dayLabel(data.from)} — ${dayLabel(data.to)}`}
          </p>
          <div className="vehicle-access-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))" }}>
            <div><span>Работ</span><strong>{data.totals.jobs}</strong></div>
            <div><span>Машин</span><strong>{data.totals.vehicles}</strong></div>
            <div><span>Залито</span><strong>{data.totals.litres.toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л</strong></div>
            <div><span>Начислено</span><strong>{formatMoney(data.totals.earningsTiyn)}</strong></div>
          </div>

          {data.jobs.length === 0
            ? <div className="empty-state" style={{ marginTop: 12 }}>За этот период работ нет</div>
            : data.jobs.map((job) => (
              <div key={job.jobId} style={{ padding: "11px 0", borderTop: "1px solid var(--line)", fontSize: 13 }}>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "baseline" }}>
                  <strong>{job.make} {job.model}{job.year ? ` · ${job.year}` : ""}</strong>
                  <span>{moment(job.completedAt)}</span>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", color: "var(--muted)" }}>
                  <span>{job.plate || job.code} · {SCOPE_LABELS[job.serviceScope] ?? job.serviceScope}
                    {showMechanic ? ` · ${job.mechanicName}` : ""}</span>
                  <span>{job.litres > 0 ? `${job.litres.toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л` : "без залива"}</span>
                </div>
                {job.items.map((item, index) => (
                  <div key={`${job.jobId}-${index}`} style={{ color: "var(--muted)", marginTop: 2 }}>
                    {item.system === "transmission" ? "Коробка" : "Двигатель"}: {item.productName}
                    {item.viscosity ? ` · ${item.viscosity}` : ""}
                    {item.volumeMl ? ` · ${(item.volumeMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л` : ""}
                  </div>
                ))}
              </div>
            ))}

          {data.total > data.pageSize && (
            <div className="stock-chips" style={{ marginTop: 12 }}>
              <button type="button" className="refresh-button" disabled={page === 0 || loading}
                onClick={() => setPage((current) => Math.max(0, current - 1))}><ChevronLeft size={15} /> Назад</button>
              <span className="stock-chip">Страница {page + 1} из {pageCount}</span>
              <button type="button" className="refresh-button" disabled={page + 1 >= pageCount || loading}
                onClick={() => setPage((current) => current + 1)}>Дальше <ChevronRight size={15} /></button>
            </div>
          )}
        </>
      )}

      {loading && !data && <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем историю…</div>}
    </section>
  );
}
