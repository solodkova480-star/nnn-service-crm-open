import "server-only";

import { ensureVehicleReleaseSchema } from "@/lib/vehicle-release.server";

import { createHash, randomBytes } from "node:crypto";
import type { CrmDatabase } from "@/lib/database";
import { getDb } from "@/lib/db";
import { ensureMobileSchema, createClientToken, CLIENT_LOGIN_RULE, normalizeClientLogin } from "@/lib/mobile-auth.server";
import { hashPasswordAsync } from "@/lib/password";

import { INVITE_TTL_MS } from "@/lib/invite-lifetime";
/**
 * Приглашение клиента в личный кабинет — одноразовая ссылка в WhatsApp.
 *
 * Как было. Клиенту уходила ссылка вида /client?token=<код машины>. Код у
 * машины постоянный: не истекает, не сгорает после перехода и не привязан к
 * телефону. А открывает он карточку с VIN, госномером и всей историей — без
 * всякого входа. Стоит переслать такую ссылку в чат, и посторонний получает
 * вечный доступ к чужой машине.
 *
 * Как стало. Клиент получает приглашение один раз — когда впервые появляется в
 * сервисе. Оно живёт двое суток, сгорает при первом использовании и привязано к
 * конкретному человеку. По нему клиент придумывает себе логин и пароль — дальше
 * вход только по ним, а ссылка больше не работает. Постоянный код машины
 * остаётся там, где он уместен: в QR для механика и как код привязки машины к
 * уже существующему кабинету.
 *
 * Секрет в базе не хранится — только его отпечаток, как это уже сделано для
 * кодов восстановления пароля. Утечка базы не даёт войти в чужой кабинет.
 */

/**
 * Двое суток. Трое было слишком щедро: ссылка — это ключ от кабинета с VIN и
 * историей, и всё время, пока она лежит в чате непогашенной, ею может
 * воспользоваться любой, кому переслали сообщение. Открывают её обычно в тот же
 * день или на следующий.
 */
export { INVITE_TTL_HOURS } from "@/lib/invite-lifetime";
/** Сколько приглашений можно выписать на один телефон за час: защита от рассылки. */
const MAX_PER_HOUR = 5;

export type ClientInvite = {
  id: number;
  customerId: number;
  vehicleId: number | null;
  name: string;
  phone: string;
};

function fingerprint(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/**
 * Колонки аккаунта в том виде, в каком таблица создаётся сегодня.
 *
 * Нужны для перестройки: SQLite не умеет снимать NOT NULL с колонки, поэтому
 * таблицу приходится пересобирать целиком, и определения должны быть под рукой.
 */
const ACCOUNT_COLUMNS: Record<string, string> = {
  id: "INTEGER PRIMARY KEY",
  iin: "TEXT UNIQUE",
  login: "TEXT",
  password_hash: "TEXT NOT NULL",
  name: "TEXT NOT NULL",
  phone: "TEXT NOT NULL",
  customer_id: "INTEGER REFERENCES customers(id)",
  created_at: "TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP",
  last_login_at: "TEXT",
  customer_link_status: "TEXT NOT NULL DEFAULT 'confirmed'",
  token_version: "INTEGER NOT NULL DEFAULT 1",
};

/**
 * Снимает с ИИН требование «не пусто» в уже заведённой базе SQLite.
 *
 * В Postgres для этого есть ALTER COLUMN DROP NOT NULL, а SQLite такого не
 * умеет — таблицу нужно пересобрать. Порядок шагов взят из документации SQLite:
 * внешние ключи и новое поведение ALTER TABLE отключаются на время операции,
 * иначе переименование спотыкается о ссылку из client_account_vehicles.
 *
 * Перед подменой сверяется число строк: если по дороге потерялся хоть один
 * аккаунт, транзакция откатывается и старая таблица остаётся на месте.
 */
async function relaxIinRequirement(db: CrmDatabase): Promise<void> {
  if (db.dialect !== "sqlite") return;
  const columns = await db.prepare("PRAGMA table_info(client_accounts)")
    .all<{ name: string; notnull: number }>().catch(() => []);
  const iin = columns.find((column) => column.name === "iin");
  if (!iin || !Number(iin.notnull)) return;

  const names = columns.map((column) => column.name).filter((name) => name in ACCOUNT_COLUMNS);
  const list = names.join(", ");
  const before = Number((await db.prepare("SELECT COUNT(*) AS total FROM client_accounts")
    .get<{ total: number }>())?.total ?? 0);

  await db.prepare("PRAGMA foreign_keys = OFF").run();
  await db.prepare("PRAGMA legacy_alter_table = ON").run();
  try {
    await db.transaction(async (tx) => {
      await tx.prepare(`CREATE TABLE client_accounts_rebuild (
        ${names.map((name) => `${name} ${ACCOUNT_COLUMNS[name]}`).join(",\n        ")}
      )`).run();
      await tx.prepare(`INSERT INTO client_accounts_rebuild (${list}) SELECT ${list} FROM client_accounts`).run();
      const moved = Number((await tx.prepare("SELECT COUNT(*) AS total FROM client_accounts_rebuild")
        .get<{ total: number }>())?.total ?? -1);
      if (moved !== before) {
        throw new Error(`Перенос аккаунтов оборвался: было ${before}, перенесено ${moved}`);
      }
      await tx.prepare("DROP TABLE client_accounts").run();
      await tx.prepare("ALTER TABLE client_accounts_rebuild RENAME TO client_accounts").run();
    });
  } finally {
    await db.prepare("PRAGMA legacy_alter_table = OFF").run().catch(() => undefined);
    await db.prepare("PRAGMA foreign_keys = ON").run().catch(() => undefined);
  }
}

const globalForInvites = globalThis as unknown as { inviteSchemaReady?: Promise<void> };

/**
 * Схема приглашений. На Postgres — один раз на инстанс и только если чего-то
 * нет: шесть DDL-команд на каждый вызов, как было в первой версии, брали
 * блокировку на client_accounts при каждом переходе по ссылке и выстраивали
 * за собой очередь из всех, кто в этот момент читал таблицу.
 */
export async function ensureInviteSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForInvites.inviteSchemaReady) return globalForInvites.inviteSchemaReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      // Каталог, а не information_schema: тот на Supabase отвечает секундами.
      const state = await db.prepare(`SELECT
          to_regclass('public.client_invites') AS invites,
          (SELECT COUNT(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = 'client_accounts' AND a.attname = 'login' AND NOT a.attisdropped) AS login_column,
          (SELECT a.attnotnull FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = 'client_accounts' AND a.attname = 'iin' AND NOT a.attisdropped) AS iin_not_null`)
        .get<{ invites: string | null; login_column: number; iin_not_null: boolean | null }>();
      if (state?.invites && Number(state.login_column) === 1 && state.iin_not_null === false) return true;
    }
    await applyInviteSchema(db);
    return false;
  };
  if (db.dialect === "postgres") {
    const pending = run().then((confirmed) => {
      if (!confirmed) console.warn("[schema] client-invites: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      globalForInvites.inviteSchemaReady = undefined;
      throw error;
    });
    globalForInvites.inviteSchemaReady = pending;
    return pending;
  }
  await run();
}

async function applyInviteSchema(db: CrmDatabase): Promise<void> {
  await ensureMobileSchema(db);
  const id = db.dialect === "postgres" ? "BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY" : "INTEGER PRIMARY KEY";
  const stamp = db.dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
  await db.prepare(`CREATE TABLE IF NOT EXISTS client_invites (
    id ${id},
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    vehicle_id INTEGER REFERENCES vehicles(id),
    token_hash TEXT NOT NULL,
    expires_at ${stamp} NOT NULL,
    used_at ${stamp},
    created_by TEXT NOT NULL DEFAULT 'manager',
    created_at ${stamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`).run().catch(() => undefined);
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_client_invites_token ON client_invites(token_hash)").run().catch(() => undefined);
  // Логин, который клиент придумывает себе сам. ИИН остаётся для уже заведённых
  // аккаунтов: по нему входят те, кто регистрировался раньше.
  const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
  await db.prepare(`ALTER TABLE client_accounts ${clause} login TEXT`).run().catch(() => undefined);
  // Перестройка идёт после добавления логина и до создания индекса: так новая
  // таблица собирается сразу со всеми колонками, а индекс ложится на неё.
  await relaxIinRequirement(db);
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_client_accounts_login ON client_accounts(login)").run().catch(() => undefined);
  if (db.dialect === "postgres") {
    await db.prepare("ALTER TABLE client_invites ENABLE ROW LEVEL SECURITY").run().catch(() => undefined);
    await db.prepare("ALTER TABLE client_invites FORCE ROW LEVEL SECURITY").run().catch(() => undefined);
    // ИИН был обязательным: приглашённый аккаунт заводится без него.
    await db.prepare("ALTER TABLE client_accounts ALTER COLUMN iin DROP NOT NULL").run().catch(() => undefined);
  }
}

export class InviteError extends Error {}

/**
 * Есть ли у клиента кабинет. Пустой ответ на отказ базы — чтобы не выписать второй аккаунт вслепую.
 *
 * Считается только подтверждённая связка: у старых аккаунтов, заведённых
 * самостоятельно на занятый или чужой номер, customer_id мог записаться при
 * customer_link_status <> 'confirmed' — карточка им не открыта (ACCOUNT_SELECT
 * отдаёт таким customerId NULL), а вот приглашение настоящему клиенту такая
 * строка блокировала навсегда: «кабинет уже есть», в WhatsApp — голая ссылка
 * на вход, войти по которой нечем.
 */
async function cabinetExists(db: CrmDatabase, customerId: number): Promise<boolean> {
  const account = await db.prepare("SELECT id FROM client_accounts WHERE customer_id = ? AND customer_link_status = 'confirmed' LIMIT 1")
    .get<{ id: number }>(customerId).catch(() => ({ id: 0 }));
  return Boolean(account);
}

/** Выписывает приглашение и возвращает секрет — он существует только здесь и в ссылке. */
export async function createInvite(
  input: { customerId: number; vehicleId?: number | null; createdBy?: string },
  db: CrmDatabase = getDb(),
): Promise<{ secret: string; expiresAt: string }> {
  await ensureInviteSchema(db);
  // Кабинет у клиента уже есть — регистрировать его второй раз не нужно и
  // нельзя. Приглашение завело бы ВТОРОЙ аккаунт на тот же телефон, после чего
  // восстановление пароля по номеру перестаёт работать навсегда: сервер видит
  // два аккаунта и отказывается выбирать за менеджера. Такому клиенту нужен
  // адрес входа, а не ключ. Проверка стоит здесь, а не только в роутах, чтобы
  // ни один новый вызов не обошёл её по недосмотру.
  if (await cabinetExists(db, input.customerId)) {
    throw new InviteError("У клиента уже есть кабинет — он входит по своему логину и паролю");
  }
  const recent = await db.prepare(`SELECT COUNT(*) AS total FROM client_invites
    WHERE customer_id = ? AND created_at > ?`)
    .get<{ total: number }>(input.customerId, new Date(Date.now() - 60 * 60_000).toISOString());
  if (Number(recent?.total ?? 0) >= MAX_PER_HOUR) {
    throw new Error("Слишком много приглашений подряд — подождите час");
  }
  const secret = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  await db.prepare(`INSERT INTO client_invites (customer_id, vehicle_id, token_hash, expires_at, created_by)
    VALUES (?, ?, ?, ?, ?)`)
    .run(input.customerId, input.vehicleId ?? null, fingerprint(secret), expiresAt, input.createdBy ?? "manager");
  return { secret, expiresAt };
}

export type FirstInviteResult =
  /** Ссылку нужно вставить в сообщение: клиент регистрируется по ней. */
  | { status: "issued"; secret: string; expiresAt: string }
  /** Кабинет уже есть — в сообщении даётся обычный адрес входа, без ключа. */
  | { status: "has-cabinet" }
  /** Ссылки не будет: приглашение уже отправляли или выписать его не вышло. */
  | { status: "no-link" };

/**
 * Приглашение для автоматических мест: приёмка и закрытие работы.
 *
 * Владелец видел это так: «пришла ссылка, механик доделал — пришла ещё одна,
 * это доп нагрузка». И правда: приёмка слала постоянную ссылку на карточку
 * машины, а закрытие работы — отдельное приглашение. Человеку приходили два
 * разных адреса, и он не понимал, какой из них его.
 *
 * Теперь ключ выдаётся ровно один раз — на первом визите, когда клиент впервые
 * появляется в сервисе. Дальше он входит логином и паролем, а в сообщениях
 * стоит обычный адрес кабинета. Если клиент ссылку потерял или не успел ею
 * воспользоваться, новую выписывает менеджер кнопкой — там это осознанное
 * действие, а не рассылка на каждый визит.
 *
 * Ошибку наружу не выбрасывает: приглашение — не та вещь, из-за которой должна
 * падать приёмка или закрытие работы.
 */
export async function issueFirstInvite(
  input: { customerId: number; vehicleId?: number | null; createdBy?: string },
  db: CrmDatabase = getDb(),
): Promise<FirstInviteResult> {
  try {
    await ensureInviteSchema(db);
    if (await cabinetExists(db, input.customerId)) return { status: "has-cabinet" };
    // «Приглашение уже выписывали» — недостаточное основание молчать. Ссылка
    // живёт двое суток: человек мог открыть сообщение на третий день, упереться
    // в «ссылка не действует» и приехать к нам снова. Отвечать ему адресом
    // входа, куда войти нечем, — это тупик у стойки, где он как раз стоит.
    // Поэтому смотрим не на факт, а на живое приглашение: есть непогашенное и
    // непросроченное — новое не плодим, иначе выписываем.
    const invited = await db.prepare(`SELECT id FROM client_invites
      WHERE customer_id = ? AND used_at IS NULL AND expires_at > ? LIMIT 1`)
      .get<{ id: number }>(input.customerId, new Date().toISOString());
    if (invited) return { status: "no-link" };
    const { secret, expiresAt } = await createInvite(input, db);
    return { status: "issued", secret, expiresAt };
  } catch (error) {
    console.error("[client-invites] приглашение не выписалось — сообщение уйдёт без ссылки", error);
    return { status: "no-link" };
  }
}

/** Читает приглашение по секрету — для показа «это вы?» перед вводом пароля. */
export async function readInvite(secret: string, db: CrmDatabase = getDb()): Promise<ClientInvite | null> {
  if (!secret || secret.length < 20) return null;
  await ensureInviteSchema(db);
  const row = await db.prepare(`SELECT i.id, i.customer_id AS customerId, i.vehicle_id AS vehicleId,
      c.name, c.phone
    FROM client_invites i JOIN customers c ON c.id = i.customer_id
    WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ?`)
    .get<ClientInvite>(fingerprint(secret), new Date().toISOString());
  if (!row) return null;
  // Карточку могли объединить с другой, пока ссылка лежала в WhatsApp:
  // кабинет должен сесть на живую карточку, а не на слитую с пустым гаражом.
  let customerId = Number(row.customerId);
  for (let hop = 0; hop < 8; hop += 1) {
    const next = await db.prepare("SELECT merged_into_id AS mergedIntoId, name, phone FROM customers WHERE id = ?")
      .get<{ mergedIntoId: number | null; name: string; phone: string }>(customerId).catch(() => undefined);
    if (!next?.mergedIntoId) break;
    customerId = Number(next.mergedIntoId);
  }
  if (customerId !== Number(row.customerId)) {
    const live = await db.prepare("SELECT name, phone FROM customers WHERE id = ?").get<{ name: string; phone: string }>(customerId);
    return { ...row, customerId, name: live?.name ?? row.name, phone: live?.phone ?? row.phone };
  }
  return row;
}

/**
 * Превращает приглашение в аккаунт: клиент назвал логин и пароль.
 *
 * Всё делается за один заход — создать аккаунт, привязать машину, погасить
 * приглашение, — чтобы не осталось половинчатого состояния, при котором
 * ссылка уже сгорела, а войти ещё нечем.
 */
export async function acceptInvite(
  input: { secret: string; login: string; password: string },
  db: CrmDatabase = getDb(),
): Promise<{ accountId: number; token: string; name: string }> {
  const invite = await readInvite(input.secret, db);
  if (!invite) throw new InviteError("Ссылка не действует: срок истёк или по ней уже зашли");

  // Правило логина общее с «придумать логин» в кабинете (setClientLogin).
  const login = normalizeClientLogin(input.login);
  if (!login) throw new InviteError(CLIENT_LOGIN_RULE);
  if (input.password.length < 6) throw new InviteError("Пароль — минимум 6 символов");

  const taken = await db.prepare("SELECT id FROM client_accounts WHERE login = ?").get<{ id: number }>(login);
  if (taken) throw new InviteError("Такой логин уже занят — придумайте другой");

  // Пароль хешируется до транзакции: scrypt считается десятки миллисекунд, и
  // держать на них открытую транзакцию незачем. Асинхронным — потому что
  // синхронный на это же время останавливает весь инстанс, а не только свой
  // запрос: пока клиент заводит кабинет, сервис не отвечает и приёмке.
  const passwordHash = await hashPasswordAsync(input.password);
  // Колонка released_at заводится на лету — до транзакции, иначе на Postgres
  // упавший запрос внутри неё отменит и кабинет.
  await ensureVehicleReleaseSchema(db);

  /*
   * Три шага шли подряд, каждый сам по себе, и это давало два разных провала.
   *
   * Первый: приглашение гасилось последним. Два перехода по одной ссылке
   * (клиент нажал дважды, WhatsApp открыл превью) успевали пройти проверку
   * «used_at IS NULL» оба и заводили два кабинета на одно приглашение.
   *
   * Второй: если падала привязка машины или само гашение, аккаунт уже был
   * создан — ссылка сгорала, а машины в кабинете не оказывалось, и клиент
   * этого даже не видел, потому что ошибку привязки глушил catch.
   *
   * Теперь всё в одной транзакции, и первым шагом идёт условное гашение:
   * кто захватил приглашение, тот и заводит кабинет, второй получает обычный
   * отказ «ссылка не действует».
   */
  const accountId = await db.transaction(async (tx) => {
    const redeemed = await tx.prepare("UPDATE client_invites SET used_at = CURRENT_TIMESTAMP WHERE id = ? AND used_at IS NULL")
      .run(invite.id);
    if (Number(redeemed.changes ?? 0) !== 1) {
      throw new InviteError("Ссылка не действует: срок истёк или по ней уже зашли");
    }
    const created = Number((await tx.prepare(`INSERT INTO client_accounts
      (login, iin, password_hash, name, phone, customer_id, customer_link_status, token_version, created_at)
      VALUES (?, NULL, ?, ?, ?, ?, 'confirmed', 1, CURRENT_TIMESTAMP)`)
      .run(login, passwordHash, invite.name, invite.phone, invite.customerId)).lastInsertRowid);

    // Машина из приглашения привязывается сразу: клиент не должен вводить
    // никаких кодов — менеджер уже знает, на чём он приехал. Но только если
    // машина всё ещё его: приглашение «помнило» машину, и прежний владелец,
    // приняв старую ссылку после продажи, получал её в гараж и видел визиты
    // нового хозяина.
    if (invite.vehicleId) {
      const stillOwned = await tx.prepare("SELECT id FROM vehicles WHERE id = ? AND customer_id = ? AND released_at IS NULL")
        .get<{ id: number }>(invite.vehicleId, invite.customerId);
      if (stillOwned) {
        await tx.prepare(`INSERT INTO client_account_vehicles (account_id, vehicle_id) VALUES (?, ?)`)
          .run(created, invite.vehicleId);
      }
    }
    return created;
  });

  return { accountId, token: createClientToken(accountId, 1), name: invite.name };
}
