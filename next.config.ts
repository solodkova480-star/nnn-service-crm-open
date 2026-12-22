import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Самодостаточный сервер нужен для образа докера: в него уезжает только то,
  // что требуется для работы. На Vercel этот режим включать нельзя — платформа
  // собирает вывод по-своему и падает на служебном файле трассировки.
  output: process.env.VERCEL ? undefined : "standalone",
  // Нативные модули собирать в общий узел нельзя: сборщик ломает поиск
  // двоичного файла. canvas нужен для разбора техпаспортов, better-sqlite3 —
  // только местной базе при разработке, но пока он бандлится, его двоичный
  // файл линкуется на каждом холодном запуске боевой функции.
  serverExternalPackages: ["@napi-rs/canvas", "better-sqlite3"],
  allowedDevOrigins: [
    "127.0.0.1",
    "*.trycloudflare.com",
  ],
  // next/image в проекте не используется (картинки идут через свои прокси), а
  // сама ручка /_next/image при этом открыта всем и уже не раз была источником
  // уязвимостей (SSRF, RCE на разборе SVG/AVIF). С unoptimized её нет вовсе.
  images: { unoptimized: true },
  turbopack: {
    root: process.cwd(),
  },
  experimental: {
    serverActions: {
      bodySizeLimit: "5mb",
    },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=()" },
          // Узкий CSP без запрета скриптов: Next вставляет свои инлайн-скрипты, и
          // полный запрет без nonce сломал бы страницы. Эти четыре директивы
          // ничего не ломают, но закрывают встраивание в чужой фрейм, подмену
          // <base>, отправку форм на чужой адрес и плагины.
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'" },
          // Чужая вкладка, открывшая нашу (или открытая нами), не получает ссылку на окно.
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          // Здесь только рабочие экраны и кабинет клиента — в поиске им делать нечего.
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
        ],
      },
    ];
  },
};

export default nextConfig;
