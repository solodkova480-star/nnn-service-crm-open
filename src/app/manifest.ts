import type { MetadataRoute } from "next";

/**
 * PWA-манифест: из него же собирается Android-приложение (TWA через
 * Bubblewrap). Иконки — PNG (SVG в Android-обёртке не поддерживается).
 *
 * Стартовая страница — «/», но выбирать там ничего не нужно: proxy смотрит
 * сессию сотрудника. Нет её — приложение сразу открывает кабинет клиента
 * (клиент поставил приложение на ПК или телефон и должен видеть свои машины,
 * а не меню сервиса с «Приёмкой»); есть — сотрудник попадает на свой рабочий
 * стол. `id` не меняем: по нему браузер узнаёт уже установленные приложения.
 * Ярлыки (долгое нажатие на иконку) ведут прямо в кабинеты; ярлыки
 * сотрудников без сессии упираются во вход сотрудника — так и задумано.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "NNN SERVICE — маслосервис",
    short_name: "NNN SERVICE",
    description: "Кабинет клиента: ваши автомобили, история замен масла, электронные бланки и запись на сервис. Вход по логину и паролю из приглашения в WhatsApp.",
    start_url: "/?source=app",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#10231b",
    theme_color: "#10231b",
    lang: "ru",
    categories: ["business", "productivity", "utilities"],
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    // Клиентский ярлык первым: приложение ставят в основном клиенты.
    shortcuts: [
      { name: "Клиент · мои автомобили", short_name: "Клиент", url: "/client/garage?source=app", icons: [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }] },
      { name: "Менеджер · приёмка", short_name: "Менеджер", url: "/manager?source=app", icons: [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }] },
      { name: "Механик · задания", short_name: "Механик", url: "/mechanic?source=app", icons: [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }] },
      { name: "Владелец · контроль", short_name: "Владелец", url: "/owner?source=app", icons: [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }] },
    ],
  };
}
