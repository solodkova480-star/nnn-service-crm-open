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
const mobileAuth = pathToFileURL(path.resolve("src/lib/mobile-auth.server.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier === "@/lib/database") return { url: databaseModule, shortCircuit: true };
    if (specifier === "@/lib/phone") return { url: phoneModule, shortCircuit: true };
    if (specifier === "@/lib/mobile-auth.server") return { url: mobileAuth, shortCircuit: true };
    if (specifier.startsWith("@/lib/")) {
      // Остальные модули проекта резолвим по общему правилу: иначе каждый новый
      // файл в src/lib ломает тесты, которые его даже не используют.
      return { url: pathToFileURL(path.resolve(`src/lib/${specifier.slice("@/lib/".length)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { findCustomers } = await import("../src/lib/customer-search.server.ts");

function crmDb(): CrmDatabase {
  const database = new Database(":memory:");
  database.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL);
    CREATE TABLE vehicles (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, plate TEXT NOT NULL, vin TEXT NOT NULL);
    CREATE TABLE client_accounts (id INTEGER PRIMARY KEY, iin TEXT NOT NULL, customer_id INTEGER);
    INSERT INTO customers (id, name, phone) VALUES
      (1, 'Болат Ахметов', '+7 701 123 45 67'),
      (2, 'Айгуль Сериковна', '+77029998877'),
      (3, 'Дмитрий Ким', '+77015550001');
    INSERT INTO vehicles (id, customer_id, plate, vin) VALUES
      (10, 1, '777 ABC 02', 'JTNBE46KX03012345'),
      (11, 2, 'A 123 BC 02', 'WVWZZZ1KZAW991108'),
      (12, 3, '999XYZ01', 'XTA210990Y1234567');
    INSERT INTO client_accounts (id, iin, customer_id) VALUES (1, '668009761708', 2);
  `);
  return createSqliteCrmDatabase(database);
}

const names = async (query: string) => (await findCustomers(crmDb(), query)).map((row) => row.name);

test("находит по телефону: полный номер и с пробелами", async () => {
  assert.deepEqual(await names("+77011234567"), ["Болат Ахметов"]);
  assert.deepEqual(await names("+7 701 123 45 67"), ["Болат Ахметов"]);
});

test("короткий хвост цифр ищется и по телефону, и по VIN — менеджер выбирает сам", async () => {
  // «1234567» — это и конец телефона Болата, и конец VIN машины Дмитрия.
  // Угадывать за менеджера нельзя, поэтому отдаём оба варианта.
  const found = await names("1234567");
  assert.deepEqual(found.sort(), ["Болат Ахметов", "Дмитрий Ким"]);
});

test("находит по госномеру независимо от пробелов и регистра", async () => {
  assert.deepEqual(await names("777 ABC 02"), ["Болат Ахметов"]);
  assert.deepEqual(await names("777abc02"), ["Болат Ахметов"]);
  // Кириллические двойники латинских букв — их набирают на русской раскладке.
  assert.deepEqual(await names("777 АВС 02"), ["Болат Ахметов"]);
});

test("находит по VIN целиком и по хвосту", async () => {
  assert.deepEqual(await names("WVWZZZ1KZAW991108"), ["Айгуль Сериковна"]);
  assert.deepEqual(await names("991108"), ["Айгуль Сериковна"]);
});

test("находит по ИИН аккаунта приложения", async () => {
  assert.deepEqual(await names("668009761708"), ["Айгуль Сериковна"]);
});

test("находит по имени и фамилии в любом регистре", async () => {
  // В SQLite lower() не знает кириллицу — поиск обязан работать без неё.
  assert.deepEqual(await names("Ахметов"), ["Болат Ахметов"]);
  assert.deepEqual(await names("ахметов"), ["Болат Ахметов"]);
  assert.deepEqual(await names("АХМЕТОВ"), ["Болат Ахметов"]);
  assert.deepEqual(await names("болат"), ["Болат Ахметов"]);
});

test("по общей части имени возвращает всех подходящих", async () => {
  // «ов» есть и в «Ахметов», и в «Сериковна» — менеджер выбирает нужного сам,
  // подставлять первого попавшегося нельзя.
  assert.deepEqual((await names("ов")).sort(), ["Айгуль Сериковна", "Болат Ахметов"]);
  assert.ok((await names("и")).length === 0, "однобуквенный запрос отсекается по длине");
});

test("ничего не выдумывает, когда совпадений нет", async () => {
  assert.deepEqual(await names("Петров"), []);
  assert.deepEqual(await names("000 ZZZ 99"), []);
});
