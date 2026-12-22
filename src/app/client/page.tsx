"use client";

import { formatLiters, formatMoney } from "@/lib/format";
import { ArrowRight, CalendarClock, CarFront, Check, ClipboardCheck, Clock3, Copy, FileCheck2, Gauge, History, LoaderCircle, QrCode, ShieldCheck, Upload } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

type Summary = {
  customer: { name: string };
  vehicle: { id: number; vin: string; plate: string; make: string; model: string; year: number | null; color: string; mileageKm: number };
  order: null | { id: number; code: string; status: string; paymentStatus: string; serviceName: string; amountTiyn: number; expectedVolumeMl: number; mileageKm: number; productName: string; viscosity: string; approvals: string };
  history: Array<{ createdAt: string; mileageKm: number; volumeMl: number; nextServiceKm: number; system: "engine" | "transmission"; productName: string; viscosity: string; mechanicName: string }>;
  mileage: null | { mileageKm: number; source: "customer_reported" | "mechanic_verified"; verificationStatus: "unverified" | "verified"; createdAt: string };
  vehicleQrDataUrl: string;
  vehicleScanToken: string;
  vehicleImage: null | { imageUrl: string; sourcePageUrl: string; sourceTitle: string; author: string; licenseName: string; licenseUrl: string; matchConfidence: "exact_year" | "model" | "fallback" };
  recipient: { name: string; masked: string };
};

type VerifyResult = { status: string; qrDataUrl?: string; token?: string; expiresAt?: string; error?: string; reasons?: string[] };

async function copyText(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}

export default function ClientPage() {
  const [data, setData] = useState<Summary | null>(null);
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tokenCopied, setTokenCopied] = useState(false);
  const [vehicleTokenCopied, setVehicleTokenCopied] = useState(false);
  const [loadError, setLoadError] = useState("");
  const localNow = useMemo(() => {
    const now = new Date();
    now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
    return now.toISOString().slice(0, 16);
  }, []);

  useEffect(() => {
    const accessToken = new URLSearchParams(window.location.search).get("token");
    if (!accessToken) {
      // Без ссылки открываем личный кабинет: там вход по логину и сразу все машины.
      window.location.replace("/client/garage");
      return;
    }
    fetch(`/api/client/summary?token=${encodeURIComponent(accessToken)}`)
      .then(async (response) => {
        // Тело не всегда JSON: при аварии наружу уходит страница платформы, и
        // разбор падал раньше, чем мы успевали показать человеку понятный текст.
        const payload = await response.json().catch(() => null) as (Summary & { error?: string }) | null;
        if (!response.ok || !payload) throw new Error(payload?.error ?? "Карточка автомобиля недоступна");
        return payload as Summary;
      })
      .then(setData)
      .catch((cause) => setLoadError(cause instanceof Error ? cause.message : "Карточка автомобиля недоступна"));
    return undefined;
  }, []);

  async function verifyReceipt(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data?.order) return;
    setBusy(true);
    setError("");
    setResult(null);
    const body = new FormData(event.currentTarget);
    body.set("orderId", String(data.order.id));
    const response = await fetch("/api/receipts/verify", { method: "POST", body });
    const payload = (await response.json()) as VerifyResult;
    if (!response.ok) setError(payload.error ?? payload.reasons?.join(" · ") ?? "Чек не прошел проверку");
    else setResult(payload);
    setBusy(false);
  }

  async function issueTestToken() {
    if (!data?.order) return;
    setBusy(true);
    setError("");
    const response = await fetch("/api/dev/test-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: data.order.id }),
    });
    const payload = (await response.json()) as VerifyResult;
    if (!response.ok) setError(payload.error ?? "Не удалось создать тестовый токен");
    else setResult(payload);
    setBusy(false);
  }

  // Со сломанной ссылки человека уводили на /client/register, а эта страница
  // закрыта входом для сотрудников — клиент упирался в форму «вход сотрудника»
  // и дальше не шёл. Машину заводит менеджер, поэтому здесь только вход в свой
  // кабинет и понятная подсказка.
  if (loadError) return <main className="loading-screen"><ShieldCheck /> <span>{loadError}</span><span className="subtle">Попросите менеджера прислать новую ссылку в WhatsApp.</span><Link href="/client/login">Войти в личный кабинет</Link></main>;
  if (!data) return <main className="loading-screen"><LoaderCircle className="spin" /> Загружаем гараж…</main>;
  const { vehicle, order, recipient } = data;
  const legacyClientCheckoutEnabled: boolean = false;
  const isCompleted = order?.status === "completed";
  const displayedMileage = data.mileage?.mileageKm ?? vehicle.mileageKm;
  const mileageVerified = data.mileage?.verificationStatus === "verified";
  // Считаем по моторному маслу: последней работой могла быть замена в коробке,
  // а у неё интервал 20 000 км вместо 5 000 — и клиент видел, что с двигателем
  // можно ждать вчетверо дольше, чем на самом деле.
  const lastEngineService = data.history.find((item) => item.system === "engine");
  const nextServiceIn = lastEngineService ? Math.max(0, lastEngineService.nextServiceKm - displayedMileage) : 8000;

  return (
    <main className="app-shell client-theme">
      <section className="page-intro compact">
        <div>
          <span className="eyebrow">Добрый день, {data.customer.name}</span>
          <h1>Ваш автомобиль</h1>
        </div>
        {/* Ссылка открывает одну машину. В кабинете их сразу все, с историей и бланками. */}
        <Link className="ghost-button" href="/client/garage"><CarFront size={15} /> Личный кабинет</Link>
      </section>

      <div className="client-layout">
        <section className="stack">
          <article className="panel manager-payment-note">
            <ClipboardCheck size={23} />
            <div><strong>Оплату и новое обслуживание оформляет менеджер</strong><p>Клиенту не нужно загружать чек. После оплаты менеджер сам назначит механика, масло и бочку.</p></div>
          </article>
          <article className="vehicle-card dark-card">
            {data.vehicleImage && <>
              {/* Wikimedia thumbnail selected and validated by the backend. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="vehicle-photo" src={data.vehicleImage.imageUrl} alt={`${vehicle.make} ${vehicle.model}`} />
              <span className="vehicle-photo-shade" />
            </>}
            <div className="vehicle-top">
              <span className="vehicle-icon"><CarFront size={28} /></span>
              <span className="plate">{vehicle.plate}</span>
            </div>
            <div>
              <span className="muted-light">{vehicle.year ?? "Год не указан"} · {vehicle.color || "Цвет не указан"} · VIN …{vehicle.vin.slice(-6)}</span>
              <h2>{vehicle.make} {vehicle.model}</h2>
            </div>
            <div className="vehicle-stats">
              <div><Gauge /><span>{mileageVerified ? "Пробег подтверждён" : "Пробег со слов клиента"}<strong>{displayedMileage.toLocaleString("ru-KZ")} км</strong></span></div>
              <div><CalendarClock /><span>{lastEngineService ? "Следующий сервис" : "Первый сервис"}<strong>{lastEngineService ? `через ${nextServiceIn.toLocaleString("ru-KZ")} км` : "Проверит механик"}</strong></span></div>
            </div>
            {data.vehicleImage && <a className="vehicle-photo-credit" href={data.vehicleImage.sourcePageUrl} target="_blank" rel="noreferrer">Фото: Wikimedia Commons · {data.vehicleImage.licenseName || "открытая лицензия"}</a>}
          </article>

          {order ? <article className="panel service-order">
            <div className="panel-heading">
              <div><span className="eyebrow">{isCompleted ? "Последний заказ" : "Активный заказ"} · {order.code}</span><h2>{order.serviceName}</h2></div>
              <span className={`soft-badge ${isCompleted ? "green" : "amber"}`}>
                {isCompleted ? <><Check size={14} /> Завершён</> : <><Clock3 size={14} /> Оформляет менеджер</>}
              </span>
            </div>
            <div className="service-spec">
              <span className="oil-monogram">M1</span>
              <div><strong>{order.productName} · {order.viscosity}</strong><small>{order.approvals}</small></div>
              <strong>{formatLiters(order.expectedVolumeMl)}</strong>
            </div>
            <div className="total-row"><span>Сумма заказа</span><strong>{formatMoney(order.amountTiyn)}</strong></div>
          </article> : <article className="panel service-order welcome-order">
            <div className="panel-heading"><div><span className="eyebrow">Автомобиль готов к обслуживанию</span><h2>Первая замена ещё не записана</h2></div><span className="soft-badge amber"><Clock3 size={14} /> Ждёт визита</span></div>
            <p className="subtle">Покажите постоянный QR механику. Он откроет именно эту машину, сверит госномер и зафиксирует фактический пробег по одометру.</p>
          </article>}

          <article className="panel history-panel">
            <div className="panel-heading"><div><span className="eyebrow">Журнал автомобиля</span><h2>История обслуживания</h2></div><History /></div>
            {data.history.length === 0 ? (
              <div className="empty-state">Первая запись появится после завершения текущей замены.</div>
            ) : data.history.map((item) => (
              <div className="history-row" key={item.createdAt}>
                <span className="timeline-dot" />
                <div><strong>{item.productName} · {item.viscosity}</strong><small>{item.mileageKm.toLocaleString("ru-KZ")} км · {formatLiters(item.volumeMl)}</small></div>
              </div>
            ))}
          </article>
        </section>

        <section className="stack">
          <article className="panel qr-success vehicle-qr-card">
              <span className="eyebrow">Постоянный QR автомобиля</span>
              <h2>Покажите механику</h2>
              <p>QR открывает техническую карточку только у авторизованного механика. Оплату он не подтверждает.</p>
              {/* Generated by the trusted server from the vehicle public identifier. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={data.vehicleQrDataUrl} alt="QR автомобиля" className="qr-image" />
              <span className={`soft-badge ${mileageVerified ? "green" : "amber"}`}><Gauge size={15} /> {mileageVerified ? "Пробег подтверждён сервисом" : "Механик сверит пробег"}</span>
              <div className="qr-token-box permanent-token-box">
                <span>Постоянный токен автомобиля</span>
                <code>{data.vehicleScanToken}</code>
                <button type="button" onClick={async () => {
                  await copyText(data.vehicleScanToken);
                  setVehicleTokenCopied(true);
                  window.setTimeout(() => setVehicleTokenCopied(false), 1800);
                }}><Copy size={16} /> {vehicleTokenCopied ? "Скопировано" : "Копировать токен"}</button>
              </div>
              <p className="permanent-token-note">QR и токен не истекают, но работают только после входа механика. Персональная ссылка клиента хранится отдельно.</p>
              <p className="security-note"><ShieldCheck size={16} /> Техпаспорт не хранится. В CRM сохранены только подтверждённые поля и хэш документа.</p>
          </article>

          {legacyClientCheckoutEnabled && order && (isCompleted ? (
            <article className="panel qr-success completed-client-card">
              <div className="success-seal"><Check size={28} /></div>
              <span className="eyebrow">Обслуживание записано</span>
              <h2>Всё готово</h2>
              <p>Масло списано, пробег сохранён, а следующая замена рассчитана.</p>
              <div className="completion-metrics one-column">
                <div><span>Следующая замена</span><strong>{data.history[0]?.nextServiceKm.toLocaleString("ru-KZ") ?? "—"} км</strong></div>
                <div><span>Статус перевода</span><strong>Ожидает сверку владельца</strong></div>
              </div>
              <p className="security-note"><ShieldCheck size={16} /> Запись обслуживания уже нельзя изменить задним числом.</p>
            </article>
          ) : !result ? (
            <form className="panel payment-panel" onSubmit={verifyReceipt}>
              <div className="step-number">01</div>
              <span className="eyebrow">Перевод и проверка</span>
              <h2>Загрузите чек</h2>
              <p className="subtle">Переведите точную сумму получателю и прикрепите оригинальный чек.</p>

              <div className="recipient-box"><span>Получатель</span><strong>{recipient.name}</strong><small>{recipient.masked}</small></div>

              <label className="upload-zone">
                <Upload size={24} />
                <span><strong>Выбрать чек</strong><small>PNG, JPG, PDF или тестовый TXT · до 5 МБ</small></span>
                <input name="receipt" type="file" accept="image/*,.pdf,.txt" required />
              </label>

              <div className="field-grid">
                <label><span>ID операции</span><input name="transactionId" placeholder="KZ-83920177" minLength={6} required /></label>
                <label><span>Сумма, ₸</span><input name="amountKzt" type="number" defaultValue={order.amountTiyn / 100} required /></label>
                <label><span>Получатель</span><input name="recipient" defaultValue={recipient.name} required /></label>
                <label><span>Время перевода</span><input name="paidAt" type="datetime-local" defaultValue={localNow} required /></label>
              </div>

              {error && <div className="error-box">{error}</div>}
              <button className="primary-button" disabled={busy}>
                {busy ? <><LoaderCircle className="spin" /> Проверяем…</> : <>Проверить чек <ArrowRight size={18} /></>}
              </button>
              {process.env.NODE_ENV === "development" && <>
                <button className="test-token-button" type="button" disabled={busy} onClick={issueTestToken}>
                  <QrCode size={18} /> Получить тестовый QR и токен без чека
                </button>
                <p className="dev-mode-note">Только для локальной разработки.</p>
              </>}
              <p className="security-note"><ShieldCheck size={16} /> Один идентификатор и один файл нельзя использовать повторно.</p>
            </form>
          ) : (
            <article className="panel qr-success">
              <div className="success-seal"><Check size={28} /></div>
              <span className="eyebrow">Автопроверка пройдена</span>
              <h2>Покажите QR механику</h2>
              <p>Сумма и получатель совпали. Дубликатов не найдено.</p>
              {/* qrcode returns a generated data URL from trusted server code. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={result.qrDataUrl} alt="Одноразовый QR заказа" className="qr-image" />
              <span className="soft-badge green"><QrCode size={15} /> Действует 10 минут · один раз</span>
              <div className="qr-token-box">
                <span>Токен этого QR</span>
                <code>{result.token}</code>
                <button type="button" onClick={async () => {
                  if (!result.token) return;
                  await copyText(result.token);
                  setTokenCopied(true);
                  window.setTimeout(() => setTokenCopied(false), 1800);
                }}><Copy size={16} /> {tokenCopied ? "Скопировано" : "Копировать токен"}</button>
              </div>
              <Link className="secondary-button" href={`/mechanic?token=${encodeURIComponent(result.token ?? "")}`}>
                Открыть экран механика <ArrowRight size={18} />
              </Link>
              <p className="security-note"><FileCheck2 size={16} /> Чек проверен автоматически. Банковская сверка владельцем выполняется отдельно.</p>
            </article>
          ))}
        </section>
      </div>
    </main>
  );
}
