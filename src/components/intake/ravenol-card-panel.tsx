"use client";

import type { RavenolCardUnit, RavenolUnitKind, RavenolVehicleCard } from "@/lib/ravenol-card";
import { displayableCarImage } from "@/lib/intake-vehicle-image";
import { capacityUsable, fluidTypeLabels, isMainCapacity, ravenolModelLine, ravenolProductsLine } from "./intake-format";

type RavenolCardPanelProps = {
  card: RavenolVehicleCard | null;
  loading: boolean;
  error?: string | null;
  /** Тап по объёму — подставить литры в поле нужного узла. Без обработчика объёмы — просто текст. */
  onUseLitres?: (kind: RavenolUnitKind, litres: number) => void;
  /** Для каких узлов объём можно подставить. По умолчанию — для всех, если есть onUseLitres. */
  litresKinds?: RavenolUnitKind[];
  className?: string;
  /**
   * Показывать ли картинку машины в шапке. На стойке её нет: та же картинка
   * крупно стоит в тёмной карточке машины, а здесь она грузилась по сети и
   * сдвигала узлы вниз, пока менеджер их читал.
   */
  showImage?: boolean;
};

/**
 * Карточка машины по RAVENOL — как в подборщике у СТО, но в нашем виде:
 * все узлы, объёмы, интервалы, вязкости и допуски. Это ИНФОРМАЦИЯ: она ни
 * на что не влияет, масло и литраж решает менеджер. Отсюда и тон — никаких
 * красных «нельзя», и подпись об этом в подвале карточки.
 *
 * На экране это «Подбор NNN Service»: имени внешнего каталога, его адресов,
 * названий и артикулов его товаров здесь нет (владелец с ними не работает).
 * Ссылки наружу тоже нет — подвал только говорит, откуда справка.
 */
export function RavenolCardPanel({ card, loading, error, onUseLitres, litresKinds, className, showImage = true }: RavenolCardPanelProps) {
  const canUse = (kind: RavenolUnitKind) => Boolean(onUseLitres) && (!litresKinds || litresKinds.includes(kind));
  // Картинка из старого черновика могла остаться на прежнем пути прокси — переводим на текущий.
  const image = displayableCarImage(card?.imageDataUrl);

  return (
    <aside className={["ik-rv", className ?? ""].filter(Boolean).join(" ")} aria-label="Подбор NNN Service — информация" aria-busy={loading}>
      <header className="ik-rv-head">
        <span className="ik-eyebrow">Подбор NNN Service · информация</span>
        {!loading && card && (
          <>
            <h2 className="ik-rv-title">{card.title}</h2>
            <span className="ik-rv-model">{ravenolModelLine(card)}</span>
            {showImage && image && (
              // Размеры заданы заранее: без них шапка росла на 150 px после загрузки и узлы прыгали.
              // eslint-disable-next-line @next/next/no-img-element -- data:-картинка из ответа каталога, next/image её не оптимизирует
              <img className="ik-rv-image" src={image} alt="" width={225} height={150} decoding="async" />
            )}
          </>
        )}
      </header>

      {loading ? (
        <div className="ik-rv-body">
          <p className="ik-sr" role="status">Загружаю подбор NNN Service…</p>
          {[0, 1, 2].map((index) => (
            <div key={index} className="ik-rv-unit ik-skeleton" aria-hidden="true">
              <span className="ik-skel ik-skel-title" />
              <span className="ik-skel-row"><span className="ik-skel ik-skel-chip" /><span className="ik-skel ik-skel-chip" /></span>
              <span className="ik-skel ik-skel-line" />
              <span className="ik-skel ik-skel-line is-short" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="ik-rv-body">
          {/* Сырой текст ошибки сюда не идёт: в нём бывает адрес чужого сайта. */}
          <p className="ik-rv-empty" role="status">
            Каталог NNN Service сейчас не ответил. Выбирайте масло по своему опыту — подбор только подсказка.
          </p>
        </div>
      ) : !card || card.units.length === 0 ? (
        <div className="ik-rv-body">
          <p className="ik-rv-empty">Каталог NNN Service не нашёл модификацию — выбирайте масло по своему опыту.</p>
        </div>
      ) : (
        <ul className="ik-rv-body ik-rv-units">
          {card.units.map((unit, index) => (
            <RavenolUnit key={`${unit.kind}-${unit.code}-${index}`} unit={unit} onUseLitres={canUse(unit.kind) ? onUseLitres : undefined} />
          ))}
        </ul>
      )}

      {/* Без ссылки: card.sourceUrl (страница чужого сайта) наружу не показываем, даже из старого кэша. */}
      <footer className="ik-rv-foot">
        Источник: каталог NNN Service. Ни на что не влияет — масло и литраж решает менеджер.
      </footer>
    </aside>
  );
}

function RavenolUnit({ unit, onUseLitres }: { unit: RavenolCardUnit; onUseLitres?: (kind: RavenolUnitKind, litres: number) => void }) {
  const products = ravenolProductsLine(unit);
  const fluidTypes = fluidTypeLabels(unit);
  return (
    <li className="ik-rv-unit">
      <div className="ik-rv-unit-head">
        <strong>{unit.title}</strong>
        {unit.code && <code>{unit.code}</code>}
      </div>

      {unit.capacities.length > 0 && (
        <div className="ik-rv-caps">
          {unit.capacities.map((capacity, index) => {
            const main = isMainCapacity(unit, capacity);
            const content = <>{capacity.label} <b className="ik-num">{capacity.text}</b></>;
            const key = `${capacity.label}-${index}`;
            if (onUseLitres && capacityUsable(capacity) && capacity.litres !== null) {
              const litres = capacity.litres;
              return (
                <button
                  key={key}
                  type="button"
                  className="ik-cap"
                  data-main={main ? "true" : "false"}
                  title="Подставить в литраж"
                  aria-label={`${unit.title}: подставить ${capacity.label.toLowerCase()} ${capacity.text} в литраж`}
                  onClick={() => onUseLitres(unit.kind, litres)}
                >
                  {content}
                </button>
              );
            }
            return <span key={key} className="ik-cap" data-main={main ? "true" : "false"}>{content}</span>;
          })}
        </div>
      )}

      {(unit.viscosities.length > 0 || fluidTypes.length > 0) && (
        <div className="ik-rv-fluids">
          {unit.viscosities.map((viscosity, index) => (
            <span key={`v-${viscosity}-${index}`} className="ik-visc" data-primary={index === 0 ? "true" : "false"}>{viscosity}</span>
          ))}
          {fluidTypes.map((type, index) => <span key={`t-${type}-${index}`} className="ik-visc">{type}</span>)}
        </div>
      )}

      {unit.intervals.length > 0 && (
        <ul className="ik-rv-intervals">
          {unit.intervals.map((interval, index) => (
            <li key={`${interval.use}-${index}`} className="ik-num"><b>{interval.use}:</b> {interval.text}</li>
          ))}
        </ul>
      )}

      {products && <p className="ik-rv-products">{products}</p>}
    </li>
  );
}
