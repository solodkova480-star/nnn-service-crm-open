import { audit, getDb } from "@/lib/db";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { changeClientLogin, ensureMobileSchema, hashPassword, MobileAuthError, setClientLogin } from "@/lib/mobile-auth.server";
import { accountsByPhone, pickAccountForPhone } from "@/lib/password-reset.server";
import { z } from "zod";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

export const runtime = "nodejs";

/**
 * Сброс пароля приложения клиента менеджером — тот, к которому отправляет
 * страница входа: «номер сменился или код не приходит — менеджер на точке
 * сбросит пароль».
 *
 * Кабинет ищется по телефону (кнопка на стойке шлёт только его), по логину
 * (когда на номере несколько кабинетов) или по ИИН — это поле осталось ради
 * совместимости, в интерфейсе его нет. Раньше при двух аккаунтах на номер
 * маршрут требовал «укажите ИИН нужного», а у кабинета по приглашению ИИН нет
 * вовсе: типичная пара «старая регистрация по ИИН + кабинет по ссылке»
 * сбросу не поддавалась. Теперь выбор тот же, что у «Забыли пароль?»:
 * единственный подтверждённый кабинет номера.
 *
 * У старого кабинета без логина войти после сброса нечем — пароль есть, а
 * логина нет. Поэтому для него маршрут просит логин (code: login_required),
 * менеджер придумывает его вместе с клиентом, и он сохраняется вместе с
 * паролем.
 *
 * С 12.10.2026 здесь же меняется логин (просьба менеджера: «чтобы можно было
 * пароль клиенту менять — и логин»). Карточка клиента шлёт customerId —
 * кабинет тот же, что она показывает. Пароль и логин меняются вместе или по
 * отдельности: пустой пароль — пароль прежний.
 */
const schema = z.object({
  customerId: z.number().int().positive().optional(),
  iin: z.string().trim().regex(/^\d{12}$/).optional(),
  phone: z.string().trim().min(10).max(24).optional(),
  login: z.string().trim().min(3).max(32).optional(),
  newLogin: z.string().trim().min(1).max(64).optional(),
  newPassword: z.string().min(6).max(64).optional(),
});

type Account = { id: number; name: string; login: string | null };

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const actor = staffAuditIdentity(session);
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || (!parsed.data.customerId && !parsed.data.iin && !parsed.data.phone && !parsed.data.login)
    || (!parsed.data.newPassword && !parsed.data.newLogin)) {
    return Response.json({ error: "Укажите новый пароль (от 6 символов) или новый логин клиента" }, { status: 400 });
  }
  const db = getDb();
  // Сброс пароля идёт целиком под разбором отказов: раньше всё, кроме
  // «несколько аккаунтов на телефон», улетало из маршрута наружу пустым 500 —
  // менеджер видел аварию без текста и нажимал ещё раз, хотя пароль мог быть
  // уже сменён, а все сессии клиента отозваны.
  try {
    await ensureMobileSchema(db);
    let account: Account | undefined;
    if (parsed.data.customerId) {
      // Тот же кабинет, что показывает карточка клиента (customer-search).
      account = await db.prepare(`SELECT id, name, login FROM client_accounts
          WHERE customer_id = ? AND customer_link_status = 'confirmed' ORDER BY id LIMIT 1`)
        .get<Account>(parsed.data.customerId);
    } else if (parsed.data.login) {
      account = await db.prepare("SELECT id, name, login FROM client_accounts WHERE login = ?")
        .get<Account>(parsed.data.login.toLowerCase());
    } else if (parsed.data.iin) {
      account = await db.prepare("SELECT id, name, login FROM client_accounts WHERE iin = ?").get<Account>(parsed.data.iin);
    } else {
      const rows = await accountsByPhone(db, parsed.data.phone ?? "");
      account = pickAccountForPhone(rows);
      if (!account && rows.length > 1) {
        // Несколько подтверждённых кабинетов (муж и жена на одном номере):
        // различаем по имени и логину — ИИН менеджер не спрашивает.
        const list = rows.map((row) => `${row.name} (${row.login ? `логин ${row.login}` : "без логина"})`).join("; ");
        return Response.json({
          code: "ambiguous_account",
          error: `На этот телефон несколько кабинетов: ${list}. Укажите логин нужного.`,
        }, { status: 409 });
      }
    }
    if (!account) return Response.json({ error: "Кабинет клиента не найден — пригласите клиента ссылкой из WhatsApp" }, { status: 404 });

    let login = account.login;
    let loginChanged = false;
    if (login && parsed.data.newLogin) {
      try {
        const next = await changeClientLogin(account.id, parsed.data.newLogin, db, { type: actor.actorType, id: actor.actorId });
        loginChanged = next !== login;
        login = next;
      } catch (error) {
        if (error instanceof MobileAuthError) return Response.json({ code: "login_invalid", error: error.message }, { status: 409 });
        throw error;
      }
    }
    if (!login) {
      if (!parsed.data.newLogin) {
        return Response.json({
          code: "login_required",
          error: `У кабинета ${account.name} ещё нет логина — придумайте его вместе с клиентом, иначе войти по новому паролю будет нечем.`,
        }, { status: 409 });
      }
      try {
        login = await setClientLogin(account.id, parsed.data.newLogin, db, { type: actor.actorType, id: actor.actorId });
        loginChanged = true;
      } catch (error) {
        if (error instanceof MobileAuthError) return Response.json({ code: "login_invalid", error: error.message }, { status: 409 });
        throw error;
      }
    }
    if (parsed.data.newPassword) {
      // Вместе с паролем поднимаем поколение токенов — выданные ранее токены
      // приложения (90 дней) перестают действовать на всех устройствах.
      await db.prepare("UPDATE client_accounts SET password_hash = ?, token_version = token_version + 1 WHERE id = ?").run(hashPassword(parsed.data.newPassword), account.id);
      // Пароль уже сменён: сбой записи в журнал не повод отвечать менеджеру
      // отказом и вынуждать его менять пароль второй раз.
      await audit(actor.actorType, actor.actorId, "client_password_reset", "client_account", account.id, {}).catch(() => undefined);
    }
    // Логин возвращаем, чтобы менеджер продиктовал клиенту и его: «забыл
    // логин» у клиента бывает так же часто, как «забыл пароль».
    return Response.json({ reset: Boolean(parsed.data.newPassword), passwordChanged: Boolean(parsed.data.newPassword), loginChanged, name: account.name, login });
  } catch (error) {
    return managerRouteFailure("manager/client-password", request, error, "Не удалось сбросить пароль клиента");
  }
}
