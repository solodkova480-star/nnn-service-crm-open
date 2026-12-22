"use client";

import { ArrowRight, CarFront, KeyRound, LoaderCircle, MessageCircle, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { clientFetch, describeError } from "@/lib/client-web";

type Mode = "login" | "reset";

/**
 * Вход клиента на сайте — тот же аккаунт, что и в Android-приложении.
 *
 * Нужен владельцам айфонов и тем, кто поставил сайт на компьютер: приложения
 * для iOS нет, а сайт добавляется на экран «Домой» и открывается как обычное
 * приложение. Сессия сохраняется в cookie на 90 дней, поэтому пароль
 * спрашивается один раз.
 *
 * Вход только по логину, который клиент придумал по ссылке из WhatsApp.
 * Раньше здесь был ещё режим «Регистрация» по ИИН, а поле называлось «ИИН или
 * логин» — владелец получал жалобы, что «пишут, нужен ИИН». Кабинет
 * заводится только приглашением, поэтому регистрации здесь нет вовсе.
 */
export default function ClientLoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("login");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [codeSent, setCodeSent] = useState(false);

  function switchMode(next: Mode) {
    setMode(next); setError(""); setNotice(""); setCodeSent(false);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true); setError(""); setNotice("");
    try {
      if (mode === "login") {
        // Отправляем ровно то, что человек напечатал: логин «ruslan01» с
        // вырезанными буквами превращался в «01», и вход молча не работал.
        const login = String(form.get("login") ?? "").trim();
        await clientFetch("/api/mobile/auth/login", { body: { login, password: String(form.get("password") ?? "") } });
        router.replace("/client/garage");
        router.refresh();
        return;
      }
      // Восстановление — только по номеру WhatsApp: он есть у каждого
      // клиента, а код приходит именно туда.
      const phone = String(form.get("phone") ?? "").trim();
      if (!codeSent) {
        const result = await clientFetch<{ message: string }>("/api/mobile/auth/reset", { body: { phone } });
        setCodeSent(true);
        setNotice(result.message);
        return;
      }
      const password = String(form.get("password") ?? "");
      if (password !== String(form.get("repeat") ?? "")) { setError("Пароли не совпадают"); return; }
      await clientFetch("/api/mobile/auth/reset", {
        method: "PUT",
        body: { phone, code: String(form.get("code") ?? "").replace(/\D/g, ""), newPassword: password },
      });
      router.replace("/client/garage");
      router.refresh();
    } catch (cause) {
      setError(describeError(cause, "Не удалось выполнить запрос"));
    } finally {
      setBusy(false);
    }
  }

  return <main className="app-shell registration-theme">
    <section className="registration-complete panel client-auth-panel">
      <span className="success-seal">{mode === "reset" ? <KeyRound size={28} /> : <CarFront size={28} />}</span>
      <span className="eyebrow">NNN SERVICE · кабинет клиента</span>
      <h1>{mode === "login" ? "Вход в личный кабинет" : "Восстановление пароля"}</h1>
      <p>
        {mode === "login" && "Логин и пароль, которые вы придумали по ссылке из WhatsApp. Внутри — история замен, электронные бланки и напоминания по вашим машинам."}
        {/* «Забыл логин» отдельного сценария не имеет: логин приходит в том же
            сообщении, что и код, а старому кабинету без логина гараж
            предложит его придумать сразу после входа. */}
        {mode === "reset" && (codeSent ? "Введите код из WhatsApp и придумайте новый пароль. Ваш логин — в том же сообщении." : "Пришлём код в WhatsApp на номер, с которым вы обслуживаетесь, — в сообщении будет и ваш логин.")}
      </p>

      <form onSubmit={submit} className="client-auth-form">
        {mode === "login" ? <>
          {/* Обычное текстовое поле: логин — латиница и цифры, цифровая
              клавиатура или маска «только цифры» не дали бы его набрать. */}
          <label>
            <span>Логин</span>
            <input
              key="login" name="login" inputMode="text" autoCapitalize="none" autoCorrect="off" spellCheck={false}
              minLength={3} maxLength={32} autoComplete="username" placeholder="ваш логин" required autoFocus
            />
          </label>
          <label>
            <span>Пароль</span>
            <input name="password" type="password" minLength={1} autoComplete="current-password" required />
          </label>
        </> : <>
          <label>
            <span>Телефон WhatsApp</span>
            <input
              key="phone" name="phone" type="tel" inputMode="tel" placeholder="+7 777 000 00 00"
              minLength={10} maxLength={24} autoComplete="tel" required autoFocus readOnly={codeSent}
            />
          </label>
          {codeSent && <>
            <label><span>Код из WhatsApp</span><input name="code" inputMode="numeric" maxLength={8} autoComplete="one-time-code" required /></label>
            <label><span>Новый пароль</span><input name="password" type="password" minLength={6} autoComplete="new-password" required /></label>
            <label><span>Повторите пароль</span><input name="repeat" type="password" minLength={6} autoComplete="new-password" required /></label>
          </>}
        </>}

        {notice && <div className="whatsapp-box sent"><div><strong>{notice}</strong></div></div>}
        {error && <div className="error-box">{error}</div>}

        <button className="primary-button" disabled={busy}>
          {busy ? <><LoaderCircle className="spin" /> Секунду…</> : <>
            {mode === "login" ? "Войти" : codeSent ? "Сменить пароль" : "Получить код"}
            <ArrowRight size={18} />
          </>}
        </button>
      </form>

      <div className="client-auth-switch">
        {mode === "reset"
          ? <button type="button" onClick={() => switchMode("login")}>Вспомнили пароль — войти</button>
          : <button type="button" onClick={() => switchMode("reset")}>Забыли логин или пароль?</button>}
      </div>

      {/* Вместо формы регистрации — объяснение, откуда берётся кабинет:
          заводит его сервис, и клиенту нужна только ссылка из WhatsApp. */}
      <p className="security-note"><MessageCircle size={16} /> Кабинет создаётся по ссылке из WhatsApp после визита в NNN Service. Нет ссылки — попросите менеджера отправить её ещё раз.</p>
      {mode === "reset" && <p className="field-hint">Если номер сменился или код не приходит — менеджер на точке сбросит пароль.</p>}
      <p className="security-note"><ShieldCheck size={16} /> Вход сохраняется на 90 дней, пароль спрашивается один раз.</p>
      <p className="subtle"><Link href="/app">Установить приложение на Android</Link></p>
      {/* Сотрудники иногда открывают сайт с этой страницы (она стоит иконкой
          на телефоне клиента, которого обслуживают). Ссылка малозаметная,
          чтобы клиент не принял вход сотрудника за свой. */}
      <p className="subtle" style={{ fontSize: 12, opacity: 0.7, marginTop: 4 }}><Link href="/staff-login">Вход для сотрудников</Link></p>
    </section>
  </main>;
}
