import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

process.env.STAFF_SESSION_SECRET ||= "test-secret-for-staff-sessions-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve("tests/fixtures/db-stub.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier.startsWith("@/lib/")) {
      return { url: pathToFileURL(path.resolve(`src/lib/${specifier.slice("@/lib/".length)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const {
  assignableMechanicIds, authenticateMechanicLogin, authenticateStaffCredentials,
  createMechanic, deleteMechanic, EmployeeError, isActiveMechanic, listMechanics, updateMechanic,
} = await import("../src/lib/employees.server.ts");

const OWNER = { actorType: "owner", actorId: "owner" };

function crmDb(): CrmDatabase {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE employees (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('mechanic','owner')),
      active INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO employees (id, name, role, active) VALUES (99, 'Старый Механик', 'mechanic', 1);
  `);
  return createSqliteCrmDatabase(database);
}

const VALID = { name: "Асанов Руслан", phone: "+7 777 123 45 67", login: "ruslan", password: "meh2026pass" };

test("владелец заводит механика с ФИО, телефоном, логином и паролем", async () => {
  const db = crmDb();
  const created = await createMechanic(VALID, OWNER, db);
  assert.equal(created.name, "Асанов Руслан");
  assert.equal(created.phone, "+77771234567", "телефон приводится к единому виду");
  assert.equal(created.login, "ruslan");
  assert.equal(created.active, true);
  assert.equal(created.hasPassword, true);
  // Пароль не хранится в открытом виде.
  const stored = await db.prepare("SELECT password_hash AS hash FROM employees WHERE id = ?").get<{ hash: string }>(created.id);
  assert.ok(stored?.hash.startsWith("scrypt$"));
  assert.ok(!stored?.hash.includes(VALID.password));
});

test("механик входит своим логином и паролем", async () => {
  const db = crmDb();
  const created = await createMechanic(VALID, OWNER, db);
  const identity = await authenticateMechanicLogin("Ruslan", VALID.password, db);
  assert.deepEqual(identity, { role: "mechanic", employeeId: created.id }, "логин нечувствителен к регистру");
  assert.equal(await authenticateMechanicLogin("ruslan", "не тот пароль", db), null);
  assert.equal(await authenticateMechanicLogin("нет-такого", VALID.password, db), null);
});

test("без пароля механик не входит и работу ему не назначить", async () => {
  const db = crmDb();
  // Механик 99 заведён до появления учётных записей — пароля у него нет.
  assert.deepEqual(await assignableMechanicIds(db), [], "назначать некому");
  assert.equal(await authenticateMechanicLogin("ruslan", VALID.password, db), null);
  const created = await createMechanic(VALID, OWNER, db);
  assert.deepEqual(await assignableMechanicIds(db), [created.id], "после пароля механик доступен для назначения");
});

test("отключённый механик не входит и исчезает из назначения", async () => {
  const db = crmDb();
  const created = await createMechanic(VALID, OWNER, db);
  await updateMechanic(created.id, { active: false }, OWNER, db);
  assert.equal(await authenticateMechanicLogin(VALID.login, VALID.password, db), null, "уволенный не заходит");
  assert.equal(await isActiveMechanic(created.id, db), false);
  assert.deepEqual(await assignableMechanicIds(db), []);
  // Вернули на работу — доступ восстановился.
  await updateMechanic(created.id, { active: true }, OWNER, db);
  assert.ok(await authenticateMechanicLogin(VALID.login, VALID.password, db));
});

test("смена пароля владельцем закрывает вход по старому", async () => {
  const db = crmDb();
  const created = await createMechanic(VALID, OWNER, db);
  await updateMechanic(created.id, { password: "novyparol1" }, OWNER, db);
  assert.equal(await authenticateMechanicLogin(VALID.login, VALID.password, db), null);
  assert.ok(await authenticateMechanicLogin(VALID.login, "novyparol1", db));
});

test("логин занять дважды нельзя", async () => {
  const db = crmDb();
  await createMechanic(VALID, OWNER, db);
  await assert.rejects(
    () => createMechanic({ ...VALID, name: "Другой Человек", phone: "+77019998877", password: "drugoi1" }, OWNER, db),
    (error: unknown) => error instanceof EmployeeError && /логин уже занят/i.test((error as Error).message),
  );
});

test("данные механика проверяются на входе", async () => {
  const db = crmDb();
  const cases: Array<[Partial<typeof VALID>, RegExp]> = [
    [{ name: "Я" }, /фамилию и имя/i],
    [{ phone: "123" }, /номер телефона/i],
    [{ login: "ру слан" }, /Логин/],
    [{ password: "123" }, /минимум 6/i],
  ];
  for (const [override, expected] of cases) {
    await assert.rejects(
      () => createMechanic({ ...VALID, ...override }, OWNER, db),
      (error: unknown) => error instanceof EmployeeError && expected.test((error as Error).message),
      `ожидали отказ на ${JSON.stringify(override)}`,
    );
  }
});

test("менеджер и владелец продолжают входить общим кодом", async () => {
  const db = crmDb();
  process.env.MANAGER_ACCESS_PIN = "manager-pin-for-tests";
  const asManager = await authenticateStaffCredentials({ role: "manager", pin: "manager-pin-for-tests" }, db);
  assert.deepEqual(asManager, { role: "manager" });
  assert.equal(await authenticateStaffCredentials({ role: "manager", pin: "неверный-код-совсем" }, db), null);
  // А механик — своим логином.
  const created = await createMechanic(VALID, OWNER, db);
  const asMechanic = await authenticateStaffCredentials({ role: "mechanic", login: VALID.login, password: VALID.password }, db);
  assert.deepEqual(asMechanic, { role: "mechanic", employeeId: created.id });
});

test("в списке видно, кто может войти, а кто ещё нет", async () => {
  const db = crmDb();
  await createMechanic(VALID, OWNER, db);
  const list = await listMechanics(db);
  const fresh = list.find((item) => item.login === "ruslan");
  const legacy = list.find((item) => item.id === 99);
  assert.equal(fresh?.hasPassword, true);
  assert.equal(legacy?.hasPassword, false, "у старого механика пароля нет — владелец увидит это в панели");
  assert.equal(legacy?.login, "");
});

test("механика, заведённого по ошибке, можно удалить без следа", async () => {
  const db = crmDb();
  const created = await createMechanic(VALID, OWNER, db);
  const deleted = await deleteMechanic(created.id, OWNER, db);
  assert.equal(deleted.name, VALID.name);
  assert.equal((await listMechanics(db)).some((mechanic) => mechanic.id === created.id), false, "карточки больше нет");
  await assert.rejects(() => deleteMechanic(created.id, OWNER, db), (error: unknown) => error instanceof EmployeeError, "второй раз удалять нечего");
});

test("механика с историей работ удалить нельзя — только отключить", async () => {
  const db = crmDb();
  const created = await createMechanic(VALID, OWNER, db);
  // Появилась первая работа — человек уже в истории сервиса.
  await db.prepare("CREATE TABLE service_jobs (id INTEGER PRIMARY KEY, mechanic_id INTEGER NOT NULL)").run();
  await db.prepare("INSERT INTO service_jobs (mechanic_id) VALUES (?)").run(created.id);
  await assert.rejects(
    () => deleteMechanic(created.id, OWNER, db),
    (error: unknown) => error instanceof EmployeeError && /задания/.test((error as Error).message) && /отключите/.test((error as Error).message),
    "отказ должен объяснять, почему, и подсказывать выход",
  );
  assert.ok((await listMechanics(db)).some((mechanic) => mechanic.id === created.id), "карточка на месте");
});
