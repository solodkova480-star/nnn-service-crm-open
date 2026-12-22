/** Распознавание фотографий в проверках конвейера не участвует. */
export const LATIN_OCR_LANGS = ["eng"];

export function isServerOcrEnabled(): boolean {
  return false;
}

export function serverOcrLangs(): string[] {
  return ["kaz", "rus", "eng"];
}

export async function recognizeTechPassportImage() {
  return { ok: false as const, message: "распознавание в проверках выключено", text: "", confidence: 0 };
}
