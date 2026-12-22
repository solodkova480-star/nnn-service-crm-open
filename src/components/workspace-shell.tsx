"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, CalendarClock, CarFront, ChartNoAxesCombined, ChevronRight, ClipboardList, Clock3, CornerDownLeft, LayoutDashboard, Menu, ScanLine, Search, ShieldCheck, Smartphone, Warehouse, Wrench, X } from "lucide-react";
import { isClientRoute } from "@/lib/client-routes";

type StaffRole = "manager" | "mechanic" | "owner";

/**
 * Меню одно на всех, но показывать всем всё незачем: механик у подъёмника
 * открывал его и видел приёмку, клиентский кабинет и финансы владельца —
 * разделы, куда его всё равно не пустят, а нужный ему один. Поэтому у пунктов
 * есть список ролей; пока роль неизвестна (гость, публичная страница),
 * показывается всё, как было.
 */
const navigation: Array<{
  label: string; href: string; icon: typeof LayoutDashboard; group: string; roles?: StaffRole[];
}> = [
  { label: "Рабочий стол", href: "/", icon: LayoutDashboard, group: "workspace", roles: ["manager", "owner"] },
  { label: "Приёмка", href: "/manager", icon: ClipboardList, group: "workspace", roles: ["manager", "owner"] },
  { label: "Механик", href: "/mechanic", icon: Wrench, group: "workspace", roles: ["manager", "mechanic", "owner"] },
  // Смена и выработка механика — отдельным экраном: под сканером до них было
  // не долистать на телефоне.
  { label: "Моя смена", href: "/mechanic/shift", icon: Clock3, group: "workspace", roles: ["mechanic"] },
  { label: "Склад", href: "/storage", icon: Warehouse, group: "workspace", roles: ["manager", "owner"] },
  { label: "Клиентский кабинет", href: "/client", icon: CarFront, group: "workspace", roles: ["manager", "owner"] },
  { label: "Обзор владельца", href: "/owner", icon: ChartNoAxesCombined, group: "workspace", roles: ["owner"] },
  // Кто что сделал за день — отдельным экраном: владелец открывает его каждый
  // вечер, и искать его внутри длинного обзора было бы лишним шагом.
  { label: "День по операциям", href: "/owner/day", icon: CalendarClock, group: "workspace", roles: ["owner"] },
  { label: "VIN-подбор", href: "/vin-lookup", icon: ScanLine, group: "tools" },
  { label: "Приложение", href: "/app", icon: Smartphone, group: "tools" },
];

function visibleNavigation(role: StaffRole | null) {
  if (!role) return navigation;
  return navigation.filter((item) => !item.roles || item.roles.includes(role));
}

/**
 * Роль до ответа сервера — по адресу страницы.
 *
 * Механик заходит по QR, и пока /api/staff/session не ответил (а у него, как
 * правило, вообще нет сессии сотрудника), роль неизвестна — и в меню у него
 * оказывался весь каталог: приёмка, склад, финансы владельца. В цеху это
 * лишнее: на страницах механика показываем меню механика.
 */
function roleFromPath(pathname: string): StaffRole | null {
  if (pathname === "/mechanic" || pathname.startsWith("/mechanic/")) return "mechanic";
  if (pathname === "/owner" || pathname.startsWith("/owner/")) return "owner";
  return null;
}

function routeActive(pathname: string, href: string) {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

/** Активен один пункт — самый точный: на /mechanic/shift горит «Моя смена», а не ещё и «Механик». */
function activeHref(pathname: string, items: Array<{ href: string }>) {
  return items.filter((item) => routeActive(pathname, item.href)).sort((left, right) => right.href.length - left.href.length)[0]?.href ?? null;
}

const routeDescriptions: Record<string, { description: string; aliases: string }> = {
  "/": { description: "Все рабочие места и быстрый старт", aliases: "главная домой home dashboard начало" },
  "/manager": { description: "Приёмка, заказы, оплата и назначение мастера", aliases: "менеджер приемка заказ клиент оплата склад масло касса manager orders" },
  "/mechanic": { description: "Карточка машины по QR и мои машины в работе", aliases: "механик мастер работа qr сканер замена mechanic" },
  "/mechanic/shift": { description: "Моя смена: машины за день, выработка, история работ", aliases: "смена выработка машины за смену табель история работ механик shift" },
  "/storage": { description: "Бочки, канистры, продажа масла и опт для СТО", aliases: "склад бочки канистры продажа масло опт сто приход остатки storage" },
  "/client": { description: "Автомобиль и история обслуживания", aliases: "клиент авто история машина client" },
  "/owner": { description: "Финансы, команда и контроль сервиса", aliases: "владелец директор деньги аналитика выручка отчет команда сотрудники owner finance" },
  "/owner/day": { description: "Кто что сделал за день: люди, лента, на что посмотреть", aliases: "день операции лента журнал кто что сделал отчет за день менеджер механик действия day report" },
  "/vin-lookup": { description: "Масла, допуски и фильтры по автомобилю", aliases: "vin вин подбор каталог масло фильтр двигатель допуски спецификация search" },
  "/app": { description: "Установка приложения на телефон", aliases: "приложение скачать установка android ios айфон apk app install" },
};
const extraCommandEntries = [
  { href: "/client/garage", label: "Мой гараж", description: "Все автомобили клиента", aliases: "гараж машины клиент авто garage", icon: CarFront },
  { href: "/staff-login", label: "Вход сотрудника", description: "Вход менеджера, механика и владельца", aliases: "войти вход авторизация пароль пин login access", icon: ShieldCheck },
];

/**
 * Быстрый переход показывает те же разделы, что и боковое меню этой роли.
 * Раньше он строился из полного списка, и менеджер по Ctrl K видел «Обзор
 * владельца» и «День по операциям» — данных это не открывало (прокси и API
 * пускают только владельца), но уводило на вход вместо работы.
 */
function commandEntriesFor(menu: typeof navigation) {
  return [...menu.map((item) => ({ ...item, ...routeDescriptions[item.href] })), ...extraCommandEntries];
}

function normalizeSearch(value: string) {
  return value.toLocaleLowerCase("ru-RU").replaceAll("ё", "е").trim();
}

function CommandPalette({ onClose, returnFocus, menu }: { onClose: () => void; returnFocus: HTMLElement | null; menu: typeof navigation }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const terms = normalizeSearch(query).split(/\s+/).filter(Boolean);
  const results = commandEntriesFor(menu).filter((entry) => terms.every((term) => normalizeSearch(`${entry.label} ${entry.description} ${entry.aliases}`).includes(term)));
  const activeIndex = Math.min(selectedIndex, Math.max(0, results.length - 1));

  useEffect(() => {
    const previousFocus = returnFocus;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    inputRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      window.requestAnimationFrame(() => { if (previousFocus?.isConnected) previousFocus.focus(); });
    };
  }, [returnFocus]);

  useEffect(() => {
    dialogRef.current?.querySelector(`#ws-command-option-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  function navigate(href: string) {
    onClose();
    router.push(href);
  }

  return <div className="ws-command-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialogRef} className="ws-command-dialog" role="dialog" aria-modal="true" aria-labelledby="ws-command-title" onKeyDown={(event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (results.length) setSelectedIndex((current) => (Math.min(current, results.length - 1) + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
      }
      if (event.key === "Enter" && document.activeElement === inputRef.current && results[activeIndex]) { event.preventDefault(); navigate(results[activeIndex].href); }
      if (event.key === "Tab") {
        const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('input,button:not([tabindex="-1"])') ?? []);
        const first = focusable[0]; const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
      <div className="ws-command-search"><Search size={22} aria-hidden="true" /><input ref={inputRef} value={query} onChange={(event) => { setQuery(event.target.value); setSelectedIndex(0); }} placeholder="Куда перейдём?" aria-label="Найти раздел" role="combobox" aria-expanded="true" aria-controls="ws-command-results" aria-activedescendant={results.length ? `ws-command-option-${activeIndex}` : undefined} autoComplete="off" spellCheck={false} /><button type="button" onClick={onClose} aria-label="Закрыть быстрый переход"><X size={19} /></button></div>
      <div className="ws-command-heading"><h2 id="ws-command-title">Быстрый переход</h2><span>{results.length ? `Разделов: ${results.length}` : "Нет совпадений"}</span></div>
      <div id="ws-command-results" role="listbox" aria-label="Разделы сервиса" className="ws-command-results">{results.length ? results.map(({ href, label, description, icon: Icon }, index) => <button key={href} type="button" id={`ws-command-option-${index}`} role="option" aria-selected={index === activeIndex} tabIndex={-1} onMouseMove={() => setSelectedIndex(index)} onClick={() => navigate(href)} className={index === activeIndex ? "is-selected" : ""}><span className="ws-command-option-icon"><Icon size={20} /></span><span><strong>{label}</strong><small>{description}</small></span>{index === activeIndex ? <CornerDownLeft size={17} /> : <ArrowRight size={16} />}</button>) : <div className="ws-command-empty"><Search size={27} /><strong>Такой раздел не найден</strong><p>Попробуйте «заказ», «VIN», «гараж» или «финансы».</p></div>}</div>
      <div className="ws-command-footer"><span><kbd>↑</kbd><kbd>↓</kbd> выбрать</span><span><kbd>Enter</kbd> открыть</span><span><kbd>Esc</kbd> закрыть</span></div>
    </div>
  </div>;
}

export function WorkspaceShell({ children }: Readonly<{ children: React.ReactNode }>) {
  const pathname = usePathname();
  // Роль входа решает, какие разделы показывать. Пока ответа нет, меню
  // остаётся полным: лучше лишний пункт, чем пустая колонка у того, кто
  // работает.
  const [role, setRole] = useState<StaffRole | null>(null);
  useEffect(() => {
    // На клиентских страницах меню нет — и спрашивать сессию сотрудника
    // у каждого открывшего ссылку из WhatsApp незачем.
    if (isClientRoute(pathname)) return;
    let cancelled = false;
    void fetch("/api/staff/session", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { role?: StaffRole | null } | null) => {
        if (!cancelled && payload?.role) setRole(payload.role);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [pathname]);
  const menu = visibleNavigation(role ?? roleFromPath(pathname));

  const [openedOnPath, setOpenedOnPath] = useState<string | null>(null);
  const [commandOnPath, setCommandOnPath] = useState<string | null>(null);
  const [commandReturnFocus, setCommandReturnFocus] = useState<HTMLElement | null>(null);
  const mobileOpen = openedOnPath === pathname;
  const commandOpen = commandOnPath === pathname;
  const sidebarRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  // Заголовок в шапке — по самому точному пункту: на /owner/day первым
  // совпадал бы «Обзор владельца».
  const activeRoute = navigation.find((item) => item.href === activeHref(pathname, navigation));
  const currentTitle = pathname === "/staff-login" ? "Вход сотрудника" : activeRoute?.label ?? "Сервис";

  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && (event.code === "KeyK" || event.key.toLowerCase() === "k")) {
        if (document.querySelector('dialog[open], [data-action-dialog="true"]')) return;
        event.preventDefault();
        setOpenedOnPath(null);
        if (commandOnPath === pathname) setCommandOnPath(null);
        else {
          setCommandReturnFocus(document.activeElement instanceof HTMLElement ? document.activeElement : null);
          setCommandOnPath(pathname);
        }
      }
    }
    document.addEventListener("keydown", onShortcut);
    return () => document.removeEventListener("keydown", onShortcut);
  }, [pathname, commandOnPath]);

  useEffect(() => {
    if (!mobileOpen) return;
    const menuButton = menuButtonRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    sidebarRef.current?.querySelector<HTMLButtonElement>(".ws-mobile-close")?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpenedOnPath(null);
        menuButtonRef.current?.focus();
      }
      if (event.key === "Tab") {
        const focusable = Array.from(sidebarRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])') ?? [])
          .filter((element) => element.getClientRects().length > 0);
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    }
    function onDesktop(event: MediaQueryListEvent) {
      if (event.matches) setOpenedOnPath(null);
    }
    const desktop = window.matchMedia("(min-width: 961px)");
    desktop.addEventListener("change", onDesktop);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      desktop.removeEventListener("change", onDesktop);
      document.removeEventListener("keydown", onKeyDown);
      menuButton?.focus();
    };
  }, [mobileOpen]);

  function closeMenu() {
    setOpenedOnPath(null);
    menuButtonRef.current?.focus();
  }

  // Кабинет клиента — отдельный мир. Боковое меню «Приёмка / Механик / Обзор
  // владельца» здесь не только лишнее: оно показывает клиенту служебные
  // разделы и съедает половину экрана телефона, из-за чего гараж и QR
  // приходилось искать скроллом. Клиентские страницы получают чистый холст.
  // Сюда же — оценка работы по ссылке из WhatsApp (/rate/...) и страница
  // установки приложения (/app): клиент открывал их внутри меню сотрудников и
  // видел «Приёмку» с кнопкой «Войти». Список клиентских адресов — один на
  // проект, в src/lib/client-routes.ts.
  if (isClientRoute(pathname)) {
    return <div className="client-root">{children}</div>;
  }

  return (
    <div className={`workspace-root${mobileOpen ? " ws-menu-open" : ""}`}>
      <a className="ws-skip" href="#workspace-content">Перейти к содержимому</a>
      {mobileOpen && <div className="ws-mobile-backdrop" onClick={closeMenu} aria-hidden="true" />}
      <aside ref={sidebarRef} id="workspace-navigation" className="ws-sidebar" aria-label="Навигация NNN SERVICE" role={mobileOpen ? "dialog" : undefined} aria-modal={mobileOpen || undefined} inert={commandOpen || undefined}>
        <div className="ws-brand-row">
          <Link className="ws-brand" href="/" onClick={() => setOpenedOnPath(null)} aria-label="NNN SERVICE — рабочий стол">
            <span className="ws-monogram" aria-hidden="true">NN<span>•</span></span>
            <span className="ws-wordmark">NNN SERVICE<small>СИСТЕМА УПРАВЛЕНИЯ</small></span>
          </Link>
          <button className="ws-icon-button ws-mobile-close" type="button" onClick={closeMenu} aria-label="Закрыть навигацию"><X size={20} /></button>
        </div>
        <div className="ws-location"><span className="ws-location-icon"><Wrench size={17} /></span><span>Маслосервис<small>Рабочее пространство</small></span><span className="ws-location-mark" aria-hidden="true">01</span></div>
        <nav className="ws-navigation" aria-label="Основная навигация">
          {([['workspace', 'Работа сервиса'], ['tools', 'Инструменты']] as const).map(([group, label]) => (
            <div className="ws-nav-group" key={group}>
              <span className="ws-nav-label">{label}</span>
              {menu.filter((item) => item.group === group).map(({ href, label: itemLabel, icon: Icon }) => {
                const active = activeHref(pathname, menu) === href;
                return <Link key={href} href={href} className={`ws-nav-link${active ? " is-active" : ""}`} aria-current={active ? "page" : undefined} onClick={() => setOpenedOnPath(null)}><Icon size={18} strokeWidth={1.7} /><span>{itemLabel}</span>{active && <span className="ws-active-dot" aria-hidden="true" />}</Link>;
              })}
            </div>
          ))}
        </nav>
        <div className="ws-sidebar-bottom">
          <Link href="/app" className="ws-mobile-promo" onClick={() => setOpenedOnPath(null)}><Smartphone size={19} /><span>Сервис всегда рядом<small>Установить приложение</small></span><ArrowUpRight size={16} /></Link>
          <div className="ws-footer-brand"><span>ПОРЯДОК В КАЖДОЙ ДЕТАЛИ</span><i aria-hidden="true" /></div>
        </div>
      </aside>
      <div className="workspace-main" inert={commandOpen || mobileOpen || undefined}>
        <header className="ws-topbar">
          <div className="ws-breadcrumb">
            <button ref={menuButtonRef} className="ws-icon-button ws-menu-button" type="button" aria-expanded={mobileOpen} aria-controls="workspace-navigation" aria-label="Открыть навигацию" onClick={() => setOpenedOnPath(pathname)}><Menu size={22} /></button>
            <Link className="ws-home-crumb" href="/">NNN SERVICE</Link><ChevronRight size={14} aria-hidden="true" /><span aria-current="page">{currentTitle}</span>
          </div>
          <div className="ws-topbar-end"><button type="button" className="ws-command-trigger" onClick={(event) => { setCommandReturnFocus(event.currentTarget); setCommandOnPath(pathname); }} aria-label="Открыть быстрый переход" aria-keyshortcuts="Control+k Meta+k"><Search size={17} /><span>Найти раздел</span><kbd>Ctrl K</kbd></button><Link href="/staff-login" className="ws-access-link" aria-label="Вход сотрудника"><ShieldCheck size={17} /><span>Войти</span><ChevronRight size={14} /></Link></div>
        </header>
        {process.env.NEXT_PUBLIC_DESIGN_PREVIEW === "true" && <div className="ws-preview-banner"><span aria-hidden="true" /><strong>Локальное демо</strong><span>Изолированная копия · вымышленные данные</span></div>}
        <div id="workspace-content" className="workspace-content" tabIndex={-1}>{children}</div>
      </div>
      {commandOpen && <CommandPalette onClose={() => setCommandOnPath(null)} returnFocus={commandReturnFocus} menu={menu} />}
    </div>
  );
}
