import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

/**
 * Что задание помнит про фильтры.
 *
 * Артикулов механику мало. У коробки фильтр бывает трёх видов: сменный меняют
 * деталью, у несъёмного промывают сетку или меняют поддон в сборе, а у части
 * агрегатов его нет вовсе. Разобранный поддон — не то место, где это
 * выясняют, поэтому пояснение едет в цех вместе с артикулами.
 *
 * Отдельная забота — старые записи. Задания живут неделями, и заказ,
 * оформленный до появления пояснений, механик должен открыть как ни в чём не
 * бывало.
 */

const root = process.cwd();
const serverOnlyStub = pathToFileURL(path.resolve(root, "node_modules/next/dist/compiled/server-only/empty.js")).href;
const dbStub = pathToFileURL(path.resolve(root, "tests/fixtures/db-stub.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "@/lib/db") return { url: dbStub, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      return { url: pathToFileURL(path.resolve(root, `src/${specifier.slice(2)}.ts`)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { parseJobFilterPayload, parseJobFilters, serializeJobFilters } =
  await import("../src/lib/job-filters.server.ts");

const FILTERS = {
  oil: [{ partNumber: "SH-4790", url: "https://example.test/sh", source: "SCT", confidence: "exact" }],
  transmission: [{ partNumber: "SG-1010", url: "https://example.test/sg", source: "SCT", confidence: "exact" }],
};

test("пояснения доезжают до механика вместе с артикулами", () => {
  const notes = { transmission: ["АКПП: фильтр сменный — меняется вместе с жидкостью."] };
  const payload = parseJobFilterPayload(serializeJobFilters(FILTERS, notes));

  assert.deepEqual(payload.filters, FILTERS);
  assert.deepEqual(payload.notes, notes);
});

test("задание без единого артикула всё равно объясняет, что делать с коробкой", () => {
  // Ровно тот случай, ради которого признак и нужен: искать нечего, но и
  // растеряться механику не из-за чего.
  const notes = { transmission: ["Вариатор CVT: фильтр несъёмный. Меняется поддон в сборе либо промывается сетка."] };
  const payload = parseJobFilterPayload(serializeJobFilters({}, notes));

  assert.deepEqual(payload.filters, {});
  assert.equal(payload.notes.transmission?.length, 1);
});

test("задания, оформленные до появления пояснений, открываются как прежде", () => {
  // Старый формат — плоский набор категорий без обёртки.
  const legacy = JSON.stringify(FILTERS);

  assert.deepEqual(parseJobFilters(legacy), FILTERS);
  assert.deepEqual(parseJobFilterPayload(legacy), { filters: FILTERS, notes: {} });
});

test("пустая, битая и чужая запись не роняют открытие задания", () => {
  for (const raw of ["", "   ", "не json", "[1,2,3]", null, undefined, 42]) {
    const payload = parseJobFilterPayload(raw);
    assert.equal(typeof payload.filters, "object");
    assert.equal(typeof payload.notes, "object");
  }
  assert.deepEqual(parseJobFilterPayload("{}"), { filters: {}, notes: {} });
});

test("старый разбор продолжает отдавать только артикулы", () => {
  // Им пользуется карточка клиента: пояснения там ни к чему, а изменение
  // формата не должно её задеть.
  const raw = serializeJobFilters(FILTERS, { transmission: ["что-то важное"] });

  assert.deepEqual(parseJobFilters(raw), FILTERS);
});
