"use client";

import { useMemo, useRef, useState } from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, CircleAlert, FileScan, LoaderCircle, Percent, RefreshCw, Scale } from "lucide-react";
import { formatLiters, formatMoney } from "@/lib/format";
import { describeRequestError, fetchWithTimeout } from "@/lib/http-timeout";
import { acceptInPortions, type AcceptPortion, type AcceptResult, type AcceptResume } from "@/lib/invoice-accept-portions";
import { pageWindow } from "@/lib/page-window";
import { PRODUCT_CATEGORIES, PRODUCT_CATEGORY_LABEL, specLabel, type ProductCategory } from "@/lib/product-category";

/**
 * Накладная → приход одной кнопкой.
 *
 * Менеджер кидает PDF, Excel или фото накладной, сервер читает позиции и сверяет их
 * с каталогом; здесь таблица черновика: масло (из каталога или новое), объём
 * тары, штук, закупка, цена клиенту. Всё правится на месте — распознавание
 * ошибается, и последнее слово за человеком. «Принять» заводит партии тары
 * по строкам; каждая строка независима, результат по каждой виден.
 *
 * По одной накладной едут не только масла. Антифриз, тормозная жидкость и
 * жидкость ГУР — тоже жидкости в канистрах: у них своя категория и «тип»
 * вместо вязкости, но склад тот же. Фильтры, свечи, щётки — штучные детали:
 * они идут на склад запчастей, с артикулом и ценой за штуку.
 *
 * Второй режим — «только обновить закупку». Накладную EXAMPLE OIL приняли с
 * ценой из колонки «Цена», а платили по колонке «Сумма» со скидкой 8,5–18 %:
 * закупка у бочек и канистр завышена. Принять ещё раз нельзя — партии
 * задвоятся. В этом режиме та же накладная ничего не добавляет: у уже
 * принятой тары переписывается закупочная цена, построчно видно, что
 * переписано и что не нашлось (например, позиции, которых на складе нет —
 * их принимают приходом отдельно).
 */

type PartCategory = "oil" | "air" | "cabin" | "fuel" | "transmission" | "spark" | "wiper" | "brake" | "other";
const PART_CATEGORY_LABEL: Record<PartCategory, string> = {
  oil: "Фильтр масляный", air: "Фильтр воздушный", cabin: "Фильтр салонный", fuel: "Фильтр топливный", transmission: "Фильтр коробки",
  spark: "Свечи", wiper: "Щётки", brake: "Колодки", other: "Запчасть",
};

type Line = {
  rawName: string; name: string; viscosity: string; unitMl: number; quantity: number;
  unitPriceKzt: number | null; costPerLiterKzt: number | null; kind: "drum" | "canister";
  /** Цена до скидки и скидка за штуку — когда накладная печатает колонку скидки. */
  listUnitPriceKzt?: number | null; discountPerUnitKzt?: number | null;
  /** Итог по строке из накладной — закупка за литр считается от него: итог ÷ (штук × литров). */
  lineTotalKzt?: number | null;
  productId: number | null; productName: string | null; match: "exact" | "fuzzy" | "none"; warnings: string[];
  suggestedProductId?: number | null; suggestedProductName?: string | null; nonOil?: boolean;
  lineType?: "fluid" | "part"; category?: ProductCategory; sku?: string; partCategory?: PartCategory;
};
type Draft = {
  supplier: string; documentNumber: string; documentDate: string; lines: Line[];
  source: string; textConfidence: number; parsedBy: "ai" | "rules"; warnings: string[]; textChars: number;
  /** «Итого» накладной (за товар) и сумма разобранных строк — для сверки внизу; услуги (доставка) — отдельно. */
  documentTotalKzt?: number | null; linesTotalKzt?: number | null; servicesTotalKzt?: number;
};

/** Стоимость строки той же формулой, что итог внизу: жидкости — ₸/л × литры × штуки, детали — ₸/шт × штуки. */
function lineCostKzt(line: { lineType?: "fluid" | "part"; costText: string; liters: string; quantityText: string }): number {
  const quantity = Number(line.quantityText) || 0;
  return line.lineType === "part"
    ? parseDecimal(line.costText) * quantity
    : parseDecimal(line.costText) * parseDecimal(line.liters) * quantity;
}

/**
 * Как получилась закупка за литр — той же арифметикой, что считает владелец:
 * «47 360 ₸ за 4 шт → 11 840 ₸/шт ÷ 4 л = 2 960 ₸/л». Раньше подпись
 * показывала одну цену «за 4 л», и было не понять, откуда цифра в поле.
 */
function describeLineMoney(line: Line): string {
  const liters = line.unitMl / 1000;
  if (line.unitPriceKzt === null || liters <= 0) return "";
  const unit = line.unitPriceKzt;
  // Та же цифра, что подставлена в поле «Закупка»: она посчитана от неокруглённой
  // цены, а подпись от округлённой давала бы на тенге другое число.
  const perLiter = line.costPerLiterKzt ?? Math.round(unit / liters);
  const total = line.lineTotalKzt ?? Math.round(unit * line.quantity);
  const head = line.quantity > 1
    ? `${total.toLocaleString("ru-KZ")} ₸ за ${line.quantity} шт по накладной → ${unit.toLocaleString("ru-KZ")} ₸/шт`
    : `${unit.toLocaleString("ru-KZ")} ₸ за ${formatLiters(Math.round(liters * 1000))} по накладной`;
  const perLiterPart = liters !== 1 ? ` ÷ ${liters.toLocaleString("ru-KZ")} л = ${perLiter.toLocaleString("ru-KZ")} ₸/л` : "";
  const discount = line.listUnitPriceKzt && line.listUnitPriceKzt > unit
    ? ` · до скидки ${line.listUnitPriceKzt.toLocaleString("ru-KZ")} ₸/шт, скидка ${Math.round(line.listUnitPriceKzt - unit).toLocaleString("ru-KZ")} ₸/шт`
    : "";
  return `${head}${perLiterPart}${discount}`;
}
type EditableLine = Line & {
  key: number; liters: string; quantityText: string; costText: string; clientPriceText: string; code: string; status: "sealed" | "open";
  /** Галочка «принимаем эту строку»: снятая — строка остаётся в таблице, но на склад не идёт. */
  selected: boolean;
  lineType: "fluid" | "part";
  category: ProductCategory;
  skuText: string;
  partCategory: PartCategory;
};
type CatalogOption = { id: number; name: string; viscosity: string; category?: string };

/**
 * Накладная на 60 строк на ноутбуке менеджера не помещается ни в высоту, ни в
 * ширину. Таблица листается по страницам, а «Принять» берёт отмеченные строки
 * со всех страниц — не только с открытой.
 */
const PAGE_SIZE = 15;

function Pager({ page, pages, total, showAll, onPage, onShowAll, note = "галочки считаются со всех страниц", label = "Страницы накладной" }: {
  page: number; pages: number; total: number; showAll: boolean; onPage: (page: number) => void; onShowAll: (value: boolean) => void;
  note?: string; label?: string;
}) {
  if (total <= PAGE_SIZE) return null;
  const from = page * PAGE_SIZE + 1;
  const to = Math.min(total, (page + 1) * PAGE_SIZE);
  return <div className="invoice-pager" role="navigation" aria-label={label}>
    <span>{showAll ? `Все ${total} строк` : `Строки ${from}–${to} из ${total}`}{note ? ` · ${note}` : ""}</span>
    {!showAll && <div className="stock-chips">
      <button type="button" className="refresh-button" disabled={page === 0} onClick={() => onPage(page - 1)}><ChevronLeft size={15} /> Назад</button>
      {pageWindow(page, pages).map((slot, position) => slot === "gap"
        ? <span key={`gap-${position}`} className="invoice-pager-gap" aria-hidden="true">…</span>
        : <button type="button" key={slot} className={`refresh-button${slot === page ? " is-active" : ""}`} aria-current={slot === page ? "page" : undefined} onClick={() => onPage(slot)}>{slot + 1}</button>)}
      <button type="button" className="refresh-button" disabled={page >= pages - 1} onClick={() => onPage(page + 1)}>Дальше <ChevronRight size={15} /></button>
    </div>}
    <button type="button" className="link-reissue" onClick={() => onShowAll(!showAll)}>{showAll ? `по ${PAGE_SIZE} на страницу` : "показать все"}</button>
  </div>;
}
/**
 * Отчёт о приёме (07.11.2026): на 319 фильтров это были 319 зелёных строк
 * подряд — ошибку среди них не найти. Теперь сверху сводка, следом то, что
 * не принято, и детали без цены; принятое — страницами.
 */
function AcceptReport({ result }: { result: AcceptResult }) {
  const [page, setPage] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const fresh = result.accepted.filter((entry) => !entry.alreadyReceived);
  const repeated = result.accepted.length - fresh.length;
  const newParts = fresh.filter((entry) => entry.part && entry.newProduct).length;
  const addedParts = fresh.filter((entry) => entry.part && !entry.newProduct).length;
  const fluids = fresh.filter((entry) => !entry.part).length;
  const pieces = fresh.reduce((total, entry) => total + entry.count, 0);
  const unpriced = fresh.filter((entry) => entry.part && entry.unpriced).length;
  const pages = Math.max(1, Math.ceil(result.accepted.length / PAGE_SIZE));
  const safePage = Math.min(page, pages - 1);
  const slice = showAll ? result.accepted : result.accepted.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const failedShown = result.failed.slice(0, PAGE_SIZE);
  const details = [
    newParts ? `новых позиций на складе запчастей: ${newParts}` : "",
    addedParts ? `доложено к артикулам на полке: ${addedParts}` : "",
    fluids ? `жидкостей: ${fluids}` : "",
    repeated ? `уже были приняты раньше — не задвоено: ${repeated}` : "",
    result.failed.length ? `не принято: ${result.failed.length}` : "",
  ].filter(Boolean).join(" · ");
  return <div className="accept-report" style={{ marginTop: 12 }}>
    <div className="intake-review-total"><span>Принято<strong>{fresh.length} {fresh.length === 1 ? "строка" : "строк"} · {pieces} шт</strong></span>{details && <span>{details}</span>}</div>
    {failedShown.map((entry) => <div key={`fail-${entry.index}`} className="error-box"><CircleAlert size={17} /> {entry.name}: {entry.error}</div>)}
    {result.failed.length > failedShown.length && <div className="error-box"><CircleAlert size={17} /> И ещё {result.failed.length - failedShown.length} не принято — эти строки остались в таблице накладной выше.</div>}
    {unpriced > 0 && <div className="warning-box"><CircleAlert size={17} /><div>{unpriced} {unpriced === 1 ? "деталь" : "деталей"} без цены клиенту — их нет в продаже и подбор их не подставит. Поставьте цену во вкладке «Фильтры и запчасти».</div></div>}
    {slice.map((entry) => <p key={`ok-${entry.index}`} className="soft-badge green"><CheckCircle2 size={16} /> {entry.productName}: {entry.alreadyReceived ? `уже было принято ранее, ${entry.count} шт — не задвоено` : `принято ${entry.count} шт`}{entry.part ? (entry.alreadyReceived ? "" : entry.newProduct ? " · новая позиция на складе запчастей" : " · доложено к артикулу на полке") : entry.newProduct ? " · заведено в каталог" : ""}{entry.part && entry.unpriced && !entry.alreadyReceived ? " · без цены клиенту" : ""}{entry.part ? "" : ` · коды ${entry.codes.length > 2 ? `${entry.codes[0]} … ${entry.codes[entry.codes.length - 1]}` : entry.codes.join(", ")}`}</p>)}
    <Pager page={safePage} pages={pages} total={result.accepted.length} showAll={showAll} onPage={setPage} onShowAll={setShowAll} note="" label="Страницы отчёта о приёме" />
  </div>;
}

type RepriceResult = {
  updated: Array<{ index: number; productName: string; count: number; codes: string[]; fromTiyn: number; toTiyn: number; part?: boolean; matchedBy: "invoice" | "price" | "sku"; salesRepriced?: number; note?: string }>;
  skipped: Array<{ index: number; name: string; reason: string }>;
};
type Mode = "receive" | "reprice" | "reconcile";
type ReconcileRow = {
  index: number; name: string; unitMl: number; bought: number; onStock: number; fromInvoice: number; atListPrice: number;
  costs: Array<{ costTiyn: number; count: number }>; invoiceCostTiyn: number | null;
  status: "ok" | "extra" | "missing" | "cost" | "unknown"; note: string;
};
type ReconcileResult = { reconciled: ReconcileRow[]; totals: { bought: number; onStock: number } };
const RECONCILE_LABEL: Record<ReconcileRow["status"], string> = { ok: "сходится", extra: "лишнее на складе", missing: "не хватает", cost: "другая закупка", unknown: "не сверить" };

/**
 * Переоценка и сверка — кусками (07.11.2026): сервер берёт до 150 строк за
 * запрос, а накладная фильтров — 319 строк, и обе кнопки падали с «Too big».
 * Индексы в ответе каждого куска сдвигаются на его начало. Две строки одного
 * масла и объёма делят тару только внутри куска — в накладных масла столько
 * строк не бывает, а детали друг от друга не зависят.
 */
const REPRICE_CHUNK = 150;
async function repriceInChunks<T>(head: Record<string, unknown>, lines: unknown[], keep: (payload: T, ok: boolean) => boolean, failMessage: string): Promise<Array<{ payload: T; offset: number }>> {
  const parts: Array<{ payload: T; offset: number }> = [];
  for (let offset = 0; offset < lines.length; offset += REPRICE_CHUNK) {
    const response = await fetchWithTimeout("/api/storage/invoice/reprice", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...head, lines: lines.slice(offset, offset + REPRICE_CHUNK) }),
    }, 65_000);
    const payload = await response.json().catch(() => ({})) as T & { error?: string };
    if (!keep(payload, response.ok)) throw new Error(payload.error ?? failMessage);
    parts.push({ payload, offset });
  }
  return parts;
}

/** Тело запроса на платформе ограничено 4,5 МБ — фото с телефона сжимаем до 4 МБ и 2 000 px по длинной стороне. */
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
async function shrinkImage(file: File): Promise<File> {
  if (!/^image\//.test(file.type) || file.size <= MAX_UPLOAD_BYTES) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.7, 0.55]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= MAX_UPLOAD_BYTES) return new File([blob], file.name.replace(/\.[a-z]+$/i, "") + ".jpg", { type: "image/jpeg" });
    }
  } catch { /* браузер без canvas — отправим как есть, сервер ответит словами */ }
  return file;
}

/**
 * Копия для журнала накладных: фото с телефона сжимается сильнее, чем для
 * разбора (до 2 000 px и ~0,8 МБ) — скан хранится в базе годами, читать его
 * глазами хватает. PDF не трогаем: у поставщиков они и так лёгкие.
 */
export async function compactForArchive(file: File): Promise<File> {
  if (!/^image\//.test(file.type) || file.size <= 900 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.78, 0.65, 0.5]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= 900 * 1024) return new File([blob], file.name.replace(/\.[a-z]+$/i, "") + ".jpg", { type: "image/jpeg" });
    }
  } catch { /* без canvas — сохраним как есть, лишь бы не больше 4 МБ */ }
  return file;
}

const MATCH_LABEL: Record<Line["match"], string> = { exact: "из каталога", fuzzy: "похоже — подтвердите", none: "новая позиция" };
const parseDecimal = (value: string) => Number(value.replace(/\s/g, "").replace(",", ".")) || 0;

export function InvoiceView({ products, markups, onDone }: {
  products: CatalogOption[];
  markups?: { drum: number; canister: number; wholesale: number };
  onDone: () => Promise<void>;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"" | "parse" | "accept" | "reprice" | "reconcile">("");
  const [mode, setMode] = useState<Mode>("receive");
  const [repriceResult, setRepriceResult] = useState<RepriceResult | null>(null);
  const [reconcileResult, setReconcileResult] = useState<ReconcileResult | null>(null);
  /** Скидка на всю накладную, % — когда её нет в колонках, а есть только в счёте. */
  const [discountPercentText, setDiscountPercentText] = useState("");
  /** Наценка на детали процентом: цена клиенту всем отмеченным деталям разом. */
  const [partMarkupText, setPartMarkupText] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  // Что уже принято с этого черновика: принятые строки уходят из таблицы, а
  // сверка с «Итого» накладной должна и дальше сходиться.
  const [acceptedCostKzt, setAcceptedCostKzt] = useState(0);
  const [lines, setLines] = useState<EditableLine[]>([]);
  const [fluidPage, setFluidPage] = useState(0);
  const [partPage, setPartPage] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [fail, setFail] = useState("");
  const [result, setResult] = useState<AcceptResult | null>(null);
  const [supplier, setSupplier] = useState("");
  const [documentNumber, setDocumentNumber] = useState("");
  /** Сервер сказал «такую уже принимали» — ждём подтверждения на повтор. */
  const [duplicateNotice, setDuplicateNotice] = useState("");
  // Файл накладной — в журнал «Накладные» после приёмки: бухгалтеру нужен сам документ, а не только строки прихода.
  const sourceFile = useRef<File | null>(null);
  const lastScan = useRef<{ totalKzt: number; linesCount: number } | null>(null);
  /** Большая накладная идёт порциями: сколько строк уже обработано — на кнопке. */
  const [acceptProgress, setAcceptProgress] = useState<{ done: number; total: number } | null>(null);
  /**
   * Связь оборвалась посреди приёма: с какой строки продолжить и что уже
   * принято. Повтор тех же строк продолжает с места обрыва — отпечаток тот же,
   * и строку, которую сервер успел записать, он узнаёт и не задваивает.
   */
  const acceptResume = useRef<AcceptResume | null>(null);
  const [scanState, setScanState] = useState<"" | "saving" | "saved" | "failed">("");
  const [scanMessage, setScanMessage] = useState("");

  const sortedProducts = useMemo(() => [...products].sort((left, right) => `${left.name} ${left.viscosity}`.localeCompare(`${right.name} ${right.viscosity}`, "ru")), [products]);

  async function upload(file: File) {
    setBusy("parse"); setFail(""); setResult(null); setRepriceResult(null); setReconcileResult(null); setDraft(null); setLines([]); setDuplicateNotice(""); setAcceptedCostKzt(0);
    setScanState(""); setScanMessage(""); sourceFile.current = file; lastScan.current = null; acceptResume.current = null;
    try {
      const form = new FormData();
      form.append("document", await shrinkImage(file));
      const response = await fetchWithTimeout("/api/storage/invoice", { method: "POST", body: form }, 65_000);
      const payload = await response.json().catch(() => ({})) as Draft & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Накладная не разобралась");
      setDraft(payload);
      setFluidPage(0); setPartPage(0);
      setSupplier(payload.supplier ?? "");
      setDocumentNumber(payload.documentNumber ?? "");
      setLines(payload.lines.map((line, index) => ({
        ...line, key: index,
        lineType: line.lineType ?? "fluid",
        category: line.category ?? (line.nonOil ? "other" : "oil"),
        skuText: line.sku ?? "",
        partCategory: line.partCategory ?? "other",
        liters: line.unitMl > 0 ? String(line.unitMl / 1000) : "",
        quantityText: String(line.quantity || 1),
        // Жидкости — закупка за литр; детали — за штуку.
        costText: line.lineType === "part"
          ? (line.unitPriceKzt !== null ? String(line.unitPriceKzt) : "")
          : (line.costPerLiterKzt !== null ? String(line.costPerLiterKzt) : ""),
        clientPriceText: "",
        code: "",
        status: "sealed",
        // Уверенные строки отмечены сразу; «похоже» и «новая позиция» — тоже, но
        // подсвечены: менеджер снимает галочку, если это не то.
        selected: true,
      })));
    } catch (cause) {
      setFail(describeRequestError(cause, "Накладная не разобралась — попробуйте другой файл или заведите приход руками"));
    } finally {
      setBusy("");
    }
  }

  function update(key: number, patch: Partial<EditableLine>) {
    setLines((all) => all.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  }

  /**
   * Разбор ошибся с видом строки — «SPA 104» без слов ушёл в масла, — менеджер
   * переносит её сам: деталь считается за штуку, жидкость — за литр.
   */
  function switchLineType(line: EditableLine, lineType: "fluid" | "part") {
    if (lineType === "part") {
      const sku = /[A-Z]{1,5}[ -]?\d{3,}[A-Z0-9/-]*/.exec(line.rawName.toUpperCase())?.[0] ?? "";
      update(line.key, {
        lineType, skuText: line.skuText || sku, name: line.rawName,
        costText: line.unitPriceKzt !== null ? String(line.unitPriceKzt) : "", clientPriceText: "",
      });
      return;
    }
    update(line.key, { lineType, category: "oil", name: line.rawName, costText: "", clientPriceText: "" });
  }

  /**
   * Скидка процентом на всю накладную: закупка каждой строки пересчитывается от
   * цены до скидки (колонка «Цена» или, если колонки скидки нет, от цены в
   * накладной). Нужна, когда скидку поставщик показал только в счёте.
   */
  function applyDiscountPercent() {
    // Сырой текст проверяется до разбора: «8.5%» через parseDecimal давал NaN → 0,
    // и все строки молча откатывались к цене ДО скидки.
    const rawPercent = discountPercentText.replace(/\s|%/g, "").replace(",", ".");
    const percent = Number(rawPercent);
    if (!rawPercent || !Number.isFinite(percent) || percent <= 0 || percent >= 90) { setFail("Скидка — число больше нуля и меньше 90, например 8,5"); return; }
    setFail("");
    setLines((all) => all.map((line) => {
      const base = line.listUnitPriceKzt ?? line.unitPriceKzt;
      if (base === null || base === undefined) return line;
      const perUnit = base * (1 - percent / 100);
      if (line.lineType === "part") return { ...line, costText: String(Math.round(perUnit)) };
      const liters = parseDecimal(line.liters);
      return liters > 0 ? { ...line, costText: String(Math.round(perUnit / liters)) } : line;
    }));
  }

  /**
   * Цена клиенту всем отмеченным деталям: закупка + наценка, округлено вверх
   * до 50 ₸. В накладной на фильтры под сотню строк — вбивать цену в каждую
   * руками долго, а без цены деталь ляжет «не в продаже».
   */
  function applyPartMarkup() {
    const raw = partMarkupText.replace(/\s|%/g, "").replace(",", ".");
    const percent = Number(raw);
    if (!raw || !Number.isFinite(percent) || percent < 0 || percent > 500) { setFail("Наценка — число от 0 до 500, например 60"); return; }
    setFail("");
    setLines((all) => all.map((line) => {
      if (line.lineType !== "part" || !line.selected) return line;
      const cost = parseDecimal(line.costText);
      if (!(cost > 0)) return line;
      return { ...line, clientPriceText: String(Math.ceil(cost * (1 + percent / 100) / 50) * 50) };
    }));
  }

  function chooseProduct(key: number, value: string) {
    if (value === "new") { update(key, { productId: null, productName: null, match: "none" }); return; }
    const product = products.find((item) => String(item.id) === value);
    if (product) update(key, { productId: product.id, productName: `${product.name} ${product.viscosity}`, match: "exact", name: product.name, viscosity: product.viscosity, category: (product.category as ProductCategory | undefined) ?? "oil" });
  }

  const fluids = lines.filter((line) => line.lineType === "fluid");
  const parts = lines.filter((line) => line.lineType === "part");
  // Страницы: после приёма строки уходят из черновика — номер страницы зажимаем в границы.
  const fluidPages = Math.max(1, Math.ceil(fluids.length / PAGE_SIZE));
  const partPages = Math.max(1, Math.ceil(parts.length / PAGE_SIZE));
  const fluidPageSafe = Math.min(fluidPage, fluidPages - 1);
  const partPageSafe = Math.min(partPage, partPages - 1);
  const fluidSlice = showAll ? fluids : fluids.slice(fluidPageSafe * PAGE_SIZE, (fluidPageSafe + 1) * PAGE_SIZE);
  const partSlice = showAll ? parts : parts.slice(partPageSafe * PAGE_SIZE, (partPageSafe + 1) * PAGE_SIZE);
  const active = lines.filter((line) => line.selected);
  const allSelected = lines.length > 0 && lines.every((line) => line.selected);
  const problems = active.flatMap((line) => {
    const issues: string[] = [];
    if (line.lineType === "part") {
      if (!line.skuText.trim()) issues.push(`«${line.rawName}»: у детали нужен артикул`);
      if (!line.name.trim()) issues.push(`«${line.rawName}»: у детали нужно название`);
      return issues;
    }
    const liters = parseDecimal(line.liters);
    if (!Number.isFinite(liters) || liters <= 0) issues.push(`«${line.name}»: укажите объём тары`);
    if (!line.productId && !line.name.trim()) issues.push(`«${line.rawName}»: для новой позиции нужно название`);
    // Вязкость обязательна только у масла: без неё подбор к машине его не увидит. У антифриза «тип» угадается сам.
    if (!line.productId && line.category === "oil" && !line.viscosity.trim()) issues.push(`«${line.rawName}»: для нового масла нужна вязкость`);
    if (line.productId && !line.viscosity.trim() && !products.find((item) => item.id === line.productId)?.viscosity) issues.push(`«${line.rawName}»: не распознана вязкость — выберите масло из списка ещё раз`);
    return issues;
  });
  const activeFluids = active.filter((line) => line.lineType === "fluid");
  const activeParts = active.filter((line) => line.lineType === "part");
  const totalLiters = activeFluids.reduce((sum, line) => sum + parseDecimal(line.liters) * (Number(line.quantityText) || 0), 0);
  const totalCost = activeFluids.reduce((sum, line) => sum + parseDecimal(line.costText) * parseDecimal(line.liters) * (Number(line.quantityText) || 0), 0)
    + activeParts.reduce((sum, line) => sum + parseDecimal(line.costText) * (Number(line.quantityText) || 0), 0);
  const totalPieces = activeParts.reduce((sum, line) => sum + (Number(line.quantityText) || 0), 0);
  // Сверка с «Итого» самой накладной — живая, по полям как они сейчас
  // заполнены: поправил закупку в строке — видно, сошлось ли с документом.
  // Считается только когда отмечены все строки: иначе сумма и не должна сходиться.
  const documentTotalKzt = draft?.documentTotalKzt ? draft.documentTotalKzt : null;
  // Допуск — только округление: ₸/л до целого на каждый литр и полтенге на деталь.
  // Процент от суммы документа на накладной в пять миллионов прощал бы десятки тысяч.
  const comparedCost = totalCost + acceptedCostKzt;
  const tolerance = 5 + activeFluids.reduce((sum, line) => sum + 0.5 * parseDecimal(line.liters) * (Number(line.quantityText) || 0), 0) + 0.5 * totalPieces + lines.length;
  const documentTotalMatches = documentTotalKzt !== null && Math.abs(comparedCost - documentTotalKzt) <= tolerance;
  const servicesNote = draft?.servicesTotalKzt ? ` (без доставки/услуг ${formatMoney(Math.round(draft.servicesTotalKzt * 100))})` : "";
  const acceptedNote = acceptedCostKzt > 0 ? ` · уже принято ${formatMoney(Math.round(acceptedCostKzt * 100))}` : "";
  const documentTotalNote = documentTotalKzt === null
    ? ""
    : active.length !== lines.length
      ? `по накладной итого ${formatMoney(Math.round(documentTotalKzt * 100))}${servicesNote} (отмечены не все строки)${acceptedNote}`
      : documentTotalMatches
        ? `✓ сходится с итогом накладной ${formatMoney(Math.round(documentTotalKzt * 100))}${servicesNote}${acceptedNote}`
        : `⚠ по накладной итого ${formatMoney(Math.round(documentTotalKzt * 100))}${servicesNote} — расходится на ${formatMoney(Math.round(Math.abs(comparedCost - documentTotalKzt) * 100))}: проверьте закупку строк (итог строки ÷ штуки ÷ литры)${acceptedNote}`;

  /** Сохранить скан принятой накладной в журнал; повтор того же файла дописывает сумму к документу. */
  async function saveScan(totals: { totalKzt: number; linesCount: number }) {
    const file = sourceFile.current;
    if (!file) return;
    lastScan.current = totals;
    setScanState("saving"); setScanMessage("");
    try {
      const form = new FormData();
      form.append("file", await compactForArchive(file));
      form.append("supplier", supplier);
      form.append("documentNumber", documentNumber);
      form.append("documentDate", draft?.documentDate ?? "");
      form.append("totalKzt", String(Math.round(totals.totalKzt * 100) / 100));
      form.append("linesCount", String(totals.linesCount));
      form.append("source", "invoice");
      const response = await fetchWithTimeout("/api/storage/invoice-documents", { method: "POST", body: form }, 45_000);
      const payload = await response.json().catch(() => ({})) as { error?: string; created?: boolean };
      if (!response.ok) throw new Error(payload.error ?? "Скан не сохранился");
      setScanState("saved");
      setScanMessage(payload.created === false ? "Скан этой накладной уже в журнале — сумма прихода дописана к нему" : "Скан накладной сохранён — вкладка «Накладные»");
    } catch (cause) {
      setScanState("failed");
      setScanMessage(describeRequestError(cause, "Скан не сохранился — приход записан, повторите сохранение скана"));
    }
  }

  async function accept(force = false) {
    if (problems.length) { setFail(problems[0]); return; }
    setBusy("accept"); setFail(""); setResult(null); setDuplicateNotice("");
    try {
      const body = {
        supplier, documentNumber, force,
        lines: active.map((line) => {
          if (line.lineType === "part") {
            return {
              lineType: "part" as const, productId: null, name: line.name.trim() || line.rawName, viscosity: "", approvals: "",
              unitMl: 0, quantity: Math.max(1, Math.round(Number(line.quantityText) || 1)), kind: "canister" as const,
              sku: line.skuText.trim(), partCategory: PART_CATEGORY_LABEL[line.partCategory],
              unitPriceKzt: line.costText.trim() ? parseDecimal(line.costText) : null,
              salePriceKzt: line.clientPriceText.trim() ? parseDecimal(line.clientPriceText) : null,
              costPerLiterKzt: null, salePricePerLiterKzt: null, code: "", status: "sealed" as const, category: "oil" as const,
            };
          }
          const liters = parseDecimal(line.liters);
          const unitMl = Math.round(liters * 1000);
          const kind: "drum" | "canister" = line.kind;
          const clientPrice = parseDecimal(line.clientPriceText);
          // Канистре цену клиенту называют за штуку, бочке — за литр; на сервер уходит за литр.
          const salePricePerLiterKzt = clientPrice > 0 ? (kind === "canister" ? Math.round(clientPrice / liters * 100) / 100 : clientPrice) : null;
          const catalogProduct = line.productId ? products.find((item) => item.id === line.productId) : undefined;
          return {
            lineType: "fluid" as const, category: line.category,
            productId: line.productId,
            name: (line.name.trim() || catalogProduct?.name || line.rawName).trim(),
            // У масла из каталога вязкость — каталожная: распознавание могло её не увидеть.
            viscosity: (line.viscosity.trim() || catalogProduct?.viscosity || "").trim(),
            approvals: "",
            unitMl, quantity: Math.max(1, Math.round(Number(line.quantityText) || 1)), kind,
            costPerLiterKzt: line.costText.trim() ? Math.round(parseDecimal(line.costText)) : null,
            salePricePerLiterKzt, code: line.code.trim(), status: line.status,
          };
        }),
      };
      // Сервер принимает порцию строк за запрос и отвечает `next` — с какой
      // строки продолжить; накладная при этом уходит целиком, чтобы отпечаток
      // и защита от задвоения считались по всей накладной.
      const key = JSON.stringify(body);
      const resumed = acceptResume.current;
      acceptResume.current = null;
      const outcome = await acceptInPortions(async (from) => {
        const response = await fetchWithTimeout("/api/storage/invoice", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, from }) }, 65_000);
        return { ok: response.ok, status: response.status, body: await response.json().catch(() => ({})) as AcceptPortion };
      }, body.lines.length, key, resumed, (done) => setAcceptProgress({ done, total: body.lines.length }));
      if (outcome.kind === "duplicate") { setDuplicateNotice(outcome.message); return; }
      if (outcome.kind === "interrupted") {
        acceptResume.current = outcome.resume;
        if (outcome.partial.accepted.length || outcome.partial.failed.length) setResult(outcome.partial);
        throw outcome.error;
      }
      const payload = outcome.result;
      setResult(payload);
      // Принятые строки уходят из черновика; упавшие и неотмеченные остаются для правки.
      const failedIndexes = new Set(payload.failed.map((entry) => entry.index));
      // Индексы в payload.failed — по массиву active, который и ушёл на сервер.
      const acceptedNow = active.reduce((total, line, index) => total + (failedIndexes.has(index) ? 0 : lineCostKzt(line)), 0);
      setAcceptedCostKzt((sum) => sum + acceptedNow);
      // Скан — после записи прихода и только если что-то принято впервые: повтор той же накладной не задваивает сумму.
      const freshlyAccepted = payload.accepted.filter((entry) => !entry.alreadyReceived).length;
      if (freshlyAccepted > 0) void saveScan({ totalKzt: acceptedNow, linesCount: freshlyAccepted });
      setLines((all) => {
        const activeKeys = all.filter((line) => line.selected).map((line) => line.key);
        return all.filter((line) => !line.selected || failedIndexes.has(activeKeys.indexOf(line.key)));
      });
      await onDone();
    } catch (cause) {
      // Обрыв на большой накладной: часть строк могла записаться. Повтор с
      // теми же строками безопасен — сервер узнаёт уже принятые партии по
      // кодам и не задваивает их.
      setFail(describeRequestError(cause, "Связь оборвалась — часть строк могла записаться. Нажмите «Принять» ещё раз: уже принятые партии сервер пропустит, а не задвоит."));
      await onDone().catch(() => undefined);
    } finally {
      setBusy("");
      setAcceptProgress(null);
    }
  }

  const toggleAll = (checked: boolean) => setLines((all) => all.map((line) => ({ ...line, selected: checked })));
  const rowActionLabel = mode === "receive" ? "Принять эту строку" : mode === "reprice" ? "Переоценить эту строку" : "Сверить эту строку";

  /** Сверка: что куплено по накладной против того, что лежит на складе — без записи. */
  async function reconcile() {
    if (!active.length) { setFail("Отметьте строки для сверки"); return; }
    setBusy("reconcile"); setFail(""); setReconcileResult(null);
    try {
      const parts = await repriceInChunks<ReconcileResult>({ supplier, documentNumber, dryRun: true }, repriceLines(active),
        (payload, ok) => ok && Array.isArray(payload.reconciled), "Сверка не выполнилась");
      setReconcileResult({
        reconciled: parts.flatMap(({ payload, offset }) => payload.reconciled.map((row) => ({ ...row, index: row.index + offset }))),
        totals: parts.reduce((sum, { payload }) => ({ bought: sum.bought + payload.totals.bought, onStock: sum.onStock + payload.totals.onStock }), { bought: 0, onStock: 0 }),
      });
    } catch (cause) {
      setFail(describeRequestError(cause, "Сверка не выполнилась — попробуйте ещё раз"));
    } finally {
      setBusy("");
    }
  }

  // Переоценка: строки, у которых есть за что зацепиться на складе, — масло из
  // каталога или артикул детали; остальные показываются, но не уходят.
  // Закупка — только число больше нуля: «3 260 ₸» или пусто в переоценку не идут,
  // иначе нулём затиралась бы закупка у всей найденной тары.
  const repriceable = active.filter((line) => (line.lineType === "part" ? line.skuText.trim() : line.productId) && parseDecimal(line.costText) > 0);
  const notRepriceable = active.length - repriceable.length;

  /** Строки для сервера переоценки/сверки: закупка за литр и старая цена по колонке «Цена». */
  function repriceLines(source: EditableLine[]) {
    return source.map((line) => {
          const liters = parseDecimal(line.liters);
          const previousUnit = line.listUnitPriceKzt ?? line.unitPriceKzt;
          if (line.lineType === "part") {
            return {
              lineType: "part" as const, productId: null, sku: line.skuText.trim(), name: line.name || line.rawName, unitMl: 0,
              quantity: Math.max(1, Math.round(Number(line.quantityText) || 1)),
              costPerLiterKzt: null, unitPriceKzt: parseDecimal(line.costText),
              previousCostPerLiterKzt: null, previousUnitPriceKzt: previousUnit ?? null,
            };
          }
          return {
            lineType: "fluid" as const, productId: line.productId, sku: "", name: line.name || line.rawName,
            unitMl: Math.round(liters * 1000), quantity: Math.max(1, Math.round(Number(line.quantityText) || 1)),
            costPerLiterKzt: Math.round(parseDecimal(line.costText)), unitPriceKzt: null,
            // Старая (завышенная) закупка за литр — по ней партия узнаётся, если номера накладной в журнале нет.
            previousCostPerLiterKzt: previousUnit !== null && previousUnit !== undefined && liters > 0 ? Math.round(previousUnit / liters) : null,
            previousUnitPriceKzt: null,
          };
        });
  }

  async function reprice() {
    if (!repriceable.length) { setFail("Нет строк для переоценки: нужны масло из каталога (или артикул детали) и закупка"); return; }
    setBusy("reprice"); setFail(""); setResult(null); setRepriceResult(null);
    try {
      const parts = await repriceInChunks<RepriceResult>({ supplier, documentNumber }, repriceLines(repriceable),
        (payload, ok) => ok || Array.isArray(payload.updated), "Закупка не переписана");
      setRepriceResult({
        updated: parts.flatMap(({ payload, offset }) => (payload.updated ?? []).map((entry) => ({ ...entry, index: entry.index + offset }))),
        skipped: parts.flatMap(({ payload, offset }) => (payload.skipped ?? []).map((entry) => ({ ...entry, index: entry.index + offset }))),
      });
      await onDone();
    } catch (cause) {
      setFail(describeRequestError(cause, "Связь оборвалась — часть строк могла переписаться. Проверьте режимом «Сверить со складом», что уже переписано, и повторите остальное."));
      await onDone().catch(() => undefined);
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="panel" style={{ marginTop: 14 }}>
      <div className="panel-heading">
        <div><span className="eyebrow">Накладная</span><h2>Приход из накладной</h2></div>
        <FileScan />
      </div>
      <p className="field-hint" style={{ marginTop: 0 }}>
        Кидайте PDF, Excel (XLSX) или фото накладной поставщика — позиции распознаются и сверяются с каталогом. Проверьте таблицу, поправьте где надо и примите всё одной кнопкой.
        Масло, антифриз, тормозная и ГУР — на склад жидкостей (тара и литры); фильтры, свечи и щётки — на склад запчастей штуками.
        Если в накладной есть колонка скидки, закупка берётся уже со скидкой — цена до скидки показана рядом для сверки.
      </p>
      <div className="service-scope-switch" role="tablist" aria-label="Что делать с накладной" style={{ maxWidth: 760, margin: "12px 0 4px" }}>
        <button type="button" role="tab" aria-selected={mode === "receive"} className={mode === "receive" ? "active" : ""} onClick={() => { setMode("receive"); setRepriceResult(null); setReconcileResult(null); setFail(""); }}>Приход на склад</button>
        <button type="button" role="tab" aria-selected={mode === "reprice"} className={mode === "reprice" ? "active" : ""} onClick={() => { setMode("reprice"); setResult(null); setFail(""); setDuplicateNotice(""); }} title="Ничего не добавляет: у уже принятой по этой накладной тары переписывается закупочная цена">Только обновить закупку</button>
        <button type="button" role="tab" aria-selected={mode === "reconcile"} className={mode === "reconcile" ? "active" : ""} onClick={() => { setMode("reconcile"); setResult(null); setFail(""); setDuplicateNotice(""); }} title="Ничего не пишет: сколько тары по накладной лежит на складе и почём">Сверить со складом</button>
      </div>
      {mode === "reconcile" && <div className="warning-box" style={{ marginTop: 8 }}><Scale size={17} /><div>
        Режим сверки: ничего не записывается. По каждой строке — куплено по накладной, сколько такой тары на складе, сколько из неё принято именно по этой накладной, и с какой закупкой. Лишняя тара — признак двойного прихода; другая закупка — повод нажать «Только обновить закупку».
      </div></div>}
      {mode === "reprice" && <div className="warning-box" style={{ marginTop: 8 }}><RefreshCw size={17} /><div>
        Режим переоценки: на склад ничего не добавляется. У тары, принятой по этой накладной, закупочная цена заменится на ту, что в колонке «Закупка» (уже со скидкой). Позиции, которых на складе нет, останутся нетронутыми — их принимают в режиме «Приход». Только для владельца.
      </div></div>}
      <div className="stock-chips">
        <input ref={fileInput} type="file" accept="application/pdf,image/*,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void upload(file); event.target.value = ""; }} />
        <button type="button" className="primary-button" disabled={busy !== ""} onClick={() => fileInput.current?.click()}>
          {busy === "parse" ? <><LoaderCircle className="spin" size={17} /> Читаем накладную…</> : <><FileScan size={17} /> Загрузить накладную</>}
        </button>
        {draft && <span className="stock-chip">{draft.parsedBy === "ai" ? "разобрано ИИ" : "разобрано по правилам"} · текст {draft.source === "pdf_text" ? "из PDF" : draft.source === "xlsx" ? "из Excel" : "распознан с изображения"}{draft.textConfidence ? ` · доверие ${Math.round(draft.textConfidence)}%` : ""}</span>}
      </div>
      {fail && <div className="error-box"><CircleAlert size={17} /> {fail}</div>}
      {draft?.warnings.map((warning, index) => <div key={`w-${index}`} className="warning-box" style={{ marginTop: 8 }}><CircleAlert size={17} /><div>{warning}</div></div>)}

      {draft && lines.length > 0 && (
        <>
          <div className="field-grid" style={{ marginTop: 14 }}>
            <label>Поставщик<input value={supplier} onChange={(event) => setSupplier(event.target.value)} placeholder="Как в накладной" /></label>
            <label>Номер накладной<input value={documentNumber} onChange={(event) => setDocumentNumber(event.target.value)} placeholder="Попадёт в коды тары и журнал" /></label>
          </div>

          {/* Тумблер вне шапки таблицы: на ноутбуке (≤1180px) шапка скрыта карточной раскладкой, а снять 57 галочек по одной — нельзя. */}
          <div className="stock-chips" style={{ marginTop: 10 }}>
            <button type="button" className="refresh-button" onClick={() => toggleAll(!allSelected)}>{allSelected ? "Снять все галочки" : "Отметить все"}</button>
            <span className="stock-chip">отмечено {active.length} из {lines.length}</span>
            {/* Скидка из счёта, которой нет в колонках накладной: одним числом на все строки. */}
            <span className="invoice-inline" title="Скидка поставщика на всю накладную — закупка всех строк пересчитается от цены до скидки">
              <Percent size={15} />
              <input value={discountPercentText} inputMode="decimal" style={{ width: 64 }} placeholder="скидка %" aria-label="Скидка на всю накладную, процентов" onChange={(event) => setDiscountPercentText(event.target.value)} />
              <button type="button" className="refresh-button" disabled={!discountPercentText.trim()} onClick={applyDiscountPercent}>Пересчитать закупку</button>
            </span>
          </div>

          {fluids.length > 0 && <div className="table-wrap" style={{ marginTop: 10 }}>
            <Pager page={fluidPageSafe} pages={fluidPages} total={fluids.length} showAll={showAll} onPage={setFluidPage} onShowAll={setShowAll} />
            <table className="stock-table invoice-table">
              <thead><tr>
                <th><label className="invoice-check" title={allSelected ? "Снять все" : "Отметить все"}><input type="checkbox" checked={allSelected} onChange={(event) => toggleAll(event.target.checked)} /></label></th>
                <th>В накладной</th><th>Позиция в каталоге</th><th>Тара · штук · состояние</th><th>Закупка и цена клиенту</th>
              </tr></thead>
              <tbody>{fluidSlice.map((line) => {
                const liters = parseDecimal(line.liters);
                const markup = line.kind === "canister" ? (markups?.canister ?? 40) : (markups?.drum ?? 30);
                const cost = parseDecimal(line.costText);
                const byMarkupPerLiter = cost > 0 ? Math.round(cost * (1 + markup / 100)) : 0;
                const byMarkupShown = byMarkupPerLiter > 0 ? (line.kind === "canister" && liters > 0 ? Math.round(byMarkupPerLiter * liters) : byMarkupPerLiter) : 0;
                const isOil = line.category === "oil";
                return <tr key={line.key} className={`${line.match === "none" ? "is-new" : line.match === "fuzzy" ? "is-fuzzy" : ""}${line.selected ? "" : " is-skipped"}`}>
                  <td><label className="invoice-check"><input type="checkbox" checked={line.selected} aria-label={rowActionLabel} onChange={(event) => update(line.key, { selected: event.target.checked })} /></label></td>
                  <td data-label="В накладной"><strong>{line.rawName}</strong>{line.warnings.length ? <small>{line.warnings.join(" · ")}</small> : null}
                    <button type="button" className="link-reissue" style={{ display: "block", marginTop: 4 }} title="Это фильтр или другая запчасть — перенести строку на склад запчастей, штуками"
                      onClick={() => switchLineType(line, "part")}>это деталь, не жидкость</button>
                  </td>
                  <td data-label="Позиция в каталоге">
                    <select className="invoice-product" value={line.productId ? String(line.productId) : "new"} onChange={(event) => chooseProduct(line.key, event.target.value)}>
                      <option value="new">— новая позиция (завести) —</option>
                      {sortedProducts.map((product) => <option key={product.id} value={String(product.id)}>{product.name} · {product.viscosity}</option>)}
                    </select>
                    <small className={`invoice-match is-${line.match}`}>{MATCH_LABEL[line.match]}</small>
                    {!line.productId && line.suggestedProductId && line.suggestedProductName && <button type="button" className="link-reissue" style={{ display: "block", marginTop: 4 }}
                      title="Распознавание думает, что это позиция из каталога — подтвердите, и строка привяжется к ней"
                      onClick={() => chooseProduct(line.key, String(line.suggestedProductId))}>это «{line.suggestedProductName}»</button>}
                    {!line.productId && <div className="invoice-new-fields">
                      {/* Категория: у масла — вязкость и подбор к машине; у антифриза, тормозной, ГУР — «тип», в подбор не лезут. */}
                      <select value={line.category} onChange={(event) => update(line.key, { category: event.target.value as ProductCategory })} title="Что это за жидкость">
                        {PRODUCT_CATEGORIES.map((category) => <option key={category} value={category}>{PRODUCT_CATEGORY_LABEL[category]}</option>)}
                      </select>
                      <input className="invoice-name" value={line.name} onChange={(event) => update(line.key, { name: event.target.value })} placeholder="Название" />
                      <input value={line.viscosity} onChange={(event) => update(line.key, { viscosity: event.target.value })} placeholder={isOil ? "5W-30" : specLabel(line.category)} title={specLabel(line.category)} style={{ width: isOil ? 84 : 130 }} />
                    </div>}
                  </td>
                  <td data-label="Тара · штук · состояние">
                    {/* Объём одной тары правится тут же: распознавание могло взять 4 л вместо 5. */}
                    <div className="invoice-inline">
                      <input value={line.liters} inputMode="decimal" style={{ width: 64 }} title="Объём одной тары, литров — можно поправить" placeholder="л"
                        onChange={(event) => { const next = event.target.value; const nextLiters = parseDecimal(next); update(line.key, { liters: next, kind: nextLiters >= 20 ? "drum" : nextLiters > 0 ? "canister" : line.kind }); }} />
                      <span>л ·</span>
                      <select value={line.kind} onChange={(event) => update(line.key, { kind: event.target.value as "drum" | "canister" })}>
                        <option value="drum">бочка</option><option value="canister">канистра</option>
                      </select>
                      <span>×</span>
                      <input value={line.quantityText} inputMode="numeric" style={{ width: 56 }} title="Сколько штук тары" onChange={(event) => update(line.key, { quantityText: event.target.value })} />
                      <span>шт</span>
                    </div>
                    <div className="invoice-inline" style={{ marginTop: 6 }}>
                      <select value={line.status} onChange={(event) => update(line.key, { status: event.target.value as "sealed" | "open" })}>
                        <option value="sealed">запечатана</option><option value="open">сразу открыта</option>
                      </select>
                      <input value={line.code} onChange={(event) => update(line.key, { code: event.target.value })} placeholder="код (авто)" style={{ width: 110 }} title="Код тары — пусто, сервер присвоит сам" />
                    </div>
                  </td>
                  <td data-label="Закупка и цена клиенту">
                    <div className="invoice-inline">
                      <span className="invoice-money-label">Закупка</span>
                      <input value={line.costText} inputMode="decimal" style={{ width: 88 }} placeholder="из накладной" onChange={(event) => update(line.key, { costText: event.target.value })} />
                      <span>₸/л</span>
                    </div>
                    {line.unitPriceKzt !== null && line.unitMl > 0 ? <small>{describeLineMoney(line)}</small> : null}
                    <div className="invoice-inline" style={{ marginTop: 6 }}>
                      <span className="invoice-money-label">Клиенту</span>
                      <input value={line.clientPriceText} inputMode="decimal" style={{ width: 96 }}
                        placeholder={byMarkupShown > 0 ? `по наценке ${byMarkupShown.toLocaleString("ru-KZ")}` : "по наценке"}
                        onChange={(event) => update(line.key, { clientPriceText: event.target.value })} />
                      <span>{line.kind === "canister" ? "₸/канистра" : "₸/л"}</span>
                    </div>
                    <small>пусто — наценка {markup}%</small>
                  </td>
                </tr>;
              })}</tbody>
            </table>
            <Pager page={fluidPageSafe} pages={fluidPages} total={fluids.length} showAll={showAll} onPage={setFluidPage} onShowAll={setShowAll} />
          </div>}

          {parts.length > 0 && <div className="table-wrap" style={{ marginTop: 14 }}>
            <p className="field-hint" style={{ marginBottom: 6 }}>Запчасти — на склад запчастей штуками. Артикул — ключ: по нему деталь найдут при приёмке и спишут под работу. Есть такой артикул на полке — приход доложится к нему.</p>
            <div className="invoice-inline" style={{ margin: "0 0 8px" }}>
              <span className="invoice-money-label">Цена клиенту всем деталям</span>
              <span>закупка +</span>
              <input value={partMarkupText} inputMode="decimal" style={{ width: 64 }} placeholder="%" aria-label="Наценка на детали, процентов" onChange={(event) => setPartMarkupText(event.target.value)} />
              <span>%</span>
              <button type="button" className="refresh-button" disabled={!partMarkupText.trim()} onClick={applyPartMarkup}>Проставить</button>
              <small>округляется вверх до 50 ₸; потом любую строку можно поправить</small>
            </div>
            <Pager page={partPageSafe} pages={partPages} total={parts.length} showAll={showAll} onPage={setPartPage} onShowAll={setShowAll} />
            <table className="stock-table invoice-table">
              <thead><tr>
                <th><label className="invoice-check" title={allSelected ? "Снять все" : "Отметить все"}><input type="checkbox" checked={allSelected} onChange={(event) => toggleAll(event.target.checked)} /></label></th>
                <th>В накладной</th><th>Артикул и название на полке</th><th>Категория · штук</th><th>Закупка и цена клиенту</th>
              </tr></thead>
              <tbody>{partSlice.map((line) => <tr key={line.key} className={`is-new${line.selected ? "" : " is-skipped"}`}>
                <td><label className="invoice-check"><input type="checkbox" checked={line.selected} aria-label={rowActionLabel} onChange={(event) => update(line.key, { selected: event.target.checked })} /></label></td>
                <td data-label="В накладной"><strong>{line.rawName}</strong>{line.warnings.length ? <small>{line.warnings.join(" · ")}</small> : null}
                  <button type="button" className="link-reissue" style={{ display: "block", marginTop: 4 }} title="Это масло или другая жидкость — перенести строку к жидкостям, литрами"
                    onClick={() => switchLineType(line, "fluid")}>это жидкость, не деталь</button>
                </td>
                <td data-label="Артикул и название на полке">
                  <input value={line.skuText} onChange={(event) => update(line.key, { skuText: event.target.value })} placeholder="Артикул, напр. W 712/95" style={{ width: 160 }} title="Артикул — по нему деталь ищут на складе" />
                  <input className="invoice-name" value={line.name} onChange={(event) => update(line.key, { name: event.target.value })} placeholder="Название на полке" style={{ display: "block", width: "100%", marginTop: 6 }} />
                </td>
                <td data-label="Категория · штук">
                  <select value={line.partCategory} onChange={(event) => update(line.key, { partCategory: event.target.value as PartCategory })}>
                    {(Object.keys(PART_CATEGORY_LABEL) as PartCategory[]).map((category) => <option key={category} value={category}>{PART_CATEGORY_LABEL[category]}</option>)}
                  </select>
                  <div className="invoice-inline" style={{ marginTop: 6 }}>
                    <input value={line.quantityText} inputMode="numeric" style={{ width: 56 }} onChange={(event) => update(line.key, { quantityText: event.target.value })} />
                    <span>шт</span>
                  </div>
                </td>
                <td data-label="Закупка и цена клиенту">
                  <div className="invoice-inline">
                    <span className="invoice-money-label">Закупка</span>
                    <input value={line.costText} inputMode="decimal" style={{ width: 88 }} placeholder="из накладной" onChange={(event) => update(line.key, { costText: event.target.value })} />
                    <span>₸/шт</span>
                  </div>
                  <div className="invoice-inline" style={{ marginTop: 6 }}>
                    <span className="invoice-money-label">Клиенту</span>
                    <input value={line.clientPriceText} inputMode="decimal" style={{ width: 96 }} placeholder="₸ за штуку" onChange={(event) => update(line.key, { clientPriceText: event.target.value })} />
                    <span>₸/шт</span>
                  </div>
                  <small>{line.clientPriceText.trim() ? "в продаже сразу" : "пусто — деталь ляжет на склад «не в продаже», пока не поставят цену"}</small>
                </td>
              </tr>)}</tbody>
            </table>
            <Pager page={partPageSafe} pages={partPages} total={parts.length} showAll={showAll} onPage={setPartPage} onShowAll={setShowAll} />
          </div>}

          <div className="intake-review-total" style={{ marginTop: 12 }}>
            <span>{mode === "receive" ? "К приходу" : mode === "reprice" ? "К переоценке" : "К сверке"}<strong>{active.length} из {lines.length} {lines.length === 1 ? "позиции" : "позиций"}{activeFluids.length ? ` · ${totalLiters.toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л` : ""}{activeParts.length ? ` · детали ${totalPieces} шт` : ""}</strong></span>
            <span>{totalCost > 0 ? `закупка ${formatMoney(Math.round(totalCost * 100))}` : "закупка не указана"}{documentTotalNote ? <small className={`invoice-total-note ${documentTotalMatches ? "is-ok" : "is-warning"}`}>{documentTotalNote}</small> : null}</span>
          </div>
          {problems.length > 0 && <div className="warning-box" style={{ marginTop: 8 }}><CircleAlert size={17} /><div>{problems.slice(0, 3).join("; ")}{problems.length > 3 ? ` и ещё ${problems.length - 3}` : ""}</div></div>}
          {mode === "receive" && duplicateNotice && <div className="warning-box" style={{ marginTop: 8 }}><CircleAlert size={17} /><div>{duplicateNotice}
            <div className="stock-chips" style={{ marginTop: 6 }}>
              <button type="button" className="refresh-button" disabled={busy !== ""} onClick={() => void accept(true)}>Да, это вторая такая же поставка — принять</button>
              <button type="button" className="refresh-button" onClick={() => setDuplicateNotice("")}>Не принимать</button>
            </div></div></div>}
          {mode === "receive"
            ? <button type="button" className="primary-button" disabled={busy !== "" || active.length === 0 || problems.length > 0} style={{ marginTop: 12 }} onClick={() => void accept()}>
              {busy === "accept" ? <><LoaderCircle className="spin" size={17} /> {acceptProgress && acceptProgress.done > 0 ? `Принимаем… ${acceptProgress.done} из ${acceptProgress.total}` : acceptProgress && acceptProgress.total > 100 ? `Принимаем ${acceptProgress.total} строк — большая накладная идёт порциями…` : "Принимаем…"}</> : <><CheckCircle2 size={17} /> Принять отмеченные на склад ({active.length})</>}
            </button>
            : mode === "reconcile"
            ? <button type="button" className="primary-button" disabled={busy !== "" || active.length === 0} style={{ marginTop: 12 }} onClick={() => void reconcile()}>
              {busy === "reconcile" ? <><LoaderCircle className="spin" size={17} /> Сверяем…</> : <><Scale size={17} /> Сверить со складом ({active.length})</>}
            </button>
            : <>
              {notRepriceable > 0 && <div className="warning-box" style={{ marginTop: 8 }}><CircleAlert size={17} /><div>{notRepriceable} {notRepriceable === 1 ? "отмеченная строка" : "отмеченных строк"} без масла из каталога, артикула или закупки — переоценивать нечего; они не уйдут.</div></div>}
              <button type="button" className="primary-button" disabled={busy !== "" || repriceable.length === 0} style={{ marginTop: 12 }} onClick={() => void reprice()}>
                {busy === "reprice" ? <><LoaderCircle className="spin" size={17} /> Переписываем закупку…</> : <><RefreshCw size={17} /> Обновить закупку у принятой тары ({repriceable.length})</>}
              </button>
            </>}
        </>
      )}
      {draft && lines.length === 0 && !result && <div className="empty-state" style={{ marginTop: 12 }}>Позиций для прихода нет — заведите вручную формой выше.</div>}

      {reconcileResult && (
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <div className="intake-review-total"><span>Сверка<strong>куплено {reconcileResult.totals.bought} шт · на складе {reconcileResult.totals.onStock} шт такой тары</strong></span>
            <span>{reconcileResult.reconciled.filter((row) => row.status === "extra").length} лишних · {reconcileResult.reconciled.filter((row) => row.status === "missing").length} не хватает · {reconcileResult.reconciled.filter((row) => row.status === "cost").length} с другой закупкой</span></div>
          <table className="stock-table invoice-table">
            <thead><tr><th>Позиция</th><th>Куплено</th><th>На складе</th><th>По этой накладной</th><th>Закупка на складе</th><th>Итог</th></tr></thead>
            <tbody>{reconcileResult.reconciled.map((row) => <tr key={`rc-${row.index}`} className={row.status === "ok" ? "" : row.status === "unknown" ? "is-skipped" : "is-fuzzy"}>
              <td data-label="Позиция"><strong>{row.name}</strong><small>{row.unitMl ? formatLiters(row.unitMl) : "—"}</small></td>
              <td data-label="Куплено">{row.bought} шт</td>
              <td data-label="На складе">{row.onStock} шт</td>
              <td data-label="По этой накладной">{row.fromInvoice} шт{row.atListPrice ? <small>по старой цене: {row.atListPrice}</small> : null}</td>
              <td data-label="Закупка на складе">{row.costs.length ? row.costs.map((entry) => `${formatMoney(entry.costTiyn)}/л × ${entry.count}`).join(", ") : "—"}{row.invoiceCostTiyn !== null ? <small>по накладной {formatMoney(row.invoiceCostTiyn)}/л</small> : null}</td>
              <td data-label="Итог"><span className={`soft-badge ${row.status === "ok" ? "green" : row.status === "unknown" ? "" : "amber"}`}>{RECONCILE_LABEL[row.status]}</span>{row.note ? <small>{row.note}</small> : null}</td>
            </tr>)}</tbody>
          </table>
        </div>
      )}
      {repriceResult && (
        <div style={{ marginTop: 12 }}>
          {repriceResult.updated.map((entry) => <p key={`re-${entry.index}`} className="soft-badge green"><CheckCircle2 size={16} /> {entry.productName}: закупка {formatMoney(entry.fromTiyn)} → <strong>{formatMoney(entry.toTiyn)}</strong>{entry.part ? " за шт" : " за литр"} · {entry.count} шт{!entry.part && entry.matchedBy === "price" ? " · партия найдена по старой цене" : ""}{entry.salesRepriced ? ` · пересчитано продаж со склада: ${entry.salesRepriced}` : ""}{entry.note ? ` · ${entry.note}` : ""}</p>)}
          {repriceResult.skipped.map((entry) => <div key={`skip-${entry.index}`} className="warning-box"><CircleAlert size={17} /><div>{entry.name}: {entry.reason}</div></div>)}
          {!repriceResult.updated.length && !repriceResult.skipped.length && <div className="empty-state">Переписывать было нечего.</div>}
        </div>
      )}
      {result && <AcceptReport result={result} />}
      {scanState === "saving" && <p className="soft-badge"><LoaderCircle className="spin" size={16} /> Сохраняем скан накладной…</p>}
      {scanState === "saved" && <p className="soft-badge green"><CheckCircle2 size={16} /> {scanMessage}</p>}
      {scanState === "failed" && <div className="error-box"><CircleAlert size={17} /> {scanMessage}
        <button type="button" className="refresh-button" onClick={() => { if (lastScan.current) void saveScan(lastScan.current); }}><RefreshCw size={15} /> Повторить</button>
      </div>}
    </section>
  );
}
