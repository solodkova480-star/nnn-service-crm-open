import { z } from "zod";

import { fetchPartPhoto, PART_PHOTO_CODE_PATTERN } from "@/lib/part-photo.server";
import { getStaffSession, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 30;

const schema = z.object({
  code: z.string().trim().regex(PART_PHOTO_CODE_PATTERN),
  // Марка номера разводит одинаковые номера разных брендов (W 712 у MANN и у
  // Champion — разные фильтры). Пустая — то же, что не указана.
  brand: z.string().trim().max(40).regex(/^[\p{L}\p{N} .&/()-]*$/u).optional(),
});

/** Нет фото — 404 без тела: картинка в интерфейсе просто не рисуется. */
function noPhoto(cacheControl: string) {
  return new Response(null, { status: 404, headers: { "Cache-Control": cacheControl } });
}

/**
 * Фото фильтра по артикулу: GET /api/parts/photo?code=SM%20106&brand=SCT.
 *
 * Отдаёт сами байты картинки, а не ссылку на каталог: у механика в цеху
 * открывается наш адрес, а сервер ходит только на sct-catalogue.de и только за
 * картинками (см. part-photo.server). Для сотрудников — менеджера, механика и
 * владельца: фото нужно и на приёмке, и у механика в работе. Проверку «механик
 * активен» здесь не делаем сознательно: это обращение к базе на каждую
 * картинку ради публичных фото каталога, а сессия и так живёт не дольше смены.
 *
 * Маршруты /api в proxy.ts не входят (его matcher — только страницы), поэтому
 * вход проверяется здесь, как в соседних маршрутах.
 */
export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "mechanic", "owner"]);
  if (!session) return staffUnauthorized();
  const url = new URL(request.url);
  const parsed = schema.safeParse({
    code: url.searchParams.get("code") ?? "",
    brand: url.searchParams.get("brand") || undefined,
  });
  if (!parsed.success) return Response.json({ error: "Неверный артикул" }, { status: 400 });
  try {
    const photo = await fetchPartPhoto(parsed.data.code, parsed.data.brand || null);
    // «Нет фото» браузер может помнить час; «каталог не ответил» — не помнит вовсе.
    if (photo.status === "missing") return noPhoto("private, max-age=3600");
    if (photo.status === "unavailable") return noPhoto("no-store");
    return new Response(photo.bytes, {
      status: 200,
      headers: {
        "Content-Type": photo.contentType,
        "Content-Length": String(photo.bytes.byteLength),
        // Неделя в браузере: фото артикула не меняется, а список фильтров
        // открывается десятки раз за смену.
        "Cache-Control": "private, max-age=604800",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    console.error("[parts/photo] фото не получено", error);
    return noPhoto("no-store");
  }
}
