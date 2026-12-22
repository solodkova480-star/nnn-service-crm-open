"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { AlertTriangle, CircleAlert, X } from "lucide-react";
import { describeRequestError, fetchWithTimeout } from "@/lib/http-timeout";

/**
 * Плашка о состоянии WhatsApp — на стойке, складе и у владельца (F04, R1, BP-01).
 *
 * 25–29.09 телефон сервиса был отвязан от WhatsApp, а CRM показывала «Wappi
 * подключён»: пять дней клиенты не получали бланков, владелец — вечерней
 * сводки, и узнали об этом только из аудита. Теперь канал проверяется по
 * ответу самого Wappi (/api/whatsapp/status), и если сообщения не уходят —
 * это видно красным на каждом экране, пока не починят.
 *
 * Красная — канал не отправляет (что делать — в заголовке). Жёлтая — оплата
 * профиля Wappi кончается в ближайшие 7 дней или есть недоставленные
 * сообщения. Нет данных (сеть, вход истёк) — плашки нет: пугать без
 * оснований нельзя, а сбой связи покажет страж сети.
 *
 * Список «Не доставлено» встроен в плашку: приёмка отвечает «уходит клиенту»
 * до того, как Wappi ответил, и если отправка потом не прошла, увидеть это
 * можно только здесь. Экран, у которого свой список, передаёт
 * onShowUndelivered — тогда кнопка открывает его, а не встроенный.
 */

type ChannelStatus = {
  ok: boolean;
  reason: string;
  code: string;
  paidUntil: string | null;
  daysLeft: number | null;
  checkedAt: string;
  undelivered: number | null;
  /** Уйдут сами, когда канал оживёт. */
  waiting?: number | null;
  /** Сами не уйдут: отдано человеку, нет WhatsApp, устарело. */
  needsPerson?: number | null;
  /** Wappi не ответил — скорее всего дошло, но стоит проверить чат. */
  unconfirmed?: number | null;
};

type UndeliveredItem = {
  id: number;
  kind: "intake" | "completion";
  jobCode: string | null;
  customerName: string | null;
  plate: string | null;
  phone: string;
  status: string;
  attempts: number;
  lastError: string;
  lastReason: string;
  createdAt: string;
  waLink: string;
};

type ResolveAction = "manual" | "dismiss" | "retry";

/** Опрос раз в две минуты: состояние на сервере кэшируется на пять. */
const DEFAULT_POLL_MS = 120_000;
/** За сколько дней до конца оплаты Wappi предупреждаем. */
const PAYMENT_WARNING_DAYS = 7;

/** Заголовок красной плашки: что случилось и что сделать — по причине. */
function redTitle(code: string): string {
  switch (code) {
    case "payment_required":
      return "WhatsApp не отправляет сообщения — закончилась оплата Wappi, продлите профиль на wappi.pro";
    case "not_configured":
      return "WhatsApp не подключён — клиентам можно писать только вручную";
    case "token_rejected":
    case "profile_not_found":
      return "WhatsApp не отправляет сообщения — Wappi не принимает настройки сервера, сообщите разработчику";
    case "timeout":
    case "network":
    case "server_error":
    case "rate_limited":
      return "WhatsApp не отправляет сообщения — Wappi не отвечает. Если не пройдёт за 10 минут, откройте Wappi и проверьте телефон";
    default:
      return "WhatsApp не отправляет сообщения — откройте Wappi и отсканируйте QR";
  }
}

function formatDate(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("ru-KZ", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function formatStamp(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("ru-KZ", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Что с сообщением и что с ним делать — словами, без кодов Wappi. */
function itemState(item: UndeliveredItem): string {
  if (item.status === "pending") return "Ждёт WhatsApp — уйдёт само, когда канал заработает. Можно отправить вручную и нажать «Отправил».";
  if (item.status === "unconfirmed") return "Wappi не ответил — сообщение могло дойти. Проверьте чат с клиентом: дошло — «Отправил», нет — «Повторить».";
  if (item.status === "expired") return "Устарело, пока не работал WhatsApp. Отправьте вручную или нажмите «Не нужно».";
  if (item.lastReason === "handoff") return "WhatsApp не работал — экран предложил отправить вручную. Отправили — нажмите «Отправил»; нет — «Повторить», когда канал заработает.";
  if (item.lastReason === "no_whatsapp") return "У номера нет WhatsApp — позвоните клиенту или исправьте номер в карточке и нажмите «Повторить».";
  return item.lastError ? `Не отправлено: ${item.lastError}` : "Не отправлено";
}

function undeliveredSummary(status: ChannelStatus): string {
  const total = status.undelivered ?? 0;
  if (total <= 0) return "";
  const waiting = status.waiting ?? null;
  const needsPerson = status.needsPerson ?? null;
  // Старый ответ сервера без разбивки — общая фраза, как раньше.
  if (waiting === null || needsPerson === null) {
    return `Не доставлено клиентам: ${total}. ${status.ok ? "Отправьте вручную по списку." : "Уйдут сами, когда WhatsApp заработает, — или отправьте вручную."}`;
  }
  const parts = [
    needsPerson > 0 ? `${needsPerson} — отправьте вручную по списку и нажмите «Отправил»` : "",
    waiting > 0 ? `${waiting} уйдут сами, когда WhatsApp заработает` : "",
  ].filter(Boolean);
  return `Не доставлено клиентам: ${total}. ${parts.join("; ")}.`;
}

const baseStyle: CSSProperties = {
  display: "flex", alignItems: "flex-start", gap: 10, flexWrap: "wrap",
  padding: "12px 14px", borderRadius: 12, fontSize: 13, lineHeight: 1.4, margin: "0 0 12px",
};
const redStyle: CSSProperties = { ...baseStyle, background: "#fee8e4", border: "1px solid #ecc6c9", color: "#7d2b33" };
const yellowStyle: CSSProperties = { ...baseStyle, background: "#fff7e9", border: "1px solid #eed8b5", color: "#8d5b1a" };
const textStyle: CSSProperties = { flex: "1 1 220px", minWidth: 0 };
const smallStyle: CSSProperties = { display: "block", marginTop: 4, fontWeight: 500, opacity: 0.9 };
const buttonStyle: CSSProperties = {
  border: "1px solid currentColor", borderRadius: 9, background: "transparent", color: "inherit",
  padding: "5px 10px", fontSize: 12, fontWeight: 800, cursor: "pointer", textDecoration: "none", display: "inline-block",
};
const closeStyle: CSSProperties = { border: 0, background: "transparent", color: "inherit", cursor: "pointer", padding: 2, lineHeight: 0 };
const listStyle: CSSProperties = { flex: "1 1 100%", minWidth: 0, display: "grid", gap: 8, marginTop: 4 };
const itemStyle: CSSProperties = {
  display: "grid", gap: 6, padding: "10px 12px", borderRadius: 10, background: "rgba(255,255,255,0.7)",
  border: "1px solid rgba(0,0,0,0.08)", color: "#1d2733",
};
const itemActionsStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 6 };

export function WhatsappStatusBanner({
  pollMs = DEFAULT_POLL_MS,
  onShowUndelivered,
  className,
}: {
  pollMs?: number;
  /** Открыть свой список «Не доставлено» — если на экране он есть. Иначе откроется встроенный. */
  onShowUndelivered?: () => void;
  className?: string;
}) {
  const [status, setStatus] = useState<ChannelStatus | null>(null);
  // Жёлтую можно убрать до следующей загрузки страницы; красную — нельзя:
  // её смысл в том, чтобы висеть, пока канал не починят.
  const [yellowHidden, setYellowHidden] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [items, setItems] = useState<UndeliveredItem[] | null>(null);
  const [listError, setListError] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const cancelled = useRef(false);
  // Перечитать состояние после «Отправил» / «Повторить» — тот же загрузчик,
  // что у опроса; живёт в эффекте, сюда кладётся ссылка на него.
  const reloadStatus = useRef<() => Promise<void>>(async () => undefined);

  const loadList = useCallback(async () => {
    setListError("");
    try {
      const response = await fetchWithTimeout("/api/whatsapp/undelivered", { cache: "no-store" }, 15_000);
      const payload = await response.json().catch(() => ({})) as { items?: UndeliveredItem[]; error?: string };
      if (response.status === 401) { setListError("Вход истёк — войдите заново, чтобы увидеть список"); return; }
      if (!response.ok) { setListError(payload.error ?? "Список не загрузился — повторите"); return; }
      if (!cancelled.current) setItems(payload.items ?? []);
    } catch (cause) {
      setListError(describeRequestError(cause, "Список не загрузился — проверьте связь"));
    }
  }, []);

  useEffect(() => {
    cancelled.current = false;
    let busy = false;
    const load = async () => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const response = await fetchWithTimeout("/api/whatsapp/status", { cache: "no-store" }, 15_000);
        // 401 (вход истёк), 5xx — не про WhatsApp: плашку не трогаем.
        if (!response.ok) return;
        const payload = await response.json().catch(() => null) as ChannelStatus | null;
        if (!cancelled.current && payload && typeof payload.ok === "boolean") setStatus(payload);
      } catch {
        // Нет связи — скажет страж сети; прежнее состояние остаётся на экране.
      } finally {
        busy = false;
      }
    };
    reloadStatus.current = load;
    void load();
    const interval = window.setInterval(() => void load(), Math.max(30_000, pollMs));
    // Вернулись на вкладку (часто — после того как отсканировали QR на
    // wappi.pro) — проверяем сразу, а не через две минуты.
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled.current = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [pollMs]);

  const openList = () => {
    if (onShowUndelivered) { onShowUndelivered(); return; }
    const next = !listOpen;
    setListOpen(next);
    if (next) void loadList();
  };

  async function resolve(item: UndeliveredItem, action: ResolveAction) {
    setBusyId(item.id);
    setListError("");
    try {
      const response = await fetchWithTimeout("/api/whatsapp/undelivered", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, action }),
      }, 20_000);
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (response.status === 401) { setListError("Вход истёк — войдите заново и повторите"); return; }
      // 409 — строку уже закрыл кто-то другой: просто обновляем список.
      if (!response.ok && response.status !== 409) { setListError(payload.error ?? "Не удалось отметить сообщение — повторите"); return; }
      await Promise.all([loadList(), reloadStatus.current()]);
    } catch (cause) {
      setListError(describeRequestError(cause, "Не удалось отметить сообщение — проверьте связь"));
    } finally {
      setBusyId(null);
    }
  }

  if (!status) return null;
  const undelivered = status.undelivered ?? 0;
  const unconfirmed = status.unconfirmed ?? 0;
  const undeliveredLine = undeliveredSummary(status);
  const unconfirmedLine = unconfirmed > 0
    ? `Не подтверждено Wappi: ${unconfirmed} — скорее всего дошло, но проверьте чат с клиентом.`
    : "";
  const listCount = undelivered + unconfirmed;
  const listButton = listCount > 0
    ? <button type="button" style={buttonStyle} onClick={openList} aria-expanded={onShowUndelivered ? undefined : listOpen}>
      {listOpen && !onShowUndelivered ? "Скрыть список" : `Не доставлено (${listCount})`}
    </button>
    : null;

  const list = listOpen && !onShowUndelivered ? (
    <div style={listStyle}>
      {listError && <small style={smallStyle} role="alert">{listError}</small>}
      {items === null && !listError && <small style={smallStyle}>Загружаем список…</small>}
      {items !== null && items.length === 0 && <small style={smallStyle}>Недоставленных сообщений нет.</small>}
      {(items ?? []).map((item) => (
        <div key={item.id} style={itemStyle}>
          <strong style={{ fontSize: 13 }}>
            {item.kind === "intake" ? "Подтверждение приёмки" : "Бланк работы"}
            {item.jobCode ? ` · ${item.jobCode}` : ""}
            {item.customerName ? ` · ${item.customerName}` : ""}
            {item.plate ? ` · ${item.plate}` : ""}
          </strong>
          <small style={{ opacity: 0.85 }}>{item.phone}{formatStamp(item.createdAt) ? ` · ${formatStamp(item.createdAt)}` : ""}</small>
          <small>{itemState(item)}</small>
          <div style={itemActionsStyle}>
            <a style={buttonStyle} href={item.waLink} target="_blank" rel="noreferrer">Открыть WhatsApp</a>
            <button type="button" style={buttonStyle} disabled={busyId === item.id} onClick={() => void resolve(item, "manual")}
              title="Клиенту написали вручную — сообщение уйдёт из списка и само уже не отправится">Отправил</button>
            {item.lastReason !== "no_whatsapp" || item.status !== "failed"
              ? <button type="button" style={buttonStyle} disabled={busyId === item.id} onClick={() => void resolve(item, "retry")}
                title={status.ok ? "Отправить ещё раз через Wappi" : "Уйдёт через Wappi, когда канал заработает"}>Повторить</button>
              : <button type="button" style={buttonStyle} disabled={busyId === item.id} onClick={() => void resolve(item, "retry")}
                title="Номер исправили в карточке клиента — отправить на него">Повторить на новый номер</button>}
            <button type="button" style={buttonStyle} disabled={busyId === item.id} onClick={() => void resolve(item, "dismiss")}
              title="Отправлять не нужно — клиент уже всё знает">Не нужно</button>
          </div>
        </div>
      ))}
    </div>
  ) : null;

  if (!status.ok) {
    return (
      <div className={className} style={redStyle} role="alert">
        <CircleAlert size={18} aria-hidden style={{ flex: "none", marginTop: 1 }} />
        <div style={textStyle}>
          <strong>{redTitle(status.code)}</strong>
          {status.reason && <small style={smallStyle}>{status.reason}</small>}
          {undeliveredLine && <small style={smallStyle}>{undeliveredLine}</small>}
          {unconfirmedLine && <small style={smallStyle}>{unconfirmedLine}</small>}
        </div>
        {listButton}
        {list}
      </div>
    );
  }

  const daysLeft = status.daysLeft;
  const paymentSoon = daysLeft !== null && daysLeft <= PAYMENT_WARNING_DAYS;
  // Открытый список не прячем вместе с плашкой: человек как раз с ним работает.
  if ((!paymentSoon && !undeliveredLine && !unconfirmedLine && !listOpen) || (yellowHidden && !listOpen)) return null;
  const paidDate = formatDate(status.paidUntil);
  const paymentLine = paymentSoon
    ? daysLeft !== null && daysLeft <= 0
      ? `Оплата Wappi закончилась${paidDate ? ` ${paidDate}` : ""} — продлите профиль на wappi.pro, иначе WhatsApp перестанет отправлять сообщения`
      : `Оплата Wappi заканчивается${paidDate ? ` ${paidDate}` : ""} (через ${daysLeft} дн.) — продлите профиль на wappi.pro, иначе WhatsApp перестанет отправлять сообщения`
    : "";
  const lines = [paymentLine, undeliveredLine, unconfirmedLine].filter(Boolean);
  return (
    <div className={className} style={yellowStyle} role="status">
      <AlertTriangle size={18} aria-hidden style={{ flex: "none", marginTop: 1 }} />
      <div style={textStyle}>
        <strong>{lines[0] ?? "Недоставленных сообщений нет"}</strong>
        {lines.slice(1).map((line) => <small key={line} style={smallStyle}>{line}</small>)}
      </div>
      {listButton}
      <button type="button" style={closeStyle} aria-label="Скрыть" onClick={() => { setYellowHidden(true); setListOpen(false); }}><X size={16} /></button>
      {list}
    </div>
  );
}
