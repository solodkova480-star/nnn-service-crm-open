import "server-only";

/**
 * Kaspi Pay — заготовка под приём оплаты по QR из CRM и автоматическую сверку.
 *
 * Сейчас менеджер показывает клиенту Kaspi QR со своего терминала и вручную
 * отмечает «оплачено Kaspi» в приёмке; возвраты — тоже руками в приложении
 * Kaspi с отметкой в CRM. Это работает, но касса за день сверяется глазами.
 *
 * Что даст API (после подключения):
 *   - QR/ссылка на оплату конкретного заказа прямо из приёмки — сумма
 *     подставляется, клиент платит с телефона;
 *   - статус платежа приходит сам → платёж в CRM подтверждается без
 *     «оплатил? — оплатил»;
 *   - возврат по заказу уходит в Kaspi отсюда, а не из приложения на телефоне;
 *   - сверка: касса Kaspi за день = сумма подтверждённых платежей в CRM.
 *
 * Как подключить (делает владелец, нужен договор с Kaspi):
 *   1. Kaspi Pay для бизнеса (kaspi.kz/merchantcabinet) → заявка на
 *      «Kaspi Pay API / QR-платежи»; нужны БИН/ИИН, реквизиты, действующая
 *      торговая точка (TradePoint).
 *   2. Kaspi выдаёт: ApiKey (или сертификат), OrganizationBin, TradePointId
 *      и адрес API (тестовый и боевой — из письма Kaspi).
 *   3. vercel env add KASPI_PAY_API_URL / KASPI_PAY_API_KEY /
 *      KASPI_PAY_ORGANIZATION_BIN / KASPI_PAY_TRADEPOINT_ID — production И
 *      preview (деплой промоутится из preview).
 *   4. Подключить вызовы в приёмке (manager/intake) и в payment-refund —
 *      функции ниже уже описывают контракт; пока они честно отвечают
 *      «не настроено».
 *
 * Документация Kaspi выдаётся под договор; поля запросов ниже — типичный
 * контракт QR-эквайринга (create → status → return) и будут уточнены по ней.
 */

export type KaspiPayConfig = { apiUrl: string; apiKey: string; organizationBin: string; tradePointId: string };

export function kaspiPayConfig(): KaspiPayConfig | null {
  const apiUrl = process.env.KASPI_PAY_API_URL ?? "";
  const apiKey = process.env.KASPI_PAY_API_KEY ?? "";
  const organizationBin = process.env.KASPI_PAY_ORGANIZATION_BIN ?? "";
  const tradePointId = process.env.KASPI_PAY_TRADEPOINT_ID ?? "";
  if (!apiUrl || !apiKey || !organizationBin || !tradePointId) return null;
  return { apiUrl: apiUrl.replace(/\/$/, ""), apiKey, organizationBin, tradePointId };
}

export function kaspiPayConfigured(): boolean {
  return kaspiPayConfig() !== null;
}

export class KaspiPayNotConfiguredError extends Error {
  constructor() {
    super("Kaspi Pay API не подключён: нужны договор с Kaspi и ключи в настройках сервиса (см. src/lib/integrations/kaspi-pay.server.ts)");
    this.name = "KaspiPayNotConfiguredError";
  }
}

export type KaspiQrPayment = { externalId: string; qrPayload: string; paymentLink: string; expiresAt: string };
export type KaspiPaymentStatus = "created" | "wait" | "processed" | "error" | "cancelled";

async function call<T>(config: KaspiPayConfig, path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${config.apiUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Api-Key": config.apiKey },
    body: JSON.stringify({ OrganizationBin: config.organizationBin, TradePointId: config.tradePointId, ...body }),
  });
  if (!response.ok) throw new Error(`Kaspi Pay ответил ${response.status}`);
  return await response.json() as T;
}

/** Выписать QR/ссылку на оплату заказа. Сумма — в тенге. */
export async function createKaspiQrPayment(input: { jobCode: string; amountKzt: number }): Promise<KaspiQrPayment> {
  const config = kaspiPayConfig();
  if (!config) throw new KaspiPayNotConfiguredError();
  const payload = await call<{ Data: { QrPaymentId: string; QrToken: string; PaymentLink?: string; ExpireDate: string } }>(config, "/qr/create", {
    Amount: input.amountKzt, ExternalId: input.jobCode,
  });
  return {
    externalId: payload.Data.QrPaymentId,
    qrPayload: payload.Data.QrToken,
    paymentLink: payload.Data.PaymentLink ?? "",
    expiresAt: payload.Data.ExpireDate,
  };
}

/** Проверить, оплачен ли QR. */
export async function kaspiPaymentStatus(externalId: string): Promise<KaspiPaymentStatus> {
  const config = kaspiPayConfig();
  if (!config) throw new KaspiPayNotConfiguredError();
  const payload = await call<{ Data: { Status: string } }>(config, "/payment/status", { QrPaymentId: externalId });
  const status = payload.Data.Status.toLowerCase();
  return (["created", "wait", "processed", "error", "cancelled"].includes(status) ? status : "error") as KaspiPaymentStatus;
}

/** Вернуть деньги по платежу Kaspi (частично или целиком). Сумма — в тенге. */
export async function refundKaspiPayment(input: { externalId: string; amountKzt: number }): Promise<{ ok: boolean; reference: string }> {
  const config = kaspiPayConfig();
  if (!config) throw new KaspiPayNotConfiguredError();
  const payload = await call<{ Data: { ReturnOperationId: string; Status: string } }>(config, "/payment/return", {
    QrPaymentId: input.externalId, Amount: input.amountKzt,
  });
  return { ok: /success|processed/i.test(payload.Data.Status), reference: payload.Data.ReturnOperationId };
}
