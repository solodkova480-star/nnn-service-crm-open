import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { accountVehicleIds, getClientAccount } from "@/lib/mobile-auth.server";
import { findVehicleImage } from "@/lib/vehicle-image.server";
import { estimatedMileage } from "@/lib/mileage-reminders";
import { NextResponse } from "next/server";
import QRCode from "qrcode";
import { z } from "zod";
import { rateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
/**
 * Карточка клиента при первом открытии ищет фото автомобиля во внешнем
 * источнике; дальше оно берётся из кэша.
 */
export const maxDuration = 30;

/**
 * Карточка машины по постоянному коду — теперь только для своих.
 *
 * Раньше этот код работал как ключ: кто открыл ссылку, тот и увидел имя
 * владельца, госномер, пробег, историю замен и QR машины. Ссылка не истекала и
 * не сгорала, поэтому пересланное в чат сообщение из приёмки отдавало чужую
 * машину любому — навсегда.
 *
 * Код никуда не делся, но остался ровно тем, чем и должен быть: кодом привязки
 * конкретной машины к кабинету (attachVehicleByCode) и содержимым QR для
 * механика. Читать по нему карточку можно только с открытой сессией клиента и
 * только если машина есть в его гараже.
 *
 * Разосланные раньше ссылки при этом не превращаются в ошибку: у своего
 * владельца, который уже вошёл в кабинет, они открываются как прежде, а
 * остальным приходит понятный текст с предложением войти.
 */

export async function GET(request: Request) {
  try {
    return await vehicleSummary(request);
  } catch (error) {
    // Раньше любой сбой внутри — недоступная база, упавший запрос — уходил
    // наружу голым 500 с не-JSON телом, и клиент видел не «сервис занят», а
    // ошибку разбора ответа. Экран открывается с телефона, и он обязан
    // объяснять, что происходит.
    console.error("[client/summary] карточка автомобиля не собралась", error);
    return NextResponse.json({
      error: describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : "Карточка автомобиля временно недоступна — откройте ссылку ещё раз через минуту"),
    }, { status: 503 });
  }
}

async function vehicleSummary(request: Request) {
  const limited = rateLimitResponse(request, "client-summary", 60, 15 * 60_000);
  if (limited) return limited;
  const db = getDb();
  const url = new URL(request.url);
  const parsedToken = z.string().trim().min(20).max(200).safeParse(url.searchParams.get("token"));
  if (!parsedToken.success) return NextResponse.json({ error: "Откройте персональную ссылку автомобиля" }, { status: 400 });
  const clientAccessId = parsedToken.data.replace(/^NNN:CLIENT:/i, "").trim();
  // Вход обязателен. Текст написан для человека, который открыл старую ссылку из
  // WhatsApp: ему нужно понять, что ничего не сломалось, просто теперь вход по
  // логину и паролю.
  const account = await getClientAccount(request, db);
  if (!account) {
    return NextResponse.json({
      error: "Эта ссылка больше не открывает карточку автомобиля. Войдите в личный кабинет по своему логину и паролю — там история, пробег и бланки по всем вашим машинам.",
    }, { status: 401 });
  }
  // Имя владельца берём тем же запросом: отдельный поход в базу за одной
  // строкой стоил ещё одного круга до Supabase на каждом открытии ссылки.
  // LEFT JOIN, а не JOIN: машина без карточки клиента (перенос, чистка базы)
  // должна открываться, а не отдавать «автомобиль не найден».
  const vehicle = await db.prepare(`SELECT v.id, v.vin, v.plate, v.make, v.model, v.year, v.color, v.mileage_km AS mileageKm,
      v.estimated_daily_km AS estimatedDailyKm, v.mileage_estimated_at AS mileageEstimatedAt, v.qr_public_id AS qrPublicId,
      c.name AS customerName
    FROM vehicles v LEFT JOIN customers c ON c.id = v.customer_id
    WHERE v.client_access_id = ?`).get(clientAccessId) as {
      id: number;
      vin: string;
      plate: string;
      make: string;
      model: string;
      year: number | null;
      color: string;
      mileageKm: number;
      estimatedDailyKm: number;
      mileageEstimatedAt: string;
      qrPublicId: string;
      customerName: string | null;
  } | undefined;
  if (!vehicle) return NextResponse.json({ error: "Автомобиль не найден" }, { status: 404 });
  const vehicleId = vehicle.id;
  // Своя машина или чужая. Отдельного текста «это не ваш автомобиль» нет
  // намеренно: он подтверждал бы, что такая машина у сервиса есть.
  const ownVehicles = await accountVehicleIds(account, db);
  if (!ownVehicles.includes(vehicleId)) return NextResponse.json({ error: "Автомобиль не найден" }, { status: 404 });
  const customer = { name: vehicle.customerName ?? "" };
  // Четыре выборки не зависят друг от друга, а выполнялись по очереди: на
  // Supabase это четыре круга по сети подряд внутри и без того небыстрого
  // ответа. Запускаем разом.
  const [order, history, mileage, reminders] = await Promise.all([
    db.prepare(`SELECT o.id, o.code, o.status, o.payment_status AS paymentStatus,
      o.service_name AS serviceName, o.amount_tiyn AS amountTiyn,
      o.expected_volume_ml AS expectedVolumeMl, o.mileage_km AS mileageKm,
      p.name AS productName, p.viscosity, p.approvals
    FROM orders o
    LEFT JOIN containers c ON c.id = o.container_id
    LEFT JOIN products p ON p.id = c.product_id
    WHERE o.vehicle_id = ? ORDER BY o.id DESC LIMIT 1`).get(vehicleId),
    // Алиас у подзапроса обязателен: без него Postgres до 16-й версии отвечает
    // «subquery in FROM must have an alias», и личная ссылка клиента открывалась
    // ошибкой. Система в выборке нужна, чтобы отличить замену масла в двигателе
    // от замены в коробке — сроки у них разные.
    //
    // История отдаётся не целиком: у машины с многолетним обслуживанием это
    // сотни строк, которые всё равно не помещаются на экран. Двадцати хватает
    // и списку, и расчёту следующей замены.
    db.prepare(`SELECT * FROM (SELECT sr.created_at AS createdAt, sr.mileage_km AS mileageKm,
      sr.volume_ml AS volumeMl, sr.next_service_km AS nextServiceKm, 'engine' AS system,
      p.name AS productName, p.viscosity, e.name AS mechanicName
    FROM service_records sr
    JOIN products p ON p.id = sr.product_id
    JOIN employees e ON e.id = sr.mechanic_id
    WHERE sr.vehicle_id = ?
    UNION ALL
    SELECT jr.created_at AS createdAt, jr.mileage_km AS mileageKm, jr.volume_ml AS volumeMl,
      jr.next_service_km AS nextServiceKm, jr.system, p.name AS productName, p.viscosity, e.name AS mechanicName
    FROM service_job_records jr JOIN products p ON p.id=jr.product_id JOIN employees e ON e.id=jr.mechanic_id
    WHERE jr.vehicle_id = ?) AS history ORDER BY createdAt DESC LIMIT 20`).all(vehicleId, vehicleId),
    db.prepare(`SELECT mileage_km AS mileageKm, source, verification_status AS verificationStatus,
      created_at AS createdAt
    FROM mileage_readings WHERE vehicle_id = ? AND corrected_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`).get(vehicleId),
    db.prepare(`SELECT system, target_mileage_km AS targetMileageKm, scheduled_at AS scheduledAt, status
    FROM service_reminders WHERE vehicle_id=? AND status IN ('scheduled','ready') ORDER BY scheduled_at`).all(vehicleId),
  ]);
  // Фото с Wikimedia и его кэш — украшение карточки. Раньше их отказ через
  // Promise.all уносил весь ответ, и клиент вместо истории, пробега и QR видел
  // пустую ошибку. Теперь отказавшая половина просто не показывается.
  const [imageResult, qrResult] = await Promise.allSettled([
    findVehicleImage(vehicle.make, vehicle.model, vehicle.year),
    QRCode.toDataURL(`NNN:VEHICLE:${vehicle.qrPublicId}`, {
      width: 420,
      margin: 1,
      color: { dark: "#10231b", light: "#ffffff" },
    }),
  ]);
  const vehicleImage = imageResult.status === "fulfilled" ? imageResult.value : null;
  const qrDataUrl = qrResult.status === "fulfilled" ? qrResult.value : "";
  // Прогноз ограничен целью следующей замены: дальше это уже не оценка, а
  // выдуманные километры на машине, которая стоит. Цель берём по моторному
  // маслу: после замены в коробке (интервал 20 000 км вместо 5 000) карточка
  // обещала клиенту, что с двигателем можно ждать ещё вчетверо дольше.
  const engineRecord = (history as Array<{ nextServiceKm?: number; system?: string }>)
    .find((record) => String(record.system) === "engine");
  const nextServiceKm = Number(engineRecord?.nextServiceKm ?? 0);
  const projectedMileageKm = estimatedMileage({ mileageKm: vehicle.mileageKm, estimatedDailyKm: vehicle.estimatedDailyKm,
    estimatedAt: new Date(vehicle.mileageEstimatedAt || Date.now()), capKm: nextServiceKm || undefined });
  // VIN целиком не уходит и вошедшему: на экране печатаются последние шесть
  // знаков, а полный номер незачем держать в ответе, который браузер кэширует и
  // показывает в истории.
  const { qrPublicId, vin, customerName: _customerName, ...restOfVehicle } = vehicle;
  void _customerName;
  const clientVehicle = { ...restOfVehicle, vin: String(vin ?? "").slice(-6) };

  return NextResponse.json({
    customer,
    vehicle: clientVehicle,
    projectedMileageKm,
    reminders,
    order,
    history,
    mileage,
    vehicleQrDataUrl: qrDataUrl,
    vehicleScanToken: qrPublicId,
    vehicleImage,
    recipient: {
      name: process.env.PAYMENT_RECIPIENT ?? "Тимур",
      masked: process.env.PAYMENT_RECIPIENT_MASK ?? "+7 *** *** 00 00",
    },
  });
}
