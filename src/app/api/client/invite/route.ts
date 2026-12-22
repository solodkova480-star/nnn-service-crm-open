import { getDb } from "@/lib/db";
import { rateLimitResponse } from "@/lib/rate-limit";
import { readInvite, acceptInvite, InviteError } from "@/lib/client-invites.server";
import { withClientSession } from "@/lib/client-cookie";
import { getClientAccount } from "@/lib/mobile-auth.server";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * Приглашение глазами клиента: проверить ссылку и завести по ней кабинет.
 *
 * GET показывает, кому выписано приглашение, — человек должен увидеть своё имя
 * и понять, что попал куда надо. Телефон показывается не целиком: ссылку могли
 * переслать, и незачем раскрывать номер тому, кто её открыл случайно.
 *
 * POST принимает логин с паролем и сразу впускает в кабинет: заставлять
 * человека вводить пароль второй раз подряд незачем.
 */

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "телефон";
  return `···${digits.slice(-4)}`;
}

export async function GET(request: Request) {
  const limited = rateLimitResponse(request, "client-invite-read", 30, 15 * 60_000);
  if (limited) return limited;
  const secret = new URL(request.url).searchParams.get("token")?.trim() ?? "";
  const invite = await readInvite(secret, getDb());
  if (!invite) {
    return Response.json({ error: "Ссылка не действует: срок истёк или по ней уже зашли" }, { status: 404 });
  }
  return Response.json({
    name: invite.name,
    phone: maskPhone(invite.phone),
    hasVehicle: Boolean(invite.vehicleId),
  }, { headers: { "Cache-Control": "no-store" } });
}

const acceptSchema = z.object({
  token: z.string().trim().min(20).max(200),
  login: z.string().trim().min(3).max(32),
  password: z.string().min(6).max(200),
});

export async function POST(request: Request) {
  const limited = rateLimitResponse(request, "client-invite-accept", 10, 15 * 60_000);
  if (limited) return limited;
  const body = acceptSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return Response.json({ error: "Придумайте логин от 3 знаков и пароль от 6 знаков" }, { status: 400 });
  }
  try {
    const result = await acceptInvite({
      secret: body.data.token,
      login: body.data.login,
      password: body.data.password,
    }, getDb());
    // Сессия ставится сразу: человек только что придумал пароль, заставлять
    // его вводить тот же пароль второй раз подряд незачем.
    //
    // Токен и аккаунт уходят и в теле ответа — для Android-приложения. Ссылки
    // /client/* из WhatsApp открываются в нём, если оно установлено, и
    // приглашение принимается прямо там; cookie приложение не читает, ему
    // нужен токен, как после обычного входа.
    const account = await getClientAccount(new Request(request.url, { headers: { authorization: `Bearer ${result.token}` } }))
      .catch(() => null);
    return withClientSession({ ok: true, name: result.name, token: result.token, account }, result.token);
  } catch (error) {
    const message = error instanceof InviteError ? error.message : "Не удалось создать кабинет";
    return Response.json({ error: message }, { status: error instanceof InviteError ? 400 : 500 });
  }
}
