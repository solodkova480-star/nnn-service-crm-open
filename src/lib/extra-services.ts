/**
 * Услуги сверх замены масла: фильтры и работы, которые делают заодно.
 *
 * Их назначает менеджер — при приёмке или позже, когда клиент уже на посту
 * передумал и попросил ещё и фильтр. Раньше галочки ставил механик при
 * закрытии работы, и получалось наоборот: клиент оплатил фильтр у стойки, а в
 * задании механика его не было, и в карточке клиента он появлялся только если
 * механик не забыл отметить. Теперь список идёт от кассы: что оплачено — то в
 * задании у механика и в истории у клиента.
 *
 * Список закрытый: сервер подставляет подпись по коду, произвольный текст в
 * базу не попадает. Фильтры выделены группой — по ним считается, что именно
 * из подобранного механик должен поменять.
 *
 * Замена антифриза, тормозной и жидкости ГУР — это ещё и литры со склада
 * жидкостей: у такой услуги указана категория товара, и менеджер выбирает,
 * какую канистру и сколько лить. Списывается при оплате, как фильтр.
 *
 * Модуль без серверных зависимостей: один справочник на экран менеджера,
 * задание механика, карточку клиента и текст в WhatsApp.
 */

import type { ProductCategory } from "./product-category";

/**
 * Литры под услугу и масло в агрегат — одна граница на экран, zod-схемы
 * приёмки и закрытия работы и списание.
 *
 * Раньше коридор был 0,1–50 л под услугу и 0,1–20 л под масло, и стойка
 * вставала на живых машинах: долив 50 мл не оформить, грузовик на 30 л масла
 * или бочку антифриза в спецтехнику — тоже. Литраж решает сервис, а не
 * справочник, поэтому граница здесь только от мусора: целое число мл больше
 * нуля и не больше 200 л (грузовик, бочка целиком).
 */
export const FLUID_VOLUME_MIN_ML = 1;
export const FLUID_VOLUME_MAX_ML = 200_000;
/** Текст для менеджера, когда объём вне границ, — один на клиент и все роуты. */
export const FLUID_VOLUME_HINT = `объём жидкости — больше нуля и не больше ${FLUID_VOLUME_MAX_ML / 1000} л`;

export type ExtraServiceGroup = "filter" | "service";
export type ExtraService = {
  id: string; label: string; group: ExtraServiceGroup;
  /** Жидкость со склада, которой закрывается услуга (антифриз, тормозная, ГУР). */
  fluidCategory?: Exclude<ProductCategory, "oil">;
};

export const EXTRA_SERVICES: readonly ExtraService[] = [
  { id: "oil-filter", label: "Замена масляного фильтра", group: "filter" },
  { id: "air-filter", label: "Замена воздушного фильтра", group: "filter" },
  { id: "cabin-filter", label: "Замена салонного фильтра", group: "filter" },
  { id: "transmission-filter", label: "Замена фильтра коробки", group: "filter" },
  { id: "coolant", label: "Замена антифриза", group: "service", fluidCategory: "antifreeze" },
  { id: "brake-fluid", label: "Замена тормозной жидкости", group: "service", fluidCategory: "brake_fluid" },
  { id: "power-steering", label: "Замена жидкости ГУР", group: "service", fluidCategory: "psf" },
  { id: "engine-flush", label: "Промывка двигателя", group: "service" },
  { id: "ac-service", label: "Заправка кондиционера", group: "service" },
  { id: "wipers", label: "Замена щёток стеклоочистителя", group: "service" },
  { id: "spark-plugs", label: "Замена свечей зажигания", group: "service" },
  { id: "diagnostics", label: "Диагностика ходовой", group: "service" },
];

/** Подпись услуги по её коду; неизвестный код — не услуга, а мусор в запросе. */
export function extraServiceLabel(id: string): string | null {
  return EXTRA_SERVICES.find((service) => service.id === id)?.label ?? null;
}

/** Оставляет только known-коды: всё лишнее из запроса молча отбрасывается. */
export function resolveExtraServices(ids: readonly string[]): ExtraService[] {
  const seen = new Set<string>();
  const resolved: ExtraService[] = [];
  for (const id of ids) {
    const service = EXTRA_SERVICES.find((candidate) => candidate.id === id);
    if (!service || seen.has(id)) continue;
    seen.add(id);
    resolved.push(service);
  }
  return resolved;
}
