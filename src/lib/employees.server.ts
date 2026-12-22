import "server-only";

import { audit, getDb } from "@/lib/db";
import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";
import { hashPasswordAsync, UNMATCHABLE_PASSWORD_HASH, verifyPasswordAsync } from "@/lib/password";
import { normalizePhone } from "@/lib/phone";
import { authenticateStaffPin, configuredMechanicEmployeeIds, type StaffIdentity, type StaffRole } from "@/lib/staff-auth";

/**
 * Учётные записи механиков.
 *
 * Раньше механики жили в переменных окружения: чтобы завести человека, нужно
 * было править MECHANIC_ACCOUNTS_JSON в Vercel и передеплоить. Владелец так не
 * работает. Теперь он заводит механика в своей панели — ФИО, телефон, логин и
 * пароль, — и только после этого механик может войти. Старые коды из окружения
 * продолжают действовать, пока владелец не переведёт людей на логины.
 */

export type MechanicAccount = {
  id: number;
  name: string;
  phone: string;
  login: string;
  active: boolean;
  /** Владелец задал пароль — механик может войти по логину. */
  hasPassword: boolean;
  /** Вход по коду из переменных окружения (старая схема). */
  legacyPin: boolean;
  createdAt: string | null;
  lastLoginAt: string | null;
};

export class EmployeeError extends Error {}

const globalForEmployees = globalThis as unknown as { employeeSchemaReady?: Promise<void> };

/** Поля учётной записи добавляются к employees на лету — как и остальные поздние колонки. */
export async function ensureEmployeeSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForEmployees.employeeSchemaReady) return globalForEmployees.employeeSchemaReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'employees'
          AND column_name IN ('phone', 'login', 'password_hash', 'created_at', 'last_login_at')`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 5) return true;
    }
    const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    for (const [column, definition] of [
      ["phone", "TEXT NOT NULL DEFAULT ''"],
      ["login", "TEXT"],
      ["password_hash", "TEXT"],
      ["created_at", `${stamp}`],
      ["last_login_at", `${stamp}`],
    ] as const) {
      await db.prepare(`ALTER TABLE employees ${clause} ${column} ${definition}`).run().catch(() => undefined);
    }
    // Логин уникален среди тех, у кого он задан.
    await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_login ON employees(login) WHERE login IS NOT NULL")
      .run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForEmployees.employeeSchemaReady === pending) globalForEmployees.employeeSchemaReady = undefined;
      console.warn("[schema] employees: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForEmployees.employeeSchemaReady === pending) globalForEmployees.employeeSchemaReady = undefined;
      throw error;
    });
    globalForEmployees.employeeSchemaReady = pending;
    return pending;
  }
  await run();
}

/** Логин: латиница, цифры, точка, дефис и подчёркивание — чтобы его можно было продиктовать. */
export function normalizeLogin(value: string): string {
  return String(value ?? "").trim().toLowerCase();
}

function assertLogin(login: string) {
  if (!/^[a-z0-9._-]{3,32}$/.test(login)) {
    throw new EmployeeError("Логин — от 3 до 32 символов: латиница, цифры, точка, дефис или подчёркивание");
  }
}

function assertPassword(password: string) {
  if (String(password ?? "").length < 6) throw new EmployeeError("Пароль — минимум 6 символов");
  if (String(password).length > 128) throw new EmployeeError("Пароль слишком длинный");
}

type Row = {
  id: number; name: string; phone: string | null; login: string | null;
  passwordHash: string | null; active: number; createdAt: string | null; lastLoginAt: string | null;
};

const SELECT = `SELECT id, name, phone, login, password_hash AS passwordHash, active,
  created_at AS createdAt, last_login_at AS lastLoginAt FROM employees`;

function toAccount(row: Row, legacyIds: Set<number>): MechanicAccount {
  return {
    id: Number(row.id),
    name: row.name,
    phone: row.phone ?? "",
    login: row.login ?? "",
    active: Number(row.active) === 1,
    hasPassword: Boolean(row.passwordHash),
    legacyPin: legacyIds.has(Number(row.id)),
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
  };
}

export async function listMechanics(db: CrmDatabase = getDb()): Promise<MechanicAccount[]> {
  await ensureEmployeeSchema(db);
  const rows = await db.prepare(`${SELECT} WHERE role = 'mechanic' ORDER BY active DESC, name`).all<Row>();
  const legacyIds = new Set(configuredMechanicEmployeeIds());
  return rows.map((row) => toAccount(row, legacyIds));
}

/**
 * Кто из механиков может войти сам: активен и есть пароль или старый код из
 * окружения. С 08.10.2026 работу ставят любому активному механику (закрывает
 * её менеджер у стойки), так что фильтром назначения список больше не служит:
 * по нему bootstrap стойки отдаёт только справочный признак hasLogin.
 */
export async function assignableMechanicIds(db: CrmDatabase = getDb()): Promise<number[]> {
  await ensureEmployeeSchema(db);
  // Сбой запроса раньше подменялся пустым списком, и владелец, только что
  // заведший механика, видел «ни одному механику не заведён вход», а поле
  // «назначить механику» оставалось пустым. «Никого нет» и «не удалось
  // спросить» — разные вещи, и вторую нельзя выдавать за первую: пусть ошибка
  // дойдёт до маршрута и экран честно скажет, что список не загрузился.
  const rows = await db.prepare(`SELECT id FROM employees
    WHERE role = 'mechanic' AND active = 1 AND password_hash IS NOT NULL`).all<{ id: number }>();
  return [...new Set([...rows.map((row) => Number(row.id)), ...configuredMechanicEmployeeIds()])];
}

async function loginTaken(db: CrmDatabase, login: string, exceptId?: number): Promise<boolean> {
  const row = await db.prepare("SELECT id FROM employees WHERE login = ?").get<{ id: number }>(login);
  return Boolean(row && Number(row.id) !== exceptId);
}

export async function createMechanic(
  input: { name: string; phone: string; login: string; password: string },
  actor: { actorType: string; actorId: string | number },
  db: CrmDatabase = getDb(),
): Promise<MechanicAccount> {
  await ensureEmployeeSchema(db);
  const name = String(input.name ?? "").trim();
  if (name.length < 2 || name.length > 120) throw new EmployeeError("Укажите фамилию и имя механика");
  const phone = normalizePhone(input.phone);
  if (!phone) throw new EmployeeError("Введите полный номер телефона");
  const login = normalizeLogin(input.login);
  assertLogin(login);
  assertPassword(input.password);
  if (await loginTaken(db, login)) throw new EmployeeError("Такой логин уже занят — придумайте другой");

  // Хэш считаем до открытия транзакции: scrypt занимает десятки миллисекунд, и
  // держать на них соединение из пула незачем.
  const passwordHash = await hashPasswordAsync(input.password);
  const id = await db.transaction(async (tx) => {
    const inserted = await tx.prepare(`INSERT INTO employees (name, role, active, phone, login, password_hash, created_at)
      VALUES (?, 'mechanic', 1, ?, ?, ?, ?)`)
      .run(name, phone, login, passwordHash, new Date().toISOString());
    const newId = Number(inserted.lastInsertRowid);
    await audit(actor.actorType, actor.actorId, "mechanic_created", "employee", newId, { name, phone, login }, tx);
    return newId;
  });
  const row = await db.prepare(`${SELECT} WHERE id = ?`).get<Row>(id);
  return toAccount(row as Row, new Set(configuredMechanicEmployeeIds()));
}

export async function updateMechanic(
  id: number,
  input: { name?: string; phone?: string; login?: string; active?: boolean; password?: string },
  actor: { actorType: string; actorId: string | number },
  db: CrmDatabase = getDb(),
): Promise<MechanicAccount> {
  await ensureEmployeeSchema(db);
  const current = await db.prepare(`${SELECT} WHERE id = ? AND role = 'mechanic'`).get<Row>(id);
  if (!current) throw new EmployeeError("Механик не найден");

  const changes: string[] = [];
  const params: unknown[] = [];
  const changed: Record<string, unknown> = {};

  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (name.length < 2 || name.length > 120) throw new EmployeeError("Укажите фамилию и имя механика");
    changes.push("name = ?"); params.push(name); changed.name = name;
  }
  if (input.phone !== undefined) {
    const phone = normalizePhone(input.phone);
    if (!phone) throw new EmployeeError("Введите полный номер телефона");
    changes.push("phone = ?"); params.push(phone); changed.phone = phone;
  }
  if (input.login !== undefined) {
    const login = normalizeLogin(input.login);
    assertLogin(login);
    if (await loginTaken(db, login, id)) throw new EmployeeError("Такой логин уже занят — придумайте другой");
    changes.push("login = ?"); params.push(login); changed.login = login;
  }
  if (input.active !== undefined) {
    changes.push("active = ?"); params.push(input.active ? 1 : 0); changed.active = input.active;
  }
  if (input.password !== undefined) {
    assertPassword(input.password);
    changes.push("password_hash = ?"); params.push(await hashPasswordAsync(input.password)); changed.passwordChanged = true;
  }
  if (!changes.length) throw new EmployeeError("Нечего менять");

  await db.transaction(async (tx) => {
    await tx.prepare(`UPDATE employees SET ${changes.join(", ")} WHERE id = ? AND role = 'mechanic'`).run(...params, id);
    await audit(actor.actorType, actor.actorId, "mechanic_updated", "employee", id, changed, tx);
  });
  const row = await db.prepare(`${SELECT} WHERE id = ?`).get<Row>(id);
  return toAccount(row as Row, new Set(configuredMechanicEmployeeIds()));
}

/** Вход механика по логину и паролю, которые задал владелец. */
export async function authenticateMechanicLogin(
  login: string,
  password: string,
  db: CrmDatabase = getDb(),
): Promise<StaffIdentity | null> {
  await ensureEmployeeSchema(db);
  const row = await db.prepare(`${SELECT} WHERE login = ? AND role = 'mechanic'`).get<Row>(normalizeLogin(login));
  // Уволенный механик не входит, даже если помнит пароль.
  const storedHash = row && Number(row.active) === 1 ? row.passwordHash : null;
  // Пароль считается и тогда, когда сверять не с чем. Раньше несуществующий или
  // отключённый логин отвечал сразу, а живой — через scrypt, и по времени
  // ответа перебирались логины механиков: сначала список, потом подбор пароля
  // уже по нему. Теперь оба случая стоят одинаково.
  const matches = await verifyPasswordAsync(password, storedHash ?? UNMATCHABLE_PASSWORD_HASH);
  if (!row || !storedHash || !matches) return null;
  await db.prepare("UPDATE employees SET last_login_at = ? WHERE id = ?").run(new Date().toISOString(), row.id).catch(() => undefined);
  return { role: "mechanic", employeeId: Number(row.id) };
}

/**
 * Таблицы, где на механика есть ссылка. Пока в любой из них есть хоть одна
 * строка, удалять его нельзя: база откажет по внешнему ключу, а если бы и не
 * отказала — из истории работ и начислений пропал бы человек, который их
 * делал. Для такого механика есть «Отключить».
 */
const MECHANIC_HISTORY: Array<{ table: string; column: string; label: string }> = [
  { table: "service_jobs", column: "mechanic_id", label: "задания" },
  { table: "service_job_records", column: "mechanic_id", label: "записи о заменах" },
  { table: "service_job_earnings", column: "employee_id", label: "начисления" },
  { table: "earnings", column: "employee_id", label: "начисления" },
  { table: "mechanic_shifts", column: "mechanic_id", label: "смены" },
  { table: "shifts", column: "employee_id", label: "смены" },
  { table: "orders", column: "mechanic_id", label: "заказы" },
  { table: "service_records", column: "mechanic_id", label: "записи о заменах" },
];

/**
 * Удаляет механика без следа в системе: заведён по ошибке, опечатка в имени,
 * тестовая карточка. Механик с историей не удаляется — только отключается.
 */
export async function deleteMechanic(
  id: number,
  actor: { actorType: string; actorId: string | number },
  db: CrmDatabase = getDb(),
): Promise<{ id: number; name: string }> {
  await ensureEmployeeSchema(db);
  const current = await db.prepare("SELECT id, name FROM employees WHERE id = ? AND role = 'mechanic'")
    .get<{ id: number; name: string }>(id);
  if (!current) throw new EmployeeError("Механик не найден");

  const history: string[] = [];
  for (const source of MECHANIC_HISTORY) {
    // Таблицы появляются по мере жизни базы: отсутствующая — не история, а
    // просто ещё не созданная.
    const row = await db.prepare(`SELECT 1 AS found FROM ${source.table} WHERE ${source.column} = ? LIMIT 1`)
      .get<{ found: number }>(id).catch(() => undefined);
    if (row && !history.includes(source.label)) history.push(source.label);
  }
  if (history.length) {
    throw new EmployeeError(`У «${current.name}» уже есть ${history.join(", ")} — удалить нельзя, отключите доступ`);
  }

  await db.transaction(async (tx) => {
    await tx.prepare("DELETE FROM employees WHERE id = ? AND role = 'mechanic'").run(id);
    await audit(actor.actorType, actor.actorId, "mechanic_deleted", "employee", id, { name: current.name }, tx);
  });
  return { id: current.id, name: current.name };
}

/**
 * Механик активен и может работать. Проверяется на каждом рабочем роуте:
 * сессия живёт 12 часов, и уволенный не должен доработать смену по старому
 * токену.
 */
export async function isActiveMechanic(employeeId: number | undefined, db: CrmDatabase = getDb()): Promise<boolean> {
  if (!Number.isSafeInteger(employeeId) || Number(employeeId) <= 0) return false;
  const row = await db.prepare("SELECT 1 AS ok FROM employees WHERE id = ? AND role = 'mechanic' AND active = 1").get<{ ok: number }>(employeeId);
  return Boolean(row);
}

/**
 * Единая проверка учётных данных сотрудника для сайта и приложения.
 *
 * Механик входит логином и паролем, которые задал владелец. Менеджер и
 * владелец — общим кодом доступа из настроек: их двое-трое, и заводить им
 * учётные записи незачем. Старый персональный код механика из переменных
 * окружения принимается, пока владелец не перевёл человека на логин.
 */
export async function authenticateStaffCredentials(
  input: { role: StaffRole; pin?: string; login?: string; password?: string },
  db: CrmDatabase = getDb(),
): Promise<StaffIdentity | null> {
  if (input.role === "mechanic" && input.login && input.password) {
    return authenticateMechanicLogin(input.login, input.password, db);
  }
  if (!input.pin) return null;
  return authenticateStaffPin(input.pin, input.role);
}
