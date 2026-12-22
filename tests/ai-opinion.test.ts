import assert from "node:assert/strict";
import test from "node:test";
import { buildAiOpinion } from "../src/lib/ai-opinion.ts";

const filters = (partial: Partial<Record<"oil" | "air" | "fuel" | "cabin" | "transmission", Array<{ partNumber: string; source?: string }>>>) => ({
  oil: [], air: [], fuel: [], cabin: [], transmission: [],
  ...Object.fromEntries(Object.entries(partial).map(([key, items]) => [key, items!.map((item) => ({ partNumber: item.partNumber, url: "", source: item.source ?? "SCT Germany Catalogue", confidence: "catalog" as const }))])),
});

test("ИИ против CRM: совпало, расходится, только у одного, нет данных — по каждой позиции", () => {
  // Seltos 1.5 MPi: CRM — SH 4109 P (OEM 26350-2M000 в подписи), SB 2395, SG 1738 + 48148-2H000; ИИ — OEM-номера со сверкой SCT.
  const opinion = buildAiOpinion({
    status: "ok",
    candidates: [
      { category: "oil", oem: "26350-2M000", note: "картридж", sourceUrl: "https://www.kia.com/cn/parts" },
      { category: "air", oem: "28113-Q5100", note: "", sourceUrl: "https://parts.kia.com/x" },
      { category: "transmission", oem: "48148-2H000", note: "вариатор IVT", sourceUrl: "https://www.hyundai.com/manual" },
    ],
    crossesByOem: { "263502M000": ["SH 4109 P"], "28113Q5100": [], "481482H000": ["SG 1738"] },
    aiOil: [{ component: "Двигатель", system: "engine", viscosity: "0W-20", approvals: ["API SP", "ILSAC GF-6"], capacity: "3,8 л", note: "", source: "ИИ", sourceUrl: "https://www.kia.com/in/manual" }],
    crmFilters: filters({
      oil: [{ partNumber: "SH 4109 P", source: "Ручная база CRM · OEM 26350-2M000 · картридж" }],
      air: [{ partNumber: "SB 2395" }],
      transmission: [{ partNumber: "SG 1738", source: "Проверенный справочник CRM · IVT" }, { partNumber: "48148-2H000", source: "Проверенный справочник CRM · IVT" }],
    }),
    crmOil: [{ component: "Двигатель", system: "engine", viscosity: "0W20", approvals: ["API SP"], capacity: "3,8 л", note: "", source: "Kia manual" }],
  });
  const byKey = Object.fromEntries(opinion.rows.map((row) => [row.key, row]));
  assert.equal(byKey.oil.verdict, "match", "картридж совпал через кросс SCT");
  assert.equal(byKey.air.verdict, "differs", "другой OEM, SCT его не знает");
  assert.equal(byKey.cabin.verdict, "crm_only".replace("crm_only", "none"), "ни у кого");
  assert.equal(byKey.transmission.verdict, "match", "48148-2H000 = SG 1738");
  assert.equal(byKey.engineOil.verdict, "match", "0W-20 и 0W20 — одна вязкость");
  assert.match(byKey.engineOil.detail, /API SP/);
  assert.deepEqual(opinion.summary, { match: 3, differs: 1, aiOnly: 0, crmOnly: 0 });
  assert.equal(opinion.filters.air[0].verified, false);
  assert.equal(opinion.filters.transmission[0].sourceHost, "hyundai.com");
  assert.equal(opinion.filters.transmission[0].crosses[0], "SG 1738");
});

test("ИИ против CRM: пустая CRM и молчащий ИИ", () => {
  const aiOnly = buildAiOpinion({
    status: "ok",
    candidates: [{ category: "oil", oem: "26350-2M000", note: "", sourceUrl: "https://www.kia.com/cn" }],
    crossesByOem: { "263502M000": ["SH 4109 P"] },
    aiOil: [],
    crmFilters: filters({}),
    crmOil: [],
  });
  assert.equal(aiOnly.rows.find((row) => row.key === "oil")?.verdict, "ai_only");
  assert.match(aiOnly.rows.find((row) => row.key === "oil")?.detail ?? "", /SCT подтвердил/);
  assert.equal(aiOnly.rows.find((row) => row.key === "engineOil")?.verdict, "none");

  const silent = buildAiOpinion({ status: "unavailable", candidates: [], crossesByOem: {}, aiOil: [], crmFilters: filters({ oil: [{ partNumber: "SM 121" }] }), crmOil: [], note: "не успел" });
  assert.equal(silent.status, "unavailable");
  assert.equal(silent.rows.find((row) => row.key === "oil")?.verdict, "crm_only");
  assert.equal(silent.note, "не успел");
});
