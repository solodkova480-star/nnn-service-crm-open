import "server-only";

import type { CrmDatabase } from "@/lib/database";
import { audit } from "@/lib/db";
import { FLUID_VOLUME_HINT, FLUID_VOLUME_MAX_ML, FLUID_VOLUME_MIN_ML, resolveExtraServices, type ExtraService } from "@/lib/extra-services";
import { ensureExtraServicesSchema } from "@/lib/extra-services.server";
import { ensurePaymentRefundsSchema, recordRefund, refundedTiynForPayment } from "@/lib/payment-refunds.server";
import {
  WarehouseInsufficientQuantityError, WarehouseItemNotFoundError, WarehouseUnavailableError,
  adjustWarehouseStock, ensureWarehouseSchema, sellWarehouseStock,
} from "@/lib/warehouse";
import { containerClientPricePerLiter, drawFluid } from "@/lib/fluid-draw.server";
import { PRODUCT_CATEGORY_LABEL, type ProductCategory } from "@/lib/product-category";
import { storageMarkups } from "@/lib/storage.server";

/**
 * Услуги заказа сверх замены масла — фильтры и работы, которые назначает
 * менеджер.
 *
 * Клиент у стойки сказал «только масло», а на посту передумал и попросил ещё
 * фильтр. Раньше такое жило только в голове механика и в его галочках при
 * закрытии — если не забыл. Теперь менеджер добавляет услугу к уже
 * оплаченному заказу, принимает доплату, и с этой секунды услуга стоит в
 * задании механика и в истории клиента. Списки у всех троих читаются из
 * одной таблицы — расходиться им негде.
 *
 * Фильтр — это ещё и деталь. «Замена масляного фильтра» без артикула ничего
 * не списывает и не говорит механику, что ставить. Поэтому к услуге группы
 * «фильтр» можно привязать позицию склада запчастей: в момент оплаты она
 * списывается штукой, её артикул уезжает механику и в бланк клиента, а цена
 * фиксируется на строке — склад потом переоценят, бланк остаться должен.
 *
 * Замена антифриза, тормозной и ГУР — то же самое, но литрами: к услуге
 * привязывается жидкость со склада и объём. Литры списываются из тары в
 * момент оплаты по цепочке, как масло на посту, каждая тара — строкой в
 * журнале склада с ценой литра на этот момент. Снятие услуги до работ
 * возвращает литры в ту же тару.
 *
 * Какую жидкость и сколько лить, решает сервис: товар другой категории и
 * остаток меньше литража — предупреждения (в ответ и в журнал), а не отказ.
 * Раньше оба были JobServiceError, и на приёмке это валило всю транзакцию:
 * 3 л антифриза по книге при 5 л в заказе — и машина с оплаченным маслом не
 * заезжала на пост.
 */

export type JobService = ExtraService & {
  paymentId: number | null;
  addedBy: string;
  createdAt: string;
  /** Деталь со склада, если услуга закрыта конкретной запчастью. */
  warehouseItemId: number | null;
  partSku: string;
  partPriceTiyn: number;
  /** Цена работы в этом заказе (с правкой менеджера) и прайс владельца на тот момент. */
  laborPriceTiyn: number;
  listPriceTiyn: number;
  /** Жидкость со склада под услугой: товар, объём и цена клиенту за весь объём. */
  fluidProductId: number | null;
  fluidName: string;
  fluidVolumeMl: number;
  fluidPriceTiyn: number;
};

/** Услуга → жидкость со склада и объём, который под неё списывается. */
export type JobServiceFluids = Readonly<Record<string, { productId: number; volumeMl: number }>>;

/** Метка движения склада, по которой литры услуги находят и возвращают. */
const fluidMovementTag = (serviceId: string) => `extra:${serviceId}:`;

/**
 * Условие для отчётов по журналу склада: списания под работы плюс возвраты
 * литров услуг (снятие услуги / отмена заказа до работ). Возврат пишется
 * 'adjustment' с job_id и меткой услуги — в Postgres CHECK направления не пускает
 * 'service' с плюсом. SUM(-delta_ml) по этому условию даёт чистый расход:
 * списали 4 л, вернули 4 л — ноль, а не фантомные 4 л в «продано».
 */
export const serviceDrawNetSql = (alias: string) =>
  `(${alias}.type = 'service' OR (${alias}.type = 'adjustment' AND ${alias}.job_id IS NOT NULL AND ${alias}.delta_ml > 0 AND ${alias}.note LIKE 'extra:%'))`;

/** Цена работы для строки заказа: сколько взяли и сколько стоило по прайсу. */
export type JobServicePrices = Readonly<Record<string, { laborTiyn: number; listTiyn: number }>>;

export class JobServiceError extends Error {}

/** Услуга → позиция склада, которой она закрывается. */
export type JobServiceParts = Readonly<Record<string, number>>;

const warehouseAudit = (actor: string) => async (tx: CrmDatabase, itemId: number, action: string, details: Record<string, unknown>) => {
  const [actorType, actorId] = actor.includes(":") ? actor.split(":", 2) : [actor, "1"];
  await audit(actorType, actorId, action, "warehouse_item", itemId, details, tx);
};

/** Услуги по нескольким работам одним запросом — для очереди и заданий. */
export async function listJobServices(db: CrmDatabase, jobIds: number[]): Promise<Map<number, JobService[]>> {
  const result = new Map<number, JobService[]>();
  if (jobIds.length === 0) return result;
  await ensureExtraServicesSchema(db);
  type Row = {
    jobId: number; serviceId: string; label: string; paymentId: number | null; addedBy: string; createdAt: string;
    warehouseItemId: number | null; partSku: string | null; partPriceTiyn: number | null; laborPriceTiyn?: number | null; listPriceTiyn?: number | null;
    fluidProductId?: number | null; fluidName?: string | null; fluidVolumeMl?: number | null; fluidPriceTiyn?: number | null;
  };
  const marks = jobIds.map(() => "?").join(",");
  const rows = await db.prepare(`SELECT x.job_id AS jobId, x.service_id AS serviceId, x.label, x.payment_id AS paymentId,
      x.added_by AS addedBy, x.created_at AS createdAt, x.warehouse_item_id AS warehouseItemId, x.part_sku AS partSku, x.part_price_tiyn AS partPriceTiyn,
      x.labor_price_tiyn AS laborPriceTiyn, x.list_price_tiyn AS listPriceTiyn,
      x.fluid_product_id AS fluidProductId, fp.name AS fluidName, x.fluid_volume_ml AS fluidVolumeMl, x.fluid_price_tiyn AS fluidPriceTiyn
    FROM service_job_extras x LEFT JOIN products fp ON fp.id = x.fluid_product_id WHERE x.job_id IN (${marks})
    ORDER BY x.id`).all<Row>(...jobIds)
    // База без колонок жидкости (миграция 202609160008) или цены работы
    // (202609160002) — читаем без них; без самой таблицы услуг просто нет, а не падает очередь.
    .catch(async () => db.prepare(`SELECT job_id AS jobId, service_id AS serviceId, label, payment_id AS paymentId,
        added_by AS addedBy, created_at AS createdAt, warehouse_item_id AS warehouseItemId, part_sku AS partSku, part_price_tiyn AS partPriceTiyn,
        labor_price_tiyn AS laborPriceTiyn, list_price_tiyn AS listPriceTiyn
      FROM service_job_extras WHERE job_id IN (${marks}) ORDER BY id`).all<Row>(...jobIds)
      .catch(async () => db.prepare(`SELECT job_id AS jobId, service_id AS serviceId, label, payment_id AS paymentId,
          added_by AS addedBy, created_at AS createdAt, warehouse_item_id AS warehouseItemId, part_sku AS partSku, part_price_tiyn AS partPriceTiyn
        FROM service_job_extras WHERE job_id IN (${marks}) ORDER BY id`).all<Row>(...jobIds).catch(() => [] as Row[])));
  for (const row of rows) {
    const jobId = Number(row.jobId);
    const [service] = resolveExtraServices([row.serviceId]);
    const list = result.get(jobId) ?? [];
    list.push({
      id: row.serviceId,
      label: service?.label ?? row.label,
      group: service?.group ?? "service",
      paymentId: row.paymentId === null || row.paymentId === undefined ? null : Number(row.paymentId),
      addedBy: String(row.addedBy ?? ""),
      createdAt: String(row.createdAt ?? ""),
      warehouseItemId: row.warehouseItemId === null || row.warehouseItemId === undefined ? null : Number(row.warehouseItemId),
      partSku: String(row.partSku ?? ""),
      partPriceTiyn: Number(row.partPriceTiyn ?? 0),
      laborPriceTiyn: Number(row.laborPriceTiyn ?? 0),
      listPriceTiyn: Number(row.listPriceTiyn ?? 0),
      fluidProductId: row.fluidProductId === null || row.fluidProductId === undefined ? null : Number(row.fluidProductId),
      fluidName: String(row.fluidName ?? ""),
      fluidVolumeMl: Number(row.fluidVolumeMl ?? 0),
      fluidPriceTiyn: Number(row.fluidPriceTiyn ?? 0),
    });
    result.set(jobId, list);
  }
  return result;
}

/**
 * Записать услуги работе — без дублей: повторно назначенная услуга не
 * превращается в вторую строку. Возвращает то, что действительно добавилось.
 *
 * Деталь списывается тут же, той же транзакцией: нет фильтра на складе —
 * нет и оплаты за него, менеджер увидит отказ до того, как взял деньги.
 */
export async function assignJobServices(
  tx: CrmDatabase,
  input: {
    jobId: number; vehicleId: number; serviceIds: readonly string[]; paymentId?: number | null; addedBy: string;
    parts?: JobServiceParts; jobCode?: string;
    /** Цена работы в заказе и прайс на момент оформления — фиксируются в строке. */
    prices?: JobServicePrices;
    /** Жидкость со склада под услугу: код услуги → товар и объём. */
    fluids?: JobServiceFluids;
    /**
     * Куда сложить предупреждения по жидкостям (чужая категория, недостача по
     * книге). Они не отказ — вызывающий показывает их менеджеру и пишет в журнал.
     */
    warnings?: string[];
  },
): Promise<ExtraService[]> {
  const services = resolveExtraServices(input.serviceIds);
  if (services.length === 0) return [];
  const existing = await tx.prepare("SELECT service_id AS serviceId FROM service_job_extras WHERE job_id = ?")
    .all<{ serviceId: string }>(input.jobId).catch(() => []);
  const present = new Set(existing.map((row) => String(row.serviceId)));
  const added: ExtraService[] = [];
  const parts = input.parts ?? {};
  const fluids = input.fluids ?? {};
  if (Object.keys(parts).length) await ensureWarehouseSchema(tx);
  const markups = Object.keys(fluids).length ? await storageMarkups(tx).catch(() => ({ drum: 30, canister: 40, wholesale: 0 })) : null;
  for (const service of services) {
    if (present.has(service.id)) continue;
    const itemId = Number(parts[service.id] ?? 0);
    // Жидкость — только к услуге, у которой она вообще есть (замена
    // антифриза, тормозной, ГУР), а не к промывке или фильтру: это не выбор
    // сервиса, а запрос без смысла — стойка такого не шлёт. Какой товар лить,
    // решает сервис: категория товара сверяется, но только предупреждением.
    // Списывается тут же литрами по цепочке тары.
    const fluidInput = fluids[service.id];
    let fluid: { productId: number; containerId: number; volumeMl: number; priceTiyn: number } | null = null;
    if (fluidInput && Number(fluidInput.productId) > 0) {
      if (!service.fluidCategory) throw new JobServiceError(`К услуге «${service.label}» жидкость со склада не привязывается`);
      const drawn = await drawServiceFluid(tx, {
        jobId: input.jobId, service, productId: Number(fluidInput.productId), volumeMl: Number(fluidInput.volumeMl), markups: markups!,
      });
      input.warnings?.push(...drawn.warnings);
      fluid = drawn;
    }
    let part: { id: number; sku: string; salePriceTiyn: number } | null = null;
    if (itemId > 0) {
      // Деталь — только к фильтру: у «промывки двигателя» запчасти нет.
      if (service.group !== "filter") throw new JobServiceError(`К услуге «${service.label}» деталь со склада не привязывается`);
      try {
        const sold = await sellWarehouseStock(tx, itemId, 1, input.jobCode ?? `job:${input.jobId}`,
          `${service.label} по работе`, warehouseAudit(input.addedBy));
        part = { id: sold.id, sku: sold.sku, salePriceTiyn: Number(sold.salePriceTiyn) };
      } catch (error) {
        if (error instanceof WarehouseInsufficientQuantityError) throw new JobServiceError("Этого фильтра на складе не осталось — выберите другой артикул или оформите без списания");
        if (error instanceof WarehouseUnavailableError) throw new JobServiceError("Эта позиция склада снята с продажи — выберите другую");
        if (error instanceof WarehouseItemNotFoundError) throw new JobServiceError("Такой позиции на складе запчастей нет");
        throw error;
      }
    }
    const price = input.prices?.[service.id];
    const laborTiyn = Math.max(0, Math.round(Number(price?.laborTiyn ?? 0)));
    const listTiyn = Math.max(0, Math.round(Number(price?.listTiyn ?? 0)));
    if (fluid) {
      // Литры уже списаны в этой транзакции — строка обязана записаться со
      // всеми колонками; на базе без миграции 0008 транзакция откатится целиком,
      // и списания не будет. Резервный INSERT без жидкости потерял бы литры.
      await tx.prepare(`INSERT INTO service_job_extras (job_id, vehicle_id, service_id, label, payment_id, added_by, warehouse_item_id, part_sku, part_price_tiyn, labor_price_tiyn, list_price_tiyn,
          fluid_product_id, fluid_container_id, fluid_volume_ml, fluid_price_tiyn)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.jobId, input.vehicleId, service.id, service.label, input.paymentId ?? null, input.addedBy,
          null, "", 0, laborTiyn, listTiyn, fluid.productId, fluid.containerId, fluid.volumeMl, fluid.priceTiyn);
      added.push(service);
      continue;
    }
    await tx.prepare(`INSERT INTO service_job_extras (job_id, vehicle_id, service_id, label, payment_id, added_by, warehouse_item_id, part_sku, part_price_tiyn, labor_price_tiyn, list_price_tiyn)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.jobId, input.vehicleId, service.id, service.label, input.paymentId ?? null, input.addedBy,
        part?.id ?? null, part?.sku ?? "", part?.salePriceTiyn ?? 0, laborTiyn, listTiyn)
      // База без колонок цены работы — пишем строку без них, услуга важнее снимка цены.
      .catch(() => tx.prepare(`INSERT INTO service_job_extras (job_id, vehicle_id, service_id, label, payment_id, added_by, warehouse_item_id, part_sku, part_price_tiyn)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.jobId, input.vehicleId, service.id, service.label, input.paymentId ?? null, input.addedBy,
          part?.id ?? null, part?.sku ?? "", part?.salePriceTiyn ?? 0));
    added.push(service);
  }
  return added;
}

/**
 * Списать жидкость под услугу из тары склада — в момент оплаты, как фильтр.
 *
 * Тара — как в цепочке списания масла: сначала початая с меньшим остатком
 * (дочистить канистру), потом запечатанная по приходу; не хватило — добор из
 * следующей той же жидкости (drawFluid). Каждая тара — строкой в журнале
 * склада с ценой литра на этот момент; цена клиенту за весь объём — в строке
 * услуги, чтобы возврат и отчёт не зависели от сегодняшней наценки.
 *
 * Отказ здесь один — тары этого товара на складе нет вовсе: списывать не из
 * чего (менеджер оформляет услугу без списания). Всё остальное — предупреждения:
 *  - товар не той категории (масло под «замену антифриза») — выбор сервиса;
 *  - свободного остатка меньше литража — списывается свободное, недостача
 *    пишется в журнал на последней строке списания и уходит в ответ.
 *    Книга часто просто отстала от прихода, и разворачивать из-за неё клиента
 *    с оплатой в руках нельзя — так же ведёт себя масло на приёмке.
 */
async function drawServiceFluid(
  tx: CrmDatabase,
  input: { jobId: number; service: ExtraService; productId: number; volumeMl: number; markups: { drum: number; canister: number; wholesale: number } },
): Promise<{ productId: number; containerId: number; volumeMl: number; priceTiyn: number; warnings: string[] }> {
  const { service, productId, volumeMl } = input;
  // Граница — только от мусора (ноль, дробь, больше бочки): это сломанный
  // запрос, а не выбор сервиса. Тот же текст, что у zod-схем роутов.
  if (!Number.isInteger(volumeMl) || volumeMl < FLUID_VOLUME_MIN_ML || volumeMl > FLUID_VOLUME_MAX_ML) {
    throw new JobServiceError(`«${service.label}»: ${FLUID_VOLUME_HINT}`);
  }
  const warnings: string[] = [];
  const liters = (ml: number) => (Math.max(0, ml) / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 });
  const product = await tx.prepare("SELECT id, name, viscosity, COALESCE(category, 'oil') AS category FROM products WHERE id = ?")
    .get<{ id: number; name: string; viscosity: string; category: string }>(productId)
    // База без колонки категории — товар есть, категория неизвестна: сверять не с чем.
    .catch(() => tx.prepare("SELECT id, name, viscosity, 'unknown' AS category FROM products WHERE id = ?")
      .get<{ id: number; name: string; viscosity: string; category: string }>(productId));
  if (!product) throw new JobServiceError(`«${service.label}»: такой жидкости в каталоге нет`);
  // Категория — справка, а не условие: владелец решил, что лить, выбирает
  // сервис. Расхождение видно менеджеру сразу и остаётся в журнале тары.
  let categoryNote = "";
  if (product.category !== "unknown" && product.category !== service.fluidCategory) {
    const expected = PRODUCT_CATEGORY_LABEL[service.fluidCategory as ProductCategory] ?? service.fluidCategory ?? "";
    const actual = PRODUCT_CATEGORY_LABEL[product.category as ProductCategory] ?? product.category;
    categoryNote = `категория товара «${actual}», у услуги — «${expected}»`;
    warnings.push(`«${service.label}»: «${product.name}» — это ${actual.toLowerCase()}, а не «${expected}»; списано по выбору сервиса`);
  }
  // Сначала бочки: на посту льют из бочек, канистры стоят на полке на продажу.
  // drawFluid держится вида назначенной тары, и без этого ключа початая канистра
  // с меньшим остатком тянула за собой вскрытие запечатанных канистр при открытой
  // бочке того же товара. Канистры — когда бочек нет или не хватает (доберёт сам).
  const preferred = await tx.prepare(`SELECT id FROM containers WHERE product_id = ? AND status IN ('open', 'sealed')
      ORDER BY CASE WHEN COALESCE(kind, 'drum') = 'drum' THEN 0 ELSE 1 END,
        CASE status WHEN 'open' THEN 0 ELSE 1 END, CASE status WHEN 'open' THEN remaining_ml ELSE id END, opened_at, id LIMIT 1`)
    .get<{ id: number }>(productId);
  // Единственный отказ: ни одной бочки или канистры этого товара — списывать
  // не из чего, и привязать строку услуги не к чему.
  if (!preferred) throw new JobServiceError(`«${product.name}» на складе нет — примите приход или оформите услугу без списания`);
  // Нехватка — не отказ: списываем свободное, остальное — недостача. Чужой
  // резерв не трогаем: жидкость ещё не залита, а канистра под заказом клиента
  // должна остаться за ним (shortfallFromReserved: false).
  const draws = await drawFluid(tx, {
    productId, preferredContainerId: Number(preferred.id), volumeMl, itemId: 0,
    allowShortfall: true, shortfallFromReserved: false,
  });
  const drawnMl = draws.reduce((sum, draw) => sum + draw.volumeMl, 0);
  const shortfallMl = volumeMl - drawnMl;
  const shortfallNote = shortfallMl > 0 ? `недостача ${shortfallMl} мл: нужно ${volumeMl} мл, свободно было ${drawnMl} мл` : "";
  if (shortfallMl > 0) {
    warnings.push(`«${service.label}»: свободно «${product.name}» по книге ${liters(drawnMl)} л, нужно ${liters(volumeMl)} л — списано ${liters(drawnMl)} л, недостача ${liters(shortfallMl)} л записана в журнал. Проверьте остаток и приход.`);
  }
  let priceTiyn = 0;
  let lastPricePerLiterTiyn = 0;
  for (const [index, draw] of draws.entries()) {
    const pricePerLiterTiyn = await containerClientPricePerLiter(tx, draw.containerId, input.markups);
    lastPricePerLiterTiyn = pricePerLiterTiyn;
    priceTiyn += Math.round(draw.volumeMl * pricePerLiterTiyn / 1000);
    // Метка услуги — первой: по ней returnServiceFluid находит литры. Недостача —
    // на последней строке списания, как у масла при закрытии работы: по журналу
    // тары видно, где книга разошлась с цехом.
    const note = [
      `${fluidMovementTag(service.id)} ${service.label} — ${product.name}`,
      draws.length > 1 ? `долив из ${draws.length} тар` : "",
      categoryNote,
      index === draws.length - 1 ? shortfallNote : "",
    ].filter(Boolean).join(" · ");
    await tx.prepare(`INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn)
      VALUES (?, ?, 'service', ?, ?, ?, ?)`)
      .run(draw.containerId, input.jobId, -draw.volumeMl, draw.balanceMl, note.slice(0, 300),
        pricePerLiterTiyn > 0 ? pricePerLiterTiyn : null);
  }
  // Недостача по книге не делает жидкость бесплатной: стойка взяла с клиента
  // за весь объём (литры × цена литра), и возврат при отмене считает сделанное
  // по этой строке. Литры сверх списанного — по цене той же тары. В отчёт по
  // марже они не попадают: он читает журнал склада, а там только списанное.
  if (shortfallMl > 0) {
    const shortfallPricePerLiterTiyn = draws.length
      ? lastPricePerLiterTiyn
      : await containerClientPricePerLiter(tx, Number(preferred.id), input.markups);
    priceTiyn += Math.round(shortfallMl * shortfallPricePerLiterTiyn / 1000);
  }
  return { productId, containerId: Number(draws[0]?.containerId ?? preferred.id), volumeMl, priceTiyn, warnings };
}

/**
 * Вернуть литры услуги в тару: услугу сняли до работ или заказ отменили.
 *
 * Считает долг по каждой таре — списано под этой услугой минус уже возвращено —
 * и возвращает разницу корректировкой с причиной. Сверять «была ли уже
 * корректировка с таким объёмом» нельзя: услугу могли снять, добавить снова тем
 * же объёмом из той же тары и снять ещё раз — второй возврат терялся бы. Цена
 * литра в строке возврата — та же, что у списания: отчёт по марже вычитает
 * возврат по ней, а не по сегодняшней наценке. Возвращает, сколько мл вернулось.
 */
export async function returnServiceFluid(tx: CrmDatabase, input: { jobId: number; serviceId: string; note: string }): Promise<number> {
  const balances = await tx.prepare(`SELECT container_id AS containerId,
        SUM(CASE WHEN type = 'service' AND delta_ml < 0 THEN -delta_ml ELSE 0 END) AS drawnMl,
        SUM(CASE WHEN type = 'adjustment' AND delta_ml > 0 THEN delta_ml ELSE 0 END) AS returnedMl,
        MAX(CASE WHEN type = 'service' THEN sale_price_per_liter_tiyn END) AS pricePerLiterTiyn
      FROM stock_movements WHERE job_id = ? AND type IN ('service', 'adjustment') AND note LIKE ?
      GROUP BY container_id ORDER BY MIN(id)`)
    .all<{ containerId: number; drawnMl: number; returnedMl: number; pricePerLiterTiyn: number | null }>(input.jobId, `${fluidMovementTag(input.serviceId)}%`)
    .catch(() => []);
  let returnedMl = 0;
  for (const balance of balances) {
    const volumeMl = Number(balance.drawnMl ?? 0) - Number(balance.returnedMl ?? 0);
    if (volumeMl <= 0) continue;
    // Не выше номинала: тару после списания могли дополнить, и возврат сверх
    // объёма роняет CHECK на бою — а с ним и снятие услуги целиком. В журнал
    // движений идёт то, что реально вернулось, иначе он расходится с остатком.
    const before = await tx.prepare("SELECT remaining_ml AS remaining, nominal_ml AS nominal FROM containers WHERE id = ?")
      .get<{ remaining: number; nominal: number }>(Number(balance.containerId));
    if (!before) continue;
    const returnableMl = Math.max(0, Math.min(volumeMl, Number(before.nominal) - Number(before.remaining)));
    if (returnableMl <= 0) continue;
    const updated = await tx.prepare(`UPDATE containers
        SET remaining_ml = remaining_ml + ?, status = CASE WHEN status = 'empty' THEN 'open' ELSE status END
        WHERE id = ? RETURNING remaining_ml AS balance`)
      .get<{ balance: number }>(returnableMl, Number(balance.containerId));
    if (!updated) continue;
    await tx.prepare(`INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn)
        VALUES (?, ?, 'adjustment', ?, ?, ?, ?)`)
      .run(Number(balance.containerId), input.jobId, volumeMl, Number(updated.balance), `${fluidMovementTag(input.serviceId)} ${input.note}`.slice(0, 300),
        balance.pricePerLiterTiyn === null || balance.pricePerLiterTiyn === undefined ? null : Number(balance.pricePerLiterTiyn));
    returnedMl += volumeMl;
  }
  return returnedMl;
}

export type AddServicesInput = {
  jobId: number;
  serviceIds: string[];
  /** Доплата за добавленное, тенге. Ноль — услуга входит в уже принятую сумму. */
  amountKzt: number;
  paymentMethod: "kaspi" | "transfer" | "cash" | "card";
  reference: string;
  /** Фильтры со склада под услуги: код услуги → позиция склада. */
  parts?: JobServiceParts;
  /** Цена работы в заказе и прайс на момент — фиксируются в строке услуги. */
  prices?: JobServicePrices;
  /** Жидкость со склада под услугу: код услуги → товар и объём. */
  fluids?: JobServiceFluids;
};

export type AddServicesResult = {
  jobCode: string;
  status: string;
  customerId: number;
  vehicleId: number;
  added: ExtraService[];
  paymentId: number | null;
  services: JobService[];
  /** Что принято без отказа: жидкость чужой категории, недостача по книге. */
  warnings: string[];
};

/**
 * Клиент попросил ещё одну работу после оплаты. Менеджер добавляет её к
 * заказу и принимает доплату, если она есть, — одной транзакцией.
 *
 * Отменённой работе ничего не добавляется. Закрытой — можно: механик
 * докручивает фильтр после «завершено», и услуга должна попасть в историю
 * клиента, а не остаться устной договорённостью.
 */
export async function addServicesToJob(db: CrmDatabase, input: AddServicesInput, addedBy: string): Promise<AddServicesResult> {
  await ensureExtraServicesSchema(db);
  return db.transaction(async (tx) => {
    // Заказ под блокировкой: двойной клик «Добавить» шёл двумя транзакциями,
    // обе видели заказ без услуги — и получались две доплаты и два списания
    // фильтра. Вторая теперь ждёт первую, видит услугу и отказывает без платежа.
    const job = await tx.prepare(`SELECT id, code, status, customer_id AS customerId, vehicle_id AS vehicleId
      FROM service_jobs WHERE id = ? FOR UPDATE`).get<{ id: number; code: string; status: string; customerId: number; vehicleId: number }>(input.jobId);
    if (!job) throw new JobServiceError("Такой работы нет");
    if (job.status === "cancelled") throw new JobServiceError("Работа отменена — добавлять в неё услуги нельзя, оформите новую");

    const services = resolveExtraServices(input.serviceIds);
    if (services.length === 0) throw new JobServiceError("Выберите хотя бы одну услугу из списка");
    // Платёж — только под то, чего в заказе ещё нет.
    const present = new Set((await tx.prepare("SELECT service_id AS serviceId FROM service_job_extras WHERE job_id = ?")
      .all<{ serviceId: string }>(Number(job.id)).catch(() => [])).map((row) => String(row.serviceId)));
    if (services.every((service) => present.has(service.id))) throw new JobServiceError("Эти услуги уже есть в заказе");

    let paymentId: number | null = null;
    if (input.amountKzt > 0) {
      const inserted = await tx.prepare(`INSERT INTO manager_payments
        (customer_id, manager_id, amount_tiyn, method, payment_method, status, reference)
        VALUES (?, 1, ?, ?, ?, 'confirmed', ?)`)
        .run(Number(job.customerId), Math.round(input.amountKzt * 100), input.paymentMethod, input.paymentMethod,
          input.reference || `Доплата по ${job.code}: ${services.map((service) => service.label).join(", ")}`);
      paymentId = Number(inserted.lastInsertRowid);
    }

    const warnings: string[] = [];
    const added = await assignJobServices(tx, {
      jobId: Number(job.id), vehicleId: Number(job.vehicleId), serviceIds: services.map((service) => service.id),
      paymentId, addedBy, parts: input.parts, jobCode: job.code, prices: input.prices, fluids: input.fluids, warnings,
    });
    if (added.length === 0 && paymentId === null) {
      throw new JobServiceError("Эти услуги уже есть в заказе");
    }

    const all = await listJobServices(tx, [Number(job.id)]);
    return {
      jobCode: job.code,
      status: job.status,
      customerId: Number(job.customerId),
      vehicleId: Number(job.vehicleId),
      added,
      paymentId,
      services: all.get(Number(job.id)) ?? [],
      warnings,
    };
  });
}

export type RemoveServiceResult = {
  jobCode: string;
  removed: JobService;
  /** Деталь вернулась на склад. */
  partReturned: boolean;
  /** Литры жидкости, вернувшиеся в тару. */
  fluidReturnedMl: number;
  /**
   * Доплата, которая держалась только на этой услуге: сколько отдать клиенту.
   * Возврат уже записан (refundId) — второй раз через «Возврат денег» его не
   * оформлять. Имя поля прежнее: по нему стойка пишет «верните клиенту».
   */
  cancelledPaymentKzt: number;
  /** Строка возврата, записанная вместе со снятием услуги; null — возвращать нечего. */
  refundId: number | null;
  services: JobService[];
};

/**
 * Снять услугу с работы: отметили лишнее или клиент передумал до поста.
 *
 * Деталь возвращается на склад корректировкой с ссылкой на работу — по
 * движениям видно, что фильтр не пропал, а вернулся. Доплата, принятая под
 * эту услугу и только под неё, возвращается клиенту строкой возврата в ту же
 * транзакцию. Доплата на несколько услуг разом остаётся — что из неё вернуть,
 * решает человек, не таблица.
 */
export async function removeServiceFromJob(
  db: CrmDatabase,
  input: { jobId: number; serviceId: string },
  actor: string,
): Promise<RemoveServiceResult> {
  await ensureExtraServicesSchema(db);
  // Таблица возвратов заводится на лету — до транзакции: DDL внутри чужой
  // транзакции на Postgres встаёт намертво.
  await ensurePaymentRefundsSchema(db);
  return db.transaction(async (tx) => {
    const job = await tx.prepare("SELECT id, code, status, customer_id AS customerId, payment_id AS paymentId FROM service_jobs WHERE id = ? FOR UPDATE")
      .get<{ id: number; code: string; status: string; customerId: number; paymentId: number | null }>(input.jobId);
    if (!job) throw new JobServiceError("Такой работы нет");
    // С закрытой работы услугу не снимают: фильтр уже стоит на машине, и
    // «возврат на полку» рисовал бы на складе деталь, которой там нет. Деньги
    // за несделанное возвращаются через «Возврат», история — остаётся.
    if (job.status === "completed") throw new JobServiceError("Работа уже закрыта — услугу не снять. Если её не делали, оформите возврат денег через «Возврат»");
    const services = (await listJobServices(tx, [Number(job.id)])).get(Number(job.id)) ?? [];
    const removed = services.find((service) => service.id === input.serviceId);
    if (!removed) throw new JobServiceError("Такой услуги в заказе нет");

    await tx.prepare("DELETE FROM service_job_extras WHERE job_id = ? AND service_id = ?").run(Number(job.id), input.serviceId);

    let partReturned = false;
    if (removed.warehouseItemId) {
      await ensureWarehouseSchema(tx);
      await adjustWarehouseStock(tx, removed.warehouseItemId, 1, job.code,
        `Возврат на склад: «${removed.label}» снята с работы ${job.code}`, warehouseAudit(actor))
        .then(() => { partReturned = true; })
        // Позицию могли удалить со склада — услуга всё равно снимается.
        .catch((error) => { if (!(error instanceof WarehouseItemNotFoundError)) throw error; });
    }

    // Литры антифриза/тормозной, списанные при оплате, — назад в ту же тару.
    const fluidReturnedMl = removed.fluidVolumeMl > 0
      ? await returnServiceFluid(tx, { jobId: Number(job.id), serviceId: removed.id, note: `Возврат в тару: «${removed.label}» снята с работы ${job.code}` })
      : 0;

    let cancelledPaymentKzt = 0;
    let refundId: number | null = null;
    // Основной платёж приёмки покрывает масло и весь заказ — его не трогаем:
    // сумму заказа правят «Исправить сумму» / «Возврат». Возвращается только
    // доплата, принятая на посту под эту услугу и только под неё.
    //
    // Раньше такая доплата уходила в «отменена» — касса дня, когда её приняли,
    // худела задним числом, а у платежа не оставалось остатка к возврату.
    // Менеджер потом жал «Возврат денег», сумма раскладывалась на основной
    // платёж, и касса уменьшалась второй раз. Теперь платёж остаётся принятым
    // (деньги в тот день действительно приняли), а возврат ложится отдельной
    // строкой в день снятия услуги — как любой другой возврат.
    const mainPaymentId = job.paymentId === null || job.paymentId === undefined ? null : Number(job.paymentId);
    if (removed.paymentId && removed.paymentId !== mainPaymentId) {
      const shared = services.filter((service) => service.paymentId === removed.paymentId && service.id !== removed.id);
      if (shared.length === 0) {
        const payment = await tx.prepare("SELECT amount_tiyn AS amountTiyn FROM manager_payments WHERE id = ? AND status = 'confirmed'")
          .get<{ amountTiyn: number }>(removed.paymentId);
        // Возвращаем невозвращённый остаток: часть доплаты могли уже отдать
        // «Возвратом» — второй раз её не выдаём.
        const leftTiyn = payment ? Number(payment.amountTiyn) - await refundedTiynForPayment(tx, removed.paymentId) : 0;
        if (leftTiyn > 0) {
          const separator = actor.indexOf(":");
          const refund = await recordRefund(tx, {
            paymentId: removed.paymentId, jobId: Number(job.id), customerId: Number(job.customerId), amountTiyn: leftTiyn,
            reason: `Снята услуга «${removed.label}» с работы ${job.code}`.slice(0, 300),
            actor: separator > 0 ? { actorType: actor.slice(0, separator), actorId: actor.slice(separator + 1) } : { actorType: actor || "manager", actorId: 1 },
            jobCode: job.code,
          });
          refundId = refund.id;
          cancelledPaymentKzt = Math.round(refund.amountTiyn / 100);
        }
      }
    }

    const rest = (await listJobServices(tx, [Number(job.id)])).get(Number(job.id)) ?? [];
    return { jobCode: job.code, removed, partReturned, fluidReturnedMl, cancelledPaymentKzt, refundId, services: rest };
  });
}
