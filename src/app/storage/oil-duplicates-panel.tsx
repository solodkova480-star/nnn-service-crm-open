"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, CircleAlert, Layers, LoaderCircle } from "lucide-react";

import { describeRequestError, fetchWithTimeout } from "@/lib/http-timeout";

type Candidate = { id: number; name: string; viscosity: string; liveDrums: number; liveCanisters: number; containers: number; hasManualPrice: boolean };
type Group = { key: string; survivor: Candidate; others: Candidate[] };

const tare = (item: Candidate) => [
  item.liveDrums ? `бочек ${item.liveDrums}` : "",
  item.liveCanisters ? `канистр ${item.liveCanisters}` : "",
  !item.liveDrums && !item.liveCanisters ? "тара пустая" : "",
  item.hasManualPrice ? "цена вбита" : "",
].filter(Boolean).join(", ");

/**
 * Одно масло — одна карточка. Накладная заводила новую карточку на каждую
 * строку прихода: бочка и канистры, канистры 4 л и 1 л одного масла жили
 * отдельно, цену вбивали в одну, а на стойке вторая строка шла с «цена не
 * задана». Здесь владелец видит такие пары и склеивает их одной кнопкой:
 * тара, продажи и вбитые цены переезжают в одну карточку.
 */
export function OilDuplicatesPanel({ onMerged, onSessionExpired }: { onMerged: () => Promise<void>; onSessionExpired: () => void }) {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetchWithTimeout("/api/owner/catalog/merge");
      if (response.status === 401) { onSessionExpired(); return; }
      const payload = await response.json().catch(() => ({})) as { groups?: Group[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Не удалось проверить дубли");
      setGroups(payload.groups ?? []);
    } catch (cause) {
      setFail(describeRequestError(cause, "Не удалось проверить дубли масел"));
    }
  }, [onSessionExpired]);

    // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  async function mergeAll() {
    setBusy(true); setFail(""); setMessage("");
    try {
      const response = await fetchWithTimeout("/api/owner/catalog/merge", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ all: true }),
      }, 60_000);
      if (response.status === 401) { onSessionExpired(); return; }
      const payload = await response.json().catch(() => ({})) as { merged?: Array<{ into: string; from: string[] }>; failed?: Array<{ name: string; error: string }>; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Не удалось склеить");
      const count = (payload.merged ?? []).reduce((total, item) => total + item.from.length, 0);
      setMessage(`Склеено карточек: ${count}. Тара, продажи и цены теперь в одной карточке масла.`);
      if (payload.failed?.length) setFail(`Не склеились: ${payload.failed.map((item) => `${item.name} — ${item.error}`).join("; ")}`);
      setConfirming(false);
      await onMerged();
      await load();
    } catch (cause) {
      setFail(describeRequestError(cause, "Не удалось склеить — повторите"));
    } finally {
      setBusy(false);
    }
  }

  if (groups === null && !fail) return null;
  if (groups && groups.length === 0 && !message && !fail) return null;
  const extra = (groups ?? []).reduce((total, group) => total + group.others.length, 0);

  return (
    <div className="warning-box" role="status" style={{ marginBottom: 14, display: "block" }}>
      {groups && groups.length > 0 && <>
        <p style={{ margin: "0 0 8px", display: "flex", gap: 8, alignItems: "center" }}>
          <Layers size={18} /><strong>Одно масло заведено несколькими карточками: {groups.length}</strong>
        </p>
        <p className="field-hint" style={{ margin: "0 0 8px" }}>
          Из-за этого цена вбита только в одну карточку, остаток делится, а на стойке масло стоит дважды — у второй строки «цена не задана».
          Склейка переносит бочки, канистры, продажи и вбитые цены в одну карточку.
        </p>
        <ul style={{ margin: "0 0 10px", paddingLeft: 18, fontSize: 13, lineHeight: 1.5 }}>
          {groups.map((group) => (
            <li key={group.key}>
              <strong>{group.survivor.name} {group.survivor.viscosity}</strong> ({tare(group.survivor)})
              {" ← "}{group.others.map((item) => `#${item.id} (${tare(item)})`).join(", ")}
            </li>
          ))}
        </ul>
        {confirming
          ? <div className="stock-chips">
            <span className="field-hint">Склеить {extra} {extra === 1 ? "карточку" : "карточек"}? Отменить нельзя.</span>
            <button type="button" className="refresh-button" disabled={busy} onClick={() => void mergeAll()}>
              {busy ? <LoaderCircle className="spin" size={15} /> : "Да, склеить"}
            </button>
            <button type="button" className="refresh-button" disabled={busy} onClick={() => setConfirming(false)}>Отмена</button>
          </div>
          : <button type="button" className="refresh-button" onClick={() => setConfirming(true)}>Склеить все дубли ({extra})</button>}
      </>}
      {message && <p className="soft-badge green" style={{ marginTop: 8 }}><CheckCircle2 size={16} /> {message}</p>}
      {fail && <p className="error-box" style={{ marginTop: 8 }}><CircleAlert size={17} /> {fail}</p>}
    </div>
  );
}
