"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CalendarClock, ChevronLeft, ChevronRight, CircleAlert, ListCollapse, LogIn, RefreshCw } from "lucide-react";

import { DAY_REPORT_API, type DayEvent, type DayMoney, type DayPerson, type DayReport } from "@/lib/day-report";
import { describeRequestError, fetchForScreen } from "@/lib/http-timeout";
import {
  ACTOR_LABELS, DAY_MIN, FEED_FILTERS, actionsLabel, actorLine, almatyToday, dayReportFailure, dayShortLabel, feedCounts,
  feedItems, formatDayTitle, hiddenSystemCount, isEmptyDay, isIncompleteDay, isOpenableDay, normalizeReport, pluralRu,
  resolveDay, shiftDay, type FeedFilter, type FeedItem,
} from "./day-view";
import "./day-report.css";

/**
 * «День по операциям» — кто что сделал за день: менеджер, механики, владелец,
 * система. Владелец увидел такой разбор одним файлом и попросил видеть его в
 * CRM каждый день, без разработчика. День живёт в адресе (?date=), чтобы
 * ссылкой на конкретный день можно было поделиться.
 *
 * Next требует границу Suspense вокруг чтения параметров адреса — иначе
 * страница не собирается статически. Пока граница ждёт, виден скелет.
 */
export default function OwnerDayPage() {
  return (
    <Suspense fallback={<main className="app-shell owner-theme dr-page"><DayIntro /><DaySkeleton /></main>}>
      <DayReportScreen />
    </Suspense>
  );
}

type Loaded =
  | { day: string; kind: "ready"; report: DayReport }
  | { day: string; kind: "error"; message: string }
  | { day: string; kind: "unauthorized" };

/** Сегодняшний день подтягивается сам раз в две минуты, пока вкладка на виду. */
const LIVE_REFRESH_MS = 120_000;
/** Пауза после ввода цифры в поле даты, прежде чем открыть набранный день. */
const DATE_TYPING_PAUSE_MS = 700;

function dayHref(day: string) {
  return `/owner/day?date=${day}`;
}

function DayReportScreen() {
  const router = useRouter();
  const params = useSearchParams();
  // «Сегодня» считается при открытии и освежается по кнопке и при возврате на
  // вкладку: страница, оставленная открытой на ночь, иначе считала бы
  // вчерашний день сегодняшним и не пускала «вперёд».
  const [today, setToday] = useState(() => almatyToday());
  const requested = params.get("date");
  const day = resolveDay(requested, today);

  // Адрес без даты (пункт меню) или с кривой датой переписывается на явную:
  // ссылка из адресной строки должна показывать тот же день и завтра.
  useEffect(() => {
    if (requested !== day) router.replace(dayHref(day), { scroll: false });
  }, [requested, day, router]);

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [staleError, setStaleError] = useState<{ day: string; message: string } | null>(null);
  // Вход истёк при фоновом обновлении уже показанного дня: отчёт остаётся на
  // экране, сверху — просьба войти. Стирать ленту посреди чтения нельзя.
  const [sessionExpired, setSessionExpired] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<FeedFilter>("all");
  const [expandSystem, setExpandSystem] = useState(false);
  // Номер последнего запроса: после быстрого перелистывания дней поздний ответ
  // за прошлый день не должен подменить отчёт открытого.
  const sequence = useRef(0);

  const load = useCallback(async (target: string, signal?: AbortSignal) => {
    const ticket = ++sequence.current;
    try {
      const response = await fetchForScreen(`${DAY_REPORT_API}?date=${encodeURIComponent(target)}`, { cache: "no-store", signal });
      if (ticket !== sequence.current) return;
      // Сессия сотрудника живёт 12 часов, а отчёт — только владельцу. Уводить на
      // вход самим нельзя: человек теряет, на чём остановился. Говорим словами.
      if (response.status === 401 || response.status === 403) {
        setLoaded((previous) => (previous?.day === target && previous.kind === "ready" ? previous : { day: target, kind: "unauthorized" }));
        setSessionExpired(target);
        return;
      }
      const payload = await response.json().catch(() => null) as { report?: unknown; error?: unknown } | null;
      if (ticket !== sequence.current) return;
      const report = response.ok ? normalizeReport(payload?.report, target) : null;
      if (!report) throw new Error(dayReportFailure(response.status, payload?.error));
      setLoaded({ day: target, kind: "ready", report });
      setStaleError(null);
      setSessionExpired(null);
    } catch (error) {
      if (signal?.aborted || ticket !== sequence.current) return;
      const message = describeRequestError(error, "Отчёт за день не загрузился.");
      // Сорвавшееся обновление уже показанного дня — не авария: отчёт на экране
      // верен на момент прошлой загрузки. Его оставляем и пишем об устаревании.
      setLoaded((previous) => (previous?.day === target && previous.kind === "ready" ? previous : { day: target, kind: "error", message }));
      setStaleError({ day: target, message });
    }
  }, []);

  // Правило видит вызов функции, которая где-то внутри меняет состояние, и
  // считает это синхронным setState в эффекте. На деле всё меняется после
  // await запроса — как и в кабинете владельца.
  useEffect(() => {
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(day, controller.signal);
    return () => controller.abort();
  }, [day, load]);

  // Сегодняшний день ещё идёт: лента подтягивается сама, когда владелец
  // возвращается на вкладку и раз в две минуты. Прошлые дни не меняются.
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      const now = almatyToday();
      setToday(now);
      if (day === now) void load(day);
    };
    if (day !== today) {
      document.addEventListener("visibilitychange", tick);
      return () => document.removeEventListener("visibilitychange", tick);
    }
    const timer = window.setInterval(tick, LIVE_REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [day, today, load]);

  function goTo(target: string) {
    if (!isOpenableDay(target, today) || target === day) return;
    router.replace(dayHref(target), { scroll: false });
  }

  // Поле даты живёт своим значением. Управляемое напрямую днём из адреса, оно
  // откатывалось к старой дате сразу после ввода (адрес меняется не сразу), и
  // набрать «15» в число было нельзя — выходило 01, потом 05. Переход — когда
  // дата в поле полная и допустимая: сразу по Enter и уходу из поля, при
  // наборе — после паузы, чтобы промежуточное «01» не открывало первое число.
  const [draft, setDraft] = useState(day);
  const [draftFor, setDraftFor] = useState(day);
  if (draftFor !== day) {
    setDraftFor(day);
    setDraft(day);
  }
  const typing = useRef<number | undefined>(undefined);
  // День сменился кнопкой, пока шла пауза набора, — отложенный переход на
  // набранную дату уже не нужен: он перебил бы выбор владельца.
  useEffect(() => () => window.clearTimeout(typing.current), [day]);
  function commitDraft(value: string) {
    window.clearTimeout(typing.current);
    if (isOpenableDay(value, today)) goTo(value);
    else setDraft(day);
  }
  function changeDraft(value: string) {
    setDraft(value);
    window.clearTimeout(typing.current);
    if (isOpenableDay(value, today)) typing.current = window.setTimeout(() => goTo(value), DATE_TYPING_PAUSE_MS);
  }

  async function refresh() {
    setRefreshing(true);
    setToday(almatyToday());
    try {
      await load(day);
    } finally {
      setRefreshing(false);
    }
  }

  const current = loaded?.day === day ? loaded : null;
  const report = current?.kind === "ready" ? current.report : null;
  const title = formatDayTitle(day, today);
  const previous = shiftDay(day, -1);
  const next = shiftDay(day, 1);
  const isToday = day === today;

  return (
    <main className="app-shell owner-theme dr-page" aria-busy={!current || refreshing}>
      <DayIntro day={day} title={title} isToday={isToday}>
        <div className="dr-controls">
          {/* Имя кнопки начинается с видимой надписи («Вчера», «Сегодня»):
              голосовое управление ищет кнопку по тому, что написано на ней, а
              уточнение для диктора идёт следом скрытым текстом. */}
          <div className="dr-daynav" role="group" aria-label="Соседние дни">
            <button type="button" className="dr-nav-button" onClick={() => goTo(previous)} disabled={previous < DAY_MIN}>
              <ChevronLeft size={18} aria-hidden="true" /><span>{dayShortLabel(previous, today)}</span>
              <span className="dr-sr"> — {formatDayTitle(previous, today)}</span>
            </button>
            <button type="button" className="dr-nav-button" onClick={() => goTo(today)} disabled={isToday}>
              Сегодня{isToday && <span className="dr-sr"> — уже открыт</span>}
            </button>
            <button type="button" className="dr-nav-button" onClick={() => goTo(next)} disabled={next > today}>
              <span>{next > today ? "Завтра" : dayShortLabel(next, today)}</span>
              <span className="dr-sr">{next > today ? " — ещё не наступил" : ` — ${formatDayTitle(next, today)}`}</span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          </div>
          <div className="dr-controls-row">
            <label className="dr-date-field">
              <span className="dr-sr">Выбрать дату</span>
              <input
                type="date" value={draft} min={DAY_MIN} max={today}
                onChange={(event) => changeDraft(event.target.value)}
                onBlur={(event) => commitDraft(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") commitDraft(event.currentTarget.value); }}
              />
            </label>
            <button type="button" className="refresh-button dr-refresh" onClick={() => void refresh()} disabled={refreshing}>
              <RefreshCw size={16} className={refreshing ? "spin" : ""} aria-hidden="true" /> {refreshing ? "Обновляем" : "Обновить"}
            </button>
          </div>
        </div>
      </DayIntro>

      <p className="dr-sr" role="status" aria-live="polite">
        {!current ? `Загружаем отчёт за ${title}` : report ? `Отчёт за ${title} загружен` : ""}
      </p>

      {current?.kind === "unauthorized" ? (
        <div className="warning-box dr-state" role="alert">
          <AlertTriangle size={18} aria-hidden="true" />
          <div>
            <strong>Войдите как владелец</strong>
            <small>Отчёт по операциям открывается только под владельцем, а вход сотрудника живёт 12 часов. Войдите заново — вернётесь на этот же день.</small>
          </div>
          <Link className="refresh-button" href={`/staff-login?next=${encodeURIComponent(dayHref(day))}`}><LogIn size={16} aria-hidden="true" /> Войти</Link>
        </div>
      ) : current?.kind === "error" ? (
        <div className="error-box dr-state" role="alert">
          <CircleAlert size={18} aria-hidden="true" />
          <div>
            <strong>Отчёт за день не загрузился</strong>
            <small>{current.message}</small>
          </div>
          <button type="button" className="refresh-button" onClick={() => void refresh()} disabled={refreshing}>
            <RefreshCw size={16} className={refreshing ? "spin" : ""} aria-hidden="true" /> {refreshing ? "Повторяем" : "Повторить"}
          </button>
        </div>
      ) : !report ? (
        <DaySkeleton />
      ) : (
        <>
          {sessionExpired === day && (
            <div className="warning-box dr-state" role="alert">
              <AlertTriangle size={18} aria-hidden="true" />
              <div>
                <strong>Вход истёк — отчёт больше не обновляется</strong>
                <small>На экране — последний загруженный снимок дня. Войдите заново как владелец — вернётесь на этот же день.</small>
              </div>
              <Link className="refresh-button" href={`/staff-login?next=${encodeURIComponent(dayHref(day))}`}><LogIn size={16} aria-hidden="true" /> Войти</Link>
            </div>
          )}
          {staleError?.day === day && (
            <div className="warning-box dr-state" role="status">
              <CircleAlert size={18} aria-hidden="true" />
              <div><strong>Показан прошлый снимок дня</strong><small>{staleError.message}</small></div>
              <button type="button" className="refresh-button" onClick={() => void refresh()} disabled={refreshing}><RefreshCw size={16} aria-hidden="true" /> Повторить</button>
            </div>
          )}
          <ReportView
            report={report}
            title={title}
            isToday={isToday}
            filter={filter}
            onFilter={setFilter}
            expandSystem={expandSystem}
            onExpandSystem={setExpandSystem}
            onRetry={() => void refresh()}
            retrying={refreshing}
          />
        </>
      )}
    </main>
  );
}

function DayIntro({ day, title, isToday, children }: { day?: string; title?: string; isToday?: boolean; children?: React.ReactNode }) {
  return (
    <section className="page-intro owner-intro dr-intro">
      <div className="dr-intro-text">
        <span className="eyebrow">Центр управления · владелец · время Алматы</span>
        <h1>День по операциям</h1>
        <p className="dr-date">
          <CalendarClock size={22} aria-hidden="true" />
          {day && title ? <time dateTime={day}>{title}</time> : <span className="dr-sk dr-sk-date" aria-hidden="true" />}
          {isToday && <span className="dr-today">сегодня</span>}
        </p>
      </div>
      {children}
    </section>
  );
}

function ReportView({ report, title, isToday, filter, onFilter, expandSystem, onExpandSystem, onRetry, retrying }: {
  report: DayReport; title: string; isToday: boolean;
  filter: FeedFilter; onFilter: (filter: FeedFilter) => void;
  expandSystem: boolean; onExpandSystem: (expand: boolean) => void;
  onRetry: () => void; retrying: boolean;
}) {
  const counts = useMemo(() => feedCounts(report.feed), [report.feed]);
  const items = useMemo(() => feedItems(report.feed, filter, expandSystem), [report.feed, filter, expandSystem]);
  // Кнопка «развернуть/свернуть» нужна, только когда во «Всех» есть что
  // сворачивать; число на ней — сколько строк реально спрятано.
  const hidden = useMemo(() => hiddenSystemCount(feedItems(report.feed, "all", false)), [report.feed]);
  const empty = isEmptyDay(report);
  const incomplete = isIncompleteDay(report);
  const systemToggle = useRef<HTMLButtonElement>(null);
  // Нажатая свёрнутая строка исчезает — на её месте встают события. Фокус с
  // клавиатуры иначе улетел бы в начало страницы; ставим его на переключатель
  // над лентой, не прокручивая экран.
  function expandFromRun() {
    onExpandSystem(true);
    window.requestAnimationFrame(() => systemToggle.current?.focus({ preventScroll: true }));
  }

  return (
    <div className="dr-body">
      {report.summary && <p className="dr-summary">{report.summary}</p>}

      {report.tiles.length > 0 && (
        <ul className="dr-tiles" aria-label="Итоги дня">
          {report.tiles.map((tile, index) => (
            <li key={`${tile.label}-${index}`} className={`dr-tile is-${tile.tone}`}>
              <span className="dr-tile-label">{tile.label}</span>
              <strong>{tile.value}</strong>
              {tile.hint && <small>{tile.hint}</small>}
            </li>
          ))}
        </ul>
      )}

      {empty && incomplete ? (
        // Лента пуста, но часть дня не прочиталась: «операций нет» здесь было
        // бы уверенной неправдой.
        <div className="dr-empty is-incomplete" role="alert">
          <CircleAlert size={28} aria-hidden="true" />
          <strong>Данные за день прочитались не полностью</strong>
          <p>Не прочиталось: {report.unreadable?.join(", ")}. Операции за этот день могли быть — повторите загрузку.</p>
          <button type="button" className="refresh-button" onClick={onRetry} disabled={retrying}>
            <RefreshCw size={16} className={retrying ? "spin" : ""} aria-hidden="true" /> {retrying ? "Повторяем" : "Повторить"}
          </button>
        </div>
      ) : empty ? (
        <div className="dr-empty">
          <CalendarClock size={28} aria-hidden="true" />
          <strong>За этот день операций нет</strong>
          <p>{isToday ? "Ни заказов, ни оплат, ни продаж пока не было. День ещё идёт — лента обновится сама." : "Ни заказов, ни оплат, ни продаж, ни действий в журнале за этот день."}</p>
        </div>
      ) : (
        <>
          {report.people.length > 0 && (
            <section className="dr-section" aria-labelledby="dr-people-heading">
              <h2 id="dr-people-heading">По людям</h2>
              <div className="dr-people">
                {report.people.map((person, index) => <PersonCard key={`${person.kind}-${person.name}-${index}`} person={person} index={index} />)}
              </div>
            </section>
          )}

          <section className="dr-section" aria-labelledby="dr-flags-heading">
            <h2 id="dr-flags-heading">На что посмотреть</h2>
            {report.flags.length > 0 ? (
              <ul className="dr-flags">
                {report.flags.map((flag, index) => (
                  <li key={`${flag.title}-${index}`} className={`dr-flag is-${flag.tone}`}>
                    <span className="dr-sr">{flag.tone === "bad" ? "Важно: " : flag.tone === "warn" ? "Проверьте: " : "К сведению: "}</span>
                    <strong>{flag.title}</strong>
                    <p>{flag.text}</p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="dr-calm">Сбоев, долгов и подозрительных операций за день не нашли.</p>
            )}
          </section>

          <section className="dr-section dr-feed" aria-labelledby="dr-feed-heading">
            <div className="dr-section-head">
              <h2 id="dr-feed-heading">Лента дня</h2>
              {/* Состояние передаёт сама надпись («Развернуть…»/«Свернуть…»):
                  с aria-pressed диктор объявлял бы его дважды. */}
              {filter === "all" && (hidden > 0 || expandSystem) && (
                <button ref={systemToggle} type="button" className="refresh-button dr-system-toggle" onClick={() => onExpandSystem(!expandSystem)}>
                  <ListCollapse size={16} aria-hidden="true" /> {expandSystem ? "Свернуть системные" : `Развернуть системные (${hidden})`}
                </button>
              )}
            </div>
            <div className="dr-chips" role="group" aria-label="Чьи действия показать">
              {FEED_FILTERS.map(({ id, label }) => (
                <button key={id} type="button" className={`dr-chip is-${id}`} aria-pressed={filter === id} onClick={() => onFilter(id)}>
                  {label}<span className="dr-sr">, событий: </span><span className="dr-chip-count">{counts[id]}</span>
                </button>
              ))}
            </div>
            {items.length === 0 ? (
              <p className="dr-calm">{filter === "all" ? "В ленте за день пусто." : `У роли «${ACTOR_LABELS[filter]}» за день действий нет.`}</p>
            ) : (
              <>
                <div className="dr-table-wrap">
                  <table className="dr-table">
                    <caption className="dr-sr">Лента за {title}, по времени</caption>
                    <thead>
                      <tr><th scope="col">Время</th><th scope="col">Кто</th><th scope="col">Что</th><th scope="col">Деньги</th></tr>
                    </thead>
                    <tbody>
                      {items.map((item) => item.kind === "event"
                        ? <FeedRow key={item.key} event={item.event} />
                        : <SystemRunRow key={item.key} run={item} onExpand={expandFromRun} />)}
                    </tbody>
                  </table>
                </div>
                <ol className="dr-cards" aria-label={`Лента за ${title}, по времени`}>
                  {items.map((item) => item.kind === "event"
                    ? <FeedCard key={item.key} event={item.event} />
                    : <SystemRunCard key={item.key} run={item} onExpand={expandFromRun} />)}
                </ol>
              </>
            )}
          </section>
        </>
      )}

      {report.coverage && <p className="dr-note"><strong>Полнота отчёта.</strong> {report.coverage}</p>}
    </div>
  );
}

function PersonCard({ person, index }: { person: DayPerson; index: number }) {
  const headingId = `dr-person-${index}`;
  const list = (
    <ol className="dr-acts">
      {person.events.map((event, eventIndex) => (
        <li key={`${eventIndex}-${event.at}`} className={`is-${event.tone}`}>
          <time dateTime={event.at}>{event.time}</time>
          <div>
            <span className="dr-what"><ToneMark event={event} />{event.title}</span>
            {event.detail && <span className="dr-sub">{event.detail}</span>}
            {event.money && <Money money={event.money} />}
          </div>
        </li>
      ))}
    </ol>
  );
  return (
    <article className={`dr-person is-${person.kind}`} aria-labelledby={headingId}>
      <header className="dr-person-head">
        <h3 id={headingId}><i className="dr-dot" aria-hidden="true" />{person.name}</h3>
        <span className="dr-count">{actionsLabel(person.events.length)}</span>
      </header>
      {person.events.length === 0
        ? <p className="dr-calm">Действий за день нет.</p>
        : person.kind === "system"
          // Системные события — повторы и фоновые задачи: по умолчанию свёрнуты,
          // чтобы карточка системы не растягивала ряд с людьми.
          ? (
            <details className="dr-person-more">
              <summary>
                <ChevronRight size={16} className="dr-more-chevron" aria-hidden="true" />
                <span className="dr-more-show">Показать события системы</span>
                <span className="dr-more-hide">Скрыть события системы</span>
              </summary>
              {list}
            </details>
          )
          : list}
    </article>
  );
}

function FeedRow({ event }: { event: DayEvent }) {
  return (
    <tr className={`dr-row is-${event.tone}`}>
      <th scope="row"><time dateTime={event.at}>{event.time}</time></th>
      <td><Who event={event} /></td>
      <td>
        <span className="dr-what"><ToneMark event={event} />{event.title}</span>
        {event.detail && <span className="dr-sub">{event.detail}</span>}
      </td>
      <td>{event.money && <Money money={event.money} />}</td>
    </tr>
  );
}

function SystemRunRow({ run, onExpand }: { run: Extract<FeedItem, { kind: "system-run" }>; onExpand: () => void }) {
  return (
    <tr className="dr-row dr-run is-system">
      <th scope="row">{run.time}</th>
      <td><span className="dr-who is-system">{ACTOR_LABELS.system}</span></td>
      <td colSpan={2}>
        <button type="button" className="dr-run-button" aria-expanded={false} onClick={onExpand}>
          <span className="dr-what">Свёрнуто {run.total} {runWord(run.total)}</span>
          <span className="dr-sub">{run.preview} · развернуть</span>
        </button>
      </td>
    </tr>
  );
}

function FeedCard({ event }: { event: DayEvent }) {
  return (
    <li className={`dr-card is-${event.tone}`}>
      <div className="dr-card-top">
        <time dateTime={event.at}>{event.time}</time>
        <Who event={event} />
        {event.money && <Money money={event.money} />}
      </div>
      <span className="dr-what"><ToneMark event={event} />{event.title}</span>
      {event.detail && <span className="dr-sub">{event.detail}</span>}
    </li>
  );
}

function SystemRunCard({ run, onExpand }: { run: Extract<FeedItem, { kind: "system-run" }>; onExpand: () => void }) {
  return (
    <li className="dr-card dr-run is-system">
      <button type="button" className="dr-run-button" aria-expanded={false} onClick={onExpand}>
        <span className="dr-card-top"><span className="dr-card-time">{run.time}</span><span className="dr-who is-system">{ACTOR_LABELS.system}</span></span>
        <span className="dr-what">Свёрнуто {run.total} {runWord(run.total)}</span>
        <span className="dr-sub">{run.preview} · развернуть</span>
      </button>
    </li>
  );
}

function runWord(count: number) {
  return pluralRu(count, ["событие", "события", "событий"]);
}

function Who({ event }: { event: DayEvent }) {
  return <span className={`dr-who is-${event.actor}`}>{actorLine(event)}</span>;
}

function Money({ money }: { money: DayMoney }) {
  return <span className={`dr-money is-${money.tone}`}>{money.label}</span>;
}


/** Сбой и предупреждение видны не только цветом: для экранного диктора — словом. */
function ToneMark({ event }: { event: DayEvent }) {
  if (event.tone === "error") return <><i className="dr-tone is-error" aria-hidden="true" /><span className="dr-sr">Сбой: </span></>;
  if (event.tone === "warning") return <><i className="dr-tone is-warning" aria-hidden="true" /><span className="dr-sr">Внимание: </span></>;
  return null;
}

function DaySkeleton() {
  return (
    <div className="dr-body dr-skeleton" aria-hidden="true">
      <span className="dr-sk dr-sk-line" />
      <span className="dr-sk dr-sk-line is-short" />
      <div className="dr-tiles">{[0, 1, 2, 3].map((index) => <span key={index} className="dr-sk dr-sk-tile" />)}</div>
      <div className="dr-people">{[0, 1, 2].map((index) => <span key={index} className="dr-sk dr-sk-card" />)}</div>
      <span className="dr-sk dr-sk-table" />
    </div>
  );
}
