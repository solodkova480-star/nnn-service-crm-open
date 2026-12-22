import { audit, getDb } from "@/lib/db";
import { sha256 } from "@/lib/receipt-verifier";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { publicRequestOrigin } from "@/lib/public-origin";
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

const MECHANIC_TOKEN_TTL_MS = 48 * 60 * 60_000;

/**
 * Управление QR механика:
 *  - revoke  — QR отзывается (потерян телефон, задание передаётся другому):
 *              все токены задания удаляются, открыть или продолжить по ним нельзя;
 *  - reissue — выпускается новый QR (старый отзывается).
 *
 * Если работу механик уже открыл, отзыв возвращает её в очередь (статус
 * «ждёт механика»). Без этого работа становилась незакрываемой навсегда:
 * закрыть её нечем — complete-job требует живой токен, а выпустить новый
 * запрещал статус. Масло висело в резерве, механику не начислялись деньги,
 * клиент не мог отвязать машину, и выхода из этого состояния в API не было.
 */
const schema = z.object({ jobId: z.number().int().positive(), action: z.enum(["revoke", "reissue"]) });

export async function POST(request: Request) {
  // Нужна сама сессия, а не только факт входа: в журнале должно стоять, кто
  // именно выдал или отозвал QR. Раньше туда писалось «менеджер 1» независимо
  // от того, владелец это был или менеджер, — след терялся.
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const actor = staffAuditIdentity(session);
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Укажите задание и действие" }, { status: 400 });
  const { jobId, action } = parsed.data;
  const db = getDb();
  try {
    const result = await db.transaction(async (tx) => {
      const job = await tx.prepare("SELECT id, code, status FROM service_jobs WHERE id = ? FOR UPDATE").get<{ id: number; code: string; status: string }>(jobId);
      if (!job) throw new Error("Задание не найдено");
      if (!["ready", "in_progress"].includes(job.status)) throw new Error("Задание уже завершено или отменено");
      const revoked = await tx.prepare("DELETE FROM service_job_tokens WHERE job_id = ?").run(jobId);
      // Работа, которую механик успел открыть, возвращается в очередь — иначе
      // после отзыва QR её нельзя ни закрыть, ни переоткрыть новым QR.
      //
      // Вместе со статусом снимается и сам механик. Работу теперь не назначают:
      // её забирает тот, кто отсканировал, и если QR отозвали, машина обязана
      // вернуться в цех свободной. Иначе она осталась бы закреплённой за
      // человеком, который к ней больше не подойдёт, — и взять её не смог бы
      // никто.
      const returnedToQueue = job.status === "in_progress";
      if (returnedToQueue) {
        await tx.prepare("UPDATE service_jobs SET status='ready', mechanic_id=NULL WHERE id=? AND status='in_progress'").run(jobId);
      }
      if (action === "revoke") {
        await audit(actor.actorType, actor.actorId, "job_token_revoked", "service_job", jobId, { revokedTokens: revoked.changes, returnedToQueue }, tx);
        return { jobCode: job.code, status: "ready", revokedTokens: revoked.changes, returnedToQueue };
      }
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + MECHANIC_TOKEN_TTL_MS).toISOString();
      await tx.prepare("INSERT INTO service_job_tokens (job_id, token_hash, expires_at) VALUES (?, ?, ?)").run(jobId, sha256(token), expiresAt);
      await audit(actor.actorType, actor.actorId, "job_token_reissued", "service_job", jobId, { revokedTokens: revoked.changes, returnedToQueue }, tx);
      return { jobCode: job.code, status: "ready", revokedTokens: revoked.changes, returnedToQueue, token, expiresAt };
    });
    if (action === "reissue" && result.token) {
      const mechanicUrl = `${publicRequestOrigin(request)}/mechanic?token=${encodeURIComponent(result.token)}`;
      // Картинка рисуется уже после того, как старый QR отозван, а новый
      // записан в базу. Раньше её сбой уходил в общий catch и отвечал отказом:
      // менеджер видел ошибку, старый QR был мёртв, а нового на экране не было
      // — машина вставала. Теперь отдаём сам адрес: его можно открыть на
      // телефоне механика или отправить ссылкой.
      const qrDataUrl = await QRCode.toDataURL(mechanicUrl, { width: 320, margin: 2, errorCorrectionLevel: "M", color: { dark: "#10231b", light: "#ffffff" } })
        .catch(() => "");
      return Response.json({
        ...result,
        qrDataUrl,
        mechanicUrl,
        ...(qrDataUrl ? {} : { warning: "Картинка QR не отрисовалась — откройте ссылку на телефоне механика или перевыпустите QR ещё раз" }),
      });
    }
    return Response.json(result);
  } catch (error) {
    return managerRouteFailure("manager/job-token", request, error, "Не удалось изменить QR");
  }
}
