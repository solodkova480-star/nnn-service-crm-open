import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

// Тому же токену нужен секрет — в тестах достаточно любого длинного значения.
process.env.MOBILE_TOKEN_SECRET ||= "test-secret-for-mobile-tokens-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve("tests/fixtures/db-stub.ts")).href;
const databaseModule = pathToFileURL(path.resolve("src/lib/database.ts")).href;
const phoneModule = pathToFileURL(path.resolve("src/lib/phone.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier === "@/lib/database") return { url: databaseModule, shortCircuit: true };
    if (specifier === "@/lib/phone") return { url: phoneModule, shortCircuit: true };
    if (specifier.startsWith("@/lib/")) {
      // Остальные модули проекта резолвим по общему правилу: иначе каждый новый
      // файл в src/lib ломает тесты, которые его даже не используют.
      return { url: pathToFileURL(path.resolve(`src/lib/${specifier.slice("@/lib/".length)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const mobileAuth = await import("../src/lib/mobile-auth.server.ts");
const { accountVehicleIds, attachVehicleByCode, createClientToken, ensureMobileSchema, getClientAccount, hashPassword, normalizePlate } = mobileAuth;

/**
 * Самостоятельной регистрации по ИИН больше нет: кабинет заводится только по
 * приглашению из WhatsApp. Но аккаунты той поры остались в базе — с ИИН, без
 * логина, с неподтверждённой связкой с карточкой. Здесь проверяется, что они
 * по-прежнему ничего чужого не открывают, а привязка машины кодом и
 * поколения токенов работают для них так же, как для всех.
 */

function serviceDb(): CrmDatabase {
  const database = new Database(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL);
    CREATE TABLE vehicles (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      make TEXT NOT NULL, model TEXT NOT NULL, plate TEXT NOT NULL,
      client_access_id TEXT
    );
    INSERT INTO customers (id, name, phone) VALUES (1, 'Болат', '+77011234567');
    INSERT INTO vehicles (id, customer_id, make, model, plate, client_access_id)
      VALUES (10, 1, 'Toyota', 'Camry', '777 ABC 02', 'client_secret_code_10');
  `);
  return createSqliteCrmDatabase(database);
}

const IIN_A = "668009761708";
const IIN_B = "526018159081";

/** Аккаунт старой самостоятельной регистрации — так, как он лежит в базе. */
async function legacyAccount(db: CrmDatabase, iin: string, name: string, phone: string) {
  await ensureMobileSchema(db);
  const id = Number((await db.prepare(`INSERT INTO client_accounts (iin, password_hash, name, phone, customer_id, customer_link_status)
    VALUES (?, ?, ?, ?, NULL, 'unconfirmed')`).run(iin, hashPassword("secret123"), name, phone)).lastInsertRowid);
  const token = createClientToken(id, 1);
  const account = await getClientAccount(withToken(token), db);
  assert.ok(account, "старый аккаунт читается по токену");
  return { account: account!, token };
}

function withToken(token: string) {
  return new Request("https://nnn.local/api/mobile/me", { headers: { authorization: `Bearer ${token}` } });
}

test("самостоятельной регистрации нет: функция с текстами про ИИН удалена", () => {
  assert.equal("registerClient" in mobileAuth, false, "registerClient снова появился — клиенту вернутся тексты «Проверьте ИИН…»");
});

test("госномер приводится к сравнимому виду: пробелы, регистр, кириллические двойники", () => {
  assert.equal(normalizePlate("777 abc 02"), "777ABC02");
  assert.equal(normalizePlate("777 АВС 02"), "777ABC02"); // буквы кириллицей
  assert.equal(normalizePlate("777-ABC-02"), "777ABC02");
});

test("старая регистрация на чужой телефон не открывает чужой гараж", async () => {
  // Телефон секретом не является: он есть в договорах, в переписке, его
  // диктуют по памяти. Машины подключаются только личной ссылкой или
  // приглашением менеджера.
  const db = serviceDb();
  const stranger = await legacyAccount(db, IIN_A, "Чужой", "+77011234567");
  assert.equal(stranger.account.customerId, null, "карточка клиента аккаунту не отдана");
  assert.deepEqual(await accountVehicleIds(stranger.account, db), [], "чужая машина осталась недоступна");
  // Госномер — не доказательство владения; нормализация нужна только поиску.
  assert.equal(normalizePlate("777 abc 02"), normalizePlate("777 АВС 02"));
});

test("карточка клиента аккаунту — без ИИН и с пустым логином", async () => {
  // Приложения до 1.4.5 рисовали в профиле «ИИН 123456****12» из ответа
  // сервера; логин же клиент должен видеть, а пустой — придумать.
  const db = serviceDb();
  const legacy = await legacyAccount(db, IIN_B, "Болат", "+77019998877");
  assert.equal("iin" in legacy.account, false);
  assert.equal(legacy.account.login, null);
});

test("занятый заранее чужой телефон не отдаёт машину, которую позже оформил менеджер", async () => {
  const db = serviceDb();
  await db.prepare("INSERT INTO customers (id, name, phone) VALUES (2, 'Новый', '+77019998877')").run();
  const squatter = await legacyAccount(db, IIN_B, "Чужой", "+77019998877");
  // Позже менеджер оформляет машину настоящего владельца на карточку этого номера.
  await db.prepare("INSERT INTO vehicles (id, customer_id, make, model, plate, client_access_id) VALUES (11, 2, 'Kia', 'Rio', '111 XYZ 02', 'client_secret_code_11')").run();
  assert.deepEqual(await accountVehicleIds(squatter.account, db), [], "машина настоящего владельца захватчику не досталась");
});

test("пересланная ссылка отдаёт одну машину, а не весь гараж владельца", async () => {
  // Клиент переслал сообщение сервиса жене, покупателю или в чат. Раньше код
  // из ссылки переписывал аккаунту карточку клиента — получатель забирал все
  // машины владельца. Теперь ссылка открывает ровно ту машину, что в ней названа.
  const db = serviceDb();
  await db.prepare("INSERT INTO vehicles (id, customer_id, make, model, plate, client_access_id) VALUES (12, 1, 'Lexus', 'RX', '222 QQQ 02', 'client_secret_code_12')").run();
  const stranger = await legacyAccount(db, IIN_B, "Получатель", "+77019998877");

  await attachVehicleByCode(stranger.account, "client_secret_code_10", db);

  assert.deepEqual(await accountVehicleIds(stranger.account, db), [10], "доступна только машина из ссылки, вторая машина владельца — нет");
  const stored = await db.prepare("SELECT customer_id AS customerId FROM client_accounts WHERE id = ?")
    .get<{ customerId: number | null }>(stranger.account.id);
  assert.notEqual(Number(stored?.customerId), 1, "аккаунт не переписан на карточку владельца машины");
});

test("аккаунт на занятом телефоне не получает карточку даже со ссылкой на руках", async () => {
  // Худший случай: посторонний знает телефон клиента и получил одну
  // пересланную ссылку. Этой пары не должно хватать на весь гараж.
  const db = serviceDb();
  await db.prepare("INSERT INTO vehicles (id, customer_id, make, model, plate, client_access_id) VALUES (13, 1, 'BMW', 'X5', '333 WWW 02', 'client_secret_code_13')").run();
  const stranger = await legacyAccount(db, IIN_B, "Посторонний", "+77011234567");

  await attachVehicleByCode(stranger.account, "client_secret_code_10", db);

  const stored = await db.prepare("SELECT customer_id AS customerId, customer_link_status AS status FROM client_accounts WHERE id = ?")
    .get<{ customerId: number | null; status: string }>(stranger.account.id);
  assert.equal(stored?.customerId, null, "чужая карточка к аккаунту не привязана");
  assert.equal(stored?.status, "unconfirmed");
  assert.deepEqual(await accountVehicleIds(stranger.account, db), [10], "только машина из ссылки, вторая машина владельца недоступна");
});

test("токен прошлого поколения не пускает в аккаунт после смены пароля", async () => {
  const db = serviceDb();
  const legacy = await legacyAccount(db, IIN_B, "Болат", "+77019998877");

  assert.ok(await getClientAccount(withToken(legacy.token), db));
  // Пароль сменили — поколение выросло, значит устройство «бывшего» отключается.
  await db.prepare("UPDATE client_accounts SET token_version = token_version + 1 WHERE id = ?").run(legacy.account.id);
  assert.equal(await getClientAccount(withToken(legacy.token), db), null);
  // Новый токен нужного поколения работает.
  assert.ok(await getClientAccount(withToken(createClientToken(legacy.account.id, 2)), db));
});
