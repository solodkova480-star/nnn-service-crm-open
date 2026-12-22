import { audit, getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { containerReservationSql } from "@/lib/stock-reservation";
import { ensureStockNoteSchema } from "@/lib/stock-note.server";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { z } from "zod";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: иначе
// платформа обрывает маршрут раньше, чем сервер успевает ответить словами.
export const maxDuration = 30;

/**
 * База отклонила запись по своим ограничениям — то есть операция противоречит
 * состоянию бочки. Проверять просто наличие кода нельзя: код есть у любой
 * ошибки драйвера и вообще у большинства ошибок Node, и под объяснение «не
 * сходится остаток» попадали отсутствующая таблица, нехватка прав и обрыв
 * соединения — с уверенным и заведомо ложным текстом.
 */
const CONSTRAINT_CODES = new Set([
  "23514", "23505", "23503", // postgres: check, unique, foreign key
  "SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT_CHECK", "SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_FOREIGNKEY",
]);

function isConstraintViolation(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error
    && typeof (error as { code?: unknown }).code === "string"
    && CONSTRAINT_CODES.has((error as { code: string }).code));
}

/**
 * Операции владельца с бочкой: списание, инвентаризация, карантин, розница.
 *
 * До сих пор масло могло только приходить и уходить в работу. Пролили при
 * перекачке, бочка потекла, часть продали клиенту в канистру, при пересчёте
 * оказалось меньше книжного остатка, завели бочку с опечаткой в объёме — всё
 * это в системе никак не отражалось. Книжный остаток расходился с физическим,
 * и обнаружить это было невозможно: расхождение просто не с чем сравнить.
 *
 * Типы движений уже были в схеме ('loss', 'adjustment', 'retail') — не было
 * способа их создать. Остаток всегда меняется вместе с записью в журнал,
 * поэтому сумма движений сходится с остатком по определению.
 */
const schema = z.object({
  containerId: z.number().int().positive(),
  action: z.enum(["loss", "adjustment", "retail", "status", "delete", "price"]),
  /** Для 'price' — цена клиенту за литр, ₸; 0 — снять ручную цену и считать по наценке. */
  salePricePerLiterKzt: z.number().min(0).max(1_000_000).optional(),
  /** Для 'loss' и 'retail' — сколько ушло; для 'adjustment' — фактический остаток по пересчёту. */
  volumeMl: z.number().int().min(0).max(5_000_000).optional(),
  status: z.enum(["open", "sealed", "quarantine", "empty"]).optional(),
  reason: z.string().trim().min(5).max(300),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Укажите бочку, операцию и причину (не короче 5 символов)" }, { status: 400 });
  }
  const { containerId, action, volumeMl, status, reason, salePricePerLiterKzt } = parsed.data;
  const actor = staffAuditIdentity(session);
  const db = getDb();

  try {
    // Подготовка схемы тоже ходит в базу, поэтому стоит внутри: раньше её
    // сбой уходил наружу мимо обработчика и владелец видел пустой 500.
    await ensureStockNoteSchema(db);
    const result = await db.transaction(async (tx) => {
      const container = await tx.prepare(`SELECT c.id, c.code, c.remaining_ml AS remainingMl, c.nominal_ml AS nominalMl,
          c.status, p.name AS productName, p.viscosity,
          ${containerReservationSql(tx, "c")} AS reservedMl
        FROM containers c JOIN products p ON p.id = c.product_id WHERE c.id = ? FOR UPDATE`)
        .get<{ id: number; code: string; remainingMl: number; nominalMl: number; status: string; productName: string; viscosity: string; reservedMl: number }>(containerId);
      if (!container) throw new Error("Бочка не найдена");
      const remainingMl = Number(container.remainingMl);
      const reservedMl = Number(container.reservedMl ?? 0);

      // Удаление — для тары, заведённой по ошибке или для теста. Бочка, из
      // которой реально лили клиентам или продавали, удалению не подлежит:
      // за ней история работ и деньги, ей место в «пустая» с причиной.
      // Только владелец: менеджер списывает и переводит в карантин, но
      // убирать следы со склада — не его решение.
      if (action === "delete") {
        if (session.role !== "owner") throw new Error("Удалить тару со склада может только владелец — менеджеру доступны списание и карантин");
        // Таблицы могло не оказаться на базе, куда обновление ещё не доехало
        // (oil_sales) — тогда по ней и считать нечего; prepare у SQLite падает
        // синхронно, поэтому ловим всё, а не только promise.
        const count = async (sql: string) => {
          try { return Number((await tx.prepare(sql).get<{ total: number }>(containerId))?.total ?? 0); } catch { return 0; }
        };
        const jobs = await count("SELECT COUNT(*) AS total FROM service_job_items WHERE container_id = ?");
        const orders = await count("SELECT COUNT(*) AS total FROM orders WHERE container_id = ?");
        // Возвращённая продажа историей не считается: масло вернулось в ту же
        // тару, денег по ней нет. Приняли партию дважды, продали лишнее,
        // оформили возврат — после этого ошибочную тару надо просто убрать,
        // а раньше склад держал её вечно и владелец не мог навести порядок.
        const sales = await count("SELECT COUNT(*) AS total FROM oil_sales WHERE container_id = ? AND returned_at IS NULL");
        const returnedSales = await count("SELECT COUNT(*) AS total FROM oil_sales WHERE container_id = ? AND returned_at IS NOT NULL");
        const consumed = await count("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ? AND type IN ('service', 'retail')");
        // Пересчёты и списания — тоже история: удаление стирало бы их вместе с
        // тарой, и недостача пропадала из журнала без следа. Движения возврата
        // (приход с пометкой) считаются вместе со своей продажей.
        const returnedMovements = await count("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ? AND type = 'adjustment' AND note LIKE 'Возврат продажи%'");
        const adjusted = Math.max(0, await count("SELECT COUNT(*) AS total FROM stock_movements WHERE container_id = ? AND type IN ('loss', 'adjustment')") - returnedMovements);
        // Списания и продажи, которые вернули, друг друга гасят: считаем только живые.
        const liveConsumed = Math.max(0, consumed - returnedSales);
        if (jobs || orders || sales || liveConsumed || adjusted) {
          throw new Error(`По ${container.code} уже есть история (работ ${jobs + orders}, продаж ${sales}, списаний ${liveConsumed}, пересчётов ${adjusted}) — удалить нельзя.${sales ? " Оформите возврат этих продаж в журнале дня — после возврата тару можно будет удалить." : ""} Либо переведите тару в состояние «пустая» с причиной: остаток спишется, история останется.`);
        }
        if (reservedMl > 0) throw new Error("На бочке висят открытые работы — закройте или отмените их, потом удаляйте");
        // Возвращённые продажи уходят вместе с тарой: они уже ничего не значат
        // ни для кассы, ни для долга СТО, а внешний ключ держал бы удаление.
        if (returnedSales) await tx.prepare("DELETE FROM oil_sales WHERE container_id = ? AND returned_at IS NOT NULL").run(containerId).catch(() => undefined);
        await tx.prepare("DELETE FROM stock_movements WHERE container_id = ?").run(containerId);
        await tx.prepare("DELETE FROM containers WHERE id = ?").run(containerId);
        await audit(actor.actorType, actor.actorId, "container_deleted", "container", containerId, {
          code: container.code, product: `${container.productName} ${container.viscosity}`, remainingMl, reason, returnedSales,
        }, tx);
        return { code: container.code, action, deleted: true };
      }

      // Ценник на конкретной таре: назвали при приходе неверно, договорились
      // с поставщиком о другой партии — правится здесь, а не в каталоге.
      if (action === "price") {
        if (salePricePerLiterKzt === undefined) throw new Error("Укажите цену клиенту за литр (0 — считать по наценке)");
        const nextTiyn = salePricePerLiterKzt > 0 ? Math.round(salePricePerLiterKzt * 100) : null;
        await tx.prepare("UPDATE containers SET sale_price_per_liter_tiyn = ? WHERE id = ?").run(nextTiyn, containerId);
        await audit(actor.actorType, actor.actorId, "container_price_set", "container", containerId, {
          code: container.code, salePricePerLiterTiyn: nextTiyn, reason,
        }, tx);
        return { code: container.code, action, salePricePerLiterTiyn: nextTiyn };
      }

      if (action === "status") {
        if (!status) throw new Error("Укажите новый статус бочки");
        if (status === container.status) throw new Error("Бочка уже в этом статусе");
        // Из-под открытых работ бочку не убрать: механик уже идёт к ней.
        // «Пустая» здесь наравне с карантином: она обнуляет остаток, а значит
        // забирает то же самое масло, что обещано открытым работам.
        if ((status === "quarantine" || status === "empty") && reservedMl > 0) {
          throw new Error(`На бочке висит ${(reservedMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л по открытым работам — закройте или отмените их`);
        }
        // Статус — не подпись, а состояние бочки, и база это проверяет.
        // Раньше UPDATE шёл без единой сверки с остатком: владелец выбирал
        // предложенное же системой «empty» на початой бочке и получал в
        // панели английский текст нарушенного ограничения вместо объяснения.
        if (status === "sealed" && remainingMl !== Number(container.nominalMl)) {
          throw new Error(`Запечатанной считается только непочатая бочка, а в этой ${(remainingMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л из ${(Number(container.nominalMl) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л`);
        }
        // Пустая бочка обязана быть пустой и по остатку. Обнуляем не молча:
        // масло уходит тем же движением, что и любая другая недостача, иначе
        // оно просто исчезло бы из журнала.
        const writtenOffMl = status === "empty" ? remainingMl : 0;
        if (writtenOffMl > 0) {
          await tx.prepare(`INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, note)
            VALUES (?, 'adjustment', ?, 0, ?)`).run(containerId, -writtenOffMl, reason);
        }
        const balanceMl = status === "empty" ? 0 : remainingMl;
        // Запечатанная — это ещё и «ни разу не вскрытая»: без сброса даты
        // вскрытия проверка согласованности всё равно не пропустит запись.
        await tx.prepare(`UPDATE containers SET status = ?, remaining_ml = ?,
            opened_at = ${status === "sealed" ? "NULL" : "opened_at"} WHERE id = ?`)
          .run(status, balanceMl, containerId);
        await audit(actor.actorType, actor.actorId, "container_status_changed", "container", containerId, {
          code: container.code, from: container.status, to: status, reason, writtenOffMl,
        }, tx);
        return { code: container.code, action, from: container.status, to: status, balanceMl };
      }

      // Инвентаризация задаёт фактический остаток, остальные операции — сколько ушло.
      const nextRemainingMl = action === "adjustment" ? (volumeMl ?? remainingMl) : remainingMl - (volumeMl ?? 0);
      if (volumeMl === undefined) throw new Error("Укажите объём");
      if (action !== "adjustment" && volumeMl <= 0) throw new Error("Объём должен быть больше нуля");
      if (nextRemainingMl < 0) throw new Error(`В бочке всего ${(remainingMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л`);
      if (nextRemainingMl > Number(container.nominalMl)) throw new Error("Остаток не может превышать объём бочки");
      // Нельзя списать масло, обещанное открытым работам: механик приедет к
      // пустой бочке и не закроет заказ.
      if (nextRemainingMl < reservedMl) {
        throw new Error(`Под открытые работы зарезервировано ${(reservedMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л — столько списать нельзя`);
      }

      const deltaMl = nextRemainingMl - remainingMl;
      // Пересчёт сошёлся с учётом — это нормальный исход инвентаризации, а не
      // ошибка. Движение с нулевой дельтой база не принимает, и вместо «всё
      // сошлось» владелец получал текст нарушенного ограничения. Бочку тоже не
      // трогаем: прежний UPDATE распечатал бы запечатанную бочку и проставил ей
      // время вскрытия, которого не было, — после чего она ушла бы в выдачу
      // первой. Менять нечего: остаток уже равен пересчитанному.
      if (deltaMl === 0) {
        await audit(actor.actorType, actor.actorId, `container_${action}`, "container", containerId, {
          code: container.code, product: `${container.productName} ${container.viscosity}`,
          fromMl: remainingMl, toMl: nextRemainingMl, deltaMl: 0, reason, matched: true,
        }, tx);
        return { code: container.code, action, fromMl: remainingMl, balanceMl: nextRemainingMl, deltaMl: 0, matched: true };
      }
      await tx.prepare(`UPDATE containers SET remaining_ml = ?,
          status = CASE WHEN ? = 0 THEN 'empty' WHEN status IN ('sealed', 'empty') THEN 'open' ELSE status END,
          opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP)
        WHERE id = ?`).run(nextRemainingMl, nextRemainingMl, containerId);
      await tx.prepare(`INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, note)
        VALUES (?, ?, ?, ?, ?)`).run(containerId, action, deltaMl, nextRemainingMl, reason);
      await audit(actor.actorType, actor.actorId, `container_${action}`, "container", containerId, {
        code: container.code, product: `${container.productName} ${container.viscosity}`,
        fromMl: remainingMl, toMl: nextRemainingMl, deltaMl, reason,
      }, tx);
      return { code: container.code, action, fromMl: remainingMl, balanceMl: nextRemainingMl, deltaMl };
    });
    return Response.json({ done: true, ...result });
  } catch (error) {
    // Наши проверки написаны словами и объясняют, что делать; у отказов базы
    // есть код, а текст рассчитан на разработчика. Раньше наружу уходило и то,
    // и другое одинаково, и владелец читал в панели «violates check
    // constraint», из чего следовал единственный вывод: кнопка сломана.
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    if (isConstraintViolation(error)) {
      console.error("[owner/containers] операция отклонена базой", error);
      return Response.json({ error: "Операция не прошла: она противоречит состоянию бочки. Обновите страницу и проверьте остаток" }, { status: 409 });
    }
    // Наши собственные отказы написаны по-русски — они и остаются 409. Всё
    // остальное (английский текст платформы, TypeError) — поломка сервиса, а не
    // действие владельца: 500 и запись в журнал.
    if (error instanceof Error && /[А-Яа-яЁё]/.test(error.message)) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return ownerRouteFailure("owner/containers", request, error, "Операция не проведена — остаток не изменён.", { retryAfter: "1" });
  }
}
