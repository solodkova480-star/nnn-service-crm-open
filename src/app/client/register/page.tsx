"use client";

import { extractVin, parseTechPassport, parseTechPassportText } from "@/lib/tech-passport-parser";
import { assessPassportFields, passportSourceContext, passportValues } from "@/lib/tech-passport-quality";
import {
  ArrowRight,
  CarFront,
  Check,
  FileScan,
  Gauge,
  LoaderCircle,
  LockKeyhole,
  ScanText,
  ShieldCheck,
  Sparkles,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

type VehicleLookup = {
  applications: Array<{ make: string; model: string; yearRange: string }>;
  vehicle: null | { make: string; model: string; modelYear: string };
};

type VehicleImage = { imageUrl: string; sourcePageUrl: string; licenseName: string; matchConfidence: "exact_year" | "model" | "fallback" };
type PassportFields = ReturnType<typeof parseTechPassportText>;
type ServerPdfPassportResult = {
  hash: string;
  parsed: PassportFields;
  confidence: number;
  fieldsFound: boolean;
  pageCount: number;
  source: "server_pdf_text";
};

type FormState = {
  name: string;
  phone: string;
  vin: string;
  plate: string;
  make: string;
  model: string;
  year: string;
  color: string;
  /**
   * Объём и мощность двигателя. Своего поля на экране у них нет — клиент их
   * не вводит, — но из техпаспорта они читаются наравне с маркой и годом, и
   * без них карточка машины уходит в CRM наполовину пустой: подбор теряет два
   * признака, по которым и различаются модификации одной модели.
   */
  engineDisplacementCc: string;
  enginePowerKw: string;
  mileageKm: string;
};

const initialForm: FormState = {
  name: "",
  phone: "",
  vin: "",
  plate: "",
  make: "",
  model: "",
  year: "",
  color: "",
  engineDisplacementCc: "",
  enginePowerKw: "",
  mileageKm: "",
};

async function sha256(file: File) {
  if (!globalThis.crypto?.subtle) throw new Error("secure-hash-unavailable");
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isPdfFile(file: File | null) {
  return Boolean(file && (file.type === "application/pdf" || /\.pdf$/i.test(file.name)));
}

async function parsePdfOnServer(file: File): Promise<{ result: ServerPdfPassportResult | null; warning: string }> {
  try {
    const body = new FormData();
    body.set("document", file, file.name);
    const response = await fetch("/api/client/tech-passport", { method: "POST", body });
    const payload = await response.json() as ServerPdfPassportResult & { error?: string };
    if (!response.ok) return { result: null, warning: payload.error ?? "Серверное чтение PDF недоступно" };
    return { result: payload, warning: "" };
  } catch {
    return { result: null, warning: "Не удалось связаться с сервером: используем резервное распознавание на устройстве" };
  }
}

async function renderPdfForOcr(file: File) {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const pdf = await loadingTask.promise;
  const pageCount = Math.min(pdf.numPages, 2);
  const pages: Blob[] = [];
  const textPages: string[] = [];

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const textContent = await page.getTextContent();
    textPages.push(textContent.items.map((item) => "str" in item ? item.str : "").join(" "));
    const viewport = page.getViewport({ scale: 2.25 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const canvasContext = canvas.getContext("2d", { alpha: false });
    if (!canvasContext) throw new Error("Canvas unavailable");
    await page.render({ canvas, canvasContext, viewport }).promise;
    const image = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PDF render failed")), "image/png", 1);
    });
    pages.push(image);
    page.cleanup();
  }

  await pdf.cleanup();
  await loadingTask.destroy();
  return { pages, text: textPages.join("\n") };
}

export default function ClientRegistrationPage() {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState("");
  const [form, setForm] = useState(initialForm);
  const [stage, setStage] = useState<"upload" | "confirm" | "done">("upload");
  const [progress, setProgress] = useState(0);
  const [confidence, setConfidence] = useState(0);
  const [documentHash, setDocumentHash] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [scanNote, setScanNote] = useState("");
  const [vehicleAccessToken, setVehicleAccessToken] = useState("");
  const [vehicleImage, setVehicleImage] = useState<VehicleImage | null>(null);

  useEffect(() => {
    return () => { if (preview) URL.revokeObjectURL(preview); };
  }, [preview]);

  useEffect(() => {
    if (stage !== "confirm" || !form.make.trim() || !form.model.trim()) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      fetch("/api/vehicles/image", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ make: form.make, model: form.model, year: form.year ? Number(form.year) : null }),
        signal: controller.signal,
      }).then((response) => response.ok ? response.json() : null)
        .then((payload: { image?: VehicleImage | null } | null) => { if (payload?.image) setVehicleImage(payload.image); })
        .catch(() => undefined);
    }, 350);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [form.make, form.model, form.year, stage]);

  const carTitle = useMemo(() => [form.make, form.model].filter(Boolean).join(" ") || "Ваш автомобиль", [form.make, form.model]);

  function update(key: keyof FormState, value: string) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function selectFile(nextFile: File | null) {
    if (nextFile && nextFile.size > 8 * 1024 * 1024) {
      setError("Файл больше 8 МБ. Сожмите PDF или фото и попробуйте снова.");
      return;
    }
    setError("");
    setScanNote("");
    setFile(nextFile);
    setPreview(nextFile ? URL.createObjectURL(nextFile) : "");
  }

  async function lookupVin(vin: string, hints: Partial<Pick<FormState, "make" | "model" | "year">> = {}) {
    if (vin.replace(/[^A-Z0-9]/gi, "").length < 6) return;
    const response = await fetch("/api/vehicles/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vin, make: hints.make, model: hints.model, year: hints.year }),
    });
    if (!response.ok) return;
    const result = await response.json() as VehicleLookup;
    const application = result.applications[0];
    setForm((current) => ({
      ...current,
      make: application?.make || result.vehicle?.make || current.make,
      model: application?.model || result.vehicle?.model || current.model,
      year: result.vehicle?.modelYear || current.year,
    }));
  }

  async function scanDocument() {
    if (!file) return;
    setBusy(true);
    setError("");
    setScanNote("");
    setProgress(4);
    try {
      const isPdf = isPdfFile(file);
      const serverPdf = isPdf ? await parsePdfOnServer(file) : { result: null, warning: "" };
      const hash = serverPdf.result?.hash || await sha256(file);
      setDocumentHash(hash);
      let parsed = serverPdf.result?.parsed;
      let documentConfidence = serverPdf.result?.confidence ?? 0;

      if (!serverPdf.result?.fieldsFound) {
        const pdfResult = isPdf ? await renderPdfForOcr(file) : null;
        let recognizedText = pdfResult?.text ?? "";
        documentConfidence = 0;

        if (!extractVin(recognizedText)) {
          const { createWorker } = await import("tesseract.js");
          const ocrPages = pdfResult?.pages ?? [file];
          const worker = await createWorker(["kaz", "rus", "eng"], 1, {
            logger: (message) => {
              if (message.status === "recognizing text") setProgress(Math.max(8, Math.round(message.progress * 90)));
            },
          });
          const recognized = [];
          try {
            for (let index = 0; index < ocrPages.length; index += 1) {
              const result = await worker.recognize(ocrPages[index]);
              recognized.push(result.data);
              setProgress(Math.round(((index + 1) / ocrPages.length) * 100));
            }
          } finally {
            await worker.terminate();
          }
          recognizedText = [recognizedText, ...recognized.map((page) => page.text)].filter(Boolean).join("\n");
        }
        // Уверенность считается теми же проверками, что и на стойке менеджера.
        // Прежде здесь стояли две самодельные меры, и обе врали. Первая — «есть
        // VIN, значит 99»: она одинаково хвалила чистое чтение и номер бланка,
        // принятый за VIN. Вторая — средняя уверенность распознавания: она
        // говорит о чёткости букв, а не о том, что прочитан именно VIN, и
        // чистый снимок чужого документа получал по ней высокий балл. По этому
        // числу маршрут регистрации решает, помечать ли машину на ручную
        // проверку владельцем.
        const parse = parseTechPassport(recognizedText);
        const quality = assessPassportFields(parse.values, {}, passportSourceContext(parse));
        parsed = passportValues(quality) as PassportFields;
        documentConfidence = quality.confidence;
      }

      if (!parsed) throw new Error("no-fields");
      const { vin, plate, year, color, make, model, ownerName, engineDisplacementCc, enginePowerKw } = parsed;
      setConfidence(documentConfidence);
      setForm((current) => ({ ...current, name: ownerName || current.name, vin, plate, year, color, make, model, engineDisplacementCc, enginePowerKw }));
      if (serverPdf.result) setScanNote(`PDF прочитан на сервере · ${serverPdf.result.pageCount} стр. · файл не сохраняется`);
      else if (serverPdf.warning) setScanNote(`${serverPdf.warning}. Данные распознаны резервным способом.`);
      else setScanNote("Данные распознаны на устройстве · файл не сохраняется");
      setStage("confirm");
      // Уточнение машины по VIN — необязательный шаг: документ уже прочитан и
      // поля заполнены. Прежде обрыв сети на этом месте улетал в общий
      // обработчик, и клиент видел «фото не распозналось, 0 %» поверх верно
      // прочитанного техпаспорта.
      if (vin) await lookupVin(vin, { make, model, year }).catch(() => undefined);
    } catch {
      setConfidence(0);
      setStage("confirm");
      setError("Фото не распозналось автоматически. Заполните данные вручную — контрольный хэш документа уже сохранён.");
    } finally {
      setBusy(false);
      setProgress(0);
    }
  }

  async function register(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) return;
    // Без контрольного хэша машину заводить нельзя, но и молчать нельзя:
    // кнопка просто переставала работать, а текст рядом уверял, что хэш уже
    // сохранён. Хэш не считается там, где страницу открыли не по защищённой
    // ссылке, — об этом и говорим.
    if (!documentHash) {
      setError("Контрольный хэш документа не посчитан — откройте страницу по защищённой ссылке (https) и загрузите техпаспорт ещё раз.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/client/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          year: form.year ? Number(form.year) : null,
          engineDisplacementCc: form.engineDisplacementCc ? Math.round(Number(form.engineDisplacementCc)) : null,
          enginePowerKw: form.enginePowerKw ? Math.round(Number(form.enginePowerKw)) : null,
          mileageKm: Number(form.mileageKm),
          documentSha256: documentHash,
          originalName: file.name,
          parseConfidence: confidence,
        }),
      });
      const payload = await response.json() as { vehicleId?: number; vehicleAccessToken?: string; error?: string };
      if (!response.ok || !payload.vehicleId || !payload.vehicleAccessToken) throw new Error(payload.error ?? "Не удалось сохранить автомобиль");
      setVehicleAccessToken(payload.vehicleAccessToken);
      setStage("done");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось сохранить автомобиль");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="app-shell registration-theme">
      <section className="registration-hero">
        <div>
          <span className="eyebrow">Личный гараж NNN SERVICE</span>
          <h1>{stage === "done" ? "Машина добавлена" : "Добавьте автомобиль за пару минут"}</h1>
          <p>Сфотографируйте техпаспорт или загрузите PDF — VIN либо FRAME распознается на устройстве, а марка и модель подтянутся из автомобильной базы.</p>
        </div>
        <div className="registration-steps" aria-label="Этапы регистрации">
          <span className="active"><i>1</i> Техпаспорт</span>
          <b />
          <span className={stage !== "upload" ? "active" : ""}><i>2</i> Проверка</span>
          <b />
          <span className={stage === "done" ? "active" : ""}><i>3</i> Гараж</span>
        </div>
      </section>

      {stage === "upload" && (
        <section className="registration-grid">
          <article className="panel document-card">
            <span className="eyebrow">Шаг 1 · сканирование</span>
            <h2>Загрузите техпаспорт</h2>
            <p>Подойдёт чёткое фото или PDF. Из пункта 11 автоматически заполним ФИО владельца; сам файл техпаспорта не сохраняется.</p>
            <label className={`passport-drop ${preview ? "has-preview" : ""}`}>
              {preview && !isPdfFile(file) ? (
                <>
                  {/* Local blob URL selected by this user. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={preview} alt="Предпросмотр техпаспорта" />
                </>
              ) : isPdfFile(file) ? (
                <><FileScan size={34} /><strong>{file?.name ?? "PDF"}</strong><small>PDF выбран · распознаем первые 2 страницы</small></>
              ) : <><Upload size={30} /><strong>Снять фото или выбрать файл</strong><small>JPG, PNG, WEBP или PDF · до 8 МБ</small></>}
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" onChange={(event) => selectFile(event.target.files?.[0] ?? null)} />
            </label>
            <button className="primary-button" type="button" disabled={!file || busy} onClick={scanDocument}>
              {busy ? <><LoaderCircle className="spin" /> Распознаём · {progress}%</> : <><ScanText /> Распознать автомобиль</>}
            </button>
            {error && <div className="error-box">{error}</div>}
            {scanNote && <p className="security-note"><LockKeyhole size={16} /> {scanNote}</p>}
            <p className="security-note"><LockKeyhole size={16} /> Фото и PDF не сохраняются в CRM: передаются только подтверждённые данные автомобиля и контрольный хэш файла.</p>
          </article>

          <article className="registration-preview dark-card">
            <span className="preview-glow" />
            <div className="floating-scan"><FileScan /><span>Ищем VIN / FRAME</span></div>
            <CarFront className="car-outline" strokeWidth={1.15} />
            <div><span>После сканирования</span><h2>Здесь появится ваша машина</h2><p>Марка · модель · год · госномер</p></div>
          </article>
        </section>
      )}

      {stage === "confirm" && (
        <form className="registration-grid" onSubmit={register}>
          <section className="stack">
            <article className="vehicle-card dark-card registered-vehicle-card">
              {vehicleImage && <>
                {/* Wikimedia thumbnail selected and validated by the backend. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="vehicle-photo" src={vehicleImage.imageUrl} alt={carTitle} />
                <span className="vehicle-photo-shade" />
              </>}
              <div className="vehicle-top"><span className="vehicle-icon"><CarFront size={28} /></span><span className="plate">{form.plate || "ГОСНОМЕР"}</span></div>
              <div><span className="muted-light">{form.year || "Год не найден"} · {form.color || "Цвет не найден"} · VIN/FRAME …{form.vin.slice(-6) || "—"}</span><h2>{carTitle}</h2></div>
              <div className="vehicle-stats"><div><Gauge /><span>Пробег<strong>{form.mileageKm ? `${Number(form.mileageKm).toLocaleString("ru-KZ")} км` : "Укажите ниже"}</strong></span></div><div><Sparkles /><span>Распознавание<strong>{confidence}% · проверьте поля</strong></span></div></div>
              {vehicleImage && <a className="vehicle-photo-credit" href={vehicleImage.sourcePageUrl} target="_blank" rel="noreferrer">Фото: Wikimedia Commons · {vehicleImage.licenseName || "открытая лицензия"}</a>}
            </article>
            <article className="panel mileage-explainer">
              <ShieldCheck />
              <div><strong>Сейчас пробег записывается со слов клиента</strong><p>При первой замене механик сверит одометр. Только после этого показание получит статус «подтверждено сервисом».</p></div>
            </article>
          </section>

          <article className="panel confirm-card">
            <span className="eyebrow">Шаг 2 · подтверждение</span>
            <h2>Проверьте данные</h2>
            <div className="registration-fields two-cols">
              <label><span>ФИО владельца · пункт 11</span><input value={form.name} onChange={(e) => update("name", e.target.value)} required /></label>
              <label><span>Телефон</span><input type="tel" placeholder="+7 777 000 00 00" value={form.phone} onChange={(e) => update("phone", e.target.value)} required /></label>
              <label className="wide"><span>VIN / FRAME / номер кузова</span><input className="mono-input" minLength={6} maxLength={20} pattern="[A-Za-z0-9-]+" value={form.vin} onBlur={() => void lookupVin(form.vin)} onChange={(e) => update("vin", e.target.value.toUpperCase())} required /></label>
              <label><span>Госномер</span><input value={form.plate} onChange={(e) => update("plate", e.target.value.toUpperCase())} required /></label>
              <label><span>Год</span><input type="number" min="1950" max={new Date().getFullYear() + 1} value={form.year} onChange={(e) => update("year", e.target.value)} /></label>
              <label><span>Цвет · пункт 8</span><input value={form.color} onChange={(e) => update("color", e.target.value.toUpperCase())} required /></label>
              <label><span>Марка</span><input value={form.make} onChange={(e) => update("make", e.target.value)} required /></label>
              <label><span>Модель</span><input value={form.model} onChange={(e) => update("model", e.target.value)} required /></label>
              <label className="wide mileage-input"><span>Текущий пробег со слов клиента</span><div><input type="number" min="0" max="5000000" value={form.mileageKm} onChange={(e) => update("mileageKm", e.target.value)} required /><em>км</em></div></label>
            </div>
            <button className="primary-button" disabled={busy}>{busy ? <><LoaderCircle className="spin" /> Сохраняем…</> : <>Добавить в мой гараж <ArrowRight /></>}</button>
            <button className="text-button" type="button" onClick={() => setStage("upload")}>Переснять техпаспорт</button>
            {error && <div className="error-box">{error}</div>}
          </article>
        </form>
      )}

      {stage === "done" && (
        <section className="registration-complete panel">
          <span className="success-seal"><Check size={30} /></span>
          <span className="eyebrow">Готово · личный гараж создан</span>
          <h2>{carTitle}</h2>
          <p>{form.plate} · {form.color} · пробег {Number(form.mileageKm).toLocaleString("ru-KZ")} км пока отмечен как «со слов клиента».</p>
          <a className="primary-button" href={`/client?token=${encodeURIComponent(vehicleAccessToken)}`}>Открыть карточку автомобиля <ArrowRight /></a>
        </section>
      )}
    </main>
  );
}
