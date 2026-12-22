import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Клиент не должен попадать в служебную часть.
 *
 * Жалоба владельца: клиент открывает ссылку из WhatsApp или установленное
 * приложение — и видит меню сотрудников с «Приёмкой» и вход с паролем. Здесь
 * проверяется весь путь: единый список клиентских адресов, то, что proxy не
 * закрывает их входом сотрудника, что «/» без сессии сотрудника уводит в
 * кабинет клиента (с сохранённым ?source=app), а с сессией — пускает на
 * рабочий стол, и что стартовая страница манифеста ведёт клиента к себе.
 *
 * Запуск: node --test --experimental-strip-types tests/client-routes.test.ts
 */

delete process.env.ALLOW_INSECURE_LOCAL_DEV;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-client-routes-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) return { url: pathToFileURL(path.resolve(`src/${specifier.slice(2)}.ts`)).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { CLIENT_HOME_PATH, CLIENT_ROUTE_PREFIXES, clientHomeUrl, clientInvitePath, isClientRoute, STAFF_DEVICE_COOKIE, FORGET_STAFF_DEVICE_COOKIE } = await import("../src/lib/client-routes.ts");
const { proxy, config } = await import("../src/proxy.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../src/lib/staff-auth.ts");
const { NextRequest } = await import("next/server.js");
const { default: manifest } = await import("../src/app/manifest.ts");

const ORIGIN = "https://nnn.local";

/** Страницы, куда клиент попадает по ссылкам: приглашение, вход, гараж, бланк, оценка, установка. */
const CLIENT_PAGES = [
  "/client",
  "/client/login",
  "/client/garage",
  "/client/invite/secret_abc",
  "/invite/secret_abc",
  "/client/blank/42",
  "/client/car/7",
  "/rate/token_abc",
  "/app",
];

function call(pathname: string, cookie?: string) {
  const request = new NextRequest(`${ORIGIN}${pathname}`, { headers: cookie ? { cookie } : {} });
  return proxy(request);
}

function staffCookie(role: "manager" | "mechanic" | "owner") {
  const session = role === "mechanic" ? createStaffSession(role, 5) : createStaffSession(role);
  return `${STAFF_COOKIE_NAME}=${encodeURIComponent(session)}`;
}

/** Та же семантика, что у matcher Next для наших записей: «/» — ровно корень, «/x/:path*» — /x и всё внутри. */
function matcherRegExp(pattern: string) {
  if (pattern === "/") return /^\/$/;
  assert.ok(pattern.endsWith("/:path*"), `незнакомая форма matcher: ${pattern}`);
  const base = pattern.slice(0, -"/:path*".length).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${base}(?:/.*)?$`);
}

test("клиентские адреса: сами разделы и всё внутри них, без ложных совпадений", () => {
  for (const pathname of CLIENT_PAGES) assert.equal(isClientRoute(pathname), true, pathname);
  for (const pathname of ["/", "/manager", "/mechanic/shift", "/owner/day", "/storage", "/vin-lookup", "/staff-login", "/apple", "/application", "/clients", "/rates", "/invites", "/api/client/summary"]) {
    assert.equal(isClientRoute(pathname), false, pathname);
  }
});

test("каждый клиентский раздел существует в src/app — переименование не сломает список молча", () => {
  for (const prefix of CLIENT_ROUTE_PREFIXES) {
    assert.ok(fs.existsSync(path.resolve(`src/app${prefix}`)), `нет папки src/app${prefix}`);
  }
  assert.ok(isClientRoute(CLIENT_HOME_PATH), "кабинет клиента сам должен быть клиентским адресом");
});

test("proxy не закрывает клиентские страницы входом сотрудника (кроме /client/register)", () => {
  const matchers = config.matcher.map(matcherRegExp);
  for (const pathname of CLIENT_PAGES) {
    assert.equal(matchers.some((matcher) => matcher.test(pathname)), false, `${pathname} попадает в proxy`);
  }
  // Заведение машины — работа сотрудника; клиенту кабинет выдаёт приглашение.
  assert.ok(matchers.some((matcher) => matcher.test("/client/register")));
  const response = call("/client/register");
  assert.equal(response.status, 307);
  const location = new URL(String(response.headers.get("location")));
  assert.equal(location.pathname, "/staff-login");
  assert.equal(location.searchParams.get("next"), "/client/register");
});

test("«/» без сессии сотрудника уводит в кабинет клиента и сохраняет ?source=app", () => {
  const response = call("/?source=app");
  assert.equal(response.status, 307);
  const location = new URL(String(response.headers.get("location")));
  assert.equal(location.origin, ORIGIN);
  assert.equal(location.pathname, CLIENT_HOME_PATH);
  assert.equal(location.search, "?source=app");

  const plain = new URL(String(call("/").headers.get("location")));
  assert.equal(`${plain.pathname}${plain.search}`, CLIENT_HOME_PATH);
});

test("«/»: служебные параметры в кабинет не переносятся", () => {
  const target = clientHomeUrl(`${ORIGIN}/?_rsc=abc123&source=app&next=/owner`);
  assert.equal(`${target.pathname}${target.search}`, `${CLIENT_HOME_PATH}?source=app`);
});

test("«/» с сессией сотрудника любой роли — рабочий стол как раньше", () => {
  for (const role of ["manager", "owner", "mechanic"] as const) {
    const response = call("/?source=app", staffCookie(role));
    assert.equal(response.headers.get("x-middleware-next"), "1", role);
    assert.equal(response.headers.get("location"), null, role);
  }
});

test("«/» с поддельной сессией — как без сессии", () => {
  const forged = `${STAFF_COOKIE_NAME}=${encodeURIComponent(`${Buffer.from(JSON.stringify({ role: "owner", exp: 9_999_999_999, nonce: "forged-nonce", version: 2 })).toString("base64url")}.bad`)}`;
  const response = call("/", forged);
  assert.equal(response.status, 307);
  assert.equal(new URL(String(response.headers.get("location"))).pathname, CLIENT_HOME_PATH);
});

test("установленное приложение: старт без сессии ведёт в кабинет клиента, клиентский ярлык — клиентский адрес", () => {
  const app = manifest();
  const start = new URL(String(app.start_url), ORIGIN);
  const response = call(`${start.pathname}${start.search}`);
  assert.equal(response.status, 307);
  assert.equal(new URL(String(response.headers.get("location"))).pathname, CLIENT_HOME_PATH);
  assert.equal(app.id, "/", "id менять нельзя — браузер перестанет узнавать установленные приложения");
  const clientShortcut = app.shortcuts?.find((shortcut) => shortcut.short_name === "Клиент");
  assert.ok(clientShortcut, "нет клиентского ярлыка");
  assert.ok(isClientRoute(new URL(clientShortcut.url, ORIGIN).pathname));
});

test("оболочка снимает меню сотрудников по общему списку клиентских адресов", () => {
  const shell = fs.readFileSync(path.resolve("src/components/workspace-shell.tsx"), "utf8");
  assert.match(shell, /from "@\/lib\/client-routes"/);
  assert.match(shell, /if \(isClientRoute\(pathname\)\) \{\s*return <div className="client-root">/);
});

test("приглашение уходит на /invite/<ключ> — вне /client, который старые сборки приложения перехватывают", () => {
  assert.equal(clientInvitePath("AbC_123-xyz"), "/invite/AbC_123-xyz");
  assert.ok(isClientRoute(clientInvitePath("AbC_123-xyz")), "страница приглашения рисуется без меню сотрудников");
  assert.equal(clientInvitePath("x").startsWith("/client/"), false, "App Links старых APK (pathPrefix /client) его не ловят");
  assert.ok(fs.existsSync(path.resolve("src/app/invite/[token]/page.tsx")), "страница /invite/[token] есть");
  // Все места, где выписывают приглашение, строят адрес через clientInvitePath.
  for (const file of [
    "src/app/api/manager/client-invite/route.ts",
    "src/app/api/manager/intake/route.ts",
    "src/app/api/manager/job-item-cancel/route.ts",
    "src/app/api/manager/vehicle-transfer/route.ts",
    "src/app/api/mechanic/complete-job/route.ts",
  ]) {
    const source = fs.readFileSync(path.resolve(file), "utf8");
    assert.equal(source.includes("/client/invite/$"), false, `${file} строит старую ссылку /client/invite/…`);
    assert.ok(source.includes("clientInvitePath("), `${file} не использует clientInvitePath`);
  }
});

test("устройство сотрудника: «/» без сессии ведёт на вход сотрудника нужной роли, а не в кабинет клиента", () => {
  for (const [role, home] of [["manager", "/manager"], ["owner", "/owner"], ["mechanic", "/mechanic"]] as const) {
    const response = call("/?source=app", `${STAFF_DEVICE_COOKIE}=${role}`);
    assert.equal(response.status, 307, role);
    const location = new URL(String(response.headers.get("location")));
    assert.equal(location.pathname, "/staff-login", role);
    assert.equal(location.searchParams.get("next"), home, role);
  }
  // Подсказка — только маршрут: с ней и без сессии никаких служебных страниц.
  const guarded = call("/owner", `${STAFF_DEVICE_COOKIE}=owner`);
  assert.equal(new URL(String(guarded.headers.get("location"))).pathname, "/staff-login");
  // Мусор в подсказке — как её отсутствие.
  const junk = call("/", `${STAFF_DEVICE_COOKIE}=admin`);
  assert.equal(new URL(String(junk.headers.get("location"))).pathname, CLIENT_HOME_PATH);
  // С живой сессией — рабочий стол, подсказка не мешает.
  const withSession = call("/", `${staffCookie("manager")}; ${STAFF_DEVICE_COOKIE}=manager`);
  assert.equal(withSession.headers.get("x-middleware-next"), "1");
});

test("подсказку ставит вход сотрудника, стирает ссылка «Я клиент»", () => {
  const loginRoute = fs.readFileSync(path.resolve("src/app/api/staff/login/route.ts"), "utf8");
  assert.match(loginRoute, /cookies\.set\(STAFF_DEVICE_COOKIE, identity\.role/);
  assert.match(FORGET_STAFF_DEVICE_COOKIE, /^nnn_staff_device=; Max-Age=0; Path=\//);
  const staffLogin = fs.readFileSync(path.resolve("src/app/staff-login/page.tsx"), "utf8");
  assert.match(staffLogin, /document\.cookie = FORGET_STAFF_DEVICE_COOKIE/);
});

test("клиентские страницы этой части и манифест не просят ИИН", () => {
  for (const file of ["src/app/app/page.tsx", "src/app/rate/[token]/page.tsx", "src/app/manifest.ts", "src/app/staff-login/page.tsx"]) {
    const source = fs.readFileSync(path.resolve(file), "utf8");
    assert.equal(/ИИН/i.test(source), false, `${file} упоминает ИИН`);
  }
});
