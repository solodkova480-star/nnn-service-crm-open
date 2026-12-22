"use client";

import { ArrowRight, CarFront, CircleCheck, LoaderCircle, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { clientFetch, describeError } from "@/lib/client-web";

type Invite = { name: string; phone: string; hasVehicle: boolean };

/**
 * Страница, которую клиент открывает из WhatsApp.
 *
 * Здесь он видит своё имя — значит попал куда надо, — и придумывает логин с
 * паролем. Больше ничего вводить не нужно: имя, телефон и машина уже записаны
 * менеджером при приёме.
 *
 * Ссылка одноразовая и живёт двое суток: после первого успешного входа она
 * перестаёт работать, поэтому пересланная в чат копия чужому человеку ничего не
 * даст. Второй такой ссылки клиенту не приходит — дальше он заходит логином и
 * паролем на /client/login, а забытый пароль восстанавливает кодом, который
 * приходит в WhatsApp на его номер.
 *
 * ИИН здесь не спрашивается и не должен: логин клиент придумывает сам, а
 * имя, телефон и машину уже записал менеджер.
 */
export default function ClientInvitePage() {
  const router = useRouter();
  const params = useParams<{ token: string }>();
  const token = String(params?.token ?? "");

  const [invite, setInvite] = useState<Invite | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  useEffect(() => {
    let alive = true;
    // Все setState ниже стоят после await — то есть уже в колбэке сетевого
    // ответа, а не в теле эффекта.
    clientFetch<Invite>(`/api/client/invite?token=${encodeURIComponent(token)}`)
      .then((data) => { if (alive) setInvite(data); })
      .catch((cause) => { if (alive) setError(describeError(cause, "Ссылка не действует")); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [token]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const login = String(form.get("login") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const repeat = String(form.get("repeat") ?? "");
    setError("");
    if (password !== repeat) { setError("Пароли не совпадают"); return; }
    setBusy(true);
    try {
      await clientFetch("/api/client/invite", { body: { token, login, password } });
      setDone(true);
      // Кабинет уже открыт — сессия поставлена вместе с ответом.
      router.push("/client/garage");
    } catch (cause) {
      setError(describeError(cause, "Не удалось создать кабинет"));
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return <main className="app-shell registration-theme">
      <section className="registration-complete panel client-auth-panel">
        <span className="success-seal"><LoaderCircle className="spin" size={28} /></span>
        <p>Проверяем ссылку…</p>
      </section>
    </main>;
  }

  if (!invite) {
    return <main className="app-shell registration-theme">
      <section className="registration-complete panel client-auth-panel">
        <span className="success-seal"><ShieldCheck size={28} /></span>
        <span className="eyebrow">NNN SERVICE · кабинет клиента</span>
        <h1>Ссылка устарела</h1>
        <p>{error || "Срок истёк или по этой ссылке уже создали кабинет."}</p>
        <p className="field-hint">Если кабинет вы уже заводили — войдите по своему логину и паролю. Если нет, попросите менеджера прислать новое приглашение: это занимает секунду.</p>
        <Link className="primary-button" href="/client/login">Войти, если кабинет уже есть <ArrowRight size={16} /></Link>
      </section>
    </main>;
  }

  return <main className="app-shell registration-theme">
    <section className="registration-complete panel client-auth-panel">
      <span className="success-seal">{done ? <CircleCheck size={28} /> : <CarFront size={28} />}</span>
      <span className="eyebrow">NNN SERVICE · кабинет клиента</span>
      <h1>{invite.name}, добро пожаловать</h1>
      <p>
        Мы уже записали ваши данные и машину{invite.hasVehicle ? "" : ", она появится после первого визита"}.
        Придумайте логин и пароль — по ним вы будете заходить в кабинет: там история обслуживания,
        напоминание о следующей замене и QR-код для механика.
      </p>
      <p className="field-hint">Приглашение выписано на номер {invite.phone}. Ссылка одноразовая и действует двое суток — дальше вход только по логину и паролю.</p>

      <form onSubmit={submit} className="client-auth-form">
        <label>
          <span>Логин</span>
          <input name="login" autoComplete="username" placeholder="например, ruslan01" minLength={3} maxLength={32} required />
          <small className="field-hint">Латиница и цифры, от трёх знаков. Его и будете вводить при входе.</small>
        </label>
        <label>
          <span>Пароль</span>
          <input name="password" type="password" autoComplete="new-password" minLength={6} required />
        </label>
        <label>
          <span>Повторите пароль</span>
          <input name="repeat" type="password" autoComplete="new-password" minLength={6} required />
        </label>
        {error && <div className="error-box">{error}</div>}
        <button className="primary-button" disabled={busy}>
          {busy ? <><LoaderCircle className="spin" size={17} /> Создаём кабинет…</> : <>Открыть кабинет <ArrowRight size={16} /></>}
        </button>
      </form>
    </section>
  </main>;
}
