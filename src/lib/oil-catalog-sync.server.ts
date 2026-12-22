import "server-only";

import { createHash } from "node:crypto";

import type { CrmDatabase } from "@/lib/database";
import { audit } from "@/lib/db";
import { fullOilCatalogMeta, fullOilCatalogProducts } from "@/lib/full-oil-catalog";
import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { catalogProductCategory } from "@/lib/product-category";
import { getSetting, setSetting } from "@/lib/settings.server";

/**
 * Каталог масел из кода → таблица products.
 *
 * Раньше это была кнопка у владельца: после каждого обновления каталога он
 * должен был помнить нажать «синхронизацию», иначе подбор на бою работал по
 * старым допускам, а новая позиция (Vega Lube 5W-30) в списке не появлялась.
 * Теперь отпечаток каталога хранится в настройках, и первое же открытие склада
 * после обновления кода само дотягивает каталог. Кнопка осталась — на случай,
 * если нужно прогнать вручную.
 */

export const OIL_CATALOG_FINGERPRINT_KEY = "oil_catalog_fingerprint";

/** Отпечаток каталога из кода: меняется, когда меняется хоть одно поле хоть одной позиции. */
export function oilCatalogFingerprint(): string {
  const hash = createHash("sha256");
  for (const product of fullOilCatalogProducts) {
    hash.update(`${product.id}|${product.name}|${product.viscosity}|${product.approvals}|${product.pricePerLiterTiyn}\n`);
  }
  return hash.digest("hex").slice(0, 24);
}

export async function syncOilCatalog(db: CrmDatabase, actor: { actorType: string; actorId: string | number }): Promise<{ totalProducts: number; fingerprint: string }> {
  await ensureOilMarkupSchema(db);
  const fingerprint = oilCatalogFingerprint();
  await db.transaction(async (tx) => {
    const chunkSize = 50;
    for (let offset = 0; offset < fullOilCatalogProducts.length; offset += chunkSize) {
      const chunk = fullOilCatalogProducts.slice(offset, offset + chunkSize);
      const values = chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
      await tx.prepare(`INSERT INTO products
        (id, name, viscosity, approvals, price_per_liter_tiyn, category) VALUES ${values}
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name,
          viscosity=excluded.viscosity,
          approvals=excluded.approvals,
          price_per_liter_tiyn=excluded.price_per_liter_tiyn,
          category=excluded.category`)
        .run(...chunk.flatMap((product) => [product.id, product.name, product.viscosity, product.approvals, product.pricePerLiterTiyn, catalogProductCategory(product.name, product.viscosity)]));
    }
    await audit(actor.actorType, actor.actorId, "oil_catalog_synced", "catalog", 1, { ...fullOilCatalogMeta, fingerprint }, tx);
  });
  await setSetting(OIL_CATALOG_FINGERPRINT_KEY, fingerprint, db).catch(() => undefined);
  const row = await db.prepare("SELECT COUNT(*) AS count FROM products").get<{ count: number }>();
  return { totalProducts: Number(row?.count ?? 0), fingerprint };
}

/**
 * Дотянуть каталог, если код обновился с прошлой синхронизации. Ошибка не
 * роняет вызывающего: склад открывается и со старым каталогом.
 */
export async function ensureOilCatalogSynced(db: CrmDatabase): Promise<boolean> {
  try {
    const current = oilCatalogFingerprint();
    const stored = await getSetting(OIL_CATALOG_FINGERPRINT_KEY, db);
    if (stored === current) return false;
    await syncOilCatalog(db, { actorType: "system", actorId: "auto-sync" });
    return true;
  } catch (error) {
    console.error("[catalog] автосинхронизация каталога не прошла", error);
    return false;
  }
}
