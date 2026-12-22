/**
 * Бухгалтерия: касса, реестр продаж, возвраты, поступления и движение склада
 * за период — в том виде, в каком их ждёт бухгалтер.
 *
 * Деньги считаются кассовым методом, как в сводке владельца: платёж по заказу —
 * в день платежа, продажа со склада — в день продажи, возврат — отдельной
 * строкой в день возврата. Так закрытый месяц не меняется задним числом, а
 * цифры отчёта совпадают с «Обзором и финансами» до тенге.
 *
 * Заказ оплачивается одной суммой, а бухгалтеру нужны строки: масло в литрах,
 * фильтр в штуках, работа отдельно. Строки работ, деталей и жидкостей берут
 * цену, записанную при оформлении; масло получает остаток оплаты. Сумма строк
 * всегда равна платежу — иначе реестр не сойдётся с кассой.
 *
 * Файл без server-only: чистый подсчёт, его гоняют тесты.
 */

export const PAYMENT_LABELS: Record<string, string> = {
  cash: "Наличные", kaspi: "Kaspi", card: "Карта", transfer: "Перевод", other: "Другое", writeoff: "Долг списан", none: "Не указан",
};
export const METHOD_ORDER = ["cash", "kaspi", "card", "transfer", "other", "none"];
export const paymentLabel = (method: string) => PAYMENT_LABELS[method] ?? method;

export type BuyerKind = "client" | "workshop" | "walk_in";
export const BUYER_LABELS: Record<BuyerKind, string> = { client: "клиент", workshop: "СТО", walk_in: "покупатель с улицы" };

/** Строка реестра продаж. Суммы — в тиынах. */
export type SalesLine = {
  at: string;
  /** Код заказа (NNN-…), заказ-наряда (S-…) или продажи. */
  document: string;
  documentKind: string;
  buyer: string;
  buyerKind: BuyerKind;
  item: string;
  /** Товар или услуга: у бухгалтера они учитываются по-разному. */
  itemKind: "товар" | "услуга";
  unit: "л" | "шт" | "усл";
  quantity: number;
  amountTiyn: number;
  method: string;
  /** Оплачено / долг / без оплаты (СТО) / гарантия / долг списан. */
  payState: string;
  /** Деньги этой строки в кассе периода. */
  inCash: boolean;
  note: string;
};

/* ---------- раскладка платежа по строкам ---------- */

/**
 * Делит сумму на части пропорционально весам, целыми тиынами, без потерь:
 * сумма частей равна total. Остаток от округления уходит самым большим
 * дробным частям. Нулевые веса — равными долями.
 */
export function allocate(total: number, weights: number[]): number[] {
  if (!weights.length) return [];
  const safe = weights.map((weight) => (Number.isFinite(weight) && weight > 0 ? weight : 0));
  const sum = safe.reduce((acc, weight) => acc + weight, 0);
  const basis = sum > 0 ? safe : safe.map(() => 1);
  const basisSum = sum > 0 ? sum : basis.length;
  const exact = basis.map((weight) => (total * weight) / basisSum);
  const parts = exact.map((value) => Math.floor(value));
  let rest = total - parts.reduce((acc, value) => acc + value, 0);
  const order = exact.map((value, index) => ({ index, frac: value - Math.floor(value) })).sort((a, b) => b.frac - a.frac || a.index - b.index);
  for (let k = 0; rest > 0 && k < order.length; k += 1, rest -= 1) parts[order[k % order.length].index] += 1;
  return parts;
}

export type JobOilItem = { system: string; productName: string; volumeMl: number; done: boolean; stoName?: string | null; breakIn?: boolean };
export type JobExtra = {
  /** null — услуга в основном платеже заказа; число — доплата отдельным платежом. */
  paymentId: number | null;
  label: string;
  partName?: string | null;
  partSku?: string | null;
  partPriceTiyn: number;
  laborPriceTiyn: number;
  fluidName?: string | null;
  fluidVolumeMl: number;
  fluidPriceTiyn: number;
};

type Draft = Omit<SalesLine, "at" | "document" | "documentKind" | "buyer" | "buyerKind" | "method" | "payState" | "inCash"> & { listTiyn: number; oil: boolean };

/** Строки услуг, деталей и жидкостей по цене, записанной при оформлении. */
export function extraDrafts(extras: JobExtra[]): Draft[] {
  const drafts: Draft[] = [];
  for (const extra of extras) {
    const before = drafts.length;
    if (extra.partPriceTiyn > 0 || extra.partSku) {
      drafts.push({ item: [extra.partName || extra.label, extra.partSku ? `(${extra.partSku})` : ""].filter(Boolean).join(" "), itemKind: "товар", unit: "шт", quantity: 1, amountTiyn: 0, listTiyn: extra.partPriceTiyn, oil: false, note: extra.label });
    }
    if (extra.fluidVolumeMl > 0) {
      drafts.push({ item: extra.fluidName || extra.label, itemKind: "товар", unit: "л", quantity: extra.fluidVolumeMl / 1000, amountTiyn: 0, listTiyn: extra.fluidPriceTiyn, oil: false, note: extra.label });
    }
    if (extra.laborPriceTiyn > 0 || drafts.length === before) {
      drafts.push({ item: extra.label, itemKind: "услуга", unit: "усл", quantity: 1, amountTiyn: 0, listTiyn: extra.laborPriceTiyn, oil: false, note: "" });
    }
  }
  return drafts;
}

const SYSTEM_LABEL: Record<string, string> = { engine: "двигатель", transmission: "коробка" };

/**
 * Строки одного платежа заказа. Основной платёж: масло + услуги без отдельной
 * оплаты; доплата: только её услуги. Сумма строк = сумме платежа.
 */
export function paymentLines(input: { amountTiyn: number; oil: JobOilItem[]; extras: JobExtra[] }): Draft[] {
  const extras = extraDrafts(input.extras);
  const oil: Draft[] = input.oil.map((item) => ({
    item: `${item.productName} (${SYSTEM_LABEL[item.system] ?? item.system})`, itemKind: "товар", unit: "л", quantity: item.volumeMl / 1000,
    amountTiyn: 0, listTiyn: 0, oil: true,
    note: [item.done ? "" : "ещё не залито — литры по заказу", item.stoName ? `СТО «${item.stoName}» без цены` : "", item.breakIn ? "обкаточное" : ""].filter(Boolean).join("; "),
  }));
  const lines = [...oil, ...extras];
  if (!lines.length) return [{ item: "Обслуживание по заказу", itemKind: "услуга", unit: "усл", quantity: 1, amountTiyn: input.amountTiyn, listTiyn: input.amountTiyn, oil: false, note: "" }];
  const extrasList = extras.reduce((sum, line) => sum + line.listTiyn, 0);
  const remainder = input.amountTiyn - extrasList;
  if (oil.length && remainder >= 0) {
    // Услуги — по своим ценам, масло — остаток платежа, делится по литрам.
    extras.forEach((line) => { line.amountTiyn = line.listTiyn; });
    allocate(remainder, oil.map((line) => line.quantity)).forEach((amount, index) => { oil[index].amountTiyn = amount; });
  } else {
    // Масла нет, или договорились ниже прайса услуг: сумма платежа делится по их ценам.
    oil.forEach((line) => { line.amountTiyn = 0; });
    allocate(input.amountTiyn, extras.map((line) => line.listTiyn)).forEach((amount, index) => { extras[index].amountTiyn = amount; });
    if (input.amountTiyn > 0 && extrasList > input.amountTiyn) extras.forEach((line) => { line.note = [line.note, "сумма ниже прайса — разнесено пропорционально"].filter(Boolean).join("; "); });
  }
  return lines;
}

/* ---------- касса ---------- */

export type CashRow = { method: string; jobsTiyn: number; oilSalesTiyn: number; partSalesTiyn: number; shelfTiyn: number; refundsTiyn: number };

export type CashSummary = {
  rows: Array<CashRow & { inTiyn: number; netTiyn: number; label: string }>;
  total: CashRow & { inTiyn: number; netTiyn: number };
};

export function cashSummary(rows: CashRow[]): CashSummary {
  const byMethod = new Map<string, CashRow>();
  for (const row of rows) {
    const current = byMethod.get(row.method) ?? { method: row.method, jobsTiyn: 0, oilSalesTiyn: 0, partSalesTiyn: 0, shelfTiyn: 0, refundsTiyn: 0 };
    current.jobsTiyn += row.jobsTiyn; current.oilSalesTiyn += row.oilSalesTiyn; current.partSalesTiyn += row.partSalesTiyn;
    current.shelfTiyn += row.shelfTiyn; current.refundsTiyn += row.refundsTiyn;
    byMethod.set(row.method, current);
  }
  const rank = (method: string) => { const index = METHOD_ORDER.indexOf(method); return index < 0 ? METHOD_ORDER.length : index; };
  const list = [...byMethod.values()]
    .filter((row) => row.jobsTiyn || row.oilSalesTiyn || row.partSalesTiyn || row.shelfTiyn || row.refundsTiyn)
    .sort((a, b) => rank(a.method) - rank(b.method) || a.method.localeCompare(b.method))
    .map((row) => {
      const inTiyn = row.jobsTiyn + row.oilSalesTiyn + row.partSalesTiyn + row.shelfTiyn;
      return { ...row, inTiyn, netTiyn: inTiyn - row.refundsTiyn, label: paymentLabel(row.method) };
    });
  const total = list.reduce((acc, row) => ({
    method: "total", jobsTiyn: acc.jobsTiyn + row.jobsTiyn, oilSalesTiyn: acc.oilSalesTiyn + row.oilSalesTiyn, partSalesTiyn: acc.partSalesTiyn + row.partSalesTiyn,
    shelfTiyn: acc.shelfTiyn + row.shelfTiyn, refundsTiyn: acc.refundsTiyn + row.refundsTiyn, inTiyn: acc.inTiyn + row.inTiyn, netTiyn: acc.netTiyn + row.netTiyn,
  }), { method: "total", jobsTiyn: 0, oilSalesTiyn: 0, partSalesTiyn: 0, shelfTiyn: 0, refundsTiyn: 0, inTiyn: 0, netTiyn: 0 });
  return { rows: list, total };
}

/** День по Алматы (UTC+5) — «2026-10-03». */
export function almatyDate(value: unknown): string {
  const text = value instanceof Date ? value.toISOString() : String(value ?? "");
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(" ", "T") : `${text.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms + 5 * 60 * 60_000).toISOString().slice(0, 10);
}

/** Движение денег одной строкой: для листа «Касса по дням». */
export type CashEvent = { at: string; method: string; amountTiyn: number; refund: boolean };

export type CashDay = { day: string; byMethod: Record<string, number>; refundsTiyn: number; inTiyn: number; netTiyn: number };

export function cashByDay(events: CashEvent[]): CashDay[] {
  const days = new Map<string, CashDay>();
  for (const event of events) {
    const day = almatyDate(event.at);
    if (!day) continue;
    const entry = days.get(day) ?? { day, byMethod: {}, refundsTiyn: 0, inTiyn: 0, netTiyn: 0 };
    if (event.refund) entry.refundsTiyn += event.amountTiyn;
    else { entry.byMethod[event.method] = (entry.byMethod[event.method] ?? 0) + event.amountTiyn; entry.inTiyn += event.amountTiyn; }
    entry.netTiyn = entry.inTiyn - entry.refundsTiyn;
    days.set(day, entry);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/* ---------- движение склада ---------- */

export type StockFlow = { receipt: number; service: number; sale: number; loss: number; adjustment: number };
export type StockRow = { name: string; category: string; unit: "л" | "шт"; current: number; after: number; flow: StockFlow; unitCostTiyn: number };

/**
 * Остатки за период считаются от сегодняшнего остатка назад: конец периода —
 * текущий остаток минус всё, что двигалось после него; начало — конец минус
 * движение внутри периода. Так отчёт опирается на реальный склад, даже если у
 * старой тары нет записи о приходе.
 */
export function stockBalances(row: StockRow) {
  const closing = row.current - row.after;
  const net = row.flow.receipt + row.flow.service + row.flow.sale + row.flow.loss + row.flow.adjustment;
  const opening = closing - net;
  return { opening, closing, receipt: row.flow.receipt, outService: -row.flow.service, outSale: -row.flow.sale, outLoss: -row.flow.loss, adjustment: row.flow.adjustment };
}
