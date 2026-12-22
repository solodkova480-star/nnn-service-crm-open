import { getDb, audit } from "@/lib/db";
import { DatabaseUnavailableError, describeDatabaseError } from "@/lib/database";
import { getStaffSession, staffAuditIdentity, staffUnauthorized } from "@/lib/staff-auth";
import { parseReportingPeriod } from "@/lib/reporting-period";
import {
  INVOICE_DOCUMENT_MAX_BYTES, InvoiceDocumentError, archiveName, deleteInvoiceDocument, listInvoiceDocuments, readInvoiceDocumentFiles, saveInvoiceDocument,
} from "@/lib/invoice-documents.server";
import { zipFiles } from "@/lib/xlsx";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * Журнал накладных поставщиков со сканами.
 *
 * GET ?from&to — список (без файлов); GET ?id=N&file=1[&download=1] — сам скан;
 * GET ?zip=1&ids=1,2,3 — архив сканов (до 4 МБ за раз: больше платформа не отдаст,
 * стойка делит период на части сама).
 * POST multipart: file + реквизиты — сохранить скан (после приёмки или вручную).
 * DELETE ?id=N — только владелец: скан — документ для бухгалтера.
 */

const ZIP_LIMIT_BYTES = 4 * 1024 * 1024;

function failure(error: unknown, fallback: string) {
  if (error instanceof InvoiceDocumentError) return Response.json({ error: error.message }, { status: error.status });
  console.error("[storage/invoice-documents]", error);
  const database = describeDatabaseError(error);
  if (database || error instanceof DatabaseUnavailableError) {
    return Response.json({ error: database ?? (error as Error).message }, { status: 503, headers: { "Retry-After": "2" } });
  }
  return Response.json({ error: fallback }, { status: 500 });
}

const asciiName = (name: string) => name.replace(/[^\x20-\x7E]+/g, "_").replace(/"/g, "");

export async function GET(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  const url = new URL(request.url);
  const db = getDb();
  try {
    if (url.searchParams.get("zip") === "1") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").map((value) => Number(value)).filter((id) => Number.isInteger(id) && id > 0);
      const files = await readInvoiceDocumentFiles(db, ids);
      if (!files.length) return Response.json({ error: "Сканы не найдены" }, { status: 404 });
      const total = files.reduce((sum, file) => sum + file.data.length, 0);
      if (total > ZIP_LIMIT_BYTES) return Response.json({ error: "Архив больше 4 МБ — скачайте его частями" }, { status: 413 });
      const used = new Set<string>();
      const archive = zipFiles(files.map((file) => ({ name: archiveName(file, used), data: file.data })));
      return new Response(new Uint8Array(archive), {
        headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="nnn-nakladnye-${files.length}.zip"`, "Cache-Control": "no-store" },
      });
    }
    const id = Number(url.searchParams.get("id"));
    if (url.searchParams.get("file") === "1" && Number.isInteger(id) && id > 0) {
      const [file] = await readInvoiceDocumentFiles(db, [id]);
      if (!file) return Response.json({ error: "Скан не найден — возможно, его удалили" }, { status: 404 });
      const used = new Set<string>();
      const name = archiveName(file, used);
      const disposition = url.searchParams.get("download") === "1" ? "attachment" : "inline";
      return new Response(new Uint8Array(file.data), {
        headers: {
          "Content-Type": file.mime,
          "Content-Disposition": `${disposition}; filename="${asciiName(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const documents = await listInvoiceDocuments(db, parseReportingPeriod(url));
    return Response.json({ documents, role: session.role }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error, "Журнал накладных не открылся — попробуйте ещё раз");
  }
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["manager", "owner"]);
  if (!session) return staffUnauthorized();
  try {
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    if (!form || !(file instanceof File)) return Response.json({ error: "Прикрепите файл накладной — PDF или фото" }, { status: 400 });
    if (file.size > INVOICE_DOCUMENT_MAX_BYTES) return Response.json({ error: "Файл больше 4 МБ — сфотографируйте накладную ещё раз или сохраните PDF поменьше" }, { status: 413 });
    const text = (name: string) => String(form.get(name) ?? "");
    const totalKzt = Number(text("totalKzt").replace(/\s/g, "").replace(",", "."));
    const actor = staffAuditIdentity(session);
    const db = getDb();
    const saved = await saveInvoiceDocument(db, {
      bytes: new Uint8Array(await file.arrayBuffer()), fileName: file.name,
      supplier: text("supplier"), documentNumber: text("documentNumber"), documentDate: text("documentDate"),
      totalTiyn: Number.isFinite(totalKzt) && totalKzt > 0 ? Math.round(totalKzt * 100) : 0,
      linesCount: Number(text("linesCount")) || 0,
      source: text("source") === "manual" ? "manual" : "invoice", note: text("note"),
      uploadedBy: String(actor.actorType),
    });
    await audit(actor.actorType, actor.actorId, saved.created ? "invoice_document_saved" : "invoice_document_topped_up", "invoice_document", saved.document.id, {
      supplier: saved.document.supplier, documentNumber: saved.document.documentNumber, sizeBytes: saved.document.sizeBytes, source: saved.document.source,
    }, db).catch(() => undefined);
    return Response.json({ document: saved.document, created: saved.created }, { status: saved.created ? 201 : 200 });
  } catch (error) {
    return failure(error, "Скан не сохранился — попробуйте ещё раз");
  }
}

export async function DELETE(request: Request) {
  const session = getStaffSession(request, ["owner"]);
  if (!session) return staffUnauthorized();
  const id = Number(new URL(request.url).searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "Не указан документ" }, { status: 400 });
  try {
    const db = getDb();
    const deleted = await deleteInvoiceDocument(db, id);
    if (!deleted) return Response.json({ error: "Скан уже удалён" }, { status: 404 });
    const actor = staffAuditIdentity(session);
    await audit(actor.actorType, actor.actorId, "invoice_document_deleted", "invoice_document", id, {}, db).catch(() => undefined);
    return Response.json({ deleted: true });
  } catch (error) {
    return failure(error, "Скан не удалился — попробуйте ещё раз");
  }
}
