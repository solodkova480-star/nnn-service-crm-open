import Link from "next/link";
import { ArrowRight, ArrowUpRight, CarFront, ChartNoAxesCombined, ClipboardList, Droplets, Fingerprint, ScanLine, ShieldCheck, Smartphone, Wrench } from "lucide-react";

const roles = [
  { href: "/manager", number: "01", title: "Менеджер", label: "ПРИЁМКА И ЗАКАЗЫ", description: "От встречи клиента до оплаты. Автомобили, заказы и назначение мастеров.", detail: "Открыть приёмку", icon: ClipboardList, accent: "coral" },
  { href: "/mechanic", number: "02", title: "Механик", label: "РАБОТА В ЦЕХЕ", description: "Свои машины в работе, смена и выработка, карточка автомобиля по QR.", detail: "Перейти к работе", icon: Wrench, accent: "blue" },
  { href: "/client/garage", number: "03", title: "Клиент", label: "ЛИЧНЫЙ ГАРАЖ", description: "Все автомобили, история обслуживания и документы в одном кабинете.", detail: "Открыть мой гараж", icon: CarFront, accent: "green" },
  { href: "/owner", number: "04", title: "Владелец", label: "КОНТРОЛЬ СЕРВИСА", description: "Финансы, остатки, команда и движение каждой капли масла.", detail: "Посмотреть обзор", icon: ChartNoAxesCombined, accent: "violet" },
];

/**
 * Рабочий стол команды. Его видит только тот, у кого есть сессия сотрудника:
 * остальных (клиента, запустившего установленное приложение) proxy.ts ещё до
 * рендера уводит в кабинет клиента — клиенту не место среди «Приёмки» и
 * «Обзора владельца».
 */
export default function Home() {
  return <main className="hub-page hub-v2">
    <header className="hub-heading"><div><span className="hub-overline">NNN SERVICE / РАБОЧЕЕ ПРОСТРАНСТВО</span><h1>Сервис начинается здесь<span>.</span></h1><p>Ваши инструменты. Ваша команда. Одна связанная история.</p></div><Link href="/vin-lookup" className="hub-outline-action"><ScanLine size={18} /> Подбор по VIN <ArrowUpRight size={17} /></Link></header>

    <section className="hub-cinematic" aria-labelledby="hub-hero-title">
      <div className="hub-cinematic-image" aria-hidden="true" />
      <div className="hub-cinematic-shade" aria-hidden="true" />
      <div className="hub-cinematic-copy"><span className="hub-dark-label"><span /> ТОЧНОСТЬ В КАЖДОЙ ДЕТАЛИ</span><h2 id="hub-hero-title">Точный сервис.<br /><em>Спокойная работа.</em></h2><p>Когда каждый заказ, каждый мастер<br className="hub-desktop-break" /> и каждый литр на своём месте.</p><div className="hub-hero-actions"><Link href="/manager" className="hub-primary-action">Открыть приёмку <ArrowRight size={18} /></Link><Link href="/mechanic" className="hub-glass-action"><ScanLine size={17} /> Рабочее место механика</Link></div></div>
      <div className="hub-hero-corner" aria-hidden="true"><span>NNN</span><small>SERVICE / OPERATIONS</small><i /></div>
      <div className="hub-cinematic-footer"><span><Fingerprint size={17} /> Один автомобиль — одна история</span><span><ShieldCheck size={17} /> От приёмки до завершения работы</span></div>
    </section>

    <section className="hub-workspaces" aria-labelledby="hub-workspace-title"><div className="hub-section-heading"><div><span className="hub-overline">КАЖДОМУ — СВОИ ИНСТРУМЕНТЫ</span><h2 id="hub-workspace-title">Выберите рабочее место</h2></div><span className="hub-section-note">Всё необходимое для вашей роли</span></div><div className="hub-role-grid">{roles.map(({ href, number, title, label, description, detail, icon: Icon, accent }) => <Link className={`hub-role-card hub-role-${accent}`} key={href} href={href}><div className="hub-role-head"><span className="hub-role-icon"><Icon size={25} strokeWidth={1.6} /></span><span className="hub-role-number">{number}</span></div><span className="hub-role-label">{label}</span><h3>{title}</h3><p>{description}</p><span className="hub-role-link">{detail}<ArrowUpRight size={18} /></span></Link>)}</div></section>

    <section className="hub-utility-grid" aria-label="Инструменты сервиса"><Link className="hub-utility-card hub-vin-card" href="/vin-lookup"><span className="hub-utility-icon"><ScanLine size={28} strokeWidth={1.5} /></span><div><span className="hub-overline">ПОДБОР БЕЗ ДОГАДОК</span><h2>Найдите то, что подходит.</h2><p>Масла, допуски, объём и фильтры по VIN автомобиля.</p></div><span className="hub-utility-arrow"><ArrowUpRight size={21} /></span></Link><Link className="hub-utility-card hub-phone-card" href="/app"><span className="hub-utility-icon"><Smartphone size={28} strokeWidth={1.5} /></span><div><span className="hub-overline">ВСЕГДА ПОД РУКОЙ</span><h2>Весь сервис — в телефоне.</h2><p>Установите приложение для команды и клиентов.</p></div><span className="hub-utility-arrow"><ArrowUpRight size={21} /></span></Link></section>

    <section className="hub-process" aria-label="Порядок обслуживания"><div className="hub-process-title"><Droplets size={23} /><span>Связанный процесс<br /><strong>от начала до результата</strong></span></div><ol><li><span>01</span>Приёмка и оплата</li><li><span>02</span>Назначение механика</li><li><span>03</span>Работа механика</li><li><span>04</span>Списание масла</li></ol></section>
    <footer className="hub-footer"><span>NNN SERVICE</span><p>Порядок в сервисе. Уверенность на дороге.</p></footer>
  </main>;
}
