"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, ShieldCheck } from "lucide-react";

import { JobHistoryPanel } from "@/components/job-history";
import { formatMoney } from "@/lib/format";
import { describeRequestError, fetchForScreen } from "@/lib/http-timeout";
import { readViewCache, writeViewCache } from "@/lib/view-cache";

/**
 * Карточка «Моя смена» механика: текущая смена, выработка за день/неделю/месяц,
 * машины в работе, прошлые смены и история работ. Одна и та же — под сканером
 * на /mechanic и отдельным экраном /mechanic/shift (пункт меню «Моя смена»):
 * на айфоне до неё приходилось скроллить весь экран сканера.
 */
/** Выработка за период: то же, что считает /api/mechanic/shift. */
export type ShiftStats = {
  jobs: number;
  vehicles: number;
  engineChanges: number;
  transmissionChanges: number;
  filtersOnly: number;
  litres: number;
  earningsTiyn: number;
};
export type ShiftEntry = { id: number; startedAt: string; endedAt: string | null; note: string; stats: ShiftStats };
export type ShiftBoard = {
  mechanicName: string;
  currentShift: ShiftEntry | null;
  today: ShiftStats;
  week: ShiftStats;
  month: ShiftStats;
  recentShifts: ShiftEntry[];
  /** Закрытые работы: что за машина, когда, какая услуга и сколько залито. */
  recentJobs?: MechanicJobEntry[];
  /** Взятые, но не закрытые работы. */
  activeJobs?: MechanicActiveJobEntry[];
};

export type MechanicActiveJobEntry = {
  jobId: number;
  code: string;
  createdAt: string;
  serviceScope: string;
  status: string;
  customerName: string;
  make: string;
  model: string;
  plate: string;
  year: number | null;
};

export type MechanicJobEntry = {
  jobId: number;
  code: string;
  completedAt: string;
  serviceScope: string;
  mileageKm: number | null;
  customerName: string;
  make: string;
  model: string;
  plate: string;
  year: number | null;
  items: Array<{ system: string; productName: string; viscosity: string; volumeMl: number }>;
};


const SCOPE_LABELS: Record<string, string> = {
  engine: "Двигатель",
  transmission: "Коробка",
  both: "Двигатель и коробка",
  filters: "Только фильтры",
};

/** «2 машины», «5 машин» — число рядом со словом в правильной форме. */
function carsLabel(value: number) {
  const tail = Math.abs(value) % 100;
  if (tail >= 11 && tail <= 14) return "машин";
  const last = tail % 10;
  if (last === 1) return "машина";
  if (last >= 2 && last <= 4) return "машины";
  return "машин";
}

function shiftClock(value: string) {
  return new Date(value).toLocaleTimeString("ru-KZ", { hour: "2-digit", minute: "2-digit" });
}

function shiftDay(value: string) {
  return new Date(value).toLocaleDateString("ru-KZ", { day: "numeric", month: "short" });
}

/**
 * Своя смена механика: с какого времени открыта, сколько машин он сделал и
 * сколько ему за это начислено.
 *
 * Кабинет механика показывал только работу по QR: сделал машину — и она сразу
 * пропала с экрана. Сколько сделано за смену, механик знал со слов менеджера, а
 * это его же табель. Смену по-прежнему открывает и закрывает менеджер, здесь
 * только цифры.
 *
 * Несколько механиков на смене одновременно — обычное дело: каждый видит свою
 * строку, чужую выработку сюда не тянем.
 */
export function MyShiftCard() {
  // Своя смена — сразу из памяти вкладки, свежие цифры приходят следом.
  const [board, setBoard] = useState<ShiftBoard | null>(() => readViewCache<ShiftBoard>("mechanic:shift"));
  const [note, setNote] = useState("");
  const [needsLogin, setNeedsLogin] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchForScreen("/api/mechanic/shift", { cache: "no-store" });
        const payload = await response.json().catch(() => null);
        if (cancelled) return;
        // Сводка смены — не главное на экране. Если она не пришла, карточку
        // машины по QR открыть всё равно можно, поэтому это строчка внизу, а не
        // ошибка во весь экран.
        // Без входа сводка раньше молча не показывалась, и механик открывал
        // кабинет, видел сканер и пустоту под ним — и не понимал, где его
        // машины. Теперь пустота объясняется и ведёт на вход.
        if (response.status === 401) { setNeedsLogin(true); return; }
        if (!response.ok) {
          setNote(String(payload?.error ?? "Смена сейчас не загружается — открыть машину по QR это не мешает"));
          return;
        }
        setBoard(payload as ShiftBoard);
        writeViewCache("mechanic:shift", payload as ShiftBoard);
      } catch (cause) {
        if (!cancelled) setNote(describeRequestError(cause, "Смена сейчас не загружается — открыть машину по QR это не мешает"));
      }
    })();
    return () => { cancelled = true; };
  }, []);

  if (needsLogin) return (
    <section className="panel" style={{ marginTop: 18 }}>
      <div className="panel-heading">
        <div><span className="eyebrow">Моя смена</span><h2>Войдите, чтобы видеть свои машины</h2></div>
        <ShieldCheck />
      </div>
      <p style={{ fontSize: 13, margin: "0 0 12px", color: "var(--muted)" }}>
        Логин и пароль даёт владелец. После входа здесь видны ваши машины в работе и сколько сделано за смену, за день и за месяц, а по QR машины открывается её карточка.
      </p>
      <Link href="/staff-login?next=/mechanic" className="primary-button" style={{ display: "inline-flex", width: "auto" }}>
        Войти как механик <ArrowRight size={16} />
      </Link>
    </section>
  );
  if (note && !board) return <div className="empty-state" style={{ marginTop: 18 }}><AlertTriangle size={17} /> {note}</div>;
  if (!board) return null;

  const shift = board.currentShift;
  return (
    <>
      <section className="panel" style={{ marginTop: 18 }}>
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Моя смена · {board.mechanicName}</span>
          <h2>{shift ? `Открыта с ${shiftClock(shift.startedAt)}` : "Смена не открыта"}</h2>
        </div>
        <span className={shift ? "soft-badge green" : "soft-badge"}>{shift ? <><i /> На смене</> : "Нет смены"}</span>
      </div>
      {/* Минимум 140 px на плитку: на экране 360 px встают в два столбца и
          цифры остаются крупными, а не переносятся по слогам. */}
      <div className="vehicle-access-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))" }}>
        <div><span>Машин за смену</span><strong>{shift?.stats.vehicles ?? 0}</strong></div>
        <div><span>Работ за смену</span><strong>{shift?.stats.jobs ?? 0}</strong></div>
        <div><span>Машин за сегодня</span><strong>{board.today.vehicles}</strong></div>
        <div><span>Начислено за смену</span><strong>{formatMoney(shift?.stats.earningsTiyn ?? 0)}</strong></div>
      </div>
      <p style={{ fontSize: 13, margin: "0 0 4px" }}>
        Двигатель {shift?.stats.engineChanges ?? 0} · коробка {shift?.stats.transmissionChanges ?? 0} · залито {(shift?.stats.litres ?? 0).toLocaleString("ru-KZ")} л
      </p>
      <p style={{ fontSize: 13, margin: 0 }}>
        За неделю {board.week.vehicles} {carsLabel(board.week.vehicles)} и {formatMoney(board.week.earningsTiyn)} · за месяц {board.month.vehicles} {carsLabel(board.month.vehicles)} и {formatMoney(board.month.earningsTiyn)}
      </p>
      {!shift && <p style={{ fontSize: 13, margin: "8px 0 0", color: "var(--muted)" }}>Смену открывает и закрывает менеджер. Машины всё равно считаются: первая закрытая работа откроет смену сама.</p>}
      {/* Машины, которые стоят на нём и ещё не закрыты. Раньше их нигде не было
          видно: вернуться к работе можно было только повторным сканированием
          QR, который уже уехал с клиентом. */}
      {(board.activeJobs?.length ?? 0) > 0 && <>
        <span className="eyebrow" style={{ display: "block", marginTop: 18 }}>В работе сейчас</span>
        {board.activeJobs!.map((job) => (
          <div key={job.jobId} style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "baseline", padding: "11px 0", borderTop: "1px solid var(--line)", fontSize: 13 }}>
            <strong>{job.make} {job.model} · {job.plate || job.code}</strong>
            <span>{SCOPE_LABELS[job.serviceScope] ?? job.serviceScope} · {job.status === "in_progress" ? "начата" : "ждёт"}</span>
          </div>
        ))}
      </>}
      {board.recentShifts.length > 0 && <>
        <span className="eyebrow" style={{ display: "block", marginTop: 18 }}>Прошлые смены</span>
        {board.recentShifts.slice(0, 5).map((entry) => (
          <div key={entry.id} style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", alignItems: "baseline", padding: "11px 0", borderTop: "1px solid var(--line)", fontSize: 13 }}>
            <strong>{shiftDay(entry.startedAt)} · {shiftClock(entry.startedAt)}–{entry.endedAt ? shiftClock(entry.endedAt) : "—"}</strong>
            <span>{entry.stats.vehicles} {carsLabel(entry.stats.vehicles)} · {formatMoney(entry.stats.earningsTiyn)}</span>
          </div>
        ))}
      </>}
      </section>
      {/* День, неделя, месяц и перелистывание — механик смотрит свою выработку
          сам, не дёргая менеджера. */}
      <JobHistoryPanel title="Мои работы" />
    </>
  );
}

