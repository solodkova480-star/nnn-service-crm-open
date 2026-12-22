"use client";

import { ArrowLeft, LoaderCircle, Printer, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { clientFetch, describeError, formatDateTime, formatKm, formatLitres, isUnauthorized } from "@/lib/client-web";

type Blank = {
  id: string; number: string; date: string; systemLabel: string; productName: string; viscosity: string;
  approvals: string; volumeMl: number; mileageKm: number; nextServiceKm: number; mechanicName: string;
  jobCode: string; filters: Array<{ category: string; partNumber: string }>;
  vehicle: { make: string; model: string; plate: string; year: number | null };
};
type Service = { name: string; phone: string; address: string };

/**
 * Электронный бланк замены — тот самый листок под капот, только в телефоне.
 * Его можно показать на СТО или при продаже машины: видно дату, пробег, что
 * залито, сколько и кто менял.
 */
export default function ClientBlankPage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const blankId = String(params?.id ?? "");
  const [blank, setBlank] = useState<Blank | null>(null);
  const [service, setService] = useState<Service | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const result = await clientFetch<{ blank: Blank; service: Service }>(`/api/mobile/blanks/${blankId}`);
      setBlank(result.blank);
      setService(result.service);
    } catch (cause) {
      if (isUnauthorized(cause)) { router.replace("/client/login"); return; }
      setError(describeError(cause, "Бланк не найден"));
    }
  }, [blankId, router]);

  // Загрузку откладываем на микрозадачу: состояние нельзя менять прямо в теле эффекта.
  useEffect(() => { if (blankId) void Promise.resolve().then(load); }, [blankId, load]);

  if (error) return <main className="loading-screen"><ShieldCheck /> <span>{error}</span><Link href="/client/garage">Вернуться в гараж</Link></main>;
  if (!blank) return <main className="loading-screen"><LoaderCircle className="spin" /> Открываем бланк…</main>;

  return <main className="app-shell client-theme">
    <section className="page-intro compact no-print">
      <div><Link className="ghost-button" href="/client/garage"><ArrowLeft size={15} /> Гараж</Link></div>
      <button type="button" className="ghost-button" onClick={() => window.print()}><Printer size={15} /> Распечатать</button>
    </section>

    <article className="panel service-blank">
      <header className="service-blank-head">
        <div>
          <span className="eyebrow">{service?.name ?? "NNN SERVICE"}</span>
          <h1>Бланк замены № {blank.number}</h1>
          <span className="subtle">{formatDateTime(blank.date, true)}</span>
        </div>
        <div className="service-blank-stamp">
          <strong>{blank.vehicle.plate}</strong>
          <span>{blank.vehicle.make} {blank.vehicle.model}{blank.vehicle.year ? ` · ${blank.vehicle.year}` : ""}</span>
        </div>
      </header>

      <dl className="service-blank-grid">
        <div><dt>Что залито</dt><dd>{blank.productName} · {blank.viscosity}</dd></div>
        <div><dt>Система</dt><dd>{blank.systemLabel}</dd></div>
        <div><dt>Объём</dt><dd>{formatLitres(blank.volumeMl)}</dd></div>
        <div><dt>Пробег при замене</dt><dd>{formatKm(blank.mileageKm)}</dd></div>
        <div><dt>Следующая замена</dt><dd>{blank.nextServiceKm ? formatKm(blank.nextServiceKm) : "по регламенту"}</dd></div>
        <div><dt>Менял</dt><dd>{blank.mechanicName}</dd></div>
        <div><dt>Заказ</dt><dd>{blank.jobCode}</dd></div>
        {blank.approvals ? <div><dt>Допуски масла</dt><dd>{blank.approvals}</dd></div> : null}
      </dl>

      {blank.filters.length > 0 && <div className="service-blank-filters">
        <span className="eyebrow">Фильтры</span>
        {blank.filters.map((filter) => <div key={`${filter.category}-${filter.partNumber}`}><span>{filter.category}</span><strong>{filter.partNumber}</strong></div>)}
      </div>}

      <footer className="service-blank-foot">
        <ShieldCheck size={16} />
        <span>
          Запись создана механиком в момент замены и не редактируется задним числом.
          {service?.address ? ` ${service.address}.` : ""}
          {service?.phone ? ` ${service.phone}` : ""}
        </span>
      </footer>
    </article>
  </main>;
}
