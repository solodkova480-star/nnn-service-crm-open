import { audit, getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { parseReportingPeriod, periodClause } from "@/lib/reporting-period";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { z } from "zod";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: иначе
// платформа обрывает маршрут раньше понятного ответа.
export const maxDuration = 30;

/**
 * Выплата механику.
 *
 * Начисления копились со статусом 'accrued' и никогда его не меняли: в базе
 * нельзя было отличить «мы должны» от «уже отдали наличными в пятницу».
 * Владелец держал это в голове или в тетради, а механик видел ту же общую
 * сумму и считал её долгом.
 *
 * Выплата закрывает начисления за период: строки переходят в 'paid', сумма и
 * состав уходят в журнал — потом можно ответить на вопрос «за что заплатили
 * такого-то числа».
 */
const schema = z.object({
  employeeId: z.number().int().positive(),
  from: z.string().trim().max(40).optional(),
  to: z.string().trim().max(40).optional(),
  note: z.string().trim().max(300).default(""),
});

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите механика и период выплаты" }, { status: 400 });
  const { employeeId, note } = parsed.data;
  const db = getDb();
  const period = parseReportingPeriod(new URL(`https://local/?from=${encodeURIComponent(parsed.data.from ?? "")}&to=${encodeURIComponent(parsed.data.to ?? "")}`));
  const window = periodClause(db, "created_at", period);

  try {
    const result = await db.transaction(async (tx) => {
      const employee = await tx.prepare("SELECT id, name FROM employees WHERE id = ? AND role = 'mechanic'")
        .get<{ id: number; name: string }>(employeeId);
      if (!employee) throw new Error("Механик не найден");

      // Строки читаются с блокировкой и закрываются поимённо. Раньше сумма
      // считалась одним запросом, а выплачивались строки другим — по тому же
      // условию: если в промежуток попадало новое начисление или ту же
      // ведомость закрывали со второго устройства, в журнал уходила одна сумма,
      // а выплаченным оказывалось другое.
      const pending = await tx.prepare(`SELECT id, amount_tiyn AS amountTiyn
        FROM service_job_earnings WHERE employee_id = ? AND status <> 'paid' AND ${window.sql}
        ORDER BY id FOR UPDATE`).all<{ id: number; amountTiyn: number }>(employeeId, ...window.params);
      const amountTiyn = pending.reduce((total, row) => total + Number(row.amountTiyn), 0);
      const jobs = pending.length;
      if (!jobs) throw new Error("За этот период невыплаченных начислений нет");

      const placeholders = pending.map(() => "?").join(",");
      const applied = await tx.prepare(`UPDATE service_job_earnings SET status = 'paid'
        WHERE id IN (${placeholders}) AND status <> 'paid'`).run(...pending.map((row) => row.id));
      // Закрылось не то, что прочитали, — значит ведомость уже изменилась.
      // Откатываем транзакцию целиком: лучше попросить перечитать экран, чем
      // записать в журнал сумму, которой не соответствует ни одна строка.
      if (Number(applied.changes ?? 0) !== jobs) {
        throw new Error("Эти начисления только что изменились — обновите страницу и проверьте ведомость.");
      }

      await audit("owner", "owner", "payroll_paid", "employee", employeeId, {
        employeeName: employee.name, amountTiyn, jobs, from: period.from, to: period.to, note,
      }, tx);

      return { employeeName: employee.name, amountTiyn, jobs };
    });
    return Response.json({ paid: true, ...result });
  } catch (error) {
    // Отказ базы и отказ по делу («начислений за период нет») читаются
    // по-разному: во втором случае повторять бессмысленно, в первом — нужно.
    // Раньше владелец получал на оба одинаковый 409, а на сбой базы — ещё и
    // текст драйвера вместо объяснения. Выплата идёт одной транзакцией, так
    // что после сбоя ничего не отмечено выплаченным и повтор безопасен.
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({
        error: `${database ?? (error as Error).message} Выплата не отмечена — повторите.`,
      }, { status: 503, headers: { "Retry-After": "3" } });
    }
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось отметить выплату" }, { status: 409 });
  }
}
