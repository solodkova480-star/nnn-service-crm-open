import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const projectRoot = path.resolve(import.meta.dirname, "..");
const serverOnlyStub = pathToFileURL(path.join(projectRoot, "node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const target = specifier.endsWith(".json") ? specifier.slice(2) : `${specifier.slice(2)}.ts`;
      const url = pathToFileURL(path.join(projectRoot, "src", target)).href;
      return target.endsWith(".json") ? { url, shortCircuit: true, importAttributes: { type: "json" } } : { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { candidatesFromAnswer, oemBrandMatchesMake } = await import("../src/lib/ai-filters.server.ts");

/**
 * OEM-номера от ИИ — заявка, не ответ. Формальные проверки отсеивают мусор до
 * похода в SCT, а марка OEM в каталоге должна совпадать с маркой машины (или
 * её альянсом): фильтр Kia в каталоге числится за HYUNDAI.
 */

test("заявки ИИ: только похожие на номер, со ссылкой не на форум, без дублей", () => {
  const candidates = candidatesFromAnswer({
    found: true,
    filters: {
      oil: [
        { oem: "26350-2M000", note: "картридж", sourceUrl: "https://www.kia.com/cn/parts" },
        { oem: "26350-2M000", sourceUrl: "https://parts.kia.com/x" },
        { oem: "??", sourceUrl: "https://www.kia.com/" },
        { oem: "26300-35505", sourceUrl: "https://www.drive2.ru/l/123" },
        { oem: "26300-35505", sourceUrl: "нет ссылки" },
      ],
      air: [{ oem: "28113-q6000", sourceUrl: "https://ownersmanual.kia.com/x" }],
      cabin: [],
    },
  });
  assert.deepEqual(candidates.map((item) => [item.category, item.oem]), [["oil", "26350-2M000"], ["air", "28113-Q6000"]]);
  assert.equal(candidates[0].note, "картридж");
  assert.deepEqual(candidatesFromAnswer(null), []);
  assert.deepEqual(candidatesFromAnswer({ found: false }), []);
});

test("марка OEM в SCT сверяется с маркой машины через альянсы", () => {
  assert.equal(oemBrandMatchesMake("HYUNDAI", "Kia"), true, "Hyundai/Kia — общие номера");
  assert.equal(oemBrandMatchesMake("KIA", "Kia"), true);
  assert.equal(oemBrandMatchesMake("LEXUS", "Toyota"), true);
  assert.equal(oemBrandMatchesMake("VAG", "Volkswagen"), false, "чужая подпись не проходит");
  assert.equal(oemBrandMatchesMake("TOYOTA", "Kia"), false, "фильтр Toyota под Kia — выдумка");
  assert.equal(oemBrandMatchesMake("GREAT WALL", "Haval"), true);
  assert.equal(oemBrandMatchesMake("", "Kia"), false);
});
