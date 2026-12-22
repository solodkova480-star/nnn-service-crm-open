import { audit, getDb } from "@/lib/db";
import type { CrmDatabase } from "@/lib/db";
import { isStaffRequest, staffUnauthorized } from "@/lib/staff-auth";
import { CRON_SECRET_MIN_LENGTH, cronSecret, isCronRequest, looksLikeScheduler } from "@/lib/cron-auth";
import { wappiConfigured, wappiStatus } from "@/lib/wappi.server";
import { rememberProfileCheck } from "@/lib/whatsapp-channel.server";
import { processWhatsappOutbox, sendToClientPhone } from "@/lib/whatsapp-outbox.server";
import { recordSystemError, recordSystemErrorThrottled, reportRouteError } from "@/lib/error-monitor.server";
import { classifySendFailure, processOutreachQueue } from "@/lib/customer-segments.server";
import { ensureNotificationsSchema } from "@/lib/client-notifications.server";
import { ABANDONED_ORDER_HOURS } from "@/lib/stock-reservation";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Планировщик (Vercel Cron или внешний cron) ходит сюда без staff-cookie.
 * Он авторизуется заголовком Authorization: Bearer CRON_SECRET — проверка
 * общая с уборкой базы, см. cron-auth.
 */

/** Когда в последний раз жаловались на ненастроенный ключ планировщика. */
let secretComplaintAt = 0;
const SECRET_COMPLAINT_INTERVAL_MS = 60 * 60_000;

/**
 * Ключа у планировщика нет — и об этом надо сказать вслух.
 *
 * Раньше такой запуск получал сухую 401, неотличимую от чужого стука: в логе
 * крона — строчка «401», в кабинете — ничего, и рассылка могла стоять неделями,
 * пока владелец не узнавал об этом от клиента, который не дождался напоминания.
 * Жалоба пишется не чаще раза в час: запись в «Ошибки системы» не должна
 * превращаться в мусор от случайных запросов.
 */
async function cronSecretMissing(request: Request): Promise<Response | null> {
  if (cronSecret() || !looksLikeScheduler(request)) return null;
  if (Date.now() - secretComplaintAt > SECRET_COMPLAINT_INTERVAL_MS) {
    secretComplaintAt = Date.now();
    await recordSystemError({
      scope: "reminders.cron-secret",
      message: `Планировщик не пущен: CRON_SECRET не задан или короче ${CRON_SECRET_MIN_LENGTH} символов. Напоминания клиентам не уходят.`,
      path: "/api/reminders/process",
    }).catch(() => undefined);
  }
  return Response.json({
    ok: false,
    error: `Рассылка напоминаний не настроена: у планировщика нет ключа доступа. Задайте CRON_SECRET (не короче ${CRON_SECRET_MIN_LENGTH} символов) в настройках сервиса и запустите ещё раз.`,
  }, { status: 503 });
}

/** Напоминание старше этого срока не отправляется — оно уже не про этот сервис. */
const STALE_REMINDER_DAYS = 45;

/**
 * Сколько времени планировщик отводит себе на работу.
 *
 * Платформа убивает функцию на шестидесятой секунде без предупреждения и без
 * ответа. Раньше очередь на пятьдесят сообщений в это не влезала: Wappi
 * отвечает секунду-три, и на середине списка работу обрывало. Оставшиеся
 * клиенты ждали следующих суток, а шаги, стоящие после рассылки, не
 * выполнялись вообще.
 *
 * Теперь планировщик следит за часами сам: доходит до предела — аккуратно
 * останавливается, возвращает отчёт и оставляет хвост очереди на следующий
 * запуск. Лучше разослать половину и знать об этом, чем быть убитым на полпути.
 */
const TIME_BUDGET_MS = Number(process.env.REMINDER_TIME_BUDGET_MS) || 40_000;

type StepFailure = { step: string; message: string };

/**
 * Лежащий канал — одно и то же состояние на каждом из 48 запусков в день.
 * Жалоба в «Ошибки системы» пишется не чаще раза в шесть часов (см.
 * recordSystemErrorThrottled), иначе за сутки она вытесняла из списка
 * последних ошибок всё остальное.
 */
const CHANNEL_COMPLAINT_INTERVAL_MS = 6 * 60 * 60_000;

/**
 * Уведомления в приложение для всей поднятой пачки — одним INSERT.
 *
 * Точка сохранения здесь по той же причине, что и в notifyCustomer: лента
 * уведомлений — дело десятое, и упавший на ней запрос не должен переводить
 * транзакцию планировщика в aborted и откатывать уже поднятые напоминания.
 */
/**
 * Напоминание пришло по календарю, а не по пробегу: срок по километрам (по
 * дневному пробегу от замены) наступил бы заметно позже даты напоминания.
 * Тогда «пробег приблизился к X км» — неправда: машина мало ездит.
 */
function dueByCalendar(reminder: { targetMileageKm: number; estimatedDailyKm: number; createdAt: string | Date; scheduledAt: string | Date; mileageAtKm: number | null }): boolean {
  if (reminder.mileageAtKm === null || reminder.mileageAtKm === undefined) return false;
  const created = new Date(reminder.createdAt instanceof Date ? reminder.createdAt : String(reminder.createdAt).replace(" ", "T"));
  const scheduled = new Date(reminder.scheduledAt instanceof Date ? reminder.scheduledAt : String(reminder.scheduledAt).replace(" ", "T"));
  if (!Number.isFinite(created.getTime()) || !Number.isFinite(scheduled.getTime())) return false;
  const daysScheduled = (scheduled.getTime() - created.getTime()) / 86_400_000;
  const daysByMileage = (Number(reminder.targetMileageKm) - Number(reminder.mileageAtKm)) / Math.max(1, Number(reminder.estimatedDailyKm));
  return daysByMileage > daysScheduled + 7;
}

async function notifyPromoted(
  tx: CrmDatabase,
  reminders: Array<{ customerId: number; vehicleId: number; system: string; targetMileageKm: number; estimatedDailyKm?: number; createdAt?: string | Date; scheduledAt?: string | Date; mileageAtKm?: number | null; serviceRecordId?: number | null }>,
): Promise<void> {
  const savepoint = tx.dialect === "postgres"
    ? await tx.prepare("SAVEPOINT reminders_notify").run().then(() => true, () => false)
    : false;
  try {
    await ensureNotificationsSchema(tx);
    const params: unknown[] = [];
    for (const reminder of reminders) {
      const what = reminder.system === "engine" ? "моторного масла" : "масла в коробке";
      const calendar = reminder.createdAt !== undefined && reminder.scheduledAt !== undefined && reminder.estimatedDailyKm !== undefined
        && dueByCalendar({ targetMileageKm: reminder.targetMileageKm, estimatedDailyKm: reminder.estimatedDailyKm, createdAt: reminder.createdAt, scheduledAt: reminder.scheduledAt, mileageAtKm: reminder.mileageAtKm ?? null });
      // Обкатка контрактного мотора (масло залили на СТО, записи о работе нет) — свой текст.
      if (reminder.serviceRecordId === null) {
        params.push(Number(reminder.customerId), Number(reminder.vehicleId), "reminder", "Обкатка подходит к концу",
          `Пробег приблизился к ~${Number(reminder.targetMileageKm).toLocaleString("ru-KZ")} км — обкатка мотора подходит к концу, пора на первую замену масла. Записаться можно в приложении.`.slice(0, 1_000));
        continue;
      }
      // Малоезжей машине — про срок, а не про километры: масло стареет и без пробега.
      const body = calendar
        ? `С прошлой замены прошёл год — масло стареет и без пробега. Запланируйте замену ${what}. Записаться можно прямо в приложении.`
        : `По расчёту пробег приблизился к ${Number(reminder.targetMileageKm).toLocaleString("ru-KZ")} км — запланируйте замену ${what}. Записаться можно прямо в приложении.`;
      params.push(Number(reminder.customerId), Number(reminder.vehicleId), "reminder", "Пора менять масло", body.slice(0, 1_000));
    }
    const rows = reminders.map(() => "(?, ?, ?, ?, ?)").join(",");
    await tx.prepare(`INSERT INTO client_notifications (customer_id, vehicle_id, kind, title, body) VALUES ${rows}`).run(...params);
    if (savepoint) await tx.prepare("RELEASE SAVEPOINT reminders_notify").run().catch(() => undefined);
  } catch (cause) {
    if (savepoint) await tx.prepare("ROLLBACK TO SAVEPOINT reminders_notify").run().catch(() => undefined);
    console.error("[reminders] уведомления в приложение не записались", cause);
  }
}

async function processDueReminders(): Promise<{ status: number; report: Record<string, unknown> }> {
  const startedAt = Date.now();
  const outOfTime = () => Date.now() - startedAt > TIME_BUDGET_MS;
  const failures: StepFailure[] = [];
  let stepsRun = 0;
  /**
   * Шаги независимы: у каждого своя транзакция. Раньше любая осечка базы
   * (истёк statement_timeout, оборвалось соединение) выбрасывала 500 из всего
   * обработчика — и сутки проходили без напоминаний, потому что крон
   * неудачный запуск не повторяет.
   */
  const step = async <T>(name: string, fallback: T, work: () => Promise<T>): Promise<T> => {
    stepsRun += 1;
    try {
      return await work();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "неизвестный сбой";
      failures.push({ step: name, message });
      await recordSystemError({
        scope: `reminders.${name}`,
        message,
        stack: cause instanceof Error ? cause.stack : undefined,
        path: "/api/reminders/process",
      }).catch(() => undefined);
      return fallback;
    }
  };

  const db = getDb();
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - STALE_REMINDER_DAYS * 24 * 60 * 60_000).toISOString();

  // Живой канал вместо наличия переменных окружения. Wappi работает через
  // телефон: он выходит из WhatsApp, у профиля кончается оплата — переменные
  // при этом на месте. Планировщик считал канал исправным, жёг попытки в
  // пустоту и через сорок пять дней стирал накопившуюся очередь.
  const channel = wappiConfigured()
    ? await step("channel", { authorized: false, detail: "Состояние канала проверить не удалось" }, async () => {
      const status = await wappiStatus();
      // Ответ сохраняется для всех: плашка на стойке, настройки владельца и
      // выключатель автоотправки на приёмке судят по нему, а не по ключам в окружении.
      await rememberProfileCheck(status, db).catch(() => undefined);
      if (!status.authorized) {
        // Алерт уходит в WhatsApp по тому же каналу, который лежит, поэтому
        // главное здесь — запись в system_errors: её владелец видит в
        // кабинете на странице «Ошибки системы». Пишется с троттлингом —
        // канал лежит часами, а крон ходит каждые 15 минут.
        await recordSystemErrorThrottled({
          scope: "reminders.channel",
          message: `WhatsApp-канал не отправляет сообщения: ${status.detail}`,
          path: "/api/reminders/process",
        }, CHANNEL_COMPLAINT_INTERVAL_MS).catch(() => undefined);
      }
      return { authorized: status.authorized, detail: status.detail };
    })
    : { authorized: false, detail: "Не заданы WAPPI_PROFILE_ID и WAPPI_API_TOKEN" };

  // Гигиена перед отправкой: (1) напоминания, обогнанные более свежей заменой
  // по тому же автомобилю и системе, — отменяются; (2) накопившиеся за время
  // без Wappi просроченные — тоже, чтобы клиент не получил пачку старых
  // сообщений при подключении канала.
  const cancelled = await step("cancel", 0, () => db.transaction(async (tx) => {
    // Обкаточное напоминание (service_record_id NULL) здесь не трогается:
    // его гасит сама первая замена у нас при закрытии работы, а не сравнение
    // номеров записей — с NULL оно не работает и не должно.
    const superseded = await tx.prepare(`UPDATE service_reminders SET status='cancelled'
      WHERE status IN ('scheduled','ready') AND service_record_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM service_job_records r
        WHERE r.vehicle_id = service_reminders.vehicle_id AND r.system = service_reminders.system
          AND r.id > service_reminders.service_record_id
      )`).run();
    // Просроченные снимаются только при живом канале. Пока WhatsApp лежит,
    // эта же чистка молча стирала всю очередь, накопившуюся за время аварии:
    // клиентов не позвали и позвать уже было нечем.
    const stale = channel.authorized
      ? await tx.prepare(`UPDATE service_reminders SET status='cancelled'
        WHERE status IN ('scheduled','ready') AND scheduled_at < ?`).run(staleBefore)
      : { changes: 0 };
    const total = Number(superseded.changes ?? 0) + Number(stale.changes ?? 0);
    if (total > 0) await audit("system", "scheduler", "whatsapp_reminders_cancelled", "service_reminder", 0, { superseded: superseded.changes, stale: stale.changes }, tx);
    return total;
  }));
  // Заказы старого клиентского потока, которые никто не закрыл. Закрыть их
  // нечем: сервисный токен живёт десять минут, а роута отмены нет. Статус
  // «authorized» при этом означает «механик работает прямо сейчас» — и врёт
  // месяцами. Резерв масла с них уже не берётся (см. stock-reservation), здесь
  // приводим в порядок сам статус.
  const abandonedOrders = await step("abandoned-orders", 0, () => db.transaction(async (tx) => {
    const cutoff = new Date(Date.now() - ABANDONED_ORDER_HOURS * 3_600_000).toISOString();
    const createdAt = tx.dialect === "postgres" ? "created_at" : "replace(created_at, ' ', 'T')";
    const closed = await tx.prepare(`UPDATE orders SET status='cancelled'
      WHERE status IN ('awaiting_payment','receipt_verified','authorized') AND ${createdAt} < ?`).run(cutoff);
    const total = Number(closed.changes ?? 0);
    if (total > 0) await audit("system", "scheduler", "abandoned_orders_cancelled", "order", 0, { cancelled: total, olderThanHours: ABANDONED_ORDER_HOURS }, tx);
    return total;
  }));

  const promoted = await step("promote", 0, () => db.transaction(async (tx) => {
    const due = await tx.prepare(`SELECT id, customer_id AS customerId, vehicle_id AS vehicleId, system, target_mileage_km AS targetMileageKm,
        estimated_daily_km AS estimatedDailyKm, created_at AS createdAt, scheduled_at AS scheduledAt, service_record_id AS serviceRecordId,
        (SELECT rec.mileage_km FROM service_job_records rec WHERE rec.id = service_reminders.service_record_id) AS mileageAtKm
      FROM service_reminders
      WHERE status='scheduled' AND scheduled_at <= ?
      ORDER BY scheduled_at, id LIMIT 100 FOR UPDATE SKIP LOCKED`).all(now) as Array<{ id: number; customerId: number; vehicleId: number; system: string; targetMileageKm: number; estimatedDailyKm: number; createdAt: string | Date; scheduledAt: string | Date; mileageAtKm: number | null; serviceRecordId: number | null }>;
    if (!due.length) return 0;
    /**
     * Вся пачка — тремя запросами вместо трёхсот.
     *
     * Раньше по сотне отобранных напоминаний шёл цикл, и на каждое приходилось
     * своё UPDATE, своя запись в журнал и своё уведомление в приложение (а оно
     * на Postgres — это ещё и точка сохранения с её RELEASE). До трёхсот с
     * лишним обращений внутри одной транзакции, которая всё это время держит
     * строки под FOR UPDATE: на Supabase каждое — поход по сети, и запуск
     * подходил к пределу и по времени, и по idle_in_transaction в 15 секунд.
     */
    const ids = due.map((reminder) => Number(reminder.id));
    const holes = ids.map(() => "?").join(",");
    const changed = await tx.prepare(`UPDATE service_reminders SET status='ready'
      WHERE status='scheduled' AND id IN (${holes})`).run(...ids);
    const changedCount = Number(changed.changes ?? 0);
    if (changedCount === 0) return 0;
    // Журнал одной строкой на пачку — как и у отмены выше: разбирают такие
    // записи по запуску планировщика, а не по одному напоминанию.
    await audit("system", "scheduler", "whatsapp_reminders_ready", "service_reminder", 0, { count: changedCount, ids }, tx);
    // В приложение — сразу, независимо от WhatsApp. Строки взяты под
    // FOR UPDATE и статус между выборкой и UPDATE менять некому, поэтому
    // уведомления уходят по всей отобранной пачке.
    await notifyPromoted(tx, due);
    return changedCount;
  }));

  // Предупреждения «масло заканчивается» владельцу в WhatsApp здесь больше нет —
  // владелец попросил убрать их совсем (30.09.2026): остатки и прогноз он
  // смотрит на складе в CRM, а каждые 15 минут это сообщение (и его сбои в
  // журнале дня) только мешало. Возвращать шагом сюда не нужно.

  // Недоставленные подтверждения и бланки (канал лежал) — первыми: клиент
  // ждёт их по конкретной работе, в отличие от рассылки и напоминаний.
  const outbox = await step("outbox", { sent: 0, failed: 0, unconfirmed: 0, expired: 0, left: 0 }, () =>
    processWhatsappOutbox(db, { deadlineAt: startedAt + TIME_BUDGET_MS, channelAuthorized: channel.authorized }));

  // Очередь рассылки сегментам — по десять за прогон, в тот же бюджет времени.
  // Состояние канала — из проверки выше: при лежащем WhatsApp очередь не
  // трогается, иначе каждый 403 от Wappi превращался в «отправлено».
  const outreach = await step("outreach", { sent: 0, failed: 0, left: 0 }, async () =>
    processOutreachQueue(db, { deadlineAt: startedAt + TIME_BUDGET_MS, channelAuthorized: channel.authorized }));

  const delivery = await step("delivery", { sent: 0, failed: 0, unconfirmed: 0, unsendable: 0, errored: 0, deferred: 0 }, async () => {
    const tally = { sent: 0, failed: 0, unconfirmed: 0, unsendable: 0, errored: 0, deferred: 0 };
    if (!channel.authorized) return tally;
    const ready = await db.prepare(`SELECT r.id, r.customer_id AS customerId, r.message, c.phone
      FROM service_reminders r JOIN customers c ON c.id=r.customer_id
      WHERE r.status='ready' ORDER BY r.scheduled_at, r.id LIMIT 50`).all() as Array<{ id: number; customerId: number; message: string; phone: string }>;
    // Одному человеку — одно сообщение за запуск. У клиента бывает две машины,
    // а у машины — мотор и коробка: срок по ним подходит в одни и те же дни, и
    // он получал подряд три-четыре одинаковых по смыслу «пора менять масло».
    // Это выглядит как рассылка, за такое жалуются и блокируют номер сервиса.
    // Остальные напоминания остаются в очереди и уйдут следующей ночью.
    const contacted = new Set<number>();
    for (const reminder of ready) {
      if (outOfTime()) break;
      if (contacted.has(Number(reminder.customerId))) {
        tally.deferred += 1;
        continue;
      }
      try {
        // Отметка ставится ДО обращения к каналу. Порядок именно такой из-за
        // обрыва посередине: если сначала отправить, а потом записать, то
        // убитая на этом месте функция оставит напоминание в очереди — и
        // назавтра человек получит второе такое же сообщение. Сообщение,
        // отправленное дважды, сервис выставляет навязчивым; неотправленное
        // напоминание подхватится при следующей замене.
        const claimed = await db.prepare("UPDATE service_reminders SET status='sent', sent_at=? WHERE id=? AND status='ready'")
          .run(new Date().toISOString(), reminder.id);
        if (claimed.changes !== 1) continue;
        // Попытка засчитана сразу после отметки: чем бы канал ни ответил,
        // второе сообщение этому клиенту сегодня уже не уйдёт.
        contacted.add(Number(reminder.customerId));
        // Номер без WhatsApp (F13) Wappi больше не дёргаем: ответ «unsendable»
        // приходит сразу, и напоминание закрывается ниже как failed.
        const result = await sendToClientPhone(db, reminder.phone, reminder.message);
        if (result.ok) {
          await audit("system", "wappi", "whatsapp_reminder_sent", "service_reminder", reminder.id);
          tally.sent += 1;
          continue;
        }
        const outcome = classifySendFailure(result.error, result.reason);
        if (outcome === "unknown") {
          // Исход неизвестен: запрос оборвался или канал ответил невнятно.
          // Оставляем отметку об отправке — повтор вслепую хуже пропуска:
          // клиент получил бы то же сообщение второй раз, а пропущенное
          // напоминание подхватится при следующей замене.
          await audit("system", "wappi", "whatsapp_reminder_unconfirmed", "service_reminder", reminder.id, { error: result.error });
          tally.unconfirmed += 1;
        } else if (outcome === "unsendable") {
          // На этот номер не отправить никогда — повторять каждый запуск
          // незачем, иначе строка вечно занимает место в очереди из пятидесяти.
          await db.prepare("UPDATE service_reminders SET status='failed' WHERE id=? AND status='sent'").run(reminder.id);
          await audit("system", "wappi", "whatsapp_reminder_unsendable", "service_reminder", reminder.id, { error: result.error });
          tally.unsendable += 1;
        } else {
          // Канал отказал осознанно — сообщение точно не ушло: возвращаем в
          // очередь, следующий запуск повторит.
          await db.prepare("UPDATE service_reminders SET status='ready', sent_at=NULL WHERE id=? AND status='sent'").run(reminder.id);
          await audit("system", "wappi", "whatsapp_reminder_failed", "service_reminder", reminder.id, { error: result.error });
          tally.failed += 1;
        }
      } catch (cause) {
        // Осечка базы на одном напоминании не должна обрывать очередь:
        // раньше она уносила и остаток рассылки, и отчёт о том, что уже ушло.
        console.error("[reminders] напоминание не обработано", reminder.id, cause);
        tally.errored += 1;
      }
    }
    return tally;
  });

  // Хвост очереди считается запросом, а не вычитанием из выборки в пятьдесят
  // строк: при завале старая арифметика показывала ноль и владелец не видел,
  // что рассылка не успевает.
  const pending = await step("pending", 0, async () => Number(
    (await db.prepare("SELECT COUNT(*) AS total FROM service_reminders WHERE status='ready'").get<{ total: number }>())?.total ?? 0,
  ));

  const report = {
    ok: failures.length === 0,
    processed: promoted, cancelled, abandonedOrders,
    sent: delivery.sent, failed: delivery.failed,
    // Отправлено, но подтверждения не было: повторять нельзя, знать — нужно.
    unconfirmed: delivery.unconfirmed,
    // Номер, на который отправить невозможно: напоминание закрыто как failed.
    unsendable: delivery.unsendable,
    // Отложено до следующей ночи: этому клиенту сегодня уже написали.
    deferred: delivery.deferred,
    errored: delivery.errored,
    // Сколько осталось на следующий запуск: ноль означает, что очередь пуста.
    pending,
    outreach,
    // Досылка недоставленных сообщений клиентам по работам.
    outbox,
    whatsappConnected: channel.authorized,
    whatsappDetail: channel.detail,
    errors: failures,
    elapsedMs: Date.now() - startedAt,
  };
  // Частичный успех — это 200 с перечнем сбоев: часть работы сделана. И
  // только когда не получилось ничего, крон-лог должен гореть красным.
  return { status: failures.length > 0 && failures.length === stepsRun ? 500 : 200, report };
}

async function runScheduler(request: Request): Promise<Response> {
  try {
    const { status, report } = await processDueReminders();
    return Response.json(report, { status });
  } catch (cause) {
    // Раньше сорвавшийся запуск уходил голой 500-кой мимо всякого учёта:
    // крон его не повторяет, и сутки проходили без напоминаний.
    reportRouteError("reminders.process", request, cause);
    return Response.json({
      ok: false,
      error: "Планировщик не отработал: база не ответила. Напоминания не потеряны — их разошлёт следующий запуск.",
    }, { status: 503 });
  }
}

export async function POST(request: Request) {
  if (!isCronRequest(request) && !isStaffRequest(request, ["manager", "owner"])) {
    return (await cronSecretMissing(request)) ?? staffUnauthorized();
  }
  return runScheduler(request);
}

/** Что показывать персоналу по умолчанию: живая очередь, а не архив. */
const OPEN_REMINDER_STATUSES = ["scheduled", "ready", "failed"];
const KNOWN_REMINDER_STATUSES = [...OPEN_REMINDER_STATUSES, "sent", "cancelled"];

export async function GET(request: Request) {
  // Vercel Cron делает GET: для крона выполняется обработка, для персонала —
  // как раньше отдаётся список напоминаний.
  if (isCronRequest(request)) return runScheduler(request);
  if (!isStaffRequest(request, ["manager", "owner"])) {
    return (await cronSecretMissing(request)) ?? staffUnauthorized();
  }
  const db = getDb();
  // Сортировка по сроку идёт от самых старых, а лимит — сто строк. Пока
  // фильтра не было, эту сотню занимали давно отправленные и отменённые
  // напоминания, и менеджер не видел ни одного живого. Отдельным статусом в
  // параметре можно посмотреть и архив.
  const requestedStatus = new URL(request.url).searchParams.get("status") ?? "";
  const statuses = KNOWN_REMINDER_STATUSES.includes(requestedStatus) ? [requestedStatus] : OPEN_REMINDER_STATUSES;
  const reminders = await db.prepare(`SELECT r.id, r.system, r.target_mileage_km AS targetMileageKm,
      r.estimated_daily_km AS estimatedDailyKm, r.scheduled_at AS scheduledAt, r.status, r.message,
      c.name AS customerName, c.phone, v.make, v.model, v.plate
    FROM service_reminders r JOIN customers c ON c.id=r.customer_id JOIN vehicles v ON v.id=r.vehicle_id
    WHERE r.status IN (${statuses.map(() => "?").join(",")})
    ORDER BY r.scheduled_at, r.id LIMIT 100`).all(...statuses);
  return Response.json({ reminders, whatsappConnected: wappiConfigured() });
}
