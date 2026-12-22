import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

process.env.MOBILE_TOKEN_SECRET ||= "test-secret-for-mobile-tokens-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve("tests/fixtures/db-stub.ts")).href;
const databaseModule = pathToFileURL(path.resolve("src/lib/database.ts")).href;
const phoneModule = pathToFileURL(path.resolve("src/lib/phone.ts")).href;
const wappiStub = pathToFileURL(path.resolve("tests/fixtures/wappi-stub.ts")).href;
const mobileAuth = pathToFileURL(path.resolve("src/lib/mobile-auth.server.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier === "@/lib/database") return { url: databaseModule, shortCircuit: true };
    if (specifier === "@/lib/phone") return { url: phoneModule, shortCircuit: true };
    if (specifier === "@/lib/wappi.server") return { url: wappiStub, shortCircuit: true };
    if (specifier === "@/lib/mobile-auth.server") return { url: mobileAuth, shortCircuit: true };
    if (specifier.startsWith("@/lib/")) {
      // Остальные модули проекта резолвим по общему правилу: иначе каждый новый
      // файл в src/lib ломает тесты, которые его даже не используют.
      return { url: pathToFileURL(path.resolve(`src/lib/${specifier.slice("@/lib/".length)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { confirmPasswordReset, maskPhone, requestPasswordReset, ResetCodeError } = await import("../src/lib/password-reset.server.ts");
const { sentMessages, resetSentMessages } = await import("./fixtures/wappi-stub.ts");
const { hashPassword, verifyPassword } = await import("../src/lib/mobile-auth.server.ts");

function accountsDb(): CrmDatabase {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL);
    CREATE TABLE vehicles (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, make TEXT, model TEXT, plate TEXT);
  `);
  return createSqliteCrmDatabase(database);
}

const IIN = "668009761708";
const PHONE = "+77011234567";

async function seedAccount(db: CrmDatabase, password = "oldpass123") {
  await db.prepare(`CREATE TABLE IF NOT EXISTS client_accounts (
    id INTEGER PRIMARY KEY, iin TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
    name TEXT NOT NULL, phone TEXT NOT NULL, customer_id INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, last_login_at TEXT)`).run();
  await db.prepare("INSERT INTO client_accounts (id, iin, password_hash, name, phone) VALUES (1, ?, ?, 'Болат', ?)")
    .run(IIN, hashPassword(password), PHONE);
}

/** Код из перехваченного сообщения — так же его увидит клиент в WhatsApp. */
function codeFromMessage(): string {
  const text = sentMessages.at(-1)?.message ?? "";
  return text.match(/(\d{6})/)?.[1] ?? "";
}

test("номер показывается замаскированным", () => {
  assert.equal(maskPhone("+77011234567"), "+7 701 ***-**-67");
  assert.equal(maskPhone("123"), "номер в вашей карточке");
});

test("код уходит в WhatsApp на номер из карточки", async () => {
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  const result = await requestPasswordReset({ iin: IIN }, db);
  assert.equal(result.sent, true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].phone, PHONE);
  assert.match(sentMessages[0].message, /\d{6}/);
  assert.match(sentMessages[0].message, /10 минут/);
});

test("несуществующий аккаунт не выдаёт себя и не шлёт сообщений", async () => {
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  const result = await requestPasswordReset({ iin: "870115450511" }, db);
  assert.equal(result.sent, true, "ответ такой же, как для существующего аккаунта");
  assert.equal(sentMessages.length, 0, "сообщение никуда не ушло");
});

test("верный код меняет пароль, старый перестаёт работать", async () => {
  const db = accountsDb();
  await seedAccount(db, "oldpass123");
  resetSentMessages();
  await requestPasswordReset({ iin: IIN }, db);
  await confirmPasswordReset({ iin: IIN, code: codeFromMessage(), newPassword: "newpass456" }, db);

  const row = await db.prepare("SELECT password_hash AS hash FROM client_accounts WHERE id = 1").get<{ hash: string }>();
  assert.ok(verifyPassword("newpass456", String(row?.hash)), "новый пароль подходит");
  assert.ok(!verifyPassword("oldpass123", String(row?.hash)), "старый пароль больше не подходит");
});

test("код одноразовый: повторно им воспользоваться нельзя", async () => {
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  await requestPasswordReset({ iin: IIN }, db);
  const code = codeFromMessage();
  await confirmPasswordReset({ iin: IIN, code, newPassword: "newpass456" }, db);
  await assert.rejects(
    () => confirmPasswordReset({ iin: IIN, code, newPassword: "hacker999" }, db),
    (error: unknown) => error instanceof ResetCodeError,
  );
});

test("неверный код не меняет пароль и сгорает после пяти попыток", async () => {
  const db = accountsDb();
  await seedAccount(db, "oldpass123");
  resetSentMessages();
  await requestPasswordReset({ iin: IIN }, db);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(() => confirmPasswordReset({ iin: IIN, code: "000000", newPassword: "hacker999" }, db));
  }
  // Шестая попытка отклоняется, даже если код угадан верно.
  await assert.rejects(
    () => confirmPasswordReset({ iin: IIN, code: codeFromMessage(), newPassword: "hacker999" }, db),
    (error: unknown) => error instanceof ResetCodeError && /Слишком много попыток/.test((error as Error).message),
  );
  const row = await db.prepare("SELECT password_hash AS hash FROM client_accounts WHERE id = 1").get<{ hash: string }>();
  assert.ok(verifyPassword("oldpass123", String(row?.hash)), "пароль остался прежним");
});

test("больше трёх кодов в час не отправляется", async () => {
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal((await requestPasswordReset({ iin: IIN }, db)).sent, true);
  }
  // Наружу лимит выглядит как обычная отправка — иначе по ответу видно, что
  // аккаунт существует. Проверяем по факту: четвёртое сообщение не ушло.
  const fourth = await requestPasswordReset({ iin: IIN }, db);
  assert.equal(fourth.sent, true);
  assert.equal(sentMessages.length, 3);
});

test("короткий пароль не принимается", async () => {
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  await requestPasswordReset({ iin: IIN }, db);
  await assert.rejects(
    () => confirmPasswordReset({ iin: IIN, code: codeFromMessage(), newPassword: "12345" }, db),
    (error: unknown) => error instanceof ResetCodeError && /минимум 6/.test((error as Error).message),
  );
});

test("ответ на запрос кода одинаков для существующего и несуществующего ИИН", async () => {
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  const known = await requestPasswordReset({ iin: IIN }, db);
  const unknown = await requestPasswordReset({ iin: "111111111111" }, db);
  // Иначе форма превращается в проверку «этот человек у вас обслуживается?».
  assert.deepEqual({ ...known }, { ...unknown });
  assert.equal(known.maskedPhone, undefined);
});

test("смена пароля поднимает поколение токенов — старые перестают работать", async () => {
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  await requestPasswordReset({ iin: IIN }, db);
  const before = await db.prepare("SELECT token_version AS v FROM client_accounts WHERE id = 1").get<{ v: number }>();
  const result = await confirmPasswordReset({ iin: IIN, code: codeFromMessage(), newPassword: "brandnew123" }, db);
  const after = await db.prepare("SELECT token_version AS v FROM client_accounts WHERE id = 1").get<{ v: number }>();
  assert.equal(Number(after?.v), Number(before?.v ?? 1) + 1);
  assert.equal(result.tokenVersion, Number(after?.v));
});

test("два аккаунта на одном номере: код получает подтверждённый кабинет, а не пустая старая регистрация", async () => {
  // ИИН с экрана убран, восстановление — только по телефону. Частый случай
  // двух аккаунтов на номере: старая самостоятельная регистрация (связка не
  // подтверждена) и кабинет по приглашению. Без выбора восстановление молча
  // не работало бы ни для одного из них.
  const db = accountsDb();
  await seedAccount(db, "oldpass123");
  await requestPasswordReset({ phone: PHONE }, db); // заводит поздние колонки схемы
  await db.prepare("UPDATE client_accounts SET customer_link_status = 'unconfirmed' WHERE id = 1").run();
  await db.prepare("INSERT INTO client_accounts (id, iin, password_hash, name, phone, customer_link_status) VALUES (2, '870115450511', ?, 'Болат', ?, 'confirmed')")
    .run(hashPassword("invitepass1"), PHONE);
  await db.prepare("DELETE FROM client_password_resets").run();
  resetSentMessages();

  await requestPasswordReset({ phone: PHONE }, db);
  assert.equal(sentMessages.length, 1, "код ушёл");
  const result = await confirmPasswordReset({ phone: PHONE, code: codeFromMessage(), newPassword: "fresh-pass-9" }, db);
  assert.equal(result.accountId, 2, "сброшен подтверждённый кабинет");
  const legacy = await db.prepare("SELECT password_hash AS hash FROM client_accounts WHERE id = 1").get<{ hash: string }>();
  assert.ok(verifyPassword("oldpass123", String(legacy?.hash)), "старая регистрация не тронута");
});

test("два подтверждённых кабинета на одном номере — вслепую не выбираем", async () => {
  const db = accountsDb();
  await seedAccount(db);
  await requestPasswordReset({ phone: PHONE }, db);
  await db.prepare("INSERT INTO client_accounts (id, iin, password_hash, name, phone, customer_link_status) VALUES (2, '870115450511', ?, 'Жена', ?, 'confirmed')")
    .run(hashPassword("secret123"), PHONE);
  resetSentMessages();
  const result = await requestPasswordReset({ phone: PHONE }, db);
  assert.equal(result.sent, true, "ответ тот же, что и всегда");
  assert.equal(sentMessages.length, 0, "но код никому не ушёл — выбирать за людей нельзя");
});

test("в сообщении с кодом — логин кабинета, а у старого кабинета без логина — обещание его придумать", async () => {
  // «Забыл логин» отдельного сценария не имеет: логин приходит в том же
  // сообщении, что и код. ИИН при этом не упоминается нигде.
  const db = accountsDb();
  await seedAccount(db);
  resetSentMessages();
  await requestPasswordReset({ phone: PHONE }, db);
  const withoutLogin = sentMessages.at(-1)?.message ?? "";
  assert.match(withoutLogin, /Логина у кабинета пока нет/);
  assert.equal(/ИИН/.test(withoutLogin), false);

  await db.prepare("UPDATE client_accounts SET login = 'bolat.k' WHERE id = 1").run();
  await db.prepare("DELETE FROM client_password_resets").run();
  resetSentMessages();
  await requestPasswordReset({ phone: PHONE }, db);
  const withLogin = sentMessages.at(-1)?.message ?? "";
  assert.match(withLogin, /Ваш логин для входа: bolat\.k/);
  assert.match(codeFromMessage(), /^\d{6}$/, "код по-прежнему первым шестизначным числом");
  assert.equal(/ИИН/.test(withLogin), false);
});
