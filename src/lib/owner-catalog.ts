import { randomUUID } from "node:crypto";
import { containerKindByVolume } from "./oil-pricing.ts";
import { batchContainerCode } from "./owner-inventory.ts";
import { findSameOil } from "./oil-duplicates.ts";
import { z } from "zod";
import type { CrmDatabase } from "@/lib/db";
import { canonicalFluidType, guessFluidType, normalizeProductCategory, PRODUCT_CATEGORIES, type ProductCategory } from "./product-category.ts";

const MAX_PRICE_TIYN = 9_000_000_000_000;
const MAX_INITIAL_ML = 1_000_000;
/** Тот же потолок, что у приёмки бочки (owner-inventory), — правило одно на обе двери. */
const MAX_COST_PER_LITER_KZT = 1_000_000;
const optionalCodePattern = /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u;

const catalogOilSchema = z.object({
  name: z.string().trim().min(2).max(240),
  /** У масла — вязкость (5W-30, ATF). У антифриза и прочих — тип; может быть пустым, тогда угадывается по названию. */
  viscosity: z.string().trim().max(80).default(""),
  /** Масло / антифриз / тормозная / ГУР / другое. Пусто — масло. */
  category: z.enum(PRODUCT_CATEGORIES).optional(),
  approvals: z.string().trim().max(2_000).optional().default(""),
  pricePerLiterTiyn: z.number().int().min(0).max(MAX_PRICE_TIYN),
  /**
   * Во что обошёлся литр этой партии. Масло, заведённое через «Добавить масло
   * в каталог», записывалось с нулевой закупкой, и в отчёте владельца оно
   * навсегда оставалось «без цены закупки»: маржа по нему не считалась, а
   * поправить её потом было негде. Поле необязательное — у бочки, которую
   * получили без документов, закупки может и не быть.
   */
  costPerLiterKzt: z.number().int().min(0).max(MAX_COST_PER_LITER_KZT).optional(),
  /** Цена клиенту за литр именно этой тары — для канистр отличается от цены на посту. */
  salePricePerLiterKzt: z.number().min(0).max(1_000_000).optional(),
  initialMl: z.number().int().min(0).max(MAX_INITIAL_ML),
  available: z.boolean(),
  /**
   * Состояние тары явно: запечатана / открыта / карантин. Раньше было только
   * «доступно да/нет», и «нет» превращалось в карантин — новое масло из
   * накладной с состоянием «запечатана» уезжало в карантин целой партией:
   * не продать, не залить, а владельцу уходил алерт «закончилось».
   */
  status: z.enum(["sealed", "open", "quarantine"]).optional(),
  containerCode: z.string().trim().max(120).optional().default(""),
  /** Бочка или канистра. Не указали — решает объём: от 20 л это бочка. */
  kind: z.enum(["drum", "canister"]).optional(),
  /** Сколько одинаковых единиц тары принять вместе с маслом. */
  quantity: z.number().int().min(1).max(500).optional(),
}).strict();

export type CatalogOilInput = z.infer<typeof catalogOilSchema>;

export class DuplicateCatalogContainerCodeError extends Error {
  constructor() {
    super("Catalog oil container code already exists");
    this.name = "DuplicateCatalogContainerCodeError";
  }
}

export function normalizeCatalogContainerCode(value: string) {
  return value.trim().toLocaleUpperCase("ru-RU").replace(/\s+/g, "-");
}

export function parseCatalogOil(payload: unknown):
  | { success: true; data: CatalogOilInput }
  | { success: false; error: string } {
  const parsed = catalogOilSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "name") return { success: false, error: "Укажите название масла" };
    if (issue?.path[0] === "viscosity") return { success: false, error: "Укажите вязкость, например 5W-30" };
    if (issue?.path[0] === "approvals") return { success: false, error: "Список допусков слишком длинный" };
    if (issue?.path[0] === "pricePerLiterTiyn") return { success: false, error: "Укажите корректную цену за литр" };
    if (issue?.path[0] === "costPerLiterKzt") return { success: false, error: "Укажите корректную закупочную цену за литр" };
    if (issue?.path[0] === "initialMl") return { success: false, error: "Литраж должен быть целым количеством миллилитров" };
    return { success: false, error: "Проверьте данные нового масла" };
  }
  const category: ProductCategory = normalizeProductCategory(parsed.data.category);
  const viscosity = canonicalFluidType(parsed.data.viscosity, category) || guessFluidType(parsed.data.name, category);
  // У масла вязкость обязательна: без неё подбор к машине его не увидит, а
  // «5W-30 или 5W-40» по названию не угадать.
  if (category === "oil" && viscosity.length < 2) return { success: false, error: "Укажите вязкость, например 5W-30" };
  if (viscosity.length < 1) return { success: false, error: "Укажите тип жидкости, например «Super Long Life» или «DOT 4»" };
  const data = { ...parsed.data, category, viscosity };
  if (data.available && data.initialMl <= 0) {
    return { success: false, error: "Чтобы отметить товар в наличии, укажите литраж больше нуля" };
  }
  const containerCode = data.containerCode ? normalizeCatalogContainerCode(data.containerCode) : "";
  if (containerCode && !optionalCodePattern.test(containerCode)) {
    return { success: false, error: "В коде тары разрешены буквы, цифры, точка, дефис, подчёркивание и косая черта" };
  }
  return { success: true, data: { ...data, containerCode } };
}

type OilCard = { id: number; name: string; viscosity: string; category: string };

/** Действующие карточки каталога. База без колонки archived — без неё; не прочиталось — дубли не ищем. */
async function loadOilCards(db: CrmDatabase): Promise<OilCard[]> {
  const read = async (sql: string) => (await db.prepare(sql).all<OilCard>()).map((row) => ({ ...row, id: Number(row.id) }));
  try {
    return await read("SELECT id, name, viscosity, COALESCE(category, 'oil') AS category FROM products WHERE COALESCE(archived, 0) = 0");
  } catch {
    try { return await read("SELECT id, name, viscosity, COALESCE(category, 'oil') AS category FROM products"); } catch { return []; }
  }
}

type CatalogAudit = (
  transaction: CrmDatabase,
  productId: number,
  action: string,
  details: Record<string, unknown>,
) => Promise<void>;

export async function createCatalogOil(
  db: CrmDatabase,
  input: CatalogOilInput,
  writeAudit: CatalogAudit,
) {
  // То же масло уже есть в каталоге — кладём тару в его карточку, а не
  // заводим вторую: иначе канистры 4 л и 1 л одного масла (или бочка и
  // канистры) жили в разных карточках, цена была только у одной, а стойка
  // показывала масло дважды и у второй строки «цена не задана».
  // Читаем до транзакции: неудачный запрос внутри неё на Postgres оборвал
  // бы весь приход («current transaction is aborted»).
  const existingCards = await loadOilCards(db);
  return db.transaction(async (tx) => {
    // Цена, которую владелец вбивает в форме, — это цена ДЛЯ КЛИЕНТА, а не
    // прайс поставщика: масло он заводит руками именно для того, чтобы
    // назначить, почём его продавать. Поэтому она пишется и как назначенная
    // цена продажи — иначе общая наценка сервиса перебила бы её при первом же
    // заказе. Стереть поле цены в каталоге можно всегда: тогда включится
    // наценка от закупки.
    const category = normalizeProductCategory(input.category);
    // Вязкость масла — заглавными (5W-30, ATF); тип антифриза — как написали («Super Long Life»).
    const viscosity = category === "oil" ? input.viscosity.toLocaleUpperCase("ru-RU") : input.viscosity;
    const sameOil = findSameOil(existingCards, { name: input.name, viscosity, category });
    let productId: number;
    if (sameOil) {
      productId = sameOil.id;
      // Цену, названную в форме, ставим, только если у карточки своей нет — вбитую не перетираем.
      if (input.pricePerLiterTiyn > 0) {
        await tx.prepare("UPDATE products SET sale_price_per_liter_tiyn = ? WHERE id = ? AND COALESCE(sale_price_per_liter_tiyn, 0) = 0")
          .run(input.pricePerLiterTiyn, productId);
      }
    } else {
      const productInserted = await tx.prepare(`INSERT INTO products
        (name, viscosity, approvals, price_per_liter_tiyn, sale_price_per_liter_tiyn, category)
        VALUES (?, ?, ?, ?, ?, ?)`).run(
        input.name, viscosity, input.approvals,
        // Ноль — цена не названа: ручной цены нет, считает наценка от закупки.
        input.pricePerLiterTiyn, input.pricePerLiterTiyn > 0 ? input.pricePerLiterTiyn : null, category,
      );
      productId = Number(productInserted.lastInsertRowid);
    }
    let container: { id: number; code: string; remainingMl: number; status: string; costPerLiterTiyn: number } | null = null;

    if (input.initialMl > 0) {
      const baseCode = input.containerCode || `OIL-${productId}-${randomUUID().slice(0, 8).toUpperCase()}`;
      const quantity = Math.max(1, input.quantity ?? 1);
      const status = input.status ?? (input.available ? "open" : "sealed");
      const kind = input.kind ?? containerKindByVolume(input.initialMl);
      for (let index = 0; index < quantity; index += 1) {
        const code = batchContainerCode(baseCode, index, quantity);
        const duplicate = await tx.prepare("SELECT id FROM containers WHERE code=?").get(code);
        if (duplicate) throw new DuplicateCatalogContainerCodeError();
        const inserted = await tx.prepare(`INSERT INTO containers
          (product_id, code, nominal_ml, remaining_ml, status, cost_per_liter_tiyn, kind, sale_price_per_liter_tiyn, opened_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'open' THEN CURRENT_TIMESTAMP ELSE NULL END)`)
          .run(productId, code, input.initialMl, input.initialMl, status,
            Math.round((input.costPerLiterKzt ?? 0) * 100), kind,
            input.salePricePerLiterKzt && input.salePricePerLiterKzt > 0 ? Math.round(input.salePricePerLiterKzt * 100) : null, status);
        const containerId = Number(inserted.lastInsertRowid);
        await tx.prepare(`INSERT INTO stock_movements
          (container_id, order_id, job_id, type, delta_ml, balance_after_ml)
          VALUES (?, NULL, NULL, 'receipt', ?, ?)`)
          .run(containerId, input.initialMl, input.initialMl);
        // Наружу — первая единица партии; остальные видны на складе.
        container ??= { id: containerId, code, remainingMl: input.initialMl, status, costPerLiterTiyn: Math.round((input.costPerLiterKzt ?? 0) * 100) };
      }
    }

    await writeAudit(tx, productId, "catalog_oil_created", {
      name: input.name, viscosity, category, approvals: input.approvals,
      // Тара легла в уже существующую карточку того же масла.
      joinedExisting: Boolean(sameOil),
      pricePerLiterTiyn: input.pricePerLiterTiyn, available: input.available,
      costPerLiterTiyn: Math.round((input.costPerLiterKzt ?? 0) * 100),
      initialMl: input.initialMl, container,
    });

    return {
      id: productId,
      joinedExisting: Boolean(sameOil),
      name: sameOil?.name ?? input.name,
      viscosity,
      category,
      approvals: input.approvals,
      pricePerLiterTiyn: input.pricePerLiterTiyn,
      container,
    };
  });
}
