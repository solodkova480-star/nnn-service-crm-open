import { getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { csv } from "@/lib/csv";

export const runtime = "nodejs";
// Сколько живёт функция. Выгрузка — самый тяжёлый запрос кабинета: без этой
// строки платформа обрывала её на своём дефолте раньше, чем база успевала
// ответить хоть что-то.
export const maxDuration = 30;

/**
 * Выгрузка владельцу в CSV (Excel открывает напрямую: BOM + разделитель «;»).
 * kind = customers | vehicles | history | reminders | payments | refunds | oil-sales | ratings
 */

type Row = Record<string, unknown>;

/** Способ оплаты подписью, как на складе и в кассе владельца, а не кодом из базы. */
const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: "наличные", kaspi: "Kaspi", card: "карта", transfer: "перевод", other: "другое", writeoff: "долг списан",
};

function paymentMethodLabel(method: unknown): string {
  const code = String(method ?? "");
  return PAYMENT_METHOD_LABELS[code] ?? code;
}

async function exportCsv(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const kind = new URL(request.url).searchParams.get("kind") ?? "customers";
  const db = getDb();
  let headers: Array<[string, string]>;
  let rows: Row[];
  switch (kind) {
    case "customers":
      headers = [["id", "ID"], ["name", "Клиент"], ["phone", "Телефон"], ["source", "Источник"], ["vehicles", "Автомобилей"], ["lastVisit", "Последний визит"], ["createdAt", "Создан"]];
      // Машины и последний визит считаются один раз на всю таблицу, а не
      // заново для каждого клиента. Прежние подзапросы в списке колонок база
      // не умеет раскоррелировать: на каждого клиента она перебирала все
      // работы, и выгрузка дорожала квадратично от роста истории.
      // COALESCE обязателен: без пары в LEFT JOIN счётчик машин дал бы пустую
      // ячейку там, где раньше стоял ноль.
      // «Источник» — наш клиент или через какое СТО-партнёра пришёл; колонка
      // заводится на лету, без неё выгрузка идёт как раньше.
      const customersSql = (withWorkshop: boolean) => `SELECT c.id, c.name, c.phone, c.created_at AS createdAt,
          ${withWorkshop ? "CASE WHEN c.workshop_id IS NULL THEN 'наш' ELSE 'СТО: ' || COALESCE(w.name, '#' || c.workshop_id) END" : "'наш'"} AS source,
          COALESCE(v.cnt, 0) AS vehicles, j.lastVisit
        FROM customers c
        ${withWorkshop ? "LEFT JOIN wholesale_buyers w ON w.id = c.workshop_id" : ""}
        LEFT JOIN (SELECT customer_id, COUNT(*) AS cnt FROM vehicles GROUP BY customer_id) v
          ON v.customer_id = c.id
        LEFT JOIN (SELECT customer_id, MAX(completed_at) AS lastVisit FROM service_jobs
                   WHERE status = 'completed' GROUP BY customer_id) j
          ON j.customer_id = c.id
        ORDER BY c.id`;
      rows = await db.prepare(customersSql(true)).all().catch(() => db.prepare(customersSql(false)).all());
      break;
    case "vehicles":
      headers = [["id", "ID"], ["plate", "Госномер"], ["vin", "VIN"], ["make", "Марка"], ["model", "Модель"], ["year", "Год"], ["mileageKm", "Пробег, км"], ["estimatedDailyKm", "Км в день"], ["customerName", "Клиент"], ["phone", "Телефон"]];
      rows = await db.prepare(`SELECT v.id, v.plate, v.vin, v.make, v.model, v.year, v.mileage_km AS mileageKm, v.estimated_daily_km AS estimatedDailyKm,
          c.name AS customerName, c.phone
        FROM vehicles v JOIN customers c ON c.id = v.customer_id ORDER BY v.id`).all();
      break;
    case "history":
      headers = [["createdAt", "Дата"], ["jobCode", "Заказ"], ["plate", "Госномер"], ["make", "Марка"], ["model", "Модель"], ["customerName", "Клиент"], ["phone", "Телефон"], ["system", "Система"], ["productName", "Масло"], ["viscosity", "Вязкость"], ["volumeMl", "Залито, мл"], ["mileageKm", "Пробег"], ["nextServiceKm", "Следующая замена"], ["mechanicName", "Механик"]];
      rows = await db.prepare(`SELECT * FROM (
          SELECT jr.created_at AS createdAt, j.code AS jobCode, v.plate, v.make, v.model, c.name AS customerName, c.phone,
            CASE jr.system WHEN 'engine' THEN 'Двигатель' ELSE 'Коробка' END AS system,
            p.name AS productName, p.viscosity, jr.volume_ml AS volumeMl, jr.mileage_km AS mileageKm, jr.next_service_km AS nextServiceKm, e.name AS mechanicName
          FROM service_job_records jr
          JOIN service_jobs j ON j.id = jr.job_id JOIN vehicles v ON v.id = jr.vehicle_id JOIN customers c ON c.id = v.customer_id
          JOIN products p ON p.id = jr.product_id JOIN employees e ON e.id = jr.mechanic_id
          UNION ALL
          SELECT sr.created_at, o.code, v.plate, v.make, v.model, c.name, c.phone, 'Двигатель', p.name, p.viscosity, sr.volume_ml, sr.mileage_km, sr.next_service_km, e.name
          FROM service_records sr
          JOIN orders o ON o.id = sr.order_id JOIN vehicles v ON v.id = sr.vehicle_id JOIN customers c ON c.id = v.customer_id
          JOIN products p ON p.id = sr.product_id JOIN employees e ON e.id = sr.mechanic_id
        ) AS history ORDER BY createdAt DESC`).all();
      break;
    case "reminders":
      headers = [["scheduledAt", "Дата напоминания"], ["status", "Статус"], ["customerName", "Клиент"], ["phone", "Телефон"], ["plate", "Госномер"], ["make", "Марка"], ["model", "Модель"], ["system", "Система"], ["targetMileageKm", "Пробег замены"], ["sentAt", "Отправлено"]];
      rows = await db.prepare(`SELECT r.scheduled_at AS scheduledAt, r.status, c.name AS customerName, c.phone, v.plate, v.make, v.model,
          CASE r.system WHEN 'engine' THEN 'Двигатель' ELSE 'Коробка' END AS system, r.target_mileage_km AS targetMileageKm, r.sent_at AS sentAt
        FROM service_reminders r JOIN customers c ON c.id = r.customer_id JOIN vehicles v ON v.id = r.vehicle_id
        ORDER BY r.scheduled_at DESC`).all();
      break;
    // Деньги и обратная связь — то, чего в выгрузке не было: касса сводилась
    // только по экрану, а бухгалтеру нужен файл.
    case "payments":
      headers = [["createdAt", "Дата"], ["jobCode", "Заказ"], ["customerName", "Клиент"], ["phone", "Телефон"], ["amountKzt", "Сумма, ₸"], ["paymentMethod", "Способ"], ["status", "Статус"], ["reference", "Назначение"]];
      rows = await db.prepare(`SELECT mp.created_at AS createdAt, COALESCE(j.code, x.code, '') AS jobCode, c.name AS customerName, c.phone,
          mp.amount_tiyn / 100.0 AS amountKzt, mp.payment_method AS paymentMethod,
          CASE mp.status WHEN 'confirmed' THEN 'принят' WHEN 'cancelled' THEN 'сторнирован' ELSE mp.status END AS status, mp.reference
        FROM manager_payments mp JOIN customers c ON c.id = mp.customer_id
        LEFT JOIN service_jobs j ON j.payment_id = mp.id
        LEFT JOIN (SELECT sx.payment_id, MIN(sj.code) AS code FROM service_job_extras sx JOIN service_jobs sj ON sj.id = sx.job_id WHERE sx.payment_id IS NOT NULL GROUP BY sx.payment_id) x ON x.payment_id = mp.id
        ORDER BY mp.created_at DESC`).all().catch(() => db.prepare(`SELECT mp.created_at AS createdAt, COALESCE(j.code, '') AS jobCode, c.name AS customerName, c.phone,
          mp.amount_tiyn / 100.0 AS amountKzt, mp.payment_method AS paymentMethod, mp.status, mp.reference
        FROM manager_payments mp JOIN customers c ON c.id = mp.customer_id LEFT JOIN service_jobs j ON j.payment_id = mp.id ORDER BY mp.created_at DESC`).all());
      rows = rows.map((row) => ({ ...row, paymentMethod: paymentMethodLabel(row.paymentMethod) }));
      break;
    case "refunds":
      headers = [["createdAt", "Дата"], ["jobCode", "Заказ"], ["customerName", "Клиент"], ["phone", "Телефон"], ["amountKzt", "Возвращено, ₸"], ["method", "Способ"], ["reason", "Причина"], ["actor", "Кто выдал"]];
      rows = await db.prepare(`SELECT r.created_at AS createdAt, COALESCE(j.code, '') AS jobCode, c.name AS customerName, c.phone,
          r.amount_tiyn / 100.0 AS amountKzt, r.method, r.reason, r.actor_type || ':' || r.actor_id AS actor
        FROM payment_refunds r JOIN customers c ON c.id = r.customer_id LEFT JOIN service_jobs j ON j.id = r.job_id
        ORDER BY r.created_at DESC`).all().catch(() => []);
      rows = rows.map((row) => ({ ...row, method: paymentMethodLabel(row.method) }));
      break;
    case "oil-sales":
      headers = [["createdAt", "Дата"], ["productName", "Масло"], ["viscosity", "Вязкость"], ["containerCode", "Тара"], ["volumeL", "Литров"], ["pricePerLiterKzt", "Цена за литр, ₸"], ["amountKzt", "Сумма, ₸"], ["buyer", "Покупатель"], ["paymentMethod", "Способ"], ["paid", "Оплачено"], ["returnedAt", "Возврат"], ["soldBy", "Продал"]];
      // Списанный долг СТО помечен в базе paid = 1 со способом writeoff, но
      // денег за ним нет. Раньше выгрузка писала «оплачено: да, способ:
      // writeoff», и по Excel списание читалось как полученные деньги. Способ —
      // подписью, как на складе; у долга способа ещё нет — прочерк.
      rows = (await db.prepare(`SELECT s.created_at AS createdAt, p.name AS productName, p.viscosity, ct.code AS containerCode,
          s.volume_ml / 1000.0 AS volumeL, s.price_per_liter_tiyn / 100.0 AS pricePerLiterKzt, s.amount_tiyn / 100.0 AS amountKzt,
          CASE s.buyer_kind WHEN 'workshop' THEN COALESCE(w.name, 'СТО') WHEN 'client' THEN COALESCE(c.name, 'клиент') ELSE 'покупатель с улицы' END AS buyer,
          s.payment_method AS paymentMethod, s.paid,
          CASE WHEN s.payment_method = 'writeoff' THEN 'долг списан' WHEN s.paid = 1 THEN 'да' ELSE 'долг' END AS paidLabel,
          s.returned_at AS returnedAt, s.sold_by AS soldBy
        FROM oil_sales s JOIN products p ON p.id = s.product_id JOIN containers ct ON ct.id = s.container_id
        LEFT JOIN wholesale_buyers w ON w.id = s.workshop_id LEFT JOIN customers c ON c.id = s.customer_id
        ORDER BY s.created_at DESC`).all().catch(() => [])).map((row: Row) => ({
        ...row,
        paid: row.paidLabel,
        paymentMethod: String(row.paymentMethod ?? "") === "writeoff"
          ? "долг списан"
          : Number(row.paid) === 1 ? paymentMethodLabel(row.paymentMethod) : "—",
      }));
      break;
    case "ratings":
      headers = [["createdAt", "Дата"], ["jobCode", "Заказ"], ["score", "Оценка"], ["comment", "Комментарий"], ["customerName", "Клиент"], ["phone", "Телефон"], ["plate", "Госномер"], ["mechanicName", "Механик"]];
      rows = await db.prepare(`SELECT r.created_at AS createdAt, j.code AS jobCode, r.score, r.comment, c.name AS customerName, c.phone, v.plate, COALESCE(e.name, '') AS mechanicName
        FROM job_ratings r JOIN service_jobs j ON j.id = r.job_id JOIN customers c ON c.id = r.customer_id JOIN vehicles v ON v.id = j.vehicle_id
        LEFT JOIN employees e ON e.id = j.mechanic_id ORDER BY r.created_at DESC`).all().catch(() => []);
      break;
    default:
      return Response.json({ error: "Неизвестный тип выгрузки" }, { status: 400 });
  }
  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(csv(headers, rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="nnn-${kind}-${stamp}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Сбой базы — ответ словами, а не обрыв загрузки.
 *
 * Маршрут не был защищён ничем: отказ базы уходил наружу и браузер сохранял
 * служебную страницу платформы под видом CSV-файла. Владелец открывал выгрузку
 * в Excel и видел разметку вместо клиентов.
 */
export async function GET(request: Request) {
  try {
    return await exportCsv(request);
  } catch (error) {
    return ownerRouteFailure("owner/export", request, error, "Выгрузка не собралась — сбой на стороне сервиса.");
  }
}
