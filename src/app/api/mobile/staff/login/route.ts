import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { createStaffSession, STAFF_SESSION_SECONDS } from "@/lib/staff-auth";
import { authenticateStaffCredentials } from "@/lib/employees.server";
import { clearLoginFailures, loginThrottled, noteLoginFailure } from "@/lib/rate-limit";
import { accountLoginThrottled, clearAccountLoginFailures, noteAccountLoginFailure } from "@/lib/login-throttle";
import { z } from "zod";

export const runtime = "nodejs";

const schema = z.object({
  role: z.enum(["manager", "mechanic", "owner"]),
  // Механик входит логином и паролем, менеджер и владелец — кодом доступа.
  pin: z.string().trim().min(10).max(128).optional(),
  login: z.string().trim().min(3).max(32).optional(),
  password: z.string().min(6).max(128).optional(),
}).refine((value) => Boolean(value.pin) || Boolean(value.login && value.password), {
  message: "Введите логин и пароль",
});
/** Тот же ключ, что у входа на сайте: вход один, и бюджет попыток должен быть общий. */
const LOGIN_SCOPE = "staff-login";

/**
 * Вход сотрудника из приложения: тот же PIN, что и на сайте, но сессия
 * отдаётся токеном для заголовка Authorization: Bearer — все существующие
 * роуты менеджера/механика/владельца его принимают.
 */
export async function POST(request: Request) {
  // Счётчик тот же, что у входа на сайте: со своим у приложения выходило вдвое
  // больше попыток с одного адреса, и подбор просто переезжал сюда.
  const limited = loginThrottled(request, LOGIN_SCOPE, 8);
  if (limited) return limited;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  // Отдельный счёт по учётной записи: адрес подбирающий меняет, логин — нет.
  const accountLimited = parsed.success ? accountLoginThrottled(parsed.data.login) : null;
  if (accountLimited) return accountLimited;
  let identity: Awaited<ReturnType<typeof authenticateStaffCredentials>> = null;
  try {
    identity = parsed.success ? await authenticateStaffCredentials(parsed.data) : null;
  } catch (error) {
    // На сайте этот случай уже разобран, а здесь проверка стояла голой: при
    // недоступной базе вход из приложения падал необработанным 500, и механик
    // видел не «база не ответила», а пустой экран. Неудачей это не считается —
    // счётчик попыток трогать нельзя, человек ни в чём не виноват.
    console.error("[mobile/staff/login] проверка учётных данных не удалась", error);
    return Response.json({
      error: describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : "Сервер временно недоступен — попробуйте через несколько секунд"),
    }, { status: 503 });
  }
  if (!parsed.success || !identity) {
    noteLoginFailure(request, LOGIN_SCOPE, 15 * 60_000);
    if (parsed.success) noteAccountLoginFailure(parsed.data.login);
    return Response.json({ error: "Неверный код доступа" }, { status: 401 });
  }
  clearLoginFailures(request, LOGIN_SCOPE);
  clearAccountLoginFailures(parsed.data.login);
  try {
    let employeeName: string | undefined;
    if (identity.role === "mechanic") {
      const employee = await getDb().prepare("SELECT name FROM employees WHERE id=? AND role='mechanic' AND active=1").get(identity.employeeId) as { name: string } | undefined;
      if (!employee) throw new Error("Механик из конфигурации не найден или отключён");
      employeeName = employee.name;
    }
    const token = createStaffSession(identity.role, identity.employeeId);
    return Response.json({ token, role: identity.role, employeeId: identity.employeeId, employeeName, expiresInSeconds: STAFF_SESSION_SECONDS });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Доступ не настроен" }, { status: 503 });
  }
}
