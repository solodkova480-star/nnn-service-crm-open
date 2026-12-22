import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { normalizeProductCategory, PRODUCT_CATEGORY_LABEL, type ProductCategory } from "@/lib/product-category";
import { listContainers, storageMarkups, type StorageMarkups } from "@/lib/storage.server";

/**
 * Жидкости, которые менеджер может назначить под услугу («Замена антифриза»
 * → антифриз с полки): что есть на складе, сколько свободно и почём литр.
 *
 * Цена — та же, что показывает вкладка склада и что зафиксирует списание при
 * оплате (containerClientPricePerLiter): ценник назначаемой тары → своя цена
 * → наценка. Тара назначается как в цепочке списания: сначала бочки (початая
 * с меньшим остатком, потом запечатанная по приходу), канистры — когда бочек
 * нет. Объём считается по всей таре товара — списание доберёт из следующей само.
 */
export type JobFluidOption = {
  id: number;
  name: string;
  /** Тип жидкости — то, что у масла было бы вязкостью («Super Long Life», «DOT-4»). */
  viscosity: string;
  category: ProductCategory;
  categoryLabel: string;
  /** Цена литра клиенту из тары, которую назначит списание. Ноль — цена не задана. */
  pricePerLiterTiyn: number;
  /** Свободно по всей таре товара, за вычетом резервов незакрытых работ. */
  availableMl: number;
  containerId: number | null;
  containerKind: "drum" | "canister" | null;
  /** Объём назначаемой тары — подсказка «канистра 5 л». */
  containerNominalMl: number | null;
};

export async function listJobFluidOptions(db: CrmDatabase, knownMarkups?: StorageMarkups): Promise<JobFluidOption[]> {
  const markups = knownMarkups ?? await storageMarkups(db).catch(() => ({ drum: 30, canister: 40, wholesale: 0 }));
  const containers = (await listContainers(db, markups)).filter((container) => normalizeProductCategory(container.category) !== "oil");
  const byProduct = new Map<number, typeof containers>();
  for (const container of containers) {
    // Карантин — не для заливки: считаем только открытую и запечатанную тару.
    if (container.status !== "open" && container.status !== "sealed") continue;
    const list = byProduct.get(container.productId) ?? [];
    list.push(container);
    byProduct.set(container.productId, list);
  }
  const options: JobFluidOption[] = [];
  for (const [productId, list] of byProduct) {
    // Тот же порядок, что у назначения тары при списании (drawServiceFluid).
    list.sort((left, right) =>
      Number(left.kind !== "drum") - Number(right.kind !== "drum")
      || Number(left.status !== "open") - Number(right.status !== "open")
      || (left.status === "open" ? left.remainingMl - right.remainingMl : left.id - right.id)
      || String(left.openedAt ?? "").localeCompare(String(right.openedAt ?? ""))
      || left.id - right.id);
    const preferred = list[0];
    const category = normalizeProductCategory(preferred.category);
    options.push({
      id: productId,
      name: preferred.productName,
      viscosity: preferred.viscosity,
      category,
      categoryLabel: PRODUCT_CATEGORY_LABEL[category],
      pricePerLiterTiyn: Number(preferred.retailPerLiterTiyn ?? 0),
      availableMl: list.reduce((sum, container) => sum + Math.max(0, Number(container.availableMl ?? 0)), 0),
      containerId: preferred.id,
      containerKind: preferred.kind,
      containerNominalMl: Number(preferred.nominalMl ?? 0) || null,
    });
  }
  return options.sort((left, right) => left.category.localeCompare(right.category) || left.name.localeCompare(right.name, "ru"));
}
