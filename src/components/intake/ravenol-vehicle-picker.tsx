"use client";

// Глобальный css прямо из компонента: App Router это разрешает, а все классы
// с префиксом rvp-, поэтому стили не пересекаются с остальной CRM.
import "./ravenol-vehicle-picker.css";

import { ArrowLeft, ChevronRight, LoaderCircle, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { describeRequestError, fetchWithTimeout } from "@/lib/http-timeout";
import {
  PODBOR_API,
  type PodborBrand,
  type PodborBrandsResponse,
  type PodborGroupsResponse,
  type PodborModel,
  type PodborModelGroup,
  type PodborSearchHit,
  type PodborSearchResponse,
  type PodborType,
  type PodborTypeDetails,
  type PodborTypeResponse,
  type PodborTypesResponse,
  type PodborVinInfo,
} from "@/lib/ravenol-podbor";
import {
  PODBOR_SEARCH_MAX,
  brandFromSlug,
  dropPodborCache,
  filterBrands,
  filterModels,
  filterTypes,
  groupBrandsByLetter,
  hitSubtitle,
  hitTitle,
  isPodborPayloadCacheable,
  looksLikeVin,
  modelFromHit,
  normalizePodborQuery,
  parsePodborPath,
  pluralRu,
  podborCacheKey,
  podborErrorText,
  podborQueryString,
  popularBrands,
  readPodborCache,
  titleWithYears,
  visibleModelTiles,
  writePodborCache,
  type PodborAction,
  type PodborParams,
  type PodborStorage,
} from "@/lib/ravenol-podbor-ui";
import { scrubBrand } from "@/lib/brand-scrub";
import { displayableCarImage } from "@/lib/intake-vehicle-image";
import { useDialogA11y } from "../use-dialog-a11y";
import { CarSilhouette } from "./vehicle-picture";

export type RavenolVehiclePick = {
  details: PodborTypeDetails;
  /** null — модификацию выбрали из поиска, а не из таблицы «Тип | Производство». */
  type: PodborType | null;
  model: PodborModel | null;
  brand: PodborBrand | null;
};

export type RavenolVehiclePickerProps = {
  open: boolean;
  onClose(): void;
  onPick(pick: RavenolVehiclePick): void;
  /** «Toyota Camry 2012», VIN, «2AR-FE» — окно сразу откроется на результатах поиска. */
  initialQuery?: string;
};

/**
 * Выбор машины «как на podbor.ravenol.ru»: сверху одна строка поиска (VIN,
 * кузов, марка, модель, тип, мотор), ниже — марки с логотипами → модельные
 * ряды с картинками → поколения → таблица модификаций «Тип | Производство».
 * Выбор модификации тянет карточку узлов (action=type) и отдаёт её наверх.
 *
 * Данные — только через контракт /api/ravenol/podbor (src/lib/ravenol-podbor.ts):
 * сам RAVENOL из браузера не трогаем, картинки идут через наш прокси.
 */
export function RavenolVehiclePicker(props: RavenolVehiclePickerProps) {
  // Закрытое окно не держит ни состояния, ни запросов: каждое открытие — с марок
  // (или с поиска по initialQuery), а справочники берутся из sessionStorage.
  return props.open ? <PickerContent {...props} /> : null;
}

// ——— Экраны и данные ——————————————————————————————————————————————————

type Screen =
  | { kind: "brands" }
  | { kind: "groups"; brand: PodborBrand; group: PodborModelGroup | null }
  | { kind: "types"; brand: PodborBrand | null; group: PodborModelGroup | null; model: PodborModel }
  | { kind: "search"; q: string };

const BRANDS_SCREEN: Screen = { kind: "brands" };

// Ответы берём из контракта, но как Partial: пока сервер новый, экран не
// должен падать на ответе без какого-то поля — пустой список лучше белого окна.
type BrandsPayload = Partial<PodborBrandsResponse>;
type GroupsPayload = Partial<PodborGroupsResponse>;
type TypesPayload = Partial<PodborTypesResponse>;
type SearchPayload = Partial<PodborSearchResponse>;
type TypePayload = Partial<PodborTypeResponse>;

type PodborRequest = { action: PodborAction; params: PodborParams };

function requestFor(screen: Screen): PodborRequest {
  switch (screen.kind) {
    case "brands": return { action: "brands", params: {} };
    case "groups": return { action: "groups", params: { brand: screen.brand.slug } };
    case "types": return { action: "types", params: { model: screen.model.path } };
    case "search": return { action: "search", params: { q: screen.q } };
  }
}

function sessionStore(): PodborStorage | null {
  // В приватном режиме Safari и при запрете cookies сам доступ к sessionStorage
  // бросает исключение — тогда просто работаем без кэша.
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * fresh — запрос по кнопке «Повторить». Сервер отдаёт списки и карточки с
 * max-age (и пустые тоже), поэтому обычный повтор браузер отдал бы из своего
 * HTTP-кэша — ту же пустоту. no-cache заставляет спросить сервер заново.
 */
async function requestPodbor<T>(query: string, signal: AbortSignal, fresh = false): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithTimeout(`${PODBOR_API}?${query}`, {
      signal,
      headers: { Accept: "application/json" },
      cache: fresh ? "no-cache" : "default",
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(describeRequestError(error, "Каталог NNN Service не ответил."));
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const serverError = payload && typeof payload === "object" && "error" in payload ? String((payload as { error?: unknown }).error ?? "") : "";
  if (!response.ok) throw new Error(podborErrorText(response.status, serverError));
  // Текст ошибки сервера — на экран: имя внешнего каталога и его адреса вычищаются.
  if (serverError) throw new Error(scrubBrand(serverError));
  if (!payload || typeof payload !== "object") throw new Error("Каталог ответил непонятно. Попробуйте ещё раз.");
  return payload as T;
}

type Entry = { data: unknown; error: null } | { data: null; error: string };

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * Данные текущего экрана. Результаты лежат в состоянии по ключу запроса,
 * поэтому «Назад» возвращает прежний список без сети, а ответ, пришедший на
 * уже покинутый экран, ничего не портит. Непустые справочники (марки, модели,
 * типы) ещё и в sessionStorage на час — повторное открытие окна мгновенное.
 *
 * Ошибку помним, только пока человек на этом экране: ушёл и вернулся — запрос
 * уходит заново, а не показывает прошлую беду (RAVENOL за минуту мог
 * ожить, вход — обновиться в соседней вкладке).
 */
function usePodborData(request: PodborRequest) {
  const { action } = request;
  const query = podborQueryString(action, request.params);
  const key = podborCacheKey(action, request.params);
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  // Сколько раз по ключу нажали «Повторить». Не ноль — идём мимо обоих кэшей:
  // sessionStorage и HTTP-кэша браузера.
  const [attempts, setAttempts] = useState<Record<string, number>>({});
  const attempt = attempts[key] ?? 0;
  const entry = entries[key] ?? null;
  // Окно рисуется только на клиенте (закрытое не рендерится вовсе), поэтому
  // читать sessionStorage прямо при рендере безопасно — расхождения с SSR нет.
  // Пустышку в кэше (записанную старой версией окна) за попадание не считаем.
  const stored = useMemo(() => {
    const value = readPodborCache<unknown>(sessionStore(), key);
    return isPodborPayloadCacheable(action, value) ? value : null;
  }, [action, key]);
  const cached = attempt > 0 ? null : stored;
  const data = entry?.data ?? cached;
  const hasData = data !== null;

  useEffect(() => {
    if (hasData) return;
    const controller = new AbortController();
    requestPodbor<unknown>(query, controller.signal, attempt > 0).then(
      (payload) => {
        if (isPodborPayloadCacheable(action, payload)) writePodborCache(sessionStore(), key, payload);
        setEntries((current) => ({ ...current, [key]: { data: payload, error: null } }));
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return;
        const message = reason instanceof Error && reason.message ? scrubBrand(reason.message) : "Каталог NNN Service не ответил.";
        setEntries((current) => ({ ...current, [key]: { data: null, error: message } }));
      },
    );
    return () => {
      controller.abort();
      // Уходим с экрана (или жмём «Повторить») — ошибку этого ключа забываем.
      setEntries((current) => (current[key]?.error ? withoutKey(current, key) : current));
    };
  }, [action, key, query, hasData, attempt]);

  const retry = useCallback(() => {
    dropPodborCache(sessionStore(), key);
    setEntries((current) => withoutKey(current, key));
    setAttempts((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
  }, [key]);

  const error = entry?.error ?? null;
  return { data, error, loading: data === null && error === null, retry };
}

type PickContext = { type: PodborType | null; model: PodborModel | null; brand: PodborBrand | null };
type Picking = { path: string; label: string; context: PickContext; error: string | null };

type Crumb = { label: string; stack: Screen[] | null };

function crumbsFor(screen: Screen, picking: Picking | null): Crumb[] {
  const crumbs: Crumb[] = [{ label: "Марки", stack: [BRANDS_SCREEN] }];
  if (screen.kind === "search") crumbs.push({ label: `Поиск «${screen.q}»`, stack: null });
  if (screen.kind === "groups" || screen.kind === "types") {
    const brand = screen.brand;
    const brandScreen: Screen | null = brand ? { kind: "groups", brand, group: null } : null;
    if (brand && brandScreen) crumbs.push({ label: brand.name, stack: [BRANDS_SCREEN, brandScreen] });
    if (brand && brandScreen && screen.group) {
      crumbs.push({ label: screen.group.name, stack: [BRANDS_SCREEN, brandScreen, { kind: "groups", brand, group: screen.group }] });
    }
    if (screen.kind === "types") crumbs.push({ label: screen.model.name, stack: null });
  }
  // Модификация в крошках, только пока грузится её карточка; после ошибки мы снова на списке.
  if (picking && !picking.error) crumbs.push({ label: picking.label, stack: null });
  // Последняя крошка — это «где мы сейчас», по ней не переходят.
  crumbs[crumbs.length - 1] = { ...crumbs[crumbs.length - 1], stack: null };
  return crumbs;
}

function screenTitle(screen: Screen): string {
  switch (screen.kind) {
    case "brands": return "Выберите марку";
    case "groups": return screen.group ? `Модельный ряд ${screen.brand.name} ${screen.group.name}` : `Модели ${screen.brand.name}`;
    case "types": return [screen.brand?.name, screen.model.name].filter(Boolean).join(" ");
    case "search": return "Результаты поиска";
  }
}

// ——— Окно ————————————————————————————————————————————————————————————

function PickerContent({ open, onClose, onPick, initialQuery }: RavenolVehiclePickerProps) {
  const titleId = useId();
  const hintId = useId();
  const { dialogRef, searchRef } = useDialogA11y(open);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const focusTitleNext = useRef(false);
  const pickAbort = useRef<AbortController | null>(null);
  const backdropPress = useRef(false);

  // Та же нормализация, что у «Поиска»: слитный VIN и не длиннее лимита сервера.
  const startQuery = normalizePodborQuery(initialQuery);
  // С initialQuery окно открывается сразу на поиске, но «Назад» ведёт к маркам.
  const [history, setHistory] = useState<Screen[]>(() => (startQuery.length >= 2 ? [BRANDS_SCREEN, { kind: "search", q: startQuery }] : [BRANDS_SCREEN]));
  const [text, setText] = useState(startQuery);
  const [letter, setLetter] = useState<string | null>(null);
  const [picking, setPicking] = useState<Picking | null>(null);
  const [notice, setNotice] = useState("");
  const screen = history[history.length - 1];
  const { data, error, loading, retry } = usePodborData(requestFor(screen));

  // Закрыли окно, пока грузилась карточка, — ответ не должен выбрать машину за спиной.
  useEffect(() => {
    const controllerRef = pickAbort;
    return () => controllerRef.current?.abort();
  }, []);

  // После перехода фокус на заголовок: читалка объявит новый экран, а на
  // телефоне не выскочит клавиатура, как было бы при фокусе в поле поиска.
  useEffect(() => {
    if (!focusTitleNext.current) return;
    focusTitleNext.current = false;
    titleRef.current?.focus({ preventScroll: true });
  }, [history]);

  const resetView = (next: Screen, moveFocus: boolean) => {
    pickAbort.current?.abort();
    setPicking(null);
    setNotice("");
    setLetter(null);
    setText(next.kind === "search" ? next.q : "");
    focusTitleNext.current = moveFocus;
    scrollRef.current?.scrollTo({ top: 0 });
  };
  const go = (next: Screen) => {
    resetView(next, true);
    setHistory((current) => [...current, next]);
  };
  const jump = (stack: Screen[]) => {
    resetView(stack[stack.length - 1], true);
    setHistory(stack);
  };
  const back = () => {
    if (history.length > 1) jump(history.slice(0, -1));
  };

  const runSearch = () => {
    // VIN с пробелами склеивается (сервер узнаёт только слитный), длина — не больше лимита сервера.
    const q = normalizePodborQuery(text);
    if (q.length < 2) {
      setNotice("Введите хотя бы два символа: марку, модель, VIN, кузов или код мотора.");
      searchRef.current?.focus();
      return;
    }
    if (screen.kind === "search" && screen.q === q) {
      if (error) retry();
      return;
    }
    const next: Screen = { kind: "search", q };
    resetView(next, false);
    setHistory((current) => (current[current.length - 1]?.kind === "search" ? [...current.slice(0, -1), next] : [...current, next]));
    // На телефоне убираем клавиатуру, иначе она закрывает половину результатов.
    try {
      if (window.matchMedia("(pointer: coarse)").matches) searchRef.current?.blur();
    } catch {
      /* matchMedia нет — ничего страшного */
    }
  };

  /** fresh — повтор после ошибки: мимо HTTP-кэша, иначе браузер вернёт тот же пустой ответ. */
  const pickType = async (path: string, label: string, context: PickContext, fresh = false) => {
    pickAbort.current?.abort();
    const controller = new AbortController();
    pickAbort.current = controller;
    setPicking({ path, label, context, error: null });
    // Ошибка встаёт над списком; строка могла быть далеко внизу длинной таблицы.
    const fail = (message: string) => {
      setPicking({ path, label, context, error: message });
      scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    };
    try {
      const payload = await requestPodbor<TypePayload>(podborQueryString("type", { path }), controller.signal, fresh);
      if (controller.signal.aborted) return;
      if (!payload.details) {
        fail("Карточка этой модификации не загрузилась. Повторите или выберите соседнюю строку.");
        return;
      }
      // Ссылки на страницы чужого сайта дальше окна не идут: стойка их не показывает и в черновик не пишет.
      const details = { ...payload.details, sourceUrl: "", card: payload.details.card ? { ...payload.details.card, sourceUrl: "" } : payload.details.card };
      onPick({ details, ...context });
      onClose();
    } catch (reason) {
      if (controller.signal.aborted) return;
      fail(reason instanceof Error && reason.message ? scrubBrand(reason.message) : "Карточка не загрузилась.");
    }
  };

  const knownBrands = (): PodborBrand[] => {
    const payload = readPodborCache<BrandsPayload>(sessionStore(), podborCacheKey("brands"));
    return Array.isArray(payload?.brands) ? payload.brands : [];
  };

  const openHit = (hit: PodborSearchHit) => {
    const parts = parsePodborPath(hit.path);
    const brand = parts.brandSlug ? brandFromSlug(parts.brandSlug, hit.brand, knownBrands(), hit.brandLogoUrl ?? null) : null;
    if (hit.kind === "brand") {
      if (brand) go({ kind: "groups", brand, group: null });
      else setNotice("Не удалось открыть марку из поиска — выберите её в списке марок.");
      return;
    }
    const model = modelFromHit(hit);
    if (hit.kind === "model") {
      if (model) go({ kind: "types", brand, group: null, model });
      else setNotice("Не удалось открыть модель из поиска — найдите её через марку.");
      return;
    }
    void pickType(hit.path, hitTitle(hit), { type: null, model, brand });
  };

  const openGroup = (brand: PodborBrand, group: PodborModelGroup) => {
    // Группа из одного поколения — сразу в него, как на podbor.ravenol.ru.
    if (group.models.length === 1) go({ kind: "types", brand, group: null, model: group.models[0] });
    else go({ kind: "groups", brand, group });
  };

  const crumbs = crumbsFor(screen, picking);
  const localFilter = screen.kind !== "search";
  const busyPath = picking && !picking.error ? picking.path : null;

  let body: ReactNode = null;
  let status = "";
  if (loading) {
    status = "Загружаем…";
    body = screen.kind === "types" || screen.kind === "search" ? <SkeletonRows /> : <SkeletonGrid />;
  } else if (error) {
    status = "Ошибка загрузки";
    body = <ErrorBox message={error} onRetry={retry} />;
  } else if (screen.kind === "brands") {
    const brands = Array.isArray((data as BrandsPayload | null)?.brands) ? (data as BrandsPayload).brands ?? [] : [];
    const shown = filterBrands(brands, text);
    status = text.trim() ? `Найдено марок: ${shown.length}` : `Марок: ${brands.length}`;
    body = (
      <BrandsView
        brands={brands}
        shown={shown}
        filtered={Boolean(text.trim())}
        letter={letter}
        onLetter={setLetter}
        onBrand={(brand) => go({ kind: "groups", brand, group: null })}
        onSearchAll={runSearch}
        onRetry={retry}
        query={text.trim()}
      />
    );
  } else if (screen.kind === "groups") {
    const payload = data as GroupsPayload | null;
    const brand = payload?.brand ?? screen.brand;
    const groups = Array.isArray(payload?.groups) ? payload.groups : [];
    if (screen.group) {
      // Группу берём из свежего ответа по id: в истории могла остаться старая копия.
      const group = groups.find((candidate) => candidate.id === screen.group?.id) ?? screen.group;
      const models = filterModels(group.models, text);
      status = `Поколений: ${models.length}`;
      body = (
        <ModelsGrid
          groups={[]}
          models={models}
          empty={<FilterEmpty query={text.trim()} what="поколения" onSearchAll={runSearch} onRetry={retry} />}
          onGroup={() => undefined}
          onModel={(model) => go({ kind: "types", brand, group, model })}
        />
      );
    } else {
      const tiles = visibleModelTiles(groups, text);
      status = groups.length ? `Модельных рядов: ${tiles.groups.length + tiles.models.length}` : "Модели не найдены";
      body = groups.length ? (
        <ModelsGrid
          groups={tiles.groups}
          models={tiles.models}
          empty={<FilterEmpty query={text.trim()} what="модели" onSearchAll={runSearch} onRetry={retry} />}
          onGroup={(group) => openGroup(brand, group)}
          onModel={(model) => go({ kind: "types", brand, group: null, model })}
        />
      ) : (
        <EmptyBox title="В каталоге нет моделей этой марки" text="Попробуйте поиск по модели или коду мотора." onRetry={retry} />
      );
    }
  } else if (screen.kind === "types") {
    const payload = data as TypesPayload | null;
    const model = payload?.model ?? screen.model;
    const types = Array.isArray(payload?.types) ? payload.types : [];
    const shown = filterTypes(types, text);
    status = text.trim() ? `Найдено модификаций: ${shown.length}` : `Модификаций: ${types.length}`;
    body = (
      <TypesView
        brand={screen.brand}
        model={model}
        types={types}
        shown={shown}
        busyPath={busyPath}
        onType={(type) => void pickType(type.path, type.name, { type, model, brand: screen.brand })}
        onSearchAll={runSearch}
        onRetry={retry}
        query={text.trim()}
      />
    );
  } else {
    const payload = data as SearchPayload | null;
    const hits = Array.isArray(payload?.hits) ? payload.hits : [];
    status = payload?.more ? `Найдено: ${hits.length}+` : `Найдено: ${hits.length}`;
    body = (
      <SearchView
        query={screen.q}
        hits={hits}
        vin={payload?.vin ?? null}
        // Пояснение сервера — страховка от имени внешнего каталога, если сервер его пропустил.
        notice={typeof payload?.notice === "string" ? scrubBrand(payload.notice) : ""}
        more={Boolean(payload?.more)}
        busyPath={busyPath}
        onHit={openHit}
      />
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="rvp-dialog"
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      // Закрываем, только если и нажатие, и отпускание пришлись на поле вокруг
      // листа. Иначе выделение текста в поиске, отпущенное за краем листа, дало
      // бы click на общем предке — самом dialog — и окно закрылось бы с потерей пути.
      onPointerDown={(event) => { backdropPress.current = event.target === event.currentTarget; }}
      onClick={(event) => {
        const pressedOnBackdrop = backdropPress.current;
        backdropPress.current = false;
        if (pressedOnBackdrop && event.target === event.currentTarget) onClose();
      }}
    >
      <div className="rvp-sheet">
        <header className="rvp-head">
          {history.length > 1
            ? <button type="button" className="rvp-icon-button" onClick={back} aria-label="Назад"><ArrowLeft size={20} aria-hidden /></button>
            : <span className="rvp-head-mark" aria-hidden><Search size={18} /></span>}
          <div className="rvp-head-text">
            <span className="rvp-eyebrow">Каталог NNN Service</span>
            <h2 id={titleId} ref={titleRef} tabIndex={-1}>{screenTitle(screen)}</h2>
          </div>
          <button type="button" className="rvp-icon-button" onClick={onClose} aria-label="Закрыть подбор" title="Закрыть · Esc"><X size={20} aria-hidden /></button>
        </header>

        {/* Не <form>: окно может стоять внутри формы приёмки, и Enter здесь не должен её отправлять. */}
        <div className="rvp-searchbar" role="search">
          <label className="rvp-search-field">
            <Search size={19} aria-hidden />
            <input
              ref={searchRef}
              // Не type="search": в Chrome Esc в таком поле только стирает текст
              // и окно не закрывается; своя кнопка очистки у нас и так есть.
              type="text"
              inputMode="search"
              maxLength={PODBOR_SEARCH_MAX}
              value={text}
              onChange={(event) => { setText(event.target.value); setNotice(""); }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                runSearch();
              }}
              placeholder="VIN / кузов (Frame), марка, модель, тип, мотор (2AR-FE)…"
              aria-label="Поиск по VIN, кузову, марке, модели, типу или коду мотора"
              aria-describedby={hintId}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              enterKeyHint="search"
            />
            {text && (
              <button type="button" className="rvp-clear" onClick={() => { setText(""); setNotice(""); searchRef.current?.focus(); }} aria-label="Очистить строку поиска">
                <X size={17} aria-hidden />
              </button>
            )}
          </label>
          <button type="button" className="rvp-search-button" onClick={runSearch}>
            <Search size={18} aria-hidden /><span>Поиск</span>
          </button>
          <p id={hintId} className="rvp-search-hint">
            {looksLikeVin(text)
              ? "Похоже на VIN — нажмите «Поиск», каталог попробует его расшифровать."
              : localFilter
                ? "Список ниже фильтруется сразу. «Поиск» или Enter — по всему каталогу NNN Service."
                : "Например: toyota 2AR-FE, camry 2.5, ASV50, land cruiser 200."}
          </p>
        </div>

        {/* На первом шаге одна крошка «Марки» — только место на телефоне съедает. */}
        {crumbs.length > 1 && <nav className="rvp-crumbs" aria-label="Где вы в каталоге">
          <ol>
            {crumbs.map((crumb, index) => (
              <li key={`${index}-${crumb.label}`}>
                {index > 0 && <ChevronRight size={14} aria-hidden className="rvp-crumb-sep" />}
                {crumb.stack
                  ? <button type="button" onClick={() => jump(crumb.stack ?? [BRANDS_SCREEN])}>{crumb.label}</button>
                  : <span aria-current={index === crumbs.length - 1 ? "page" : undefined}>{crumb.label}</span>}
              </li>
            ))}
          </ol>
        </nav>}

        <div className="rvp-status" role="status" aria-live="polite">
          {busyPath ? <><LoaderCircle size={15} className="rvp-spin" aria-hidden /> Загружаем карточку «{picking?.label}»…</> : status}
        </div>

        <div ref={scrollRef} className="rvp-scroll" aria-busy={loading || Boolean(busyPath)}>
          {notice && <p className="rvp-notice">{notice}</p>}
          {picking?.error && (
            <ErrorBox
              title={`Карточка «${picking.label}» не загрузилась`}
              message={picking.error}
              onRetry={() => void pickType(picking.path, picking.label, picking.context, true)}
              onDismiss={() => setPicking(null)}
            />
          )}
          {body}
        </div>
      </div>
    </dialog>
  );
}

// ——— Шаг «Марки» —————————————————————————————————————————————————————

function BrandsView({ brands, shown, filtered, letter, onLetter, onBrand, onSearchAll, onRetry, query }: {
  brands: PodborBrand[];
  shown: PodborBrand[];
  filtered: boolean;
  letter: string | null;
  onLetter(letter: string | null): void;
  onBrand(brand: PodborBrand): void;
  onSearchAll(): void;
  onRetry(): void;
  query: string;
}) {
  const letterGroups = useMemo(() => groupBrandsByLetter(brands), [brands]);
  const popular = useMemo(() => popularBrands(brands), [brands]);

  if (!brands.length) return <EmptyBox title="Список марок пуст" text="Каталог не отдал марки. Повторите или найдите машину поиском по модели или VIN." onRetry={onRetry} />;

  if (filtered) {
    return shown.length
      ? <div className="rvp-brand-list">{shown.map((brand) => <BrandRow key={brand.slug} brand={brand} onBrand={onBrand} />)}</div>
      : <FilterEmpty query={query} what="марки" onSearchAll={onSearchAll} />;
  }

  const visibleGroups = letter ? letterGroups.filter((group) => group.letter === letter) : letterGroups;
  return (
    <>
      {popular.length > 0 && (
        <section className="rvp-section" aria-labelledby="rvp-popular-title">
          <h3 id="rvp-popular-title" className="rvp-section-title">Популярные марки</h3>
          <div className="rvp-popular">
            {popular.map((brand) => (
              <button type="button" key={brand.slug} className="rvp-popular-tile" onClick={() => onBrand(brand)}>
                <PodborPicture src={brand.logoUrl} kind="logo" alt="" name={brand.name} width={160} height={160} />
                <span className="rvp-brand-name">{brand.name}</span>
                <BrandBadges brand={brand} />
              </button>
            ))}
          </div>
        </section>
      )}
      <section className="rvp-section" aria-labelledby="rvp-all-title">
        <div className="rvp-section-head">
          <h3 id="rvp-all-title" className="rvp-section-title">Все марки</h3>
          <div className="rvp-letters" role="group" aria-label="Марки по первой букве">
            <button type="button" aria-pressed={letter === null} onClick={() => onLetter(null)}>Все</button>
            {letterGroups.map((group) => (
              <button type="button" key={group.letter} aria-pressed={letter === group.letter} onClick={() => onLetter(letter === group.letter ? null : group.letter)}>
                {group.letter}
              </button>
            ))}
          </div>
        </div>
        {visibleGroups.map((group) => (
          <div key={group.letter} className="rvp-letter-block">
            <h4 className="rvp-letter" aria-label={`Буква ${group.letter}`}>{group.letter}</h4>
            <div className="rvp-brand-list">
              {group.brands.map((brand) => <BrandRow key={brand.slug} brand={brand} onBrand={onBrand} />)}
            </div>
          </div>
        ))}
      </section>
    </>
  );
}

function BrandRow({ brand, onBrand }: { brand: PodborBrand; onBrand(brand: PodborBrand): void }) {
  return (
    <button type="button" className="rvp-brand-row" onClick={() => onBrand(brand)}>
      <PodborPicture src={brand.logoUrl} kind="logo" alt="" name={brand.name} width={160} height={160} />
      <span className="rvp-brand-name">{brand.name}</span>
      <BrandBadges brand={brand} />
    </button>
  );
}

/**
 * Метки «VIN» / «FRAME», как на плитках podbor.ravenol.ru: сразу видно, у каких
 * марок поиск по VIN или по японскому номеру кузова вообще сработает.
 */
function BrandBadges({ brand }: { brand: PodborBrand }) {
  if (!brand.vinSearch && !brand.frameSearch) return null;
  return (
    <span className="rvp-badges">
      {brand.vinSearch && <span className="rvp-badge" title="Ищется по VIN">VIN</span>}
      {brand.frameSearch && <span className="rvp-badge" title="Ищется по номеру кузова (Frame)">FRAME</span>}
    </span>
  );
}

// ——— Шаг «Модели» ————————————————————————————————————————————————————

function ModelsGrid({ groups, models, empty, onGroup, onModel }: {
  groups: PodborModelGroup[];
  models: PodborModel[];
  empty: ReactNode;
  onGroup(group: PodborModelGroup): void;
  onModel(model: PodborModel): void;
}) {
  if (!groups.length && !models.length) return <>{empty}</>;
  return (
    <div className="rvp-grid">
      {groups.map((group) => (
        <button type="button" key={`g-${group.id}-${group.name}`} className="rvp-tile" onClick={() => onGroup(group)}>
          <PodborPicture src={group.imageUrl ?? group.models[0]?.imageUrl ?? null} kind="car" alt="" width={600} height={600} />
          <span className="rvp-tile-title">{titleWithYears(group.name, group.years)}</span>
          {group.models.length > 1 && <span className="rvp-tile-meta">{pluralRu(group.models.length, "поколение", "поколения", "поколений")}</span>}
        </button>
      ))}
      {models.map((model) => (
        <button type="button" key={`m-${model.path}`} className="rvp-tile" onClick={() => onModel(model)}>
          <PodborPicture src={model.imageUrl} kind="car" alt="" width={600} height={600} />
          <span className="rvp-tile-title">{titleWithYears(model.name, model.years)}</span>
        </button>
      ))}
    </div>
  );
}

// ——— Шаг «Модификации» ———————————————————————————————————————————————

function TypesView({ brand, model, types, shown, busyPath, onType, onSearchAll, onRetry, query }: {
  brand: PodborBrand | null;
  model: PodborModel;
  types: PodborType[];
  shown: PodborType[];
  busyPath: string | null;
  onType(type: PodborType): void;
  onSearchAll(): void;
  onRetry(): void;
  query: string;
}) {
  const fullName = [brand?.name, model.name].filter(Boolean).join(" ");
  return (
    <>
      <div className="rvp-model-head">
        <PodborPicture src={model.imageUrl} kind="car" alt={fullName} width={600} height={600} />
        <div>
          <strong>{titleWithYears(fullName, model.years)}</strong>
          <p>Выберите тип автомобиля — откроется карточка: объёмы, интервалы, масла и аналоги фильтров.</p>
        </div>
      </div>
      {!types.length && <EmptyBox title="В каталоге нет модификаций этой модели" text="Попробуйте соседнее поколение или поиск по коду мотора." onRetry={onRetry} />}
      {types.length > 0 && !shown.length && <FilterEmpty query={query} what="модификации" onSearchAll={onSearchAll} />}
      {shown.length > 0 && (
        <table className="rvp-types">
          <thead>
            <tr><th scope="col">Тип</th><th scope="col">Производство</th></tr>
          </thead>
          <tbody>
            {shown.map((type) => {
              const busy = busyPath === type.path;
              return (
                <tr key={type.path} className={busy ? "is-busy" : undefined}>
                  <td>
                    {/* aria-disabled, а не disabled: выключенная кнопка теряет фокус (он
                        уходит на <body>), и после ошибки клавиатура начинала бы обход окна
                        с начала. Повторный клик, пока грузится карточка, просто глушим. */}
                    <button
                      type="button"
                      className="rvp-type-button"
                      aria-disabled={busyPath ? true : undefined}
                      aria-busy={busy}
                      onClick={() => { if (!busyPath) onType(type); }}
                    >
                      <span className="rvp-type-name">{type.name}</span>
                      <span className="rvp-type-years-inline">{type.years}</span>
                      {(type.engineCodes.length > 0 || type.bodyCodes.length > 0) && (
                        <span className="rvp-chips">
                          {type.engineCodes.map((code) => <span key={`e-${code}`} className="rvp-chip is-engine" title="Код мотора">{code}</span>)}
                          {type.bodyCodes.map((code) => <span key={`b-${code}`} className="rvp-chip" title="Код кузова">{code}</span>)}
                        </span>
                      )}
                    </button>
                  </td>
                  <td className="rvp-type-years">
                    {busy ? <LoaderCircle size={16} className="rvp-spin" aria-label="Загружаем карточку" /> : type.years}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}

// ——— Поиск ———————————————————————————————————————————————————————————

const HIT_KIND_LABEL: Record<PodborSearchHit["kind"], string> = { type: "Модификация", model: "Модель", brand: "Марка" };

function SearchView({ query, hits, vin, notice, more, busyPath, onHit }: {
  query: string;
  hits: PodborSearchHit[];
  vin: PodborVinInfo | null;
  /** Пояснение сервера: почему по VIN пусто и т. п. */
  notice: string;
  /** У RAVENOL есть ещё страницы выдачи. */
  more: boolean;
  busyPath: string | null;
  onHit(hit: PodborSearchHit): void;
}) {
  const vinLike = looksLikeVin(query);
  return (
    <>
      {vin && (
        <p className="rvp-vin">
          <strong>VIN расшифрован:</strong> {[vin.brand, vin.model, vin.years].filter(Boolean).join(" · ")}
        </p>
      )}
      {notice && <p className="rvp-notice">{notice}</p>}
      {!hits.length && (
        <EmptyBox
          title={`По «${query}» ничего не нашлось`}
          text={vinLike
            ? "Каталог не узнал этот VIN. Введите марку и модель, кузов (ASV50) или код мотора (2AR-FE)."
            : "Попробуйте код мотора (2AR-FE), кузов (ASV50) или «марка модель» — либо выберите марку в списке."}
        />
      )}
      {hits.length > 0 && (
        <ul className="rvp-hits">
          {hits.map((hit, index) => {
            const busy = busyPath === hit.path;
            const logo = hit.kind === "brand";
            const subtitle = hitSubtitle(hit);
            const engine = String(hit.engine ?? "").trim();
            return (
              <li key={`${hit.kind}-${hit.path}-${index}`}>
                {/* aria-disabled вместо disabled — чтобы фокус не слетал на <body> (см. TypesView). */}
                <button
                  type="button"
                  className="rvp-hit"
                  aria-disabled={busyPath ? true : undefined}
                  aria-busy={busy}
                  onClick={() => { if (!busyPath) onHit(hit); }}
                >
                  <PodborPicture
                    src={logo ? hit.imageUrl ?? hit.brandLogoUrl ?? null : hit.imageUrl}
                    kind={logo ? "logo" : "car"}
                    alt=""
                    name={hit.brand}
                    width={logo ? 160 : 600}
                    height={logo ? 160 : 600}
                  />
                  <span className="rvp-hit-text">
                    <span className="rvp-hit-kind">{HIT_KIND_LABEL[hit.kind]}</span>
                    <strong>{hitTitle(hit)}</strong>
                    {subtitle && <span className="rvp-hit-sub">{subtitle}</span>}
                    {engine && <span className="rvp-chips"><span className="rvp-chip is-engine">{engine}</span></span>}
                  </span>
                  {busy ? <LoaderCircle size={18} className="rvp-spin" aria-hidden /> : <ChevronRight size={18} aria-hidden className="rvp-hit-arrow" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {more && <p className="rvp-more">Нашлось больше — показаны первые. Уточните запрос: добавьте модель, объём или код мотора.</p>}
    </>
  );
}

// ——— Общие куски —————————————————————————————————————————————————————

/**
 * Картинка RAVENOL через наш прокси. Размеры заданы атрибутами, а коробка
 * держит пропорцию сама — сетка не прыгает, пока грузятся сотни картинок.
 * Нет картинки или она не загрузилась — силуэт машины (или буквы марки).
 */
function PodborPicture({ src, kind, alt, name = "", width, height }: {
  src: string | null;
  kind: "car" | "logo";
  /** Пусто — картинка декоративная: рядом уже написано название, читалка не повторит его дважды. */
  alt: string;
  /** Для заглушки логотипа — из названия марки берутся буквы. */
  name?: string;
  width: number;
  height: number;
}) {
  // Состояние привязано к адресу: сменилась картинка — новая грузится с нуля,
  // без эффекта-сброса и без заглушки от предыдущей.
  const [failedSrc, setFailedSrc] = useState("");
  // Адрес из старого кэша на прежнем пути прокси переводится на текущий; чужие адреса — заглушка.
  const safeSrc = displayableCarImage(src);
  const failed = !safeSrc || failedSrc === safeSrc;
  return (
    <span className={`rvp-pic rvp-pic-${kind}`}>
      {failed
        ? kind === "logo" ? <LogoFallback name={name} /> : <CarSilhouette className="rvp-silhouette" />
        // next/image здесь не нужен: картинки уже идут через наш кэширующий
        // прокси, а второй слой оптимизации — лишний круг до RAVENOL.
        // eslint-disable-next-line @next/next/no-img-element
        : <img src={safeSrc} alt={alt} width={width} height={height} loading="lazy" decoding="async" onError={() => setFailedSrc(safeSrc)} />}
    </span>
  );
}

function LogoFallback({ name }: { name: string }) {
  const initials = name.replace(/[^A-Za-zА-Яа-я0-9 ]/g, "").split(" ").filter(Boolean).slice(0, 2).map((word) => word[0]).join("").toUpperCase();
  return <span className="rvp-logo-fallback" aria-hidden>{initials || "?"}</span>;
}

function SkeletonGrid() {
  return (
    <div className="rvp-grid" aria-hidden>
      {Array.from({ length: 12 }, (_, index) => (
        <span key={index} className="rvp-tile rvp-skeleton-tile">
          <span className="rvp-pic rvp-skeleton" />
          <span className="rvp-skeleton rvp-skeleton-line" />
        </span>
      ))}
    </div>
  );
}

function SkeletonRows() {
  return (
    <div className="rvp-skeleton-rows" aria-hidden>
      {Array.from({ length: 7 }, (_, index) => <span key={index} className="rvp-skeleton rvp-skeleton-row" />)}
    </div>
  );
}

function ErrorBox({ title = "Не загрузилось", message, onRetry, onDismiss }: { title?: string; message: string; onRetry(): void; onDismiss?(): void }) {
  return (
    <div className="rvp-error" role="alert">
      <strong>{title}</strong>
      <p>{scrubBrand(message)}</p>
      <div className="rvp-error-actions">
        <button type="button" className="rvp-retry" onClick={onRetry}><RefreshCw size={16} aria-hidden /> Повторить</button>
        {onDismiss && <button type="button" className="rvp-ghost" onClick={onDismiss}>Скрыть</button>}
      </div>
    </div>
  );
}

/**
 * onRetry — для пустого справочника: пустой список почти всегда разовый сбой
 * RAVENOL, и без кнопки из такого экрана было не выбраться, кроме как закрыть окно.
 */
function EmptyBox({ title, text, onRetry }: { title: string; text: string; onRetry?(): void }) {
  return (
    <div className="rvp-empty">
      <strong>{title}</strong>
      <p>{text}</p>
      {onRetry && <button type="button" className="rvp-retry" onClick={onRetry}><RefreshCw size={16} aria-hidden /> Повторить</button>}
    </div>
  );
}

function FilterEmpty({ query, what, onSearchAll, onRetry }: { query: string; what: string; onSearchAll(): void; onRetry?(): void }) {
  if (!query) return <EmptyBox title="Список пуст" text="Каталог ничего не отдал на этом шаге. Попробуйте поиск по модели или коду мотора." onRetry={onRetry} />;
  return (
    <div className="rvp-empty">
      <strong>Здесь нет {what} «{query}»</strong>
      <p>Поищите по всему каталогу NNN Service — там и VIN, и кузов, и коды моторов.</p>
      <button type="button" className="rvp-retry" onClick={onSearchAll}><Search size={16} aria-hidden /> Искать «{query}» везде</button>
    </div>
  );
}
