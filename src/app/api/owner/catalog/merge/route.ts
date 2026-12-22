import { z } from "zod";

import { ownerRouteFailure } from "@/app/api/owner/_lib/route-errors";
import { getDb } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { requestOrigin } from "@/lib/request-origin";
import { findMergeProduct, listOilDuplicates, mergeOilProducts, MergeRefusedError } from "@/lib/oil-merge.server";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Объединить карточки одного масла. Одна и та же жидкость заводилась дважды:
 * из накладной как «новая позиция» на каждую строку (канистры 4 л и 1 л,
 * бочка и канистры), или из накладной без допусков, а потом каталогом с
 * допусками. Бочки, продажи, позиции и записи работ переезжают на выжившую
 * карточку, дубль удаляется, пустые цены и допуски выжившей берутся у дубля.
 *
 * GET — список групп дублей (что с чем склеится). POST {all:true} — склеить
 * все группы; POST {fromProductId, intoProductId} — одну пару.
 *
 * Только владелец: ключ планировщика сюда не пускает — слияние удаляет
 * позицию каталога, и в журнале должен стоять владелец (аудит 30.09, SEC-02).
 */
const schema = z.object({
  all: z.boolean().optional(),
  fromProductId: z.number().int().positive().optional(),
  intoProductId: z.number().int().positive().optional(),
  /** Имена — точно как в каталоге; удобнее id, когда id под рукой нет. */
  fromName: z.string().trim().min(2).max(160).optional(),
  intoName: z.string().trim().min(2).max(160).optional(),
  /** Пробный прогон: что переедет, без записи. */
  dryRun: z.boolean().default(false),
}).refine((value) => value.all || ((value.fromProductId || value.fromName) && (value.intoProductId || value.intoName)), { message: "Укажите обе позиции — какую убрать и в какую влить" });

export async function GET(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  try {
    const groups = await listOilDuplicates(getDb());
    return Response.json({ groups }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return ownerRouteFailure("owner/catalog/merge", request, error, "Не удалось найти дубли масел");
  }
}

export async function POST(request: Request) {
  if (!isStaffRequest(request, ["owner"])) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Неверные данные" }, { status: 400 });
  const input = parsed.data;
  const db = getDb();
  const origin = requestOrigin(request);
  try {
    if (input.all) {
      const groups = await listOilDuplicates(db);
      const merged: Array<{ into: string; from: string[] }> = [];
      const failed: Array<{ name: string; error: string }> = [];
      for (const group of groups) {
        const into = await findMergeProduct(db, group.survivor.id, undefined);
        if (!into) continue;
        const done: string[] = [];
        for (const other of group.others) {
          const from = await findMergeProduct(db, other.id, undefined);
          if (!from) continue;
          try {
            if (!input.dryRun) await mergeOilProducts(db, from, into, { auditDetails: { ...origin, bulk: true } });
            done.push(`${from.name} #${from.id}`);
          } catch (error) {
            failed.push({ name: `${from.name} #${from.id}`, error: error instanceof Error ? error.message : "не склеилось" });
          }
        }
        if (done.length) merged.push({ into: `${into.name} #${into.id}`, from: done });
      }
      return Response.json({ dryRun: input.dryRun, merged, failed, groups: groups.length });
    }
    const from = await findMergeProduct(db, input.fromProductId, input.fromName);
    const into = await findMergeProduct(db, input.intoProductId, input.intoName);
    if (!from) return Response.json({ error: "Позиция, которую нужно убрать, не найдена" }, { status: 404 });
    if (!into) return Response.json({ error: "Позиция, в которую нужно влить, не найдена" }, { status: 404 });
    const result = await mergeOilProducts(db, from, into, { dryRun: input.dryRun, auditDetails: origin });
    return Response.json(result);
  } catch (error) {
    if (error instanceof MergeRefusedError) return Response.json({ error: error.message }, { status: error.status });
    return ownerRouteFailure("owner/catalog/merge", request, error, "Не удалось объединить позиции");
  }
}
