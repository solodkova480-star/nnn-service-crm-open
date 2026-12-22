import { z } from "zod";

import { audit, getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import type { CrmDatabase } from "@/lib/database";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { invoiceFingerprint, parseInvoice, XLSX_INVOICE_TYPE } from "@/lib/invoice-intake.server";
import { batchContainerCode } from "@/lib/owner-inventory";
import { createCatalogOil, DuplicateCatalogContainerCodeError, parseCatalogOil } from "@/lib/owner-catalog";
import { DuplicateContainerCodeError, parseInventoryReceipt, receiveInventoryBatch } from "@/lib/owner-inventory";
import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { PRODUCT_CATEGORIES } from "@/lib/product-category";
import {
  createWarehouseItem, DuplicateWarehouseSkuError, ensureWarehouseSchema, normalizeWarehouseSku, receiveWarehouseStock,
} from "@/lib/warehouse";

export const runtime = "nodejs";
// Фото накладной распознаётся на сервере, потом уходит модели — минута с запасом.
export const maxDuration = 60;

// Тело запроса на платформе ограничено 4,5 МБ: файл больше падал до нашего
// кода с невнятной ошибкой. Экран сжимает фото перед отправкой.
const MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/bmp"];

function documentType(file: File): string {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return "application/pdf";
  // Excel-выгрузка из 1С («Реализация товаров № …»): таблица точнее любого PDF.
  if (file.type === XLSX_INVOICE_TYPE || /\.xlsx$/i.test(file.name)) return XLSX_INVOICE_TYPE;
  if (IMAGE_TYPES.includes(file.type)) return file.type;
  if (/\.jpe?g$/i.test(file.name)) return "image/jpeg";
  if (/\.png$/i.test(file.name)) return "image/png";
  if (/\.webp$/i.test(file.name)) return "image/webp";
  return "";
}

/**
 * Накладная → черновик прихода. POST multipart с полем `document` (PDF или
 * фото). Ничего не пишет: менеджер проверяет позиции на экране и принимает
 * их вторым запросом (PUT).
 */
export async function POST(request: Request) {
  if (!getStaffSession(request, ["manager", "owner"])) return staffUnauthorized();
  const startedAt = Date.now();
  try {
    const form = await request.formData();
    const entry = form.get("document");
    if (!entry || typeof entry === "string") return Response.json({ error: "Выберите файл накладной" }, { status: 400 });
    const type = documentType(entry);
    if (!type) return Response.json({ error: "Подходят PDF, Excel (XLSX), JPG, PNG и WEBP. Старый Excel (.xls) пересохраните как .xlsx" }, { status: 400 });
    if (entry.size === 0) return Response.json({ error: "Файл пустой" }, { status: 400 });
    if (entry.size > MAX_BYTES) return Response.json({ error: "Файл больше 4 МБ — сфотографируйте накладную в меньшем разрешении или пришлите PDF" }, { status: 413 });
    const bytes = new Uint8Array(await entry.arrayBuffer());
    const draft = await parseInvoice(getDb(), bytes, type, startedAt + 50_000);
    return Response.json(draft, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[storage/invoice] накладная не разобралась", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Накладная не разобралась — заведите приход руками или попробуйте другой файл" }, { status: 500 });
  }
}

// Схема мягкая: проверка «есть ли вязкость, есть ли объём» идёт построчно и
// по-русски. Раньше одна строка с маслом из каталога и пустой вязкостью
// валила приём всей накладной английской ошибкой валидации.
const lineSchema = z.object({
  /** Жидкость (масло, антифриз, тормозная, ГУР) — тара с литрами; деталь (фильтр, свечи) — штуки на склад запчастей. */
  lineType: z.enum(["fluid", "part"]).default("fluid"),
  /** Категория жидкости; пусто — масло. У не-масел «вязкость» — это тип. */
  category: z.enum(PRODUCT_CATEGORIES).default("oil"),
  /** Масло из каталога; null — завести новое по name/viscosity. */
  productId: z.number().int().positive().nullable(),
  name: z.string().trim().max(240).default(""),
  viscosity: z.string().trim().max(80).default(""),
  approvals: z.string().trim().max(2_000).default(""),
  unitMl: z.number().int().min(0).max(2_000_000).default(0),
  quantity: z.number().int().min(1).max(500),
  kind: z.enum(["drum", "canister"]).default("canister"),
  costPerLiterKzt: z.number().int().min(0).max(1_000_000).nullable().default(null),
  /** Деталь: артикул, категория для полки, закупка и цена клиенту — за штуку. */
  sku: z.string().trim().max(80).default(""),
  partCategory: z.string().trim().max(80).default(""),
  unitPriceKzt: z.number().min(0).max(100_000_000).nullable().default(null),
  salePriceKzt: z.number().min(0).max(100_000_000).nullable().default(null),
  /** Цена клиенту за литр (для канистры экран считает из цены за штуку). */
  salePricePerLiterKzt: z.number().min(0).max(1_000_000).nullable().default(null),
  /** Код тары — основа для партии; пусто — соберём из названия и номера накладной. */
  code: z.string().trim().max(64).default(""),
  status: z.enum(["sealed", "open"]).default("sealed"),
});

/**
 * Приём идёт порциями (07.11.2026). Накладная фильтров EXAMPLETRADE — 319
 * строк, а сервер пускал не больше 150: менеджер видел английское «Too big:
 * expected array to have <=150 items». Предел стоял не зря — каждая строка
 * это несколько запросов к базе, а функция живёт 60 секунд. Теперь экран
 * шлёт накладную целиком (отпечаток и защита от задвоения — по всей
 * накладной), сервер принимает строки, сколько успевает за ACCEPT_BUDGET_MS,
 * и отвечает `next` — с какой строки продолжить. Экран досылает сам.
 */
const MAX_INVOICE_LINES = 1_000;
const ACCEPT_BUDGET_MS = 40_000;
/** Время на порцию; INVOICE_ACCEPT_BUDGET_MS — чтобы проверить порции на быстрой базе (тесты) или сузить их на медленной. */
function acceptBudgetMs(): number {
  const raw = Number(process.env.INVOICE_ACCEPT_BUDGET_MS);
  return process.env.INVOICE_ACCEPT_BUDGET_MS && Number.isFinite(raw) && raw >= 0 ? raw : ACCEPT_BUDGET_MS;
}

const acceptSchema = z.object({
  supplier: z.string().trim().max(200).default(""),
  documentNumber: z.string().trim().max(120).default(""),
  lines: z.array(lineSchema).min(1, "В накладной нет позиций").max(MAX_INVOICE_LINES, `В одной накладной больше ${MAX_INVOICE_LINES} строк — разбейте файл на части`),
  /** Менеджер видел «такую уже принимали» и всё равно принимает (вторая такая же поставка). */
  force: z.boolean().default(false),
  /**
   * С какой строки продолжить: прошлый ответ сервера вернул `next`. Строки до
   * неё уже обработаны. Нет поля — экран старой версии: он `next` не читает и
   * недоделанную порцию счёл бы принятой целиком, поэтому ему — всё за раз и
   * не больше LEGACY_MAX_LINES строк.
   */
  from: z.number().int().min(0).optional(),
});
const LEGACY_MAX_LINES = 150;

/**
 * Код тары. Без номера накладной раньше брали дату — и вторая накладная за
 * день упиралась в «код занят». Теперь без номера — дата плюс хвост отпечатка
 * накладной: у разных накладных коды разные, у той же — те же (повтор виден).
 */
function codeFor(base: string, viscosity: string, kind: string, documentNumber: string, fingerprint: string, index: number): string {
  const brand = base.replace(/[^A-Za-zА-Яа-я0-9]+/g, "-").replace(/^-+|-+$/g, "").toUpperCase().slice(0, 18) || "OIL";
  const visc = viscosity.replace(/[^A-Za-z0-9]+/g, "").toUpperCase().slice(0, 8);
  const doc = documentNumber.replace(/[^A-Za-z0-9]+/g, "").toUpperCase().slice(0, 10)
    || `${new Date().toISOString().slice(0, 10).replace(/-/g, "")}${fingerprint.slice(0, 4).toUpperCase()}`;
  return `${kind === "drum" ? "BR" : "CAN"}-${brand}-${visc}-${doc}-${index + 1}`.replace(/-+/g, "-");
}

/** Такую накладную уже принимали (за 60 дней) — по отпечатку в журнале. */
async function previousAcceptance(db: CrmDatabase, fingerprint: string): Promise<{ at: string; accepted: number } | null> {
  const since = new Date(Date.now() - 60 * 24 * 60 * 60_000).toISOString();
  const rows = await db.prepare(`SELECT details, created_at AS createdAt FROM audit_events
      WHERE action = 'invoice_accepted' AND created_at >= ? ORDER BY id DESC LIMIT 200`)
    .all<{ details: string; createdAt: string | Date }>(since).catch(() => []);
  for (const row of rows) {
    try {
      const details = JSON.parse(String(row.details || "{}")) as { fingerprint?: string; accepted?: number };
      if (details.fingerprint === fingerprint && Number(details.accepted ?? 0) > 0) {
        return { at: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt), accepted: Number(details.accepted) };
      }
    } catch { /* старые записи без отпечатка */ }
  }
  return null;
}

/**
 * Партия с такими кодами уже на складе — той же тары и объёма. Приём мог
 * оборваться по таймауту после записи части строк: повтор с теми же кодами
 * раньше отвечал «код занят — поменяйте код», и менеджер, поменяв, задваивал
 * партию. Теперь такая строка считается принятой ранее.
 */
async function alreadyReceived(db: CrmDatabase, code: string, unitMl: number, quantity: number): Promise<string[] | null> {
  const codes = Array.from({ length: quantity }, (_, index) => batchContainerCode(code, index, quantity));
  const rows = await db.prepare(`SELECT code, nominal_ml AS nominalMl FROM containers WHERE code IN (${codes.map(() => "?").join(",")})`)
    .all<{ code: string; nominalMl: number }>(...codes).catch(() => []);
  if (rows.length !== codes.length) return null;
  if (rows.some((row) => Number(row.nominalMl) !== unitMl)) return null;
  return codes;
}

/**
 * Принять проверенный черновик: каждая строка — партия одинаковой тары. Масла,
 * которых в каталоге нет, заводятся с ценой клиенту (по накладной или по
 * наценке). Строки независимы: упавшая строка не откатывает принятые — в
 * ответе видно, что вошло и что нет.
 */
export async function PUT(request: Request) {
  const startedAt = Date.now();
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = acceptSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Проверьте позиции накладной" }, { status: 400 });
  const portions = parsed.data.from !== undefined;
  const from = parsed.data.from ?? 0;
  if (!portions && parsed.data.lines.length > LEGACY_MAX_LINES) {
    return Response.json({ error: `В накладной ${parsed.data.lines.length} строк — у вас открыта старая версия экрана. Обновите страницу (Ctrl+F5) и примите ещё раз: новая принимает большие накладные порциями.` }, { status: 400 });
  }
  if (from >= parsed.data.lines.length) return Response.json({ error: "Все строки этой накладной уже обработаны" }, { status: 400 });
  const db = getDb();
  const actor = staffAuditIdentity(session);
  await ensureOilMarkupSchema(db).catch(() => undefined);
  // Вязкость и имя масла из каталога — каталожные: распознавание могло их не увидеть.
  const catalogIds = [...new Set(parsed.data.lines.map((line) => line.productId).filter((id): id is number => Boolean(id)))];
  const catalog = new Map<number, { name: string; viscosity: string }>();
  if (catalogIds.length) {
    const rows = await db.prepare(`SELECT id, name, viscosity FROM products WHERE id IN (${catalogIds.map(() => "?").join(",")})`)
      .all<{ id: number; name: string; viscosity: string }>(...catalogIds).catch(() => []);
    for (const row of rows) catalog.set(Number(row.id), { name: String(row.name), viscosity: String(row.viscosity) });
  }
  const lines = parsed.data.lines.map((line) => {
    const known = line.productId ? catalog.get(line.productId) : undefined;
    return { ...line, name: line.name || known?.name || "", viscosity: line.viscosity || known?.viscosity || "" };
  });
  const fingerprint = invoiceFingerprint({ supplier: parsed.data.supplier, documentNumber: parsed.data.documentNumber, lines });
  // Продолжение (from > 0) — та же накладная, которую этот же приём уже начал:
  // первая порция записала «invoice_accepted», и без этого условия вторая
  // упиралась бы в «такую уже принимали».
  if (!parsed.data.force && from === 0) {
    const previous = await previousAcceptance(db, fingerprint);
    if (previous) {
      return Response.json({
        error: `Такую накладную уже принимали ${new Date(previous.at).toLocaleString("ru-KZ", { day: "2-digit", month: "long", hour: "2-digit", minute: "2-digit" })} (${previous.accepted} ${previous.accepted === 1 ? "позиция" : "позиций"}). Если это вторая такая же поставка — подтвердите приём.`,
        duplicate: true, acceptedAt: previous.at,
      }, { status: 409 });
    }
  }
  const accepted: Array<{ index: number; productName: string; count: number; codes: string[]; newProduct: boolean; alreadyReceived?: boolean; part?: boolean; unpriced?: boolean }> = [];
  const failed: Array<{ index: number; name: string; error: string }> = [];
  const hasParts = lines.some((line) => line.lineType === "part");
  if (hasParts) await ensureWarehouseSchema(db).catch(() => undefined);
  const warehouseAudit = (tx: CrmDatabase, itemId: number, action: string, details: Record<string, unknown>) =>
    audit(actor.actorType, actor.actorId, action, "warehouse_item", itemId, { ...details, ...invoiceTag }, tx);
  const invoiceTag = { invoice: parsed.data.documentNumber || undefined, supplier: parsed.data.supplier || undefined, fingerprint };
  const writeAudit = (tx: CrmDatabase, containerId: number, details: Record<string, unknown>) =>
    audit(actor.actorType, actor.actorId, "inventory_container_received", "container", containerId, { ...details, ...invoiceTag }, tx);

  // Сколько раз одна и та же партия детали (артикул + штук) уже встретилась в
  // этой накладной: две одинаковые строки — две партии, а не повтор.
  const partsSeen = new Map<string, number>();
  // Строки прошлых порций тоже считаются: иначе вторая одинаковая партия в
  // следующей порции приняла бы первую за повтор и не легла на полку.
  for (const line of lines.slice(0, from)) {
    if (line.lineType !== "part") continue;
    const key = `${normalizeWarehouseSku(line.sku)}|${line.quantity}`;
    partsSeen.set(key, (partsSeen.get(key) ?? 0) + 1);
  }
  let next: number | null = null;
  const budgetMs = acceptBudgetMs();
  for (const [index, line] of lines.entries()) {
    if (index < from) continue;
    // Время порции вышло — остальное экран дошлёт следующим запросом. Хотя бы
    // одна строка за запрос принимается всегда, иначе приём встал бы на месте.
    if (portions && index > from && Date.now() - startedAt >= budgetMs) { next = index; break; }
    const code = line.code || codeFor(line.name, line.viscosity, line.kind, parsed.data.documentNumber, fingerprint, index);
    try {
      // Деталь: фильтр, свечи, щётки — на склад запчастей штуками. Есть такой
      // артикул — приход к нему; нет — новая позиция с ценой из накладной.
      if (line.lineType === "part") {
        const sku = normalizeWarehouseSku(line.sku);
        if (!sku) throw new Error("у детали нет артикула — впишите его, по нему деталь найдут при приёмке");
        if (line.name.trim().length < 2) throw new Error("у детали нет названия");
        const costTiyn = Math.round((line.unitPriceKzt ?? 0) * 100);
        const salePriceTiyn = Math.round((line.salePriceKzt ?? 0) * 100);
        // Отпечаток накладной — в reference движения: по нему повтор той же строки
        // (обрыв связи по таймауту, второй клик) узнаётся и не докладывается — как
        // тара по коду. Вторая настоящая поставка идёт под другим номером → другой отпечаток.
        const reference = `накладная ${(parsed.data.documentNumber || fingerprint.slice(0, 8)).slice(0, 80)} · ${fingerprint.slice(0, 8)}`;
        const note = `${line.name.trim()} · закупка ${Math.round(costTiyn / 100)} ₸`.slice(0, 500);
        let item = await db.prepare("SELECT id, name, sale_price_tiyn AS salePriceTiyn FROM warehouse_items WHERE sku = ?").get<{ id: number; name: string; salePriceTiyn: number }>(sku);
        let newProduct = false;
        if (!item) {
          try {
            // Карточка заводится с нулём, приход — отдельным движением с отпечатком
            // накладной: первая партия и докладка к артикулу ищутся одинаково.
            // Без цены клиенту деталь не в продаже: иначе подбор к работе подставит
            // её автоматически и фильтр уйдёт клиенту за 0 ₸. Цену ставят на складе запчастей.
            const created = await createWarehouseItem(db, {
              sku, name: line.name.trim(), category: line.partCategory || "Запчасть", unit: "шт", quantity: 0,
              costTiyn, salePriceTiyn, available: salePriceTiyn > 0,
            }, warehouseAudit);
            item = { id: created.id, name: created.name, salePriceTiyn };
            newProduct = true;
          } catch (error) {
            if (!(error instanceof DuplicateWarehouseSkuError)) throw error;
            // Гонка двух приёмов — артикул только что завели параллельно.
            item = await db.prepare("SELECT id, name, sale_price_tiyn AS salePriceTiyn FROM warehouse_items WHERE sku = ?").get<{ id: number; name: string; salePriceTiyn: number }>(sku);
            if (!item) throw error;
          }
        }
        const itemId = Number(item.id);
        const productName = `${item.name} (${sku})`;
        const unpriced = Number(item.salePriceTiyn ?? 0) <= 0;
        const repeatKey = `${sku}|${line.quantity}`;  // тот же ключ, что у подсчёта прошлых порций выше
        const seenInThisRequest = partsSeen.get(repeatKey) ?? 0;
        partsSeen.set(repeatKey, seenInThisRequest + 1);
        const prior = await db.prepare(`SELECT COUNT(*) AS total FROM warehouse_movements
            WHERE item_id = ? AND type = 'receipt' AND reference = ? AND delta_quantity = ?`)
          .get<{ total: number }>(itemId, reference, line.quantity).catch(() => ({ total: 0 }));
        if (Number(prior?.total ?? 0) > seenInThisRequest) {
          accepted.push({ index, productName, count: line.quantity, codes: [sku], newProduct: false, part: true, alreadyReceived: true, unpriced });
          continue;
        }
        await receiveWarehouseStock(db, itemId, line.quantity, reference, note, warehouseAudit);
        // Закупка меняется с каждой партией — держим последнюю; цену клиенту не трогаем — она у позиции своя.
        if (!newProduct && costTiyn > 0) await db.prepare("UPDATE warehouse_items SET cost_tiyn = ? WHERE id = ?").run(costTiyn, itemId).catch(() => undefined);
        accepted.push({ index, productName, count: line.quantity, codes: [sku], newProduct, part: true, unpriced });
        continue;
      }
      // Построчные проверки — по-русски и без отказа всей накладной.
      if (line.unitMl < 100) throw new Error("объём тары не указан — впишите литры");
      if (!line.productId && line.name.trim().length < 2) throw new Error("для новой позиции нужно название");
      if (line.category === "oil" && !line.viscosity.trim()) throw new Error(line.productId ? "у масла в каталоге пустая вязкость — выберите масло из списка ещё раз" : "для нового масла нужна вязкость (например, 5W-30)");
      if (line.productId && !catalog.has(line.productId)) throw new Error("такого масла в каталоге больше нет — выберите другое или заведите новое");
      if (line.productId) {
        const receipt = parseInventoryReceipt({
          productId: line.productId, code, nominalMl: line.unitMl, status: line.status, kind: line.kind, quantity: line.quantity,
          costPerLiterKzt: line.costPerLiterKzt ?? undefined, salePricePerLiterKzt: line.salePricePerLiterKzt ?? undefined,
        });
        if (!receipt.success) throw new Error(receipt.error);
        const containers = await receiveInventoryBatch(db, receipt.data, writeAudit);
        accepted.push({ index, productName: containers[0]?.productName ?? line.name, count: containers.length, codes: containers.map((item) => item.code), newProduct: false });
      } else {
        // Новое масло: цена клиенту — названная; иначе ноль в каталоге и цена считается наценкой от закупки.
        // Цена клиенту с накладной — это ценник конкретной тары (для канистры он
        // за литр выше цены на посту), а не цена масла на посту: в каталог она
        // не пишется, иначе бочка того же масла продавалась бы по канистровой цене.
        const catalog = parseCatalogOil({
          name: line.name, viscosity: line.viscosity, approvals: line.approvals, category: line.category,
          pricePerLiterTiyn: 0,
          costPerLiterKzt: line.costPerLiterKzt ?? undefined, salePricePerLiterKzt: line.salePricePerLiterKzt ?? undefined,
          initialMl: line.unitMl, available: line.status === "open", status: line.status, containerCode: code, kind: line.kind, quantity: line.quantity,
        });
        if (!catalog.success) throw new Error(catalog.error);
        const created = await createCatalogOil(db, catalog.data, (tx, productId, action, details) =>
          audit(actor.actorType, actor.actorId, action, "product", productId, { ...details, ...invoiceTag }, tx));
        // Тара того же масла легла в его карточку — это не «заведено в каталог».
        accepted.push({ index, productName: `${created.name} ${line.viscosity}`, count: line.quantity, codes: [code], newProduct: !created.joinedExisting });
      }
    } catch (error) {
      if (error instanceof DuplicateContainerCodeError || error instanceof DuplicateCatalogContainerCodeError) {
        // Та же партия уже на складе — приём прервался после записи: не задваиваем.
        const codes = await alreadyReceived(db, code, line.unitMl, line.quantity);
        if (codes) {
          accepted.push({ index, productName: `${line.name} ${line.viscosity}`, count: codes.length, codes, newProduct: false, alreadyReceived: true });
          continue;
        }
        failed.push({ index, name: `${line.name} ${line.viscosity}`, error: `код тары «${code}» уже занят другой тарой — впишите свой код в строке` });
        continue;
      }
      failed.push({ index, name: `${line.name} ${line.viscosity}`, error: error instanceof Error ? error.message : "не записано" });
    }
  }
  await audit(actor.actorType, actor.actorId, "invoice_accepted", "inventory", 0, {
    supplier: parsed.data.supplier, documentNumber: parsed.data.documentNumber, fingerprint,
    accepted: accepted.filter((entry) => !entry.alreadyReceived).length, failed: failed.length, force: parsed.data.force,
    lines: lines.length, from, next,
  }).catch(() => undefined);
  // Порция, где все строки упали, — не конец: дальше могут быть хорошие строки.
  return Response.json({ accepted, failed, next }, { status: failed.length && !accepted.length && next === null ? 409 : 200 });
}
