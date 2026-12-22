import { fetchPodborImage, PodborFetchError } from "@/lib/ravenol-podbor.server";
import { PODBOR_IMAGE_SRC_RE } from "@/lib/ravenol-podbor";
import { scrubBrand } from "@/lib/brand-scrub";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";

export const runtime = "nodejs";
export const maxDuration = 15;

/**
 * Картинки каталога машин: модели (models/2326.png) и логотипы марок
 * (brands/535.jpg) с хоста картинок источника (PODBOR_IMAGE_HOST).
 *
 * Почему через нас, а не прямой ссылкой: стойка не зависит от того, пустит ли
 * их CDN чужой сайт, а в разметке нет чужого адреса. Ручка отдаёт только этот
 * хост и только шаблон «models|brands/<число>.<png|jpg|webp>» — открытым
 * прокси она не становится.
 *
 * Только для сотрудников, как и сам каталог. Картинки грузит экран стойки
 * обычным <img> с того же адреса — cookie входа уходит вместе с ним. Открытая
 * ручка позволяла любому из интернета перебирать номера models/<n>.png: каждый
 * новый номер — наш запрос к источнику, и за такой перебор их сервер мог
 * забанить IP нашего сервера, а вместе с ним и подбор страниц.
 *
 * Где кэш. Браузер держит картинку месяц (Cache-Control ниже). На сервере —
 * память процесса (fetchPodborImage): до 48 МБ картинок на неделю и «картинки
 * нет» на час. Общего кэша перед сервером нет (свой сервер за Caddy без
 * кэша), а ответ теперь только для вошедших — поэтому private.
 *
 * Прежний адрес /api/ravenol/podbor/image отдаёт этот же обработчик (re-export).
 */

/** Картинка по номеру не меняется — месяц в браузере. */
const IMAGE_CACHE = "private, max-age=2592000, immutable";
/** «Нет такой картинки» — на час: вдруг появится, но и долбить их не нужно. */
const MISSING_CACHE = "private, max-age=3600";

export async function GET(request: Request) {
  if (!isStaffRequest(request, ["manager", "mechanic", "owner"])) return staffUnauthorized();
  const src = new URL(request.url).searchParams.get("src") ?? "";
  if (!PODBOR_IMAGE_SRC_RE.test(src)) {
    return Response.json({ error: "Неверный адрес картинки" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  try {
    const image = await fetchPodborImage(src);
    if (!image) return new Response(null, { status: 404, headers: { "Cache-Control": MISSING_CACHE } });
    return new Response(image.body as BodyInit, {
      headers: {
        "Content-Type": image.contentType,
        "Content-Length": String(image.body.byteLength),
        "Cache-Control": IMAGE_CACHE,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    const status = error instanceof PodborFetchError && (error.status === 400 || error.status === 503) ? error.status : 502;
    return Response.json(
      // Тексты PodborFetchError — от имени сервиса; сырую ошибку сети (в ней бывает чужой адрес) не отдаём.
      { error: error instanceof PodborFetchError ? scrubBrand(error.message) : "Картинка каталога NNN Service недоступна" },
      // 503 — наша очередь к источнику переполнена: браузер может спросить снова чуть позже.
      { status, headers: { "Cache-Control": "no-store", ...(status === 503 ? { "Retry-After": "5" } : {}) } },
    );
  }
}
