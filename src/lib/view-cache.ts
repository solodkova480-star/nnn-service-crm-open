/**
 * Память экрана между переходами.
 *
 * Панели живут на разных адресах: приёмка, кабинет владельца, механик. Переход
 * между ними размонтирует страницу целиком, и при возврате она начинает с
 * пустого места — «Собираем показатели…», запрос, ожидание. Для владельца,
 * который ходит туда-обратно по десять раз за смену, это выглядело так, будто
 * сервис каждый раз загружается заново, хотя в данных ничего не менялось. А
 * если запрос в этот момент срывался, вместо цифр он получал ошибку.
 *
 * Здесь лежит последний удачный ответ. При возврате экран показывает его сразу
 * и молча обновляет в фоне: цифры на экране всегда есть, свежие приходят через
 * мгновение.
 *
 * Хранилище — sessionStorage: переживает переходы и перезагрузку вкладки, но не
 * переживает закрытие браузера и не течёт на другие вкладки. Данные сервиса
 * (выручка, клиенты) на чужом компьютере после закрытия вкладки не остаются.
 */

const PREFIX = "nnn:view:";
/** Дольше этого показывать старое нельзя: лучше честное ожидание, чем вчерашние цифры. */
const MAX_AGE_MS = 10 * 60_000;

type Entry<T> = { value: T; savedAt: number };

/** Снимок живёт и в памяти вкладки: обращение к sessionStorage на каждый рендер — лишняя работа. */
const memory = new Map<string, Entry<unknown>>();

export function readViewCache<T>(key: string): T | null {
  const full = PREFIX + key;
  const fromMemory = memory.get(full) as Entry<T> | undefined;
  if (fromMemory && Date.now() - fromMemory.savedAt < MAX_AGE_MS) return fromMemory.value;

  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(full);
    if (!raw) return null;
    const entry = JSON.parse(raw) as Entry<T>;
    if (!entry || typeof entry.savedAt !== "number" || Date.now() - entry.savedAt >= MAX_AGE_MS) {
      window.sessionStorage.removeItem(full);
      return null;
    }
    memory.set(full, entry);
    return entry.value;
  } catch {
    // Приватный режим, переполненное хранилище, чужой формат — экран просто
    // загрузится обычным способом.
    return null;
  }
}

export function writeViewCache<T>(key: string, value: T): void {
  const full = PREFIX + key;
  const entry: Entry<T> = { value, savedAt: Date.now() };
  memory.set(full, entry);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(full, JSON.stringify(entry));
  } catch {
    // Не поместилось — ничего страшного, останется память вкладки.
  }
}

export function clearViewCache(key: string): void {
  const full = PREFIX + key;
  memory.delete(full);
  if (typeof window === "undefined") return;
  try { window.sessionStorage.removeItem(full); } catch { /* нечего чистить */ }
}
