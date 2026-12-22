import { lookupVehicleCached } from "@/lib/vehicle-lookup-cache.server";
import { getDb } from "@/lib/db";
import { matchCatalogOils, type CatalogOilProduct } from "@/lib/oil-catalog-match";
import { enrichWithUnitedOil } from "@/lib/united-oil-datasheets";
import { adviseForSpecifications, highMileageSpecifications } from "@/lib/high-mileage-advisor";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { detectPowertrain } from "@/lib/powertrain";
import { z } from "zod";

import { normalizeDisplacementCc } from "@/lib/engine-displacement";
import { withDeadline } from "@/lib/deadline";
import { reportRouteError } from "@/lib/error-monitor.server";
import { rateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
/**
 * Потолок времени боевой функции. Веер каталогов на холодном запуске занимает
 * около десяти секунд даже при полном отсутствии сетевых ошибок, а из
 * американского региона Vercel до немецких и японских каталогов дальше, чем с
 * рабочего места в Казахстане. Тридцати секунд не хватало, и менеджер получал
 * пустые фильтры при живых источниках.
 */
export const maxDuration = 45;

const schema = z.object({
  vin: z.string().trim().toUpperCase().min(6).max(20).regex(/^[A-Z0-9-]+$/, "VIN/FRAME содержит недопустимые символы"),
  make: z.string().trim().max(60).optional(),
  model: z.string().trim().max(80).optional(),
  year: z.union([z.string().trim().max(4), z.number().int()]).optional(),
  // Объём приводится к кубическим сантиметрам прямо на входе: «2.4» и «1,5 л»
  // менеджер пишет по привычке, а необработанными они уезжали в каталоги и
  // не совпадали ни с одной модификацией — подбор возвращался без фильтров.
  engineDisplacementCc: z.preprocess(
    (value) => normalizeDisplacementCc(value as string | number | null | undefined) ?? undefined,
    z.number().int().min(100).max(20_000).optional(),
  ),
  enginePowerKw: z.preprocess(
    (value) => {
      const power = Math.round(Number(String(value ?? "").replace(",", ".").replace(/[^\d.]/g, "")));
      return Number.isFinite(power) && power > 0 ? power : undefined;
    },
    z.number().int().min(1).max(2_000).optional(),
  ),
  engineCode: z.string().trim().max(60).optional(),
  bodyCode: z.string().trim().max(60).optional(),
  trim: z.string().trim().max(120).optional(),
  series: z.string().trim().max(120).optional(),
  driveType: z.string().trim().max(80).optional(),
  fuelType: z.enum(["gasoline", "diesel"]).optional(),
  mileageKm: z.number().int().min(0).max(5_000_000).optional(),
});

export async function POST(request: Request) {
  const routeStartedAt = Date.now();
  // A lookup can fan out to licensed providers. Keep it behind the staff
  // session so a public bot cannot exhaust provider quotas.
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  // Единственные два платных маршрута сервиса: когда каталоги молчат, подбор
  // уходит в оплачиваемую модель, и ответ на несуществующую машину не
  // кэшируется — каждый такой запрос стоит денег. Сессия сотрудника одна на
  // точку и живёт двенадцать часов, поэтому цикл из браузера мог бы жечь
  // баланс без остановки. Потолок общий на оба маршрута и нарочно щедрый:
  // смена с приёмкой по нескольку подборов на машину в него не упирается, а
  // бесконечный цикл упирается сразу. Стоит после проверки сессии, чтобы
  // чужие неавторизованные запросы не съедали окно у своих.
  const throttled = rateLimitResponse(request, "vehicle-lookup", 120, 15 * 60_000);
  if (throttled) return throttled;
  try {
    const body = schema.safeParse(await request.json());
    if (!body.success) return Response.json({ error: body.error.issues[0]?.message ?? "Некорректный VIN" }, { status: 400 });
    const result = await lookupVehicleCached(body.data.vin, {
      make: body.data.make,
      model: body.data.model,
      year: body.data.year === undefined ? undefined : String(body.data.year),
      engineDisplacementCc: body.data.engineDisplacementCc === undefined ? undefined : String(body.data.engineDisplacementCc),
      enginePowerKw: body.data.enginePowerKw === undefined ? undefined : String(body.data.enginePowerKw),
      engineCode: body.data.engineCode,
      bodyCode: body.data.bodyCode,
      trim: body.data.trim,
      series: body.data.series,
      driveType: body.data.driveType,
      fuelType: body.data.fuelType,
    });
    const foundFilters = Object.values(result.serviceFilters).some((items) => items.length > 0);
    if (result.applications.length === 0 && !result.vehicle && result.oilSpecifications.length === 0 && !foundFilters) {
      return Response.json({ ...result, error: "Автомобиль не найден в открытых источниках" }, { status: 404 });
    }
    // Электромобиль по VIN: NHTSA отдаёт тип топлива «Electric» — масло и
    // фильтры двигателя убираются, остаётся салонный фильтр.
    const powertrain = detectPowertrain({
      make: result.vehicle?.make || body.data.make,
      model: result.vehicle?.model || body.data.model,
      trim: result.vehicle?.trim || body.data.trim,
      fuelType: result.vehicle?.fuelType || body.data.fuelType,
      engineDisplacementCc: result.vehicle?.engineDisplacementCc || body.data.engineDisplacementCc,
      engineCode: body.data.engineCode,
    });
    if (powertrain.powertrain === "electric") {
      result.oilSpecifications = [];
      result.serviceFilters = { oil: [], air: [], fuel: [], cabin: result.serviceFilters.cabin, transmission: [] };
      result.serviceFilterNotes = {
        ...(result.serviceFilterNotes ?? { oil: [], air: [], fuel: [], cabin: [], transmission: [] }),
        oil: ["Электромобиль: моторного масла и масляного фильтра нет по конструкции"],
        air: ["Электромобиль: воздушного фильтра двигателя нет по конструкции"],
        transmission: ["Электромобиль: фильтра АКПП нет по конструкции; масло редуктора — по регламенту дилера"],
      };
    }
    // Машина, её жидкости и фильтры уже найдены. Дальше идёт наш собственный
    // склад и советник по пробегу — отдельным участком: раньше их отказ уходил
    // в общий catch и отвечал «не удалось выполнить VIN-подбор» с кодом шлюза,
    // то есть менеджер за стойкой грешил на внешние каталоги и вводил VIN по
    // второму кругу, хотя подбор был готов, а не отвечала своя же база.
    let catalogMatches: ReturnType<typeof matchCatalogOils> = [];
    let highMileageAdvice: ReturnType<typeof adviseForSpecifications> = [];
    let highMileageMatches: ReturnType<typeof matchCatalogOils> = [];
    let catalogWarning = "";
    try {
      // Склад ждём не дольше, чем осталось до потолка маршрута (45 с, две
      // секунды на ответ): подбор готов, и залипшее соединение с базой не
      // должно превратить его в 504.
      const warehouse = await withDeadline(getDb().prepare(`SELECT id, name, viscosity, approvals,
        price_per_liter_tiyn AS pricePerLiterTiyn FROM products ORDER BY name`).all() as Promise<CatalogOilProduct[]>,
      Math.max(1_500, Math.min(8_000, 43_000 - (Date.now() - routeStartedAt))), "Склад");
      // Допуски в прайсе поставщика записаны кратко, а подбор сверяет именно их:
      // только допуск доказывает, что канистра со склада подходит машине, а не
      // просто совпала по вязкости. Дополняем тем, что публикует производитель,
      // и заодно прикладываем ссылку на технический паспорт.
      const products = warehouse.map(enrichWithUnitedOil);
      const mileageKm = body.data.mileageKm;
      catalogMatches = matchCatalogOils(result.oilSpecifications, products);
      highMileageAdvice = mileageKm === undefined ? [] : adviseForSpecifications(result.oilSpecifications, {
        mileageKm,
        make: result.vehicle?.make || body.data.make,
        year: result.vehicle?.modelYear || (body.data.year === undefined ? undefined : String(body.data.year)),
        aspiration: result.engineAspiration.aspiration,
      });
      highMileageMatches = highMileageAdvice.length
        ? matchCatalogOils(highMileageSpecifications(result.oilSpecifications, highMileageAdvice), products)
        : [];
    } catch (cause) {
      console.error("[vin-lookup] каталог склада не прочитан", cause);
      catalogWarning = "Каталог склада сейчас не прочитался — масло выберите вручную. Машина и фильтры подобраны, повторять подбор незачем.";
    }
    // Машина опознана, а расходников нет ни одного — такой ответ уходил с
    // кодом 200 и без единого слова: на экране просто оставались пустые
    // карточки фильтров, и менеджер грузил техпаспорт по второму разу, хотя
    // документ был прочитан правильно с первого. Говорим прямо, что подбор
    // расходников не дал результата и что делать дальше.
    if (!foundFilters && result.oilSpecifications.length === 0 && !catalogWarning && powertrain.powertrain !== "electric") {
      catalogWarning = "Машина опознана, но расходники по ней сейчас не подобрались. Нажмите «Подобрать» ещё раз или выберите модификацию в справочнике ниже — случайные артикулы CRM не подставит.";
    }
    return Response.json({
      ...result,
      powertrain,
      catalogMatches,
      highMileageAdvice,
      highMileageMatches,
      ...(catalogWarning ? { catalogWarning } : {}),
    });
  } catch (cause) {
    void reportRouteError("vin-lookup", request, cause);
    // Сюда доходит только веер внешних источников: своя база и склад разобраны
    // выше собственным обработчиком.
    return Response.json({ error: "Каталоги не ответили — подбор по VIN не выполнен. Повторите через минуту или подберите по марке и модели." }, { status: 502 });
  }
}
