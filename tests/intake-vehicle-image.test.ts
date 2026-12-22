import assert from "node:assert/strict";
import test from "node:test";

import {
  VEHICLE_IMAGE_CACHE_PREFIX, VEHICLE_IMAGE_TTL_MS, chooseVehicleImage, displayableCarImage, imageCandidatesFromHits,
  pruneVehicleImageCache, readVehicleImageCache, vehicleImageKey, vehicleImageQuery, vehicleImagesCacheable, writeVehicleImageCache,
  type ListableVehicleImageStorage, type VehicleImageStorage,
} from "../src/lib/intake-vehicle-image.ts";
import { PODBOR_IMAGE_API, podborImage, type PodborSearchHit } from "../src/lib/ravenol-podbor.ts";

/**
 * Картинка машины на стойке: из карточки каталога, а без неё — первое
 * подходящее попадание поиска подборщика по «марка модель». Кэш — неделя на
 * пару марка+модель, чтобы стойка не искала одну машину дважды.
 */
const img = (id: number) => `${PODBOR_IMAGE_API}?src=models%2F${id}.png`;
const logo = podborImage("brands/535.jpg");
const hit = (patch: Partial<PodborSearchHit>): PodborSearchHit => ({
  brand: "Toyota", model: "Camry, XV50 / XV55", type: "", years: "2011 - 2018", imageUrl: img(2326), path: "/1-cars/535-toyota/2326-camry-xv50/", kind: "model", ...patch,
});

class MemoryStorage implements VehicleImageStorage {
  map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}

test("ключ «марка|модель»: регистр, кириллица марки и пробелы не плодят запросы", () => {
  assert.equal(vehicleImageKey("Toyota", "Camry"), "toyota|camry");
  assert.equal(vehicleImageKey("ТОЙОТА", " camry "), "toyota|camry");
  assert.equal(vehicleImageKey("Lada", "Vesta"), vehicleImageKey("ВАЗ", "VESTA"));
  assert.equal(vehicleImageKey("", "Camry"), null);
  assert.equal(vehicleImageKey("Toyota", ""), null);
  assert.equal(vehicleImageQuery("тойота", "Camry"), "Toyota Camry");
  assert.ok(vehicleImageQuery("Toyota", "x".repeat(200)).length <= 80);
});

test("в <img> идут только data:-картинки и наш прокси; чужие адреса — силуэт", () => {
  assert.equal(displayableCarImage(img(2326)), img(2326));
  assert.equal(displayableCarImage("https://ws.ravenol.su/uploads/models/2326.png"), img(2326));
  assert.equal(displayableCarImage("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(displayableCarImage("https://evil.example/car.png"), null);
  assert.equal(displayableCarImage("javascript:alert(1)"), null);
  assert.equal(displayableCarImage("data:text/html;base64,PGgxPg=="), null);
  assert.equal(displayableCarImage(null), null);
});

test("прежний путь прокси из черновика или кэша переводится на текущий", () => {
  assert.equal(displayableCarImage("/api/ravenol/podbor/image?src=models%2F2326.png"), img(2326));
  assert.equal(displayableCarImage("/api/ravenol/podbor/image?src=..%2Fsecret"), null);
});

test("из выдачи — только машины этой марки с картинкой, логотип марки не годится", () => {
  const hits = [
    // Сервер ставит попадание-марку первым: у него imageUrl — логотип.
    hit({ kind: "brand", model: "", years: "", imageUrl: logo, path: "/1-cars/535-toyota/" }),
    hit({ imageUrl: null }),
    hit({ brand: "Lada", model: "Vesta", imageUrl: img(1) }),
    hit({ model: "Camry, XV70", years: "2017 - по н.в.", imageUrl: img(3000) }),
    hit({}),
    hit({ kind: "type", type: "Camry 2.5", imageUrl: img(2326) }),
  ];
  const candidates = imageCandidatesFromHits(hits, "Toyota");
  assert.deepEqual(candidates.map((candidate) => candidate.imageUrl), [img(3000), img(2326)]);
  assert.deepEqual(imageCandidatesFromHits([], "Toyota"), []);
  assert.deepEqual(imageCandidatesFromHits([null, undefined, {}], "Toyota"), []);
});

test("картинка под машину: та же модель, поколение по году; без года — первое попадание", () => {
  const candidates = imageCandidatesFromHits([
    hit({ model: "Camry Solara", years: "1998 - 2009", imageUrl: img(10) }),
    hit({ model: "Camry, XV70", years: "2017 - по н.в.", imageUrl: img(3000) }),
    hit({ model: "Camry, XV50 / XV55", years: "2011 - 2018", imageUrl: img(2326) }),
  ], "Toyota");
  assert.equal(chooseVehicleImage(candidates, "Camry", 2014), img(2326));
  assert.equal(chooseVehicleImage(candidates, "Camry", "2020"), img(3000));
  assert.equal(chooseVehicleImage(candidates, "Camry", ""), img(3000), "без года — самое новое поколение той же модели");
  assert.equal(chooseVehicleImage(candidates, "Camry Solara", null), img(10));
  assert.equal(chooseVehicleImage([], "Camry", 2014), null);
});

test("живая выдача «Toyota Camry»: модификации одного поколения склеиваются по годам, XV20 первой строкой не побеждает", () => {
  // Так RAVENOL отвечает на самом деле: попадания-типы, первым — XV20 1996 года.
  const hits = [
    hit({ kind: "type", model: "Camry / Camry Gracia / Mark 2 / Solara / Windom, XV20", years: "2001 - 2002", imageUrl: img(2323) }),
    hit({ kind: "type", model: "Camry / Camry Gracia / Mark 2 / Solara / Windom, XV20", years: "1996 - 2001", imageUrl: img(2323) }),
    hit({ kind: "type", model: "Camry, XV50 / XV55", years: "2011 - 2018", imageUrl: img(2326) }),
    hit({ kind: "type", model: "Camry, XV70", years: "2017 - 2024", imageUrl: img(7241) }),
    hit({ kind: "type", model: "Camry, XV70", years: "2020 - по настоящее время", imageUrl: img(7241) }),
  ];
  const candidates = imageCandidatesFromHits(hits, "Toyota");
  assert.deepEqual(candidates.map((candidate) => [candidate.imageUrl, candidate.years]), [
    [img(2323), "1996 - 2002"],
    [img(2326), "2011 - 2018"],
    [img(7241), "2017 - по н.в."],
  ]);
  assert.equal(chooseVehicleImage(candidates, "Camry", 2025), img(7241), "2025 — в XV70, хотя первая строка XV70 до 2024");
  assert.equal(chooseVehicleImage(candidates, "Camry", 1999), img(2323));
  assert.equal(chooseVehicleImage(candidates, "Camry", 2013), img(2326));
  assert.equal(chooseVehicleImage(candidates, "Camry", null), img(7241));
});

test("кэш — неделя; протухшее, битое и «из будущего» — промах; сломанное хранилище не роняет стойку", () => {
  const storage = new MemoryStorage();
  const now = 1_800_000_000_000;
  const candidates = [{ imageUrl: img(2326), model: "Camry, XV50 / XV55", years: "2011 - 2018" }];
  assert.equal(writeVehicleImageCache(storage, "toyota|camry", candidates, now), true);
  assert.ok(storage.map.has(`${VEHICLE_IMAGE_CACHE_PREFIX}toyota|camry`));
  assert.deepEqual(readVehicleImageCache(storage, "toyota|camry", now + 60_000), candidates);
  assert.equal(readVehicleImageCache(storage, "toyota|camry", now + VEHICLE_IMAGE_TTL_MS), null);
  assert.equal(storage.map.size, 0, "протухшее удаляется");

  writeVehicleImageCache(storage, "toyota|camry", candidates, now + 60_000);
  assert.equal(readVehicleImageCache(storage, "toyota|camry", now), null, "запись из будущего не читается");
  storage.setItem(`${VEHICLE_IMAGE_CACHE_PREFIX}toyota|camry`, "{не json");
  assert.equal(readVehicleImageCache(storage, "toyota|camry", now), null);
  // Подложенный адрес не попадает в <img>.
  storage.setItem(`${VEHICLE_IMAGE_CACHE_PREFIX}kia|k5`, JSON.stringify({ t: now, v: [{ imageUrl: "https://evil.example/x.png", model: "K5", years: "" }, candidates[0]] }));
  assert.deepEqual(readVehicleImageCache(storage, "kia|k5", now), [candidates[0]]);

  const broken: VehicleImageStorage = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("QuotaExceededError"); },
    removeItem() { throw new Error("SecurityError"); },
  };
  assert.equal(readVehicleImageCache(broken, "toyota|camry", now), null);
  assert.equal(writeVehicleImageCache(broken, "toyota|camry", candidates, now), false);
  assert.equal(readVehicleImageCache(null, "toyota|camry", now), null);
});

test("в кэш на неделю — только найденные картинки полной выдачи: марка первой строкой и пустой список не пишутся", () => {
  // Капча или неразобранная страница: сервер всё равно ставит первым попадание-марку.
  const brandOnly = imageCandidatesFromHits([hit({ kind: "brand", model: "", imageUrl: logo })], "Toyota");
  assert.deepEqual(brandOnly, []);
  assert.equal(vehicleImagesCacheable(brandOnly, null), false, "пустой список кандидатов — не правда о каталоге");
  const found = imageCandidatesFromHits([hit({})], "Toyota");
  assert.equal(vehicleImagesCacheable(found, null), true);
  assert.equal(vehicleImagesCacheable(found, "Каталог отдал не все страницы"), false, "неполная выдача — не на неделю");
  assert.equal(vehicleImagesCacheable(found, ""), true);
});

class ListableStorage extends MemoryStorage implements ListableVehicleImageStorage {
  get length() { return this.map.size; }
  key(index: number) { return [...this.map.keys()][index] ?? null; }
  clear() { this.map.clear(); }
}

test("уборка кэша: протухшие, битые и лишние сверх лимита — вон, чужие ключи не трогаются", () => {
  const storage = new ListableStorage();
  const now = 1_800_000_000_000;
  const candidates = [{ imageUrl: img(2326), model: "Camry, XV50 / XV55", years: "2011 - 2018" }];
  writeVehicleImageCache(storage, "toyota|camry", candidates, now - 1_000);
  writeVehicleImageCache(storage, "toyota|corolla", candidates, now - 2_000);
  writeVehicleImageCache(storage, "kia|rio", candidates, now - 3_000);
  writeVehicleImageCache(storage, "lada|vesta", candidates, now - VEHICLE_IMAGE_TTL_MS - 1);
  storage.setItem(`${VEHICLE_IMAGE_CACHE_PREFIX}bmw|x5`, "{не json");
  storage.setItem("intake-draft", "чужое");
  storage.setItem("intake-car-image:v1:toyota|camry", JSON.stringify({ t: now, v: [{ imageUrl: "/api/ravenol/podbor/image?src=models%2F2326.png", model: "Camry", years: "" }] }));
  assert.equal(pruneVehicleImageCache(storage, now, 2), 4, "прежняя версия кэша, протухшая, битая и самая старая сверх лимита");
  assert.deepEqual([...storage.map.keys()].sort(), [`${VEHICLE_IMAGE_CACHE_PREFIX}toyota|camry`, `${VEHICLE_IMAGE_CACHE_PREFIX}toyota|corolla`, "intake-draft"].sort());
  assert.equal(pruneVehicleImageCache(null, now), 0);
});
