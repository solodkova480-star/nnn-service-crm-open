import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { normalizePhone, phoneSearchSuffix } from "./phone.ts";
import { ARCHIVE_PHONE } from "./vehicle-release.server.ts";

/**
 * Живая карточка клиента по телефону.
 *
 * Объединение дублей не удаляет карточку и не трогает её телефон — оно ставит
 * на ней указатель merged_into_id на выжившую. Приёмка это учитывала и шла по
 * цепочке до живой карточки, а передача машины, запись со стойки, смена
 * телефона и регистрация со стойки — нет: брали первую карточку по хвосту
 * номера и садились на объединённую. Машина уезжала на карточку, которой нет
 * в поиске, а приёмка потом отвечала «VIN привязан к другому клиенту».
 *
 * Здесь один способ найти клиента для всех: по хвосту номера, минуя служебную
 * карточку «Бывшие владельцы», с проходом по цепочке объединений (не больше
 * восьми шагов — указатели могли закольцевать правкой в базе).
 */
export type LiveCustomer = { id: number; name: string; phone: string; /** Нашли не сразу, а через объединённую карточку. */ viaMerged: boolean };

export class CustomerChainError extends Error {
  constructor() {
    super("Карточка клиента в цепочке объединений — попросите владельца проверить дубли");
    this.name = "CustomerChainError";
  }
}

export async function findLiveCustomerByPhone(db: CrmDatabase, rawPhone: string, options: { forUpdate?: boolean } = {}): Promise<LiveCustomer | null> {
  const phone = normalizePhone(rawPhone);
  const suffix = phoneSearchSuffix(rawPhone);
  if (!phone || !suffix || phone === ARCHIVE_PHONE) return null;
  const lock = options.forUpdate ? " FOR UPDATE" : "";
  type Row = { id: number; name: string; phone: string; mergedIntoId: number | null };
  // Колонка merged_into_id заводится на лету — без неё ищем как раньше.
  const select = async (sql: string, ...params: unknown[]): Promise<Row | undefined> => {
    try {
      return await db.prepare(sql).get<Row>(...params);
    } catch {
      return await db.prepare(sql.replace(", merged_into_id AS mergedIntoId", ", NULL AS mergedIntoId")).get<Row>(...params);
    }
  };
  // Живые карточки — первыми: у клиента с дублями по хвосту номера может
  // совпасть и объединённая, и выжившая.
  const found = await select(`SELECT id, name, phone, merged_into_id AS mergedIntoId FROM customers
      WHERE phone <> ? AND (phone = ? OR replace(replace(replace(replace(replace(phone, '+', ''), ' ', ''), '-', ''), '(', ''), ')', '') LIKE ?)
      ORDER BY CASE WHEN merged_into_id IS NULL THEN 0 ELSE 1 END, id LIMIT 1${lock}`, ARCHIVE_PHONE, phone, `%${suffix}`);
  if (!found) return null;
  let node = found;
  let hops = 0;
  while (node.mergedIntoId && hops < 8) {
    const next = await select(`SELECT id, name, phone, merged_into_id AS mergedIntoId FROM customers WHERE id = ?${lock}`, node.mergedIntoId);
    if (!next) break;
    node = next;
    hops += 1;
  }
  if (node.mergedIntoId) throw new CustomerChainError();
  return { id: Number(node.id), name: String(node.name ?? ""), phone: String(node.phone ?? ""), viaMerged: hops > 0 };
}

/** Живая карточка либо новая: заводим только когда по номеру никого нет. */
export async function findOrCreateCustomerByPhone(db: CrmDatabase, rawPhone: string, name: string, options: { forUpdate?: boolean } = {}): Promise<{ customer: LiveCustomer; created: boolean }> {
  const existing = await findLiveCustomerByPhone(db, rawPhone, options);
  if (existing) return { customer: existing, created: false };
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new Error("Введите полный номер телефона");
  // Служебный номер «Бывшие владельцы» — не клиент: карточка с ним заводилась
  // второй, и машина исчезала из поиска. Для «клиент продал машину» есть
  // отдельная операция «Я продал машину».
  if (phone === ARCHIVE_PHONE) throw new Error("Это служебный номер «Бывшие владельцы» — на него не оформляют. Если клиент продал машину, нажмите «Я продал машину» в карточке автомобиля");
  const inserted = await db.prepare("INSERT INTO customers (phone, name) VALUES (?, ?)").run(phone, name);
  return { customer: { id: Number(inserted.lastInsertRowid), name, phone, viaMerged: false }, created: true };
}

/**
 * Занят ли номер другим живым клиентом. Объединённые карточки не считаются:
 * вернуть выжившей карточке её старый номер — нормально, дубль уже слит.
 */
export async function phoneTakenByAnotherCustomer(db: CrmDatabase, rawPhone: string, exceptCustomerId: number): Promise<{ id: number; name: string } | null> {
  const live = await findLiveCustomerByPhone(db, rawPhone).catch(() => null);
  if (!live || live.id === exceptCustomerId) return null;
  return { id: live.id, name: live.name };
}
