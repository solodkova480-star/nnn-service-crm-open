import assert from "node:assert/strict";
import test from "node:test";
import {
  readIntakeDraft,
  writeIntakeDraft,
  clearIntakeDraft,
  DRAFT_KEY,
  DRAFT_MAX_AGE_MS,
  type DraftStorage,
} from "../src/lib/intake-draft.ts";

/**
 * Незаконченная приёмка.
 *
 * Менеджер набивает клиента, уходит к владельцу посмотреть остатки и
 * возвращается — введённое должно остаться на месте, в том числе если вкладку
 * закрыли и открыли заново. Но и лишнего храниться не должно: пустая форма и
 * вчерашний брошенный черновик — это мусор, из-за которого потом оформят не то,
 * поэтому старше суток черновик не живёт.
 */

function storage(initial: Record<string, string> = {}): DraftStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = value; },
    removeItem: (key: string) => { delete data[key]; },
  };
}

const form = { name: "Айдос", phone: "+77011234567", vin: "JTDBR32E630123456", plate: "777 ABC 02" };

test("введённое возвращается после перехода на другую страницу", () => {
  const store = storage();
  writeIntakeDraft({ form, scope: "both", isEmpty: false }, store);
  const restored = readIntakeDraft<typeof form>(store);
  assert.deepEqual(restored?.form, form, "VIN и телефон не должны набираться заново");
  assert.equal(restored?.scope, "both", "выбранные работы тоже сохраняются");
});

test("пустая форма не хранится — восстанавливать нечего", () => {
  const store = storage();
  writeIntakeDraft({ form: {}, scope: "engine", isEmpty: true }, store);
  assert.equal(store.data[DRAFT_KEY], undefined);
  assert.equal(readIntakeDraft(store), null);
});

test("вчерашний черновик не всплывает поверх сегодняшней работы", () => {
  const store = storage();
  const yesterday = Date.now() - DRAFT_MAX_AGE_MS - 60_000;
  writeIntakeDraft({ form, scope: "engine", isEmpty: false }, store, yesterday);
  assert.equal(readIntakeDraft(store), null, "брошенная приёмка суточной давности не предлагается");
  assert.equal(store.data[DRAFT_KEY], undefined, "и убирается из хранилища, а не копится");
});

test("оформленный заказ забирает черновик с собой", () => {
  const store = storage();
  writeIntakeDraft({ form, scope: "engine", isEmpty: false }, store);
  clearIntakeDraft(store);
  assert.equal(readIntakeDraft(store), null);
});

test("испорченная запись не ломает приёмку", () => {
  assert.equal(readIntakeDraft(storage({ [DRAFT_KEY]: "{не json" })), null);
  assert.equal(readIntakeDraft(storage({ [DRAFT_KEY]: '{"savedAt":"вчера"}' })), null);
  assert.equal(readIntakeDraft(storage({ [DRAFT_KEY]: "{}" })), null);
});

test("запрет на хранилище не мешает работать", () => {
  const locked: DraftStorage = {
    getItem: () => { throw new Error("хранилище запрещено"); },
    setItem: () => { throw new Error("хранилище запрещено"); },
    removeItem: () => { throw new Error("хранилище запрещено"); },
  };
  assert.equal(readIntakeDraft(locked), null);
  assert.doesNotThrow(() => writeIntakeDraft({ form, scope: "engine", isEmpty: false }, locked));
  assert.doesNotThrow(() => clearIntakeDraft(locked));
});
