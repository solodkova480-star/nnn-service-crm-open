/**
 * Прежний адрес каталога машин. Обработчик тот же, что у /api/catalog/vehicles:
 * вкладки стойки, открытые до переезда, продолжают работать. Новые запросы
 * идут на /api/catalog/vehicles (PODBOR_API в src/lib/ravenol-podbor.ts).
 *
 * Настройки сегмента (runtime, maxDuration) Next читает только из самого
 * файла маршрута — поэтому они повторены здесь, а не реэкспортированы.
 */
export { GET } from "@/app/api/catalog/vehicles/route";

export const runtime = "nodejs";
export const maxDuration = 30;
