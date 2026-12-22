"use client";

import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, LoaderCircle, LockKeyhole, ShieldCheck } from "lucide-react";
import { fetchWithTimeout, describeRequestError } from "@/lib/http-timeout";
import { CLIENT_HOME_PATH, FORGET_STAFF_DEVICE_COOKIE } from "@/lib/client-routes";
import { useEffect, useRef, useState } from "react";
import { inferStaffRoleFromNext, safeStaffNextPath, type StaffNavigationRole } from "./navigation";

/**
 * Подсказка с демодоступом — только для локального стенда.
 *
 * Логин и код раньше стояли прямо в разметке страницы. Условие с
 * NEXT_PUBLIC_-флагом сборщик сворачивает не всегда, поэтому строки уезжали в
 * боевой бандл независимо от значения флага — их находил обычный поиск по
 * выданным браузеру файлам. Теперь значения приходят из окружения: на бою их
 * не задают, подставлять нечего, и блок не рисуется вовсе.
 */
const DEMO_LOGIN = process.env.NEXT_PUBLIC_DEMO_LOGIN ?? "";
const DEMO_SECRET = process.env.NEXT_PUBLIC_DEMO_SECRET ?? "";
const DEMO_ACCESS_READY = process.env.NEXT_PUBLIC_DESIGN_PREVIEW === "true" && Boolean(DEMO_LOGIN) && Boolean(DEMO_SECRET);

export default function StaffLoginPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [role, setRole] = useState<StaffNavigationRole>("manager");
  const [showCredential, setShowCredential] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  function fillDemoAccess() {
    const form = formRef.current;
    if (!form || !DEMO_ACCESS_READY) return;
    if (role === "mechanic") {
      const login = form.elements.namedItem("login") as HTMLInputElement;
      const password = form.elements.namedItem("password") as HTMLInputElement;
      login.value = DEMO_LOGIN;
      password.value = DEMO_SECRET;
      password.focus();
    } else {
      const pin = form.elements.namedItem("pin") as HTMLInputElement;
      pin.value = DEMO_SECRET;
      pin.focus();
    }
  }

  useEffect(() => {
    const inferred = inferStaffRoleFromNext(new URLSearchParams(window.location.search).get("next"));
    const timeout = window.setTimeout(() => setRole(inferred), 0);
    return () => window.clearTimeout(timeout);
  }, []);

  async function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    // Механик входит логином и паролем, которые завёл владелец. У менеджера и
    // владельца общий код доступа из настроек — их двое-трое, учётные записи им
    // не нужны.
    const credentials = role === "mechanic"
      ? { role, login: String(form.get("login") ?? "").trim(), password: String(form.get("password") ?? "") }
      : { role, pin: String(form.get("pin") ?? "") };
    // Запрос может не дойти: пропала связь, сервер ответил страницей ошибки
    // вместо JSON, соединение подвисло. Раньше исключение улетало наружу, и
    // кнопка навсегда оставалась в состоянии «Проверяем…» — помогала только
    // перезагрузка страницы. Теперь любой исход возвращает форму в работу.
    try {
      const response = await fetchWithTimeout("/api/staff/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(credentials),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(payload.error ?? `Не удалось войти (ответ сервера ${response.status})`);
        return;
      }
      const authorizedRole: StaffNavigationRole = payload.role === "mechanic" || payload.role === "owner" || payload.role === "manager"
        ? payload.role
        : role;
      const destination = safeStaffNextPath(new URLSearchParams(window.location.search).get("next"), authorizedRole);
      // A protected route may already be cached as a login redirect. A fresh
      // navigation makes the server read the newly issued session cookie.
      window.location.assign(destination);
    } catch (cause) {
      setError(describeRequestError(cause, "Не удалось войти — проверьте связь и попробуйте ещё раз"));
    } finally {
      setBusy(false);
    }
  }

  return <main className="staff-access-page">
    {/* Раньше здесь была ссылка «На рабочий стол». Но на этой странице сессии
        сотрудника ещё нет, а без неё «/» уводит в кабинет клиента — подпись
        бы обманывала. Зато клиент, по ошибке попавший на вход с паролем,
        сразу видит дорогу к себе. Заодно стираем подсказку «устройство
        сотрудника»: если с этого телефона однажды входил сотрудник, клиента
        иначе каждый раз встречал бы вход сотрудника. */}
    <Link href={CLIENT_HOME_PATH} className="staff-access-back" onClick={() => { document.cookie = FORGET_STAFF_DEVICE_COOKIE; }}><ArrowLeft size={16} /> Я клиент — войти в кабинет</Link>
    <div className="staff-access-layout">
      <section className="staff-access-story" aria-label="NNN SERVICE для команды"><span className="hub-dark-label"><span /> ПРОСТРАНСТВО КОМАНДЫ</span><h2>Всё готово<br />к вашей смене<span>.</span></h2><p>Люди, автомобили и точный учёт.<br />Инструменты для слаженной работы сервиса.</p><ul><li><Check size={17} /> Заказы и история обслуживания</li><li><Check size={17} /> Задания и работа механиков</li><li><Check size={17} /> Прозрачный учёт масла и оплаты</li></ul><div className="staff-access-story-bottom"><span className="ws-monogram" aria-hidden="true">NN<span>•</span></span><span>NNN SERVICE<small>ПОРЯДОК В КАЖДОЙ ДЕТАЛИ</small></span></div></section>
      <section className="staff-access-form-panel">
      <span className="staff-access-lock"><LockKeyhole size={23} /></span>
      <span className="hub-overline">ЗАЩИЩЁННЫЙ ДОСТУП</span>
      <h1>Вход сотрудника</h1>
      <p className="staff-access-description">{role === "mechanic"
        ? "Логин и пароль выдаёт владелец. Они привязаны к вашей карточке, заданиям и начислениям."
        : "Введите внутренний код доступа."}</p>
      {DEMO_ACCESS_READY && <div className="staff-access-demo"><strong>Доступ к локальному демо</strong>{role === "mechanic" ? <span>Логин: <code>{DEMO_LOGIN}</code><br />Пароль: <code>{DEMO_SECRET}</code></span> : <span>Код менеджера и владельца:<br /><code>{DEMO_SECRET}</code></span>}<button type="button" onClick={fillDemoAccess}>Заполнить демодоступ <ArrowRight size={15} /></button></div>}
      <form ref={formRef} onSubmit={login} className="staff-access-form">
        <label><span>Роль</span><select value={role} onChange={(event) => { setRole(event.target.value as typeof role); setShowCredential(false); }}><option value="manager">Менеджер</option><option value="mechanic">Механик</option><option value="owner">Владелец</option></select></label>
        {role === "mechanic" ? <>
        <label><span>Логин</span><input name="login" autoCapitalize="none" autoCorrect="off" autoComplete="username" minLength={3} maxLength={32} required autoFocus /></label>
        <div className="staff-credential-field"><label htmlFor="staff-password">Пароль</label><div><input id="staff-password" name="password" type={showCredential ? "text" : "password"} minLength={6} autoComplete="current-password" required /><button type="button" aria-label={showCredential ? "Скрыть пароль" : "Показать пароль"} aria-pressed={showCredential} onClick={() => setShowCredential((value) => !value)}>{showCredential ? <EyeOff size={19} /> : <Eye size={19} />}</button></div></div>
      </> : (
        <div className="staff-credential-field"><label htmlFor="staff-pin">Код доступа</label><div><input id="staff-pin" name="pin" type={showCredential ? "text" : "password"} minLength={10} autoComplete="current-password" required autoFocus /><button type="button" aria-label={showCredential ? "Скрыть код" : "Показать код"} aria-pressed={showCredential} onClick={() => setShowCredential((value) => !value)}>{showCredential ? <EyeOff size={19} /> : <Eye size={19} />}</button></div></div>
      )}
        {error && <div className="error-box" role="alert">{error}</div>}
        <button className="primary-button" disabled={busy}>{busy ? <><LoaderCircle className="spin" /> Проверяем…</> : <>Войти <ArrowRight size={18} /></>}</button>
      </form>
      <p className="staff-access-security"><ShieldCheck size={16} /> Защищённый вход. Сессия действует 12 часов.</p>
    </section>
    </div>
  </main>;
}
