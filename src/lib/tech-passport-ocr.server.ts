/**
 * Серверное распознавание страницы техпаспорта.
 *
 * Зачем появилось. Пластиковое свидетельство нового образца почти никогда не
 * «печатают в PDF» — его фотографируют. У такого файла нет текстового слоя,
 * сервер возвращал пустую строку, и единственной надеждой оставался tesseract
 * в браузере менеджера: три языковые модели на телефоне, десятки секунд
 * ожидания у стойки и регулярные срывы по таймауту. Ту же работу делает
 * сервер, где есть и время, и память.
 *
 * Модуль намеренно ничего не знает про PDF: на входе — готовая картинка
 * страницы, на выходе — текст и уверенность. Рендер страницы в картинку живёт
 * в tech-passport-pdf.server.ts.
 *
 * Новых зависимостей нет: tesseract.js уже стоит в проекте ради браузерного
 * запасного пути и точно так же работает в Node.
 */
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Worker as TesseractWorker, WorkerOptions } from "tesseract.js";

/** Языки распознавания по умолчанию: документ трёхъязычный. */
export const DEFAULT_OCR_LANGS = "kaz+rus+eng";
/**
 * Отдельный латинский проход. Со смесью kaz+rus+eng модель тянет к кириллице и
 * портит ровно те поля, которые обязаны быть латинскими: VIN и госномер.
 * Второй проход только на английском читает их заметно чище.
 */
export const LATIN_OCR_LANGS = "eng";

export type OcrOutcome =
  | { ok: true; text: string; confidence: number; langs: string; durationMs: number }
  | { ok: false; reason: "disabled" | "timeout" | "failed"; message: string };

type RecognizeOptions = {
  /** Языки одной строкой через плюс, как их понимает tesseract. */
  langs?: string;
  /** Абсолютный момент времени, после которого ждать нельзя. */
  deadline: number;
};

function readEnv(name: string) {
  return (process.env[name] ?? "").trim();
}

/**
 * Распознавание можно выключить одной переменной окружения. Нужно на слабом
 * сервере и на время разбора инцидентов: разбор PDF тогда честно скажет, что
 * текста нет, вместо того чтобы съесть всё время функции.
 */
export function isServerOcrEnabled() {
  return readEnv("TECH_PASSPORT_SERVER_OCR").toLowerCase() !== "off";
}

export function serverOcrLangs() {
  return readEnv("TECH_PASSPORT_OCR_LANGS") || DEFAULT_OCR_LANGS;
}

/**
 * Куда tesseract кладёт скачанные языковые модели. На Vercel запись разрешена
 * только во временный каталог, поэтому значение по умолчанию именно такое; на
 * своём сервере путь стоит увести в постоянный том, чтобы модели скачивались
 * один раз за всю жизнь машины, а не после каждого перезапуска.
 */
function cacheDir() {
  return readEnv("TECH_PASSPORT_OCR_CACHE_DIR") || join(tmpdir(), "nnn-tech-passport-ocr");
}

function workerOptions(): Partial<WorkerOptions> {
  const options: Partial<WorkerOptions> = {
    cachePath: cacheDir(),
    // Логи распознавания шумные и попадают в журнал функции построчно.
    logger: () => {},
    errorHandler: () => {},
  };
  const langPath = readEnv("TECH_PASSPORT_OCR_LANG_PATH");
  if (langPath) {
    options.langPath = langPath;
    // Из сети модели приходят сжатыми, а рядом с приложением их обычно кладут
    // распакованными. Ошибка здесь выглядит как «язык не загрузился», поэтому
    // выбираем по виду пути, а не по догадке.
    options.gzip = /^https?:\/\//i.test(langPath);
  }
  return options;
}

/**
 * Воркеры живут дольше запроса. Первый холодный запуск тянет языковые модели
 * (несколько мегабайт) и почти наверняка не уложится в лимит функции; если
 * бросать воркер после каждого запроса, он не уложится уже никогда. Так же
 * работает и обычный сервер: модели грузятся один раз.
 */
const workers = new Map<string, Promise<TesseractWorker>>();

/**
 * Распознавание упирается в процессор, поэтому запросы выстраиваются в
 * очередь. Параллельный запуск двух воркеров на одной функции только делит
 * одно и то же ядро и приводит к срыву обоих по времени.
 */
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

async function getWorker(langs: string) {
  const existing = workers.get(langs);
  if (existing) return existing;

  const created = (async () => {
    // Каталог кэша должен существовать: tesseract пишет в него напрямую и
    // падает на отсутствующей папке уже после того, как скачал модель.
    await mkdir(cacheDir(), { recursive: true }).catch(() => {});
    const { createWorker } = await import("tesseract.js");
    const worker = await createWorker(langs.split("+"), 1, workerOptions());
    await worker.setParameters({
      // Пробел между полями — единственный разделитель, на который потом
      // опирается разбор, поэтому пробелы сохраняем как есть.
      preserve_interword_spaces: "1",
      // Страницу отдаём растром без метаданных, и без этой подсказки tesseract
      // считает разрешение экранным и хуже распознаёт мелкие цифры.
      user_defined_dpi: "300",
    });
    return worker;
  })();

  workers.set(langs, created);
  // Неудачную загрузку не запоминаем: следующий запрос должен попробовать ещё
  // раз, а не получить тот же отказ из памяти.
  created.catch(() => {
    if (workers.get(langs) === created) workers.delete(langs);
  });
  return created;
}

async function dropWorker(langs: string) {
  const pending = workers.get(langs);
  workers.delete(langs);
  if (!pending) return;
  await pending.then((worker) => worker.terminate()).catch(() => {});
}

function timeoutMessage() {
  return "Распознавание не успело за отведённое время. Попробуйте отправить документ ещё раз — вторая попытка обычно проходит быстрее.";
}

/**
 * Распознаёт одну картинку. Возвращает отказ, а не бросает исключение: разбор
 * документа должен уметь продолжиться с тем, что уже прочитано.
 */
export async function recognizeTechPassportImage(
  image: Uint8Array,
  { langs = serverOcrLangs(), deadline }: RecognizeOptions,
): Promise<OcrOutcome> {
  if (!isServerOcrEnabled()) {
    return { ok: false, reason: "disabled", message: "Распознавание сканов на сервере выключено." };
  }
  if (Date.now() >= deadline) {
    return { ok: false, reason: "timeout", message: timeoutMessage() };
  }

  return enqueue(async () => {
    const startedAt = Date.now();
    if (startedAt >= deadline) {
      return { ok: false, reason: "timeout", message: timeoutMessage() } as const;
    }

    // Ожидание готовности воркера тоже укладывается в срок: на холодном старте
    // скачивание моделей само по себе способно съесть весь лимит функции.
    const acquired = await acquireWorker(langs, deadline);
    if ("failure" in acquired) return acquired.failure;
    const { worker } = acquired;

    try {
      const result = await withDeadline(
        // Фотографию карточки почти всегда снимают с небольшим наклоном;
        // tesseract умеет выправить его сам, и это дешевле, чем потерянная
        // строка.
        worker.recognize(Buffer.from(image), { rotateAuto: true }, { text: true }),
        deadline,
      );
      const text = (result.data.text ?? "").trim();
      const confidence = Number.isFinite(result.data.confidence) ? Math.max(0, Math.min(100, result.data.confidence)) : 0;
      if (!text) {
        return {
          ok: false,
          reason: "failed",
          message: "На странице не удалось разобрать ни одной строки.",
        } as const;
      }
      return { ok: true, text, confidence, langs, durationMs: Date.now() - startedAt } as const;
    } catch (error) {
      // После срыва по времени воркер остаётся с незавершённой задачей и
      // следующий запрос получит чужой ответ, поэтому его приходится гасить.
      await dropWorker(langs);
      if (error instanceof DeadlineError) {
        return { ok: false, reason: "timeout", message: timeoutMessage() } as const;
      }
      return {
        ok: false,
        reason: "failed",
        message: "Страница не распозналась: попробуйте снимок без бликов или пришлите PDF из eGov.",
      } as const;
    }
  });
}

async function acquireWorker(
  langs: string,
  deadline: number,
): Promise<{ worker: TesseractWorker } | { failure: OcrOutcome }> {
  try {
    return { worker: await withDeadline(getWorker(langs), deadline) };
  } catch (error) {
    if (error instanceof DeadlineError) {
      // Воркер не гасим: загрузка моделей продолжится, и следующий запрос
      // застанет его готовым.
      return { failure: { ok: false, reason: "timeout", message: timeoutMessage() } };
    }
    await dropWorker(langs);
    return {
      failure: { ok: false, reason: "failed", message: "Не удалось запустить распознавание на сервере." },
    };
  }
}

/** Гасит воркеры. Нужно тестам и корректной остановке своего сервера. */
export async function releaseTechPassportOcr() {
  await Promise.all([...workers.keys()].map((langs) => dropWorker(langs)));
}

class DeadlineError extends Error {
  constructor() {
    super("deadline");
    this.name = "DeadlineError";
  }
}

function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.reject(new DeadlineError());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError()), left);
    // Таймер не должен держать процесс живым: иначе завершение теста или
    // остановка сервера ждут чужого срока. В типах проекта рядом живут
    // браузерный и серверный setTimeout, поэтому unref спрашиваем осторожно.
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}
