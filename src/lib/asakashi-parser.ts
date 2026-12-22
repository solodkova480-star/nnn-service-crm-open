export type FilterPart = {
  partNumber: string;
  url: string;
};

export type AsakashiApplication = {
  make: string;
  model: string;
  yearRange: string;
  engineVolumeCc: number | null;
  engineCode: string;
  bodyCode: string;
  filters: {
    oil: FilterPart[];
    air: FilterPart[];
    fuel: FilterPart[];
    cabin: FilterPart[];
    transmission: FilterPart[];
  };
};

const entityMap: Record<string, string> = {
  "&nbsp;": " ",
  "&raquo;": "»",
  "&amp;": "&",
  "&quot;": '"',
  "&#039;": "'",
};

function text(html: string) {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:nbsp|raquo|amp|quot|#039);/g, (entity) => entityMap[entity] ?? entity)
    .replace(/\s+/g, " ")
    .trim();
}

function cells(row: string) {
  const result = new Map<string, string>();
  for (const match of row.matchAll(/<td\s+data-title=["']([^"']+)["'][^>]*>([\s\S]*?)<\/td>/gi)) {
    result.set(match[1].trim().toUpperCase(), match[2]);
  }
  return result;
}

function parts(html = ""): FilterPart[] {
  return [...html.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((match) => ({
    url: match[1].startsWith("http") ? match[1] : `https://www.jsfilter.jp${match[1]}`,
    partNumber: text(match[2]),
  })).filter((part) => part.partNumber.length > 0);
}

export function parseAsakashiHtml(html: string): AsakashiApplication[] {
  const applications: AsakashiApplication[] = [];
  let make = "";
  let model = "";

  for (const rowMatch of html.matchAll(/<tr(?:\s+[^>]*)?>([\s\S]*?)<\/tr>/gi)) {
    const row = rowMatch[1];
    const modelTitle = row.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
    if (modelTitle) {
      const [parsedMake, ...parsedModel] = text(modelTitle[1]).split("»").map((value) => value.trim());
      make = parsedMake ?? "";
      model = parsedModel.join(" » ");
      continue;
    }

    const rowCells = cells(row);
    if (!rowCells.has("YEAR")) continue;
    const volume = Number(text(rowCells.get("ENG VOL") ?? "").replace(/[^0-9]/g, ""));
    applications.push({
      make,
      model,
      yearRange: text(rowCells.get("YEAR") ?? ""),
      engineVolumeCc: Number.isFinite(volume) && volume > 0 ? volume : null,
      engineCode: text(rowCells.get("ENG NO") ?? ""),
      bodyCode: text(rowCells.get("BODY NO") ?? ""),
      filters: {
        oil: parts(rowCells.get("OIL")),
        air: parts(rowCells.get("AIR")),
        fuel: parts(rowCells.get("FUEL")),
        cabin: parts(rowCells.get("CABIN")),
        transmission: parts(rowCells.get("TRANS")),
      },
    });
  }

  return applications;
}
