"use client";

import { ArrowLeft, CalendarClock, Check, ChevronRight, Clock3, Droplets, Filter, Gauge, History, LoaderCircle, QrCode, ShieldCheck, Wrench } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { NextServiceTiles, type SystemStatus } from "@/app/client/next-service-tiles";
import { clientFetch, describeError, formatDateTime, formatKm, formatLitres, isUnauthorized } from "@/lib/client-web";

type Blank = {
  id: string; number: string; date: string; system: "engine" | "transmission"; systemLabel: string;
  productName: string; viscosity: string; volumeMl: number; mileageKm: number; nextServiceKm: number;
  mechanicName: string; jobCode: string;
  filters: Array<{ category: string; partNumber: string }>;
};
type Vehicle = {
  id: number; make: string; model: string; year: number | null; plate: string; color: string; vin: string;
  mileageKm: number; projectedMileageKm: number; estimatedDailyKm: number;
  image: { url: string; author: string; sourceUrl: string } | null;
  lastService: Blank | null;
  nextService: { km: number; remainingKm: number; estimatedDate: string | null; overdue: boolean } | null;
  systems: SystemStatus[];
  vehicleQrDataUrl: string;
  history?: Blank[];
  extras?: Array<{ label: string; createdAt: string; detail?: string }>;
};

/** Визит — все бланки одного заказа: масло в двигателе и в коробке меняют за один заезд. */
type Visit = { jobCode: string; date: string; mileageKm: number; mechanics: string[]; blanks: Blank[] };

/**
 * Бланки приходят отсортированными по дате вниз, поэтому порядок визитов
 * сохраняется сам: Map помнит, в каком порядке в неё клали ключи.
 */
function groupVisits(blanks: Blank[]): Visit[] {
  const visits = new Map<string, Visit>();
  for (const blank of blanks) {
    const visit = visits.get(blank.jobCode);
    if (!visit) {
      visits.set(blank.jobCode, {
        jobCode: blank.jobCode, date: blank.date, mileageKm: blank.mileageKm,
        mechanics: [blank.mechanicName], blanks: [blank],
      });
      continue;
    }
    visit.blanks.push(blank);
    if (blank.date > visit.date) visit.date = blank.date;
    if (blank.mileageKm > visit.mileageKm) visit.mileageKm = blank.mileageKm;
    if (!visit.mechanics.includes(blank.mechanicName)) visit.mechanics.push(blank.mechanicName);
  }
  return [...visits.values()];
}

/**
 * Сервисная карточка автомобиля — главный экран клиента после визита.
 *
 * Порядок блоков задан тем, зачем человек сюда заходит: сначала «когда ко мне
 * снова», потом «что мне сделали в прошлый раз», и только потом история и
 * служебные вещи вроде QR. Пробег и QR остались на месте — они здесь и были,
 * просто уехали вниз: каждый день они никому не нужны.
 */
export default function ClientCarPage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const vehicleId = Number(params?.id);
  const [vehicle, setVehicle] = useState<Vehicle | null>(null);
  const [error, setError] = useState("");
  const [mileage, setMileage] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    try {
      const result = await clientFetch<{ vehicle: Vehicle }>(`/api/mobile/vehicles/${vehicleId}`);
      setVehicle(result.vehicle);
      setError("");
    } catch (cause) {
      if (isUnauthorized(cause)) { router.replace("/client/login"); return; }
      setError(describeError(cause, "Не удалось загрузить автомобиль"));
    }
  }, [vehicleId, router]);

  // Загрузку откладываем на микрозадачу: состояние нельзя менять прямо в теле эффекта.
  useEffect(() => { if (Number.isFinite(vehicleId)) void Promise.resolve().then(load); }, [vehicleId, load]);

  async function saveMileage(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      await clientFetch(`/api/mobile/vehicles/${vehicleId}/mileage`, { body: { mileageKm: Number(mileage.replace(/\D/g, "")) } });
      setMileage("");
      setNotice("Пробег сохранён — сроки следующей замены пересчитаны.");
      await load();
    } catch (cause) {
      if (isUnauthorized(cause)) { router.replace("/client/login"); return; }
      setError(describeError(cause, "Не удалось сохранить пробег"));
    } finally { setBusy(false); }
  }

  if (!vehicle) {
    if (error) return <main className="loading-screen"><ShieldCheck /> <span>{error}</span><Link href="/client/garage">Вернуться в гараж</Link></main>;
    return <main className="loading-screen"><LoaderCircle className="spin" /> Загружаем автомобиль…</main>;
  }

  const history = vehicle.history ?? [];
  const extras = vehicle.extras ?? [];
  const visits = groupVisits(history);
  const lastVisit = visits[0] ?? null;
  const earlierVisits = visits.slice(1);
  const systems = vehicle.systems ?? [];
  const dueNow = systems.some((system) => system.overdue);

  return <main className="app-shell client-theme sc-screen">
    <div className="sc-top">
      <Link className="sc-back" href="/client/garage"><ArrowLeft size={16} /> Мой гараж</Link>
      {dueNow
        ? <span className="sc-state due"><Clock3 size={14} /> Пора на замену</span>
        : <span className="sc-state"><Check size={14} /> Всё по сроку</span>}
    </div>

    {error && <div className="error-box">{error}</div>}
    {notice && <div className="whatsapp-box sent"><div><strong>{notice}</strong></div></div>}

    <section className="sc-hero">
      {vehicle.image && <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="sc-hero-photo" src={vehicle.image.url} alt={`${vehicle.make} ${vehicle.model}`} />
        <span className="sc-hero-shade" />
      </>}
      <div className="sc-hero-body">
        <span className="sc-brand">NNN Service · сервисная карточка</span>
        <h1>{vehicle.make} {vehicle.model}</h1>
        <div className="sc-ident">
          <span className="sc-plate">{vehicle.plate}</span>
          <span>{vehicle.year ?? "год не указан"}</span>
          <span>VIN …{vehicle.vin.slice(-6)}</span>
        </div>
        <p className="sc-thanks">Спасибо, что обслуживаете машину у нас. Здесь всё, что мы для неё сделали, и когда ждём вас снова.</p>
        <div className="sc-odo">
          <Gauge size={20} />
          <div>
            <span>Пробег сейчас</span>
            <strong>{formatKm(vehicle.projectedMileageKm || vehicle.mileageKm)}</strong>
          </div>
        </div>
      </div>
    </section>

    {/* Двигатель и коробка — раздельно и крупно: это первое, за чем сюда заходят. */}
    <NextServiceTiles systems={systems} />

    {lastVisit ? <section className="sc-card">
      <div className="sc-card-head">
        <div>
          <span className="eyebrow">Последний визит</span>
          <h2>Что мы сделали</h2>
        </div>
        <CalendarClock />
      </div>
      <div className="sc-visit-date">
        <strong>{formatDateTime(lastVisit.date)}</strong>
        <span>пробег {formatKm(lastVisit.mileageKm)} · заказ {lastVisit.jobCode}</span>
        <span>работу выполнил {lastVisit.mechanics.join(", ")}</span>
      </div>
      {lastVisit.blanks.map((blank) => <div className="sc-line" key={blank.id}>
        <span className="sc-ic"><Droplets size={16} /></span>
        <div>
          <strong>{blank.systemLabel}: {blank.productName} {blank.viscosity}</strong>
          <small>Залили {formatLitres(blank.volumeMl)} · бланк {blank.number}</small>
          {blank.filters.length > 0 && <div className="sc-chips">
            {blank.filters.map((filter) => <span className="sc-chip" key={`${blank.id}-${filter.category}`}>
              <Filter size={11} /> {filter.category} <b>{filter.partNumber}</b>
            </span>)}
          </div>}
        </div>
      </div>)}
      <Link className="sc-row" href={`/client/blank/${lastVisit.blanks[0].id}`}>
        <div><strong>Открыть бланк замены</strong><small>Полный лист: допуски, фильтры, объём — можно распечатать</small></div>
        <ChevronRight size={18} />
      </Link>
    </section> : <section className="sc-card">
      <div className="sc-card-head">
        <div><span className="eyebrow">Последний визит</span><h2>Замен ещё не было</h2></div>
        <CalendarClock />
      </div>
      <p className="sc-empty">Первая запись появится здесь сразу после визита: что залили, сколько, кто менял и когда ждать следующей замены.</p>
    </section>}

    {/* Дополнительные работы идут отдельным списком: это не замены масла, и
        мешать их с бланками значило бы путать журнал. */}
    {extras.length > 0 && <section className="sc-card">
      <div className="sc-card-head">
        <div><span className="eyebrow">Сверх замены масла</span><h2>Дополнительные работы</h2></div>
        <Wrench />
      </div>
      {extras.map((extra, index) => <div className="sc-row" key={`${extra.createdAt}-${extra.label}-${index}`}>
        <div><strong>{extra.label}</strong><small>{extra.detail ? `${extra.detail} · ` : ""}{formatDateTime(extra.createdAt)}</small></div>
        <Wrench size={16} />
      </div>)}
    </section>}

    {earlierVisits.length > 0 && <section className="sc-card">
      <div className="sc-card-head">
        <div><span className="eyebrow">Журнал автомобиля</span><h2>Прошлые визиты</h2></div>
        <History />
      </div>
      {earlierVisits.map((visit) => <Link className="sc-row" key={visit.jobCode} href={`/client/blank/${visit.blanks[0].id}`}>
        <div>
          <strong>{formatDateTime(visit.date)} · {formatKm(visit.mileageKm)}</strong>
          <small>
            {visit.blanks.map((blank) => `${blank.systemLabel}: ${blank.productName} ${blank.viscosity}`.trim()).join(" · ")}
            <br />Менял {visit.mechanics.join(", ")}
          </small>
        </div>
        <Droplets size={16} />
      </Link>)}
    </section>}

    <section className="sc-card">
      <div className="sc-card-head">
        <div><span className="eyebrow">Одометр</span><h2>Сообщить пробег</h2></div>
        <Gauge />
      </div>
      <p className="sc-empty">Чем точнее пробег, тем точнее сроки выше. Механик сверит его при следующем визите.</p>
      <form onSubmit={saveMileage} className="token-entry">
        <input value={mileage} onChange={(event) => setMileage(event.target.value)} inputMode="numeric" placeholder={String(vehicle.projectedMileageKm || vehicle.mileageKm)} required />
        <button className="primary-button" disabled={busy || !mileage.trim()}>Сохранить</button>
      </form>
    </section>

    <section className="sc-card sc-qr">
      <div className="sc-card-head">
        <div><span className="eyebrow">Постоянный QR автомобиля</span><h2>Покажите механику</h2></div>
        <QrCode />
      </div>
      <p className="sc-empty">Механик откроет именно эту машину и сверит госномер. Оплату QR не подтверждает.</p>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={vehicle.vehicleQrDataUrl} alt="QR автомобиля" />
    </section>
  </main>;
}
