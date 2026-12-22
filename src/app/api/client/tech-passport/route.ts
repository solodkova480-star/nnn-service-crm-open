import { rateLimitResponse } from "@/lib/rate-limit";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

import { readTechPassport, serverImageRecognitionAvailable } from "@/app/api/_lib/tech-passport-read";

export const runtime = "nodejs";
/**
 * Столько же, сколько у стойки менеджера: документ теперь не просто отдаёт
 * текстовый слой, а при необходимости распознаётся и дочитывается ИИ.
 * Прежних пятнадцати секунд хватало только на идеальный PDF.
 */
export const maxDuration = 60;

// This endpoint is intentionally stateless: it never writes the document or
// extracted text to the database. Its 4 MB cap also stays below the serverless
// request limit and keeps the public registration form from being used as a
// generic file-processing endpoint.
const MAX_SERVER_PDF_BYTES = 4 * 1024 * 1024;
/** Запас на границы и заголовки multipart: тело всегда чуть больше самого файла. */
const MULTIPART_OVERHEAD_BYTES = 256 * 1024;

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/bmp"];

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
  // Читает документ единственная страница — регистрация автомобиля, а она
  // закрыта входом для сотрудников. Без этой проверки разбор техпаспортов
  // оставался открытым наружу: каждый запрос поднимает pdf.js и тратит секунды
  // процессорного времени функции, то есть посторонний жёг бюджет сервиса.
  if (!isStaffRequest(request, ["manager", "owner"])) return staffUnauthorized();
  const limited = rateLimitResponse(request, "tech-passport", 12, 15 * 60_000);
  if (limited) return limited;
  // Размер проверяем до разбора формы: раньше четырёхмегабайтный потолок
  // срабатывал уже после того, как всё тело было вычитано и разобрано в
  // память, и отказ обходился ровно столько же, сколько работа.
  const declaredBytes = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_SERVER_PDF_BYTES + MULTIPART_OVERHEAD_BYTES) {
    return Response.json({ error: "Файл больше 4 МБ: запускаем резервное распознавание на устройстве", code: "FILE_TOO_LARGE" }, { status: 413 });
  }
  try {
    const form = await request.formData();
    const entry = form.get("document");
    if (!entry || typeof entry === "string") return Response.json({ error: "Выберите файл техпаспорта" }, { status: 400 });
    const type = documentType(entry);
    if (!type) return Response.json({ error: "Подходят PDF, JPG, PNG, WEBP и BMP" }, { status: 400 });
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
    console.error("Client tech-passport parsing failed", error instanceof Error
      ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
      : String(error));
    const isPassword = error instanceof Error && /password/i.test(error.message);
    return Response.json({
      error: isPassword
        ? "PDF защищён паролем. Откройте его и сохраните обычную копию или сделайте фото."
        : "Не удалось прочитать документ на сервере. CRM попробует резервное распознавание на устройстве.",
      code: isPassword ? "PASSWORD_REQUIRED" : "PDF_READ_FAILED",
    }, { status: 422 });
  }
}
