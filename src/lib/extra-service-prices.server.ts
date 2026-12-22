import "server-only";

import { audit } from "@/lib/db";
import type { CrmDatabase } from "@/lib/database";
import { EXTRA_SERVICES } from "./extra-services.ts";
import { getSettings, setSettings } from "./settings.server.ts";

/**
 * Прайс работ сверх масла: сколько стоит замена фильтра, антифриза, промывка.
 *
 * До этого у галочек в приёмке цены не было: менеджер помнил прайс наизусть
 * и прибавлял к сумме руками, а у двух менеджеров выходили две разные цены на
 * одну и ту же работу. Теперь цену задаёт владелец один раз, приёмка
 * складывает её в сумму сама, а менеджер при нужде правит цену для конкретного
 * заказа на месте — это видно в сумме, а прайс остаётся прежним.
 *
 * Цена работы — без детали: фильтр со склада считается по своей цене продажи
 * отдельно. Ноль — цена не задана, в сумму не попадает.
 */

const PREFIX = "extra_service_price:";

export type ExtraServicePrices = Record<string, number>;

export async function loadExtraServicePrices(db: CrmDatabase): Promise<ExtraServicePrices> {
  const keys = EXTRA_SERVICES.map((service) => `${PREFIX}${service.id}`);
  const stored = await getSettings(keys, db);
  const prices: ExtraServicePrices = {};
  for (const service of EXTRA_SERVICES) {
    const raw = Number(stored.get(`${PREFIX}${service.id}`) ?? 0);
    prices[service.id] = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }
  return prices;
}

/** Сохранить прайс целиком: неизвестные услуги отбрасываются, отрицательное — ноль. */
export async function saveExtraServicePrices(
  db: CrmDatabase,
  input: Record<string, number>,
  actor: { actorType: string; actorId: string | number },
): Promise<ExtraServicePrices> {
  const entries = EXTRA_SERVICES
    .filter((service) => Object.prototype.hasOwnProperty.call(input, service.id))
    .map((service) => {
      const tiyn = Math.max(0, Math.round(Number(input[service.id]) || 0));
      return { key: `${PREFIX}${service.id}`, value: String(tiyn) };
    });
  if (entries.length) {
    await setSettings(entries, db);
    await audit(String(actor.actorType), actor.actorId, "extra_service_prices_updated", "settings", 0,
      Object.fromEntries(entries.map((entry) => [entry.key.slice(PREFIX.length), Number(entry.value)])), db);
  }
  return loadExtraServicePrices(db);
}
