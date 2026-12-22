import { audit, getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { ensureMobileSchema } from "@/lib/mobile-auth.server";
import { ensureBookingsSchema } from "@/lib/bookings.server";
import { ensureNotificationsSchema } from "@/lib/client-notifications.server";
import { ensureCustomerMergeSchema, MERGE_TABLES, presentMergeTables } from "@/lib/customer-merge.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { z } from "zod";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: иначе
// платформа обрывает маршрут раньше понятного ответа.
export const maxDuration = 30;

type CustomerRow = { id: number; name: string; phone: string; vehicles: number };
type DuplicateGroup = { reason: string; customers: CustomerRow[] };

/**
 * Настоящие дубли клиентов.
 *
 * Прежние правила искали не то. «Одинаковый телефон» сработать физически не
 * мог: номер уникален, а приёмка сама склеивает карточки по последним цифрам.
 * Зато второе правило выкатывало владельцу однофамильцев с разными телефонами
 * и разными машинами — семь Ахметовых, ни одного дубля. Владелец либо
 * переставал открывать отчёт, либо один раз объединял двух разных людей.
 *
 * Настоящий дубль в этом бизнесе выглядит иначе: машину оформили на телефон
 * мужа, а человек зарегистрировался в приложении со своего второго номера. Это
 * видно по общему ИИН, по одной и той же машине и по одному техпаспорту —
 * такие признаки и ищем.
 */
async function collectDuplicates(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const db = getDb();
  await ensureMobileSchema(db);
  await ensureCustomerMergeSchema(db);

  // Группировку считает база, а не приложение. Раньше сюда целиком выгружались
  // клиенты, машины и проверки техпаспортов — десятки тысяч строк с именами и
  // телефонами ради полутора совпадений. Теперь каждое правило возвращает
  // только группы из двух и более карточек, а данные клиентов подтягиваются
  // вторым запросом и только по тем, кто в группы попал.
  const aggregateIds = (column: string) => db.dialect === "postgres"
    ? `string_agg(DISTINCT ${column}::text, ',')`
    : `group_concat(DISTINCT ${column})`;
  const readGroups = async (query: string) => (await db.prepare(query).all<{ ids: string }>())
    .map((row) => String(row.ids ?? "").split(",").map(Number).filter((id) => Number.isFinite(id) && id > 0));

  // Один человек с двумя карточками: аккаунт приложения заведён на тот же ИИН.
  const iinGroups = await readGroups(`SELECT ${aggregateIds("customer_id")} AS ids FROM client_accounts
    WHERE customer_id IS NOT NULL AND iin <> '' GROUP BY iin HAVING COUNT(DISTINCT customer_id) > 1`);

  // Одна машина числится за двумя карточками: госномер или VIN совпадают.
  const plateGroups = await readGroups(`SELECT ${aggregateIds("customer_id")} AS ids FROM vehicles
    WHERE plate <> '' AND customer_id IS NOT NULL
    GROUP BY replace(replace(upper(plate), ' ', ''), '-', '')
    HAVING COUNT(DISTINCT customer_id) > 1`);

  // Один техпаспорт предъявлен под разными карточками.
  const documentGroups = await readGroups(`SELECT ${aggregateIds("customer_id")} AS ids FROM vehicle_document_checks
    WHERE file_sha256 <> '' AND customer_id IS NOT NULL
    GROUP BY file_sha256 HAVING COUNT(DISTINCT customer_id) > 1`);

  const candidateIds = [...new Set([...iinGroups, ...plateGroups, ...documentGroups].flat())];
  const byId = new Map<number, CustomerRow>();
  if (candidateIds.length) {
    const placeholders = candidateIds.map(() => "?").join(",");
    const customers = await db.prepare(`SELECT c.id, c.name, c.phone,
        (SELECT COUNT(*) FROM vehicles v WHERE v.customer_id = c.id) AS vehicles
      FROM customers c WHERE c.id IN (${placeholders})
        AND c.phone <> '+70000000000' AND c.merged_into_id IS NULL ORDER BY c.id`).all<CustomerRow>(...candidateIds);
    for (const customer of customers) byId.set(Number(customer.id), customer);
  }

  const groups: DuplicateGroup[] = [];
  const seen = new Set<string>();
  const push = (reason: string, ids: number[]) => {
    const unique = [...new Set(ids)].filter((id) => byId.has(id));
    if (unique.length < 2) return;
    const key = `${reason}:${unique.sort((left, right) => left - right).join("-")}`;
    if (seen.has(key)) return;
    seen.add(key);
    groups.push({ reason, customers: unique.map((id) => byId.get(id)!) });
  };

  for (const ids of iinGroups) push("один ИИН в приложении", ids);
  for (const ids of plateGroups) push("одна машина на двух карточках", ids);
  for (const ids of documentGroups) push("один техпаспорт", ids);

  return Response.json({ duplicates: groups });
}

/** Отказ базы словами: отчёт по дублям читает её пятью запросами подряд. */
export async function GET(request: Request) {
  try {
    return await collectDuplicates(request);
  } catch (error) {
    return ownerRouteFailure("owner/duplicates", request, error, "Дубли не проверились — сбой на стороне сервиса.");
  }
}

const mergeSchema = z.object({
  keepId: z.number().int().positive(),
  mergeId: z.number().int().positive(),
  /** Слияние людей с разными ИИН — только с явным подтверждением владельца. */
  confirmDifferentIin: z.boolean().default(false),
});

/**
 * Слияние: всё с mergeId переезжает на keepId, карточка помечается
 * объединённой. Перед переносом собирается снимок перенесённых строк — по нему
 * слияние можно откатить.
 */
export async function POST(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const parsed = mergeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || parsed.data.keepId === parsed.data.mergeId) return Response.json({ error: "Укажите двух разных клиентов" }, { status: 400 });
  const { keepId, mergeId, confirmDifferentIin } = parsed.data;
  const db = getDb();
  // Все затрагиваемые таблицы должны существовать ДО транзакции: на Postgres
  // ошибка внутри транзакции отменяет её целиком, и `.catch()` на отдельном
  // запросе не спасает — следующий запрос всё равно упадёт.
  await ensureMobileSchema(db);
  await ensureBookingsSchema(db);
  await ensureNotificationsSchema(db);
  await ensureCustomerMergeSchema(db);
  const tables = await presentMergeTables(db);
  try {
    const result = await db.transaction(async (tx) => {
      const keep = await tx.prepare("SELECT id, name FROM customers WHERE id = ?").get<{ id: number; name: string }>(keepId);
      const merge = await tx.prepare("SELECT id, name, merged_into_id AS mergedIntoId FROM customers WHERE id = ?")
        .get<{ id: number; name: string; mergedIntoId: number | null }>(mergeId);
      if (!keep || !merge) throw new Error("Клиент не найден");
      if (merge.mergedIntoId) throw new Error("Эта карточка уже объединена с другой");

      // Разные ИИН — это, скорее всего, разные люди. Объединять их можно
      // только осознанно: иначе посторонний получает в приложении чужую
      // машину со всей историей и VIN.
      const accounts = await tx.prepare(`SELECT customer_id AS customerId, iin FROM client_accounts
        WHERE customer_id IN (?, ?)`).all<{ customerId: number; iin: string }>(keepId, mergeId);
      const iins = [...new Set(accounts.map((account) => account.iin).filter(Boolean))];
      if (iins.length > 1 && !confirmDifferentIin) {
        throw new Error(`У карточек разные ИИН (${iins.join(", ")}) — это разные люди. Подтвердите слияние явно, если уверены.`);
      }

      // Снимок: что именно переехало. Без него откат невозможен — после
      // переноса уже не отличить «его» записи от тех, что и так были у keepId.
      const snapshot: Record<string, number[]> = {};
      for (const table of tables) {
        const rows = await tx.prepare(`SELECT id FROM ${table} WHERE customer_id = ?`).all<{ id: number }>(mergeId);
        snapshot[table] = rows.map((row) => Number(row.id));
        if (rows.length) await tx.prepare(`UPDATE ${table} SET customer_id = ? WHERE customer_id = ?`).run(keepId, mergeId);
      }
      await tx.prepare("UPDATE customers SET merged_into_id = ? WHERE id = ?").run(keepId, mergeId);
      // Отметка «через какое СТО пришёл» переезжает на выжившую карточку, если у той её не было.
      await tx.prepare("UPDATE customers SET workshop_id = COALESCE(workshop_id, (SELECT workshop_id FROM customers WHERE id = ?)) WHERE id = ?").run(mergeId, keepId).catch(() => undefined);
      await audit("owner", 1, "customers_merged", "customer", keepId, {
        mergedId: mergeId, mergedName: merge.name, keepName: keep.name, snapshot, differentIin: iins.length > 1,
      }, tx);
      return { snapshot, keepName: keep.name, mergedName: merge.name };
    });
    const moved = Object.fromEntries(Object.entries(result.snapshot).map(([table, ids]) => [table, ids.length]));
    return Response.json({ merged: true, moved, keepName: result.keepName, mergedName: result.mergedName });
  } catch (error) {
    // Отказ по делу («карточка уже объединена») написан нами по-русски и
    // остаётся 409. Английский текст драйвера владельцу ничего не объясняет:
    // такое уходит в журнал, а слияние честно помечается несостоявшимся.
    if (error instanceof Error && /[А-Яа-яЁё]/.test(error.message)) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return ownerRouteFailure("owner/duplicates", request, error, "Карточки не объединены — ничего не перенесено.", { retryAfter: "1" });
  }
}

const undoSchema = z.object({ mergeId: z.number().int().positive() });

/**
 * Откат слияния: записи возвращаются по снимку из журнала, карточка снова
 * становится самостоятельной. Нужен ровно для того случая, когда объединили
 * двух разных людей и это заметили не сразу.
 */
export async function DELETE(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const parsed = undoSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите карточку, слияние которой нужно откатить" }, { status: 400 });
  const { mergeId } = parsed.data;
  const db = getDb();
  await ensureCustomerMergeSchema(db);
  try {
    const restored = await db.transaction(async (tx) => {
      const merged = await tx.prepare("SELECT id, name, merged_into_id AS mergedIntoId FROM customers WHERE id = ?")
        .get<{ id: number; name: string; mergedIntoId: number | null }>(mergeId);
      if (!merged) throw new Error("Карточка не найдена");
      if (!merged.mergedIntoId) throw new Error("Эта карточка ни с кем не объединена");

      const event = await tx.prepare(`SELECT details FROM audit_events
        WHERE action = 'customers_merged' AND entity_type = 'customer' ORDER BY id DESC`).all<{ details: string }>();
      const record = event.map((row) => {
        try { return JSON.parse(row.details) as { mergedId?: number; snapshot?: Record<string, number[]> }; } catch { return null; }
      }).find((details) => Number(details?.mergedId) === mergeId);
      if (!record?.snapshot) throw new Error("Снимок слияния не найден — откат невозможен");

      const counts: Record<string, number> = {};
      const restorable = await presentMergeTables(tx).catch(() => [...MERGE_TABLES]);
      for (const table of restorable) {
        const ids = record.snapshot[table] ?? [];
        if (!ids.length) { counts[table] = 0; continue; }
        const placeholders = ids.map(() => "?").join(",");
        const result = await tx.prepare(`UPDATE ${table} SET customer_id = ? WHERE id IN (${placeholders})`)
          .run(mergeId, ...ids);
        counts[table] = Number(result.changes ?? 0);
      }
      await tx.prepare("UPDATE customers SET merged_into_id = NULL WHERE id = ?").run(mergeId);
      await audit("owner", 1, "customers_merge_undone", "customer", mergeId, { counts, name: merged.name }, tx);
      return counts;
    });
    return Response.json({ restored: true, moved: restored });
  } catch (error) {
    if (error instanceof Error && /[А-Яа-яЁё]/.test(error.message)) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return ownerRouteFailure("owner/duplicates", request, error, "Слияние не откатилось — карточки остались объединёнными.", { retryAfter: "1" });
  }
}
