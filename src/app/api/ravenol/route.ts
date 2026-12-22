/**
 * Прежний адрес подбора масла. Обработчик тот же, что у /api/catalog/oil:
 * вкладки стойки, открытые до переезда, продолжают работать. Новые запросы
 * идут на /api/catalog/oil (CATALOG_OIL_API в src/lib/ravenol-podbor.ts).
 *
 * Настройки сегмента (runtime, maxDuration) Next читает только из самого
 * файла маршрута — поэтому они повторены здесь, а не реэкспортированы.
 */
export { POST } from "@/app/api/catalog/oil/route";

export const runtime = "nodejs";
export const maxDuration = 30;
