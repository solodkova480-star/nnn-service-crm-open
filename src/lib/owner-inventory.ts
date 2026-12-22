import { containerKindByVolume } from "./oil-pricing.ts";
import { z } from "zod";
import type { CrmDatabase } from "@/lib/db";

/**
 * Порог — как у накладной и продажи (100 мл): тормозная DOT-4 идёт флаконами
 * по 0,5 л, и повторный приход по каталогу с порогом в литр отказывал, хотя
 * новую позицию с той же тарой уже принимали.
 */
export const MIN_CONTAINER_NOMINAL_ML = 100;
export const MAX_CONTAINER_NOMINAL_ML = 1_000_000;

const containerCodePattern = /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u;

export function normalizeContainerCode(value: string) {
  return value.trim().toLocaleUpperCase("ru-RU").replace(/\s+/g, "-");
}

const inventoryReceiptSchema = z.object({
  productId: z.number().int().positive(),
  code: z.string().trim().min(3).max(64),
  nominalMl: z.number().int().min(MIN_CONTAINER_NOMINAL_ML).max(MAX_CONTAINER_NOMINAL_ML),
  status: z.enum(["sealed", "open"]),
  /** Во что обошёлся литр этой партии: без него маржа по маслу не считается. */
  costPerLiterKzt: z.number().int().min(0).max(1_000_000).optional(),
  /** Цена клиенту за литр этой тары, ₸ (для канистры экран считает её из цены за штуку). */
  salePricePerLiterKzt: z.number().min(0).max(1_000_000).optional(),
  /** Бочка или канистра. Не указали — решает объём: от 20 л это бочка. */
  kind: z.enum(["drum", "canister"]).optional(),
  /**
   * Сколько одинаковых единиц принять. Двадцать канистр по 4 л — один
   * приход, а не двадцать форм: коды получают суффикс -01…-20.
   */
  quantity: z.number().int().min(1).max(500).optional(),
}).strict();

export type InventoryReceiptInput = {
  productId: number;
  code: string;
  nominalMl: number;
  status: "sealed" | "open";
  costPerLiterKzt?: number;
  salePricePerLiterKzt?: number;
  kind?: "drum" | "canister";
  quantity?: number;
};

export type InventoryReceiptParseResult =
  | { success: true; data: InventoryReceiptInput }
  | { success: false; error: string };

export type ReceivedContainer = InventoryReceiptInput & {
  id: number;
  productName: string;
  viscosity: string;
  remainingMl: number;
  /** Ценник тары в тиын, как записан в containers; null — по наценке. */
  salePricePerLiterTiyn: number | null;
};

export class DuplicateContainerCodeError extends Error {
  constructor() {
    super("Container code already exists");
    this.name = "DuplicateContainerCodeError";
  }
}

export class InventoryProductNotFoundError extends Error {
  constructor() {
    super("Inventory product not found");
    this.name = "InventoryProductNotFoundError";
  }
}

export function parseInventoryReceipt(payload: unknown): InventoryReceiptParseResult {
  const parsed = inventoryReceiptSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "nominalMl") {
      return {
        success: false,
        error: `Объём тары должен быть целым числом от ${MIN_CONTAINER_NOMINAL_ML} до ${MAX_CONTAINER_NOMINAL_ML} мл`,
      };
    }
    if (issue?.path[0] === "productId") return { success: false, error: "Выберите масло из каталога" };
    if (issue?.path[0] === "code") return { success: false, error: "Код бочки должен содержать от 3 до 64 символов" };
    if (issue?.path[0] === "status") return { success: false, error: "Выберите состояние бочки" };
    return { success: false, error: "Проверьте данные приёмки" };
  }

  const code = normalizeContainerCode(parsed.data.code);
  if (!containerCodePattern.test(code)) {
    return {
      success: false,
      error: "В коде бочки разрешены буквы, цифры, точка, дефис, подчёркивание и косая черта",
    };
  }

  return { success: true, data: { ...parsed.data, code } };
}

/** Код единицы в партии: одна — как ввели, несколько — с суффиксом -01…-NN. */
export function batchContainerCode(code: string, index: number, quantity: number): string {
  if (quantity <= 1) return code;
  return `${code}-${String(index + 1).padStart(String(quantity).length > 2 ? 3 : 2, "0")}`;
}

type InventoryAuditWriter = (transaction: CrmDatabase, containerId: number, details: Record<string, unknown>) => Promise<void>;

/**
 * Принять партию одинаковой тары одной транзакцией. Любой занятый код в
 * партии откатывает всю партию: половина принятых канистр хуже, чем ни одной.
 *
 * Партия пишется пачками, а не по единице: раньше каждая канистра стоила пять
 * обращений к базе, и накладная Kroon-Oil на ~120 единиц упиралась в
 * maxDuration — менеджер жал «Принять» повторно. Теперь коды проверяются одним
 * SELECT, тара и движения вставляются одним INSERT каждое. Аудит остаётся по
 * строке на единицу: сверка накладной (invoice/reprice) ищет тару по entity_id
 * записи «inventory_container_received», одна запись на партию её бы сломала.
 */
export async function receiveInventoryBatch(
  db: CrmDatabase,
  input: InventoryReceiptInput,
  writeAudit: InventoryAuditWriter,
): Promise<ReceivedContainer[]> {
  const quantity = Math.max(1, input.quantity ?? 1);
  const codes = Array.from({ length: quantity }, (_, index) => batchContainerCode(input.code, index, quantity));
  return db.transaction(async (tx) => {
    const taken = await tx.prepare(`SELECT code FROM containers WHERE code IN (${codes.map(() => "?").join(", ")})`).all(...codes);
    if (taken.length) throw new DuplicateContainerCodeError();

    const product = await tx.prepare("SELECT id, name, viscosity FROM products WHERE id = ?").get(input.productId) as
      | { id: number; name: string; viscosity: string }
      | undefined;
    if (!product) throw new InventoryProductNotFoundError();

    const kind = input.kind ?? containerKindByVolume(input.nominalMl);
    const costTiyn = Math.round((input.costPerLiterKzt ?? 0) * 100);
    const salePriceTiyn = input.salePricePerLiterKzt && input.salePricePerLiterKzt > 0 ? Math.round(input.salePricePerLiterKzt * 100) : null;
    // RETURNING не обещает порядок строк ни в SQLite, ни в Postgres — id сшиваются по коду.
    const insertedRows = await tx.prepare(`INSERT INTO containers
        (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, sale_price_per_liter_tiyn, opened_at)
      VALUES ${codes.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'open' THEN CURRENT_TIMESTAMP ELSE NULL END)").join(", ")}
      RETURNING id, code`)
      .all<{ id: number | string; code: string }>(...codes.flatMap((code) =>
        [product.id, code, input.nominalMl, input.nominalMl, input.status, costTiyn, kind, salePriceTiyn, input.status]));
    const idByCode = new Map(insertedRows.map((row) => [String(row.code), Number(row.id)]));
    const containerIds = codes.map((code) => {
      const id = idByCode.get(code);
      if (!id) throw new Error(`Тара ${code} не записана — партия откатана`);
      return id;
    });

    const movementRows = await tx.prepare(`INSERT INTO stock_movements
        (container_id, order_id, job_id, type, delta_ml, balance_after_ml)
      VALUES ${containerIds.map(() => "(?, NULL, NULL, 'receipt', ?, ?)").join(", ")}
      RETURNING id, container_id AS containerId`)
      .all<{ id: number | string; containerId: number | string }>(...containerIds.flatMap((id) => [id, input.nominalMl, input.nominalMl]));
    const movementByContainer = new Map(movementRows.map((row) => [Number(row.containerId), Number(row.id)]));

    const received: ReceivedContainer[] = [];
    for (const [index, code] of codes.entries()) {
      const containerId = containerIds[index];
      await writeAudit(tx, containerId, {
        productId: product.id,
        productName: product.name,
        code,
        nominalMl: input.nominalMl,
        initialRemainingMl: input.nominalMl,
        status: input.status,
        kind,
        costPerLiterTiyn: costTiyn,
        salePricePerLiterTiyn: salePriceTiyn,
        stockMovementId: movementByContainer.get(containerId),
      });
      received.push({
        id: containerId,
        productId: product.id,
        productName: product.name,
        viscosity: product.viscosity,
        code,
        nominalMl: input.nominalMl,
        remainingMl: input.nominalMl,
        status: input.status,
        kind,
        salePricePerLiterTiyn: salePriceTiyn,
      });
    }
    return received;
  });
}

/** Одна единица тары — та же партия из одной штуки; quantity из формы владельца здесь не учитывается, как и раньше. */
export async function receiveInventoryContainer(
  db: CrmDatabase,
  input: InventoryReceiptInput,
  writeAudit: InventoryAuditWriter,
): Promise<ReceivedContainer> {
  const [container] = await receiveInventoryBatch(db, { ...input, quantity: 1 }, writeAudit);
  return container;
}
