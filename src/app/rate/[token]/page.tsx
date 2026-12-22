"use client";

import { CircleCheck, LoaderCircle, ShieldCheck, Star } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { clientFetch, describeError } from "@/lib/client-web";
import "../../client-cabinet.css";

type Context = {
  jobCode: string; make: string; model: string; plate: string; completedAt: string | null; customerName: string;
  existing: { score: number; comment: string } | null;
};

const SCORE_HINT: Record<number, string> = {
  1: "Очень плохо — расскажите, что случилось",
  2: "Плохо — нам важно понять, что не так",
  3: "Так себе — что можно сделать лучше?",
  4: "Хорошо — спасибо!",
  5: "Отлично — спасибо, будем рады видеть снова!",
};

/**
 * Страница оценки из WhatsApp: клиент открывает ссылку, ставит звёзды, при
 * желании пишет пару слов. Без логина и пароля — ссылка подписана. Одна оценка
 * на работу: повторно открытая страница показывает прежний выбор и даёт его
 * поправить.
 *
 * Меню сотрудников («Приёмка», «Войти») здесь не рисуется: /rate в списке
 * клиентских адресов src/lib/client-routes.ts. Раньше клиент из WhatsApp
 * открывал оценку внутри служебной оболочки и думал, что попал в админку.
 */
export default function RateJobPage() {
  const params = useParams<{ token: string }>();
  const token = String(params?.token ?? "");
  const [context, setContext] = useState<Context | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [score, setScore] = useState(0);
  const [hover, setHover] = useState(0);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let alive = true;
    clientFetch<Context>(`/api/public/rating?token=${encodeURIComponent(token)}`)
      .then((data) => {
        if (!alive) return;
        setContext(data);
        if (data.existing) { setScore(data.existing.score); setComment(data.existing.comment); }
      })
      .catch((cause) => { if (alive) setError(describeError(cause, "Ссылка не действует")); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [token]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!score) { setError("Выберите, сколько звёзд"); return; }
    setError("");
    setBusy(true);
    try {
      await clientFetch("/api/public/rating", { body: { token, score, comment } });
      setSaved(true);
    } catch (cause) {
      setError(describeError(cause, "Не получилось сохранить оценку"));
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return <main className="app-shell registration-theme">
      <section className="registration-complete panel client-auth-panel">
        <span className="success-seal"><LoaderCircle className="spin" size={28} /></span>
        <p>Открываем…</p>
      </section>
    </main>;
  }

  if (!context) {
    return <main className="app-shell registration-theme">
      <section className="registration-complete panel client-auth-panel">
        <span className="success-seal"><ShieldCheck size={28} /></span>
        <span className="eyebrow">NNN SERVICE · оценка работы</span>
        <h1>Ссылка не действует</h1>
        <p>{error || "Проверьте, что открыли ссылку из сообщения целиком."}</p>
      </section>
    </main>;
  }

  const when = context.completedAt ? new Date(context.completedAt).toLocaleDateString("ru-KZ", { day: "numeric", month: "long" }) : "";

  if (saved) {
    return <main className="app-shell registration-theme">
      <section className="registration-complete panel client-auth-panel">
        <span className="success-seal"><CircleCheck size={28} /></span>
        <span className="eyebrow">NNN SERVICE · оценка работы</span>
        <h1>Спасибо!</h1>
        <p>{score >= 4 ? "Рады, что вам понравилось. Ждём на следующую замену — напомним заранее в WhatsApp." : "Мы прочитали вашу оценку и разберёмся. Если хотите обсудить — напишите нам в WhatsApp, ответим сразу."}</p>
        <div className="rating-stars is-static" aria-hidden="true">{[1, 2, 3, 4, 5].map((value) => <Star key={value} size={28} className={value <= score ? "is-on" : ""} />)}</div>
      </section>
    </main>;
  }

  const shown = hover || score;
  return <main className="app-shell registration-theme">
    <section className="registration-complete panel client-auth-panel">
      <span className="success-seal"><Star size={28} /></span>
      <span className="eyebrow">NNN SERVICE · оценка работы</span>
      <h1>{context.customerName}, как всё прошло?</h1>
      <p>{context.make} {context.model} ({context.plate}){when ? `, ${when}` : ""}, заказ {context.jobCode}.{context.existing ? " Вы уже оценивали эту работу — можно поправить." : ""}</p>
      <form onSubmit={submit} className="client-auth-form">
        <div className="rating-stars" role="radiogroup" aria-label="Оценка от 1 до 5">
          {[1, 2, 3, 4, 5].map((value) => (
            <button type="button" key={value} role="radio" aria-checked={score === value} aria-label={`${value} из 5`}
              className={value <= shown ? "is-on" : ""}
              onMouseEnter={() => setHover(value)} onMouseLeave={() => setHover(0)} onClick={() => setScore(value)}>
              <Star size={36} />
            </button>
          ))}
        </div>
        <p className="field-hint rating-hint">{shown ? SCORE_HINT[shown] : "Нажмите на звезду"}</p>
        <label>
          <span>Комментарий (по желанию)</span>
          <textarea name="comment" rows={3} maxLength={600} value={comment} onChange={(event) => setComment(event.target.value)}
            placeholder={score && score <= 3 ? "Что пошло не так?" : "Что понравилось, что улучшить?"} />
        </label>
        {error && <div className="error-box">{error}</div>}
        <button className="primary-button" disabled={busy || !score}>
          {busy ? <><LoaderCircle className="spin" size={17} /> Сохраняем…</> : "Отправить оценку"}
        </button>
      </form>
    </section>
  </main>;
}
