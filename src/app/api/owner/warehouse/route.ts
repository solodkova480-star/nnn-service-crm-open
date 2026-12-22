import { audit, getDb } from "@/lib/db";
import {
  adjustWarehouseStock,
  createWarehouseItem,
  deleteWarehouseItem,
  DuplicateWarehouseSkuError,
  ensureWarehouseSchema,
  parseWarehouseMutation,
  receiveWarehouseStock,
  sellWarehouseStock,
  setWarehouseAvailability,
  setWarehousePrice,
  normalizeWarehouseUnit,
  WarehouseInsufficientQuantityError,
  WarehouseItemInUseError,
  WarehouseItemNotFoundError,
  WarehouseUnavailableError,
} from "@/lib/warehouse";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { getSettingNumber, SETTING_KEYS } from "@/lib/settings.server";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: без этой
// строки платформа обрывала маршрут на своём дефолте раньше, чем сервер успеет
// объяснить, что случилось.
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

function isBusy(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error
    && (error.code === "SQLITE_BUSY" || error.code === "40001" || error.code === "40P01"));
}

export async function GET(request: Request) {
  if (!getStaffSession(request, ["manager", "owner"])) return staffUnauthorized();
  const db = getDb();
  try {
    await ensureWarehouseSchema(db);
  } catch (error) {
    return ownerRouteFailure("owner/warehouse", request, error, "Склад не подготовился — сбой на стороне сервиса.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
  try {
    // The production client deliberately owns one Supavisor connection per
    // serverless instance. Keep these reads sequential: issuing both at once can
    // leave one postgres.js unsafe query queued indefinitely after a cold start.
    const items = await db.prepare(`SELECT id, sku, name, category, unit, quantity, cost_tiyn AS costTiyn,
          sale_price_tiyn AS salePriceTiyn, availability, created_at AS createdAt
        FROM warehouse_items ORDER BY availability='available' DESC, lower(category), lower(name), id`).all<{
          id: number; sku: string; name: string; category: string; unit: string; quantity: number;
          costTiyn: number; salePriceTiyn: number; availability: string; createdAt: string;
        }>();
    const movements = await db.prepare(`SELECT m.id, m.item_id AS itemId, i.sku, i.name, i.unit, m.type,
          m.delta_quantity AS deltaQuantity, m.balance_after_quantity AS balanceAfterQuantity,
          m.unit_cost_tiyn AS unitCostTiyn, m.unit_sale_price_tiyn AS unitSalePriceTiyn,
          m.reference, m.note, m.created_at AS createdAt
        FROM warehouse_movements m JOIN warehouse_items i ON i.id=m.item_id
        ORDER BY m.id DESC LIMIT 30`).all<Record<string, unknown> & { unit: string }>();
    // Порог «заканчивается» — для подсветки строк и фильтра «мало» на экране.
    const lowStockThreshold = await getSettingNumber(SETTING_KEYS.partsLowStockQuantity, 1, db).catch(() => 1);
    // Единица — словом: у позиций, заведённых руками, в ней лежало количество
    // («5», «1 шт»), и остаток читался «5 5». Показываем приведённую.
    return noStoreJson({
      items: items.map((item) => ({ ...item, unit: normalizeWarehouseUnit(item.unit), available: item.availability === "available" })),
      movements: movements.map((movement) => ({ ...movement, unit: normalizeWarehouseUnit(movement.unit) })),
      lowStockThreshold,
    });
  } catch (error) {
    // Защищена была только подготовка схемы, а сами две выборки — нет: отказ
    // базы на любой из них уходил наружу как пустой 500, и владелец читал
    // «Не удалось загрузить склад» без причины и без подсказки.
    return ownerRouteFailure("owner/warehouse", request, error, "Склад не загрузился — сбой на стороне сервиса.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return noStoreJson({ error: "Не удалось прочитать складскую операцию" }, { status: 400 });
  }
  const parsed = parseWarehouseMutation(payload);
  if (!parsed.success) return noStoreJson({ error: parsed.error }, { status: 400 });

  const db = getDb();
  const actor = staffAuditIdentity(session);
  try {
    await ensureWarehouseSchema(db);
  } catch (error) {
    return ownerRouteFailure("owner/warehouse", request, error, "Склад не подготовился — операция не проведена.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
  const writeAudit = (tx: typeof db, itemId: number, action: string, details: Record<string, unknown>) =>
    audit(actor.actorType, actor.actorId, action, "warehouse_item", itemId, details, tx);

  try {
    const mutation = parsed.data;
    if (mutation.action === "delete") {
      // Удалить карточку — только владелец: менеджер снимает с продажи.
      if (session.role !== "owner") return noStoreJson({ error: "Удалить позицию может только владелец — менеджер может снять её с продажи" }, { status: 403 });
      const removed = await deleteWarehouseItem(db, mutation.itemId, writeAudit);
      return noStoreJson({ removed });
    }
    if (mutation.action === "create") {
      const item = await createWarehouseItem(db, mutation, writeAudit);
      return noStoreJson({ item }, { status: 201 });
    }
    if (mutation.action === "receipt") {
      const item = await receiveWarehouseStock(db, mutation.itemId, mutation.quantity, mutation.reference, mutation.note, writeAudit);
      return noStoreJson({ item });
    }
    if (mutation.action === "sale") {
      const item = await sellWarehouseStock(db, mutation.itemId, mutation.quantity, mutation.reference, mutation.note, writeAudit);
      return noStoreJson({ item });
    }
    if (mutation.action === "adjust") {
      const item = await adjustWarehouseStock(db, mutation.itemId, mutation.quantity, mutation.reference, mutation.note, writeAudit);
      return noStoreJson({ item });
    }
    if (mutation.action === "price") {
      const item = await setWarehousePrice(db, mutation.itemId, mutation.salePriceTiyn, writeAudit);
      return noStoreJson({ item });
    }
    const item = await setWarehouseAvailability(db, mutation.itemId, mutation.available, writeAudit);
    return noStoreJson({ item });
  } catch (error) {
    if (error instanceof DuplicateWarehouseSkuError || isUniqueConstraint(error)) {
      return noStoreJson({ error: "Товар с таким SKU уже есть на складе" }, { status: 409 });
    }
    if (error instanceof WarehouseItemNotFoundError) return noStoreJson({ error: "Товар больше не найден — обновите страницу" }, { status: 404 });
    if (error instanceof WarehouseItemInUseError) return noStoreJson({ error: "Эту позицию уже продавали — удалить её нельзя (на неё ссылаются чеки и заказы). Снимите её с продажи" }, { status: 409 });
    if (error instanceof WarehouseUnavailableError) return noStoreJson({ error: "Товар снят с продажи. Сначала включите отметку «в наличии»" }, { status: 409 });
    if (error instanceof WarehouseInsufficientQuantityError) return noStoreJson({ error: "Недостаточно остатка для этой операции" }, { status: 409 });
    // На роли базы стоят lock_timeout 3 с и statement_timeout 15 с, а isBusy
    // знал только про SQLITE_BUSY и взаимоблокировки. Из-за этого самый частый
    // конкурентный отказ — «кто-то держит ту же строку» — приходил владельцу
    // как 500 «Операция не проведена», хотя нужно было просто нажать ещё раз.
    const database = describeDatabaseError(error);
    if (isBusy(error) || database || error instanceof DatabaseUnavailableError) {
      return noStoreJson({
        error: database
          ?? (error instanceof DatabaseUnavailableError ? error.message : "Склад обновляется другой операцией — повторите действие"),
      }, {
        status: 503,
        headers: { "Retry-After": "1" },
      });
    }
    return ownerRouteFailure("owner/warehouse", request, error, "Операция не проведена — остаток не изменён.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}
