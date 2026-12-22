import {
  getPodborBrands,
  getPodborGroups,
  getPodborType,
  getPodborTypes,
  PodborFetchError,
  podborAnswerIsEmpty,
  searchPodbor,
  type PodborAnswer,
} from "@/lib/ravenol-podbor.server";
import { podborBrandSlug, podborPath, type PodborPathDepth } from "@/lib/ravenol-podbor";
import { scrubBrand } from "@/lib/brand-scrub";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { z } from "zod";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Каталог машин NNN Service для стойки: марки → ряды → поколения →
 * модификации → карточка, и поиск «VIN / Frame, марка, модель, тип, агрегат».
 * Только для сотрудников, как и /api/catalog/oil: страницы сайта-источника
 * мы забираем от своего имени, и открытая ручка превратила бы сервис в
 * бесплатный прокси к нему.
 *
 * Прежний адрес /api/ravenol/podbor отдаёт этот же обработчик (re-export).
 * Контракт ответа — src/lib/ravenol-podbor.ts (PODBOR_API).
 */

/** Путь каталога нужной глубины: любые другие строки — 400, а не запрос наружу. */
function podborPathParam(depth: PodborPathDepth, message: string) {
  return z.string().trim().min(8).max(600).transform((value, context) => {
    const path = podborPath(value, depth);
    if (!path) {
      context.addIssue({ code: "custom", message });
      return z.NEVER;
    }
    return path;
  });
}

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("brands") }),
  z.object({
    action: z.literal("groups"),
    brand: z.string().trim().min(2).max(200).transform((value, context) => {
      const slug = podborBrandSlug(value);
      if (!slug) {
        context.addIssue({ code: "custom", message: "Неверная марка" });
        return z.NEVER;
      }
      return slug;
    }),
  }),
  z.object({ action: z.literal("types"), model: podborPathParam(2, "Неверный путь модели") }),
  z.object({ action: z.literal("type"), path: podborPathParam(3, "Неверный путь модификации") }),
  z.object({ action: z.literal("search"), q: z.string().trim().min(2, "Введите хотя бы два символа").max(80) }),
]);

/**
 * Браузер может подержать ответ у себя: список марок меняется раз в месяцы,
 * страницы машин — редко. private — ответ только для вошедшего сотрудника,
 * общим кэшам (CDN) его хранить нельзя. Только непустые: пустой ответ идёт с
 * no-store (podborAnswerIsEmpty), иначе браузер держал бы пустоту до часа.
 */
const BROWSER_CACHE: Record<z.infer<typeof schema>["action"], string> = {
  brands: "private, max-age=3600",
  groups: "private, max-age=1800",
  types: "private, max-age=1800",
  type: "private, max-age=900",
  search: "private, max-age=120",
};

export async function GET(request: Request) {
  if (!isStaffRequest(request, ["manager", "mechanic", "owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message ?? "Неверный запрос" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  const input = parsed.data;
  try {
    const answer: PodborAnswer = input.action === "brands"
      ? { action: "brands", body: { brands: await getPodborBrands() } }
      : input.action === "groups"
        ? { action: "groups", body: await getPodborGroups(input.brand) }
        : input.action === "types"
          ? { action: "types", body: await getPodborTypes(input.model) }
          : input.action === "type"
            ? { action: "type", body: { details: await getPodborType(input.path) } }
            : { action: "search", body: await searchPodbor(input.q) };
    const cacheControl = podborAnswerIsEmpty(answer) ? "no-store" : BROWSER_CACHE[input.action];
    return Response.json(answer.body, { headers: { "Cache-Control": cacheControl } });
  } catch (error) {
    const status = error instanceof PodborFetchError ? error.status : 502;
    if (status >= 500) console.warn("[ravenol-podbor]", input.action, error instanceof Error ? error.message : error);
    // Тексты PodborFetchError уже от имени сервиса; scrubBrand — страховка.
    const message = error instanceof PodborFetchError ? scrubBrand(error.message) : "Каталог NNN Service сейчас недоступен";
    // 504 от таймаута отдаём как 502: для экрана это одно — «каталог не ответил».
    return Response.json({ error: message }, { status: status === 400 ? 400 : 502, headers: { "Cache-Control": "no-store" } });
  }
}
