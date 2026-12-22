import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { availableExpression } from "@/lib/fluid-draw.server";
import { startOfServiceDay } from "@/lib/mechanic-shifts.server";
import {
  containerSalePrice,
  DEFAULT_WHOLESALE_MARKUP_PERCENT,
  normalizeMarkupPercent,
  oilAmountTiyn,
  type BuyerKind,
  type ContainerKind,
} from "@/lib/oil-pricing";
import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { SETTING_KEYS, getSettings } from "@/lib/settings.server";
import { ensureStorageSchema } from "@/lib/storage-schema.server";
import { ensureStockNoteSchema } from "@/lib/stock-note.server";
import { audit } from "@/lib/db";
import type { TransactionHooks } from "@/lib/request-keys.server";
import type { RequestOrigin } from "@/lib/request-origin";
import {
  ensureWarehouseSchema, sellWarehouseStock, WarehouseInsufficientQuantityError, WarehouseItemNotFoundError, WarehouseUnavailableError,
} from "@/lib/warehouse";

/**
 * Склад масла как отдельное место работы.
 *
 * Тара делится на бочки и канистры, у каждой тары своя цена литра для
 * розницы и для опта, масло продаётся не только через работу, а соседние СТО
 * берут его по своей наценке и рассчитываются в конце смены. Всё это
 * считается здесь — в одном месте, чтобы касса, склад и отчёт владельца
 * называли одну и ту же цифру.
 */

export type StorageMarkups = { drum: number; canister: number; wholesale: number };

export type StorageContainer = {
  /** Масло / антифриз / тормозная / ГУР / другое — подпись «вязкость» или «тип». */
  category: string;
  id: number;
  code: string;
  kind: ContainerKind;
  productId: number;
  productName: string;
  viscosity: string;
  approvals: string;
  nominalMl: number;
  remainingMl: number;
  availableMl: number;
  status: string;
  costPerLiterTiyn: number;
  /** Цена литра для покупателя с улицы или клиента сервиса. */
  retailPerLiterTiyn: number;
  /** Цена литра для СТО по общей оптовой наценке. */
  wholesalePerLiterTiyn: number;
  /** Цена клиенту, названная для этой тары при приходе; null — по наценке. */
  manualPricePerLiterTiyn: number | null;
  openedAt: string | null;
};

export type WholesaleBuyer = {
  id: number;
  name: string;
  phone: string;
  markupPercent: number | null;
  active: boolean;
  note: string;
  /** Сколько взял и не оплатил — масло и детали заказ-нарядом вместе. */
  unpaidTiyn: number;
  /** Из них детали со склада запчастей: литров у них нет, а расчёт их гасит. */
  unpaidPartsTiyn: number;
  unpaidLitres: number;
};

export type OilSale = {
  id: number;
  /** Код заказа-наряда, если продажа шла корзиной; пусто — одиночная. */
  orderCode?: string;
  containerId: number;
  containerCode: string;
  productName: string;
  viscosity: string;
  kind: ContainerKind;
  volumeMl: number;
  pricePerLiterTiyn: number;
  costPerLiterTiyn: number;
  amountTiyn: number;
  buyerKind: BuyerKind;
  buyerName: string;
  paymentMethod: string;
  paid: boolean;
  note: string;
  createdAt: string;
  /** Продажа возвращена: масло обратно в тару, деньги отданы. */
  returnedAt: string | null;
  returnReason: string;
  /**
   * Работа, в которой это масло залили в машину клиента СТО (долг СТО за
   * масло). У такой строки нет своей тары на руках: вернуть её «в бочку»
   * нельзя, можно только получить деньги или списать долг.
   */
  jobId: number | null;
  jobCode: string;
};

/** Способ «оплаты» у списанного долга: денег не было, в кассу и выручку не идёт. */
export const WRITEOFF_METHOD = "writeoff";

/**
 * Строка — долг СТО за масло, залитое в машину его клиента по работе.
 * Розница «к работе» (канистра на долив) сюда не относится: её покупатель
 * уносит тару и может принести назад.
 */
export function isPouredInJob(sale: { jobId: number | null; buyerKind: string }): boolean {
  return sale.jobId !== null && sale.buyerKind === "workshop";
}

export type StorageDaySummary = {
  day: string;
  sales: number;
  litres: number;
  revenueTiyn: number;
  costTiyn: number;
  unpaidTiyn: number;
  /** Возвращённые за день продажи — отдельной строкой, не в выручке. */
  returnedTiyn: number;
  returnedCount: number;
  /** Списанные долги СТО: масло ушло, денег не будет — не выручка. */
  writtenOffTiyn: number;
  writtenOffCount: number;
  /** Детали со склада запчастей, проданные с той же кассы (в выручку входят). */
  partsCount: number;
  partsRevenueTiyn: number;
  partsCostTiyn: number;
  byBuyer: Array<{ buyerKind: BuyerKind; buyerName: string; litres: number; amountTiyn: number; unpaidTiyn: number }>;
};

export async function storageMarkups(db: CrmDatabase): Promise<StorageMarkups> {
  const settings = await getSettings([
    SETTING_KEYS.oilMarkupPercent,
    SETTING_KEYS.oilCanisterMarkupPercent,
    SETTING_KEYS.oilWholesaleMarkupPercent,
  ], db);
  const read = (key: string, fallback: number) => normalizeMarkupPercent(settings.get(key)) ?? fallback;
  return {
    drum: read(SETTING_KEYS.oilMarkupPercent, 30),
    canister: read(SETTING_KEYS.oilCanisterMarkupPercent, 40),
    // Опт для СТО — по закупке, пока владелец не задал свой процент.
    wholesale: read(SETTING_KEYS.oilWholesaleMarkupPercent, DEFAULT_WHOLESALE_MARKUP_PERCENT),
  };
}

type ContainerRow = {
  id: number; code: string; kind: string; productId: number; productName: string; viscosity: string; approvals: string; category?: string | null;
  nominalMl: number; remainingMl: number; availableMl: number; status: string; costPerLiterTiyn: number;
  openedAt: string | null; catalogPriceTiyn: number; productMarkup: number | null; productManualPrice: number | null;
  productCanisterManualPrice: number | null; containerManualPrice: number | null;
};

function priceContainer(row: ContainerRow, markups: StorageMarkups): StorageContainer {
  const kind: ContainerKind = row.kind === "canister" ? "canister" : "drum";
  const base = {
    kind,
    costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
    productMarkupPercent: row.productMarkup,
    productManualPricePerLiterTiyn: row.productManualPrice,
    productCanisterManualPricePerLiterTiyn: row.productCanisterManualPrice,
    containerManualPricePerLiterTiyn: row.containerManualPrice,
    catalogPricePerLiterTiyn: Number(row.catalogPriceTiyn ?? 0),
    markups,
  };
  return {
    id: Number(row.id),
    code: row.code,
    kind,
    productId: Number(row.productId),
    productName: row.productName,
    viscosity: row.viscosity,
    category: String(row.category || "oil"),
    approvals: row.approvals,
    nominalMl: Number(row.nominalMl),
    remainingMl: Number(row.remainingMl),
    availableMl: Math.max(0, Number(row.availableMl ?? row.remainingMl)),
    status: row.status,
    costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
    retailPerLiterTiyn: containerSalePrice({ ...base, buyer: "walk_in" }).pricePerLiterTiyn,
    wholesalePerLiterTiyn: containerSalePrice({ ...base, buyer: "workshop" }).pricePerLiterTiyn,
    manualPricePerLiterTiyn: row.containerManualPrice === null || row.containerManualPrice === undefined ? null : Number(row.containerManualPrice),
    openedAt: row.openedAt ? String(row.openedAt) : null,
  };
}

const CONTAINER_SELECT = `SELECT c.id, c.code, c.kind, c.product_id AS productId, p.name AS productName, p.viscosity,
    p.approvals, COALESCE(p.category, 'oil') AS category, c.nominal_ml AS nominalMl, c.remaining_ml AS remainingMl, c.status,
    c.cost_per_liter_tiyn AS costPerLiterTiyn, c.opened_at AS openedAt,
    p.price_per_liter_tiyn AS catalogPriceTiyn, p.markup_percent AS productMarkup,
    p.sale_price_per_liter_tiyn AS productManualPrice,
    p.canister_sale_price_per_liter_tiyn AS productCanisterManualPrice,
    c.sale_price_per_liter_tiyn AS containerManualPrice,
    {available} AS availableMl
  FROM containers c JOIN products p ON p.id = c.product_id`;

export async function listContainers(db: CrmDatabase, knownMarkups?: StorageMarkups): Promise<StorageContainer[]> {
  await ensureStorageSchema(db);
  await ensureOilMarkupSchema(db);
  const markups = knownMarkups ?? await storageMarkups(db);
  // Резерв незакрытых работ считается без исключений — у продажи со склада
  // своей позиции работы нет, поэтому параметр «чужая позиция» равен нулю.
  const rows = await db.prepare(`${CONTAINER_SELECT.replace("{available}", availableExpression(db))}
    WHERE c.status IN ('open', 'sealed', 'quarantine')
    ORDER BY c.kind, p.name, c.status, c.opened_at, c.id`).all<ContainerRow>(0);
  return rows.map((row) => priceContainer(row, markups));
}

export async function listWholesaleBuyers(db: CrmDatabase): Promise<WholesaleBuyer[]> {
  await ensureStorageSchema(db);
  // Долг СТО — масло под запись плюс детали, отпущенные заказ-нарядом. Детали
  // считаются подзапросом, а не вторым LEFT JOIN: две таблицы в одном джойне
  // перемножили бы строки, и долг вырос бы в разы. Без деталей в долге кнопка
  // «Получить» не появлялась, хотя расчёт их гасил.
  const select = (withParts: boolean) => `SELECT b.id, b.name, b.phone, b.markup_percent AS markupPercent, b.active, b.note,
      COALESCE(SUM(s.amount_tiyn), 0) AS unpaidOilTiyn,
      COALESCE(SUM(s.volume_ml), 0) AS unpaidMl,
      ${withParts
        ? "COALESCE((SELECT SUM(ps.amount_tiyn) FROM storage_part_sales ps WHERE ps.workshop_id = b.id AND ps.paid = 0 AND ps.returned_at IS NULL), 0)"
        : "0"} AS unpaidPartsTiyn
    FROM wholesale_buyers b
    LEFT JOIN oil_sales s ON s.workshop_id = b.id AND s.paid = 0 AND s.returned_at IS NULL
    GROUP BY b.id, b.name, b.phone, b.markup_percent, b.active, b.note
    ORDER BY b.active DESC, b.name`;
  const rows = await db.prepare(select(true)).all<Record<string, unknown>>()
    // Таблицы деталей ещё нет (миграция 0009 не доехала) — долг только по маслу, как раньше.
    .catch(() => db.prepare(select(false)).all<Record<string, unknown>>());
  return rows.map((row) => ({
    id: Number(row.id),
    name: String(row.name ?? ""),
    phone: String(row.phone ?? ""),
    markupPercent: row.markupPercent === null || row.markupPercent === undefined ? null : Number(row.markupPercent),
    active: Number(row.active ?? 1) === 1,
    note: String(row.note ?? ""),
    unpaidTiyn: Number(row.unpaidOilTiyn ?? 0) + Number(row.unpaidPartsTiyn ?? 0),
    unpaidPartsTiyn: Number(row.unpaidPartsTiyn ?? 0),
    unpaidLitres: Number(row.unpaidMl ?? 0) / 1000,
  }));
}

export class StorageSaleError extends Error {}

/** Окно, в котором такая же продажа тому же покупателю похожа на повтор. */
export const DUPLICATE_SALE_WINDOW_MS = 10 * 60_000;

export type RecentDuplicateSale = {
  kind: "oil" | "part";
  saleId: number;
  orderCode: string;
  createdAt: string;
  /** «Vega Lube 5W-30, 27 л» или «Фильтр W712 × 2». */
  title: string;
  amountTiyn: number;
};

/**
 * Такая же продажа тому же покупателю была только что.
 *
 * Ключ запроса ловит повтор одной и той же попытки. Но 19.09 дубль был другим:
 * страницу обновили и оформили продажу заново — новая попытка, новый ключ.
 * Поэтому ещё и мягкая проверка по содержимому: тот же товар, тот же объём, тот
 * же покупатель за десять минут — спросить, а не молча продать второй раз.
 * Это не запрет: две одинаковые канистры подряд бывают, менеджер подтверждает.
 */
export class StorageDuplicateSaleError extends StorageSaleError {
  readonly duplicate: RecentDuplicateSale;
  constructor(duplicate: RecentDuplicateSale) {
    const at = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Almaty" }).format(new Date(duplicate.createdAt));
    super(`Такая же продажа тому же покупателю уже была в ${at}: ${duplicate.title}${duplicate.orderCode ? ` (заказ ${duplicate.orderCode})` : ""}. Если это новая продажа — подтвердите. Если повтор — ничего делать не нужно, прежняя уже записана.`);
    this.duplicate = duplicate;
  }
}

type DuplicateCheckInput = {
  lines: StorageOrderLine[];
  buyerKind: BuyerKind;
  workshopId?: number | null;
  customerId?: number | null;
};

/**
 * Ищет недавнюю такую же продажу. Товар сравнивается по продукту, а не по
 * таре: одинаковые канистры идут группой, и повторная продажа берёт уже
 * следующую канистру той же группы — по таре дубль не увидеть.
 */
async function findRecentDuplicateSale(tx: CrmDatabase, input: DuplicateCheckInput): Promise<RecentDuplicateSale | null> {
  const since = new Date(Date.now() - DUPLICATE_SALE_WINDOW_MS).toISOString();
  const workshopId = input.buyerKind === "workshop" ? Number(input.workshopId ?? 0) : 0;
  const customerId = Number(input.customerId ?? 0);
  const volumes = new Map<number, number>();
  for (const line of input.lines) {
    if (line.type === "container") volumes.set(line.containerId, (volumes.get(line.containerId) ?? 0) + line.volumeMl);
  }
  for (const [containerId, volumeMl] of volumes) {
    const row = await tx.prepare(`SELECT s.id, s.order_code AS orderCode, s.created_at AS createdAt, s.volume_ml AS volumeMl,
        s.amount_tiyn AS amountTiyn, p.name AS productName, p.viscosity
      FROM oil_sales s JOIN products p ON p.id = s.product_id
      WHERE s.product_id = (SELECT c.product_id FROM containers c WHERE c.id = ?)
        AND s.volume_ml = ? AND s.buyer_kind = ? AND s.returned_at IS NULL AND s.created_at >= ?
        AND COALESCE(s.workshop_id, 0) = ? AND COALESCE(s.customer_id, 0) = ?
      ORDER BY s.id DESC LIMIT 1`)
      .get<{ id: number; orderCode: string | null; createdAt: string | Date; volumeMl: number; amountTiyn: number; productName: string; viscosity: string | null }>(
        containerId, volumeMl, input.buyerKind, since, workshopId, customerId);
    if (row) {
      const litres = (Number(row.volumeMl) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 });
      return {
        kind: "oil", saleId: Number(row.id), orderCode: String(row.orderCode ?? ""),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
        // Вязкость часто уже стоит в названии — дважды «5W-30 5W-30» не пишем.
        title: `${row.productName}${row.viscosity && !String(row.productName).includes(row.viscosity) ? ` ${row.viscosity}` : ""}, ${litres} л`, amountTiyn: Number(row.amountTiyn),
      };
    }
  }
  for (const line of input.lines) {
    if (line.type !== "part") continue;
    const row = await tx.prepare(`SELECT ps.id, ps.order_code AS orderCode, ps.created_at AS createdAt, ps.quantity, ps.amount_tiyn AS amountTiyn, ps.name
      FROM storage_part_sales ps
      WHERE ps.item_id = ? AND ps.quantity = ? AND ps.buyer_kind = ? AND ps.returned_at IS NULL AND ps.created_at >= ?
        AND COALESCE(ps.workshop_id, 0) = ? AND COALESCE(ps.customer_id, 0) = ?
      ORDER BY ps.id DESC LIMIT 1`)
      .get<{ id: number; orderCode: string | null; createdAt: string | Date; quantity: number; amountTiyn: number; name: string }>(
        line.itemId, line.quantity, input.buyerKind, since, workshopId, customerId);
    if (row) {
      return {
        kind: "part", saleId: Number(row.id), orderCode: String(row.orderCode ?? ""),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
        title: `${row.name} × ${Number(row.quantity).toLocaleString("ru-KZ")}`, amountTiyn: Number(row.amountTiyn),
      };
    }
  }
  return null;
}

/**
 * Масло, залитое в машину клиента СТО-партнёра, — долг этого СТО.
 *
 * СТО меняет мотор, к нам приезжает его клиент, мы заливаем своё масло: деньги
 * за масло берём не с клиента, а с СТО в конце месяца. Раньше бочка
 * списывалась, а долг нигде не появлялся — во вкладке «Опт» стояло
 * «рассчитано», и с СТО нечего было спросить.
 *
 * Строка ложится в те же oil_sales, что и продажа со склада под запись:
 * `paid = 0`, и её гасит тот же расчёт кнопкой «Получить». Движение склада
 * уже записано списанием работы — здесь только деньги.
 */
export async function recordWorkshopOilDebt(tx: CrmDatabase, input: {
  containerId: number;
  productId: number;
  volumeMl: number;
  pricePerLiterTiyn: number;
  workshopId: number;
  customerId?: number | null;
  jobId: number;
  jobCode: string;
  soldBy: string;
}): Promise<number | null> {
  if (!(input.volumeMl > 0) || !(input.pricePerLiterTiyn > 0) || !input.workshopId) return null;
  const container = await tx.prepare("SELECT cost_per_liter_tiyn AS costPerLiterTiyn FROM containers WHERE id = ?")
    .get<{ costPerLiterTiyn: number }>(input.containerId);
  const amountTiyn = Math.round((input.volumeMl / 1000) * input.pricePerLiterTiyn);
  const inserted = await tx.prepare(`INSERT INTO oil_sales
      (container_id, product_id, volume_ml, price_per_liter_tiyn, cost_per_liter_tiyn, amount_tiyn,
       buyer_kind, workshop_id, customer_id, job_id, payment_method, paid, note, sold_by, created_at, order_code)
      VALUES (?, ?, ?, ?, ?, ?, 'workshop', ?, ?, ?, 'cash', 0, ?, ?, ?, ?)`)
    .run(input.containerId, input.productId, input.volumeMl, input.pricePerLiterTiyn,
      Math.max(0, Number(container?.costPerLiterTiyn ?? 0)), amountTiyn,
      input.workshopId, input.customerId ?? null, input.jobId,
      `Залито в работе ${input.jobCode}`.slice(0, 300), input.soldBy.slice(0, 120), new Date().toISOString(), input.jobCode.slice(0, 40));
  return Number(inserted.lastInsertRowid) || null;
}

export type SaleInput = {
  containerId: number;
  volumeMl: number;
  buyerKind: BuyerKind;
  workshopId?: number | null;
  customerId?: number | null;
  jobId?: number | null;
  paymentMethod: string;
  paid: boolean;
  note: string;
  /** Цена, если её назвали вручную — иначе считается по таре и покупателю. */
  pricePerLiterTiyn?: number | null;
  /** Спросить, если такая же продажа тому же покупателю была за последние 10 минут. */
  checkDuplicates?: boolean;
};

/**
 * Продажа масла со склада.
 *
 * Списывается ровно из указанной тары: покупатель уносит эту канистру, а не
 * «литры вообще», поэтому добора из соседней ёмкости нет. Из бочки продать
 * можно только то, что не обещано незакрытым работам. Деньги и покупатель
 * пишутся рядом с движением склада — одной транзакцией, чтобы остаток и
 * касса не разошлись на полдороге.
 */
export async function sellOil(db: CrmDatabase, input: SaleInput, soldBy: string, hooks?: TransactionHooks<OilSale>): Promise<OilSale> {
  await ensureStorageSchema(db);
  await ensureOilMarkupSchema(db);
  const markups = await storageMarkups(db);
  return db.transaction(async (tx) => {
    // Ключ запроса — первым делом, до блокировки тары: повтор той же попытки
    // встаёт в очередь на ключе и получает прежний ответ.
    await hooks?.begin?.(tx);
    if (input.checkDuplicates) {
      const duplicate = await findRecentDuplicateSale(tx, {
        lines: [{ type: "container", containerId: input.containerId, volumeMl: input.volumeMl }],
        buyerKind: input.buyerKind, workshopId: input.workshopId, customerId: input.customerId,
      });
      if (duplicate) throw new StorageDuplicateSaleError(duplicate);
    }
    const sale = await sellOilInTransaction(tx, input, soldBy, markups, "");
    await hooks?.end?.(tx, sale);
    return sale;
  });
}

/** Код заказа-наряда со склада: короткий, читается вслух покупателю. */
export function newStorageOrderCode(): string {
  return `S-${Date.now().toString(36).toUpperCase().slice(-6)}${Math.floor(Math.random() * 36).toString(36).toUpperCase()}`;
}

async function sellOilInTransaction(tx: CrmDatabase, input: SaleInput, soldBy: string, markups: StorageMarkups, orderCode: string): Promise<OilSale> {
  {
    // Тара под блокировкой: две одновременные продажи из одной бочки читали
    // один и тот же свободный остаток и вдвоём распродавали масло, обещанное
    // открытым работам. Вторая теперь ждёт первую и видит уже новый остаток.
    const row = await tx.prepare(`${CONTAINER_SELECT.replace("{available}", availableExpression(tx))}
      WHERE c.id = ? FOR UPDATE OF c`).get<ContainerRow>(0, input.containerId);
    if (!row) throw new StorageSaleError("Такой тары на складе нет");
    if (row.status === "quarantine") throw new StorageSaleError("Тара на карантине — продавать из неё нельзя");
    if (row.status === "empty") throw new StorageSaleError("Тара уже пустая");

    const container = priceContainer(row, markups);
    if (input.volumeMl > container.availableMl) {
      throw new StorageSaleError(`В этой таре свободно ${(container.availableMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 })} л — остальное обещано незакрытым работам`);
    }

    let workshopMarkup: number | null = null;
    let buyerName = input.buyerKind === "walk_in" ? "Покупатель" : "Клиент";
    if (input.buyerKind === "workshop") {
      if (!input.workshopId) throw new StorageSaleError("Выберите СТО, которому отпускаете масло");
      const buyer = await tx.prepare("SELECT name, markup_percent AS markupPercent, active FROM wholesale_buyers WHERE id = ?")
        .get<{ name: string; markupPercent: number | null; active: number }>(input.workshopId);
      if (!buyer) throw new StorageSaleError("Такого СТО нет в списке");
      if (Number(buyer.active) !== 1) throw new StorageSaleError("Это СТО отключено — включите его в списке покупателей");
      workshopMarkup = buyer.markupPercent;
      buyerName = buyer.name;
    }

    const computed = containerSalePrice({
      kind: container.kind,
      costPerLiterTiyn: container.costPerLiterTiyn,
      productMarkupPercent: row.productMarkup,
      productManualPricePerLiterTiyn: row.productManualPrice,
      productCanisterManualPricePerLiterTiyn: row.productCanisterManualPrice,
      containerManualPricePerLiterTiyn: row.containerManualPrice,
      catalogPricePerLiterTiyn: Number(row.catalogPriceTiyn ?? 0),
      buyer: input.buyerKind,
      workshopMarkupPercent: workshopMarkup,
      markups,
    });
    const pricePerLiterTiyn = input.pricePerLiterTiyn && input.pricePerLiterTiyn > 0
      ? Math.round(input.pricePerLiterTiyn)
      : computed.pricePerLiterTiyn;
    // Тара без закупки и без прайса даёт цену 0: проверка «ниже закупки» её
    // пропускала, масло списывалось, а продажа записывалась на 0 ₸ — как у
    // деталей без цены клиенту, это отказ, а не бесплатная раздача.
    if (!(pricePerLiterTiyn > 0)) {
      throw new StorageSaleError("У этой тары нет цены (закупка и прайс не указаны) — впишите цену за литр");
    }
    // Ниже закупки не продаём: это не скидка, а недостача, оформленная как продажа.
    if (container.costPerLiterTiyn > 0 && pricePerLiterTiyn < container.costPerLiterTiyn) {
      throw new StorageSaleError(`Цена ${Math.round(pricePerLiterTiyn / 100).toLocaleString("ru-KZ")} ₸ ниже закупки ${Math.round(container.costPerLiterTiyn / 100).toLocaleString("ru-KZ")} ₸ за литр`);
    }
    const amountTiyn = oilAmountTiyn(pricePerLiterTiyn, input.volumeMl);

    const updated = await tx.prepare(`UPDATE containers
      SET remaining_ml = remaining_ml - ?,
        status = CASE WHEN remaining_ml - ? <= 0 THEN 'empty' ELSE 'open' END,
        opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP)
      WHERE id = ? AND remaining_ml >= ?`).run(input.volumeMl, input.volumeMl, input.containerId, input.volumeMl);
    if (Number(updated.changes ?? 0) === 0) throw new StorageSaleError("Остаток изменился — обновите склад и повторите");

    const balance = await tx.prepare("SELECT remaining_ml AS remainingMl FROM containers WHERE id = ?")
      .get<{ remainingMl: number }>(input.containerId);
    await tx.prepare(`INSERT INTO stock_movements (container_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn)
      VALUES (?, 'retail', ?, ?, ?, ?)`)
      .run(input.containerId, -input.volumeMl, Number(balance?.remainingMl ?? 0),
        `Продажа: ${buyerName}${input.note ? ` — ${input.note}` : ""}`, pricePerLiterTiyn);

    // Штамп пишем сами в ISO, как у работ и смен. SQLite по умолчанию ставит
    // «2026-09-14 19:05:00» с пробелом, а границы дня сравниваются строкой с
    // «T» — и продажа с полуночи до пяти утра по Алматы уезжала в чужой день.
    const createdAt = new Date().toISOString();
    const inserted = await tx.prepare(`INSERT INTO oil_sales
      (container_id, product_id, volume_ml, price_per_liter_tiyn, cost_per_liter_tiyn, amount_tiyn,
       buyer_kind, workshop_id, customer_id, job_id, payment_method, paid, note, sold_by, created_at, order_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.containerId, container.productId, input.volumeMl, pricePerLiterTiyn, container.costPerLiterTiyn,
        amountTiyn, input.buyerKind, input.workshopId ?? null, input.customerId ?? null, input.jobId ?? null,
        input.paymentMethod, input.paid ? 1 : 0, input.note, soldBy, createdAt, orderCode);

    return {
      id: Number(inserted.lastInsertRowid),
      orderCode,
      containerId: container.id,
      containerCode: container.code,
      productName: container.productName,
      viscosity: container.viscosity,
      kind: container.kind,
      volumeMl: input.volumeMl,
      pricePerLiterTiyn,
      costPerLiterTiyn: container.costPerLiterTiyn,
      amountTiyn,
      buyerKind: input.buyerKind,
      buyerName,
      paymentMethod: input.paymentMethod,
      paid: input.paid,
      note: input.note,
      createdAt,
      returnedAt: null,
      returnReason: "",
      jobId: input.jobId ?? null,
      jobCode: "",
    };
  }
}

/** Строка заказа-наряда: тара литрами или деталь штуками. */
export type StorageOrderLine =
  | { type: "container"; containerId: number; volumeMl: number; pricePerLiterTiyn?: number | null }
  | { type: "part"; itemId: number; quantity: number; unitPriceTiyn?: number | null };

export type StorageOrderInput = {
  lines: StorageOrderLine[];
  buyerKind: BuyerKind;
  workshopId?: number | null;
  customerId?: number | null;
  jobId?: number | null;
  paymentMethod: string;
  paid: boolean;
  note: string;
  /** Спросить, если такая же продажа тому же покупателю была за последние 10 минут. */
  checkDuplicates?: boolean;
};

export type PartSale = {
  id: number;
  orderCode: string;
  itemId: number;
  sku: string;
  name: string;
  quantity: number;
  unitPriceTiyn: number;
  costTiyn: number;
  amountTiyn: number;
  buyerKind: BuyerKind;
  buyerName: string;
  paymentMethod: string;
  paid: boolean;
  note: string;
  createdAt: string;
  returnedAt: string | null;
  returnReason: string;
};

export type StorageOrder = {
  orderCode: string;
  sales: OilSale[];
  parts: PartSale[];
  totalTiyn: number;
  paid: boolean;
  paymentMethod: string;
  buyerName: string;
};

/**
 * Заказ-наряд со склада: масло литрами, антифриз канистрами и фильтры штуками
 * одному покупателю одной оплатой — одной транзакцией. Раньше каждую строку
 * продавали отдельно (масло — тут, фильтр — во вкладке запчастей), и на
 * стойке это было три чека вместо одного. Любая строка не прошла — не
 * записывается ничего.
 */
export async function sellStorageOrder(db: CrmDatabase, input: StorageOrderInput, soldBy: string, hooks?: TransactionHooks<StorageOrder>): Promise<StorageOrder> {
  if (!input.lines.length) throw new StorageSaleError("В заказе нет ни одной строки");
  await ensureStorageSchema(db);
  await ensureOilMarkupSchema(db);
  if (input.lines.some((line) => line.type === "part")) await ensureWarehouseSchema(db);
  const markups = await storageMarkups(db);
  const orderCode = newStorageOrderCode();
  const paid = input.buyerKind === "workshop" ? input.paid : true;

  return db.transaction(async (tx) => {
    // Ключ запроса — первым делом, до блокировок тары: повтор той же попытки
    // встаёт в очередь на ключе и получает прежний ответ, а не вторую продажу.
    await hooks?.begin?.(tx);
    const sales: OilSale[] = [];
    const parts: PartSale[] = [];
    let buyerName = input.buyerKind === "walk_in" ? "Покупатель" : "Клиент";
    if (input.buyerKind === "workshop") {
      if (!input.workshopId) throw new StorageSaleError("Выберите СТО, которому отпускаете товар");
      const buyer = await tx.prepare("SELECT name, active FROM wholesale_buyers WHERE id = ?").get<{ name: string; active: number }>(input.workshopId);
      if (!buyer) throw new StorageSaleError("Такого СТО нет в списке");
      if (Number(buyer.active) !== 1) throw new StorageSaleError("Это СТО отключено — включите его в списке покупателей");
      buyerName = buyer.name;
    }
    if (input.checkDuplicates) {
      const duplicate = await findRecentDuplicateSale(tx, input);
      if (duplicate) throw new StorageDuplicateSaleError(duplicate);
    }
    // Одна и та же тара дважды в заказе — складываем в одну строку: две
    // продажи из одной канистры читали бы один свободный остаток.
    const containerLines = new Map<number, Extract<StorageOrderLine, { type: "container" }>>();
    for (const line of input.lines) {
      if (line.type !== "container") continue;
      const known = containerLines.get(line.containerId);
      containerLines.set(line.containerId, known ? { ...known, volumeMl: known.volumeMl + line.volumeMl } : line);
    }
    for (const line of containerLines.values()) {
      sales.push(await sellOilInTransaction(tx, {
        containerId: line.containerId, volumeMl: line.volumeMl, buyerKind: input.buyerKind,
        workshopId: input.workshopId ?? null, customerId: input.customerId ?? null, jobId: input.jobId ?? null,
        paymentMethod: input.paymentMethod, paid, note: input.note, pricePerLiterTiyn: line.pricePerLiterTiyn ?? null,
      }, soldBy, markups, orderCode));
    }
    const createdAt = new Date().toISOString();
    for (const line of input.lines) {
      if (line.type !== "part") continue;
      if (!Number.isFinite(line.quantity) || line.quantity <= 0) throw new StorageSaleError("Количество детали должно быть больше нуля");
      // Остаток списывает склад запчастей — с его же проверками наличия и «в продаже».
      let sold;
      try {
        sold = await sellWarehouseStock(tx, line.itemId, line.quantity, orderCode, `Продажа со склада: ${buyerName}${input.note ? ` — ${input.note}` : ""}`,
          async (auditTx, itemId, action, details) => { await audit("storage", soldBy, action, "warehouse_item", itemId, { ...details, orderCode }, auditTx); });
      } catch (error) {
        if (error instanceof WarehouseInsufficientQuantityError) throw new StorageSaleError("Этой детали на складе меньше, чем в заказе");
        if (error instanceof WarehouseUnavailableError) throw new StorageSaleError("Деталь снята с продажи (нет цены клиенту) — поставьте цену во вкладке «Фильтры и запчасти»");
        if (error instanceof WarehouseItemNotFoundError) throw new StorageSaleError("Такой детали на складе запчастей нет");
        throw error;
      }
      const unitPriceTiyn = line.unitPriceTiyn && line.unitPriceTiyn > 0 ? Math.round(line.unitPriceTiyn) : Number(sold.salePriceTiyn);
      if (unitPriceTiyn <= 0) throw new StorageSaleError(`У «${sold.name}» нет цены клиенту — впишите цену в заказе или на складе`);
      if (Number(sold.costTiyn) > 0 && unitPriceTiyn < Number(sold.costTiyn)) {
        throw new StorageSaleError(`Цена «${sold.name}» ${Math.round(unitPriceTiyn / 100).toLocaleString("ru-KZ")} ₸ ниже закупки ${Math.round(Number(sold.costTiyn) / 100).toLocaleString("ru-KZ")} ₸`);
      }
      const amountTiyn = Math.round(unitPriceTiyn * line.quantity);
      const inserted = await tx.prepare(`INSERT INTO storage_part_sales
        (order_code, item_id, sku, name, quantity, unit_price_tiyn, cost_tiyn, amount_tiyn, buyer_kind, workshop_id, customer_id, payment_method, paid, note, sold_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(orderCode, sold.id, sold.sku, sold.name, line.quantity, unitPriceTiyn, Number(sold.costTiyn), amountTiyn,
          input.buyerKind, input.workshopId ?? null, input.customerId ?? null, input.paymentMethod, paid ? 1 : 0, input.note, soldBy, createdAt);
      parts.push({
        id: Number(inserted.lastInsertRowid), orderCode, itemId: sold.id, sku: sold.sku, name: sold.name, quantity: line.quantity,
        unitPriceTiyn, costTiyn: Number(sold.costTiyn), amountTiyn, buyerKind: input.buyerKind, buyerName,
        paymentMethod: input.paymentMethod, paid, note: input.note, createdAt, returnedAt: null, returnReason: "",
      });
    }
    const totalTiyn = sales.reduce((sum, sale) => sum + sale.amountTiyn, 0) + parts.reduce((sum, part) => sum + part.amountTiyn, 0);
    const order: StorageOrder = { orderCode, sales, parts, totalTiyn, paid, paymentMethod: input.paymentMethod, buyerName };
    await hooks?.end?.(tx, order);
    return order;
  });
}

/** Продажи деталей со склада за день — рядом с маслом в журнале дня. */
export async function listPartSales(db: CrmDatabase, day: Date, limit = 300): Promise<PartSale[]> {
  await ensureStorageSchema(db);
  const from = startOfServiceDay(day);
  const to = new Date(from.getTime() + 24 * 60 * 60_000);
  const rows = await db.prepare(`SELECT s.id, s.order_code AS orderCode, s.item_id AS itemId, s.sku, s.name, s.quantity, s.unit_price_tiyn AS unitPriceTiyn,
      s.cost_tiyn AS costTiyn, s.amount_tiyn AS amountTiyn, s.buyer_kind AS buyerKind,
      COALESCE(b.name, cu.name, CASE s.buyer_kind WHEN 'walk_in' THEN 'Покупатель' ELSE 'Клиент' END) AS buyerName,
      s.payment_method AS paymentMethod, s.paid, s.note, s.created_at AS createdAt, s.returned_at AS returnedAt, s.return_reason AS returnReason
    FROM storage_part_sales s
    LEFT JOIN wholesale_buyers b ON b.id = s.workshop_id
    LEFT JOIN customers cu ON cu.id = s.customer_id
    WHERE s.created_at >= ? AND s.created_at < ?
    ORDER BY s.created_at DESC, s.id DESC LIMIT ?`).all<Record<string, unknown>>(from.toISOString(), to.toISOString(), limit)
    // Таблицы ещё нет (миграция 0009 не доехала) — журнал масла показывается без деталей.
    .catch(() => [] as Record<string, unknown>[]);
  return rows.map((row) => ({
    id: Number(row.id), orderCode: String(row.orderCode ?? ""), itemId: Number(row.itemId), sku: String(row.sku ?? ""), name: String(row.name ?? ""),
    quantity: Number(row.quantity ?? 0), unitPriceTiyn: Number(row.unitPriceTiyn ?? 0), costTiyn: Number(row.costTiyn ?? 0), amountTiyn: Number(row.amountTiyn ?? 0),
    buyerKind: String(row.buyerKind) as BuyerKind, buyerName: String(row.buyerName ?? ""), paymentMethod: String(row.paymentMethod ?? "cash"),
    paid: Number(row.paid ?? 1) === 1, note: String(row.note ?? ""), createdAt: String(row.createdAt ?? ""),
    returnedAt: row.returnedAt ? String(row.returnedAt instanceof Date ? row.returnedAt.toISOString() : row.returnedAt) : null,
    returnReason: String(row.returnReason ?? ""),
  }));
}

export async function listSales(db: CrmDatabase, day: Date, limit = 100): Promise<OilSale[]> {
  await ensureStorageSchema(db);
  const from = startOfServiceDay(day);
  const to = new Date(from.getTime() + 24 * 60 * 60_000);
  const select = (withOrder: boolean) => `SELECT s.id, s.container_id AS containerId, c.code AS containerCode, c.kind,
      p.name AS productName, p.viscosity, s.volume_ml AS volumeMl, s.price_per_liter_tiyn AS pricePerLiterTiyn,
      s.cost_per_liter_tiyn AS costPerLiterTiyn, s.amount_tiyn AS amountTiyn, s.buyer_kind AS buyerKind,
      COALESCE(b.name, cu.name, CASE s.buyer_kind WHEN 'walk_in' THEN 'Покупатель' ELSE 'Клиент' END) AS buyerName,
      s.payment_method AS paymentMethod, s.paid, s.note, s.created_at AS createdAt,
      s.returned_at AS returnedAt, s.return_reason AS returnReason, s.job_id AS jobId, j.code AS jobCode${withOrder ? ", s.order_code AS orderCode" : ""}
    FROM oil_sales s
    JOIN containers c ON c.id = s.container_id
    JOIN products p ON p.id = s.product_id
    LEFT JOIN wholesale_buyers b ON b.id = s.workshop_id
    LEFT JOIN customers cu ON cu.id = s.customer_id
    LEFT JOIN service_jobs j ON j.id = s.job_id
    WHERE s.created_at >= ? AND s.created_at < ?
    ORDER BY s.created_at DESC, s.id DESC LIMIT ?`;
  const rows = await db.prepare(select(true)).all<Record<string, unknown>>(from.toISOString(), to.toISOString(), limit)
    // База без order_code (миграция 0009 ещё не доехала) — журнал без кодов заказов.
    .catch(() => db.prepare(select(false)).all<Record<string, unknown>>(from.toISOString(), to.toISOString(), limit));
  return rows.map(saleFromRow);
}

/** Строка продажи из базы — одна и та же для журнала дня и для ответа на действие. */
function saleFromRow(row: Record<string, unknown>): OilSale {
  return {
    id: Number(row.id),
    orderCode: String(row.orderCode ?? ""),
    containerId: Number(row.containerId),
    containerCode: String(row.containerCode ?? ""),
    productName: String(row.productName ?? ""),
    viscosity: String(row.viscosity ?? ""),
    kind: row.kind === "canister" ? "canister" : "drum",
    volumeMl: Number(row.volumeMl ?? 0),
    pricePerLiterTiyn: Number(row.pricePerLiterTiyn ?? 0),
    costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
    amountTiyn: Number(row.amountTiyn ?? 0),
    buyerKind: (String(row.buyerKind ?? "walk_in")) as BuyerKind,
    buyerName: String(row.buyerName ?? ""),
    paymentMethod: String(row.paymentMethod ?? "cash"),
    paid: Number(row.paid ?? 1) === 1,
    note: String(row.note ?? ""),
    createdAt: String(row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt ?? ""),
    returnedAt: row.returnedAt ? String(row.returnedAt instanceof Date ? row.returnedAt.toISOString() : row.returnedAt) : null,
    returnReason: String(row.returnReason ?? ""),
    jobId: row.jobId === null || row.jobId === undefined ? null : Number(row.jobId),
    jobCode: String(row.jobCode ?? ""),
  };
}

/**
 * Продажу записали не с тем признаком оплаты.
 *
 * СТО берёт масло под запись, а в форме по умолчанию стояло «оплачено»: масло
 * уходило, долг не появлялся, и во вкладке «Опт» было «рассчитано». Здесь
 * признак правится по факту: продажа СТО переводится в долг или, наоборот,
 * помечается оплаченной, когда деньги пришли. Возвращённую продажу не трогаем
 * — её уже нет в расчётах.
 */
export async function setSalePaid(db: CrmDatabase, input: { saleId: number; paid: boolean; paymentMethod?: string; actor: string; origin?: RequestOrigin }): Promise<{ id: number; paid: boolean; amountTiyn: number; buyerKind: string; workshopId: number | null }> {
  await ensureStorageSchema(db);
  return db.transaction(async (tx) => {
    const sale = await tx.prepare(`SELECT id, amount_tiyn AS amountTiyn, buyer_kind AS buyerKind, workshop_id AS workshopId,
        paid, returned_at AS returnedAt, payment_method AS paymentMethod FROM oil_sales WHERE id = ? FOR UPDATE`)
      .get<{ id: number; amountTiyn: number; buyerKind: string; workshopId: number | null; paid: number; returnedAt: string | null; paymentMethod: string }>(input.saleId);
    if (!sale) throw new StorageSaleError("Такой продажи нет");
    if (sale.returnedAt) throw new StorageSaleError("Эта продажа возвращена — признак оплаты у неё уже ничего не решает");
    // Списанный долг помечен «оплачено» без денег: переключатель оплаты вернул
    // бы его в долг со способом writeoff или записал бы в кассу несуществующие
    // деньги. Решение о списании — отдельное, и отменять его отсюда нельзя.
    if (sale.paymentMethod === WRITEOFF_METHOD) throw new StorageSaleError("Долг по этой продаже списан — признак оплаты у неё не меняется");
    if (!input.paid && sale.buyerKind !== "workshop") {
      throw new StorageSaleError("Под запись отпускаем только СТО-партнёрам: розничная продажа оплачивается сразу");
    }
    if (Number(sale.paid) === (input.paid ? 1 : 0)) {
      return { id: Number(sale.id), paid: input.paid, amountTiyn: Number(sale.amountTiyn), buyerKind: String(sale.buyerKind), workshopId: sale.workshopId === null ? null : Number(sale.workshopId) };
    }
    await tx.prepare("UPDATE oil_sales SET paid = ?, payment_method = ? WHERE id = ?")
      .run(input.paid ? 1 : 0, input.paymentMethod?.trim() || sale.paymentMethod, input.saleId);
    // Адрес и браузер — рядом с ролью: «оплачено» по долгу СТО — это деньги,
    // а PIN менеджеров общий (SEC-02).
    await audit(input.actor, 1, input.paid ? "oil_sale_marked_paid" : "oil_sale_marked_unpaid", "oil_sale", input.saleId, {
      amountTiyn: Number(sale.amountTiyn), workshopId: sale.workshopId, buyerKind: sale.buyerKind, ...input.origin,
    }, tx);
    return { id: Number(sale.id), paid: input.paid, amountTiyn: Number(sale.amountTiyn), buyerKind: String(sale.buyerKind), workshopId: sale.workshopId === null ? null : Number(sale.workshopId) };
  });
}

/**
 * Возврат продажи со склада: покупатель принёс канистру назад (не подошло,
 * передумал) или СТО вернуло часть опта. Масло ложится обратно в ту же тару
 * движением прихода с пометкой, деньги считаются отданными, продажа остаётся
 * в журнале дня строкой «возврат» — иначе касса за день не сойдётся с
 * фактом. Вернуть можно только целиком и только один раз.
 */
export async function returnSale(db: CrmDatabase, input: { saleId: number; reason: string; actor: string; origin?: RequestOrigin }, hooks?: TransactionHooks<OilSale & { restoredMl: number }>): Promise<OilSale & { restoredMl: number }> {
  await ensureStorageSchema(db);
  await ensureStockNoteSchema(db).catch(() => undefined);
  return db.transaction(async (tx) => {
    await hooks?.begin?.(tx);
    // Блокируем продажу и тару; работа — внешним соединением, её не блокируем
    // (FOR UPDATE на nullable-стороне LEFT JOIN Postgres не принимает).
    const sale = await tx.prepare(`SELECT s.id, s.container_id AS containerId, s.volume_ml AS volumeMl, s.amount_tiyn AS amountTiyn,
        s.returned_at AS returnedAt, s.paid, s.payment_method AS paymentMethod, s.buyer_kind AS buyerKind, s.job_id AS jobId, j.code AS jobCode,
        c.remaining_ml AS remainingMl, c.nominal_ml AS nominalMl, c.status
      FROM oil_sales s JOIN containers c ON c.id = s.container_id LEFT JOIN service_jobs j ON j.id = s.job_id
      WHERE s.id = ? FOR UPDATE OF s, c`)
      .get<{ id: number; containerId: number; volumeMl: number; amountTiyn: number; returnedAt: string | null; paid: number; paymentMethod: string; buyerKind: string; jobId: number | null; jobCode: string | null; remainingMl: number; nominalMl: number; status: string }>(input.saleId);
    if (!sale) throw new StorageSaleError("Такой продажи нет");
    if (sale.returnedAt) throw new StorageSaleError("Эта продажа уже возвращена");
    // Долг СТО за масло, залитое в машину клиента: масла на руках нет — оно в
    // моторе. «Возврат» клал эти литры обратно в бочку, и на складе появлялось
    // 4–6 л, которых нет, а долг исчезал без оплаты. Для такой строки — только
    // «Получить» (СТО заплатило) или «Списать долг» (платить не будет).
    if (isPouredInJob({ jobId: sale.jobId === null || sale.jobId === undefined ? null : Number(sale.jobId), buyerKind: String(sale.buyerKind) })) {
      throw new StorageSaleError(`Масло залито в машину по работе ${sale.jobCode || `#${sale.jobId}`} — вернуть его в тару нельзя. Если СТО за него платить не будет, нажмите «Списать долг» (владелец).`);
    }
    if (sale.paymentMethod === WRITEOFF_METHOD) {
      throw new StorageSaleError("Долг по этой продаже списан — масло числится отданным. Если его привезли назад, примите его приходом.");
    }
    const volumeMl = Number(sale.volumeMl);
    const nextRemaining = Number(sale.remainingMl) + volumeMl;
    if (nextRemaining > Number(sale.nominalMl)) {
      throw new StorageSaleError(`В тару не влезет: остаток ${(Number(sale.remainingMl) / 1000).toLocaleString("ru-KZ")} л плюс возврат ${(volumeMl / 1000).toLocaleString("ru-KZ")} л больше объёма ${(Number(sale.nominalMl) / 1000).toLocaleString("ru-KZ")} л. Примите возврат новой тарой во вкладке «Приход» и спишите продажу как потерю.`);
    }
    const now = new Date().toISOString();
    // Пустая тара после возврата снова открыта — из неё можно лить и продавать.
    const nextStatus = sale.status === "empty" ? "open" : sale.status;
    await tx.prepare("UPDATE containers SET remaining_ml = ?, status = ? WHERE id = ?").run(nextRemaining, nextStatus, sale.containerId);
    await tx.prepare(`INSERT INTO stock_movements (container_id, order_id, job_id, type, delta_ml, balance_after_ml, note, created_at)
      VALUES (?, NULL, NULL, 'adjustment', ?, ?, ?, ?)`)
      .run(sale.containerId, volumeMl, nextRemaining, `Возврат продажи #${sale.id}: ${input.reason}`.slice(0, 300), now);
    await tx.prepare("UPDATE oil_sales SET returned_at = ?, return_reason = ? WHERE id = ?").run(now, input.reason.slice(0, 300), sale.id);
    await audit("storage", input.actor, "oil_sale_returned", "oil_sale", sale.id, {
      containerId: sale.containerId, volumeMl, amountTiyn: Number(sale.amountTiyn), wasPaid: Number(sale.paid) === 1, reason: input.reason, ...input.origin,
    }, tx);
    const [returned] = await listSalesById(tx, [sale.id]);
    const result = { ...returned, restoredMl: volumeMl };
    await hooks?.end?.(tx, result);
    return result;
  });
}

/**
 * Списать долг СТО по строке продажи — без возврата литров.
 *
 * Долг за масло, залитое в машину клиента СТО, закрывался «Возвратом»: литры
 * ложились обратно в бочку (которых там нет), а долг пропадал без следа
 * причины. Кнопкой пользовались как «удалить» — «СТО заведено по ошибке».
 * Списание — отдельное решение владельца: склад не трогается (масло уже в
 * машине), строка остаётся в журнале с пометкой и причиной, деньги в кассу не
 * идут (способ оплаты writeoff), а в марже масло стоит закупкой без выручки.
 */
export async function writeOffSaleDebt(
  db: CrmDatabase,
  input: { saleId: number; reason: string; actor: { actorType: string; actorId: string | number }; origin?: RequestOrigin },
  hooks?: TransactionHooks<OilSale>,
): Promise<OilSale> {
  await ensureStorageSchema(db);
  return db.transaction(async (tx) => {
    await hooks?.begin?.(tx);
    const sale = await tx.prepare(`SELECT id, amount_tiyn AS amountTiyn, volume_ml AS volumeMl, buyer_kind AS buyerKind,
        workshop_id AS workshopId, job_id AS jobId, paid, returned_at AS returnedAt, payment_method AS paymentMethod, note
      FROM oil_sales WHERE id = ? FOR UPDATE`)
      .get<{ id: number; amountTiyn: number; volumeMl: number; buyerKind: string; workshopId: number | null; jobId: number | null; paid: number; returnedAt: string | null; paymentMethod: string; note: string | null }>(input.saleId);
    if (!sale) throw new StorageSaleError("Такой продажи нет");
    if (sale.returnedAt) throw new StorageSaleError("Эта продажа возвращена — долга по ней нет");
    if (sale.buyerKind !== "workshop") throw new StorageSaleError("Списать можно только долг СТО — розница оплачивается сразу");
    if (sale.paymentMethod === WRITEOFF_METHOD) throw new StorageSaleError("Долг по этой продаже уже списан");
    if (Number(sale.paid) === 1) throw new StorageSaleError("Эта продажа оплачена — списывать нечего");
    const reason = input.reason.trim().slice(0, 200);
    // Причина — и в журнале действий, и в самой строке: журнал дня и выгрузка
    // показывают примечание продажи, а не детали аудита.
    const previousNote = String(sale.note ?? "").trim();
    const note = `${previousNote}${previousNote ? " · " : ""}Долг списан: ${reason}`.slice(0, 300);
    await tx.prepare("UPDATE oil_sales SET paid = 1, payment_method = ?, note = ? WHERE id = ?").run(WRITEOFF_METHOD, note, sale.id);
    await audit(input.actor.actorType, input.actor.actorId, "oil_sale_debt_written_off", "oil_sale", sale.id, {
      ...input.origin,
      amountTiyn: Number(sale.amountTiyn), volumeMl: Number(sale.volumeMl), workshopId: sale.workshopId, jobId: sale.jobId, reason,
    }, tx);
    const [written] = await listSalesById(tx, [sale.id]);
    await hooks?.end?.(tx, written);
    return written;
  });
}

async function listSalesById(db: CrmDatabase, ids: number[]): Promise<OilSale[]> {
  if (!ids.length) return [];
  const holes = ids.map(() => "?").join(",");
  const rows = await db.prepare(`SELECT s.id, s.container_id AS containerId, c.code AS containerCode, c.kind,
      p.name AS productName, p.viscosity, s.volume_ml AS volumeMl, s.price_per_liter_tiyn AS pricePerLiterTiyn,
      s.cost_per_liter_tiyn AS costPerLiterTiyn, s.amount_tiyn AS amountTiyn, s.buyer_kind AS buyerKind,
      COALESCE(b.name, cu.name, CASE s.buyer_kind WHEN 'walk_in' THEN 'Покупатель' ELSE 'Клиент' END) AS buyerName,
      s.payment_method AS paymentMethod, s.paid, s.note, s.created_at AS createdAt,
      s.returned_at AS returnedAt, s.return_reason AS returnReason, s.order_code AS orderCode, s.job_id AS jobId, j.code AS jobCode
    FROM oil_sales s
    JOIN containers c ON c.id = s.container_id
    JOIN products p ON p.id = s.product_id
    LEFT JOIN wholesale_buyers b ON b.id = s.workshop_id
    LEFT JOIN customers cu ON cu.id = s.customer_id
    LEFT JOIN service_jobs j ON j.id = s.job_id
    WHERE s.id IN (${holes})`).all<Record<string, unknown>>(...ids);
  return rows.map(saleFromRow);
}

/** Итог дня по продажам со склада: что ушло, за сколько и кто ещё не расплатился. */
export function summarizeSales(allSales: OilSale[], day: Date, allParts: PartSale[] = []): StorageDaySummary {
  // Возвращённые — отдельной строкой: в выручку и литры дня они не идут.
  const returned = allSales.filter((sale) => sale.returnedAt);
  // Списанный долг: масло ушло (литры и себестоимость дня его помнят), а
  // денег не было и не будет — в выручку и заработок он не идёт.
  const writtenOff = allSales.filter((sale) => !sale.returnedAt && sale.paymentMethod === WRITEOFF_METHOD);
  const shipped = allSales.filter((sale) => !sale.returnedAt);
  const sales = shipped.filter((sale) => sale.paymentMethod !== WRITEOFF_METHOD);
  const parts = allParts.filter((part) => !part.returnedAt);
  const byBuyer = new Map<string, StorageDaySummary["byBuyer"][number]>();
  for (const sale of sales) {
    const key = `${sale.buyerKind}:${sale.buyerName}`;
    const entry = byBuyer.get(key) ?? { buyerKind: sale.buyerKind, buyerName: sale.buyerName, litres: 0, amountTiyn: 0, unpaidTiyn: 0 };
    entry.litres += sale.volumeMl / 1000;
    entry.amountTiyn += sale.amountTiyn;
    if (!sale.paid) entry.unpaidTiyn += sale.amountTiyn;
    byBuyer.set(key, entry);
  }
  // Детали — в сумму покупателя и долг, литров у них нет.
  for (const part of parts) {
    const key = `${part.buyerKind}:${part.buyerName}`;
    const entry = byBuyer.get(key) ?? { buyerKind: part.buyerKind, buyerName: part.buyerName, litres: 0, amountTiyn: 0, unpaidTiyn: 0 };
    entry.amountTiyn += part.amountTiyn;
    if (!part.paid) entry.unpaidTiyn += part.amountTiyn;
    byBuyer.set(key, entry);
  }
  const partsRevenueTiyn = parts.reduce((total, part) => total + part.amountTiyn, 0);
  const partsCostTiyn = parts.reduce((total, part) => total + Math.round(part.costTiyn * part.quantity), 0);
  return {
    day: startOfServiceDay(day).toISOString(),
    sales: shipped.length,
    litres: shipped.reduce((total, sale) => total + sale.volumeMl, 0) / 1000,
    revenueTiyn: sales.reduce((total, sale) => total + sale.amountTiyn, 0) + partsRevenueTiyn,
    costTiyn: shipped.reduce((total, sale) => total + Math.round((sale.volumeMl / 1000) * sale.costPerLiterTiyn), 0) + partsCostTiyn,
    unpaidTiyn: sales.filter((sale) => !sale.paid).reduce((total, sale) => total + sale.amountTiyn, 0)
      + parts.filter((part) => !part.paid).reduce((total, part) => total + part.amountTiyn, 0),
    returnedTiyn: returned.reduce((total, sale) => total + sale.amountTiyn, 0),
    returnedCount: returned.length,
    writtenOffTiyn: writtenOff.reduce((total, sale) => total + sale.amountTiyn, 0),
    writtenOffCount: writtenOff.length,
    partsCount: parts.length,
    partsRevenueTiyn,
    partsCostTiyn,
    byBuyer: [...byBuyer.values()].sort((left, right) => right.amountTiyn - left.amountTiyn),
  };
}

/** СТО расплатилось за всё, что брало под запись. */
export async function settleWorkshop(db: CrmDatabase, workshopId: number, paymentMethod: string): Promise<{ settledTiyn: number; sales: number }> {
  await ensureStorageSchema(db);
  return db.transaction(async (tx) => {
    // Возвращённое масло — не долг: СТО его не должно, хоть продажа и была «под запись».
    const due = await tx.prepare("SELECT COALESCE(SUM(amount_tiyn), 0) AS total, COUNT(*) AS sales FROM oil_sales WHERE workshop_id = ? AND paid = 0 AND returned_at IS NULL")
      .get<{ total: number; sales: number }>(workshopId);
    await tx.prepare("UPDATE oil_sales SET paid = 1, payment_method = ? WHERE workshop_id = ? AND paid = 0 AND returned_at IS NULL")
      .run(paymentMethod, workshopId);
    // Детали под запись — тем же расчётом.
    const dueParts = await tx.prepare("SELECT COALESCE(SUM(amount_tiyn), 0) AS total, COUNT(*) AS sales FROM storage_part_sales WHERE workshop_id = ? AND paid = 0 AND returned_at IS NULL")
      .get<{ total: number; sales: number }>(workshopId).catch(() => ({ total: 0, sales: 0 }));
    await tx.prepare("UPDATE storage_part_sales SET paid = 1, payment_method = ? WHERE workshop_id = ? AND paid = 0 AND returned_at IS NULL")
      .run(paymentMethod, workshopId).catch(() => undefined);
    return { settledTiyn: Number(due?.total ?? 0) + Number(dueParts?.total ?? 0), sales: Number(due?.sales ?? 0) + Number(dueParts?.sales ?? 0) };
  });
}

/**
 * Убрать СТО-партнёра из списка.
 *
 * Завели по ошибке (тёзка, опечатка, тестовая запись) — и он навсегда
 * оставался в выпадашке продажи: отключение прячет его из списка, но
 * покупатель с чужим именем продолжал числиться. Удаляем только чистого:
 * живых продаж и долга за ним быть не должно, иначе исчезли бы деньги. Уже
 * возвращённые продажи и клиентские карточки просто отвязываются.
 */
export async function deleteWholesaleBuyer(db: CrmDatabase, workshopId: number, origin?: RequestOrigin): Promise<{ name: string; detachedSales: number; detachedCustomers: number }> {
  await ensureStorageSchema(db);
  return db.transaction(async (tx) => {
    const buyer = await tx.prepare("SELECT id, name FROM wholesale_buyers WHERE id = ? FOR UPDATE").get<{ id: number; name: string }>(workshopId);
    if (!buyer) throw new StorageSaleError("Такого СТО в списке нет");
    const live = await tx.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(amount_tiyn), 0) AS amount FROM oil_sales WHERE workshop_id = ? AND returned_at IS NULL")
      .get<{ total: number; amount: number }>(workshopId).catch(() => ({ total: 0, amount: 0 }));
    const liveParts = await tx.prepare("SELECT COUNT(*) AS total FROM storage_part_sales WHERE workshop_id = ? AND returned_at IS NULL")
      .get<{ total: number }>(workshopId).catch(() => ({ total: 0 }));
    if (Number(live?.total ?? 0) || Number(liveParts?.total ?? 0)) {
      throw new StorageSaleError(`За «${buyer.name}» числится ${Number(live?.total ?? 0) + Number(liveParts?.total ?? 0)} отпуск(ов) на ${(Number(live?.amount ?? 0) / 100).toLocaleString("ru-KZ")} ₸ — сначала оформите возврат этих продаж в журнале дня или рассчитайтесь, потом удаляйте.`);
    }
    // Возвращённые продажи остаются в журнале дня как факт, но уже без СТО:
    // сумма по ним нулевая, а имя удалённого партнёра никому не нужно.
    const detachedSales = Number((await tx.prepare("UPDATE oil_sales SET workshop_id = NULL WHERE workshop_id = ? RETURNING id").all(workshopId).catch(() => []))?.length ?? 0);
    await tx.prepare("UPDATE storage_part_sales SET workshop_id = NULL WHERE workshop_id = ?").run(workshopId).catch(() => undefined);
    const detachedCustomers = Number((await tx.prepare("UPDATE customers SET workshop_id = NULL WHERE workshop_id = ? RETURNING id").all(workshopId).catch(() => []))?.length ?? 0);
    await tx.prepare("DELETE FROM wholesale_buyers WHERE id = ?").run(workshopId);
    await audit("owner", 1, "wholesale_buyer_deleted", "wholesale_buyer", workshopId, {
      name: buyer.name, detachedSales, detachedCustomers, ...origin,
    }, tx);
    return { name: String(buyer.name), detachedSales, detachedCustomers };
  });
}

export async function upsertWholesaleBuyer(db: CrmDatabase, input: { id?: number; name: string; phone: string; markupPercent: number | null; note: string; active: boolean }): Promise<number> {
  await ensureStorageSchema(db);
  if (input.id) {
    await db.prepare("UPDATE wholesale_buyers SET name = ?, phone = ?, markup_percent = ?, note = ?, active = ? WHERE id = ?")
      .run(input.name, input.phone, input.markupPercent, input.note, input.active ? 1 : 0, input.id);
    return input.id;
  }
  const inserted = await db.prepare("INSERT INTO wholesale_buyers (name, phone, markup_percent, note, active) VALUES (?, ?, ?, ?, ?)")
    .run(input.name, input.phone, input.markupPercent, input.note, input.active ? 1 : 0);
  return Number(inserted.lastInsertRowid);
}

export async function setContainerKind(db: CrmDatabase, containerId: number, kind: ContainerKind): Promise<void> {
  await ensureStorageSchema(db);
  const updated = await db.prepare("UPDATE containers SET kind = ? WHERE id = ?").run(kind, containerId);
  if (Number(updated.changes ?? 0) === 0) throw new StorageSaleError("Такой тары на складе нет");
}

