import type { CrmDatabase } from "@/lib/database";
import { getDb } from "@/lib/db";
import { findLowStockParts, lowStockPartsText } from "@/lib/warehouse";
import { getSettingNumber, SETTING_KEYS } from "@/lib/settings.server";
import { liveOrderReservation } from "@/lib/stock-reservation";
import { wappiConfigured } from "@/lib/wappi.server";
import { channelLooksConnected, readChannelStatus } from "@/lib/whatsapp-channel.server";
import { undeliveredCounts } from "@/lib/whatsapp-outbox.server";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { assignableMechanicIds } from "@/lib/employees.server";
import { ensureShiftSchema } from "@/lib/mechanic-shifts.server";
import { managerRouteFailure } from "@/app/api/manager/_lib/route-errors";

import { ensureOilMarkupSchema } from "@/lib/oil-markup.server";
import { canisterPacksByProduct, canisterPriceByProduct, loadPricedOilCatalog } from "@/lib/oil-catalog-pricing.server";
import { containerSalePrice } from "@/lib/oil-pricing";
import { storageMarkups } from "@/lib/storage.server";

import { listJobServices } from "@/lib/job-services.server";
import { listJobFluidOptions } from "@/lib/job-fluids.server";
import { recentRecommendations } from "@/lib/job-inspections.server";
import { loadExtraServicePrices } from "@/lib/extra-service-prices.server";

export const runtime = "nodejs";
// Ступенью выше бюджета обращения к базе: сервер должен успеть ответить
// словами раньше, чем платформа оборвёт функцию молча.
export const maxDuration = 30;

/**
 * Каталог масел для стойки: у каждого масла — автобочка, её доступный остаток
 * и счётчики тары.
 *
 * Раньше это был один запрос, где для КАЖДОГО из ~190 масел подзапрос
 * перебирал его тару, а для каждой бочки заново суммировал резервы открытых
 * работ и заказов, плюс ещё три счётчика на масло. На боевой базе загрузка
 * стойки шла 20 секунд и срывалась по таймауту — каталог в «Выбрать масло»
 * оставался пустым («Найдено: 0»). Теперь четыре плоских запроса (масла,
 * живая тара, резервы работ, резервы заказов) и выбор бочки в памяти — по тем
 * же правилам, что назначает приёмка: открытая с самым большим остатком,
 * потом запечатанная по приходу.
 */
async function loadStandProducts(db: CrmDatabase): Promise<Array<Record<string, unknown>>> {
  // Масла и жидкости ГУР. Приём накладной относит к «ГУР» всё, где в названии
  // PSF, CHF или «ГУР», — и «Multi ATF/PSF» пропадал со стойки: залить его в
  // АКПП было нельзя, хотя владелец решил, что лить, выбирает сервис. Порядок
  // списка задаёт стойка — чужой род жидкости уходит в хвост, но выбирается.
  // Антифриз и тормозная сюда не идут: их льют под свои услуги, не в мотор.
  const productSql = (withCategory: boolean) => `SELECT p.id, p.name, p.viscosity, p.approvals, p.price_per_liter_tiyn AS pricePerLiterTiyn,
      p.markup_percent AS markupPercent, p.sale_price_per_liter_tiyn AS manualPriceTiyn
    FROM products p ${withCategory ? "WHERE COALESCE(p.archived, 0) = 0 AND COALESCE(p.category, 'oil') IN ('oil', 'psf')" : ""} ORDER BY p.name`;
  // База без колонок archived/category (миграции ещё не доехали) — каталог
  // всё равно нужен стойке, читаем без них.
  const productRows = await db.prepare(productSql(true)).all<Record<string, unknown>>()
    .catch(async (error: unknown) => {
      console.error("[manager/bootstrap] каталог с категорией не прочитался — без category/archived", error);
      return db.prepare(productSql(false)).all<Record<string, unknown>>();
    });
  const containerRows = await db.prepare(`SELECT id, product_id AS productId, code, status, COALESCE(kind, 'drum') AS kind,
      remaining_ml AS remainingMl, cost_per_liter_tiyn AS costPerLiterTiyn, opened_at AS openedAt
    FROM containers WHERE status IN ('open','sealed')`).all<Record<string, unknown>>();
  const jobReserved = await db.prepare(`SELECT ji.container_id AS containerId, SUM(ji.expected_volume_ml) AS ml
      FROM service_job_items ji JOIN service_jobs sj ON sj.id = ji.job_id
      WHERE sj.status IN ('ready','in_progress') AND ji.actual_volume_ml IS NULL AND ji.container_id IS NOT NULL
      GROUP BY ji.container_id`).all<{ containerId: number; ml: number }>().catch(() => []);
  const orderReserved = await db.prepare(`SELECT o.container_id AS containerId, SUM(o.expected_volume_ml) AS ml
      FROM orders o WHERE o.container_id IS NOT NULL AND ${liveOrderReservation(db)}
      GROUP BY o.container_id`).all<{ containerId: number; ml: number }>().catch(() => []);

  const reserved = new Map<number, number>();
  for (const row of [...jobReserved, ...orderReserved]) {
    reserved.set(Number(row.containerId), (reserved.get(Number(row.containerId)) ?? 0) + Number(row.ml ?? 0));
  }
  type LiveContainer = { id: number; productId: number; code: string; status: string; kind: string; remainingMl: number; costPerLiterTiyn: number; openedAt: number };
  const byProduct = new Map<number, LiveContainer[]>();
  for (const row of containerRows) {
    const openedAt = row.openedAt ? new Date(String(row.openedAt).replace(" ", "T")).getTime() : Number.POSITIVE_INFINITY;
    const container: LiveContainer = {
      id: Number(row.id), productId: Number(row.productId), code: String(row.code ?? ""), status: String(row.status),
      kind: String(row.kind ?? "drum"), remainingMl: Number(row.remainingMl ?? 0), costPerLiterTiyn: Number(row.costPerLiterTiyn ?? 0),
      openedAt: Number.isFinite(openedAt) ? openedAt : Number.POSITIVE_INFINITY,
    };
    const list = byProduct.get(container.productId) ?? [];
    list.push(container);
    byProduct.set(container.productId, list);
  }

  return productRows.map((product) => {
    const live = byProduct.get(Number(product.id)) ?? [];
    const drums = live.filter((container) => container.kind === "drum");
    const available = (container: LiveContainer) => container.remainingMl - (reserved.get(container.id) ?? 0);
    // Та же очередь, что у назначения тары на приёмке.
    const chosen = drums
      .filter((container) => available(container) > 0)
      .sort((left, right) => (left.status === "open" ? 0 : 1) - (right.status === "open" ? 0 : 1)
        || (left.status === "open" ? -left.remainingMl : 0) - (right.status === "open" ? -right.remainingMl : 0)
        || left.openedAt - right.openedAt
        || left.id - right.id)[0];
    return {
      ...product,
      containerCostTiyn: chosen ? chosen.costPerLiterTiyn : null,
      containerId: chosen ? chosen.id : null,
      containerCode: chosen ? chosen.code : null,
      containerStatus: chosen ? chosen.status : null,
      openDrums: drums.filter((container) => container.status === "open" && container.remainingMl > 0).length,
      sealedDrums: drums.filter((container) => container.status === "sealed" && container.remainingMl > 0).length,
      canisters: live.filter((container) => container.kind === "canister" && container.remainingMl > 0).length,
      remainingMl: chosen ? available(chosen) : null,
    };
  });
}

/**
 * Метки шагов последней загрузки стойки: сколько миллисекунд прошло к началу
 * каждого шага. Если загрузка упёрлась в дедлайн базы, по последней метке
 * видно, на каком шаге она встала (/api/maintenance/perf).
 */
const globalForTrace = globalThis as unknown as { nnnBootstrapTrace?: Array<{ step: string; ms: number }> };
export function lastBootstrapTrace() { return globalForTrace.nnnBootstrapTrace ?? []; }

async function handleGet(request: Request) {
  const traceStarted = Date.now();
  const trace: Array<{ step: string; ms: number }> = [];
  globalForTrace.nnnBootstrapTrace = trace;
  const mark = (step: string) => { trace.push({ step, ms: Date.now() - traceStarted }); };
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const db = getDb();
  // Схема смен нужна одному запросу из шести. Её проверка выбрасывает наружу,
  // и сбой на ней уносил всю стойку целиком — список механиков, каталог и
  // очередь, хотя ни к одному из них она отношения не имеет.
  mark("схема смен");
  await ensureShiftSchema(db).catch(() => undefined);
  // Кто сейчас в цехе. Менеджер назначает работу вслепую по списку фамилий, и
  // задание регулярно уходит тому, кто уже ушёл домой: механик его не откроет,
  // масло висит в резерве, машина стоит.
  const onShift = new Set((await db.prepare("SELECT mechanic_id AS mechanicId FROM mechanic_shifts WHERE ended_at IS NULL")
    .all<{ mechanicId: number }>().catch(() => [])).map((row) => Number(row.mechanicId)));
  // Отбор по статусу стоит в условии соединения, а не в COUNT: иначе база
  // сначала соединяла механика со всеми его работами за всю историю и только
  // потом отбрасывала закрытые. Считаем именно j.mechanic_id — COUNT(*) на
  // LEFT JOIN дал бы свободному механику единицу вместо нуля, а по этому числу
  // список сортируется и выбирается механик по умолчанию.
  mark("механики");
  const allMechanics = await (db.prepare(`SELECT e.id, e.name, COUNT(j.mechanic_id) AS activeJobs
    FROM employees e LEFT JOIN service_jobs j ON j.mechanic_id = e.id AND j.status IN ('ready','in_progress')
    WHERE e.role = 'mechanic' AND e.active = 1 GROUP BY e.id ORDER BY activeJobs, e.name`).all() as Promise<Array<{ id: number; name: string; activeJobs: number }>>);
  // Цена клиенту считается от закупки той бочки, из которой и будут лить:
  // партии приходят по разной цене, и наценка должна стоять на живой.
  mark("схема наценок");
  await ensureOilMarkupSchema(db);
  // Автобочка — ТОЛЬКО бочка, в том же порядке, что назначает приёмка: открытая
  // с самым большим остатком, потом запечатанная по приходу. Раньше сюда
  // попадала первая любая тара, и канистра с полки считалась «бочкой на посту»
  // по наценке бочки — цена расходилась со складом.
  //
  // Рядом — статус этой бочки и счётчики остальной тары (открытые и запечатанные
  // бочки, канистры). Стойка показывала одну подпись «нет открытой бочки» и на
  // масло без тары, и на масло с тремя запечатанными бочками на складе:
  // менеджер думал, что запечатанные в подбор не идут, и не предлагал их.
  mark("каталог масел");
  const products = await loadStandProducts(db);
  // Цена литра — из того же расчёта, что у вкладки «Цены» и у проверки при
  // оплате (loadPricedOilCatalog): ценник назначаемой бочки → своя цена масла
  // → наценка. Из канистры — там, где канистры этого масла есть на складе;
  // менеджер видит обе цены и выбирает, откуда лить.
  // Клиент от СТО-партнёра платит за масло по опту (закупка автобочки, 0 % по
  // умолчанию) — стойке нужна и эта цена, чтобы сумма менялась сразу при
  // выборе СТО, а не после ответа сервера.
  mark("цены");
  const done = <T,>(name: string, promise: Promise<T>) => promise.then((value) => { mark(`${name} готово`); return value; });
  const [priced, canisterPrices, workshopCanisterPrices, canisterPacks, markups] = await Promise.all([
    done("цены масел", loadPricedOilCatalog(db)), done("канистры", canisterPriceByProduct(db)), done("канистры опт", canisterPriceByProduct(db, undefined, "workshop")),
    done("фасовки канистр", canisterPacksByProduct(db).catch(() => new Map())),
    done("наценки", storageMarkups(db).catch(() => ({ drum: 30, canister: 40, wholesale: 0 }))),
  ]);
  const pricedById = new Map(priced.map((product) => [product.id, product]));
  const pricedProducts = products.map((row) => {
    const price = pricedById.get(Number(row.id));
    const containerCost = Number(row.containerCostTiyn ?? 0);
    const workshopPricePerLiterTiyn = containerCost > 0
      ? containerSalePrice({ kind: "drum", costPerLiterTiyn: containerCost, catalogPricePerLiterTiyn: Number(row.pricePerLiterTiyn ?? 0), buyer: "workshop", markups }).pricePerLiterTiyn
      : null;
    return {
      workshopPricePerLiterTiyn,
      workshopCanisterPricePerLiterTiyn: workshopCanisterPrices.get(Number(row.id)) ?? null,
      ...row,
      // COUNT(*) у Postgres приходит строкой — стойке нужны числа.
      containerStatus: row.containerStatus === "open" || row.containerStatus === "sealed" ? row.containerStatus : null,
      openDrums: Number(row.openDrums ?? 0),
      sealedDrums: Number(row.sealedDrums ?? 0),
      canisters: Number(row.canisters ?? 0),
      salePricePerLiterTiyn: price?.salePricePerLiterTiyn ?? Number(row.pricePerLiterTiyn ?? 0),
      costPerLiterTiyn: price?.costPerLiterTiyn ?? Number(row.containerCostTiyn ?? 0),
      priceBasis: price?.priceBasis ?? "catalog",
      appliedMarkupPercent: price?.appliedMarkupPercent ?? null,
      /** Цена взята с ценника на бочке — менеджеру видно, что это не наценка. */
      drumContainerPricePerLiterTiyn: price?.drumContainerPricePerLiterTiyn ?? null,
      canisterPricePerLiterTiyn: canisterPrices.get(Number(row.id)) ?? null,
      /** Канистры по фасовкам с ценой литра каждой — список масел показывает цену канистры целиком. */
      canisterPacks: canisterPacks.get(Number(row.id)) ?? [],
    };
  });
  // Незакрытые позиции нужны в очереди: механик мог сделать двигатель и
  // оставить коробку, и менеджеру видно, чего именно ждёт работа.
  //
  // Соединение с механиком внешнее: на приёмке механика могут не выбрать, и
  // работа висит в очереди («Нужен механик»), пока его не назначат. Внутреннее
  // соединение такие работы выбрасывало бы из очереди целиком — менеджер не
  // увидел бы ни простоя, ни того, что машина ждёт.
  mark("очередь");
  const queue = await db.prepare(`SELECT j.id, j.code, j.status, j.payment_id AS paymentId, j.service_scope AS serviceScope, j.created_at AS createdAt,
        j.mechanic_id AS mechanicId, e.name AS mechanicName, v.make, v.model, v.plate, c.name AS customerName,
        (SELECT COUNT(*) FROM service_job_items di WHERE di.job_id = j.id AND di.actual_volume_ml IS NOT NULL) AS doneItems
      FROM service_jobs j LEFT JOIN employees e ON e.id = j.mechanic_id JOIN vehicles v ON v.id = j.vehicle_id
      JOIN customers c ON c.id = j.customer_id WHERE j.status IN ('ready','in_progress') ORDER BY j.created_at`).all() as Array<{ id: number }>;
  const pendingItems = queue.length
    ? await db.prepare(`SELECT ji.id, ji.job_id AS jobId, ji.system, ji.expected_volume_ml AS expectedVolumeMl,
          p.name AS productName, p.viscosity
        FROM service_job_items ji JOIN products p ON p.id = ji.product_id
        WHERE ji.actual_volume_ml IS NULL AND ji.job_id IN (${queue.map(() => "?").join(",")})`)
        .all<{ id: number; jobId: number; system: string; expectedVolumeMl: number; productName: string; viscosity: string }>(...queue.map((job) => job.id))
    : [];
  // Фильтры и работы сверх масла, которые назначил менеджер: в карточке
  // очереди видно, что оплачено, и можно добавить ещё.
  mark("услуги очереди");
  const servicesByJob = await listJobServices(db, queue.map((job) => Number(job.id)));
  const queueWithItems = queue.map((job) => ({
    ...job,
    pendingItems: pendingItems.filter((item) => Number(item.jobId) === Number(job.id))
      .map((item) => ({
        id: Number(item.id), system: String(item.system),
        expectedVolumeMl: Number(item.expectedVolumeMl),
        productName: `${item.productName} ${item.viscosity}`.trim(),
      })),
    extraServices: (servicesByJob.get(Number(job.id)) ?? []).map((service) => ({
      id: service.id, label: service.label, group: service.group,
      partSku: service.partSku, partPriceTiyn: service.partPriceTiyn, paymentId: service.paymentId,
      fluidName: service.fluidName, fluidVolumeMl: service.fluidVolumeMl, fluidPriceTiyn: service.fluidPriceTiyn,
    })),
  }));
  // Антифриз, тормозная, ГУР с полки — под услуги «замена …»: менеджер
  // выбирает жидкость и литры, цена — как на складе.
  mark("жидкости под услуги");
  const fluids = await listJobFluidOptions(db).catch((error) => {
    console.error("[manager/bootstrap] жидкости под услуги не прочитались", error);
    return [];
  });
  mark("логины механиков");
  const configuredIds = new Set(await assignableMechanicIds(db));
  // С 08.10.2026 механика выбирает менеджер, работу закрывают у стойки — логин и
  // телефон механику не нужны. В списке все активные механики; «с входом» —
  // справочно: такой может и сам открыть задание в приложении.
  // На смене — выше в списке: назначение по умолчанию должно попадать в того,
  // кто сейчас стоит у подъёмника.
  const mechanics = allMechanics
    .map((mechanic) => ({ ...mechanic, onShift: onShift.has(Number(mechanic.id)), hasLogin: configuredIds.has(mechanic.id) }))
    .sort((left, right) => Number(right.onShift) - Number(left.onShift) || left.activeJobs - right.activeJobs || left.name.localeCompare(right.name, "ru"));
  const configurationWarnings: string[] = [];
  // Смену считаем по всем активным механикам, а не только по тем, кого можно
  // назначить. Табель открывает смену любому, и механик без пароля попадал в
  // разрыв: в табеле он «на смене», а стойка продолжала писать «ни у кого не
  // открыта смена» — менеджер видел, что кнопка нажата, а сервис это отрицает.
  const onShiftMechanics = allMechanics.filter((mechanic) => onShift.has(Number(mechanic.id)));
  if (!mechanics.length) configurationWarnings.push("Механиков нет — владелец заводит их в своей панели («Команда»)");
  // Фильтр закончился — на приёмке его не предложат, а клиент уже ждёт.
  // Менеджер видит это при открытии стойки и успевает заказать.
  const lowParts = await findLowStockParts(db, await getSettingNumber(SETTING_KEYS.partsLowStockQuantity, 1, db).catch(() => 1)).catch(() => []);
  if (lowParts.length) {
    configurationWarnings.push(`Заканчиваются фильтры (${lowParts.length}): ${lowStockPartsText(lowParts)} — закажите у поставщика. Весь список — «Склад» → «Фильтры и запчасти».`);
  }
  else if (!onShiftMechanics.length) {
    configurationWarnings.push("Ни у кого не открыта смена — откройте её в блоке «Смены механиков» вверху страницы. Пока смены нет, выработка считается по факту закрытых работ, а не по табелю.");
  }
  // Без канала молчат не только подтверждения заказа, но и напоминания о
  // замене, и код восстановления пароля — про это лучше знать заранее, а не
  // в момент, когда клиент не получил сообщение.
  if (!wappiConfigured()) {
    configurationWarnings.push("WhatsApp не подключён: клиентам не уходят подтверждения, напоминания о замене и коды восстановления пароля. Отправляйте ссылку вручную.");
  } else {
    // Ключи на месте — ещё не значит, что сообщения уходят: 25–29.09 телефон
    // сервиса был отвязан, а стойка об этом не знала. Состояние канала — из
    // памяти или базы, без обращения к Wappi; недоставленное — одним COUNT.
    // Это подсказка, а не основа стойки: сбой здесь панель не роняет.
    // По очереди, не Promise.all: на боевой базе одно соединение на инстанс.
    mark("whatsapp");
    const connected = await channelLooksConnected(db).catch(() => true);
    const channel = connected ? null : await readChannelStatus(db).catch(() => null);
    const undelivered = await undeliveredCounts(db).catch(() => null);
    if (!connected) {
      configurationWarnings.push(`WhatsApp не отправляет сообщения: ${channel?.reason || "телефон сервиса отключился от WhatsApp"}. Подтверждения и бланки клиентам — вручную, кнопкой WhatsApp после оформления.`);
    }
    if (undelivered && undelivered.total > 0) {
      configurationWarnings.push(`Не доставлено клиентам в WhatsApp: ${undelivered.total}${undelivered.needsPerson > 0 ? ` (вручную — ${undelivered.needsPerson})` : ""}. Список с кнопками «Отправил» и «Повторить» — в плашке WhatsApp на странице «Склад» или в кабинете владельца.`);
    }
  }
  // Сколько человек в цехе — по табелю, а не по списку назначения: счётчик
  // наверху панели должен показывать то же, что и сам табель.
  // Что механики заметили при осмотре на закрытых за полтора суток работах:
  // менеджер предлагает это клиенту при выдаче или звонком на следующий день.
  // Подсказка, а не основа стойки — без неё панель всё равно открывается.
  mark("рекомендации");
  const recommendations = await recentRecommendations(db).catch((error) => { console.error("[manager/bootstrap] рекомендации не прочитались", error); return []; });
  // Прайс работ сверх масла: приёмка складывает его в сумму сама.
  mark("прайс работ");
  const extraServicePrices = await loadExtraServicePrices(db).catch((error) => { console.error("[manager/bootstrap] прайс работ не прочитался", error); return {} as Record<string, number>; });
  mark("ответ");
  return Response.json({ mechanics, onShiftCount: onShiftMechanics.length, products: pricedProducts, fluids, queue: queueWithItems, configurationWarnings, recommendations, extraServicePrices, markups });
}

export async function GET(request: Request) {
  try {
    return await handleGet(request);
  } catch (error) {
    // Стойка перечитывается при каждом возврате во вкладку. Без этого любая
    // осечка базы уходила голой пятисоткой, а панель молча оставляла на экране
    // прошлое состояние как актуальное.
    return managerRouteFailure("manager/bootstrap", request, error, "Данные стойки не обновились");
  }
}
