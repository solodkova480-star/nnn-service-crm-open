import { FLUID_VOLUME_HINT, FLUID_VOLUME_MAX_ML, FLUID_VOLUME_MIN_ML } from "@/lib/extra-services";
import { formatMoney } from "@/lib/format";

/**
 * Жидкости под услуги стойки — антифриз, тормозная, ГУР: что есть на складе,
 * сколько литров выбрал менеджер и что уйдёт в запрос. Отдельно от страницы
 * стойки: этим пользуются и приёмка, и «Добавить услугу» к оплаченному заказу.
 */

/** Жидкость со склада под услугу («замена антифриза»): что есть, сколько свободно, почём литр. */
export type FluidOption = {
  id: number; name: string; viscosity: string; category: string; categoryLabel: string;
  pricePerLiterTiyn: number; availableMl: number; containerId: number | null; containerKind: "drum" | "canister" | null; containerNominalMl: number | null;
};
/** Выбор жидкости под услугу на экране: товар и литры строкой, как их набрал менеджер. */
export type FluidPick = { productId: number; liters: string };

export const fluidLiters = (pick: FluidPick | undefined) => {
  const liters = Number(String(pick?.liters ?? "").replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(liters) && liters > 0 ? liters : 0;
};
const fluidVolumeMl = (pick: FluidPick | undefined) => Math.round(fluidLiters(pick) * 1000);
/** Почему выбор жидкости не отправить: нет литров или объём вне границ склада. Пусто — всё в порядке. */
export const fluidPickIssue = (pick: FluidPick | undefined) => {
  if (!(pick?.productId ?? 0)) return "";
  const ml = fluidVolumeMl(pick);
  if (ml <= 0) return "укажите, сколько литров лить, или выберите «без списания со склада»";
  if (ml < FLUID_VOLUME_MIN_ML || ml > FLUID_VOLUME_MAX_ML) return FLUID_VOLUME_HINT;
  return "";
};
/** Жидкости под услуги для запроса: только отмеченные услуги, только с товаром и литрами. */
export const fluidsForRequest = (picks: Record<string, FluidPick>, serviceIds: string[]) => Object.fromEntries(
  Object.entries(picks)
    .filter(([id, pick]) => serviceIds.includes(id) && pick.productId > 0 && fluidVolumeMl(pick) > 0)
    .map(([id, pick]) => [id, { productId: pick.productId, volumeMl: fluidVolumeMl(pick) }]),
);

/**
 * Жидкость под услугу: какую канистру со склада и сколько литров. Первыми —
 * товары категории услуги (антифриз к антифризу), ниже отдельной группой —
 * остальные жидкости склада: антифриз, заведённый как «Другая жидкость»,
 * тоже можно залить. Остаток по книге — подпись, а не запрет: сервер спишет
 * свободное, недостачу запишет в журнал и пришлёт предупреждение. Отказ
 * остаётся только когда тары этой жидкости нет вовсе — таких вариантов в
 * списке и нет. «Без списания» — клиент приехал со своей.
 */
export function FluidServicePick({ service, fluids, pick, onChange }: {
  service: { id: string; label: string; fluidCategory?: string };
  fluids: FluidOption[];
  pick: FluidPick | undefined;
  onChange: (pick: FluidPick | null) => void;
}) {
  const options = fluids.filter((fluid) => fluid.category === service.fluidCategory);
  const others = fluids.filter((fluid) => fluid.category !== service.fluidCategory);
  const chosen = fluids.find((fluid) => fluid.id === pick?.productId);
  const chosenOther = Boolean(chosen && chosen.category !== service.fluidCategory);
  const liters = fluidLiters(pick);
  const costTiyn = chosen ? Math.round(liters * chosen.pricePerLiterTiyn) : 0;
  const notEnough = Boolean(chosen && liters > 0 && liters * 1000 > chosen.availableMl);
  const outOfRange = liters > 0 && (liters * 1000 < FLUID_VOLUME_MIN_ML || liters * 1000 > FLUID_VOLUME_MAX_ML);
  const freeLiters = (fluid: FluidOption) => (Math.max(0, fluid.availableMl) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 });
  const optionLabel = (fluid: FluidOption) => `${fluid.name}${fluid.viscosity ? ` · ${fluid.viscosity}` : ""} · по книге свободно ${freeLiters(fluid)} л · ${fluid.pricePerLiterTiyn > 0 ? `${formatMoney(fluid.pricePerLiterTiyn)}/л` : "цена не задана"}`;
  return <div className="extra-service-part">
    <select value={pick?.productId ? String(pick.productId) : ""} aria-label={`${service.label}: жидкость со склада`}
      onChange={(event) => {
        const id = Number(event.target.value);
        if (id > 0) onChange({ productId: id, liters: pick?.liters ?? "" }); else onChange(null);
      }}>
      <option value="">Без списания со склада — клиент со своей жидкостью</option>
      {options.map((fluid) => <option key={fluid.id} value={String(fluid.id)}>{optionLabel(fluid)}</option>)}
      {others.length > 0 && <optgroup label="Другие жидкости склада — по выбору сервиса">
        {others.map((fluid) => <option key={fluid.id} value={String(fluid.id)}>{fluid.categoryLabel}: {optionLabel(fluid)}</option>)}
      </optgroup>}
    </select>
    {pick?.productId ? <div className="extra-service-fluid">
      <input value={pick.liters} inputMode="decimal" aria-label="Литров" placeholder="л"
        onChange={(event) => onChange({ productId: pick.productId, liters: event.target.value })} />
      <span>л{chosen?.containerNominalMl ? ` · ${chosen.containerKind === "drum" ? "бочка" : "канистра"} ${(chosen.containerNominalMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л` : ""}{costTiyn > 0 ? ` · ≈ ${formatMoney(costTiyn)}` : ""}</span>
    </div> : null}
    <small>{fluids.length === 0
      ? `${service.label}: на складе жидкостей пусто — примите приход во вкладке «Склад» или оформите без списания`
      : outOfRange
        ? `${FLUID_VOLUME_HINT[0].toUpperCase()}${FLUID_VOLUME_HINT.slice(1)} — поправьте литры`
      : notEnough
        ? `По книге свободно ${freeLiters(chosen!)} л — спишется, сколько есть, недостача уйдёт в журнал. Проверьте остаток на полке.`
        : pick?.productId && liters <= 0
          ? "Впишите, сколько литров лить — спишется при оплате, как фильтр"
          : chosen
            ? `Спишется ${liters.toLocaleString("ru-KZ")} л при оплате; механик увидит, что лить, клиент — в бланке${chosenOther ? `. Это ${chosen.categoryLabel.toLowerCase()}, а не жидкость этой услуги — выбор сервиса, отметка уйдёт в журнал` : ""}`
            : options.length === 0
              ? `Жидкостей категории услуги на складе нет — можно выбрать другую жидкость склада или оформить без списания`
              : "Выберите жидкость со склада — цена литра как на складе, спишется при оплате"}</small>
  </div>;
}
