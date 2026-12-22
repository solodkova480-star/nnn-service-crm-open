import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { serviceVolumeToleranceMl } from "./service-volume-verification.ts";

export const STAFF_COOKIE_NAME = "nnn_staff_session";
export const STAFF_SESSION_SECONDS = 12 * 60 * 60;
export type StaffRole = "manager" | "mechanic" | "owner";

export type StaffSession = {
  role: StaffRole;
  employeeId?: number;
  exp: number;
  nonce: string;
  version: 2;
};

export type StaffIdentity = { role: StaffRole; employeeId?: number };
type MechanicAccount = { employeeId: number; pin: string };

function rolePin(role: StaffRole) {
  if (role === "manager") return process.env.MANAGER_ACCESS_PIN ?? process.env.STAFF_ACCESS_PIN;
  if (role === "mechanic") return undefined;
  return process.env.OWNER_ACCESS_PIN;
}

const globalForStaffAuth = globalThis as unknown as { legacyPinWarned?: boolean };

function mechanicAccounts(): MechanicAccount[] {
  const configuredAccounts = process.env.MECHANIC_ACCOUNTS_JSON?.trim();
  if (configuredAccounts) {
    try {
      const parsed = JSON.parse(configuredAccounts) as unknown;
      if (!Array.isArray(parsed) || parsed.length > 100) return [];
      const accounts: MechanicAccount[] = [];
      const employeeIds = new Set<number>();
      const pins = new Set<string>();
      for (const entry of parsed) {
        if (!entry || typeof entry !== "object") return [];
        const candidate = entry as Record<string, unknown>;
        const employeeId = Number(candidate.employeeId);
        const pin = typeof candidate.pin === "string" ? candidate.pin : "";
        if (!Number.isSafeInteger(employeeId) || employeeId <= 0 || pin.length < 10 || pin.length > 128) return [];
        if (employeeIds.has(employeeId) || pins.has(pin)) return [];
        employeeIds.add(employeeId);
        pins.add(pin);
        accounts.push({ employeeId, pin });
      }
      return accounts;
    } catch {
      return [];
    }
  }

  // Старый общий код механика (MECHANIC_ACCESS_PIN + MECHANIC_EMPLOYEE_ID)
  // больше не принимается (аудит 30.09, SEC-07). Механики входят логином и
  // паролем, которые заводит владелец; общий код, который знает весь цех и
  // который не отозвать без правки Vercel и перевыкладки, записывал любую
  // работу на одного человека. Переменная, если осталась, ничего не открывает —
  // только напоминание в журнале её удалить.
  if (process.env.MECHANIC_ACCESS_PIN && !globalForStaffAuth.legacyPinWarned) {
    globalForStaffAuth.legacyPinWarned = true;
    console.warn("[staff-auth] MECHANIC_ACCESS_PIN больше не действует — удалите MECHANIC_ACCESS_PIN и MECHANIC_EMPLOYEE_ID из переменных окружения");
  }
  return [];
}

export function configuredMechanicEmployeeIds() {
  return mechanicAccounts().map((account) => account.employeeId);
}

function configured(role?: StaffRole) {
  const secretReady = (process.env.STAFF_SESSION_SECRET?.length ?? 0) >= 32;
  if (!secretReady) return false;
  if (!role) return true;
  // Механик входит по логину и паролю из базы, поэтому переменные окружения
  // для его роли больше ничего не решают — они лишь старый запасной путь.
  if (role === "mechanic") return true;
  return (rolePin(role)?.length ?? 0) >= 10;
}

function signature(payload: string) {
  const secret = process.env.STAFF_SESSION_SECRET;
  if (!secret) return "";
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function equal(left: string, right: string) {
  const leftDigest = createHmac("sha256", "nnn-constant-time").update(left).digest();
  const rightDigest = createHmac("sha256", "nnn-constant-time").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function cookieValue(request: Request) {
  // Мобильное приложение передаёт ту же сессию заголовком Authorization.
  const authorization = request.headers.get("authorization") ?? "";
  if (/^Bearer\s+/i.test(authorization)) return authorization.replace(/^Bearer\s+/i, "").trim();
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === STAFF_COOKIE_NAME) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return "";
      }
    }
  }
  return "";
}

export function verifyStaffPin(pin: string, role: StaffRole) {
  return Boolean(authenticateStaffPin(pin, role));
}

export function authenticateStaffPin(pin: string, role: StaffRole): StaffIdentity | null {
  if (!configured(role)) return null;
  if (role === "mechanic") {
    let matchedEmployeeId: number | undefined;
    for (const account of mechanicAccounts()) {
      if (equal(pin, account.pin)) matchedEmployeeId = account.employeeId;
    }
    return matchedEmployeeId ? { role, employeeId: matchedEmployeeId } : null;
  }
  const expected = rolePin(role);
  return expected && equal(pin, expected) ? { role } : null;
}

export function createStaffSession(role: StaffRole, employeeId?: number) {
  if (!configured(role)) throw new Error("Доступ для этой роли не настроен");
  if (role === "mechanic") {
    if (!Number.isSafeInteger(employeeId) || Number(employeeId) <= 0) throw new Error("Не указан механик для сессии");
  }
  const session: StaffSession = {
    role,
    employeeId: role === "mechanic" ? employeeId : undefined,
    exp: Math.floor(Date.now() / 1000) + STAFF_SESSION_SECONDS,
    nonce: randomBytes(12).toString("base64url"),
    version: 2,
  };
  const payload = Buffer.from(JSON.stringify(session), "utf8").toString("base64url");
  return `${payload}.${signature(payload)}`;
}

export function readStaffSession(value: string, allowedRoles: StaffRole[] = ["manager", "mechanic", "owner"]): StaffSession | null {
  if (!configured()) return null;
  const [payload, providedSignature, ...extra] = value.split(".");
  if (!payload || !providedSignature || extra.length || !equal(providedSignature, signature(payload))) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<StaffSession>;
    if (session.version !== 2 || !session.role || !allowedRoles.includes(session.role as StaffRole)
      || typeof session.exp !== "number" || session.exp <= Math.floor(Date.now() / 1000)
      || typeof session.nonce !== "string" || session.nonce.length < 8) return null;
    // У механика в сессии обязан быть его номер. Раньше он ещё сверялся со
    // списком из переменных окружения — но механиков теперь заводит владелец в
    // базе, и такая сверка отвергала бы их сессии. Отзыв доступа работает через
    // проверку «механик активен» на самих рабочих роутах.
    if (session.role === "mechanic" && (!Number.isSafeInteger(session.employeeId) || Number(session.employeeId) <= 0)) return null;
    return session as StaffSession;
  } catch {
    return null;
  }
}

export function verifyStaffSession(value: string, allowedRoles: StaffRole[] = ["manager", "mechanic", "owner"]) {
  return Boolean(readStaffSession(value, allowedRoles));
}

function isLoopbackRequest(request: Request) {
  // Заголовкам верить нельзя: и Host, и x-forwarded-host ставит сам отправитель
  // (проверено — Next пробрасывает присланные значения как есть). Поэтому
  // проверка по Host здесь не защита, а лишь отсечка случайных попаданий;
  // настоящая защита — условия в canUseLocalDevBypass ниже.
  const host = (request.headers.get("host") ?? "").split(",")[0].trim();
  return /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host) || /^\[::1\](?::\d+)?$/.test(host);
}

/**
 * Условия, при которых вход без пароля вообще допустим.
 *
 * Раньше «локальность» выводилась из заголовка x-forwarded-host, и любой, кто
 * знал адрес dev-сервера (его выставляют наружу через туннель, чтобы отлаживать
 * приложение на телефоне — см. allowedDevOrigins в next.config.ts), одной
 * строкой «X-Forwarded-Host: localhost» получал права сотрудника.
 *
 * Обмануть заголовки можно всегда, поэтому обход дополнительно привязан к
 * локальной базе разработчика: подключено боевое хранилище (SUPABASE_DB_URL) —
 * обхода нет ни при каких заголовках, и данными клиентов рискнуть нельзя.
 */
function canUseLocalDevBypass(request: Request) {
  if (process.env.NODE_ENV === "production") return false;
  if (process.env.ALLOW_INSECURE_LOCAL_DEV !== "true") return false;
  if (process.env.SUPABASE_DB_URL?.trim()) return false;
  return isLoopbackRequest(request);
}

export function getStaffSession(request: Request, allowedRoles: StaffRole[] = ["manager", "mechanic", "owner"]): StaffSession | null {
  if (canUseLocalDevBypass(request)) {
    // Обход выдаёт ровно ту роль, что указана в LOCAL_DEV_STAFF_ROLE. Раньше при
    // несовпадении код брал allowedRoles[0] — и на роуте «только для владельца»
    // разработчик с ролью менеджера молча получал права владельца.
    const preferredRole = process.env.LOCAL_DEV_STAFF_ROLE as StaffRole | undefined;
    const role = preferredRole ?? "manager";
    if (!allowedRoles.includes(role)) return null;
    const employeeId = role === "mechanic" ? Number(process.env.LOCAL_DEV_MECHANIC_ID) : undefined;
    if (role === "mechanic" && (!Number.isSafeInteger(employeeId) || Number(employeeId) <= 0)) return null;
    return { role, employeeId, exp: Number.MAX_SAFE_INTEGER, nonce: "local-dev", version: 2 };
  }
  return readStaffSession(cookieValue(request), allowedRoles);
}

export function isStaffRequest(request: Request, allowedRoles: StaffRole[] = ["manager", "mechanic", "owner"]) {
  return Boolean(getStaffSession(request, allowedRoles));
}

export class StaffAssignmentError extends Error {
  constructor(message = "Работа назначена другому механику") {
    super(message);
    this.name = "StaffAssignmentError";
  }
}

export class StaffVolumePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaffVolumePolicyError";
  }
}

/**
 * Чужую работу механик не открывает.
 *
 * Пустой механик здесь больше не ошибка: работа может стоять без него, пока
 * менеджер его не назначит. Раньше такого состояния не было вовсе, и функция
 * честно ругалась на «не указан назначенный механик»; теперь это обычная
 * невзятая работа, и решение по ней принимает вызывающий — он же её и
 * забирает. Занятую чужую работу проверка отсекает, как и прежде.
 */
export function assertStaffAssignment(session: StaffSession, assignedMechanicId: number | null | undefined) {
  if (assignedMechanicId === null || assignedMechanicId === undefined) return;
  if (!Number.isSafeInteger(assignedMechanicId) || assignedMechanicId <= 0) throw new StaffAssignmentError("В работе не указан назначенный механик");
  if (session.role === "mechanic" && session.employeeId !== assignedMechanicId) throw new StaffAssignmentError();
}

/** Итог сверки залитого объёма с нормативом: отказа здесь не бывает, только отметка и предупреждение. */
export type ServiceVolumeCheck = {
  ok: true;
  /** Факт вышел за коридор вокруг эталона — в журнале это видно отдельным флагом. */
  override: boolean;
  referenceVolumeMl: number;
  toleranceMl: number;
  minimumMl: number;
  maximumMl: number;
  overrideReason: string;
  /** Текст для журнала и экрана, когда факт вне коридора или сверять было не с чем. */
  warning?: string;
};

const VOLUME_ACTOR_LABEL: Record<StaffRole, string> = { mechanic: "механик", manager: "менеджер", owner: "владелец" };

/**
 * Сверка фактического объёма с коридором вокруг эталона.
 *
 * Центр коридора — не то, что набрали на стойке, а эталон, сохранённый при
 * приёмке (`referenceVolumeMl`): сверенная по справочнику ёмкость либо
 * сознательное отступление менеджера. Для старых заказов, оформленных до
 * появления эталона, центром остаётся норматив.
 *
 * Раньше выход за коридор был отказом: механику 403 «нужен менеджер», менеджеру
 * 400 без письменной причины. В цехе это значило, что масло уже в машине, а
 * работу не закрыть — механик либо звал менеджера, либо вписывал норматив
 * вместо факта, и склад расходился с бочкой. Владелец решил: литраж выбирает
 * сервис, справочник — только информация. Поэтому факт принимается любой, а
 * отклонение уходит предупреждением в журнал вместе с тем, кто его указал, и
 * причиной, если её написали. Разбирать спорные случаи — по журналу, а не
 * стоять с клиентом у подъёмника.
 *
 * Отказ остаётся один — на мусор вместо объёма (ноль, минус, не число): это
 * не выбор сервиса, а сломанный запрос.
 */
export function authorizeServiceVolume(input: {
  session: StaffSession;
  expectedVolumeMl: number;
  actualVolumeMl: number;
  referenceVolumeMl?: number | null;
  overrideReason?: string;
}): ServiceVolumeCheck {
  const actualVolumeMl = Math.round(Number(input.actualVolumeMl));
  if (!Number.isSafeInteger(actualVolumeMl) || actualVolumeMl <= 0) {
    throw new StaffVolumePolicyError("Укажите фактический объём — целое число миллилитров больше нуля");
  }
  const overrideReason = input.overrideReason?.trim() ?? "";
  const actor = VOLUME_ACTOR_LABEL[input.session.role] ?? input.session.role;
  const expectedVolumeMl = Math.round(Number(input.expectedVolumeMl));
  const declaredReference = Math.round(Number(input.referenceVolumeMl ?? 0));
  const referenceVolumeMl = Number.isSafeInteger(declaredReference) && declaredReference > 0
    ? declaredReference
    : Number.isSafeInteger(expectedVolumeMl) && expectedVolumeMl > 0 ? expectedVolumeMl : 0;
  // Норматив у позиции не записан (старая или битая строка): сверять не с
  // чем, но и держать работу из-за этого нельзя — факт принимается как есть.
  if (referenceVolumeMl <= 0) {
    return {
      ok: true, override: false, referenceVolumeMl: actualVolumeMl, toleranceMl: 0, minimumMl: actualVolumeMl, maximumMl: actualVolumeMl,
      overrideReason,
      warning: `Норматив объёма у позиции не записан — принят фактический объём ${actualVolumeMl} мл, указал ${actor}`,
    };
  }
  const toleranceMl = serviceVolumeToleranceMl(referenceVolumeMl);
  const minimumMl = Math.max(1, referenceVolumeMl - toleranceMl);
  const maximumMl = referenceVolumeMl + toleranceMl;
  const override = actualVolumeMl < minimumMl || actualVolumeMl > maximumMl;
  if (!override) return { ok: true, override: false, referenceVolumeMl, toleranceMl, minimumMl, maximumMl, overrideReason: "" };
  return {
    ok: true, override: true, referenceVolumeMl, toleranceMl, minimumMl, maximumMl, overrideReason,
    warning: `Объём ${actualVolumeMl} мл вне коридора ${minimumMl}–${maximumMl} мл (эталон ${referenceVolumeMl} мл) — записан фактический, указал ${actor}${overrideReason ? `: ${overrideReason}` : ", причина не указана"}`,
  };
}

export function staffAuditIdentity(session: StaffSession) {
  return session.role === "mechanic"
    ? { actorType: "employee", actorId: session.employeeId as number }
    : { actorType: session.role, actorId: session.role };
}

export function staffUnauthorized() {
  return Response.json({ error: "Нужен вход сотрудника" }, { status: 401 });
}
