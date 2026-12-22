"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, CircleCheck, PencilLine, ShieldCheck, X } from "lucide-react";

type Options = { title?: string; confirmLabel?: string; destructive?: boolean; inputLabel?: string };
type Result = boolean | string | null | undefined;
type Request = { id: number; kind: "confirm" | "prompt" | "alert"; message: string; defaultValue: string; options: Options; resolve: (value: Result) => void };
type DialogApi = {
  confirm: (message: string, options?: Options) => Promise<boolean>;
  prompt: (message: string, defaultValue?: string, options?: Options) => Promise<string | null>;
  alert: (message: string, options?: { title?: string }) => Promise<void>;
};

const ActionDialogContext = createContext<DialogApi | null>(null);
const cancelledValue = (request: Request): Result => request.kind === "prompt" ? null : request.kind === "confirm" ? false : undefined;

/** Async equivalents of browser dialogs. Results, defaults and cancel semantics
 * remain unchanged; requests queue rather than overwriting a pending decision. */
export function ActionDialogProvider({ children }: { children: React.ReactNode }) {
  const [active, setActive] = useState<Request | null>(null);
  const current = useRef<Request | null>(null);
  const queue = useRef<Request[]>([]);
  const sequence = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const accept = useRef<HTMLButtonElement>(null);
  const labelId = useId();

  const enqueue = useCallback((kind: Request["kind"], message: string, defaultValue = "", options: Options = {}) => {
    return new Promise<Result>((resolve) => {
      const request = { id: ++sequence.current, kind, message, defaultValue, options, resolve };
      if (current.current) queue.current.push(request);
      else { current.current = request; setActive(request); }
    });
  }, []);

  const finish = useCallback((value: Result) => {
    const request = current.current;
    if (!request) return;
    dialog.current?.close();
    const next = queue.current.shift() ?? null;
    current.current = next;
    setActive(next);
    request.resolve(value);
  }, []);

  const api = useMemo<DialogApi>(() => ({
    confirm: (message, options) => enqueue("confirm", message, "", options).then((result) => result === true),
    prompt: (message, defaultValue, options) => enqueue("prompt", message, defaultValue, options).then((result) => typeof result === "string" ? result : null),
    alert: (message, options) => enqueue("alert", message, "", options).then(() => undefined),
  }), [enqueue]);

  useEffect(() => {
    if (!active || !dialog.current) return;
    const element = dialog.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (!element.open) element.showModal();
    if (active.kind === "prompt") { input.current?.focus(); input.current?.select(); }
    else if (active.kind === "alert") accept.current?.focus();
    else cancel.current?.focus();
    return () => {
      if (element.open) element.close();
      document.body.style.overflow = previousOverflow;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [active]);

  useEffect(() => () => {
    if (current.current) current.current.resolve(cancelledValue(current.current));
    queue.current.forEach((request) => request.resolve(cancelledValue(request)));
    current.current = null;
    queue.current = [];
  }, []);

  return <ActionDialogContext.Provider value={api}>
    {children}
    <dialog ref={dialog} data-action-dialog={active ? "true" : undefined} className={`action-dialog${active?.options.destructive ? " is-destructive" : ""}`}
      aria-labelledby={`${labelId}-title`} aria-describedby={`${labelId}-description`}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex="0"]'));
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}
      onCancel={(event) => { event.preventDefault(); if (active) finish(cancelledValue(active)); }}
      onClick={(event) => {
        if (!active || event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) finish(cancelledValue(active));
      }}>
      {active && <form key={active.id} className="action-dialog-card" onSubmit={(event) => {
        event.preventDefault();
        finish(active.kind === "prompt" ? input.current?.value ?? "" : active.kind === "confirm" ? true : undefined);
      }}>
        <div className="action-dialog-top">
          <span className="action-dialog-icon">{active.options.destructive ? <AlertTriangle size={25} /> : active.kind === "prompt" ? <PencilLine size={25} /> : active.kind === "alert" ? <CircleCheck size={25} /> : <ShieldCheck size={25} />}</span>
          <button type="button" className="action-dialog-close" aria-label="Закрыть диалог" onClick={() => finish(cancelledValue(active))}><X size={20} /></button>
        </div>
        <span className="action-dialog-kicker">NNN SERVICE · {active.kind === "prompt" ? "Уточнение данных" : active.kind === "alert" ? "Сообщение" : "Подтверждение"}</span>
        <h2 id={`${labelId}-title`}>{active.options.title ?? (active.kind === "prompt" ? "Уточним детали" : active.kind === "alert" ? "Информация по действию" : "Подтвердите действие")}</h2>
        <p id={`${labelId}-description`}>{active.message}</p>
        {active.kind === "prompt" && <label className="action-dialog-field"><span>{active.options.inputLabel ?? "Значение"}</span><input ref={input} name="value" defaultValue={active.defaultValue} autoComplete="off" /></label>}
        <div className="action-dialog-footer">
          {active.kind !== "alert" && <button ref={cancel} type="button" className="action-dialog-cancel" onClick={() => finish(cancelledValue(active))}>Отмена</button>}
          <button ref={accept} type="submit" className="action-dialog-accept">{active.options.confirmLabel ?? (active.kind === "alert" ? "Понятно" : active.kind === "prompt" ? "Продолжить" : "Подтвердить")}<ArrowRight size={17} /></button>
        </div>
        <small className="action-dialog-hint">Esc — закрыть{active.kind === "prompt" ? " · Enter — продолжить" : ""}</small>
      </form>}
    </dialog>
  </ActionDialogContext.Provider>;
}

export function useActionDialog() {
  const context = useContext(ActionDialogContext);
  if (!context) throw new Error("useActionDialog requires ActionDialogProvider.");
  return context;
}
