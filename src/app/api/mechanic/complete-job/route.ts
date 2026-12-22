import { audit, getDb } from "@/lib/db";
import { mechanicDatabaseFailure } from "@/app/api/mechanic/_lib/database-failure";
import { estimateReminder, parseServiceInterval, SERVICE_INTERVAL_KM } from "@/lib/mileage-reminders";
import { sha256 } from "@/lib/receipt-verifier";
import {
  assertStaffAssignment,
  authorizeServiceVolume,
  getStaffSession,
  StaffAssignmentError,
  StaffVolumePolicyError,
  staffAuditIdentity,
  staffUnauthorized,
} from "@/lib/staff-auth";
import { z } from "zod";
import { publicRequestOrigin } from "@/lib/public-origin";
import { clientInvitePath } from "@/lib/client-routes";
import { wappiConfigured } from "@/lib/wappi.server";
import { dispatchClientWhatsapp, type ClientWhatsappOutcome } from "@/lib/whatsapp-outbox.server";
import { buildCompletionMessage } from "@/lib/whatsapp-messages";
import { getSettingNumber, SETTING_KEYS } from "@/lib/settings.server";
import { ensureJobVolumeReferenceSchema } from "@/lib/job-volume-reference.server";
import { ensureWarrantyJobSchema } from "@/lib/warranty-job.server";
import { ensureExtraServicesSchema } from "@/lib/extra-services.server";
import { ensureStockNoteSchema } from "@/lib/stock-note.server";
import { FLUID_VOLUME_MAX_ML, FLUID_VOLUME_MIN_ML, resolveExtraServices } from "@/lib/extra-services";
import { assignJobServices, listJobServices } from "@/lib/job-services.server";
import { issueFirstInvite } from "@/lib/client-invites.server";
import { containerClientPricePerLiter, drawFluid, InsufficientFluidError } from "@/lib/fluid-draw.server";
import { recordWorkshopOilDebt, storageMarkups } from "@/lib/storage.server";
import { ensureShiftSchema, shiftForCompletedJob } from "@/lib/mechanic-shifts.server";
import { evidencePickedVolumeMl } from "@/lib/canister-picks.server";
import { workshopClientsSchemaReady, workshopPricingFor } from "@/lib/workshop-clients.server";
import { notifyCustomer } from "@/lib/client-notifications.server";
import { ratingLink } from "@/lib/job-ratings.server";
import { inspectionsByJob, saveJobInspection } from "@/lib/job-inspections.server";
import { accrueJobEarning, earningsForJob, ensureJobEarningsSchema } from "@/lib/job-earnings.server";
import { describeRecommendations, INSPECTION_STATES } from "@/lib/inspection-checklist";

export const runtime = "nodejs";
/**
 * Закрытие работы дополнительно отправляет клиенту сообщение в WhatsApp —
 * внешнему каналу нужен запас времени.
 */
export const maxDuration = 30;

const schema = z.object({
  /**
   * QR задания — его присылает только старое приложение механика. С 08.10.2026
   * обычный путь без него: работу закрывает менеджер у стойки кнопкой «Готово»
   * (см. standInMechanicId). Механик без токена работу не закроет.
   */
  token: z.string().min(20).max(200).optional(),
  jobId: z.number().int().positive(),
  /**
   * Пробег необязателен. Одометр бывает не виден — приборка не горит, машина
   * заехала на буксире, цифра стёрлась. Раньше без пробега работу закрыть
   * было нельзя, и механик вписывал любое число, лишь бы форма прошла: в
   * истории оставалась выдумка, а по ней потом считалось напоминание.
   * Пустое поле честнее — тогда за точку отсчёта берётся последний известный
   * пробег, а отметка «сверено механиком» не ставится.
   */
  mileageKm: z.number().int().min(0).max(5_000_000).nullish(),
  // Услуга «только фильтры» закрывается без позиций масла.
  // Литраж — любой разумный: от долива в миллилитры до 200 л грузовика.
  // Справочник и норматив здесь только информация — см. authorizeServiceVolume.
  items: z.array(z.object({
    itemId: z.number().int().positive(),
    actualVolumeMl: z.number().int().min(FLUID_VOLUME_MIN_ML).max(FLUID_VOLUME_MAX_ML),
  })).min(0).max(2),
  volumeOverrideReason: z.string().trim().max(500).optional(),
  // Подтверждение нереального скачка пробега (>30 000 км с прошлой сверки).
  mileageConfirmed: z.boolean().default(false),
  /**
   * Комментарий менеджера к закрытию у стойки. С 08.10.2026 это обычный путь,
   * поэтому поле необязательное: если написали — оно уходит в журнал.
   */
  standInReason: z.string().trim().max(300).default(""),
  /**
   * Кто делал машину — механик, которого менеджер выбрал при «Готово».
   *
   * Обычно он уже стоит на работе (выбран на приёмке или в очереди). Если
   * механика не назначили или выбрали другого — сервер сам ставит этого:
   * иначе работу некому записать и некому платить.
   */
  standInMechanicId: z.number().int().positive().optional(),
  /**
   * Чек-лист осмотра: что механик увидел под капотом и на подъёмнике.
   * Пункт без отметки не присылается — «не смотрели» честнее, чем «ок».
   */
  inspection: z.array(z.object({
    key: z.string().trim().min(1).max(40),
    state: z.enum(INSPECTION_STATES as [string, ...string[]]),
    note: z.string().trim().max(300).optional(),
  })).max(30).optional(),
  /**
   * Что сделали заодно: антифриз, фильтр кондиционера, свечи. Приходят коды
   * из справочника — подпись сервер подставляет сам, чтобы в базу не попадал
   * произвольный текст с чужого экрана.
   */
  extraServices: z.array(z.string().trim().max(40)).max(8).default([]),
});

const MILEAGE_JUMP_KM = 30_000;
class MileageJumpError extends Error {}

/**
 * Тексты отказа базы для механика: что случилось и что делать.
 *
 * Раньше на любой отказ с кодом уходило одно «повторите через минуту» — в том
 * числе на поломку вроде отсутствующей колонки, от которой повтор не спасает.
 * Разбор на «временно занята» и «сломано» живёт в mechanicDatabaseFailure.
 */
const FAILURE_TEXTS = {
  retry: "База временно недоступна. Работа не записана — повторите через минуту.",
  broken: "Сбой на сервере, работа не записана. Повторять бесполезно — позовите менеджера.",
};

/**
 * Ссылка на кабинет для карточки после работы.
 *
 * Раньше здесь стоял постоянный код машины: /client?token=<код>. Он не
 * истекает и не требует входа, поэтому пересланная в чат карточка открывала
 * постороннему VIN, госномер и всю историю. Теперь у кого кабинет есть — тому
 * обычная страница входа, у кого нет — одноразовое приглашение на двое суток.
 *
 * Ссылка не критична: если приглашение выписать не вышло (клиент уже получил
 * пять за час), карточка уйдёт без неё — работа от этого не пропадает.
 */
async function cabinetLink(request: Request, customerId: number, vehicleId: number): Promise<string | undefined> {
  const origin = publicRequestOrigin(request);
  // Приглашение выписывается один раз за всё время — на первой приёмке.
  // Раньше здесь звался createInvite напрямую, и после КАЖДОЙ работы клиенту
  // уходила новая ссылка: пять штук за час на человека, который просто ездит
  // к нам обслуживаться. Теперь у кого кабинет есть — обычная страница входа,
  // у кого приглашение уже выписано — тоже она (ссылка у него на руках), и
  // только по-настоящему новому клиенту уходит ключ.
  const invite = await issueFirstInvite({ customerId, vehicleId, createdBy: "mechanic" });
  // /invite, а не /client/invite: старые сборки приложения перехватывают
  // /client/* и не знают экрана приглашения (см. clientInvitePath).
  if (invite.status === "issued") return `${origin}${clientInvitePath(invite.secret)}`;
  if (invite.status === "has-cabinet") return `${origin}/client/login`;
  return `${origin}/client/login`;
}

export async function POST(request: Request) {
  const session = getStaffSession(request, ["mechanic", "manager", "owner"]);
  if (!session) return staffUnauthorized();
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Проверьте пробег и фактические объёмы" }, { status: 400 });
  const { token, jobId, mileageKm: reportedMileageKm, items, volumeOverrideReason, mileageConfirmed, standInReason, standInMechanicId, inspection } = parsed.data;
  const extras = resolveExtraServices(parsed.data.extraServices);
  const mileageReported = typeof reportedMileageKm === "number";
  // Без токена работу закрывает менеджер у стойки («Готово» в очереди).
  const standIn = !token;
  if (standIn && session.role === "mechanic") {
    return Response.json({ error: "Работу закрывает менеджер у стойки кнопкой «Готово» — скажите ему, что машина готова" }, { status: 403 });
  }
  // Закрытие у стойки — обычный путь (08.10.2026): механика выбирает менеджер,
  // QR не нужен. Причина больше не обязательна; если её написали — она в журнале.
  const tokenHash = token ? sha256(token) : "";
  const db = getDb();
  try {
    // Проверка учётки, подготовка схемы и чтение настроек — тоже обращения к
    // базе, и раньше они стояли до try. Недоступная база уносила исключение
    // наружу мимо всякой обработки: платформа отдавала пустой 500, а механик
    // видел «ответ сервера 500» вместо «повторите через минуту».
    if (session.role === "mechanic" && !(await db.prepare("SELECT 1 FROM employees WHERE id=? AND role='mechanic' AND active=1").get(session.employeeId))) {
      return Response.json({ error: "Учётная запись механика отключена" }, { status: 403 });
    }
    await ensureJobVolumeReferenceSchema(db);
    await ensureWarrantyJobSchema(db);
    await ensureExtraServicesSchema(db);
    // Колонку note у движений по бочке пишет именно этот маршрут, а страховала
    // её до сих пор только страница бочек владельца. На базе без миграции
    // 202609020005 закрытие работы падало до первой операции по складу.
    await ensureStockNoteSchema(db);
    // Схему смен готовим здесь же. Внутри транзакции этого делать нельзя:
    // CREATE TABLE под уже взятыми блокировками строк — и упавший DDL отменяет
    // на Postgres всю транзакцию целиком.
    await ensureShiftSchema(db);
    // Начисления по позициям: строк на работу может быть две (см. job-earnings).
    await ensureJobEarningsSchema(db);
    // Ставка механика — из настроек владельца (по умолчанию 3 000 ₸ за позицию).
    const earningPerItemTiyn = await getSettingNumber(SETTING_KEYS.mechanicEarningPerItemTiyn, 300000, db);
    // Замена одних фильтров стоит отдельно: машину не поднимают на слив и
    // бочку не открывают. Раньше такая работа шла по полной ставке, потому что
    // начисление считалось «не меньше одной позиции».
    const earningFiltersTiyn = await getSettingNumber(SETTING_KEYS.mechanicEarningFiltersTiyn, 150000, db);
    // Наценки — до транзакции: настройки при первом обращении готовят свою
    // таблицу. Нужны, чтобы записать цену литра клиенту в строку списания.
    const markups = await storageMarkups(db).catch(() => ({ drum: 30, canister: 40, wholesale: 0 }));
    // Клиент от СТО-партнёра: масло списывается по опту — цена литра в строке
    // списания и маржа владельца считаются как у самого СТО.
    const workshopSchema = await workshopClientsSchemaReady(db);
    const jobCustomer = await db.prepare("SELECT customer_id AS customerId FROM service_jobs WHERE id = ?").get<{ customerId: number }>(jobId).catch(() => undefined);
    const workshopPricing = jobCustomer ? await workshopPricingFor(db, { customerId: Number(jobCustomer.customerId), schemaReady: workshopSchema }).catch(() => null) : null;
    const result = await db.transaction(async (tx) => {
      if (!standIn) {
        const capability = await tx.prepare(`SELECT used_at AS usedAt
          FROM service_job_tokens WHERE token_hash=? AND job_id=?`).get(tokenHash, jobId) as
          | { usedAt: string | null }
          | undefined;
        if (!capability?.usedAt) {
          throw new Error("Нет действующего доступа к этой работе");
        }
      }
      const job = await tx.prepare(`SELECT j.*, v.mileage_km AS lastMileageKm,
          (SELECT mr.mileage_km FROM mileage_readings mr
             WHERE mr.vehicle_id = j.vehicle_id AND mr.verification_status = 'verified' AND mr.corrected_at IS NULL
             ORDER BY mr.created_at DESC, mr.id DESC LIMIT 1) AS verifiedMileageKm
        FROM service_jobs j
        JOIN vehicles v ON v.id=j.vehicle_id WHERE j.id=? FOR UPDATE`).get(jobId) as Record<string, unknown> | undefined;
      if (!job) throw new Error("Работа не найдена");
      // Механика могли не выбрать ни на приёмке, ни в очереди. Тогда его
      // называет менеджер при закрытии — и с этого момента работа его.
      if (job.mechanic_id === null || job.mechanic_id === undefined) {
        if (!standInMechanicId) {
          throw new Error("У этой работы не выбран механик. Укажите, кто её делал — без этого работу некому записать.");
        }
        const stand = await tx.prepare("SELECT id FROM employees WHERE id = ? AND role = 'mechanic' AND active = 1")
          .get<{ id: number }>(standInMechanicId);
        if (!stand) throw new Error("Механик не найден или отключён");
        await tx.prepare("UPDATE service_jobs SET mechanic_id = ? WHERE id = ? AND mechanic_id IS NULL").run(stand.id, jobId);
        job.mechanic_id = stand.id;
      }
      // Менеджер закрывает у стойки и выбрал другого механика — работу делал он:
      // ставка за этот заход и запись в истории машины — ему. Начисленное раньше
      // за частично закрытые позиции остаётся у того, кто их закрыл.
      let reassignedFrom: number | null = null;
      if (standIn && standInMechanicId && Number(job.mechanic_id) !== standInMechanicId) {
        const next = await tx.prepare("SELECT id FROM employees WHERE id = ? AND role = 'mechanic' AND active = 1")
          .get<{ id: number }>(standInMechanicId);
        if (!next) throw new Error("Механик не найден или отключён");
        reassignedFrom = Number(job.mechanic_id);
        await tx.prepare("UPDATE service_jobs SET mechanic_id = ? WHERE id = ?").run(next.id, jobId);
        job.mechanic_id = next.id;
      }
      assertStaffAssignment(session, Number(job.mechanic_id));
      // Переделка по гарантии: масло спишется как потеря, а не как продажа, и
      // тот, кто налажал, второй раз за ту же машину не получит.
      const warrantyForJobId = job.warranty_for_job_id ? Number(job.warranty_for_job_id) : null;
      const originalMechanicId = warrantyForJobId
        ? Number((await tx.prepare("SELECT mechanic_id AS mechanicId FROM service_jobs WHERE id = ?")
            .get<{ mechanicId: number }>(warrantyForJobId))?.mechanicId ?? 0)
        : 0;
      if (standIn) {
        // Задание у стойки обычно никто и не открывал: механика назначил
        // менеджер, QR задания ему не показывали, и работа стоит в 'ready'.
        if (!["ready", "in_progress"].includes(String(job.status))) throw new Error("Работа уже завершена или отменена");
        if (job.status === "ready") {
          await tx.prepare("UPDATE service_jobs SET status='in_progress' WHERE id=? AND status='ready'").run(jobId);
          // Токен задания (его ещё выпускает приёмка для старого приложения)
          // гасим как использованный, а не удаляем: если менеджер записал
          // только двигатель, по тому же токену можно вернуться к коробке
          // (сценарий «продолжить работу»).
          await tx.prepare("UPDATE service_job_tokens SET used_at=CURRENT_TIMESTAMP WHERE job_id=? AND used_at IS NULL").run(jobId);
          job.status = "in_progress";
        }
      } else if (job.status !== "in_progress") throw new Error("Работа не открыта или уже завершена");
      // Точка отсчёта — только пробег, сверенный механиком. Значение из
      // vehicles.mileage_km клиент мог поднять сам из приложения (в том числе
      // опечаткой), и тогда фактический одометр оказался бы «ниже
      // подтверждённого» — работу нельзя было бы закрыть вообще.
      const verifiedMileage = job.verifiedMileageKm === null || job.verifiedMileageKm === undefined ? null : Number(job.verifiedMileageKm);
      const mileageReference = verifiedMileage ?? Number(job.lastMileageKm);
      // Нижняя граница — самая свежая цифра, записанная сотрудником: сверка
      // механика или приёмка этой же работы. Цифру с приёмки клиент из
      // приложения поднять не может, в отличие от vehicles.mileage_km.
      const intakeMileage = Number(job.initial_mileage_km) || 0;
      const mileageFloor = Math.max(verifiedMileage ?? 0, intakeMileage);
      // Пробег не назвали — считаем от последнего известного. Проверки ниже
      // сторожат одометр, а сторожить нечего, когда цифры нет.
      const mileageKm = mileageReported ? Number(reportedMileageKm) : mileageReference;
      if (mileageReported) {
        if (verifiedMileage !== null && mileageKm < verifiedMileage) {
          throw new Error(`Пробег ниже сверенного механиком: ${verifiedMileage.toLocaleString("ru-KZ")} км`);
        }
        // Одометр назад не крутится. На первом визите машины сверенной отметки
        // ещё нет, и промах по клавише проходил молча: 150 000 превращались в
        // 15 000, а клиент получал бланк с чужим пробегом и сроком следующей
        // замены из ниоткуда. Отбивать наглухо нельзя — приборку меняют, да и на
        // стойке ошибаются, — поэтому спрашиваем подтверждение тем же способом,
        // что и при скачке вверх.
        if (!mileageConfirmed && mileageKm < mileageFloor) {
          throw new MileageJumpError(`Пробег ${mileageKm.toLocaleString("ru-KZ")} км ниже записанного при приёмке (${mileageFloor.toLocaleString("ru-KZ")} км) на ${(mileageFloor - mileageKm).toLocaleString("ru-KZ")} км — сверьте одометр и подтвердите`);
        }
        if (!mileageConfirmed && mileageKm - mileageReference > MILEAGE_JUMP_KM) {
          throw new MileageJumpError(`Пробег ${mileageKm.toLocaleString("ru-KZ")} км больше прошлого (${mileageReference.toLocaleString("ru-KZ")} км) на ${(mileageKm - mileageReference).toLocaleString("ru-KZ")} км — сверьте одометр и подтвердите`);
        }
      }
      const rows = await tx.prepare(`SELECT ji.id, ji.system, ji.container_id AS containerId, ji.product_id AS productId,
        ji.expected_volume_ml AS expectedVolumeMl, ji.reference_volume_ml AS referenceVolumeMl,
        ji.actual_volume_ml AS actualVolumeMl, ji.selection_evidence AS selectionEvidence, c.remaining_ml AS remainingMl
        FROM service_job_items ji JOIN containers c ON c.id=ji.container_id WHERE ji.job_id=? FOR UPDATE`).all(jobId) as Array<Record<string, unknown>>;
      // Позиции, закрытые в прошлый заход: масло по ним уже списано, второй
      // раз их трогать нельзя.
      const openRows = rows.filter((row) => row.actualVolumeMl === null || row.actualVolumeMl === undefined);
      for (const submitted of items) {
        if (!openRows.some((row) => Number(row.id) === submitted.itemId)) {
          throw new Error("Эта позиция уже закрыта или не принадлежит работе");
        }
      }
      // Сделали двигатель, а на коробку не хватило жидкости — это нормальная
      // жизнь цеха. Раньше выход был один: соврать про объём или потерять
      // работу целиком. Теперь закрывается то, что реально сделано, а работа
      // остаётся открытой до оставшихся позиций.
      const pendingRows = openRows.filter((row) => !items.some((submitted) => submitted.itemId === Number(row.id)));
      // Заказ с маслом нельзя закрыть, не назвав ни одного объёма: масло не
      // спишется со склада, а ставка механику начислится и бланк уйдёт клиенту.
      // Услуга «только фильтры» сюда не попадает — у неё позиций масла нет вовсе.
      if (!items.length && openRows.length > 0) {
        throw new Error("Укажите, сколько масла залито: без объёмов работу закрыть нельзя");
      }
      const partial = pendingRows.length > 0 && items.length > 0;

      // client_access_id берём здесь же: раньше за ним ходили в vehicles вторым
      // запросом уже в конце транзакции — лишний поход в базу за колонкой той же
      // строки, которую только что прочитали.
      const vehicle = await tx.prepare(`SELECT v.estimated_daily_km AS estimatedDailyKm, v.make, v.model, v.plate,
        v.client_access_id AS clientAccessId,
        c.id AS customerId, c.name AS customerName, c.phone FROM vehicles v JOIN customers c ON c.id=v.customer_id WHERE v.id=?`)
        .get(job.vehicle_id) as { estimatedDailyKm: number; make: string; model: string; plate: string; clientAccessId: string | null; customerId: number; customerName: string; phone: string };
      if (mileageReported) {
        // Дневной пробег — догадка менеджера на приёмке. Между двумя
        // сверенными показаниями есть настоящая цифра: пересчитываем её,
        // когда прошло хотя бы две недели и цифра разумная (5–500 км/день).
        // От неё считаются напоминания — промахов становится меньше.
        const previousReading = await tx.prepare(`SELECT mileage_km AS mileageKm, created_at AS createdAt FROM mileage_readings
            WHERE vehicle_id = ? AND verification_status = 'verified' AND corrected_at IS NULL
            ORDER BY created_at DESC, id DESC LIMIT 1`).get<{ mileageKm: number; createdAt: string | Date }>(job.vehicle_id).catch(() => undefined);
        if (previousReading) {
          const since = new Date(previousReading.createdAt instanceof Date ? previousReading.createdAt : String(previousReading.createdAt).replace(" ", "T"));
          const days = (Date.now() - since.getTime()) / 86_400_000;
          const drivenKm = mileageKm - Number(previousReading.mileageKm);
          if (Number.isFinite(days) && days >= 14 && drivenKm > 0) {
            const dailyKm = Math.round(drivenKm / days);
            if (dailyKm >= 5 && dailyKm <= 500) {
              await tx.prepare("UPDATE vehicles SET estimated_daily_km = ? WHERE id = ?").run(dailyKm, job.vehicle_id);
              vehicle.estimatedDailyKm = dailyKm;
            }
          }
        }
      }
      const balances: Array<{ itemId: number; balance: number }> = [];
      const volumeChecks: Array<Record<string, unknown>> = [];
      // Что закрытие приняло, но владельцу стоит проверить: объём вне коридора,
      // масла по книге меньше, чем залито. Работу это не держит — уходит в
      // журнал (manager_job_completed / manager_job_partially_completed) и в ответ.
      const warnings: string[] = [];
      const stockShortfalls: Array<{ itemId: number; system: string; productId: number; actualVolumeMl: number; drawnMl: number; shortfallMl: number }> = [];
      // У двигателя и коробки сроки разные: мотору завод пишет 10 000 км,
      // коробке — 40-60 тысяч. Держим их порознь, иначе общая цифра звала бы
      // клиента в коробку втрое чаще, чем нужно.
      const nextServiceBySystem: Array<{ system: "engine" | "transmission"; nextServiceKm: number; intervalKm: number }> = [];
      for (const submitted of items) {
        const row = rows.find((candidate) => Number(candidate.id) === submitted.itemId);
        if (!row) throw new Error("Позиция работы не найдена");
        const volumeCheck = authorizeServiceVolume({
          session,
          expectedVolumeMl: Number(row.expectedVolumeMl),
          // Коридор строится вокруг сверенной при приёмке ёмкости: цифра,
          // набранная на стойке, может быть промахом разрядом.
          referenceVolumeMl: row.referenceVolumeMl === null || row.referenceVolumeMl === undefined ? null : Number(row.referenceVolumeMl),
          actualVolumeMl: submitted.actualVolumeMl,
          overrideReason: volumeOverrideReason,
        });
        const systemLabel = row.system === "transmission" ? "Коробка" : "Двигатель";
        volumeChecks.push({
          itemId: submitted.itemId,
          expectedVolumeMl: Number(row.expectedVolumeMl),
          actualVolumeMl: submitted.actualVolumeMl,
          ...volumeCheck,
        });
        if (volumeCheck.warning) warnings.push(`${systemLabel}: ${volumeCheck.warning}`);
        // В назначенной бочке могло остаться меньше, чем залито: механик
        // дочистил донышко и добрал из новой. Списание идёт по цепочке бочек
        // одного продукта, каждая — отдельной строкой в журнале.
        //
        // Масло уже в машине, поэтому нехватка по книге больше не отказ: раньше
        // механик получал 409 «позовите менеджера», и работа висела открытой,
        // пока кто-то не пересчитает бочку. Теперь списывается сколько есть (в
        // минус тара не уходит), а недостача пишется в журнал работы.
        let itemEvidence: Record<string, unknown> = {};
        try { itemEvidence = JSON.parse(String(row.selectionEvidence || "{}")) as Record<string, unknown>; } catch { itemEvidence = {}; }
        // Канистры, купленные на приёмке целиком, уже списаны при оплате:
        // со склада доливаем только то, что залили сверх них.
        const pickedMl = evidencePickedVolumeMl(itemEvidence);
        const drawVolumeMl = pickedMl > 0 ? Math.max(0, submitted.actualVolumeMl - pickedMl) : submitted.actualVolumeMl;
        const draws = drawVolumeMl > 0 ? await drawFluid(tx, {
          productId: Number(row.productId),
          preferredContainerId: Number(row.containerId),
          volumeMl: drawVolumeMl,
          itemId: submitted.itemId,
          allowShortfall: true,
        }) : [];
        const drawnMl = draws.reduce((sum, draw) => sum + draw.volumeMl, 0);
        const shortfallMl = drawVolumeMl - drawnMl;
        const shortfallNote = shortfallMl > 0
          ? `Недостача ${shortfallMl} мл: залито ${submitted.actualVolumeMl} мл, в таре было ${drawnMl} мл`
          : "";
        if (shortfallMl > 0) {
          stockShortfalls.push({ itemId: submitted.itemId, system: String(row.system), productId: Number(row.productId), actualVolumeMl: submitted.actualVolumeMl, drawnMl, shortfallMl });
          const liters = (ml: number) => (ml / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 2 });
          warnings.push(`${systemLabel}: залито ${liters(submitted.actualVolumeMl)} л, а в таре этого масла по книге было ${liters(drawnMl)} л — списано ${liters(drawnMl)} л, недостача ${liters(shortfallMl)} л записана в журнал. Проверьте остаток и приход.`);
        }
        const balance = draws.find((draw) => draw.containerId === Number(row.containerId))?.balanceMl
          ?? draws[draws.length - 1]?.balanceMl ?? 0;
        // За чей счёт это масло: отметку ставит приёмка, когда менеджер выбрал
        // СТО-партнёра. Переделка по гарантии — за наш счёт, долг не пишем.
        const debtTarget = itemEvidence.workshopDebt as { workshopId?: number; workshopName?: string } | undefined;
        const workshopDebtId = !warrantyForJobId && Number(debtTarget?.workshopId) > 0 ? Number(debtTarget!.workshopId) : 0;
        const stoNoChargeName = String((itemEvidence.stoNoCharge as { workshopName?: string } | undefined)?.workshopName ?? "").trim().slice(0, 80);
        for (const [drawIndex, draw] of draws.entries()) {
          // Масло на переделке — не продажа, а потеря сервиса: иначе брак
          // выглядит в отчётах как обычная выручка от замены.
          // Цена литра фиксируется в момент списания: маржа за прошлый месяц
          // не должна меняться, когда владелец поднимет наценку сегодня.
          const pricePerLiterTiyn = await containerClientPricePerLiter(tx, draw.containerId, markups, workshopPricing ? "workshop" : "client", workshopPricing?.markupPercent ?? null);
          await tx.prepare(`INSERT INTO stock_movements (container_id, job_id, type, delta_ml, balance_after_ml, note, sale_price_per_liter_tiyn) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(draw.containerId, jobId, warrantyForJobId ? "loss" : "service", -draw.volumeMl, draw.balanceMl,
              [warrantyForJobId ? `Переделка по гарантии, исходная работа #${warrantyForJobId}` : "",
                // Масло для СТО без цены: в журнале бочки видно, кому ушло и что цена — мимо CRM.
                stoNoChargeName ? `СТО «${stoNoChargeName}» — без цены` : "",
                draws.length > 1 ? `Долив из ${draws.length} бочек` : "",
                // Недостача — на последней строке списания: по журналу бочки
                // видно, где книга разошлась с цехом.
                drawIndex === draws.length - 1 ? shortfallNote : ""].filter(Boolean).join(" · "),
              pricePerLiterTiyn > 0 ? pricePerLiterTiyn : null);
          // Масло клиента СТО-партнёра: деньги берём не с клиента, а с СТО —
          // строка под запись во вкладке «Опт», гасится кнопкой «Получить».
          if (workshopDebtId) {
            await recordWorkshopOilDebt(tx, {
              containerId: draw.containerId, productId: Number(row.productId), volumeMl: draw.volumeMl,
              pricePerLiterTiyn, workshopId: workshopDebtId, customerId: Number(vehicle.customerId) || null,
              jobId, jobCode: String(job.code ?? ""), soldBy: standIn ? "менеджер за механика" : "механик",
            }).catch((error) => console.error("[долг СТО] строка за масло не записана", error));
          }
        }
        // Недостача по книге не делает масло бесплатным: клиенту СТО залито
        // столько, сколько залито, и долг СТО — за весь объём. Цена — по таре,
        // назначенной при приёмке.
        if (workshopDebtId && shortfallMl > 0) {
          const shortfallContainerId = draws[draws.length - 1]?.containerId ?? Number(row.containerId);
          const pricePerLiterTiyn = await containerClientPricePerLiter(tx, shortfallContainerId, markups, workshopPricing ? "workshop" : "client", workshopPricing?.markupPercent ?? null);
          await recordWorkshopOilDebt(tx, {
            containerId: shortfallContainerId, productId: Number(row.productId), volumeMl: shortfallMl,
            pricePerLiterTiyn, workshopId: workshopDebtId, customerId: Number(vehicle.customerId) || null,
            jobId, jobCode: String(job.code ?? ""), soldBy: standIn ? "менеджер за механика" : "механик",
          }).catch((error) => console.error("[долг СТО] строка за недостачу не записана", error));
        }
        await tx.prepare("UPDATE service_job_items SET actual_volume_ml=? WHERE id=?").run(submitted.actualVolumeMl, submitted.itemId);
        // Интервал берём заводской, если справочник его назвал: писать всем
        // подряд 5 000 км там, где завод разрешает 10 000, — значит спорить с
        // мануалом на глазах у клиента.
        const factoryInterval = typeof itemEvidence.serviceInterval === "string" ? itemEvidence.serviceInterval : null;
        const intervalKm = parseServiceInterval(factoryInterval).intervalKm
          ?? SERVICE_INTERVAL_KM[row.system as "engine" | "transmission"];
        const nextServiceKm = mileageKm + intervalKm;
        nextServiceBySystem.push({ system: row.system as "engine" | "transmission", nextServiceKm, intervalKm });
        const recordId = Number((await tx.prepare(`INSERT INTO service_job_records
          (job_id, item_id, vehicle_id, mechanic_id, product_id, system, mileage_km, volume_ml, next_service_km)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(jobId, submitted.itemId, job.vehicle_id, job.mechanic_id, row.productId, row.system, mileageKm, submitted.actualVolumeMl, nextServiceKm)).lastInsertRowid);
        {
          // Пробег в день менеджер называет на приёмке, но машина могла попасть
          // в базу другим путём — переходом к новому владельцу, старой записью.
          // Раньше такие клиенты не получали напоминаний вообще: условие
          // «пробег известен» отсекало их молча. Единица вместо пустоты даёт
          // напоминание по календарному сроку — масло стареет и без километров,
          // и позвать человека через год честнее, чем не позвать никогда.
          const dailyKm = Math.max(1, Number(vehicle.estimatedDailyKm) || 0);
          // Новая замена обнуляет прежние напоминания по этой системе:
          // иначе клиент получит два сообщения про одну и ту же замену.
          await tx.prepare(`UPDATE service_reminders SET status='cancelled'
            WHERE vehicle_id=? AND system=? AND status IN ('scheduled','ready')`).run(job.vehicle_id, row.system);
          const reminder = estimateReminder({
            system: row.system as "engine" | "transmission", mileageKm,
            estimatedDailyKm: dailyKm, serviceInterval: factoryInterval,
          });
          const serviceName = row.system === "engine" ? "моторного масла" : "масла в коробке";
          // Малоезжая машина приезжает по сроку, а не по километрам: масло
          // стареет и в гараже. После обкаточной заливки (мотор заменён) —
          // отдельный текст: первая замена после обкатки, а не «прошёл год».
          const message = itemEvidence.breakIn === true
            ? `Здравствуйте, ${vehicle.customerName}! Обкатка мотора на ${vehicle.make} ${vehicle.model} (${vehicle.plate}) подходит к концу (~${reminder.targetMileageKm.toLocaleString("ru-KZ")} км). Пора на первую замену масла после обкатки — ждём вас в NNN Service.`
            : reminder.dueBy === "calendar"
            ? `Здравствуйте, ${vehicle.customerName}! С последней замены на ${vehicle.make} ${vehicle.model} (${vehicle.plate}) прошло ${reminder.intervalMonths} мес. Масло стареет и по времени — пора запланировать замену ${serviceName}.`
            : `Здравствуйте, ${vehicle.customerName}! По расчёту NNN SERVICE автомобиль ${vehicle.make} ${vehicle.model} (${vehicle.plate}) приблизился к пробегу ${reminder.targetMileageKm.toLocaleString("ru-KZ")} км. Пора запланировать замену ${serviceName}.`;
          await tx.prepare(`INSERT INTO service_reminders
            (service_record_id, customer_id, vehicle_id, system, target_mileage_km, estimated_daily_km, scheduled_at, message)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(recordId, vehicle.customerId, job.vehicle_id, row.system, reminder.targetMileageKm, dailyKm, reminder.scheduledAt.toISOString(), message);
        }
        balances.push({ itemId: submitted.itemId, balance });
      }

      // Отметку «сверено механиком» ставим только когда механик действительно
      // посмотрел на одометр: иначе расчётное значение притворилось бы
      // сверенным и стало бы нижней границей для будущих замен.
      if (mileageReported) {
        await tx.prepare("UPDATE vehicles SET mileage_km=? WHERE id=?").run(mileageKm, job.vehicle_id);
        await tx.prepare(`INSERT INTO mileage_readings
          (vehicle_id, mileage_km, source, verification_status, recorded_by_type, recorded_by_id, note)
          VALUES (?, ?, 'mechanic_verified', 'verified', 'employee', ?, ?)`)
          .run(job.vehicle_id, mileageKm, job.mechanic_id,
            standIn ? `Пробег записал менеджер за механика${standInReason ? `: ${standInReason}` : ""}`.slice(0, 300) : "Сверен механиком при менеджерском заказе");
      }
      if (partial) {
        // Работа остаётся открытой и стоит в очереди у менеджера: начисление
        // и бланк подождут оставшихся позиций.
        const actor = staffAuditIdentity(session);
        await audit(actor.actorType, actor.actorId, "manager_job_partially_completed", "service_job", jobId, {
          mileageKm, items, balances, volumeChecks, standIn, standInReason, reassignedFrom, warnings, stockShortfalls,
          pendingItems: pendingRows.map((row) => ({ itemId: Number(row.id), system: String(row.system) })),
        }, tx);
        // Ставка за закрытые сейчас позиции — тому, кто их закрыл, и сразу:
        // если механика сменят и коробку доделает другой, каждому достанется своё.
        // Переделка своего брака по гарантии — без ставки, как и при финале.
        const partialRedo = Boolean(warrantyForJobId) && Number(job.mechanic_id) === originalMechanicId;
        await accrueJobEarning(tx, { jobId, employeeId: Number(job.mechanic_id), amountTiyn: partialRedo ? 0 : earningPerItemTiyn * items.length });
        return {
          partial: true as const,
          balances,
          warnings,
          pending: pendingRows.map((row) => ({
            itemId: Number(row.id),
            system: String(row.system) as "engine" | "transmission",
          })),
        };
      }

      // Время закрытия пишем явной ISO-строкой. CURRENT_TIMESTAMP в SQLite даёт
      // «2026-09-01 03:08:10» через пробел, а смены хранят started_at в ISO —
      // при строковом сравнении пробел меньше буквы «T», и выработка за смену
      // всегда выходила нулевой.
      const completedAtIso = new Date().toISOString();
      const completed = await tx.prepare("UPDATE service_jobs SET status='completed', completed_at=? WHERE id=? AND status='in_progress'").run(completedAtIso, jobId);
      if (completed.changes !== 1) throw new Error("Работа уже завершена или отменена");
      // Смена открывается по факту работы, если менеджер забыл её открыть:
      // иначе выработка механика зависит от чужих кликов, а не от машин,
      // которые он реально обслужил.
      // .catch() здесь стоять не может: на Postgres любая упавшая команда
      // отменяет транзакцию целиком, и следующий же запрос умирает с
      // «current transaction is aborted». Схема смен подготовлена до
      // транзакции, так что глушить тут больше нечего. На Postgres — точка
      // сохранения: табель не должен валить закрытие работы, если у таблицы
      // смен на бою не хватает колонки (18.09.2026).
      const shiftSavepoint = tx.dialect === "postgres" ? await tx.prepare("SAVEPOINT shift_for_job").run().then(() => true, () => false) : false;
      try {
        await shiftForCompletedJob(tx, Number(job.mechanic_id), completedAtIso);
        if (shiftSavepoint) await tx.prepare("RELEASE SAVEPOINT shift_for_job").run().catch(() => undefined);
      } catch (shiftError) {
        if (!shiftSavepoint) throw shiftError;
        await tx.prepare("ROLLBACK TO SAVEPOINT shift_for_job").run();
        console.error("[complete-job] смена механика не обновлена — работа закрывается без табеля", shiftError);
      }
      // За переделку собственного брака ставка не платится. Если исправляет
      // другой механик — работа для него настоящая, и она оплачивается.
      const sameMechanicRedo = Boolean(warrantyForJobId) && Number(job.mechanic_id) === originalMechanicId;
      // Ставка — за позиции, закрытые в этот заход. За первую половину
      // начислено при частичном закрытии (возможно, другому механику). Работы,
      // закрытые частично до этой правки, начисления ещё не имеют — им ставка
      // идёт за все позиции, как раньше.
      const accruedBefore = await earningsForJob(tx, jobId);
      const paidItems = accruedBefore.length ? items.length : rows.length;
      const earningTiyn = sameMechanicRedo ? 0 : rows.length ? earningPerItemTiyn * paidItems : earningFiltersTiyn;
      await accrueJobEarning(tx, { jobId, employeeId: Number(job.mechanic_id), amountTiyn: earningTiyn });
      const actor = staffAuditIdentity(session);
      await audit(actor.actorType, actor.actorId, "manager_job_completed", "service_job", jobId, {
        mileageKm,
        items,
        balances,
        assignedMechanicId: Number(job.mechanic_id),
        assignmentOverride: session.role !== "mechanic",
        // Работу закрыл менеджер у стойки: в бланке клиента — механик, которого
        // он выбрал, а в журнале — кто закрыл, кого сменили и комментарий.
        standIn, standInReason, reassignedFrom,
        volumeChecks,
        // Отклонения, которые закрытие приняло без отказа: владелец разбирает их здесь.
        warnings,
        stockShortfalls,
        mileageReported,
        extraServices: extras.map((service) => service.id),
      }, tx);
      // Бланк и сроки — по всем записям работы, а не по позициям этого
      // запроса: при закрытии в два захода (двигатель сегодня, коробка позже)
      // клиент получал бланк только с коробкой — без моторного масла и его
      // срока, хотя запись и напоминание по двигателю уже были.
      const jobRecords = await tx.prepare(`SELECT system, product_id AS productId, volume_ml AS volumeMl, mileage_km AS mileageKm, next_service_km AS nextServiceKm
        FROM service_job_records WHERE job_id = ? ORDER BY id`)
        .all<{ system: string; productId: number; volumeMl: number; mileageKm: number; nextServiceKm: number }>(jobId);
      const nextServiceAll = new Map<"engine" | "transmission", { system: "engine" | "transmission"; nextServiceKm: number; intervalKm: number }>();
      for (const record of jobRecords) {
        const system = String(record.system) as "engine" | "transmission";
        nextServiceAll.set(system, { system, nextServiceKm: Number(record.nextServiceKm), intervalKm: Math.max(0, Number(record.nextServiceKm) - Number(record.mileageKm)) });
      }
      const nextServiceFinal = nextServiceAll.size ? [...nextServiceAll.values()] : nextServiceBySystem;
      const notifyItems = jobRecords.length
        ? jobRecords.map((record) => ({ system: String(record.system) as "engine" | "transmission", productId: Number(record.productId), actualVolumeMl: Number(record.volumeMl) }))
        : items.map((submitted) => {
          const row = rows.find((candidate) => Number(candidate.id) === submitted.itemId);
          return { system: String(row?.system ?? "engine") as "engine" | "transmission", productId: Number(row?.productId ?? 0), actualVolumeMl: submitted.actualVolumeMl };
        });
      return {
        balances,
        warnings,
        // Масло не меняли (услуга «только фильтры», электромобиль) — срока
        // следующей замены нет, придумывать «пробег + 5 000» нельзя.
        nextServiceKm: nextServiceFinal.length ? Math.min(...nextServiceFinal.map((entry) => entry.nextServiceKm)) : null,
        nextService: nextServiceFinal,
        mileageKm: mileageReported ? mileageKm : null,
        extraServices: extras.map((service) => service.label),
        notify: {
          customerId: Number(vehicle.customerId), vehicleId: Number(job.vehicle_id),
          customerName: vehicle.customerName, phone: vehicle.phone, make: vehicle.make, model: vehicle.model, plate: vehicle.plate,
          clientAccessId: vehicle.clientAccessId ?? "",
          items: notifyItems,
        },
      };
    });
    // Чек-лист осмотра — после коммита и отдельной транзакцией: осмотр не
    // отменяет списание масла, а его сбой не должен ронять закрытие работы.
    // Пишется и при частичном закрытии: капот открывали уже сейчас.
    let recommendationLines: string[] = [];
    if (inspection?.length) {
      try {
        const saved = await saveJobInspection(db, jobId, inspection, staffAuditIdentity(session));
        recommendationLines = describeRecommendations(saved);
      } catch (cause) {
        console.error("complete-job: чек-лист осмотра не записался", cause);
      }
    }
    // В бланк клиенту — весь чек-лист по работе, включая отметки с первой
    // (частичной) половины: раньше брались только пункты из этого запроса, и
    // «колодки на замену» с двигателя пропадали при закрытии коробки.
    if (!("partial" in result && result.partial)) {
      try {
        const stored = (await inspectionsByJob(db, [jobId])).get(jobId) ?? [];
        if (stored.length) recommendationLines = describeRecommendations(stored);
      } catch (cause) {
        console.error("complete-job: чек-лист осмотра не прочитался", cause);
      }
    }
    // Работа закрыта не целиком: клиенту рано слать «готово», а работа
    // остаётся в очереди, пока не закроют оставшуюся позицию.
    if ("partial" in result && result.partial) {
      const labels: Record<string, string> = { engine: "двигатель", transmission: "коробка" };
      // Текст читают двое. Менеджеру у стойки — про «Готово» в очереди. Механику
      // со старым токеном кнопки «Готово» на экране нет (там «Вернуться к
      // работе»), и отправлять его искать её нельзя.
      const nextStep = standIn
        ? "Работа остаётся в очереди — закройте её кнопкой «Готово», когда доделаете."
        : "Работа остаётся в очереди — вернитесь к ней здесь же или скажите менеджеру.";
      return Response.json({
        status: "partial",
        balances: result.balances,
        warnings: result.warnings,
        pending: result.pending,
        message: `Записано. Осталось закрыть: ${result.pending.map((item) => labels[item.system] ?? item.system).join(", ")}. ${nextStep}`,
      });
    }

    // Дальше идёт то, что работу уже не отменяет: масло списано, начисление
    // записано, статус выставлен. Раньше сбой на любом из этих шагов уезжал в
    // общий catch и механик получал 409 на закрытой работе — жал ещё раз,
    // читал «работа уже завершена» и шёл переписывать её через менеджера.
    const { notify, ...payload } = result;
    // Доп.услуги пишем после коммита. Внутри транзакции вставка стояла под
    // .catch(() => undefined), а на Postgres упавшая команда отменяет всю
    // транзакцию целиком: приписка про антифриз уносила с собой списание
    // масла, начисление и статус «завершено».
    // Услуги теперь назначает менеджер по оплате, и в базе они лежат с момента
    // приёмки. Старое приложение механика может ещё прислать свои галочки —
    // они дописываются без дублей, но список для клиента берётся из базы
    // целиком: то, что оплачено у стойки, важнее того, что вспомнил механик.
    let serviceLabels: string[] = extras.map((service) => service.label);
    try {
      if (extras.length) {
        await assignJobServices(db, {
          jobId, vehicleId: notify.vehicleId, serviceIds: extras.map((service) => service.id), addedBy: "mechanic",
        });
      }
      const stored = await listJobServices(db, [jobId]);
      const all = stored.get(jobId) ?? [];
      // Артикул детали — в сообщение клиенту: «масляный фильтр SM-106», а не
      // просто «замена фильтра», чтобы он знал, что ему поставили.
      if (all.length) serviceLabels = all.map((service) => service.partSku
        ? `${service.label} (${service.partSku})`
        : service.fluidVolumeMl > 0 && service.fluidName
          ? `${service.label} — ${service.fluidName}, ${(service.fluidVolumeMl / 1000).toLocaleString("ru-KZ", { maximumFractionDigits: 1 })} л`
          : service.label);
    } catch (cause) {
      console.error("complete-job: доп.услуги не записались", cause);
    }
    let whatsapp: ClientWhatsappOutcome = { channel: "manual", sent: false };
    try {
      // Пробег мог остаться неназванным: одометр не посмотрели. Тогда в карточке
      // о нём просто не говорим, а не пишем расчётную цифру как измеренную.
      const mileageLine = payload.mileageKm === null ? "" : `пробег ${payload.mileageKm.toLocaleString("ru-KZ")} км, `;
      const nextServiceLine = payload.nextService.length
        ? payload.nextService
            .map((entry) => `${entry.system === "engine" ? "двигатель" : "коробка"} — около ${entry.nextServiceKm.toLocaleString("ru-KZ")} км`)
            .join(", ")
        : "";
      await notifyCustomer({
        customerId: notify.customerId, vehicleId: notify.vehicleId, kind: "job_completed",
        title: payload.nextServiceKm ? "Замена выполнена" : "Работы выполнены",
        body: nextServiceLine
          ? `${notify.make} ${notify.model} (${notify.plate}): ${mileageLine}следующая замена — ${nextServiceLine}. Электронный бланк — в истории.`
          : `${notify.make} ${notify.model} (${notify.plate}): ${mileageLine}фильтры заменены. Электронный бланк — в истории.`,
      });
      if (wappiConfigured() && notify.phone) {
        const productNames = await db.prepare(`SELECT id, name FROM products WHERE id IN (${notify.items.map(() => "?").join(",") || "0"})`).all(...notify.items.map((item) => item.productId)) as Array<{ id: number; name: string }>;
        const message = buildCompletionMessage({
          customerName: notify.customerName, make: notify.make, model: notify.model, plate: notify.plate,
          mileageKm: payload.mileageKm, nextServiceKm: payload.nextServiceKm, nextService: payload.nextService,
          extraServices: serviceLabels,
          recommendations: recommendationLines,
          items: notify.items.map((item) => ({ system: item.system, actualVolumeMl: item.actualVolumeMl, productName: productNames.find((product) => product.id === item.productId)?.name ?? "масло по подбору" })),
          clientAccessUrl: await cabinetLink(request, notify.customerId, notify.vehicleId),
          // Ссылка подписана номером работы — базы не касается; если секрет не
          // задан, бланк уходит без неё, а не падает.
          ratingUrl: (() => { try { return ratingLink(publicRequestOrigin(request), jobId); } catch { return undefined; } })(),
        });
        // Механик не ждёт Wappi (SPD-02): бланк ложится в очередь и уходит
        // после ответа; при лежащем канале его дошлёт планировщик.
        whatsapp = await dispatchClientWhatsapp({
          db, kind: "completion", jobId, customerId: notify.customerId,
          phone: notify.phone, message, actor: staffAuditIdentity(session),
        });
      }
    } catch (cause) {
      console.error("complete-job: бланк клиенту не ушёл", cause);
      whatsapp = { channel: "manual", sent: false, error: "Работа записана, но бланк клиенту не ушёл — отправьте его вручную" };
    }
    return Response.json({ status: "completed", ...payload, whatsapp, recommendations: recommendationLines });
  } catch (error) {
    // Отказ базы — это «повторите» или «зовите менеджера», а не «вы что-то
    // сделали не так». Раньше и он уезжал как 409 с английским текстом
    // драйвера на экран механика.
    const databaseFailure = mechanicDatabaseFailure("mechanic/complete-job", request, error, FAILURE_TEXTS);
    if (databaseFailure) return databaseFailure;
    // Объём вне коридора больше не отказ (см. authorizeServiceVolume): сюда
    // StaffVolumePolicyError доходит только на мусор вместо объёма — это 400.
    const status = error instanceof StaffAssignmentError
      ? 403
      : error instanceof StaffVolumePolicyError ? 400 : 409;
    return Response.json({
      error: error instanceof Error ? error.message : "Не удалось завершить работу",
      code: error instanceof MileageJumpError ? "mileage_jump"
        : error instanceof InsufficientFluidError ? "insufficient_fluid" : undefined,
    }, { status });
  }
}
