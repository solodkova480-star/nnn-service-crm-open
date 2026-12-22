import { readTechPassport, serverImageRecognitionAvailable } from "@/app/api/_lib/tech-passport-read";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
/**
 * Чтение документа стало длиннее, чем снятие текстового слоя: фотографию
 * карточки приходится распознавать, а потом спрашивать ИИ о том, что правила
 * не дочитали. Пятнадцати секунд на это не хватало, и функция обрывалась ровно
 * на самых тяжёлых документах — тех, ради которых всё и затевалось.
 */
export const maxDuration = 60;

// Vercel's request body limit is lower than the UI's historical 8 MB cap.
// The client can still use its local OCR fallback for a larger PDF.
const MAX_SERVER_PDF_BYTES = 4 * 1024 * 1024;

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/bmp"];

/** Что именно прислали: PDF, картинка или что-то, с чем работать нельзя. */
function documentType(file: File): string {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return "application/pdf";
  if (IMAGE_TYPES.includes(file.type)) return file.type;
  if (/\.jpe?g$/i.test(file.name)) return "image/jpeg";
  if (/\.png$/i.test(file.name)) return "image/png";
  if (/\.webp$/i.test(file.name)) return "image/webp";
  if (/\.bmp$/i.test(file.name)) return "image/bmp";
  return "";
}

function hasPdfSignature(bytes: Uint8Array) {
  return bytes.length >= 5
    && bytes[0] === 0x25
    && bytes[1] === 0x50
    && bytes[2] === 0x44
    && bytes[3] === 0x46
    && bytes[4] === 0x2d;
}

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();

  try {
    const form = await request.formData();
    const entry = form.get("document");
    if (!entry || typeof entry === "string") {
      return Response.json({ error: "Выберите файл техпаспорта" }, { status: 400 });
    }
    const type = documentType(entry);
    if (!type) {
      return Response.json({ error: "Подходят PDF, JPG, PNG, WEBP и BMP" }, { status: 400 });
    }
    // Фотография карточки — самый частый документ на стойке, но распознавать её
    // на сервере получается только когда модуль извлечения это умеет. Пока не
    // умеет — честно говорим об этом, и экран уходит на распознавание в
    // браузере, как и раньше.
    if (type !== "application/pdf" && !serverImageRecognitionAvailable) {
      return Response.json({
        error: "Фото распознаём прямо на устройстве — это займёт несколько секунд",
        code: "IMAGE_UNSUPPORTED",
      }, { status: 415 });
    }
    if (entry.size === 0) return Response.json({ error: "Файл пустой" }, { status: 400 });
    if (entry.size > MAX_SERVER_PDF_BYTES) {
      return Response.json({ error: "Файл больше 4 МБ: запускаем резервное распознавание на устройстве", code: "FILE_TOO_LARGE" }, { status: 413 });
    }

    const bytes = new Uint8Array(await entry.arrayBuffer());
    if (type === "application/pdf" && !hasPdfSignature(bytes)) {
      return Response.json({ error: "Файл не похож на корректный PDF" }, { status: 400 });
    }

    return Response.json(await readTechPassport(bytes, type));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    console.error("Server tech-passport parsing failed", error instanceof Error
      ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
      : String(error));
    const isPassword = /password/i.test(message);
    return Response.json({
      error: isPassword
        ? "PDF защищён паролем. Откройте его и сохраните обычную копию или сделайте фото."
        : "Не удалось прочитать документ на сервере. CRM попробует резервное распознавание на устройстве.",
      code: isPassword ? "PASSWORD_REQUIRED" : "PDF_READ_FAILED",
      ...(process.env.NODE_ENV !== "production" ? { diagnostic: message } : {}),
    }, { status: 422 });
  }
}
