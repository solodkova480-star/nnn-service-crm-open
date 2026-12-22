import "server-only";

/**
 * Фискальный чек (ОФД) — заготовка под Webkassa.
 *
 * По закону РК каждая оплата пробивается через онлайн-ККМ с передачей в ОФД.
 * Сейчас чек пробивается на кассовом аппарате отдельно от CRM — и сумма в
 * чеке иногда расходится с суммой в CRM (исправили сумму, добавили услугу).
 * Webkassa — облачная касса с API: чек уходит из CRM в момент подтверждения
 * платежа, чек возврата — при возврате, и касса за день в CRM и в ОФД
 * совпадают по определению.
 *
 * Как подключить (владелец):
 *   1. webkassa.kz → регистрация ККМ на ИП/ТОО (нужны ЭЦП и договор с ОФД);
 *   2. в кабинете Webkassa: API-ключ, логин и пароль кассира, номер кассы
 *      (CashboxUniqueNumber);
 *   3. vercel env add WEBKASSA_API_URL (боевой https://api.webkassa.kz, тест
 *      https://devkkm.webkassa.kz), WEBKASSA_API_KEY, WEBKASSA_LOGIN,
 *      WEBKASSA_PASSWORD, WEBKASSA_CASHBOX — production и preview;
 *   4. вызвать issueFiscalReceipt из подтверждения платежа (manager/intake) и
 *      issueFiscalRefund из payment-refund.
 *
 * Пока переменных нет — функции возвращают null, ничего не ломая: чек
 * по-прежнему пробивается на аппарате руками.
 */

export type FiscalConfig = { apiUrl: string; apiKey: string; login: string; password: string; cashbox: string };

export function fiscalConfig(): FiscalConfig | null {
  const apiUrl = process.env.WEBKASSA_API_URL ?? "";
  const apiKey = process.env.WEBKASSA_API_KEY ?? "";
  const login = process.env.WEBKASSA_LOGIN ?? "";
  const password = process.env.WEBKASSA_PASSWORD ?? "";
  const cashbox = process.env.WEBKASSA_CASHBOX ?? "";
  if (!apiUrl || !apiKey || !login || !password || !cashbox) return null;
  return { apiUrl: apiUrl.replace(/\/$/, ""), apiKey, login, password, cashbox };
}

export function fiscalConfigured(): boolean {
  return fiscalConfig() !== null;
}

export type FiscalLine = { name: string; quantity: number; priceKzt: number };
export type FiscalPaymentType = "cash" | "card" | "kaspi" | "transfer" | "other";
export type FiscalReceipt = { checkNumber: string; ofdUrl: string; fiscalSign: string };

/** Webkassa: PaymentType 0 — наличные, 1 — безнал; Kaspi и переводы идут как безнал. */
function paymentTypeCode(type: FiscalPaymentType): number {
  return type === "cash" ? 0 : 1;
}

let cachedToken: { value: string; expiresAt: number } | null = null;

async function authorize(config: FiscalConfig): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  const response = await fetch(`${config.apiUrl}/api/Authorize`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-API-KEY": config.apiKey },
    body: JSON.stringify({ Login: config.login, Password: config.password }),
  });
  if (!response.ok) throw new Error(`Webkassa: авторизация не прошла (${response.status})`);
  const payload = await response.json() as { Data?: { Token?: string } };
  if (!payload.Data?.Token) throw new Error("Webkassa: в ответе нет токена");
  // Токен Webkassa живёт сутки; перевыпускаем чуть раньше.
  cachedToken = { value: payload.Data.Token, expiresAt: Date.now() + 20 * 60 * 60_000 };
  return cachedToken.value;
}

type CheckInput = { lines: FiscalLine[]; paymentType: FiscalPaymentType; totalKzt: number; externalId: string; operationType: 2 | 3 };

async function sendCheck(config: FiscalConfig, input: CheckInput): Promise<FiscalReceipt> {
  const token = await authorize(config);
  const response = await fetch(`${config.apiUrl}/api/Check`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-API-KEY": config.apiKey },
    body: JSON.stringify({
      Token: token,
      CashboxUniqueNumber: config.cashbox,
      // 2 — продажа, 3 — возврат продажи.
      OperationType: input.operationType,
      Positions: input.lines.map((line) => ({
        Count: line.quantity, Price: line.priceKzt, TaxPercent: 0, Tax: 0, TaxType: 0,
        PositionName: line.name, PositionCode: "", Discount: 0, Markup: 0, SectionCode: "1", IsStorno: false, UnitCode: 796,
      })),
      Payments: [{ Sum: input.totalKzt, PaymentType: paymentTypeCode(input.paymentType) }],
      Change: 0, RoundType: 0, ExternalCheckNumber: input.externalId,
    }),
  });
  if (!response.ok) throw new Error(`Webkassa: чек не пробился (${response.status})`);
  const payload = await response.json() as {
    Data?: { CheckNumber?: string; TicketUrl?: string; OfdUrl?: string; CheckOrderNumber?: number };
    Errors?: Array<{ Text: string }>;
  };
  if (payload.Errors?.length) throw new Error(`Webkassa: ${payload.Errors.map((error) => error.Text).join("; ")}`);
  return {
    checkNumber: String(payload.Data?.CheckNumber ?? ""),
    ofdUrl: String(payload.Data?.TicketUrl ?? payload.Data?.OfdUrl ?? ""),
    fiscalSign: String(payload.Data?.CheckOrderNumber ?? ""),
  };
}

/** Чек продажи по заказу: масло, фильтры, работы — по строкам. Null — ОФД не подключён. */
export async function issueFiscalReceipt(input: { jobCode: string; lines: FiscalLine[]; paymentType: FiscalPaymentType; totalKzt: number }): Promise<FiscalReceipt | null> {
  const config = fiscalConfig();
  if (!config) return null;
  return sendCheck(config, { ...input, externalId: input.jobCode, operationType: 2 });
}

/** Чек возврата: сумма и способ — как в payment_refunds. Null — ОФД не подключён. */
export async function issueFiscalRefund(input: { jobCode: string; amountKzt: number; paymentType: FiscalPaymentType; reason: string }): Promise<FiscalReceipt | null> {
  const config = fiscalConfig();
  if (!config) return null;
  return sendCheck(config, {
    lines: [{ name: `Возврат по заказу ${input.jobCode}: ${input.reason}`.slice(0, 128), quantity: 1, priceKzt: input.amountKzt }],
    paymentType: input.paymentType,
    totalKzt: input.amountKzt,
    externalId: `R-${input.jobCode}-${Date.now()}`,
    operationType: 3,
  });
}
