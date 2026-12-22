import { audit, getDb } from "@/lib/db";
import {
  MAX_CONTAINER_NOMINAL_ML,
  MIN_CONTAINER_NOMINAL_ML,
  DuplicateContainerCodeError,
  InventoryProductNotFoundError,
  parseInventoryReceipt,
  receiveInventoryContainer,
} from "@/lib/owner-inventory";
import { loadPricedOilCatalog, serviceOilMarkupPercent } from "@/lib/oil-catalog-pricing.server";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { ensureContainerCostSchema } from "@/lib/container-cost.server";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: без этой
// строки действует дефолт платформы (10-15 с), он ниже и бюджета базы, и её
// statement_timeout — понятный текст ошибки не успевал родиться, наружу шла
// служебная страница обрыва.
export const maxDuration = 30;

function noStoreJson(body: unknown, init?: ResponseInit) {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function isUniqueConstraint(error: unknown) {
  return Boolean(
    error
      && typeof error === "object"
      && "code" in error
      && typeof error.code === "string"
      && (error.code === "SQLITE_CONSTRAINT_UNIQUE" || error.code === "23505"),
  );
}

function isBusy(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error
    && (error.code === "SQLITE_BUSY" || error.code === "40001" || error.code === "40P01"));
}

export async function GET(request: Request) {
  if (!getStaffSession(request, ["owner"])) return staffUnauthorized();

  const db = getDb();
  try {
    // Каталог приезжает с посчитанной ценой клиенту: владелец задаёт наценку
    // прямо в списке, и видеть он должен закупку, наценку и то, что получится
    // в кассе, — иначе цену приходится считать в уме на 183 позициях.
    const products = await loadPricedOilCatalog(db);

    return noStoreJson({
      products,
      defaultMarkupPercent: await serviceOilMarkupPercent(db),
      limits: { minimumNominalMl: MIN_CONTAINER_NOMINAL_ML, maximumNominalMl: MAX_CONTAINER_NOMINAL_ML },
    });
  } catch (error) {
    // Раньше отказ базы на этом единственном запросе уходил наружу
    // необработанным, и владелец получал пустой 500: в списке «Масло из
    // каталога» — «Каталог не загрузился», без единого слова о причине и без
    // подсказки, что делать.
    return ownerRouteFailure("owner/inventory", request, error, "Каталог не загрузился — сбой на стороне сервиса.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return noStoreJson({ error: "Не удалось прочитать данные приёмки" }, { status: 400 });
  }

  const parsed = parseInventoryReceipt(payload);
  if (!parsed.success) return noStoreJson({ error: parsed.error }, { status: 400 });

  const db = getDb();
  const actor = staffAuditIdentity(session);

  try {
    await ensureContainerCostSchema(db);
    const container = await receiveInventoryContainer(db, parsed.data, async (tx, containerId, details) => {
      await audit(actor.actorType, actor.actorId, "inventory_container_received", "container", containerId, details, tx);
    });

    return noStoreJson({ container }, { status: 201 });
  } catch (error) {
    if (error instanceof DuplicateContainerCodeError || isUniqueConstraint(error)) {
      return noStoreJson({ error: `Бочка с кодом ${parsed.data.code} уже существует` }, { status: 409 });
    }
    if (error instanceof InventoryProductNotFoundError) {
      return noStoreJson({ error: "Выбранное масло больше не существует в каталоге — обновите страницу" }, { status: 400 });
    }
    // Таймаут блокировки (55P03) и таймаут запроса (57014) — самый частый вид
    // конкурентного отказа: на роли базы стоят lock_timeout 3 с и
    // statement_timeout 15 с. Раньше они пролетали мимо isBusy и падали в
    // общий 500 «Приёмка не проведена», хотя достаточно было нажать ещё раз.
    const database = describeDatabaseError(error);
    if (isBusy(error) || database || error instanceof DatabaseUnavailableError) {
      return noStoreJson({
        error: database
          ?? (error instanceof DatabaseUnavailableError ? error.message : "Склад сейчас обновляется другой операцией — повторите приёмку"),
      }, {
        status: 503,
        headers: { "Retry-After": "1" },
      });
    }
    return ownerRouteFailure("owner/inventory", request, error, "Приёмка не проведена — остаток и журнал не изменены.", {
      headers: { "Cache-Control": "no-store" },
    });
  }
}
