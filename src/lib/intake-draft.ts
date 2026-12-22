/**
 * Незаконченная приёмка, которая переживает уход на другую страницу.
 *
 * Менеджер набивает клиента, уходит посмотреть остатки к владельцу,
 * возвращается — и форма пуста: переход между страницами пересоздаёт экран, а
 * введённое жило только в памяти. Человек набирал VIN и телефон заново.
 *
 * Черновик лежит в хранилище браузера, а не вкладки. Хранилище вкладки покрывало
 * только переход внутри одной вкладки, а на стойке обычнее другое: вкладку
 * закрыли, браузер упал, «Обзор владельца» открыли Ctrl+кликом и продолжили
 * приёмку в новой вкладке — и всё набранное пропадало. Возраст по-прежнему
 * ограничен сутками, и именно он не даёт вчерашней брошенной приёмке всплыть
 * поверх сегодняшней.
 *
 * Хранилище передаётся параметром — так эту логику можно проверить тестом, не
 * поднимая браузер, и так она не падает там, где хранилища нет вовсе.
 */

export const DRAFT_KEY = "nnn-manager-intake-draft";
export const DRAFT_MAX_AGE_MS = 24 * 60 * 60_000;

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Кроме полей формы черновик несёт «extra» — всё, что экран восстановить сам не
 * может: распознанный техпаспорт (хеш и имя файла, не сам файл), выбранные
 * масла и объёмы, механик, сумма и способ оплаты, открытая вкладка. Без этого
 * менеджер, вернувшийся от владельца, видел восстановленного клиента, но пустую
 * плашку техпаспорта — и заново грузил PDF, потому что для новой машины без
 * него заказ не оформляется. Состав extra задаёт экран приёмки: этот модуль
 * только сохраняет и отдаёт его как есть.
 */
export type IntakeDraft<TForm, TExtra = unknown> = { form: TForm; scope: string; savedAt: number; extra?: TExtra };

function storageOrNull(storage?: DraftStorage): DraftStorage | null {
  if (storage) return storage;
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    // Приватный режим и запрет на хранилище: приёмка важнее черновика.
    return null;
  }
}

export function readIntakeDraft<TForm, TExtra = unknown>(storage?: DraftStorage, now = Date.now()): IntakeDraft<TForm, TExtra> | null {
  const store = storageOrNull(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(DRAFT_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw) as IntakeDraft<TForm, TExtra>;
    if (!draft?.form || typeof draft.savedAt !== "number") return null;
    if (now - draft.savedAt > DRAFT_MAX_AGE_MS) {
      // Вчерашняя приёмка — уже не работа, а мусор: убираем сразу.
      store.removeItem(DRAFT_KEY);
      return null;
    }
    return draft;
  } catch {
    return null;
  }
}

/**
 * Пустую форму не храним: иначе после «Принять следующего клиента» черновик
 * остался бы жить и предлагал восстановить ничто.
 */
export function writeIntakeDraft<TForm, TExtra = unknown>(
  draft: { form: TForm; scope: string; isEmpty: boolean; extra?: TExtra },
  storage?: DraftStorage,
  now = Date.now(),
): void {
  const store = storageOrNull(storage);
  if (!store) return;
  try {
    if (draft.isEmpty) { store.removeItem(DRAFT_KEY); return; }
    store.setItem(DRAFT_KEY, JSON.stringify({ form: draft.form, scope: draft.scope, savedAt: now, extra: draft.extra }));
  } catch {
    // Хранилище переполнено или запрещено — приёмка работает как раньше.
  }
}

export function clearIntakeDraft(storage?: DraftStorage): void {
  const store = storageOrNull(storage);
  if (!store) return;
  try { store.removeItem(DRAFT_KEY); } catch { /* нечего чистить */ }
}
