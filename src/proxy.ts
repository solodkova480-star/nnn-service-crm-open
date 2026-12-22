import { rootRedirectUrl, STAFF_DEVICE_COOKIE } from "@/lib/client-routes";
import { isStaffRequest } from "@/lib/staff-auth";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

export function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  // «/» — рабочий стол сотрудников, но с него же стартует установленное
  // приложение (manifest: start_url "/?source=app"). Клиент, открывший его на
  // ПК или телефоне, видел меню с «Приёмкой» и кнопку «Войти» с паролем.
  // Поэтому без сессии сотрудника — любой роли — «/» сразу уводит в кабинет
  // клиента; сотрудник с сессией видит рабочий стол как раньше. Устройство,
  // с которого уже входил сотрудник (подсказка STAFF_DEVICE_COOKIE), после
  // истечения 12-часовой сессии ведём на вход сотрудника, а не клиента.
  if (path === "/") {
    if (isStaffRequest(request)) return NextResponse.next();
    return NextResponse.redirect(rootRedirectUrl(request.url, request.cookies.get(STAFF_DEVICE_COOKIE)?.value));
  }
  const roles = path.startsWith("/owner")
    ? ["owner"] as const
    : path.startsWith("/mechanic")
      ? ["mechanic", "manager", "owner"] as const
      : ["manager", "owner"] as const;
  if (isStaffRequest(request, [...roles])) return NextResponse.next();
  const login = new URL("/staff-login", request.url);
  login.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
  return NextResponse.redirect(login);
}

export const config = {
  // /client/register — заведение машины сотрудником, клиенту туда не нужно:
  // кабинет клиент получает по ссылке-приглашению из WhatsApp. Остальные
  // клиентские страницы (src/lib/client-routes.ts) сюда не попадают никогда —
  // это сторожит tests/client-routes.test.ts.
  matcher: ["/", "/manager/:path*", "/mechanic/:path*", "/owner/:path*", "/vin-lookup/:path*", "/storage/:path*", "/client/register/:path*"],
};
