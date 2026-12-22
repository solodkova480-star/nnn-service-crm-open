import { audit, getDb } from "@/lib/db";
import {
  createCatalogOil,
  DuplicateCatalogContainerCodeError,
  parseCatalogOil,
} from "@/lib/owner-catalog";
import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { loadPricedOilCatalog } from "@/lib/oil-catalog-pricing.server";
import { parseOilPriceUpdate } from "@/lib/oil-pricing";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: иначе
// платформа обрывает маршрут раньше понятного ответа.
export const maxDuration = 30;

function noStoreJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function isUniqueConstraint(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error
    && typeof error.code === "string" && (error.code === "SQLITE_CONSTRAINT_UNIQUE" || error.code === "23505"));
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return noStoreJson({ error: "Не удалось прочитать данные масла" }, { status: 400 });
  }
  const parsed = parseCatalogOil(payload);
  if (!parsed.success) return noStoreJson({ error: parsed.error }, { status: 400 });

  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    // Колонки цены могли ещё не доехать миграцией: без них вставка масла упала
    // бы у владельца на ровном месте.
    await ensureOilMarkupSchema(db);
    const product = await createCatalogOil(db, parsed.data, (tx, productId, action, details) =>
      audit(actor.actorType, actor.actorId, action, "product", productId, details, tx),
    );
    return noStoreJson({ product }, { status: 201 });
  } catch (error) {
    if (error instanceof DuplicateCatalogContainerCodeError || isUniqueConstraint(error)) {
      return noStoreJson({ error: "Тара с таким кодом уже есть на складе" }, { status: 409 });
    }
    // Занятая строка и обрыв по таймауту — не авария, а повод нажать ещё раз.
    // Раньше они приходили владельцу неразличимым 500 «Масло не добавлено».
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return noStoreJson({ error: database ?? (error as Error).message }, {
        status: 503,
        headers: { "Retry-After": "1" },
      });
    }
    return ownerRouteFailure("owner/catalog/products", request, error, "Масло не добавлено — каталог и остаток не изменены.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}

/**
 * Цена масла для клиента: наценка в процентах от закупки или прямая цена.
 *
 * Правится по одной позиции — владелец проходит каталог и расставляет цены
 * там, где они отличаются от общей наценки сервиса. Пустое поле снимает своё
 * значение и возвращает позицию к общей наценке; ноль в наценке — это цена по
 * закупке, а не пустота.
 */
export async function PATCH(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return noStoreJson({ error: "Не удалось прочитать данные цены" }, { status: 400 });
  }
  const parsed = parseOilPriceUpdate(payload);
  if (!parsed.success) return noStoreJson({ error: parsed.error }, { status: 400 });

  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    await ensureOilMarkupSchema(db);
    const updated = parsed.data.archived === undefined
      ? await db.prepare(`UPDATE products
          SET markup_percent = ?, sale_price_per_liter_tiyn = ?, canister_sale_price_per_liter_tiyn = ? WHERE id = ?`)
        .run(parsed.data.markupPercent, parsed.data.salePricePerLiterTiyn, parsed.data.canisterSalePricePerLiterTiyn, parsed.data.productId)
      : await db.prepare(`UPDATE products
          SET markup_percent = ?, sale_price_per_liter_tiyn = ?, canister_sale_price_per_liter_tiyn = ?, archived = ? WHERE id = ?`)
        .run(parsed.data.markupPercent, parsed.data.salePricePerLiterTiyn, parsed.data.canisterSalePricePerLiterTiyn, parsed.data.archived ? 1 : 0, parsed.data.productId);
    if (Number(updated.changes ?? 0) === 0) {
      return noStoreJson({ error: "Такого масла нет в каталоге" }, { status: 404 });
    }

    const [product] = await loadPricedOilCatalog(db, [parsed.data.productId]);
    await audit(actor.actorType, actor.actorId, "oil_price_changed", "product", parsed.data.productId, {
      markupPercent: parsed.data.markupPercent,
      salePricePerLiterTiyn: parsed.data.salePricePerLiterTiyn,
      canisterSalePricePerLiterTiyn: parsed.data.canisterSalePricePerLiterTiyn,
      archived: parsed.data.archived,
      resultingPricePerLiterTiyn: product?.salePricePerLiterTiyn ?? null,
      resultingCanisterPricePerLiterTiyn: product?.canisterPricePerLiterTiyn ?? null,
      costPerLiterTiyn: product?.costPerLiterTiyn ?? null,
    });
    return noStoreJson({ product });
  } catch (error) {
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return noStoreJson({ error: database ?? (error as Error).message }, {
        status: 503,
        headers: { "Retry-After": "1" },
      });
    }
    return ownerRouteFailure("owner/catalog/products", request, error, "Цена не сохранена — в каталоге всё осталось как было.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}
