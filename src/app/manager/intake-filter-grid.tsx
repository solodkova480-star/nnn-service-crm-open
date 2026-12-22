import { Check, ShieldCheck } from "lucide-react";
import { FilterPhoto, FilterPhotoCard } from "@/components/intake";
import { orderFilters } from "@/lib/filter-order";
import { formatMoney } from "@/lib/format";
import { scrubBrand } from "@/lib/brand-scrub";

/**
 * Фильтры на стойке приёмки — сеткой, с фото. Раньше карточка фильтра была
 * строкой текста с артикулом и источником, а замена отмечалась отдельной
 * галочкой в списке услуг ниже. Теперь фото сверху и один тап по карточке:
 * «меняем / не меняем» — это та же услуга «замена фильтра», что и чип в
 * «Что делаем». Аналоги — в раскрывашке, подтверждение NNN — под карточкой.
 */

type FilterCategory = "oil" | "air" | "cabin" | "transmission";
type FilterItem = { partNumber: string; url: string; source: string; confidence: "exact" | "catalog"; evidence?: { by: string; at: string; fits: string; basis: string; note?: string } };
/** Позиция склада под фильтр: что спишется при оплате. */
type StockPart = { id: number; sku: string; quantity: number; salePriceTiyn: number };

/** Категория фильтра → услуга «замена фильтра»: карточка и чип «Что делаем» — один и тот же выбор. */
const FILTER_CATEGORY_SERVICE: Record<FilterCategory, string> = {
  oil: "oil-filter", air: "air-filter", cabin: "cabin-filter", transmission: "transmission-filter",
};
/**
 * Карточки на экране. Топливного нет намеренно: сервис его не меняет, и
 * услуги под него нет. Фильтр коробки, наоборот, нужен — при замене
 * жидкости в автомате и вариаторе сменный фильтр меняют вместе с ней.
 */
const FILTER_CARD_CATEGORIES = [["oil", "Масляный"], ["air", "Воздушный"], ["cabin", "Салонный"], ["transmission", "Фильтр коробки"]] as const;
/** Производители, по которым сервер фото различает одинаковые номера. Магазины и справочники CRM — не бренд. */
const FILTER_PHOTO_BRANDS = new Set(["SCT", "MANN", "WIX", "LYNX", "Asakashi", "AZUMI", "JDA", "Sakura", "Hengst", "MAHLE"]);

type FilterGridProps = {
  serviceFilters?: Partial<Record<FilterCategory | "fuel", FilterItem[]>>;
  oilFilters: FilterItem[];
  notes?: Partial<Record<FilterCategory | "fuel", string[]>>;
  selectedServiceIds: string[];
  onToggle: (serviceId: string, on: boolean) => void;
  /** Подобранные позиции склада под услугу и та, что выбрана для списания. */
  stockFor: (serviceId: string) => { matched: StockPart[]; chosen?: StockPart };
  /** «SCT Germany Catalogue · модификация …» → «SCT». */
  sourceName: (source: string) => string;
};

export function FilterGrid({ serviceFilters, oilFilters, notes, selectedServiceIds, onToggle, stockFor, sourceName }: FilterGridProps) {
  return <div className="ik-filters">
    {FILTER_CARD_CATEGORIES.map(([category, label]) => {
      const serviceId = FILTER_CATEGORY_SERVICE[category];
      const selected = selectedServiceIds.includes(serviceId);
      const toggle = () => onToggle(serviceId, !selected);
      const filters = orderFilters(serviceFilters?.[category] ?? (category === "oil" ? oilFilters : []));
      const primary = filters[0];
      const { matched, chosen } = stockFor(serviceId);
      const part = chosen ?? matched[0];
      // Заметки приходят с сервера: имя внешнего каталога на экран не идёт.
      const serviceNotes = (notes?.[category] ?? []).map((note) => scrubBrand(note));
      // Фильтр коробки бывает трёх видов: сменный заказывают деталью,
      // несъёмный промывают или меняют поддоном в сборе, у части агрегатов
      // его нет вовсе. Вид написан словами в заметке — вытаскиваем его
      // отдельно, чтобы он не читался как предупреждение.
      const kindNote = category === "transmission"
        ? serviceNotes.find((note) => /фильтр сменный|несъёмн|промыва|не подобрался/i.test(note))
        : undefined;
      const otherNotes = serviceNotes.filter((note) => note !== kindNote);
      if (!primary) {
        const lifeTimeNote = serviceNotes.find((note) => /Life[ -]?Time/i.test(note));
        const designNote = serviceNotes.find((note) => /конструкци/i.test(note));
        const [headline, detail] = kindNote && /несъёмн|промыва/i.test(kindNote) ? ["Несъёмный фильтр", kindNote]
          : lifeTimeNote ? ["Несменный (Life-Time)", "Официальный MANN-FILTER: отдельного сменного артикула для этой модификации нет."]
            : designNote ? ["Не предусмотрен", designNote]
              : kindNote ? ["Артикул не подобрался", kindNote]
                : ["Нет точных данных", "CRM не подставляет случайный артикул — деталь со склада или поиск по номеру ниже."];
        // Артикула нет, а замену отметить можно: деталь возьмут со склада по кроссу.
        return <div className="ik-filter-cell" key={category}>
          <article className="ik-filter" data-selected={selected ? "true" : "false"}>
            <button type="button" className="ik-filter-toggle" aria-pressed={selected} onClick={toggle}>
              <span className="ik-filter-photo"><FilterPhoto code="" alt="" /></span>
              <span className="ik-filter-top">
                <span className="ik-eyebrow">{label}</span>
                <span className="ik-filter-badge">{selected ? <><Check size={13} strokeWidth={3} aria-hidden="true" /> меняем</> : "не меняем"}</span>
              </span>
              <span className="ik-filter-code">{headline}</span>
              <span className="ik-filter-source">{detail}</span>
              {part && <span className="ik-filter-meta"><span>{part.sku}</span><span className="ik-num">{formatMoney(part.salePriceTiyn)}</span></span>}
            </button>
          </article>
        </div>;
      }
      const brand = sourceName(primary.source);
      return <div className="ik-filter-cell" key={category}>
        <FilterPhotoCard categoryLabel={label} partNumber={primary.partNumber} sourceLabel={primary.evidence ? "Подтверждено NNN Service" : brand}
          confidence={primary.confidence} selected={selected} onToggle={toggle}
          stockText={matched.length ? `на складе ${matched[0].quantity} шт` : "на складе нет"}
          priceText={part ? formatMoney(part.salePriceTiyn) : undefined}
          alternatives={filters.slice(1).map((item) => ({ partNumber: item.partNumber, sourceLabel: item.evidence ? `Подтверждено NNN Service · ${item.evidence.by}` : sourceName(item.source), url: item.url || undefined }))}
          url={primary.url || undefined} photoBrand={FILTER_PHOTO_BRANDS.has(brand) ? brand : undefined} />
        {kindNote && <small className="filter-verdict">{kindNote}</small>}
        {otherNotes.length > 0 && <small className="match-warning">{otherNotes.join(" · ")}</small>}
        {primary.evidence && <details className="ik-evidence">
          <summary><ShieldCheck size={14} aria-hidden="true" /> Подтверждено NNN Service — кто и для каких машин</summary>
          <dl>
            <dt>Кто и когда</dt><dd>{primary.evidence.at ? `${primary.evidence.at} · ` : ""}{primary.evidence.by}</dd>
            <dt>Для каких машин</dt><dd>{primary.evidence.fits}</dd>
            <dt>На чём основано</dt><dd>{primary.evidence.basis}</dd>
            {primary.evidence.note && <><dt>Оговорка</dt><dd>{primary.evidence.note}</dd></>}
          </dl>
        </details>}
      </div>;
    })}
  </div>;
}
