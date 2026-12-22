import QRCode from "qrcode";
import Link from "next/link";
import { Apple, Download, Smartphone, ShieldCheck, QrCode } from "lucide-react";
import { cookies, headers } from "next/headers";
import { CLIENT_HOME_PATH } from "@/lib/client-routes";
import { readStaffSession, STAFF_COOKIE_NAME } from "@/lib/staff-auth";
import { configuredPublicOrigin } from "@/lib/public-origin";

export const dynamic = "force-dynamic";

/**
 * Страница раздачи Android-приложения: QR + прямая ссылка на APK. Магазин
 * не нужен — телефон ставит APK по ссылке (нужно разрешить «установку из
 * неизвестных источников» один раз).
 *
 * Страницу открывают клиенты (ссылка со входа в кабинет, QR на стойке),
 * поэтому она в списке клиентских адресов (src/lib/client-routes.ts) и
 * рисуется без меню сотрудников и без кнопки «Войти» с паролем.
 *
 * При выкладке новой сборки: обновить APP_VERSION и APP_WHATS_NEW — они
 * должны совпадать с versionName в C:\nnn-mobile (app.json + build.gradle).
 */
const APP_VERSION = "1.4.6";
const APP_SIZE = "55 МБ";
const APP_WHATS_NEW = [
  "Менеджеру — без QR механику: механика выбираете прямо в карточке очереди, работу закрываете кнопкой «Готово» (пробег, литры, кто делал), ставка и фамилия в бланке — за выбранным механиком.",
  "Механику телефон для задания больше не нужен: задания назначает и закрывает менеджер у стойки. Сканер остаётся для QR машины клиента — масло, объёмы, фильтры.",
  "Клиенту — вход только по логину и паролю, которые вы придумали по ссылке-приглашению из WhatsApp. Больше ничего вводить не нужно.",
  "Владельцу — склад как на сайте: открытые бочки первыми (самая пустая сверху), запечатанные следом, канистры строкой по маслу со счётчиком, товар по закупке одной цифрой.",
  "Пробег механик вписывает сам, глядя на одометр: цифра менеджера больше не подставляется. Не видно приборку — оставьте пустым, отметка «сверено» не поставится.",
  "Механику — чек-лист осмотра в задании: колодки, антифриз, подтёки, ремни и ещё восемь пунктов, три состояния на каждый. «Скоро» и «Сейчас» уходят менеджеру и клиенту как рекомендации.",
  "Новый светлый дизайн: гараж с кольцом ресурса до замены, машина с лентой дней для записи, история с фильтром по машинам.",
  "У механика — крупная кнопка сканера, загрузка смены по часам, задание со степпером объёма и итогом внизу.",
  "Фильтры в задании — с артикулом детали со склада: видно, что именно брать с полки.",
]
export default async function AppDownloadPage() {
  const requestHeaders = await headers();
  // Домен для ссылки на APK берём из окружения: подставной x-forwarded-host
  // увёл бы QR установки приложения на чужой сервер.
  const host = requestHeaders.get("host") ?? "nnn-service-crm.vercel.app";
  const protocol = host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https";
  const origin = configuredPublicOrigin() || `${protocol}://${host}`;
  const apkUrl = `${origin}/downloads/nnn-service-app.apk`;
  const liteUrl = `${origin}/downloads/nnn-service.apk`;
  const pageUrl = `${origin}/app`;
  const clientUrl = `${origin}/client/garage`;
  // Механику с айфоном ставить нечего: кабинет открывается в Safari и живёт на
  // экране «Домой» как приложение — со сканером камеры и тем же входом.
  const mechanicUrl = `${origin}/mechanic`;
  const [apkQr, pageQr, clientQr, mechanicQr] = await Promise.all([
    QRCode.toDataURL(apkUrl, { width: 320, margin: 2, color: { dark: "#10231b", light: "#ffffff" } }),
    QRCode.toDataURL(pageUrl, { width: 200, margin: 1, color: { dark: "#10231b", light: "#ffffff" } }),
    QRCode.toDataURL(clientUrl, { width: 200, margin: 1, color: { dark: "#10231b", light: "#ffffff" } }),
    QRCode.toDataURL(mechanicUrl, { width: 200, margin: 1, color: { dark: "#10231b", light: "#ffffff" } }),
  ]);
  // Сотрудник попадает сюда из своего меню («Приложение», промо внизу, Ctrl K),
  // чтобы показать клиенту QR. Страница клиентская и рисуется без меню, а в
  // установленном на ПК приложении кнопки «назад» может не быть вовсе — поэтому
  // сотруднику с сессией даём явную дорогу обратно на рабочий стол.
  const staff = readStaffSession((await cookies()).get(STAFF_COOKIE_NAME)?.value ?? "");
  return (
    <main className="app-shell app-download">
      {staff && <p style={{ margin: "0 0 12px" }}><Link href="/" className="ghost-button">← Рабочий стол</Link></p>}
      <section className="page-intro compact"><div><span className="eyebrow">Android · без Play Market</span><h1>Приложение NNN SERVICE</h1><p>Одно приложение для всех: менеджер, механик, владелец и клиент. Ставится по QR или ссылке.</p><p style={{ marginTop: 8 }}>Логин и пароль клиент придумывает сам по ссылке-приглашению из WhatsApp. Уже придумали — <Link href={CLIENT_HOME_PATH}>войдите в кабинет прямо в браузере</Link>.</p></div></section>
      <section className="app-download-grid">
        <article className="panel app-download-card">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={apkQr} alt="QR для скачивания APK" />
          <div>
            <span className="eyebrow"><QrCode size={14} /> Отсканируйте камерой телефона</span>
            <a className="primary-button" href="/downloads/nnn-service-app.apk" download><Download size={16} /> Скачать приложение (APK)</a>
            <code>{apkUrl}</code>
            <small>Версия {APP_VERSION} · {APP_SIZE} · Android 7 и новее. Обновление ставится поверх старого — данные и вход сохраняются.</small>
            <small>Лёгкая версия-обёртка сайта (1 МБ): <a href={liteUrl} download>nnn-service.apk</a></small>
          </div>
        </article>
        <article className="panel app-download-steps">
          <h2><Smartphone size={18} /> Как установить</h2>
          <ol>
            <li>Откройте ссылку или QR на Android-телефоне и скачайте файл <strong>nnn-service.apk</strong>.</li>
            <li>Нажмите на скачанный файл. Если телефон спросит — разрешите установку из этого источника (Chrome/Файлы). Это делается один раз.</li>
            <li>Откройте «NNN SERVICE» с рабочего стола. Клиент входит по логину и паролю, которые придумал по ссылке из WhatsApp, — машины уже в кабинете, их заводит менеджер на приёмке. Сотрудники входят своим логином или кодом доступа.</li>
          </ol>
          <div className="app-download-changes">
            <h3>Что нового в версии {APP_VERSION}</h3>
            <ul>{APP_WHATS_NEW.map((item) => <li key={item}>{item}</li>)}</ul>
          </div>
          <p className="app-download-note"><ShieldCheck size={15} /> Приложение подписано ключом NNN SERVICE. Клиент видит свою машину с фото, историю замен и электронный бланк; механик по QR машины видит масло, объёмы и фильтры; владелец — выручку и бочки. Новые версии выкладываются на этой же странице.</p>
          <div className="app-download-share">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={pageQr} alt="QR этой страницы" />
            <small>QR этой страницы — чтобы отправить сотруднику или повесить на стойке: {pageUrl}</small>
          </div>
        </article>
        <article className="panel app-download-steps">
          <h2><Apple size={18} /> Механик с айфоном</h2>
          <p className="subtle">Приложение — только для Android, но механику оно и не нужно: кабинет открывается в Safari и ставится на экран «Домой». Иконка открывает кабинет механика: сканер QR машины, свои машины в работе и смена. Работу ставит и закрывает менеджер у стойки.</p>
          <ol>
            <li>Откройте <strong>{mechanicUrl}</strong> в Safari (Chrome на айфоне так не умеет).</li>
            <li>Кнопка «Поделиться» → <strong>«На экран „Домой“»</strong>. Появится иконка «NNN Механик».</li>
            <li>Запустите её и войдите своим логином и паролем — вход держится 12 часов, то есть на всю смену.</li>
            <li>Первый раз на кнопке «Сканировать камерой» айфон спросит доступ к камере — разрешите. Если камеру не дали, QR можно сфотографировать или вставить код машины руками.</li>
          </ol>
          <p className="app-download-note"><ShieldCheck size={15} /> Закончили машину — скажите менеджеру: он закроет работу у стойки кнопкой «Готово». Ставка и фамилия в бланке остаются за механиком, которого он выбрал.</p>
          <div className="app-download-share">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={mechanicQr} alt="QR кабинета механика" />
            <small>QR кабинета механика — дайте отсканировать айфону: {mechanicUrl}</small>
          </div>
        </article>
        <article className="panel app-download-steps">
          <h2><Apple size={18} /> Клиент с айфоном</h2>
          <p className="subtle">Приложения для iOS нет — и не нужно. Кабинет клиента открывается в Safari и ставится на экран «Домой»: та же иконка, тот же вход, без адресной строки. Внутри всё то же самое — машины, история замен, электронные бланки, запись на сервис и напоминания.</p>
          <ol>
            <li>Откройте <strong>{clientUrl}</strong> в Safari (Chrome на айфоне так не умеет).</li>
            <li>Нажмите кнопку «Поделиться» внизу экрана, затем <strong>«На экран „Домой“»</strong>.</li>
            <li>Запустите иконку и войдите по логину и паролю, которые придумали по ссылке из WhatsApp, — дальше вход запомнится.</li>
          </ol>
          <div className="app-download-share">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={clientQr} alt="QR кабинета клиента" />
            <small>QR кабинета клиента — покажите его на стойке владельцу айфона: {clientUrl}</small>
          </div>
        </article>
      </section>
      {/* Меню сотрудников здесь больше нет (страница клиентская), поэтому
          дорогу ко входу команды оставляем — но тихой строкой внизу, чтобы
          клиент не принял её за свой вход. Сотруднику с сессией вместо входа
          — дорога обратно на рабочий стол. */}
      <p className="subtle" style={{ marginTop: 28, textAlign: "center", fontSize: 13 }}>{staff ? <Link href="/">← На рабочий стол</Link> : <Link href="/staff-login">Вход для сотрудников</Link>}</p>
    </main>
  );
}
