import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/**
 * Фото фильтров: /api/parts/photo и part-photo.server.
 *
 * Главное здесь — безопасность и кэш: наружу уходит только картинка с
 * sct-catalogue.de, что бы ни лежало в кэше и что бы ни ответил каталог;
 * найденное и «не нашли» запоминаются, и повторный показ в сеть не ходит.
 * Сеть подменена целиком: неожиданный запрос — ошибка связи.
 *
 * Запуск: node --test --experimental-strip-types tests/part-photo.test.ts
 */

delete process.env.REDIS_URL;
delete process.env.VERCEL;
delete process.env.SUPABASE_DB_URL;
delete process.env.ALLOW_INSECURE_LOCAL_DEV;
process.env.STAFF_SESSION_SECRET = "test-staff-secret-for-part-photo-0123456789";
process.env.MANAGER_ACCESS_PIN = "manager-pin-0123456789";
process.env.OWNER_ACCESS_PIN = "owner-pin-0123456789";

const serverOnlyStub = pathToFileURL(path.resolve("node_modules/next/dist/compiled/server-only/empty.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: serverOnlyStub, shortCircuit: true };
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) return { url: pathToFileURL(path.resolve(`src/${specifier.slice(2)}.ts`)).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const photos = await import("../src/lib/part-photo.server.ts");
const { cacheGet, cacheSet, clearMemoryCache } = await import("../src/lib/cache.server.ts");
const { sctProducts } = await import("../src/lib/sct-filter.server.ts");
const { createStaffSession, STAFF_COOKIE_NAME } = await import("../src/lib/staff-auth.ts");
const route = await import("../src/app/api/parts/photo/route.ts");

const SCT = "https://sct-catalogue.de";
const DIR = `${SCT}/imgbank/Image/public/images/Bilder_Filtr/`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 1, 2, 3, 4]);

type Handler = (init?: RequestInit) => Response | Promise<Response>;
const realFetch = globalThis.fetch;
let calls: string[] = [];
/** Сеть по списку адресов; всё остальное — обрыв связи. */
function network(routes: Record<string, Handler> = {}) {
  calls = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    calls.push(url);
    const handler = routes[url];
    if (!handler) throw new TypeError(`неожиданный запрос ${url}`);
    return handler(init);
  }) as typeof fetch;
}
const jpeg: Handler = () => new Response(JPEG, { status: 200, headers: { "Content-Type": "image/jpeg" } });
/** Так сайт каталога отвечает на несуществующий файл: 200 и своя HTML-страница. */
const spaPage: Handler = () => new Response("<!DOCTYPE html><html><body><div id=app></div></body></html>", { status: 200, headers: { "Content-Type": "text/html; charset=UTF-8" } });
const json = (body: unknown): Handler => () => Response.json(body);
const searchUrl = (query: string) => `${SCT}/productsSearch?query=${encodeURIComponent(query)}&limit=20`;
const searchProduct = (article: string, matchType: string, extra: Record<string, unknown> = {}) => ({
  id: 1, code_name: article, name: "Oil Filter", cats: { en: ["Oil Filter"] }, matchType, replaced_by: [], ...extra,
});

async function eventually<T>(read: () => Promise<T | null>, ms = 1_000): Promise<T | null> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== null || Date.now() > until) return value;
    await sleep(10);
  }
}

test.beforeEach(() => {
  clearMemoryCache();
  photos.resetPartPhotoState();
  network();
});
test.after(() => { globalThis.fetch = realFetch; });

test("код нормализуется: регистр, пробелы, точки, дефисы и слеши ничего не значат", () => {
  assert.equal(photos.normalizePartPhotoCode("SM 106"), "SM106");
  assert.equal(photos.normalizePartPhotoCode("sm-106"), "SM106");
  assert.equal(photos.normalizePartPhotoCode("W 712/75"), "W71275");
  assert.equal(photos.normalizePartPhotoCode("90915-YZZE1"), "90915YZZE1");
  assert.equal(photos.normalizePartPhotoCode("0 451.103 079"), "0451103079");
  assert.equal(photos.partPhotoCacheKey("SM 106"), "part-photo:v1:SM106");
  assert.equal(photos.partPhotoMissCacheKey("sm-106"), "part-photo-miss:v1:SM106");
  assert.equal(photos.partPhotoCacheKey("W 712", "Mann-Filter"), "part-photo:v1:W712@MANNFILTER");
});

test("проверка кода: артикулы и OEM-номера проходят, адреса и мусор — нет", () => {
  for (const code of ["SM106", "SM 106", "W 712/75", "90915-YZZE1", "0 451 103 079", "SH 4051 P"]) {
    assert.ok(photos.isValidPartPhotoCode(code), code);
    assert.match(code, photos.PART_PHOTO_CODE_PATTERN);
  }
  for (const code of ["", "S", "--", "https://evil.example/a.jpg", "SM106?x=1", "SM_106", "СМ106", "SM106<script>", "A".repeat(33)]) {
    assert.equal(photos.isValidPartPhotoCode(code), false, code);
  }
  assert.ok(photos.looksLikeSctArticle("SM 106"));
  assert.ok(photos.looksLikeSctArticle("SAK 208"));
  assert.ok(photos.looksLikeSctArticle("SH 4051 P"));
  assert.equal(photos.looksLikeSctArticle("W 712/75"), false);
  assert.equal(photos.looksLikeSctArticle("90915-YZZE1"), false);
});

test("чужой домен не проходит ни как адрес, ни как путь картинки", () => {
  assert.ok(photos.isAllowedPartPhotoUrl(`${DIR}SM106.jpg`));
  assert.ok(photos.isAllowedPartPhotoUrl(`${SCT}/imgbank/Image/public/images/Bilder_Filtr/600x400-E_3.jpg`));
  for (const url of [
    "http://sct-catalogue.de/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg",
    "https://sct-catalogue.de.evil.com/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg",
    "https://sct-catalogue.de@evil.com/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg",
    "https://sct-catalogue.de:8443/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg",
    "https://evil.com/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg",
    `${DIR}../../../../etc/passwd.jpg`,
    `${DIR}SM106.jpg?redirect=https://evil.com`,
    `${DIR}SM106.svg`,
    `${SCT}/image/design/no_photo.png`,
    `${SCT}//evil.com/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg`,
  ]) assert.equal(photos.isAllowedPartPhotoUrl(url), false, url);
  assert.equal(photos.sctPicturePath("https://evil.com/a.jpg"), null);
  assert.equal(photos.sctPicturePath("//evil.com/imgbank/Image/public/images/Bilder_Filtr/a.jpg"), null);
  assert.equal(photos.sctPictureUrl("/imgbank/Image/public/images/Bilder_Filtr/../x.jpg"), null);
  assert.equal(photos.sctPictureUrl("/imgbank/Image/public/images/Bilder_Filtr/014.jpg"), `${DIR}014.jpg`);
});

test("главная картинка — первая по номеру; чужие адреса пропускаются", () => {
  assert.equal(photos.primarySctPicture([
    { num: 2, image: "/imgbank/Image/public/images/Bilder_Filtr/SB2189h.jpg" },
    { num: 1, image: "/imgbank/Image/public/images/Bilder_Filtr/SB2189.jpg" },
  ]), "/imgbank/Image/public/images/Bilder_Filtr/SB2189.jpg");
  // Одинаковые номера — решает порядок ответа, как на сайте каталога.
  assert.equal(photos.primarySctPicture([
    { num: 1, image: "/imgbank/Image/public/images/Bilder_Filtr/SA1208.jpg" },
    { num: 1, image: "/imgbank/Image/public/images/Bilder_Filtr/SA1208h_2.jpg" },
  ]), "/imgbank/Image/public/images/Bilder_Filtr/SA1208.jpg");
  assert.equal(photos.primarySctPicture([
    { num: 1, image: "https://evil.com/x.jpg" },
    { num: 2, image: "/imgbank/Image/public/images/Bilder_Filtr/014.jpg" },
  ]), "/imgbank/Image/public/images/Bilder_Filtr/014.jpg");
  assert.equal(photos.primarySctPicture(undefined), null);
  assert.equal(photos.primarySctPicture([{ num: 1, image: "https://evil.com/x.jpg" }]), null);
});

test("попадание в кэш: фото отдаётся без единого запроса в сеть", async () => {
  await cacheSet(photos.partPhotoCacheKey("SM106"), "/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg", 60);
  assert.equal(await photos.resolvePartPhotoUrl("sm-106"), `${DIR}SM106.jpg`);
  assert.equal(await photos.resolvePartPhotoUrl("SM 106", "SCT"), `${DIR}SM106.jpg`, "марка SCT на ключ не влияет");
  assert.deepEqual(calls, []);
});

test("подбор кладёт «артикул → картинка» в кэш сам, и имя файла берётся из каталога", async () => {
  network({
    [`${SCT}/products?id=987654321`]: json({
      productLinks: [
        { product: { code_name: "SB 521", group: { code: "filter" }, pictures: [{ num: 1, image: "/imgbank/Image/public/images/Bilder_Filtr/014.jpg" }] } },
        { product: { code_name: "SH 4051 P", group: { code: "filter" }, pictures: [
          { num: 2, image: "/imgbank/Image/public/images/Bilder_Filtr/SH4051Ph.jpg" },
          { num: 1, image: "/imgbank/Image/public/images/Bilder_Filtr/SH4051P.jpg" },
        ] } },
        { product: { code_name: "SM 999", group: { code: "filter" }, pictures: [{ num: 1, image: "https://evil.com/SM999.jpg" }] } },
        { product: { code_name: "SA 100", group: { code: "filter" }, pictures: [] } },
      ],
    }),
  });
  const links = await sctProducts(987654321);
  assert.equal(links.length, 4, "подбор получает ответ как прежде");
  assert.equal(await eventually(() => cacheGet<string>(photos.partPhotoCacheKey("SB521"))), "/imgbank/Image/public/images/Bilder_Filtr/014.jpg");
  assert.equal(await cacheGet(photos.partPhotoCacheKey("SH4051P")), "/imgbank/Image/public/images/Bilder_Filtr/SH4051P.jpg");
  assert.equal(await cacheGet(photos.partPhotoCacheKey("SM999")), null, "чужой домен не запоминается");
  assert.equal(await cacheGet(photos.partPhotoCacheKey("SA100")), null);

  network();
  assert.equal(await photos.resolvePartPhotoUrl("SB 521"), `${DIR}014.jpg`);
  assert.deepEqual(calls, [], "после подбора фото показывается сразу");
});

test("отравленный кэш не выводит на чужой домен: путь проверяется при чтении", async () => {
  await cacheSet(photos.partPhotoCacheKey("SM107"), "https://evil.com/SM107.jpg", 60);
  network({ [`${DIR}SM107.jpg`]: jpeg });
  assert.equal(await photos.resolvePartPhotoUrl("SM107"), `${DIR}SM107.jpg`);
  assert.ok(calls.every((url) => url.startsWith(`${SCT}/`)), calls.join(", "));
  assert.equal(await cacheGet(photos.partPhotoCacheKey("SM107")), "/imgbank/Image/public/images/Bilder_Filtr/SM107.jpg");
});

test("артикул SCT: файл по имени кода угадывается, а 200 с HTML — это «нет файла»", async () => {
  network({
    [`${DIR}SB521.jpg`]: spaPage,
    [`${SCT}/product/SB521/data`]: json({ product: { code: "SB521", code_name: "SB 521", pictures: [{ num: 1, image: "/imgbank/Image/public/images/Bilder_Filtr/014.jpg" }] } }),
  });
  assert.equal(await photos.resolvePartPhotoUrl("SB 521"), `${DIR}014.jpg`);
  assert.deepEqual(calls, [`${DIR}SB521.jpg`, `${SCT}/product/SB521/data`]);
  network();
  assert.equal(await photos.resolvePartPhotoUrl("sb521"), `${DIR}014.jpg`, "второй раз — из кэша");
  assert.deepEqual(calls, []);
});

test("карточка с чужим адресом картинки даёт «нет фото», а не чужой домен", async () => {
  network({
    [`${DIR}SB522.jpg`]: spaPage,
    [`${SCT}/product/SB522/data`]: json({ product: { code: "SB522", pictures: [{ num: 1, image: "https://evil.com/014.jpg" }] } }),
    [searchUrl("SB522")]: json({ products: [searchProduct("SB 522", "product_code", { name: "Air Filter", cats: { en: ["Air Filter"] } })] }),
  });
  assert.equal(await photos.resolvePartPhotoUrl("SB522"), null);
  assert.ok(calls.every((url) => url.startsWith(`${SCT}/`)));
  assert.equal(await cacheGet(photos.partPhotoMissCacheKey("SB522")), "missing");
});

test("чужой номер: через поиск SCT берётся аналог, и номер запоминается", async () => {
  network({
    [searchUrl("W 712/75")]: json({ products: [searchProduct("SM 105", "oem_ref", { matchedRef: "W 712/75", matchedBrand: "MANN-FILTER" })] }),
    [`${DIR}SM105.jpg`]: jpeg,
  });
  assert.equal(await photos.resolvePartPhotoUrl("W 712/75", "MANN"), `${DIR}SM105.jpg`);
  network();
  assert.equal(await photos.resolvePartPhotoUrl("W 712/75", "MANN"), `${DIR}SM105.jpg`);
  assert.equal(await photos.resolvePartPhotoUrl("w712-75"), `${DIR}SM105.jpg`, "аналог однозначен — годится и без марки");
  assert.equal(await photos.resolvePartPhotoUrl("SM 105"), `${DIR}SM105.jpg`);
  assert.deepEqual(calls, []);
});

test("поиск по началу номера: неточные совпадения аналогом не считаются", () => {
  const matches = [
    { article: "SM 105", name: "", category: "oil" as const, matchType: "oem_ref" as const, matchedRef: "W 712/22", matchedBrand: "MANN-FILTER", oem: false, replacedBy: [], url: "" },
    { article: "SM 110", name: "", category: "oil" as const, matchType: "oem_ref" as const, matchedRef: "W 712/81", matchedBrand: "MANN-FILTER", oem: false, replacedBy: [], url: "" },
  ];
  assert.deepEqual(photos.pickSctAnalogs("W712", null, matches).articles, []);
  assert.deepEqual(photos.pickSctAnalogs("W 712/22", null, matches).articles, ["SM105"]);
});

test("один номер у разных брендов: без марки фото нет, с маркой — своё и под своим ключом", async () => {
  network({
    [searchUrl("W 712")]: json({ products: [
      searchProduct("SB 244", "oem_ref", { name: "Air Filter", cats: { en: ["Air Filter"] }, matchedRef: "W 712", matchedBrand: "CHAMPION" }),
      searchProduct("SM 109", "oem_ref", { matchedRef: "W 712", matchedBrand: "MANN-FILTER", replaced_by: [{ replacement_code_name: "SM 110" }] }),
    ] }),
    [`${DIR}SM109.jpg`]: jpeg,
  });
  assert.equal(await photos.resolvePartPhotoUrl("W 712"), null);
  assert.ok(!calls.some((url) => url.includes("/imgbank/")), "неоднозначный номер картинку не качает");
  assert.equal(await photos.resolvePartPhotoUrl("W 712", "MANN"), `${DIR}SM109.jpg`);
  assert.equal(await cacheGet(photos.partPhotoCacheKey("W712", "MANN")), "/imgbank/Image/public/images/Bilder_Filtr/SM109.jpg");
  assert.equal(await cacheGet(photos.partPhotoCacheKey("W712")), null, "под голым номером фото MANN не лежит");
});

test("«не нашли» запоминается на сутки, «каталог не ответил» — ненадолго и отдельно", async () => {
  network({ [searchUrl("ZZ 9999")]: json({ products: [] }) });
  assert.equal(await photos.resolvePartPhotoUrl("ZZ 9999"), null);
  assert.equal(await cacheGet(photos.partPhotoMissCacheKey("ZZ9999")), "missing");
  network();
  assert.equal(await photos.resolvePartPhotoUrl("zz-9999"), null);
  assert.deepEqual(calls, [], "повтор не идёт в сеть");

  network(); // поиск падает обрывом связи
  assert.deepEqual(await photos.fetchPartPhoto("QQ 1234"), { status: "unavailable" });
  assert.equal(await cacheGet(photos.partPhotoMissCacheKey("QQ1234")), "unavailable");
});

test("скачивание: только растровая картинка не больше двух мегабайт", async () => {
  const cached = async (code: string) => cacheSet(photos.partPhotoCacheKey(code), `/imgbank/Image/public/images/Bilder_Filtr/${code}.jpg`, 60);
  await cached("SM201");
  network({ [`${DIR}SM201.jpg`]: jpeg });
  const found = await photos.fetchPartPhoto("SM 201");
  assert.equal(found.status, "found");
  if (found.status === "found") {
    assert.equal(found.contentType, "image/jpeg");
    assert.deepEqual([...found.bytes], [...JPEG]);
  }

  // HTML под видом картинки — не картинка; путь из кэша сбрасывается.
  await cached("SM202");
  network({ [`${DIR}SM202.jpg`]: () => new Response("<svg onload=alert(1)>", { headers: { "Content-Type": "image/jpeg" } }) });
  assert.deepEqual(await photos.fetchPartPhoto("SM202"), { status: "missing" });
  assert.equal(await cacheGet(photos.partPhotoCacheKey("SM202")), null);
  assert.equal(await cacheGet(photos.partPhotoMissCacheKey("SM202")), "missing");

  await cached("SM203");
  network({ [`${DIR}SM203.jpg`]: () => new Response(JPEG, { headers: { "Content-Type": "image/jpeg", "Content-Length": String(3 * 1024 * 1024) } }) });
  assert.deepEqual(await photos.fetchPartPhoto("SM203"), { status: "missing" });

  // Без Content-Length размер считается по мере чтения.
  await cached("SM204");
  const chunk = new Uint8Array(512 * 1024);
  network({ [`${DIR}SM204.jpg`]: () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(JPEG);
      for (let index = 0; index < 5; index += 1) controller.enqueue(chunk);
      controller.close();
    },
  }), { headers: { "Content-Type": "image/jpeg" } }) });
  assert.deepEqual(await photos.fetchPartPhoto("SM204"), { status: "missing" });
});

/**
 * Путь вроде 014.jpg у SB 600 знает только подбор — угадать его нельзя. Один
 * ответ «лимит частоты» или «защита от ботов» не должен его стирать и прятать
 * фото на сутки: список фильтров как раз открывает несколько картинок разом.
 */
test("лимит частоты, защита и переадресация не стирают запомненный путь", async () => {
  const path014 = "/imgbank/Image/public/images/Bilder_Filtr/014.jpg";
  for (const status of [429, 403, 408, 301, 302, 503]) {
    clearMemoryCache();
    photos.resetPartPhotoState();
    await cacheSet(photos.partPhotoCacheKey("SB600"), path014, 60);
    network({ [`${DIR}014.jpg`]: () => new Response(null, { status, headers: status >= 300 && status < 400 ? { Location: "https://evil.example/x.jpg" } : {} }) });
    assert.deepEqual(await photos.fetchPartPhoto("SB 600"), { status: "unavailable" }, String(status));
    assert.deepEqual(calls, [`${DIR}014.jpg`], `${status}: переадресация не выполняется`);
    assert.equal(await cacheGet(photos.partPhotoCacheKey("SB600")), path014, `${status}: путь на месте`);
    assert.equal(await cacheGet(photos.partPhotoMissCacheKey("SB600")), null, `${status}: «не нашли» не пишется`);
  }

  // А 404 и 410 — это ответ про сам файл: путь сбрасывается, «не нашли» на сутки.
  for (const status of [404, 410]) {
    clearMemoryCache();
    photos.resetPartPhotoState();
    await cacheSet(photos.partPhotoCacheKey("SB600"), path014, 60);
    network({ [`${DIR}014.jpg`]: () => new Response("Not Found", { status, headers: { "Content-Type": "text/plain" } }) });
    assert.deepEqual(await photos.fetchPartPhoto("SB 600"), { status: "missing" }, String(status));
    assert.equal(await cacheGet(photos.partPhotoCacheKey("SB600")), null, `${status}: путь сброшен`);
    assert.equal(await cacheGet(photos.partPhotoMissCacheKey("SB600")), "missing", String(status));
  }
});

test("угадывание и карточка: лимит частоты — «ненадолго», 404 карточки — «не нашли»", async () => {
  // Картинку по имени кода не пустили — карточку не ждём, «не нашли» на сутки не пишем.
  network({ [`${DIR}SM301.jpg`]: () => new Response(null, { status: 429 }), [searchUrl("SM301")]: json({ products: [] }) });
  assert.deepEqual(await photos.fetchPartPhoto("SM301"), { status: "unavailable" });
  assert.ok(!calls.includes(`${SCT}/product/SM301/data`), calls.join(", "));
  assert.equal(await cacheGet(photos.partPhotoMissCacheKey("SM301")), "unavailable");

  // Файла нет, а карточка ответила лимитом — тоже «ненадолго».
  network({
    [`${DIR}SM302.jpg`]: spaPage,
    [`${SCT}/product/SM302/data`]: () => new Response(null, { status: 429 }),
    [searchUrl("SM302")]: json({ products: [] }),
  });
  assert.deepEqual(await photos.fetchPartPhoto("SM302"), { status: "unavailable" });
  assert.equal(await cacheGet(photos.partPhotoMissCacheKey("SM302")), "unavailable");

  // Файла нет и карточки нет (так сайт отвечает на чужой артикул) — «не нашли».
  network({
    [`${DIR}SM303.jpg`]: spaPage,
    [`${SCT}/product/SM303/data`]: () => Response.json({ message: "" }, { status: 404 }),
    [searchUrl("SM303")]: json({ products: [] }),
  });
  assert.deepEqual(await photos.fetchPartPhoto("SM303"), { status: "missing" });
  assert.equal(await cacheGet(photos.partPhotoMissCacheKey("SM303")), "missing");
});

const mechanicCookie = () => `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("mechanic", 7))}`;
const managerCookie = () => `${STAFF_COOKIE_NAME}=${encodeURIComponent(createStaffSession("manager"))}`;
const callRoute = (query: string, cookie?: string) => route.GET(new Request(`https://nnn.local/api/parts/photo?${query}`, { headers: cookie ? { cookie } : {} }));

test("маршрут: без входа — 401, кривой код — 400", async () => {
  assert.equal((await callRoute("code=SM106")).status, 401);
  assert.equal((await callRoute("code=https%3A%2F%2Fevil.com%2Fa.jpg", managerCookie())).status, 400);
  assert.equal((await callRoute("code=S", managerCookie())).status, 400);
  assert.equal((await callRoute("code=SM106&brand=%3Cscript%3E", managerCookie())).status, 400);
  assert.deepEqual(calls, []);
});

test("маршрут: механик получает байты картинки с кэшем на неделю", async () => {
  await cacheSet(photos.partPhotoCacheKey("SM106"), "/imgbank/Image/public/images/Bilder_Filtr/SM106.jpg", 60);
  network({ [`${DIR}SM106.jpg`]: jpeg });
  const response = await callRoute("code=SM%20106", mechanicCookie());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.equal(response.headers.get("cache-control"), "private, max-age=604800");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...JPEG]);
});

test("маршрут: нет фото — 404 без тела", async () => {
  network({ [searchUrl("XY 4321")]: json({ products: [] }) });
  const response = await callRoute("code=XY%204321&brand=MANN", managerCookie());
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "");
  assert.equal(response.headers.get("cache-control"), "private, max-age=3600");
});
