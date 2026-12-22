/**
 * Прежний адрес картинок каталога. Обработчик тот же, что у /api/catalog/image:
 * черновики стойки и вкладки, открытые до переезда, ещё хранят ссылки с этим
 * префиксом. Новые ссылки собирает podborImage() — уже на /api/catalog/image.
 *
 * Настройки сегмента (runtime, maxDuration) Next читает только из самого
 * файла маршрута — поэтому они повторены здесь, а не реэкспортированы.
 */
export { GET } from "@/app/api/catalog/image/route";

export const runtime = "nodejs";
export const maxDuration = 15;
