import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createSqliteCrmDatabase, type CrmDatabase } from "../src/lib/database.ts";

// `server-only` — маркерный пакет Next.js; в автономном раннере подменяем его
// пустой заглушкой. Алиас `@/lib/db` подменяем на фикстуру, чтобы тест не
// открывал настоящую файловую базу: тестируемые функции всё равно получают
// базу параметром, а нужен только импортируемый `audit`.
const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve("tests/fixtures/db-stub.ts")).href;
const databaseModule = pathToFileURL(path.resolve("src/lib/database.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier === "@/lib/database") return { url: databaseModule, shortCircuit: true };
    if (specifier.startsWith("@/lib/")) {
      // Остальные модули проекта резолвим по общему правилу: иначе каждый новый
      // файл в src/lib ломает тесты, которые его даже не используют.
      return { url: pathToFileURL(path.resolve(`src/lib/${specifier.slice("@/lib/".length)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { createBooking, listBookingsForCustomers, listUpcomingBookings, updateBookingStatus } = await import("../src/lib/bookings.server.ts");
const { listNotifications, markNotificationsRead, notifyCustomer } = await import("../src/lib/client-notifications.server.ts");

function serviceDb(): CrmDatabase {
  const database = new Database(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL);
    CREATE TABLE vehicles (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      make TEXT NOT NULL, model TEXT NOT NULL, plate TEXT NOT NULL
    );
    INSERT INTO customers (id, name, phone) VALUES (1, 'Айгерим', '+77010000001'), (2, 'Данияр', '+77010000002');
    INSERT INTO vehicles (id, customer_id, make, model, plate) VALUES
      (10, 1, 'Toyota', 'Camry', '777 ABC 02'),
      (20, 2, 'Kia', 'Sportage', '111 XYZ 02');
  `);
  return createSqliteCrmDatabase(database);
}

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/**
 * Слот в рабочих часах сервиса: Казахстан — UTC+5, поэтому 05:00 UTC это
 * 10:00 по Алматы. Тест не должен зависеть от часового пояса машины.
 */
function slot(offsetMs: number, hourUtc = 5): Date {
  const base = new Date(Date.now() + offsetMs);
  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hourUtc, 0, 0));
}

/** Гарантированно будущий слот: если сегодняшние 10:00 уже прошли — берём завтра. */
function futureSlot(days: number): Date {
  const candidate = slot(days * DAY);
  return candidate.getTime() > Date.now() + HOUR ? candidate : slot((days + 1) * DAY);
}

test("запись создаётся и видна и клиенту, и менеджеру", async () => {
  const db = serviceDb();
  const booking = await createBooking({ customerId: 1, vehicleId: 10, accountId: 5, scheduledAt: futureSlot(1), note: "заодно фильтры" }, db);
  assert.equal(booking.status, "requested");
  assert.equal(booking.customerName, "Айгерим");
  assert.equal(booking.plate, "777 ABC 02");
  assert.equal(booking.note, "заодно фильтры");

  const mine = await listBookingsForCustomers([1], db);
  assert.deepEqual(mine.map((item) => item.id), [booking.id]);
  const queue = await listUpcomingBookings(db);
  assert.deepEqual(queue.map((item) => item.id), [booking.id]);

  // Чужие записи в ленту клиента не попадают.
  assert.deepEqual(await listBookingsForCustomers([2], db), []);
});

test("время в прошлом и дальше 60 дней не принимается", async () => {
  const db = serviceDb();
  // Вчерашний слот: явная дата в прошлом, чтобы тест не зависел от часа запуска.
  const yesterday = slot(-1 * DAY);
  await assert.rejects(() => createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: yesterday, note: "" }, db), /будущем/);
  await assert.rejects(() => createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: slot(61 * DAY), note: "" }, db), /60 дней/);
});

test("на один слот не пишется больше трёх машин", async () => {
  const db = serviceDb();
  const when = futureSlot(2);
  for (const customerId of [1, 2]) {
    await createBooking({ customerId, vehicleId: customerId === 1 ? 10 : 20, accountId: null, scheduledAt: when, note: "" }, db);
  }
  // Третий клиент занимает последнее место, четвёртый получает отказ.
  await db.prepare("INSERT INTO customers (id, name, phone) VALUES (3, 'Мадина', '+77010000003')").run();
  await db.prepare("INSERT INTO customers (id, name, phone) VALUES (4, 'Ерлан', '+77010000004')").run();
  await createBooking({ customerId: 3, vehicleId: null, accountId: null, scheduledAt: when, note: "" }, db);
  await assert.rejects(() => createBooking({ customerId: 4, vehicleId: null, accountId: null, scheduledAt: when, note: "" }, db), /3 машины/);
});

test("у клиента одна активная запись, после отмены можно записаться снова", async () => {
  const db = serviceDb();
  const first = await createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: futureSlot(1), note: "" }, db);
  await assert.rejects(() => createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: futureSlot(3), note: "" }, db), /активная запись/);
  await updateBookingStatus(first.id, "cancelled", { type: "client", id: 5 }, db);
  const second = await createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: futureSlot(3), note: "" }, db);
  assert.equal(second.status, "requested");
});

test("подтверждение записи шлёт клиенту уведомление, отмена самим клиентом — нет", async () => {
  const db = serviceDb();
  const booking = await createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: futureSlot(1), note: "" }, db);
  await updateBookingStatus(booking.id, "confirmed", { type: "manager", id: 1 }, db);
  const afterConfirm = await listNotifications({ customerIds: [1], vehicleIds: [10] }, db);
  assert.equal(afterConfirm.length, 1);
  assert.equal(afterConfirm[0].kind, "booking");
  assert.match(afterConfirm[0].title, /подтверждена/i);

  // Клиент отменил сам — уведомлять его о собственном действии не нужно.
  await updateBookingStatus(booking.id, "cancelled", { type: "client", id: 5 }, db);
  assert.equal((await listNotifications({ customerIds: [1], vehicleIds: [10] }, db)).length, 1);

  // Отмена сервисом — уведомляем.
  const another = await createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: futureSlot(2), note: "" }, db);
  await updateBookingStatus(another.id, "cancelled", { type: "manager", id: 1 }, db);
  const afterServiceCancel = await listNotifications({ customerIds: [1], vehicleIds: [10] }, db);
  assert.equal(afterServiceCancel.length, 2);
  assert.match(afterServiceCancel[0].title, /отменена/i);
});

test("лента уведомлений изолирована по клиенту, чужое прочитать нельзя", async () => {
  const db = serviceDb();
  await notifyCustomer({ customerId: 1, vehicleId: 10, kind: "job_completed", title: "Машина готова", body: "Забирайте" }, db);
  await notifyCustomer({ customerId: 2, vehicleId: 20, kind: "reminder", title: "Пора менять масло", body: "Запишитесь" }, db);

  const mine = await listNotifications({ customerIds: [1], vehicleIds: [10] }, db);
  const other = await listNotifications({ customerIds: [2], vehicleIds: [20] }, db);
  assert.equal(mine.length, 1);
  assert.equal(other.length, 1);
  assert.equal(mine[0].title, "Машина готова");

  // Клиент 1 пытается пометить прочитанным уведомление клиента 2.
  const marked = await markNotificationsRead({ customerIds: [1], vehicleIds: [10] }, [other[0].id], db);
  assert.equal(marked, 0);
  assert.equal((await listNotifications({ customerIds: [2], vehicleIds: [20] }, db))[0].readAt, null);

  // Своё — помечается.
  assert.equal(await markNotificationsRead({ customerIds: [1], vehicleIds: [10] }, [mine[0].id], db), 1);
  assert.notEqual((await listNotifications({ customerIds: [1], vehicleIds: [10] }, db))[0].readAt, null);
});

test("уведомление не валит основной поток, если таблицы нет", async () => {
  const database = new Database(":memory:");
  database.exec("CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL)");
  const broken = createSqliteCrmDatabase(database);
  // notifyCustomer создаёт схему сам; вызов не должен выбрасывать даже без vehicles.
  await notifyCustomer({ customerId: 1, vehicleId: null, kind: "info", title: "Тест", body: "Тело" }, broken);
});

test("привязанная чужая машина не открывает всю ленту её владельца", async () => {
  const db = serviceDb();
  // У Данияра (клиент 2) две машины: своя 20 и ещё одна.
  await db.prepare("INSERT INTO vehicles (id, customer_id, make, model, plate) VALUES (21, 2, 'Hyundai', 'Tucson', '222 QWE 02')").run();
  await notifyCustomer({ customerId: 2, vehicleId: 20, kind: "job_completed", title: "Sportage готов", body: "Забирайте" }, db);
  await notifyCustomer({ customerId: 2, vehicleId: 21, kind: "job_completed", title: "Tucson готов", body: "Забирайте" }, db);
  await notifyCustomer({ customerId: 2, vehicleId: null, kind: "info", title: "Общее сообщение Данияру", body: "Текст" }, db);

  // Айгерим (клиент 1) привязала по коду только машину 20 — например, покупает её.
  const scope = { customerIds: [1], vehicleIds: [10, 20] };
  const visible = await listNotifications(scope, db);
  assert.deepEqual(visible.map((item) => item.title), ["Sportage готов"]);

  // Ни вторая машина владельца, ни его общие сообщения не видны и не помечаются.
  const foreign = await listNotifications({ customerIds: [2], vehicleIds: [20, 21] }, db);
  const hiddenIds = foreign.filter((item) => item.title !== "Sportage готов").map((item) => item.id);
  assert.equal(hiddenIds.length, 2);
  assert.equal(await markNotificationsRead(scope, hiddenIds, db), 0);
});

test("в нерабочие часы записаться нельзя", async () => {
  const db = serviceDb();
  // 22:00 по Алматы — сервис уже закрыт.
  await assert.rejects(() => createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: slot(2 * DAY, 17), note: "" }, db), /рабочих часах/);
});

test("завершённую запись нельзя ни воскресить, ни отменить повторно", async () => {
  const db = serviceDb();
  const booking = await createBooking({ customerId: 1, vehicleId: 10, accountId: null, scheduledAt: futureSlot(1), note: "" }, db);
  await updateBookingStatus(booking.id, "done", { type: "manager", id: 1 }, db);
  await assert.rejects(() => updateBookingStatus(booking.id, "cancelled", { type: "client", id: 5 }, db), /уже завершена/);
  await assert.rejects(() => updateBookingStatus(booking.id, "confirmed", { type: "manager", id: 1 }, db), /уже завершена/);
});
