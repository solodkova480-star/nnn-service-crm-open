/**
 * Ручной каталог для марок, которых нет ни в TecDoc/SCT, ни в RAVENOL, ни в
 * Olyslager. Сейчас это только Lixiang (Li Auto): все модели с ДВС используют
 * один бензиновый range extender, поэтому короткий статический список
 * полностью закрывает каскад «марка → модель → модификация».
 */

export type LocalCatalogModel = { id: string; label: string; base: string; bodyCodes: string[] };
export type LocalCatalogDetail = {
  id: string;
  name: string;
  engineCode: string;
  powerKw: number | null;
  powerPs: number | null;
  yearFrom: string;
  yearTo: string;
  label: string;
};

const LIXIANG_MODELS: Array<{ base: string; yearFrom: string; yearTo: string; details: Array<{ name: string; engineCode: string; powerKw: number | null; yearFrom: string; yearTo: string }> }> = [
  { base: "One", yearFrom: "2019", yearTo: "2023", details: [
    { name: "One 1.2T EREV (гибрид с генератором)", engineCode: "L2E15M", powerKw: 96, yearFrom: "2019", yearTo: "2023" },
  ] },
  { base: "L6", yearFrom: "2024", yearTo: "", details: [
    { name: "L6 1.5T EREV (гибрид с генератором)", engineCode: "L2E15M", powerKw: 113, yearFrom: "2024", yearTo: "" },
  ] },
  { base: "L7", yearFrom: "2023", yearTo: "", details: [
    { name: "L7 1.5T EREV (гибрид с генератором)", engineCode: "L2E15M", powerKw: 113, yearFrom: "2023", yearTo: "" },
  ] },
  { base: "L8", yearFrom: "2022", yearTo: "", details: [
    { name: "L8 1.5T EREV (гибрид с генератором)", engineCode: "L2E15M", powerKw: 113, yearFrom: "2022", yearTo: "" },
  ] },
  { base: "L9", yearFrom: "2022", yearTo: "", details: [
    { name: "L9 1.5T EREV (гибрид с генератором)", engineCode: "L2E15M", powerKw: 113, yearFrom: "2022", yearTo: "" },
  ] },
  { base: "Mega", yearFrom: "2024", yearTo: "", details: [
    { name: "Mega (электромобиль, моторное масло не используется)", engineCode: "", powerKw: 400, yearFrom: "2024", yearTo: "" },
  ] },
];

const LIXIANG_MAKE = /^(LIXIANG|LI ?AUTO|ЛИСЯН|ЛИКСИАНГ|LI XIANG)$/i;

function isLixiang(make: string) {
  return LIXIANG_MAKE.test((make ?? "").trim().replace(/\s+/g, " "));
}

export function localCatalogModels(make: string): LocalCatalogModel[] {
  if (!isLixiang(make)) return [];
  return LIXIANG_MODELS.map((model) => ({
    id: `loc:lixiang:${model.base.toLowerCase()}`,
    label: `${model.base} (${model.yearFrom}-${model.yearTo || " "})`,
    base: model.base,
    bodyCodes: [],
  }));
}

export function localCatalogDetails(modelId: string): LocalCatalogDetail[] {
  const match = modelId.match(/^loc:lixiang:(.+)$/);
  if (!match) return [];
  const model = LIXIANG_MODELS.find((item) => item.base.toLowerCase() === match[1]);
  if (!model) return [];
  return model.details.map((detail, index) => ({
    id: `${modelId}:${index}`,
    name: detail.name,
    engineCode: detail.engineCode,
    powerKw: detail.powerKw,
    powerPs: detail.powerKw ? Math.round(detail.powerKw * 1.35962) : null,
    yearFrom: detail.yearFrom,
    yearTo: detail.yearTo,
    label: [
      detail.name,
      detail.engineCode,
      detail.powerKw ? `${detail.powerKw} кВт (${Math.round(detail.powerKw * 1.35962)} л.с.)` : "",
      `${detail.yearFrom || "…"}–${detail.yearTo || "н.в."}`,
    ].filter(Boolean).join(" · "),
  }));
}
