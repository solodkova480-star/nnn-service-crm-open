import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { APP_VERSION_PATH, isNewerBuild, readVersion } from "../src/lib/app-version.ts";
import { GET } from "../src/app/api/version/route.ts";

/**
 * Плашка «Вышла новая версия» (06.11.2026): открытая с утра вкладка узнаёт,
 * что сервер уже отдаёт другую сборку, и просит обновить страницу.
 */

const projectRoot = path.resolve(import.meta.dirname, "..");

test("номер сборки: читается только непустая строка", () => {
  assert.equal(readVersion({ version: "ab12cd34ef56" }), "ab12cd34ef56");
  assert.equal(readVersion({ version: null }), null, "сервер своей сборки не знает");
  assert.equal(readVersion({ version: "  " }), null);
  assert.equal(readVersion(null), null);
  assert.equal(readVersion("ab12"), null);
});

test("плашка — только когда обе сборки известны и различаются", () => {
  assert.equal(isNewerBuild("aaa", "bbb"), true);
  assert.equal(isNewerBuild("aaa", "aaa"), false);
  assert.equal(isNewerBuild(null, "bbb"), false, "точки отсчёта ещё нет");
  assert.equal(isNewerBuild("aaa", null), false, "сервер ответил без номера — не пугаем");
});

test("маршрут отдаёт отпечаток деплоя, а не сам номер, и без кэша", async () => {
  const saved = { id: process.env.VERCEL_DEPLOYMENT_ID, url: process.env.VERCEL_URL, sha: process.env.VERCEL_GIT_COMMIT_SHA, app: process.env.APP_VERSION };
  try {
    delete process.env.VERCEL_URL; delete process.env.VERCEL_GIT_COMMIT_SHA; delete process.env.APP_VERSION;
    process.env.VERCEL_DEPLOYMENT_ID = "dpl_first";
    const first = GET();
    assert.match(first.headers.get("cache-control") ?? "", /no-store/);
    const firstVersion = readVersion(await first.json());
    assert.match(firstVersion ?? "", /^[0-9a-f]{12}$/);
    assert.ok(!firstVersion?.includes("dpl_"), "номер деплоя наружу не уходит");

    process.env.VERCEL_DEPLOYMENT_ID = "dpl_second";
    const secondVersion = readVersion(await GET().json());
    assert.equal(isNewerBuild(firstVersion, secondVersion), true, "новый деплой — новый отпечаток");

    delete process.env.VERCEL_DEPLOYMENT_ID;
    assert.equal(readVersion(await GET().json()), null, "локально номера нет — плашка молчит");
  } finally {
    for (const [key, value] of [["VERCEL_DEPLOYMENT_ID", saved.id], ["VERCEL_URL", saved.url], ["VERCEL_GIT_COMMIT_SHA", saved.sha], ["APP_VERSION", saved.app]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("фоновая сверка сборки не поднимает полосу «Нет связи» и висит на каждой странице", () => {
  const guard = fs.readFileSync(path.join(projectRoot, "src/components/network-guard.tsx"), "utf8");
  assert.match(guard, /isBackgroundCheck\(input\)\) return original\(input, init\)/, "страж сети пропускает сверку сборки мимо себя");
  assert.equal(APP_VERSION_PATH, "/api/version");
  assert.ok(fs.existsSync(path.join(projectRoot, "src/app/api/version/route.ts")), "маршрут лежит там, куда стучится плашка");
  const layout = fs.readFileSync(path.join(projectRoot, "src/app/layout.tsx"), "utf8");
  assert.match(layout, /<UpdateBanner \/>/, "плашка в общем шаблоне — и у стойки, и у механика, и в кабинете клиента");
});
