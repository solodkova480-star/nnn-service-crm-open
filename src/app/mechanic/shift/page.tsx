"use client";

import Link from "next/link";
import { QrCode } from "lucide-react";

import { MyShiftCard } from "@/components/mechanic-shift-card";

/**
 * «Моя смена» отдельным экраном. На айфоне кабинет механика — это сканер, а
 * смена, выработка и история жили под ним: чтобы посмотреть, сколько машин
 * сделано, приходилось листать весь экран. Пункт меню ведёт сюда — цифры
 * сразу сверху, сканер в одном тапе.
 */
export default function MechanicShiftPage() {
  return (
    <main className="app-shell mechanic-theme">
      <section className="page-intro compact mechanic-intro">
        <div><span className="eyebrow">Рабочее пространство · механик</span><h1>Моя смена</h1></div>
        <Link href="/mechanic" className="primary-button" style={{ display: "inline-flex", width: "auto" }}><QrCode size={17} /> К сканеру</Link>
      </section>
      <MyShiftCard key="shift-view" />
    </main>
  );
}
