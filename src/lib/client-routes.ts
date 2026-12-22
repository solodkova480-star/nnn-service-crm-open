/**
 * Клиентские адреса — один список на весь проект.
 *
 * Клиент попадает к нам только по ссылкам: приглашение (/invite/..., раньше
 * /client/invite/...) и вход в кабинет (/client/...), оценка работы из
 * WhatsApp (/rate/...), страница установки приложения (/app). Раньше
 * «клиентскость» решалась прямо в оболочке и только для /client, поэтому
 * оценка и установка открывались внутри меню сотрудников: клиент из WhatsApp
 * видел «Приёмку», кнопку «Войти» и форму пароля. Список держим здесь, чтобы
 * оболочка, proxy и тесты смотрели в одно место, а новый клиентский раздел
 * добавлялся одной строкой.
 *
 * Модуль без импортов: его подключают и клиентская оболочка, и proxy, и тесты
 * под голым node.
 */
export const CLIENT_ROUTE_PREFIXES = ["/client", "/rate", "/app", "/invite"] as const;

/** Клиентская ли страница: сам раздел или любой адрес внутри него, но не «/apple» и не «/clients». */
export function isClientRoute(pathname: string) {
  return CLIENT_ROUTE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/**
 * Ссылка-приглашение из WhatsApp живёт на /invite/<секрет>, а не внутри /client.
 *
 * Android-приложение забирает себе все ссылки /client/* (App Links), но экрана
 * приглашения до 1.4.5 в нём не было. Клиент со старой сборкой нажимал ссылку
 * и вместо кабинета получал служебное «Unmatched route» со списком всех
 * маршрутов, включая служебные; в браузер ссылка уже не уходила, и сервер
 * исправить это не мог. /invite старые сборки не перехватывают, поэтому
 * приглашение открывается в браузере при любой версии приложения, а 1.4.5 и
 * новее ловят /invite сами и принимают приглашение у себя. Старый адрес
 * /client/invite/... продолжает работать для уже отправленных сообщений.
 */
export const CLIENT_INVITE_PREFIX = "/invite";

/** Путь приглашения для WhatsApp — один на все места, где его выписывают. */
export function clientInvitePath(secret: string) {
  return `${CLIENT_INVITE_PREFIX}/${encodeURIComponent(secret)}`;
}

/**
 * Вход в кабинет клиента. Сюда proxy уводит с «/» всех, у кого нет сессии
 * сотрудника: установленное на ПК или телефон приложение стартует с «/», и
 * клиент раньше попадал на рабочий стол сервиса с меню и кнопкой «Войти».
 * Дальше /client сам решает: гараж, если клиент уже вошёл, иначе вход по
 * логину и паролю.
 */
export const CLIENT_HOME_PATH = "/client";

/**
 * Какие параметры адреса переносим при уводе с «/» в кабинет. `source=app`
 * ставит запуск из установленного приложения — его сохраняем, остальное
 * (служебные параметры роутера Next и случайный мусор) в кабинет не тащим.
 */
const CARRIED_SEARCH_PARAMS = ["source"] as const;

/** Адрес кабинета клиента для запроса на «/», с сохранённым `?source=app`. */
export function clientHomeUrl(requestUrl: string) {
  const from = new URL(requestUrl);
  const target = new URL(CLIENT_HOME_PATH, from);
  for (const name of CARRIED_SEARCH_PARAMS) {
    const value = from.searchParams.get(name);
    if (value !== null) target.searchParams.set(name, value);
  }
  return target;
}

/**
 * «Это устройство сотрудника» — подсказка маршрута, а не пропуск.
 *
 * Сессия сотрудника живёт 12 часов, а «/» без сессии уводит в кабинет
 * клиента. Без подсказки менеджер, каждое утро открывающий установленное
 * приложение у стойки, попадал на клиентский «Вход в личный кабинет», вводил
 * туда свой код и получал «Неверный логин или пароль». Поэтому успешный вход
 * сотрудника оставляет на устройстве cookie с ролью на год, и «/» без сессии
 * ведёт такое устройство на вход сотрудника, а не в кабинет клиента.
 *
 * Подсказка ничего не открывает: доступ по-прежнему решает только подписанная
 * сессия. Подделать её — значит лишь увидеть форму входа сотрудника вместо
 * формы клиента. Поэтому она не httpOnly: ссылка «Я клиент» на входе
 * сотрудника стирает её прямо в браузере — на случай, если сотрудник однажды
 * вошёл с телефона клиента.
 */
export const STAFF_DEVICE_COOKIE = "nnn_staff_device";
export const STAFF_DEVICE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

const STAFF_DEVICE_HOME = { manager: "/manager", mechanic: "/mechanic", owner: "/owner" } as const;
export type StaffDeviceRole = keyof typeof STAFF_DEVICE_HOME;

/** Роль из подсказки; всё, что не роль, считаем отсутствием подсказки. */
export function staffDeviceRole(value: string | null | undefined): StaffDeviceRole | null {
  return value === "manager" || value === "mechanic" || value === "owner" ? value : null;
}

/**
 * Куда вести «/» без сессии сотрудника: устройство сотрудника — на его вход
 * (next ведёт сразу на рабочее место роли, и форма открывается на нужной
 * вкладке), любое другое — в кабинет клиента.
 */
export function rootRedirectUrl(requestUrl: string, staffDevice: string | null | undefined) {
  const role = staffDeviceRole(staffDevice);
  if (!role) return clientHomeUrl(requestUrl);
  const target = new URL("/staff-login", requestUrl);
  target.searchParams.set("next", STAFF_DEVICE_HOME[role]);
  return target;
}

/** Строка для document.cookie, стирающая подсказку (та же path, что при установке). */
export const FORGET_STAFF_DEVICE_COOKIE = `${STAFF_DEVICE_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax`;
