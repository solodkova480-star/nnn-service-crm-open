import { audit, getDb } from "@/lib/db";
import { displayNote, displaySource } from "@/lib/display-source";
import { sha256 } from "@/lib/receipt-verifier";
import {
  assertStaffAssignment,
  getStaffSession,
  StaffAssignmentError,
  staffAuditIdentity,
  staffUnauthorized,
} from "@/lib/staff-auth";
import { ensureJobFiltersSchema, parseJobFilterPayload } from "@/lib/job-filters.server";
import { mechanicDatabaseFailure } from "@/app/api/mechanic/_lib/database-failure";
import { NextResponse } from "next/server";
import { z } from "zod";

import { listJobServices } from "@/lib/job-services.server";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: сервер должен
// успеть ответить понятной ошибкой раньше, чем платформа оборвёт его молча.
export const maxDuration = 30;

const schema = z.object({ token: z.string().min(20).max(200) });

/**
 * Тексты отказа базы для механика: что случилось и что делать.
 *
 * Раньше на любой отказ с кодом уходило одно «повторите через минуту», и на
 * поломке вроде отсутствующей колонки механик пересканировал QR по кругу —
 * хотя QR был цел, а повтор ничего не менял. Разбор на «временно занята» и
 * «сломано» живёт в mechanicDatabaseFailure.
 */
const FAILURE_TEXTS = {
  retry: "База временно недоступна. Повторите сканирование через минуту.",
  broken: "Сбой на сервере, QR не принят. Пересканировать бесполезно — позовите менеджера.",
};

export async function POST(request: Request) {
  const session = getStaffSession(request, ["mechanic", "manager", "owner"]);
  if (!session) return staffUnauthorized();
  const db = getDb();
  try {
    // Проверка учётки и подготовка схемы — обращения к базе, и стояли они до
    // try. Недоступная база уносила исключение мимо обработки: платформа
    // отдавала пустой 500, и механик читал «QR отклонён (ответ сервера 500)»
    // на исправном QR, не понимая, что с базой, а не с кодом на бумажке.
    if (session.role === "mechanic" && !await db.prepare("SELECT 1 FROM employees WHERE id=? AND role='mechanic' AND active=1").get(session.employeeId)) {
      return NextResponse.json({ error: "Учётная запись механика отключена" }, { status: 403 });
    }
    await ensureJobFiltersSchema(db);
  } catch (error) {
    console.error("consume: база не готова", error);
    // Здесь до запроса не дошло ни одно наше правило, поэтому что угодно
    // непохожее на временный отказ базы — поломка сервера, а не плохой QR.
    return mechanicDatabaseFailure("mechanic/consume", request, error, FAILURE_TEXTS)
      ?? NextResponse.json({ error: FAILURE_TEXTS.broken }, { status: 500 });
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Некорректный QR" }, { status: 400 });
  const tokenHash = sha256(parsed.data.token);

  try {
    const order = await db.transaction(async (tx) => {
      const jobToken = await tx.prepare(`SELECT jt.id AS tokenId, jt.job_id AS jobId, jt.expires_at AS expiresAt, jt.used_at AS usedAt,
          j.vehicle_id AS vehicleId, j.code, j.status, j.service_scope AS serviceScope, j.initial_mileage_km AS mileageKm,
          j.mechanic_id AS mechanicId, j.service_filters AS jobFilters, e.name AS mechanicName, v.make, v.model, v.plate, v.vin, v.color,
          c.name AS customerName, mp.amount_tiyn AS amountTiyn, mp.payment_method AS paymentMethod
        FROM service_job_tokens jt JOIN service_jobs j ON j.id=jt.job_id LEFT JOIN employees e ON e.id=j.mechanic_id
        JOIN vehicles v ON v.id=j.vehicle_id JOIN customers c ON c.id=j.customer_id JOIN manager_payments mp ON mp.id=j.payment_id
        WHERE jt.token_hash=?`).get(tokenHash) as Record<string, unknown> | undefined;
      if (jobToken) {
        // Механика на приёмке могли не выбрать — тогда его назначают в очереди.
        // QR задания людям с 08.10.2026 не показывают, но старое приложение ещё
        // умеет его сканировать: кто отсканировал невзятую работу — тот и взял.
        let mechanicId = jobToken.mechanicId === null || jobToken.mechanicId === undefined
          ? null
          : Number(jobToken.mechanicId);
        let mechanicName = jobToken.mechanicName ? String(jobToken.mechanicName) : "";
        if (mechanicId === null) {
          if (session.role !== "mechanic") {
            throw new Error("У этой работы не выбран механик. Назначьте его в очереди — закрыть работу можно там же кнопкой «Готово».");
          }
          // Захват атомарный: условие «механика ещё нет» проверяет сама база,
          // поэтому два телефона, поднёсшие камеру к одному QR в одну секунду,
          // не заберут машину оба. Проигравший получит имя того, кто успел.
          const claimed = await tx.prepare("UPDATE service_jobs SET mechanic_id = ? WHERE id = ? AND mechanic_id IS NULL")
            .run(session.employeeId, jobToken.jobId as number);
          if (claimed.changes === 1) {
            mechanicId = Number(session.employeeId);
            const me = await tx.prepare("SELECT name FROM employees WHERE id = ?").get(session.employeeId) as { name?: string } | undefined;
            mechanicName = me?.name ? String(me.name) : "";
          } else {
            const owner = await tx.prepare(`SELECT e.id, e.name FROM service_jobs j JOIN employees e ON e.id = j.mechanic_id WHERE j.id = ?`)
              .get(jobToken.jobId as number) as { id?: number; name?: string } | undefined;
            if (!owner?.id) throw new Error("Работу не удалось открыть — попробуйте отсканировать ещё раз");
            mechanicId = Number(owner.id);
            mechanicName = owner.name ? String(owner.name) : "";
          }
        }
        assertStaffAssignment(session, mechanicId);
        const resumed = Boolean(jobToken.usedAt);
        if (resumed) {
          if (jobToken.status !== "in_progress") throw new Error("QR уже использован, а работа закрыта или отменена");
        } else {
          if (new Date(String(jobToken.expiresAt)) < new Date()) throw new Error("Срок действия QR истек");
          if (jobToken.status !== "ready") throw new Error("Задание уже открыто, завершено или отменено");
          const changed = await tx.prepare("UPDATE service_job_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=? AND used_at IS NULL").run(jobToken.tokenId as number);
          if (changed.changes !== 1) throw new Error("QR уже использован");
          const opened = await tx.prepare("UPDATE service_jobs SET status='in_progress' WHERE id=? AND status='ready'").run(jobToken.jobId as number);
          if (opened.changes !== 1) throw new Error("Задание уже открыто другим устройством");
        }
        // Прошлая замена и последний сверенный пробег — механик видит, от чего
        // отталкиваться, и ловит опечатку в одометре.
        const previousService = await tx.prepare(`SELECT r.mileage_km AS mileageKm, r.created_at AS servicedAt, p.name AS productName, p.viscosity, e.name AS mechanicName
          FROM service_job_records r JOIN products p ON p.id = r.product_id JOIN employees e ON e.id = r.mechanic_id
          WHERE r.vehicle_id = ? ORDER BY r.id DESC LIMIT 1`).get(jobToken.vehicleId as number) as Record<string, unknown> | undefined;
        const lastReading = await tx.prepare(`SELECT mileage_km AS mileageKm, source, created_at AS recordedAt FROM mileage_readings
          WHERE vehicle_id = ? AND verification_status = 'verified' AND corrected_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`).get(jobToken.vehicleId as number) as Record<string, unknown> | undefined;
        const rawItems = await tx.prepare(`SELECT ji.id, ji.system, ji.variant_code AS variantCode, ji.expected_volume_ml AS expectedVolumeMl,
            ji.actual_volume_ml AS actualVolumeMl,
            ji.selection_source AS selectionSource, ji.selection_confidence AS selectionConfidence, ji.selection_evidence AS selectionEvidence,
            p.name AS productName, p.viscosity, p.approvals, c.code AS containerCode, c.remaining_ml AS remainingMl
          FROM service_job_items ji JOIN products p ON p.id=ji.product_id JOIN containers c ON c.id=ji.container_id
          WHERE ji.job_id=? ORDER BY CASE ji.system WHEN 'engine' THEN 0 ELSE 1 END`).all(jobToken.jobId as number) as Array<Record<string, unknown>>;
        // Позиции, закрытые в прошлый заход (самим механиком или менеджером со
        // стойки), в задание больше не попадают: второй раз их не залить, а на
        // экране они выглядели бы как несделанная работа. Что уже сделано —
        // отдельной строкой, чтобы механик видел полную картину по машине.
        const openRaw = rawItems.filter((item) => item.actualVolumeMl === null || item.actualVolumeMl === undefined);
        const completedItems = rawItems
          .filter((item) => item.actualVolumeMl !== null && item.actualVolumeMl !== undefined)
          .map((item) => ({
            id: Number(item.id),
            system: String(item.system),
            actualVolumeMl: Number(item.actualVolumeMl),
            productName: `${String(item.productName)} ${String(item.viscosity)}`.trim(),
          }));
        const items = openRaw.map((item) => {
          let evidence: Record<string, unknown> = {};
          try { evidence = JSON.parse(String(item.selectionEvidence || "{}")) as Record<string, unknown>; } catch { evidence = {}; }
          return {
            ...item,
            // В старых заказах источник записан с именем чужого каталога.
            selectionSource: displaySource(String(item.selectionSource ?? "")),
            oilFilters: Array.isArray(evidence.oilFilters) ? evidence.oilFilters : [],
            serviceFilters: evidence.serviceFilters && typeof evidence.serviceFilters === "object" ? evidence.serviceFilters : {},
            serviceFilterNotes: evidence.serviceFilterNotes && typeof evidence.serviceFilterNotes === "object" ? evidence.serviceFilterNotes : {},
            verifiedServerSide: evidence.verifiedServerSide === true,
            volumeVerified: evidence.volumeVerified === true,
            manualVolumeOverride: evidence.manualVolumeOverride === true,
            verificationWarnings: Array.isArray(evidence.verificationWarnings)
              ? evidence.verificationWarnings.filter((warning): warning is string => typeof warning === "string").map((warning) => displayNote(warning))
              : [],
          };
        });
        const jobFilterPayload = parseJobFilterPayload(jobToken.jobFilters);
        const actor = staffAuditIdentity(session);
        await audit(actor.actorType, actor.actorId, resumed ? "manager_job_token_resumed" : "manager_job_token_consumed", "service_job", jobToken.jobId as number, {
          assignedMechanicId: mechanicId,
          assignmentOverride: session.role !== "mechanic",
          resumed,
        }, tx);
        return {
          kind: "manager_job",
          ...jobToken,
          // Механик и его имя берутся из захвата, а не из старой строки запроса:
          // к этому моменту работа уже за кем-то закреплена.
          mechanicId,
          mechanicName,
          status: "in_progress",
          resumed,
          items,
          completedItems,
          // Что менять, если позиций масла нет: услуга «только фильтры».
          serviceFilters: jobFilterPayload.filters,
          // Что клиент оплатил сверх масла: фильтры и работы, назначенные
          // менеджером. Механик их делает, а не выбирает.
          extraServices: (await listJobServices(tx, [jobToken.jobId as number])).get(jobToken.jobId as number) ?? [],
          // Вид фильтра коробки: сменный, несъёмный или не предусмотренный
          // конструкцией. Механик читает это до подъёмника, а не выясняет со
          // снятым поддоном.
          serviceFilterNotes: jobFilterPayload.notes,
          previousService: previousService ?? null,
          lastVerifiedMileage: lastReading ? Number(lastReading.mileageKm) : null,
          lastVerifiedAt: lastReading ? String(lastReading.recordedAt ?? "") : null,
          canOverrideVolume: session.role !== "mechanic",
        };
      }

      const row = await tx.prepare(`SELECT st.id AS tokenId, st.order_id AS orderId, st.expires_at AS expiresAt,
          st.used_at AS usedAt, o.code, o.amount_tiyn AS amountTiyn, o.service_name AS serviceName,
          o.expected_volume_ml AS expectedVolumeMl, o.mileage_km AS mileageKm, o.mechanic_id AS mechanicId,
          o.status AS orderStatus, o.payment_status AS paymentStatus, e.name AS mechanicName,
          v.make, v.model, v.plate, v.vin, v.color, p.name AS productName, p.viscosity,
          c.code AS containerCode, c.remaining_ml AS remainingMl
        FROM service_tokens st
        JOIN orders o ON o.id = st.order_id
        JOIN employees e ON e.id = o.mechanic_id
        JOIN vehicles v ON v.id = o.vehicle_id
        JOIN containers c ON c.id = o.container_id
        JOIN products p ON p.id = c.product_id
        WHERE st.token_hash = ?`).get(tokenHash) as Record<string, unknown> | undefined;

      if (!row) throw new Error("QR не найден");
      assertStaffAssignment(session, Number(row.mechanicId));
      const resumed = Boolean(row.usedAt);
      if (resumed) {
        if (row.orderStatus !== "authorized" || row.paymentStatus !== "seen_by_mechanic") {
          throw new Error("QR уже использован, а заказ закрыт или отменён");
        }
      } else {
        if (new Date(String(row.expiresAt)) < new Date()) throw new Error("Срок действия QR истек");
        if (row.orderStatus !== "receipt_verified" || row.paymentStatus !== "receipt_verified") {
          throw new Error("Заказ отменён, уже открыт или не подтверждён оплатой");
        }
        const changed = await tx.prepare(`UPDATE service_tokens SET used_at = CURRENT_TIMESTAMP
          WHERE id = ? AND used_at IS NULL`).run(row.tokenId as number);
        if (changed.changes !== 1) throw new Error("QR уже использован");
        const opened = await tx.prepare(`UPDATE orders SET status = 'authorized', payment_status = 'seen_by_mechanic'
          WHERE id = ? AND status='receipt_verified' AND payment_status='receipt_verified'`).run(row.orderId as number);
        if (opened.changes !== 1) throw new Error("Заказ уже изменён другим сотрудником");
      }
      const actor = staffAuditIdentity(session);
      await audit(actor.actorType, actor.actorId, resumed ? "service_token_resumed" : "service_token_consumed", "order", row.orderId as number, {
        assignedMechanicId: Number(row.mechanicId),
        assignmentOverride: session.role !== "mechanic",
        resumed,
      }, tx);
      return {
        ...row,
        orderStatus: "authorized",
        paymentStatus: "seen_by_mechanic",
        resumed,
        canOverrideVolume: session.role !== "mechanic",
      };
    });

    return NextResponse.json("kind" in order && order.kind === "manager_job"
      ? { status: "job_authorized", job: order }
      : { status: "authorized", order });
  } catch (error) {
    const databaseFailure = mechanicDatabaseFailure("mechanic/consume", request, error, FAILURE_TEXTS);
    if (databaseFailure) return databaseFailure;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "QR отклонен" },
      { status: error instanceof StaffAssignmentError ? 403 : 409 },
    );
  }
}
