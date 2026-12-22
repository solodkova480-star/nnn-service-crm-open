import { getDb } from "@/lib/db";
import { recentCustomerCards, searchCustomerCards } from "@/lib/customer-search.server";
import { isCronRequest } from "@/lib/cron-auth";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Последнее, что записала база: заказы, клиенты, машины, платежи, смены.
 *
 * «Создали заказ — клиента нет ни в очереди, ни в базе»: чтобы не гадать, тут
 * видно, что на самом деле легло в таблицы и в каком виде — с каким телефоном
 * завелась карточка, не помечена ли она объединённой, есть ли у заказа
 * механик и платёж. Только чтение. Владелец или Bearer CRON_SECRET.
 */
export async function GET(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  const limit = Math.max(1, Math.min(50, Number(new URL(request.url).searchParams.get("limit") ?? 10) || 10));
  try {
    const jobs = await db.prepare(`SELECT j.id, j.code, j.status, j.created_at AS createdAt, j.completed_at AS completedAt,
        j.customer_id AS customerId, j.vehicle_id AS vehicleId, j.mechanic_id AS mechanicId, j.payment_id AS paymentId,
        j.service_scope AS serviceScope, c.name AS customerName, c.phone, c.merged_into_id AS mergedIntoId,
        v.plate, v.identifier_key AS identifierKey, v.make, v.model
      FROM service_jobs j
      LEFT JOIN customers c ON c.id = j.customer_id
      LEFT JOIN vehicles v ON v.id = j.vehicle_id
      ORDER BY j.id DESC LIMIT ?`).all(limit).catch((error) => ({ error: String(error) }));
    const customers = await db.prepare(`SELECT id, name, phone, phone_key AS phoneKey, created_at AS createdAt,
        merged_into_id AS mergedIntoId, workshop_id AS workshopId FROM customers ORDER BY id DESC LIMIT ?`)
      .all(limit).catch((error) => ({ error: String(error) }));
    const vehicles = await db.prepare(`SELECT id, customer_id AS customerId, plate, identifier_key AS identifierKey,
        make, model, created_at AS createdAt, released_at AS releasedAt FROM vehicles ORDER BY id DESC LIMIT ?`)
      .all(limit).catch((error) => ({ error: String(error) }));
    const payments = await db.prepare(`SELECT id, customer_id AS customerId, amount_tiyn AS amountTiyn, status,
        payment_method AS paymentMethod, created_at AS createdAt FROM manager_payments ORDER BY id DESC LIMIT ?`)
      .all(limit).catch((error) => ({ error: String(error) }));
    const shifts = await db.prepare(`SELECT id, mechanic_id AS mechanicId, started_at AS startedAt, ended_at AS endedAt,
        closed_jobs AS closedJobs, note FROM mechanic_shifts ORDER BY id DESC LIMIT ?`)
      .all(limit).catch((error) => ({ error: String(error) }));
    const audits = await db.prepare(`SELECT id, actor_type AS actorType, action, entity_type AS entityType,
        entity_id AS entityId, created_at AS createdAt FROM audit_events ORDER BY id DESC LIMIT ?`)
      .all(limit).catch((error) => ({ error: String(error) }));
    // То же, что видит стойка: очередь заданий и раздел «Клиенты».
    const queue = await db.prepare(`SELECT j.id, j.code, j.status, j.created_at AS createdAt, j.mechanic_id AS mechanicId,
        c.name AS customerName, v.plate FROM service_jobs j
        LEFT JOIN customers c ON c.id = j.customer_id
        LEFT JOIN vehicles v ON v.id = j.vehicle_id
        WHERE j.status IN ('ready','in_progress') ORDER BY j.id DESC LIMIT 20`)
      .all().catch((error) => ({ error: String(error) }));
    const query = new URL(request.url).searchParams.get("q") ?? "";
    const clients = query
      ? await searchCustomerCards(db, query, 10).then((rows) => ({ query, rows })).catch((error) => ({ query, error: String(error) }))
      : await recentCustomerCards(db, 10).then((rows) => ({ rows })).catch((error) => ({ error: String(error) }));
    // ?oil=<часть названия> — всё про это масло: позиции каталога, тара,
    // движения и продажи. «Приняли дважды», «списалось, а долга нет»,
    // «не удаляется» — вопросы, на которые отвечает именно этот срез.
    const oil = (new URL(request.url).searchParams.get("oil") ?? "").trim();
    const oilInfo = oil
      ? await (async () => {
        const like = `%${oil.toLowerCase()}%`;
        const products = await db.prepare(`SELECT id, name, viscosity, approvals, category, price_per_liter_tiyn AS pricePerLiterTiyn
            FROM products WHERE lower(name) LIKE ? ORDER BY id`).all<{ id: number }>(like);
        const ids = products.map((row) => Number(row.id));
        if (!ids.length) return { query: oil, products: [] };
        const holes = ids.map(() => "?").join(",");
        const containers = await db.prepare(`SELECT id, product_id AS productId, code, kind, nominal_ml AS nominalMl,
            remaining_ml AS remainingMl, status, cost_per_liter_tiyn AS costPerLiterTiyn, opened_at AS openedAt
          FROM containers WHERE product_id IN (${holes}) ORDER BY id`).all(...ids);
        const movements = await db.prepare(`SELECT m.id, m.container_id AS containerId, m.type, m.delta_ml AS deltaMl,
            m.balance_after_ml AS balanceAfterMl, m.job_id AS jobId, m.order_id AS orderId, m.note, m.created_at AS createdAt
          FROM stock_movements m JOIN containers c ON c.id = m.container_id
          WHERE c.product_id IN (${holes}) ORDER BY m.id DESC LIMIT 40`).all(...ids);
        const sales = await db.prepare(`SELECT id, container_id AS containerId, volume_ml AS volumeMl, amount_tiyn AS amountTiyn,
            buyer_kind AS buyerKind, workshop_id AS workshopId, customer_id AS customerId, job_id AS jobId, paid,
            returned_at AS returnedAt, order_code AS orderCode, created_at AS createdAt
          FROM oil_sales WHERE product_id IN (${holes}) ORDER BY id DESC LIMIT 20`).all(...ids);
        return { query: oil, products, containers, movements, sales };
      })().catch((error) => ({ query: oil, error: String(error) }))
      : null;
    // ?storage=1 — вся тара склада с остатками: искать дубли прихода и
    // «пропавшие» канистры удобнее одним списком, чем по одной позиции.
    const storage = new URL(request.url).searchParams.get("storage") === "1"
      ? await db.prepare(`SELECT c.id, c.code, c.kind, c.nominal_ml AS nominalMl, c.remaining_ml AS remainingMl,
          c.status, c.cost_per_liter_tiyn AS costPerLiterTiyn, c.opened_at AS openedAt, p.name AS productName,
          (SELECT MIN(m.created_at) FROM stock_movements m WHERE m.container_id = c.id) AS receivedAt,
          (SELECT COUNT(*) FROM stock_movements m WHERE m.container_id = c.id) AS movements
        FROM containers c JOIN products p ON p.id = c.product_id
        ORDER BY c.id DESC LIMIT 200`).all().catch((error) => ({ error: String(error) }))
      : null;
    // ?sales=1 — последние продажи масла и деталей как есть: «списалось, а
    // долга нет» проверяется только сверкой движения склада с этими строками.
    const sales = new URL(request.url).searchParams.get("sales") === "1"
      ? {
        oil: await db.prepare(`SELECT s.id, s.container_id AS containerId, s.product_id AS productId, p.name AS productName,
            s.volume_ml AS volumeMl, s.amount_tiyn AS amountTiyn, s.buyer_kind AS buyerKind, s.workshop_id AS workshopId,
            s.paid, s.returned_at AS returnedAt, s.order_code AS orderCode, s.sold_by AS soldBy, s.note, s.created_at AS createdAt
          FROM oil_sales s LEFT JOIN products p ON p.id = s.product_id ORDER BY s.id DESC LIMIT 20`)
          .all().catch((error) => ({ error: String(error) })),
        parts: await db.prepare(`SELECT id, item_id AS itemId, quantity, amount_tiyn AS amountTiyn, buyer_kind AS buyerKind,
            workshop_id AS workshopId, paid, returned_at AS returnedAt, order_code AS orderCode, created_at AS createdAt
          FROM storage_part_sales ORDER BY id DESC LIMIT 20`).all().catch((error) => ({ error: String(error) })),
        buyers: await db.prepare("SELECT id, name, active, markup_percent AS markupPercent FROM wholesale_buyers ORDER BY id")
          .all().catch((error) => ({ error: String(error) })),
      }
      : null;
    return Response.json({ jobs, customers, vehicles, payments, shifts, audits, queue, clients, oil: oilInfo, storage, sales });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось прочитать" }, { status: 500 });
  }
}
