import { audit, getDb } from "@/lib/db";
import { liveOrderReservation } from "@/lib/stock-reservation";
import { sha256 } from "@/lib/receipt-verifier";
import {
  assertStaffAssignment,
  authorizeServiceVolume,
  getStaffSession,
  StaffAssignmentError,
  StaffVolumePolicyError,
  staffAuditIdentity,
  staffUnauthorized,
} from "@/lib/staff-auth";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getSettingNumber, SETTING_KEYS } from "@/lib/settings.server";
import { FLUID_VOLUME_MAX_ML, FLUID_VOLUME_MIN_ML } from "@/lib/extra-services";

export const runtime = "nodejs";

const schema = z.object({
  token: z.string().min(20).max(200),
  orderId: z.number().int().positive(),
  // Та же граница, что у приёмки и закрытия работы: литраж решает сервис.
  actualVolumeMl: z.number().int().min(FLUID_VOLUME_MIN_ML).max(FLUID_VOLUME_MAX_ML),
  mileageKm: z.number().int().min(0).max(5_000_000),
  volumeOverrideReason: z.string().trim().max(500).optional(),
});

export async function POST(request: Request) {
  const session = getStaffSession(request, ["mechanic", "manager", "owner"]);
  if (!session) return staffUnauthorized();
  const db = getDb();
  if (session.role === "mechanic" && !(await db.prepare("SELECT 1 FROM employees WHERE id=? AND role='mechanic' AND active=1").get(session.employeeId))) {
    return NextResponse.json({ error: "Учётная запись механика отключена" }, { status: 403 });
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Проверьте объем и пробег" }, { status: 400 });
  const { token, orderId, actualVolumeMl, mileageKm, volumeOverrideReason } = parsed.data;
  const tokenHash = sha256(token);

  try {
    const result = await db.transaction(async (tx) => {
      const capability = await tx.prepare(`SELECT used_at AS usedAt
        FROM service_tokens WHERE token_hash=? AND order_id=?`).get(tokenHash, orderId) as
        | { usedAt: string | null }
        | undefined;
      if (!capability?.usedAt) {
        throw new Error("Нет действующего доступа к этому заказу");
      }
      const order = await tx.prepare(`SELECT o.*, c.remaining_ml AS remainingMl, c.product_id AS productId,
          v.mileage_km AS lastVerifiedMileageKm
        FROM orders o
        JOIN containers c ON c.id = o.container_id
        JOIN vehicles v ON v.id = o.vehicle_id
        WHERE o.id = ? FOR UPDATE`).get(orderId) as
        | Record<string, unknown>
        | undefined;
      if (!order) throw new Error("Заказ не найден");
      assertStaffAssignment(session, Number(order.mechanic_id));
      if (order.status !== "authorized") throw new Error("Заказ не авторизован или уже завершен");
      const volumeCheck = authorizeServiceVolume({
        session,
        expectedVolumeMl: Number(order.expected_volume_ml),
        actualVolumeMl,
        overrideReason: volumeOverrideReason,
      });
      if (mileageKm < Number(order.lastVerifiedMileageKm)) {
        throw new Error(`Пробег ниже последнего подтвержденного (${Number(order.lastVerifiedMileageKm).toLocaleString("ru-KZ")} км). Нужна проверка владельца.`);
      }
      const warnings: string[] = volumeCheck.warning ? [volumeCheck.warning] : [];

      // Сначала — как раньше: списание из свободного остатка, не трогая
      // обещанное другим заказам.
      let updatedContainer = await tx.prepare(`UPDATE containers
        SET remaining_ml=remaining_ml-?, status=CASE WHEN remaining_ml-?=0 THEN 'empty' ELSE 'open' END,
          opened_at=COALESCE(opened_at, CURRENT_TIMESTAMP)
        WHERE id=? AND remaining_ml>=?
          AND remaining_ml-? >= COALESCE((
            SELECT SUM(ji.expected_volume_ml) FROM service_job_items ji
            JOIN service_jobs sj ON sj.id=ji.job_id
            WHERE ji.container_id=containers.id AND sj.status IN ('ready','in_progress') AND ji.actual_volume_ml IS NULL
          ), 0) + COALESCE((
            SELECT SUM(o.expected_volume_ml) FROM orders o
            WHERE o.container_id=containers.id AND ${liveOrderReservation(tx)} AND o.id<>?
          ), 0)
        RETURNING remaining_ml AS balance`)
        .get(actualVolumeMl, actualVolumeMl, order.container_id, actualVolumeMl, actualVolumeMl, orderId) as { balance: number } | undefined;
      let drawnMl = actualVolumeMl;
      if (!updatedContainer) {
        // Свободного не хватило, а масло уже в машине. Раньше здесь был отказ
        // «в бочке недостаточно свободного масла», и заказ нельзя было закрыть,
        // пока кто-то не пересчитает бочку. Теперь списывается то, что
        // физически лежит в бочке (не больше остатка — в минус она не уходит),
        // а недостача идёт в журнал и в ответ.
        const physical = await tx.prepare("SELECT remaining_ml AS remainingMl FROM containers WHERE id = ?")
          .get<{ remainingMl: number }>(order.container_id);
        drawnMl = Math.min(actualVolumeMl, Math.max(0, Number(physical?.remainingMl ?? 0)));
        updatedContainer = await tx.prepare(`UPDATE containers
          SET remaining_ml=remaining_ml-?, status=CASE WHEN remaining_ml-?=0 THEN 'empty' ELSE 'open' END,
            opened_at=COALESCE(opened_at, CURRENT_TIMESTAMP)
          WHERE id=? AND remaining_ml>=?
          RETURNING remaining_ml AS balance`)
          .get(drawnMl, drawnMl, order.container_id, drawnMl) as { balance: number } | undefined;
        if (!updatedContainer) throw new Error("Остаток бочки изменился, пока закрывался заказ. Повторите.");
        warnings.push(`Залито ${actualVolumeMl} мл, а в бочке было ${drawnMl} мл — списано ${drawnMl} мл, недостача ${actualVolumeMl - drawnMl} мл записана в журнал. Проверьте остаток.`);
      }
      const balance = Number(updatedContainer.balance);
      const shortfallMl = actualVolumeMl - drawnMl;
      if (drawnMl > 0) {
        await tx.prepare(`INSERT INTO stock_movements
          (container_id, order_id, type, delta_ml, balance_after_ml) VALUES (?, ?, 'service', ?, ?)`)
          .run(order.container_id, orderId, -drawnMl, balance);
      }
      await tx.prepare(`UPDATE vehicles SET mileage_km = ? WHERE id = ?`).run(mileageKm, order.vehicle_id);
      await tx.prepare(`INSERT INTO mileage_readings
        (vehicle_id, order_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
        VALUES (?, ?, ?, 'mechanic_verified', 'verified', 'employee', ?, 'Сверен механиком при обслуживании')`)
        .run(order.vehicle_id, orderId, mileageKm, order.mechanic_id);
      await tx.prepare(`INSERT INTO service_records
        (order_id, vehicle_id, mechanic_id, product_id, mileage_km, volume_ml, next_service_km)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(orderId, order.vehicle_id, order.mechanic_id, order.productId, mileageKm, actualVolumeMl, mileageKm + 8000);
      await tx.prepare(`INSERT INTO earnings (employee_id, order_id, amount_tiyn)
        VALUES (?, ?, ?)`).run(order.mechanic_id, orderId, await getSettingNumber(SETTING_KEYS.mechanicEarningPerItemTiyn, 300000, tx));
      const completed = await tx.prepare(`UPDATE orders SET status = 'completed', actual_volume_ml = ?, mileage_km = ?, completed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status='authorized'`).run(actualVolumeMl, mileageKm, orderId);
      if (completed.changes !== 1) throw new Error("Заказ уже завершён или отменён");
      const actor = staffAuditIdentity(session);
      await audit(actor.actorType, actor.actorId, "service_completed", "order", orderId, {
        actualVolumeMl,
        mileageKm,
        balance,
        assignedMechanicId: Number(order.mechanic_id),
        assignmentOverride: session.role !== "mechanic",
        volumeCheck,
        // Что закрытие приняло без отказа: объём вне коридора, недостача по книге.
        warnings,
        stockShortfallMl: shortfallMl,
      }, tx);

      return { balance, nextServiceKm: mileageKm + 8000, warnings };
    });
    return NextResponse.json({ status: "completed", ...result });
  } catch (error) {
    // Объём вне коридора больше не отказ — StaffVolumePolicyError означает
    // только мусор вместо объёма.
    const status = error instanceof StaffAssignmentError
      ? 403
      : error instanceof StaffVolumePolicyError ? 400 : 409;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Не удалось завершить заказ" },
      { status },
    );
  }
}
