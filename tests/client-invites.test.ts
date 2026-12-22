import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve("tests/fixtures/db-stub.ts")).href;
const databaseModule = pathToFileURL(path.resolve("src/lib/database.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    // `@/lib/db` подменяется заглушкой: тестируемые функции получают базу
    // параметром, а настоящую файловую базу открывать незачем.
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier === "@/lib/database") return { url: databaseModule, shortCircuit: true };
    // Остальные псевдонимы проекта разворачиваем в обычные пути: автономный
    // раннер не знает про алиасы из tsconfig.
    if (specifier.startsWith("@/")) {
      return { url: pathToFileURL(path.resolve(`src/${specifier.slice(2)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

process.env.MOBILE_TOKEN_SECRET ??= "test-secret-for-client-tokens-0123456789";
const { createInvite, issueFirstInvite, readInvite, acceptInvite, ensureInviteSchema, InviteError } = await import("../src/lib/client-invites.server.ts");
const { loginClient } = await import("../src/lib/mobile-auth.server.ts");

/**
 * Приглашение — это ключ от личного кабинета, где лежат VIN, госномер и вся
 * история машины. Раньше такой ключ был вечным: ссылка не истекала и работала
 * у любого, кому её переслали. Тесты ниже держат новое поведение: одноразовость,
 * срок и невозможность занять чужой логин.
 */

async function fixture(): Promise<{ db: CrmDatabase; customerId: number; vehicleId: number; otherCustomerId: number }> {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, phone TEXT, name TEXT, merged_into_id INTEGER);
    CREATE TABLE vehicles (id INTEGER PRIMARY KEY, customer_id INTEGER, plate TEXT, make TEXT, model TEXT);
  `);
  database.prepare("INSERT INTO customers (id, phone, name) VALUES (1, '+77011234567', 'Айдос Сериков')").run();
  // Второй клиент нужен там, где проверяется занятый логин: после того как
  // первый завёл кабинет, приглашений ему больше не выписывают.
  database.prepare("INSERT INTO customers (id, phone, name) VALUES (2, '+77017654321', 'Бекзат Нурланов')").run();
  database.prepare("INSERT INTO vehicles (id, customer_id, plate, make, model) VALUES (1, 1, '777 ABC 02', 'Toyota', 'Camry')").run();
  return { db: createSqliteCrmDatabase(database), customerId: 1, vehicleId: 1, otherCustomerId: 2 };
}

test("по приглашению заводится кабинет, машина привязывается сразу", async () => {
  const { db, customerId, vehicleId } = await fixture();
  const { secret } = await createInvite({ customerId, vehicleId }, db);

  const preview = await readInvite(secret, db);
  assert.equal(preview?.name, "Айдос Сериков", "клиент должен увидеть своё имя и понять, что попал куда надо");

  const result = await acceptInvite({ secret, login: "aidos01", password: "secret123" }, db);
  assert.ok(result.accountId > 0);
  assert.ok(result.token.length > 20, "сессия выдаётся сразу, без повторного ввода пароля");

  const linked = await db.prepare("SELECT COUNT(*) AS total FROM client_account_vehicles WHERE account_id = ?")
    .get<{ total: number }>(result.accountId);
  assert.equal(Number(linked?.total), 1, "машина привязана без ввода кодов клиентом");
});

test("ссылка одноразовая: второй раз по ней зайти нельзя", async () => {
  const { db, customerId, vehicleId } = await fixture();
  const { secret } = await createInvite({ customerId, vehicleId }, db);
  await acceptInvite({ secret, login: "aidos01", password: "secret123" }, db);

  assert.equal(await readInvite(secret, db), null, "использованное приглашение больше не читается");
  await assert.rejects(
    () => acceptInvite({ secret, login: "another", password: "secret123" }, db),
    (error: unknown) => error instanceof InviteError,
    "пересланная копия ссылки не должна открывать кабинет",
  );
});

test("просроченное приглашение не действует", async () => {
  const { db, customerId } = await fixture();
  const { secret } = await createInvite({ customerId }, db);
  // Отматываем срок назад — так же, как это сделает время.
  await db.prepare("UPDATE client_invites SET expires_at = ?").run(new Date(Date.now() - 60_000).toISOString());
  assert.equal(await readInvite(secret, db), null);
});

test("чужой или испорченный секрет ничего не открывает", async () => {
  const { db, customerId } = await fixture();
  await createInvite({ customerId }, db);
  assert.equal(await readInvite("короткий", db), null);
  assert.equal(await readInvite("x".repeat(43), db), null, "случайная строка той же длины не подходит");
});

test("логин проверяется, занятый не отдаётся второму человеку", async () => {
  const { db, customerId, vehicleId, otherCustomerId } = await fixture();
  const first = await createInvite({ customerId, vehicleId }, db);
  await acceptInvite({ secret: first.secret, login: "aidos01", password: "secret123" }, db);

  const second = await createInvite({ customerId: otherCustomerId }, db);
  await assert.rejects(
    () => acceptInvite({ secret: second.secret, login: "AIDOS01", password: "secret123" }, db),
    (error: unknown) => error instanceof InviteError && /занят/i.test(error.message),
    "логин не должен зависеть от регистра букв",
  );

  const third = await createInvite({ customerId: otherCustomerId }, db);
  await assert.rejects(
    () => acceptInvite({ secret: third.secret, login: "ай", password: "secret123" }, db),
    (error: unknown) => error instanceof InviteError,
    "слишком короткий логин и кириллица не принимаются",
  );

  const fourth = await createInvite({ customerId: otherCustomerId }, db);
  await assert.rejects(
    () => acceptInvite({ secret: fourth.secret, login: "normal", password: "123" }, db),
    (error: unknown) => error instanceof InviteError && /пароль/i.test(error.message),
  );
});

test("клиенту с кабинетом приглашение не выписывается вовсе", async () => {
  const { db, customerId, vehicleId } = await fixture();
  const { secret } = await createInvite({ customerId, vehicleId }, db);
  await acceptInvite({ secret, login: "aidos01", password: "secret123" }, db);

  // Второе приглашение завело бы второй аккаунт на тот же телефон, после чего
  // восстановление пароля по номеру не работает никогда.
  await assert.rejects(
    () => createInvite({ customerId, vehicleId }, db),
    (error: unknown) => error instanceof InviteError && /кабинет/i.test(error.message),
  );
});

test("автоматическая ссылка выдаётся один раз — на первом визите", async () => {
  const { db, customerId, vehicleId } = await fixture();

  // Первая приёмка: клиент в сервисе впервые, ему уходит единственная ссылка.
  const first = await issueFirstInvite({ customerId, vehicleId, createdBy: "manager" }, db);
  assert.equal(first.status, "issued");
  const secret = first.status === "issued" ? first.secret : "";
  assert.ok(secret.length > 20);

  // Клиент ещё не зарегистрировался, а машину уже забрали: второй ссылки нет.
  assert.equal((await issueFirstInvite({ customerId, vehicleId, createdBy: "mechanic" }, db)).status, "no-link",
    "повторный визит не должен рождать вторую ссылку — именно это владелец и называл доп нагрузкой");

  // Зарегистрировался — дальше в сообщениях только адрес входа.
  await acceptInvite({ secret, login: "aidos01", password: "secret123" }, db);
  assert.equal((await issueFirstInvite({ customerId, vehicleId, createdBy: "mechanic" }, db)).status, "has-cabinet");

  const issued = await db.prepare("SELECT COUNT(*) AS total FROM client_invites WHERE customer_id = ?")
    .get<{ total: number }>(customerId);
  assert.equal(Number(issued?.total), 1, "за всю историю клиента выписано ровно одно приглашение");
});

test("неподтверждённый аккаунт на карточке — не кабинет: приглашение настоящему клиенту выписывается", async () => {
  const { db, customerId, vehicleId } = await fixture();
  await ensureInviteSchema(db);
  // Старый самостоятельный аккаунт: телефон угадан или введён с опечаткой,
  // customer_id записан, но связка не подтверждена — карточку он не видит.
  await db.prepare(`INSERT INTO client_accounts (iin, password_hash, name, phone, customer_id, customer_link_status, token_version)
    VALUES ('000000000000', 'x', 'Сквоттер', '+77011234567', ?, 'unconfirmed', 1)`).run(customerId);

  const first = await issueFirstInvite({ customerId, vehicleId, createdBy: "manager" }, db);
  assert.equal(first.status, "issued", "чужая неподтверждённая строка не должна блокировать ссылку клиенту");
  await assert.doesNotReject(() => createInvite({ customerId, vehicleId }, db));

  // А подтверждённый кабинет по-прежнему закрывает выдачу.
  await db.prepare("UPDATE client_accounts SET customer_link_status = 'confirmed' WHERE customer_id = ?").run(customerId);
  assert.equal((await issueFirstInvite({ customerId, vehicleId }, db)).status, "has-cabinet");
  await assert.rejects(() => createInvite({ customerId, vehicleId }, db), (error: unknown) => error instanceof InviteError);
});

test("срок жизни приглашения — двое суток", async () => {
  const { db, customerId } = await fixture();
  const { expiresAt } = await createInvite({ customerId }, db);
  const hours = (Date.parse(expiresAt) - Date.now()) / 3_600_000;
  assert.ok(hours > 47 && hours <= 48, `ключ от кабинета не должен лежать в чате дольше двух суток, а живёт ${hours} ч`);
});

test("в базе лежит отпечаток, а не сам секрет", async () => {
  const { db, customerId } = await fixture();
  const { secret } = await createInvite({ customerId }, db);
  const row = await db.prepare("SELECT token_hash AS hash FROM client_invites LIMIT 1").get<{ hash: string }>();
  assert.ok(row?.hash && row.hash !== secret, "утечка базы не должна давать вход в чужой кабинет");
  assert.match(row!.hash, /^[a-f0-9]{64}$/);
});

test("после приглашения вход идёт по логину, а не по ИИН", async () => {
  const { db, customerId, vehicleId } = await fixture();
  const { secret } = await createInvite({ customerId, vehicleId }, db);
  await acceptInvite({ secret, login: "aidos01", password: "secret123" }, db);

  const signedIn = await loginClient({ iin: "aidos01", password: "secret123" }, db);
  assert.equal(signedIn.account.name, "Айдос Сериков");
  await assert.rejects(() => loginClient({ iin: "aidos01", password: "wrong-pass" }, db));
});
