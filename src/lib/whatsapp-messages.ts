/**
 * Тексты WhatsApp-сообщений клиенту. Модуль без серверных зависимостей:
 * менеджерская страница строит тот же текст для ссылки wa.me, когда Wappi
 * не подключён, а сервер — для автоотправки через Wappi.
 */

// Относительный путь с расширением: этот модуль собирают и тесты, которые
// читают его напрямую, без разрешения алиасов «@/».
import { INVITE_TTL_HOURS } from "./invite-lifetime.ts";

/**
 * Срок жизни приглашения словами.
 *
 * В сообщениях было вписано «трое суток», а ссылка жила двое: клиент,
 * открывший переписку на третий день, упирался в «ссылка не действует» и шёл
 * звонить менеджеру. Теперь текст считается от того же числа, что и сама
 * ссылка, — разойтись им больше негде.
 */
export function inviteLifetimeWords(): string {
  const days = Math.round(INVITE_TTL_HOURS / 24);
  if (days >= 2) return days === 2 ? "двое суток" : `${days} суток`;
  const hours = Math.round(INVITE_TTL_HOURS);
  return hours === 24 ? "сутки" : `${hours} часа`;
}

/**
 * Адрес входа в кабинет — тот же сайт, что и у ссылки-приглашения.
 *
 * Ссылка одноразовая: зарегистрировался — она погасла. Через месяц человек
 * открывает ту же переписку, а адреса входа в ней нет, и он едет к стойке.
 * Поэтому приглашение сразу говорит, куда заходить потом.
 */
export function cabinetLoginUrl(inviteLink: string): string {
  try {
    return `${new URL(inviteLink).origin}/client/login`;
  } catch {
    return "";
  }
}

function loginHint(inviteLink: string): string[] {
  const url = cabinetLoginUrl(inviteLink);
  return url ? [`Дальше вход по логину и паролю: ${url}`] : [];
}

export type IntakeMessageInput = {
  customerName: string;
  make: string;
  model: string;
  plate: string;
  jobCode: string;
  /**
   * Кто делает машину. Пусто, если менеджер на приёмке механика не выбрал
   * («назначу позже») — его ставят уже в очереди, и называть пока некого.
   */
  mechanicName?: string;
  clientAccessUrl: string;
  items: Array<{ productName: string; viscosity?: string; expectedVolumeMl: number; system: "engine" | "transmission" }>;
  /** Ссылка ведёт на создание кабинета (первый визит), а не на страницу входа. */
  cabinetIsInvite?: boolean;
};

export function buildIntakeMessage(input: IntakeMessageInput): string {
  const items = input.items.map((item) => `• ${item.system === "engine" ? "Двигатель" : "Коробка"}: ${item.productName}${item.viscosity ? ` ${item.viscosity}` : ""} · ${(item.expectedVolumeMl / 1000).toLocaleString("ru-KZ")} л`);
  // Первому визиту нужно объяснить, что за ссылкой — придумать логин и пароль,
  // иначе человек ждёт «просто страницу» и закрывает форму. Тем, у кого кабинет
  // уже есть, лишние объяснения ни к чему.
  const cabinet = input.cabinetIsInvite
    ? [
        "Заведите личный кабинет — там история обслуживания, пробег и дата следующей замены:",
        input.clientAccessUrl,
        `Ссылка одноразовая, действует ${inviteLifetimeWords()}: придумаете себе логин и пароль и дальше будете заходить по ним.`,
        ...loginHint(input.clientAccessUrl),
      ]
    : [`Личный кабинет (история, пробег, следующая замена): ${input.clientAccessUrl}`];
  return [
    `Здравствуйте, ${input.customerName}!`,
    `NNN SERVICE принял ваш автомобиль ${input.make} ${input.model} (${input.plate}) в работу. Заказ ${input.jobCode}${input.mechanicName?.trim() ? `, механик — ${input.mechanicName.trim()}` : ""}.`,
    ...(items.length ? ["Масло по подбору:", ...items] : []),
    ...cabinet,
  ].join("\n");
}

export type CompletionMessageInput = {
  customerName: string;
  make: string;
  model: string;
  plate: string;
  /** null — одометр не посмотрели: приборка не горит, машина заехала на буксире. */
  mileageKm: number | null;
  /** null — масло не меняли (услуга «только фильтры», электромобиль). */
  nextServiceKm: number | null;
  /** Свой срок каждому агрегату: у коробки интервал в разы длиннее моторного. */
  nextService?: Array<{ system: "engine" | "transmission"; nextServiceKm: number }>;
  items: Array<{ system: "engine" | "transmission"; productName: string; actualVolumeMl: number }>;
  /** Антифриз, фильтр кондиционера и прочее, что сделали сверх замены масла. */
  extraServices?: string[];
  clientAccessUrl?: string;
  /** Ссылка «оцените работу»: пять звёзд без входа в кабинет. */
  ratingUrl?: string;
  /** Что механик заметил при осмотре и советует сделать — строки из чек-листа. */
  recommendations?: string[];
};

/**
 * Карточка работы клиенту.
 *
 * Сроки следующей замены у двигателя и коробки разные: мотору завод пишет
 * 10 000 км, коробке — 40-60 тысяч. Общая цифра «следующая замена» звала
 * человека менять масло в коробке втрое чаще, чем нужно, поэтому каждый
 * агрегат называет свой срок отдельно.
 */
export function buildCompletionMessage(input: CompletionMessageInput): string {
  const items = input.items.map((item) => `• ${item.system === "engine" ? "Моторное масло" : "Масло в коробке"}: ${item.productName} · ${(item.actualVolumeMl / 1000).toLocaleString("ru-KZ")} л`);
  const extras = (input.extraServices ?? []).map((service) => `• ${service}`);
  const next = (input.nextService ?? []).map((entry) =>
    `• ${entry.system === "engine" ? "Двигатель" : "Коробка"} — около ${entry.nextServiceKm.toLocaleString("ru-KZ")} км`);
  return [
    `${input.customerName}, работа по ${input.make} ${input.model} (${input.plate}) завершена.${input.mileageKm ? ` Пробег при замене: ${input.mileageKm.toLocaleString("ru-KZ")} км.` : ""}`,
    ...items,
    ...(extras.length ? ["", "Дополнительно:", ...extras] : []),
    ...(input.recommendations?.length ? ["", "Механик обратил внимание:", ...input.recommendations, "Подскажем по цене и запишем — просто ответьте на это сообщение."] : []),
    ...(next.length ? ["", "Следующая замена:", ...next, "Мы напомним заранее в WhatsApp."] : []),
    ...(input.clientAccessUrl ? ["", `История и пробег: ${input.clientAccessUrl}`] : []),
    ...(input.ratingUrl ? ["", `Как всё прошло? Оцените работу одним нажатием: ${input.ratingUrl}`] : []),
    "",
    "Спасибо, что пользуетесь услугами NNN SERVICE!",
  ].join("\n");
}

/**
 * Приглашение в личный кабинет.
 *
 * Ссылка одноразовая, поэтому в тексте про это сказано прямо: человек должен
 * понимать, что переслать её другу не выйдет, а открыть лучше сразу.
 */
export function buildInviteMessage(input: { name: string; link: string }): string {
  return [
    `${input.name}, здравствуйте! Это NNN SERVICE.`,
    "",
    "Откройте личный кабинет — там история обслуживания вашей машины, напоминание о следующей замене и QR-код для механика:",
    input.link,
    "",
    `Ссылка одноразовая и действует ${inviteLifetimeWords()}. По ней вы придумаете себе логин и пароль.`,
    ...loginHint(input.link),
  ].join("\n");
}

/** Ссылка wa.me с готовым текстом — запасной канал, когда Wappi не подключён. */
export function whatsappDeepLink(phone: string, message: string): string {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}
