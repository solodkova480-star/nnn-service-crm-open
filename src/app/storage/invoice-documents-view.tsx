"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, Download, ExternalLink, FileArchive, FileText, LoaderCircle, Paperclip, RefreshCw, Trash2 } from "lucide-react";

import { formatMoney } from "@/lib/format";
import { describeRequestError, fetchForScreen, fetchWithTimeout } from "@/lib/http-timeout";
import { compactForArchive } from "./invoice-view";

type InvoiceDocument = {
  id: number; createdAt: string; supplier: string; documentNumber: string; documentDate: string;
  totalTiyn: number; linesCount: number; fileName: string; mime: string; sizeBytes: number; source: "invoice" | "manual"; note: string;
};
type Preset = "month" | "lastMonth" | "quarter" | "all";

const PRESETS: Array<{ id: Preset; label: string }> = [
  { id: "month", label: "Этот месяц" }, { id: "lastMonth", label: "Прошлый месяц" }, { id: "quarter", label: "3 месяца" }, { id: "all", label: "Все" },
];
/** Архив отдаётся частями: больше ~4 МБ за раз платформа не пропустит. */
const ARCHIVE_PART_BYTES = 3.8 * 1024 * 1024;

const almatyToday = () => new Date(Date.now() + 5 * 60 * 60_000).toISOString().slice(0, 10);
const startOf = (day: string) => new Date(`${day}T00:00:00+05:00`).toISOString();
const endOf = (day: string) => new Date(new Date(`${day}T00:00:00+05:00`).getTime() + 24 * 60 * 60_000 - 1).toISOString();
function periodQuery(preset: Preset): string {
  if (preset === "all") return "";
  const today = almatyToday();
  const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const pad = (value: number) => String(value).padStart(2, "0");
  let from = `${today.slice(0, 8)}01`, to = today;
  if (preset === "lastMonth") {
    const y = month === 1 ? year - 1 : year, m = month === 1 ? 12 : month - 1;
    from = `${y}-${pad(m)}-01`; to = `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
  }
  if (preset === "quarter") from = new Date(Date.parse(`${today}T00:00:00Z`) - 89 * 86_400_000).toISOString().slice(0, 10);
  return new URLSearchParams({ from: startOf(from), to: endOf(to) }).toString();
}
const when = (iso: string) => {
  const ms = Date.parse(iso.includes("T") || iso.endsWith("Z") ? iso : `${iso.replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Almaty" }) : iso;
};
const size = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} МБ` : `${Math.max(1, Math.round(bytes / 1024))} КБ`;

/**
 * Журнал накладных поставщиков: скан каждого прихода с реквизитами. Скан
 * сохраняется сам после приёмки во вкладке «Приход»; бумажную накладную или
 * старую можно прикрепить здесь — фото с телефона. Бухгалтеру — архивом.
 */
export function InvoiceDocumentsView({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [preset, setPreset] = useState<Preset>("month");
  const [documents, setDocuments] = useState<InvoiceDocument[] | null>(null);
  const [role, setRole] = useState("");
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState("");
  const [notice, setNotice] = useState("");
  const sessionExpired = useRef(onSessionExpired);
  useEffect(() => { sessionExpired.current = onSessionExpired; }, [onSessionExpired]);
  const query = useMemo(() => periodQuery(preset), [preset]);

  const load = useCallback(async () => {
    setBusy(true); setFail("");
    try {
      const response = await fetchForScreen(`/api/storage/invoice-documents${query ? `?${query}` : ""}`, { cache: "no-store" });
      if (response.status === 401) { sessionExpired.current(); return; }
      const payload = await response.json().catch(() => ({})) as { documents?: InvoiceDocument[]; role?: string; error?: string };
      if (!response.ok || !payload.documents) throw new Error(payload.error ?? "Журнал не загрузился");
      setDocuments(payload.documents); setRole(payload.role ?? "");
    } catch (cause) {
      setFail(describeRequestError(cause, "Журнал накладных не загрузился — повторите"));
    } finally {
      setBusy(false);
    }
  }, [query]);
  // Загрузка журнала при смене периода — синхронизация с сервером.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  // Части архива: документы подряд, пока сумма размеров влезает в предел.
  const parts = useMemo(() => {
    const groups: InvoiceDocument[][] = [];
    let current: InvoiceDocument[] = [], bytes = 0;
    for (const document of [...(documents ?? [])].reverse()) {
      if (current.length && bytes + document.sizeBytes > ARCHIVE_PART_BYTES) { groups.push(current); current = []; bytes = 0; }
      current.push(document); bytes += document.sizeBytes;
    }
    if (current.length) groups.push(current);
    return groups;
  }, [documents]);

  // Прикрепить вручную: бумажная накладная или пришедшая мимо приёмки.
  const fileInput = useRef<HTMLInputElement>(null);
  const [manual, setManual] = useState({ supplier: "", documentNumber: "", documentDate: "", totalKzt: "", note: "" });
  const [manualFile, setManualFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  async function attach() {
    if (!manualFile) { setFail("Выберите файл накладной — PDF или фото"); return; }
    if (!manual.supplier.trim()) { setFail("Укажите поставщика — по нему накладную ищут"); return; }
    setSaving(true); setFail(""); setNotice("");
    try {
      const form = new FormData();
      form.append("file", await compactForArchive(manualFile));
      for (const [key, value] of Object.entries(manual)) form.append(key, value);
      form.append("source", "manual");
      const response = await fetchWithTimeout("/api/storage/invoice-documents", { method: "POST", body: form }, 45_000);
      if (response.status === 401) { sessionExpired.current(); return; }
      const payload = await response.json().catch(() => ({})) as { error?: string; created?: boolean };
      if (!response.ok) throw new Error(payload.error ?? "Скан не сохранился");
      setNotice(payload.created === false ? "Этот файл уже был в журнале — реквизиты дописаны" : "Накладная прикреплена");
      setManual({ supplier: "", documentNumber: "", documentDate: "", totalKzt: "", note: "" }); setManualFile(null);
      await load();
    } catch (cause) {
      setFail(describeRequestError(cause, "Скан не сохранился — повторите"));
    } finally {
      setSaving(false);
    }
  }

  async function remove(document: InvoiceDocument) {
    if (!window.confirm(`Удалить скан «${document.supplier || "без поставщика"}${document.documentNumber ? ` №${document.documentNumber}` : ""}»? Приход на складе останется, пропадёт только файл.`)) return;
    setFail(""); setNotice("");
    try {
      const response = await fetchWithTimeout(`/api/storage/invoice-documents?id=${document.id}`, { method: "DELETE" });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Скан не удалился");
      setNotice("Скан удалён");
      await load();
    } catch (cause) {
      setFail(describeRequestError(cause, "Скан не удалился — повторите"));
    }
  }

  const total = (documents ?? []).reduce((sum, document) => sum + document.totalTiyn, 0);
  return (
    <section className="panel">
      <div className="panel-heading">
        <div><span className="eyebrow">Документы поставщиков</span><h2>Накладные</h2></div>
        <FileText />
      </div>
      <p className="field-hint" style={{ marginTop: 0 }}>
        Скан сохраняется сам, когда накладную принимают во вкладке «Приход». Бумажную или старую накладную прикрепите ниже — фото с телефона.
        Бухгалтеру — архивом за период.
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

      {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
      {notice && <p className="soft-badge green">{notice}</p>}
      {!documents && !fail && <div className="empty-state"><LoaderCircle className="spin" size={17} /> Загружаем…</div>}

      {documents && (documents.length === 0
        ? <div className="empty-state"><CircleAlert /> За этот период сканов нет</div>
        : <>
          <div className="stock-chips" style={{ marginBottom: 10 }}>
            <span className="stock-chip">накладных: {documents.length}{total ? ` · закупка ${formatMoney(total)}` : ""}</span>
            {parts.map((group, index) => (
              <a key={group[0].id} className="refresh-button" href={`/api/storage/invoice-documents?zip=1&ids=${group.map((document) => document.id).join(",")}`} download>
                <FileArchive size={15} /> {parts.length > 1 ? `Архив сканов, часть ${index + 1} из ${parts.length}` : "Скачать все сканы архивом"}
              </a>
            ))}
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th scope="col">Загружена</th><th scope="col">Поставщик</th><th scope="col">Номер</th><th scope="col">Дата документа</th><th scope="col">Позиций</th><th scope="col">Закупка</th><th scope="col">Файл</th><th scope="col">Скан</th></tr></thead>
              <tbody>
                {documents.map((document) => (
                  <tr key={document.id}>
                    <td>{when(document.createdAt)}</td>
                    <td>{document.supplier || "—"}{document.source === "manual" ? <small> · прикреплена вручную</small> : null}{document.note ? <small> · {document.note}</small> : null}</td>
                    <td>{document.documentNumber || "—"}</td>
                    <td>{document.documentDate || "—"}</td>
                    <td>{document.linesCount || "—"}</td>
                    <td>{document.totalTiyn ? formatMoney(document.totalTiyn) : "—"}</td>
                    <td>{document.mime === "application/pdf" ? "PDF" : document.mime.includes("spreadsheet") ? "Excel" : "фото"} · {size(document.sizeBytes)}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <a className="refresh-button" href={`/api/storage/invoice-documents?id=${document.id}&file=1`} target="_blank" rel="noopener" aria-label="Открыть скан"><ExternalLink size={15} /></a>
                      <a className="refresh-button" href={`/api/storage/invoice-documents?id=${document.id}&file=1&download=1`} download aria-label="Скачать скан"><Download size={15} /></a>
                      {role === "owner" && <button type="button" className="refresh-button" onClick={() => void remove(document)} aria-label="Удалить скан"><Trash2 size={15} /></button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>)}

      <h3 style={{ marginTop: 22 }}>Прикрепить накладную</h3>
      <div className="field-grid">
        <label>Файл
          <input ref={fileInput} id="invoice-doc-file" type="file" accept="application/pdf,image/*,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(event) => setManualFile(event.target.files?.[0] ?? null)} />
        </label>
        <label>Поставщик<input id="invoice-doc-supplier" value={manual.supplier} onChange={(event) => setManual((value) => ({ ...value, supplier: event.target.value }))} placeholder="Как в накладной" /></label>
        <label>Номер<input id="invoice-doc-number" value={manual.documentNumber} onChange={(event) => setManual((value) => ({ ...value, documentNumber: event.target.value }))} /></label>
        <label>Дата документа<input id="invoice-doc-date" type="date" value={manual.documentDate} onChange={(event) => setManual((value) => ({ ...value, documentDate: event.target.value }))} /></label>
        <label>Сумма, ₸<input id="invoice-doc-total" inputMode="decimal" value={manual.totalKzt} onChange={(event) => setManual((value) => ({ ...value, totalKzt: event.target.value }))} placeholder="необязательно" /></label>
        <label>Примечание<input id="invoice-doc-note" value={manual.note} onChange={(event) => setManual((value) => ({ ...value, note: event.target.value }))} placeholder="например, без прихода на склад" /></label>
      </div>
      <button type="button" className="primary-button" style={{ marginTop: 10 }} disabled={saving} onClick={() => void attach()}>
        {saving ? <><LoaderCircle className="spin" size={17} /> Сохраняем…</> : <><Paperclip size={17} /> Прикрепить</>}
      </button>
    </section>
  );
}
