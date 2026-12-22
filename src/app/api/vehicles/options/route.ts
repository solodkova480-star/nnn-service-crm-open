import { findSctBrand, parseSctModelName, sctBrands, sctModels, sctVehicleDetails } from "@/lib/sct-filter.server";
import { listRavenolCatalogModels, listRavenolCatalogTypes } from "@/lib/ravenol-oil.server";
import { localCatalogDetails, localCatalogModels } from "@/lib/local-vehicle-catalog";
import { chinaCatalogDetails, chinaCatalogModels } from "@/lib/china-catalog";
import { isMotorcycleModel, simplifyVehicleModelName } from "@/lib/model-name";
import { detectPowertrain } from "@/lib/powertrain";
import { modelAliases } from "@/lib/model-aliases";
import { SUPPORTED_BRANDS } from "@/lib/brand-registry";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 15;

/**
 * Справочник для каскадного выбора «марка → модель → модификация»:
 *  - GET /api/vehicles/options                     → список марок
 *  - GET /api/vehicles/options?make=BMW            → модели марки
 *  - GET /api/vehicles/options?make=BMW&modelId=N  → модификации модели
 * Основа — каталог SCT (TecDoc-дерево). Когда SCT марку или модель не знает
 * (USDM/JDM вроде Nissan 240SX, свежие китайцы вроде BYD), подключается
 * резервное дерево RAVENOL Oil Finder; его идентификаторы имеют префикс rav:.
 */
export async function GET(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const url = new URL(request.url);
  const make = url.searchParams.get("make")?.trim() ?? "";
  const modelName = url.searchParams.get("model")?.trim() ?? "";
  const rawModelId = url.searchParams.get("modelId")?.trim() ?? "";
  const modelId = Number(rawModelId);

  try {
    if (!make) {
      return Response.json({ makes: SUPPORTED_BRANDS });
    }

    /**
     * Литраж из названия модификации: «2.2 (SXV10_)» → 2200 см³.
     *
     * Каталог отдаёт поле объёма далеко не всегда — у Toyota Camry, например,
     * оно пустое у всех модификаций, хотя литраж написан в самом названии.
     * Без объёма подбор теряет половину точности: от него зависят и выбор
     * модификации, и вывод о наддуве. Разбираем то, что производитель и так
     * написал на шильдике.
     */
    const withDisplacement = <T extends { name: string; engineVolumeCc?: number | null }>(items: T[]) =>
      items.map((item) => {
        if (item.engineVolumeCc) return item;
        const litres = item.name.match(/(?:^|[^\d.,])(\d[.,]\d)(?!\d)/);
        if (!litres) return item;
        const cc = Math.round(Number(litres[1].replace(",", ".")) * 1000);
        return cc >= 600 && cc <= 8500 ? { ...item, engineVolumeCc: cc } : item;
      });

    // Электрические модификации (EV-версии ДВС-моделей) убираются из каскада.
    const withoutElectric = <T extends { name: string }>(items: T[]) =>
      items.filter((item) => detectPowertrain({ make, model: modelName, trim: item.name }).powertrain !== "electric");
    // Китайская сборка мировой марки: модификации — моторы строки справочника КНР.
    if (rawModelId.startsWith("loc:cn:")) {
      return Response.json({ details: chinaCatalogDetails(rawModelId), source: "china" });
    }
    if (rawModelId.startsWith("loc:")) {
      return Response.json({ details: withDisplacement(withoutElectric(localCatalogDetails(rawModelId))), source: "local" });
    }
    if (rawModelId.startsWith("rav:")) {
      const details = withoutElectric(await listRavenolCatalogTypes(rawModelId.slice(4)));
      // source — метка для отладки в JSON; каталог масел подписан нейтрально.
      return Response.json({ details, source: "catalog" });
    }

    // Падение SCT не должно отключать резервное дерево RAVENOL.
    const brand = await sctBrands().then((brands) => findSctBrand(brands, make)).catch(() => null);
    if (!rawModelId || !(Number.isInteger(modelId) && modelId > 0)) {
      // Модели объединяются из двух деревьев: SCT первым (точные модификации
      // с кодом двигателя и кВт), RAVENOL добавляет модели, которых в SCT нет
      // (свежие китайцы вроде BYD Song Plus, USDM/JDM вроде Nissan 240SX).
      const [sctList, reserve] = await Promise.all([
        brand
          ? sctModels(brand.id)
            .then((list) => list
              .map((model) => {
                const parsed = parseSctModelName(model.name || model.name_de || "");
                // TecDoc-подчёркивания в кодах кузова («LS (_F4_)») менеджеру
                // ничего не говорят — показывается «LS (F4)».
                const label = (model.name || model.name_de || "").replace(/\(([^)]*)\)/g, (_match, inner: string) => `(${inner.replace(/_/g, "").replace(/\s*,\s*/g, ", ").trim()})`);
                return { id: model.id as number | string, label, base: parsed.base, bodyCodes: parsed.codes };
              })
              .filter((model) => model.label))
            .catch(() => [])
          : Promise.resolve([]),
        listRavenolCatalogModels(make).catch(() => []),
      ]);
      // Дедуп по «ядру» имени: «MK Saloon» (SCT) и «MK (2012- )» (RAVENOL) —
      // одна модель; кузовные суффиксы и поколения срезаются перед сравнением.
      // Диакритика снимается до сравнения: «Coupé / Tiburon» (RAVENOL) и
      // «COUPE I (RD)» (SCT) — одна модель.
      const compactBase = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
      const coreOf = (value: string) => compactBase(simplifyVehicleModelName(value) || value);
      const seen = new Set(sctList.map((model) => coreOf(model.base)));
      const extras = reserve
        .filter((model) => model.base && !seen.has(coreOf(model.base)))
        .filter((model, index, all) => all.findIndex((other) => coreOf(other.base) === coreOf(model.base)) === index)
        .map((model) => ({ id: model.id as number | string, label: model.label, base: model.base, bodyCodes: model.codes }));
      // Коммерческие версии (шасси, автобусы, фургоны) — в конец списка:
      // это те же машины, но менеджеру они мешают искать легковую.
      const commercialRank = (label: string) => /Platform\/Chassis|\bBus\b|Box Body|Kasten|Pritsche|Fahrgestell/i.test(label) ? 1 : 0;
      // Каталог публикует корейские модели под экспортными именами: Grandeur
      // лежит как AZERA, Cerato — как FORTE. Менеджер ищет по имени с машины и
      // делает вывод, что модели нет. Дописываем второе имя прямо в подпись —
      // тогда поиск в модалке находит её по любому из них.
      const withAliases = (model: { label: string; base: string }) => {
        const aliases = modelAliases(make, model.base || model.label);
        return aliases.length ? { ...model, label: `${model.label} · он же ${aliases.join(" / ")}` } : model;
      };
      // Китайские сборки идут отдельными позициями «· Китай годы»: у них свои
      // моторы, и с «мировой» моделью того же имени их смешивать нельзя.
      const models = [...sctList, ...extras, ...localCatalogModels(make), ...chinaCatalogModels(make)]
        .map(withAliases)
        // TecDoc мешает мотоциклы в легковые у Suzuki/Honda/BMW — скрываются.
        .filter((model) => !isMotorcycleModel(make, model.base) && !isMotorcycleModel(make, model.label))
        // Чистые электромобили сервису замены масла не нужны — из каталога убраны.
        .filter((model) => detectPowertrain({ make, model: model.base || model.label }).powertrain !== "electric")
        .sort((left, right) => commercialRank(left.label) - commercialRank(right.label)
          || left.label.localeCompare(right.label, "en", { numeric: true }));
      if (models.length) return Response.json({ models, source: extras.length ? "sct+catalog" : "sct" });
      return Response.json({ makes: SUPPORTED_BRANDS, models: [], note: "Марка не найдена в каталогах: модель вводится вручную" });
    }

    if (!brand) {
      return Response.json({ details: [], note: "Марка не найдена в каталоге: заполните поля вручную" });
    }
    const details = (await sctVehicleDetails(brand.id, modelId))
      .map((detail) => {
        const from = detail.date_start?.slice(0, 4) ?? "";
        const to = detail.date_end?.slice(0, 4) ?? "";
        return {
          id: detail.id,
          name: detail.name ?? "",
          engineCode: detail.code_engine ?? "",
          powerKw: Number(detail.kw) > 0 ? Number(detail.kw) : null,
          powerPs: Number(detail.ps) > 0 ? Number(detail.ps) : null,
          yearFrom: from,
          yearTo: to,
          label: [
            detail.name,
            detail.code_engine,
            Number(detail.kw) > 0 ? `${detail.kw} кВт (${detail.ps} л.с.)` : "",
            from || to ? `${from || "…"}–${to || "н.в."}` : "",
          ].filter(Boolean).join(" · "),
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name, "en", { numeric: true }));
    if (!details.length && modelName) {
      // SCT знает модель, но модификаций не даёт (частый случай для
      // USDM/JDM): та же модель ищется в резервном дереве RAVENOL по имени.
      // Совпавших моделей может быть несколько (240SX, S13 и 240SX, S14) —
      // модификации всех поколений объединяются.
      const compactBase = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "");
      const compactName = compactBase(modelName);
      const reserveModels = await listRavenolCatalogModels(make).catch(() => []);
      const exact = reserveModels.filter((model) => compactBase(model.base) === compactName);
      const matches = exact.length
        ? exact
        : reserveModels.filter((model) => compactBase(model.base).includes(compactName) || compactName.includes(compactBase(model.base))).slice(0, 4);
      if (matches.length) {
        const reserveDetails = (await Promise.all(
          matches.map((match) => listRavenolCatalogTypes(String(match.id).slice(4)).catch(() => [])),
        )).flat()
          .filter((detail, index, all) => all.findIndex((other) => other.label === detail.label) === index)
          .sort((left, right) => (left.yearFrom || "").localeCompare(right.yearFrom || "") || left.name.localeCompare(right.name, "en", { numeric: true }));
        if (reserveDetails.length) return Response.json({ details: withDisplacement(withoutElectric(reserveDetails)), source: "catalog" });
      }
    }
    return Response.json({ details: withDisplacement(withoutElectric(details)) });
  } catch {
    return Response.json({ error: "Каталог моделей временно недоступен: заполните поля вручную" }, { status: 502 });
  }
}
