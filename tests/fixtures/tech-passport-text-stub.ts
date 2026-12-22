/**
 * Подмена слоя извлечения текста для проверок конвейера чтения документа.
 *
 * Конвейер начинается с PDF или фотографии, и разложить его на части иначе
 * нельзя: распознавание тянет языковые модели, а сборка настоящего PDF ради
 * одной строки текста проверяет не то, что нужно. Здесь на вход конвейера
 * подставляется готовый текст документа — ровно так, как его отдал бы слой
 * PDF, — а всё остальное работает по-настоящему.
 */

let documentText = "";
let ocrOrigin = false;

/** Что «прочитается» из следующего документа. */
export function setDocumentText(text: string, options: { ocr?: boolean } = {}): void {
  documentText = text;
  ocrOrigin = Boolean(options.ocr);
}

export const LATIN_PASS_MIN_MS = 1_000;

export function needsLatinRecheck(): boolean {
  return false;
}

export function scoreTechPassportText(): { score: number; meaningful: boolean } {
  return { score: 90, meaningful: true };
}

export function techPassportOcrBudgetMs(): number {
  return 10_000;
}

export async function warmUpTechPassportOcr(): Promise<void> {}

export async function extractTechPassportPdfText() {
  return {
    text: documentText,
    alternates: [] as string[],
    pageCount: 1,
    totalPageCount: 1,
    ocrUsed: ocrOrigin,
    source: "pdf_text",
    confidence: 90,
    warnings: [] as string[],
  };
}
