import { clearLoginFailures, loginThrottled, noteLoginFailure } from "@/lib/rate-limit";
import { accountLoginThrottled, clearAccountLoginFailures, noteAccountLoginFailure } from "@/lib/login-throttle";
import { getDb } from "@/lib/db";
import { createStaffSession, STAFF_COOKIE_NAME, STAFF_SESSION_SECONDS } from "@/lib/staff-auth";
import { STAFF_DEVICE_COOKIE, STAFF_DEVICE_MAX_AGE_SECONDS } from "@/lib/client-routes";
import { authenticateStaffCredentials } from "@/lib/employees.server";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { NextResponse } from "next/server";
import { z } from "zod";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: сервер должен
// успеть ответить понятной ошибкой раньше, чем платформа оборвёт его молча.
export const maxDuration = 30;

const schema = z.object({
  role: z.enum(["manager", "mechanic", "owner"]),
  // Механик входит логином и паролем, менеджер и владелец — кодом доступа.
  pin: z.string().trim().min(10).max(128).optional(),
  login: z.string().trim().min(3).max(32).optional(),
  password: z.string().min(6).max(128).optional(),
}).refine((value) => Boolean(value.pin) || Boolean(value.login && value.password), {
  message: "Введите логин и пароль",
});
const LOGIN_SCOPE = "staff-login";
const LOGIN_WINDOW_MS = 15 * 60_000;

export async function POST(request: Request) {
  // Счётчик общий с приложением и ведётся по x-real-ip, который проставляет
  // платформа: на первом элементе x-forwarded-for лимит обходился ротацией
  // заголовка, а подстановка чужого адреса позволяла заблокировать вход
  // настоящему менеджеру. Считаются только неудачи — успешный вход сбрасывает.
  const limited = loginThrottled(request, LOGIN_SCOPE, 8);
  if (limited) return limited;

  const parsed = schema.safeParse(await request.json().catch(() => null));
  // Второй счёт — по самой учётной записи. Адресный лимит подбор не
  // останавливает: адрес меняется ротацией прокси, а логин механика остаётся
  // тем же, и пароль перебирается словарём без всяких помех.
  const accountLimited = parsed.success ? accountLoginThrottled(parsed.data.login) : null;
  if (accountLimited) return accountLimited;

  let identity: Awaited<ReturnType<typeof authenticateStaffCredentials>> = null;
  try {
    identity = parsed.success ? await authenticateStaffCredentials(parsed.data) : null;
  } catch (error) {
    // База не ответила — это не «неверный пароль» и не авария кода: человеку
    // нужно сказать, что случилось, и дать попробовать ещё раз.
    console.error("[staff/login] проверка учётных данных не удалась", error);
    return NextResponse.json({
      error: describeDatabaseError(error) ?? (error instanceof DatabaseUnavailableError ? error.message : "Сервер временно недоступен — попробуйте через несколько секунд"),
    }, { status: 503 });
  }
  if (!parsed.success || !identity) {
    noteLoginFailure(request, LOGIN_SCOPE, LOGIN_WINDOW_MS);
    if (parsed.success) noteAccountLoginFailure(parsed.data.login);
    return NextResponse.json({ error: "Неверный код доступа" }, { status: 401 });
  }

  let token: string;
  let employeeName: string | undefined;
  try {
    if (identity.role === "mechanic") {
      const employee = await getDb().prepare(`SELECT name FROM employees
        WHERE id=? AND role='mechanic' AND active=1`).get(identity.employeeId) as { name: string } | undefined;
      if (!employee) throw new Error("Механик из конфигурации не найден или отключён");
      employeeName = employee.name;
    }
    token = createStaffSession(identity.role, identity.employeeId);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Доступ не настроен" }, { status: 503 });
  }
  clearLoginFailures(request, LOGIN_SCOPE);
  clearAccountLoginFailures(parsed.data.login);
  const response = NextResponse.json({
    status: "authorized",
    role: identity.role,
    employeeId: identity.employeeId,
    employeeName,
  });
  response.cookies.set(STAFF_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: STAFF_SESSION_SECONDS,
  });
  // Подсказка «здесь работает сотрудник» живёт год, дольше сессии: по ней
  // установленное приложение утром открывает вход сотрудника, а не кабинет
  // клиента (см. rootRedirectUrl). Доступа она не даёт — только маршрут.
  response.cookies.set(STAFF_DEVICE_COOKIE, identity.role, {
    httpOnly: false,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: STAFF_DEVICE_MAX_AGE_SECONDS,
  });
  return response;
}
