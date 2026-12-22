#!/usr/bin/env node
/**
 * Загрузка справочника фильтров с OEM-номерами в базу (таблицы миграции
 * 202612180001_filter_oem_catalog.sql).
 *
 *   SUPABASE_DB_URL=… node scripts/load-filter-catalog.mjs E:/nnn-sct/products.ndjson E:/nnn-sct/models.json
 *
 * Вход — NDJSON, по строке на товар каталога SCT (карточка /product/<id>/data,
 * урезанная до нужных полей). Загрузка полная: таблицы очищаются и
 * заполняются заново, поэтому повторный запуск безопасен.
 */
import fs from "node:fs";
import readline from "node:readline";
import postgres from "postgres";

const file = process.argv[2];
// Карта «модель → [вид, марка, название]» из /models каталога: вид 1 — легковые,
// 2 — грузовые и автобусы, 3 — спецтехника, 4 — мотоциклы, null — старые
// записи без вида. Без неё грузятся все машины подряд.
const modelsFile = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : null;
const models = modelsFile ? JSON.parse(fs.readFileSync(modelsFile, "utf8")) : null;
const MOTO_BRANDS = /^(YAMAHA|KAWASAKI|DUCATI|KTM|APRILIA|GILERA|MALAGUTI|CAGIVA|LAVERDA|PIAGGIO|VESPA|HARLEY|HUSQVARNA|MV AGUSTA|MOTO GUZZI|BENELLI|DERBI|KYMCO|SYM|PEUGEOT \(MOTORCYCLES\))/i;
// Минивэны и лёгкие фургоны каталог держит среди «коммерческих» вместе с
// тягачами. В сервис они приезжают наравне с легковыми — оставляем по имени.
const LIGHT_VANS = /V-?CLASS|V-?KLASSE|VITO|VIANO|SPRINTER|TRANSPORTER|CARAVELLE|MULTIVAN|CADDY|CRAFTER|AMAROK|TRANSIT|TOURNEO|HIACE|H-?1\b|STAREX|STARIA|DUCATO|BOXER|JUMPER|JUMPY|EXPERT|MASTER|TRAFIC|VIVARO|MOVANO|DAILY|GAZEL|SOBOL|DEFENDER|UAZ|PATRIOT|HUNTER|L200|HILUX|NAVARA|RANGER|BT-50|D-MAX/i;
const passengerBrands = new Set();
if (models) for (const [kind, brand] of Object.values(models)) if (kind === 1 && !MOTO_BRANDS.test(String(brand))) passengerBrands.add(brand);
/** Легковая ли это машина (или минивэн/пикап), а не грузовик, автобус, трактор или мотоцикл. */
function isPassenger(car) {
  if (!models) return true;
  const info = models[car.m];
  if (!info) return false;
  const [kind, brand, name] = info;
  if (!passengerBrands.has(brand)) return false;
  if (kind === 1 || kind === null) return true;
  return kind === 2 && LIGHT_VANS.test(String(name));
}
const url = process.env.SUPABASE_DB_URL;
if (!file || !url) {
  console.error("Нужно: SUPABASE_DB_URL=… node scripts/load-filter-catalog.mjs <products.ndjson>");
  process.exit(2);
}

const key = (value) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9А-Я]/gu, "");
const year = (value) => { const y = Number(String(value ?? "").slice(0, 4)); return y >= 1950 && y <= 2100 ? y : null; };

/** Категория ТО или null: гидравлика, осушители и добавочный воздух в приёмке не нужны. */
function category(product) {
  const subgroup = String(product.subgroup ?? "").toLowerCase();
  const name = String(product.name_ru ?? "").toLowerCase();
  if (/добавочн|осушител|гидрофильтр|рулев|просвет/.test(name)) return null;
  if (subgroup.includes("transmission")) return "transmission";
  if (subgroup.includes("cabin")) return "cabin";
  if (subgroup.includes("fuel")) return "fuel";
  if (subgroup.includes("oil filter")) return "oil";
  if (subgroup.includes("air") && subgroup.includes("filter")) return "air";
  return null;
}

const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 30 });
const insert = async (table, rows) => {
  for (let i = 0; i < rows.length; i += 1500) await sql`INSERT INTO ${sql(table)} ${sql(rows.slice(i, i + 1500))}`;
};

const catalog = new Map();
let refs = [];
let apps = [];
const totals = { products: 0, skipped: 0, notPassenger: 0, refs: 0, apps: 0 };

await sql`TRUNCATE filter_applications, filter_refs, filter_catalog RESTART IDENTITY`;

const flush = async (force = false) => {
  if (!force && refs.length < 20000 && apps.length < 20000) return;
  await insert("filter_refs", refs); totals.refs += refs.length; refs = [];
  await insert("filter_applications", apps); totals.apps += apps.length; apps = [];
};

const pendingCatalog = [];
for await (const line of readline.createInterface({ input: fs.createReadStream(file, "utf8") })) {
  if (!line.trim()) continue;
  const product = JSON.parse(line);
  const cat = category(product);
  const articleKey = key(product.code_name || product.code);
  if (!cat || !articleKey || catalog.has(articleKey)) { totals.skipped++; continue; }
  const cars = (product.cars ?? []).filter((car) => car.b && car.mn && isPassenger(car));
  // Фильтр только для грузовиков, автобусов, тракторов или мотоциклов — не наш.
  // Без списка машин вовсе оставляем (новые модели), кроме явно грузовых групп.
  if (!cars.length && ((product.cars ?? []).length || /truck/i.test(String(product.subgroup ?? "")))) { totals.notPassenger++; continue; }
  catalog.set(articleKey, true);
  pendingCatalog.push({
    article_key: articleKey, article: String(product.code_name || product.code), source: "sct", source_id: product.id ?? null,
    category: cat, name_ru: String(product.name_ru ?? ""), subgroup: String(product.subgroup ?? ""), ean: product.ean ?? null,
    specs: JSON.stringify(product.info ?? []), replaced_by: (product.replaced_by ?? []).filter((item) => typeof item === "string").join(", "),
    picture: product.picture ?? null,
  });
  // Каталог пишется сразу: ссылки и применимость держатся за него внешним ключом.
  if (pendingCatalog.length >= 500) { await insert("filter_catalog", pendingCatalog.splice(0)); }

  const seen = new Set();
  for (const [list, isOem] of [[product.oems ?? [], true], [product.refs ?? [], false]]) {
    for (const ref of list) {
      const refKey = key(ref.code);
      if (refKey.length < 3 || seen.has(`${refKey}|${isOem}`)) continue;
      seen.add(`${refKey}|${isOem}`);
      refs.push({ article_key: articleKey, ref_key: refKey, ref_code: String(ref.code).trim().slice(0, 60), brand: String(ref.brand ?? "").trim().slice(0, 60), is_oem: isOem });
    }
  }
  const seenCars = new Set();
  for (const car of cars) {
    const row = {
      article_key: articleKey, make: String(car.b).trim(), model: String(car.mn).trim(), modification: String(car.n ?? "").trim(),
      engine_code: String(car.e ?? "").trim(), kw: Number.isFinite(car.kw) ? car.kw : null, ps: Number.isFinite(car.ps) ? car.ps : null,
      year_from: year(car.s), year_to: year(car.x), model_id: car.m ?? null,
    };
    const dedupe = `${row.make}|${row.model}|${row.modification}|${row.engine_code}|${row.kw}|${row.year_from}|${row.year_to}`;
    if (seenCars.has(dedupe)) continue;
    seenCars.add(dedupe);
    apps.push(row);
  }
  totals.products++;
  if (pendingCatalog.length === 0) await flush();
  if (totals.products % 1000 === 0) console.log(`товаров ${totals.products}, номеров ${totals.refs + refs.length}, применимости ${totals.apps + apps.length}`);
}
await insert("filter_catalog", pendingCatalog.splice(0));
await flush(true);
await sql`ANALYZE filter_catalog, filter_refs, filter_applications`;
const [size] = await sql`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`;
console.log(`ГОТОВО: фильтров ${totals.products}, пропущено не-фильтров и повторов ${totals.skipped}, не для легковых ${totals.notPassenger}, номеров ${totals.refs}, применимости ${totals.apps}. База: ${size.size}`);
await sql.end();
