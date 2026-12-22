import { audit, getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { listSettings, setSetting, SETTING_KEYS } from "@/lib/settings.server";
import { normalizePhone } from "@/lib/phone";
import { wappiConfigured } from "@/lib/wappi.server";
import { getChannelStatus, type WhatsappChannelStatus } from "@/lib/whatsapp-channel.server";
import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { z } from "zod";

export const runtime = "nodejs";
// Сколько живёт функция. Ступенью выше бюджета обращения к базе: иначе
// платформа обрывает маршрут раньше понятного ответа.
export const maxDuration = 30;

/**
 * Состояние WhatsApp для настроек. Проверка Wappi не должна ронять страницу
 * настроек: не ответил — канал «не подтверждён», а остальное грузится.
 */
async function channelForSettings(): Promise<WhatsappChannelStatus | null> {
  return getChannelStatus().catch(() => null);
}

function present(settings: Record<string, string>, channel: WhatsappChannelStatus | null) {
  return {
    mechanicEarningPerItemKzt: Math.round(Number(settings[SETTING_KEYS.mechanicEarningPerItemTiyn] || 0) / 100),
    mechanicEarningFiltersKzt: Math.round(Number(settings[SETTING_KEYS.mechanicEarningFiltersTiyn] || 150000) / 100),
    ownerAlertPhone: settings[SETTING_KEYS.ownerAlertPhone] || process.env.OWNER_ALERT_PHONE || "",
    // Порог остаётся в ответе и в схеме только ради совместимости с формой
    // кабинета: WhatsApp «масло заканчивается» убран (30.09.2026), и владельцу
    // по этому порогу больше ничего не отправляется.
    lowStockThresholdPercent: Number(settings[SETTING_KEYS.lowStockThresholdPercent] || 20),
    // Фильтр «заканчивается» при стольких штуках и меньше — склад, стойка и сводка.
    partsLowStockQuantity: Number(settings[SETTING_KEYS.partsLowStockQuantity] ?? 1) || 0,
    errorAlertsEnabled: settings[SETTING_KEYS.errorAlertsEnabled] !== "false",
    dailyDigestEnabled: settings[SETTING_KEYS.dailyDigestEnabled] !== "0" && settings[SETTING_KEYS.dailyDigestEnabled] !== "false",
    oilMarkupPercent: Number(settings[SETTING_KEYS.oilMarkupPercent] || 30),
    oilCanisterMarkupPercent: Number(settings[SETTING_KEYS.oilCanisterMarkupPercent] || 40),
    // «|| 0» дал бы 0 и на пустой строке — то же, что и надо: опт по закупке.
    oilWholesaleMarkupPercent: Number(settings[SETTING_KEYS.oilWholesaleMarkupPercent] ?? 0) || 0,
    // «Подключён» — только если Wappi подтвердил, что телефон сервиса в
    // WhatsApp (F04, R1). Раньше здесь стояло наличие ключей в окружении, и
    // 25–29.09 настройки показывали «Wappi подключён», пока ни одно сообщение
    // не уходило.
    whatsappConnected: Boolean(channel?.ok),
    // Ключи Wappi заданы: кнопки «Проверить» и «Отправить себе тест» имеют
    // смысл и при лежащем канале — как раз чтобы проверить починку.
    whatsappConfigured: wappiConfigured(),
    whatsappStatus: channel
      ? { ok: channel.ok, reason: channel.reason, code: channel.code, paidUntil: channel.paidUntil, checkedAt: channel.checkedAt }
      : null,
  };
}

export async function GET(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  try {
    const [settings, channel] = await Promise.all([listSettings(), channelForSettings()]);
    return Response.json({ settings: present(settings, channel) });
  } catch (error) {
    return ownerRouteFailure("owner/settings", request, error, "Настройки не загрузились.");
  }
}

const schema = z.object({
  mechanicEarningPerItemKzt: z.number().int().min(0).max(1_000_000).optional(),
  mechanicEarningFiltersKzt: z.number().int().min(0).max(1_000_000).optional(),
  ownerAlertPhone: z.string().trim().max(24).optional(),
  lowStockThresholdPercent: z.number().int().min(1).max(90).optional(),
  partsLowStockQuantity: z.number().int().min(0).max(1000).optional(),
  errorAlertsEnabled: z.boolean().optional(),
  dailyDigestEnabled: z.boolean().optional(),
  // Общая наценка на масло: от неё считается цена клиенту у позиций, где
  // владелец не задал свою. Выше 500 % — это опечатка, а не цена.
  oilMarkupPercent: z.number().min(0).max(500).optional(),
  oilCanisterMarkupPercent: z.number().min(0).max(500).optional(),
  oilWholesaleMarkupPercent: z.number().min(0).max(500).optional(),
});

export async function PUT(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Проверьте значения настроек" }, { status: 400 });
  const input = parsed.data;
  // Телефон разбирается до записи: отказ по неверному номеру не должен
  // приходить после того, как соседние настройки уже сохранены.
  let normalizedPhone: string | undefined;
  if (input.ownerAlertPhone !== undefined) {
    normalizedPhone = input.ownerAlertPhone ? (normalizePhone(input.ownerAlertPhone) ?? "") : "";
    if (input.ownerAlertPhone && !normalizedPhone) return Response.json({ error: "Введите полный номер телефона для алертов" }, { status: 400 });
  }
  try {
    // Все значения одной формы записываются одной транзакцией. Раньше они шли
    // по одному: сбой на третьем оставлял ставку новой, а порог остатка старым,
    // и владелец получал пустой отказ, не зная, что именно уже применилось.
    await getDb().transaction(async (tx) => {
      if (input.mechanicEarningPerItemKzt !== undefined) await setSetting(SETTING_KEYS.mechanicEarningPerItemTiyn, String(input.mechanicEarningPerItemKzt * 100), tx);
      if (input.mechanicEarningFiltersKzt !== undefined) await setSetting(SETTING_KEYS.mechanicEarningFiltersTiyn, String(input.mechanicEarningFiltersKzt * 100), tx);
      if (normalizedPhone !== undefined) await setSetting(SETTING_KEYS.ownerAlertPhone, normalizedPhone, tx);
      if (input.lowStockThresholdPercent !== undefined) await setSetting(SETTING_KEYS.lowStockThresholdPercent, String(input.lowStockThresholdPercent), tx);
      if (input.partsLowStockQuantity !== undefined) await setSetting(SETTING_KEYS.partsLowStockQuantity, String(input.partsLowStockQuantity), tx);
      if (input.errorAlertsEnabled !== undefined) await setSetting(SETTING_KEYS.errorAlertsEnabled, input.errorAlertsEnabled ? "true" : "false", tx);
      if (input.dailyDigestEnabled !== undefined) await setSetting(SETTING_KEYS.dailyDigestEnabled, input.dailyDigestEnabled ? "1" : "0", tx);
      if (input.oilMarkupPercent !== undefined) await setSetting(SETTING_KEYS.oilMarkupPercent, String(input.oilMarkupPercent), tx);
      if (input.oilCanisterMarkupPercent !== undefined) await setSetting(SETTING_KEYS.oilCanisterMarkupPercent, String(input.oilCanisterMarkupPercent), tx);
      if (input.oilWholesaleMarkupPercent !== undefined) await setSetting(SETTING_KEYS.oilWholesaleMarkupPercent, String(input.oilWholesaleMarkupPercent), tx);
      await audit("owner", 1, "settings_updated", "settings", 0, input, tx);
    });
    const [settings, channel] = await Promise.all([listSettings(), channelForSettings()]);
    return Response.json({ settings: present(settings, channel) });
  } catch (error) {
    return ownerRouteFailure("owner/settings", request, error, "Настройки не сохранились — прежние значения остались на месте.");
  }
}
