import { getSettingNumber, SETTING_KEYS } from "@/lib/settings.server";
import { getDb } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";
import { listContainers, listWholesaleBuyers, storageMarkups } from "@/lib/storage.server";
import { MAX_CONTAINER_NOMINAL_ML, MIN_CONTAINER_NOMINAL_ML } from "@/lib/owner-inventory";
import { forecastProductStock } from "@/lib/stock-forecast.server";
import { storageValuation } from "@/lib/storage-valuation";
import { ensureOilCatalogSynced } from "@/lib/oil-catalog-sync.server";
import { findLowStockParts, warehousePartsValuation } from "@/lib/warehouse";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Основа склада: тара с ценами, оптовые покупатели, наценки.
 *
 * Раньше сюда же входили каталог на две сотни позиций и продажи дня — и
 * страница висела на «Загружаем склад…» несколько секунд, пока боевая база
 * отвечала на десяток запросов по одному соединению. Каталог нужен только во
 * вкладке «Приход», продажи — во вкладке «Продажи дня»; они грузятся отдельно
 * и только когда открыли.
 *
 * Открыт менеджеру и владельцу: у стойки продают канистры и отпускают опт,
 * владелец смотрит итоги. Механику здесь делать нечего.
 */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const db = getDb();
  try {
    // Каталог из кода дотягивается сам при первом открытии склада после
    // обновления: кнопку «синхронизировать» у владельца никто не помнил.
    await ensureOilCatalogSynced(db);
    // Наценки читаются один раз и передаются в расчёт тары: по одному
    // соединению каждый лишний запрос — это ещё сотня миллисекунд ожидания.
    const markups = await storageMarkups(db);
    const lowPartsThreshold = await getSettingNumber(SETTING_KEYS.partsLowStockQuantity, 1, db).catch(() => 1);
    const [containers, buyers, forecast, parts, lowParts] = await Promise.all([
      listContainers(db, markups),
      listWholesaleBuyers(db),
      // Прогноз «на сколько дней хватит» — подсказка, а не основа склада:
      // без неё страница всё равно открывается.
      forecastProductStock(db).catch((error) => { console.error("[storage] прогноз остатков не посчитался", error); return []; }),
      // Деньги в деталях — для строки «товара на складе»; без них строка
      // покажет только тару.
      warehousePartsValuation(db).catch((error) => { console.error("[storage] стоимость деталей не посчиталась", error); return { costTiyn: 0, retailTiyn: 0, count: 0, missingCost: 0 }; }),
      // Фильтры, которые заканчиваются, — плашкой над вкладками склада.
      findLowStockParts(db, lowPartsThreshold).catch((error) => { console.error("[storage] заканчивающиеся детали не посчитались", error); return []; }),
    ]);
    return Response.json({
      role: session.role,
      containers,
      buyers,
      forecast,
      // На сколько денег товара лежит: по закупке и по ценам продажи.
      valuation: storageValuation(containers, parts),
      markups,
      lowParts: { threshold: lowPartsThreshold, items: lowParts },
      limits: { minimumNominalMl: MIN_CONTAINER_NOMINAL_ML, maximumNominalMl: MAX_CONTAINER_NOMINAL_ML },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[storage] склад не загрузился", error);
    const database = describeDatabaseError(error);
    if (database || error instanceof DatabaseUnavailableError) {
      return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "1" } });
    }
    return Response.json({ error: "Склад сейчас не открывается — попробуйте ещё раз" }, { status: 500 });
  }
}
