import type { Metadata } from "next";

/**
 * Свой манифест у кабинета механика.
 *
 * На айфоне приложения нет и не будет: механик добавляет страницу на экран
 * «Домой» из Safari. Корневой манифест ведёт на выбор роли, и ярлык открывал
 * бы не сканер, а стартовую страницу — лишний тап на каждой машине. Здесь
 * start_url указывает прямо на кабинет механика.
 */
export const metadata: Metadata = {
  title: "NNN SERVICE — механик",
  manifest: "/mechanic.webmanifest",
  appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "NNN Механик" },
};

export default function MechanicLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return children;
}
