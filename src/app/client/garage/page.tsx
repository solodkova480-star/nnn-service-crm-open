"use client";

import { Bell, CalendarClock, CarFront, Check, Clock3, Droplets, Gauge, LoaderCircle, LogOut, Plus, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { IosInstallHint } from "@/components/ios-install-hint";
import { NextServiceTiles, type SystemStatus } from "@/app/client/next-service-tiles";
import { clientFetch, describeError, formatDateTime, formatKm, formatLitres, isUnauthorized } from "@/lib/client-web";

type Blank = {
  id: string; number: string; date: string; systemLabel: string; productName: string; viscosity: string;
  volumeMl: number; mileageKm: number; nextServiceKm: number; mechanicName: string; jobCode: string;
};
type Vehicle = {
  id: number; make: string; model: string; year: number | null; plate: string; color: string; vin: string;
  mileageKm: number; projectedMileageKm: number;
  image: { url: string } | null;
  lastService: Blank | null;
  nextService: { km: number; remainingKm: number; estimatedDate: string | null; overdue: boolean } | null;
  systems: SystemStatus[];
};
// login === null — старый кабинет без логина (заведён ещё по ИИН): гараж
// просит его придумать. undefined — сервер старой версии, ничего не просим.
type Account = { id: number; name: string; phone: string; customerId: number | null; login?: string | null };
type Booking = { id: number; scheduledAt: string; status: string; note: string; make?: string; model?: string; plate?: string };
type Notification = { id: number; title: string; body: string; createdAt: string; readAt: string | null };

const BOOKING_STATUS: Record<string, string> = {
  requested: "Заявка отправлена", confirmed: "Подтверждена", cancelled: "Отменена", done: "Выполнена",
};

/**
 * Гараж клиента на сайте: те же машины, история и записи, что и в приложении.
 * Открывается с любого телефона, в том числе с айфона, добавленного на экран
 * «Домой».
 */
export default function ClientGaragePage() {
  const router = useRouter();
  const [account, setAccount] = useState<Account | null>(null);
  const [vehicles, setVehicles] = useState<Vehicle[] | null>(null);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [bookingAt, setBookingAt] = useState("");
  // Записываемся на конкретную машину: менеджер должен знать, что приедет, а
  // клиент с двумя машинами — иметь возможность записать обе.
  const [bookingVehicleId, setBookingVehicleId] = useState<number | null>(null);
  const [newLogin, setNewLogin] = useState("");

  const leaveToLogin = useCallback(() => { router.replace("/client/login"); }, [router]);

  const load = useCallback(async () => {
    try {
      const me = await clientFetch<{ account: Account; vehicles: Vehicle[] }>("/api/mobile/me");
      setAccount(me.account);
      setVehicles(me.vehicles);
      setError("");
      const [bookingList, noteList] = await Promise.all([
        clientFetch<{ bookings: Booking[] }>("/api/mobile/bookings").catch(() => ({ bookings: [] })),
        clientFetch<{ notifications: Notification[] }>("/api/mobile/notifications").catch(() => ({ notifications: [] })),
      ]);
      setBookings(bookingList.bookings ?? []);
      const notes = noteList.notifications ?? [];
      setNotifications(notes);
      // Пометку «прочитано» никто не ставил, и счётчик новых висел вечно: у
      // клиента с парой старых напоминаний в шапке навсегда оставалось
      // «3 новых», а настоящую новость в этой куче было не различить.
      // Открытый кабинет — это и есть прочтение, поэтому отмечаем на сервере
      // сразу, но на экране число за этот заход оставляем: человек должен
      // увидеть, что нового пришло.
      const unreadIds = notes.filter((item) => !item.readAt).map((item) => item.id);
      if (unreadIds.length > 0) {
        void clientFetch("/api/mobile/notifications", { body: { ids: unreadIds.slice(0, 100) } }).catch(() => undefined);
      }
    } catch (cause) {
      if (isUnauthorized(cause)) { leaveToLogin(); return; }
      setError(describeError(cause, "Не удалось загрузить гараж"));
      setVehicles((current) => current ?? []);
    }
  }, [leaveToLogin]);

  // Загрузку откладываем на микрозадачу: состояние нельзя менять прямо в теле эффекта.
  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  async function attach(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await clientFetch<{ vehicle: { make: string; model: string; plate: string } }>("/api/mobile/attach", { body: { code } });
      setNotice(`${result.vehicle.make} ${result.vehicle.model} (${result.vehicle.plate}) — машина в гараже.`);
      setCode("");
      await load();
    } catch (cause) {
      if (isUnauthorized(cause)) { leaveToLogin(); return; }
      setError(describeError(cause, "Не удалось привязать машину"));
    } finally { setBusy(false); }
  }

  async function book(event: React.FormEvent) {
    event.preventDefault();
    if (!bookingAt) return;
    setBusy(true); setError(""); setNotice("");
    try {
      // Время из формы — местное; серверу отправляем с явным смещением.
      await clientFetch("/api/mobile/bookings", {
        body: {
          scheduledAt: new Date(bookingAt).toISOString(),
          vehicleId: bookingVehicleId ?? (vehicles?.length === 1 ? vehicles[0].id : null),
          note: "",
        },
      });
      setBookingAt("");
      setNotice("Записали. Менеджер подтвердит время и напишет в WhatsApp.");
      await load();
    } catch (cause) {
      if (isUnauthorized(cause)) { leaveToLogin(); return; }
      setError(describeError(cause, "Не удалось записаться"));
    } finally { setBusy(false); }
  }

  async function cancelBooking(id: number) {
    setBusy(true);
    try {
      await clientFetch("/api/mobile/bookings", { method: "DELETE", body: { id } });
      await load();
    } catch (cause) {
      setError(describeError(cause, "Не удалось отменить запись"));
    } finally { setBusy(false); }
  }

  async function saveLogin(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await clientFetch<{ account: Account }>("/api/mobile/me/login", { body: { login: newLogin.trim().toLowerCase() } });
      setAccount(result.account);
      setNewLogin("");
      setNotice(`Готово — теперь входите с логином ${result.account.login}.`);
    } catch (cause) {
      if (isUnauthorized(cause)) { leaveToLogin(); return; }
      setError(describeError(cause, "Не удалось сохранить логин"));
    } finally { setBusy(false); }
  }

  async function signOut() {
    // DELETE гасит только эту сессию: приложение на другом телефоне остаётся.
    await clientFetch("/api/mobile/auth/logout", { method: "DELETE" }).catch(() => undefined);
    leaveToLogin();
  }

  if (!vehicles) return <main className="loading-screen"><LoaderCircle className="spin" /> Загружаем гараж…</main>;

  const activeBookings = bookings.filter((booking) => booking.status === "requested" || booking.status === "confirmed");
  const unread = notifications.filter((item) => !item.readAt).length;

  return <main className="app-shell client-theme">
    <section className="page-intro compact">
      <div>
        <span className="eyebrow">Здравствуйте, {account?.name ?? "клиент"}</span>
        <h1>Мой гараж</h1>
        {/* Логин на виду: «забыл логин» отдельного сценария не имеет, и
            клиенту негде было бы его подсмотреть перед входом с другого
            устройства. */}
        {account?.login ? <p className="subtle" style={{ marginTop: 4 }}>Ваш логин для входа: <strong>{account.login}</strong></p> : null}
      </div>
      <button type="button" className="ghost-button" onClick={() => void signOut()}><LogOut size={15} /> Выйти</button>
    </section>

    {error && <div className="error-box">{error}</div>}
    {notice && <div className="whatsapp-box sent"><div><strong>{notice}</strong></div></div>}

    {/* Старый кабинет без логина: клиент вошёл кодом из WhatsApp и в
        следующий раз ему было бы нечего ввести в поле «Логин». Просим
        придумать логин сразу, одним полем. */}
    {account?.login === null && (
      <article className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-heading"><div><span className="eyebrow">Один шаг</span><h2>Придумайте логин для входа</h2></div><ShieldCheck /></div>
        <form onSubmit={saveLogin} className="token-entry">
          <input
            value={newLogin} onChange={(event) => setNewLogin(event.target.value.replace(/\s+/g, ""))}
            placeholder="например, ruslan01" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            autoComplete="username" minLength={3} maxLength={32} required
          />
          <button className="primary-button" disabled={busy || newLogin.trim().length < 3}>Сохранить логин</button>
        </form>
        <p className="field-hint">Латиница, цифры, точка, дефис или подчёркивание — от трёх знаков. Дальше входите по нему и своему паролю.</p>
      </article>
    )}

    <div className="client-layout">
      <section className="stack">
        {vehicles.length === 0 ? (
          <article className="panel">
            <div className="panel-heading"><div><span className="eyebrow">Машин пока нет</span><h2>Привяжите свою машину</h2></div><CarFront /></div>
            <p className="subtle">После приёмки менеджер отправляет вам в WhatsApp личную ссылку на автомобиль. Вставьте её сюда целиком или введите код из неё — машина и вся история появятся в кабинете.</p>
          </article>
        ) : vehicles.map((vehicle) => (
          <article className="panel vehicle-summary-card" key={vehicle.id}>
            <div className="panel-heading">
              <div><span className="eyebrow">{vehicle.plate}</span><h2>{vehicle.make} {vehicle.model}</h2></div>
              {/* Значок берём из тех же сроков по системам, что и плитки ниже:
                  раньше он смотрел только на двигатель и на машине с
                  просроченной коробкой говорил «в порядке». */}
              {(vehicle.systems ?? []).some((system) => system.overdue)
                ? <span className="soft-badge amber"><Clock3 size={14} /> Пора менять</span>
                : <span className="soft-badge green"><Check size={14} /> В порядке</span>}
            </div>

            {/* Пробег строкой, а сроки — плитками по системам: раньше здесь
                стояла одна общая «следующая замена», и клиент не понимал, к
                двигателю она или к коробке. */}
            <p className="sc-garage-odo"><Gauge size={15} /> Пробег {formatKm(vehicle.projectedMileageKm || vehicle.mileageKm)}</p>
            <NextServiceTiles systems={vehicle.systems ?? []} />

            {vehicle.lastService ? (
              <div className="last-service-box">
                <span className="oil-monogram"><Droplets size={17} /></span>
                <div>
                  <strong>{vehicle.lastService.productName} · {vehicle.lastService.viscosity}</strong>
                  <small>
                    {formatDateTime(vehicle.lastService.date, true)} · {formatLitres(vehicle.lastService.volumeMl)} · {formatKm(vehicle.lastService.mileageKm)}
                    <br />Менял {vehicle.lastService.mechanicName} · бланк {vehicle.lastService.number}
                  </small>
                </div>
                <Link className="link-reissue" href={`/client/blank/${vehicle.lastService.id}`}>бланк</Link>
              </div>
            ) : <p className="subtle">Замен ещё не было — первая появится здесь сразу после визита.</p>}

            <Link className="primary-button" href={`/client/car/${vehicle.id}`}>Сервисная карточка <CarFront size={17} /></Link>
          </article>
        ))}

        {/* Подсказка про иконку на «Домой» стоит ниже машины: на первом экране
            человек должен видеть свою машину и сроки замены, а не совет по
            установке. */}
        <IosInstallHint />

        <article className="panel">
          <div className="panel-heading"><div><span className="eyebrow">Новая машина</span><h2>Привязать по коду</h2></div><Plus /></div>
          <form onSubmit={attach} className="token-entry">
            <input value={code} onChange={(event) => setCode(event.target.value)} placeholder="Ссылка из WhatsApp или код client_…" required minLength={10} />
            <button className="primary-button" disabled={busy || code.trim().length < 10}>Привязать</button>
          </form>
          <p className="field-hint">Код — это ваша личная ссылка на автомобиль. Она подтверждает, что машина ваша.</p>
        </article>
      </section>

      <section className="stack">
        <article className="panel">
          <div className="panel-heading"><div><span className="eyebrow">Запись на сервис</span><h2>Выберите время</h2></div><CalendarClock /></div>
          {/* Записаться может и тот, чью карточку сервис ещё не подтвердил:
              запись оформляется на владельца выбранной машины. Раньше здесь
              стояла только проверка карточки, и у клиента, пришедшего по
              ссылке из WhatsApp, форма не показывалась вовсе. */}
          {account?.customerId || vehicles.length > 0 ? <>
            <form onSubmit={book} className="token-entry">
              {(vehicles?.length ?? 0) > 1 && (
                <select value={bookingVehicleId ?? ""} onChange={(event) => setBookingVehicleId(event.target.value ? Number(event.target.value) : null)} required>
                  <option value="">Какая машина приедет?</option>
                  {(vehicles ?? []).map((vehicle) => <option key={vehicle.id} value={vehicle.id}>{vehicle.make} {vehicle.model} · {vehicle.plate}</option>)}
                </select>
              )}
              <input type="datetime-local" value={bookingAt} onChange={(event) => setBookingAt(event.target.value)} required />
              <button className="primary-button" disabled={busy || !bookingAt || ((vehicles?.length ?? 0) > 1 && !bookingVehicleId)}>Записаться</button>
            </form>
            <p className="subtle">Время округляется до получаса — в одном получасе сервис принимает не больше трёх машин.</p>
            {activeBookings.length === 0 ? <p className="subtle">Активных записей нет.</p> : activeBookings.map((booking) => (
              <div className="history-row" key={booking.id}>
                <span className="timeline-dot" />
                <div>
                  <strong>{formatDateTime(booking.scheduledAt, true)}</strong>
                  <small>{BOOKING_STATUS[booking.status] ?? booking.status}{booking.plate ? ` · ${booking.plate}` : ""}</small>
                </div>
                <button type="button" className="link-reissue" onClick={() => void cancelBooking(booking.id)} disabled={busy}>отменить</button>
              </div>
            ))}
          </> : <p className="subtle">Сначала привяжите машину — тогда откроется запись на сервис.</p>}
        </article>

        <article className="panel">
          <div className="panel-heading"><div><span className="eyebrow">Уведомления{unread ? ` · ${unread} новых` : ""}</span><h2>Что происходит с машиной</h2></div><Bell /></div>
          {notifications.length === 0 ? <div className="empty-state">Пока тихо. Здесь появятся напоминания о замене и статусы заказов.</div> : notifications.slice(0, 8).map((item) => (
            <div className="history-row" key={item.id}>
              <span className="timeline-dot" />
              <div><strong>{item.title}</strong><small>{item.body}</small><small className="subtle">{formatDateTime(item.createdAt, true)}</small></div>
            </div>
          ))}
        </article>

        <p className="security-note"><ShieldCheck size={16} /> Вы видите только те машины, владение которыми подтверждено личной ссылкой из WhatsApp или приглашением менеджера.</p>
      </section>
    </div>
  </main>;
}
