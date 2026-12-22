import "server-only";

import { PG_COLUMNS, type CrmDatabase } from "@/lib/database";

/**
 * Эталон объёма, от которого механику считается допустимый коридор.
 *
 * Раньше коридор ±10% строился вокруг цифры, которую менеджер набрал в поле
 * «Норматив, мл». Промах разрядом (20 000 вместо 5 300) делал этот промах
 * законом: механик у подъёмника заливал правильные 5,3 л, система его
 * отбивала — «объём вне коридора 18 000–22 000 мл» — и чтобы закрыть заказ и
 * получить свои деньги, ему оставалось вписать неправду. Тройной перелив при
 * этом проходил как норма.
 *
 * Теперь при приёмке рядом с нормативом сохраняется сверенная сервером
 * ёмкость, и коридор считается от неё. Если менеджер сознательно отступает от
 * справочника (нестандартный мотор, доливка), он подтверждает это причиной —
 * тогда эталоном становится его цифра, но уже с записью в аудите.
 *
 * Колонка появилась позже таблицы, поэтому добавляется на лету — как и другие
 * поздние поля проекта.
 */
const globalForReference = globalThis as unknown as { jobVolumeReferenceReady?: Promise<void> };

export async function ensureJobVolumeReferenceSchema(db: CrmDatabase): Promise<void> {
  if (db.dialect === "postgres" && globalForReference.jobVolumeReferenceReady) return globalForReference.jobVolumeReferenceReady;
  const run = async (): Promise<boolean> => {
    if (db.dialect === "postgres") {
      const existing = await db.prepare(`SELECT COUNT(*) AS total FROM ${PG_COLUMNS}
        WHERE table_schema = 'public' AND table_name = 'service_job_items' AND column_name = 'reference_volume_ml'`)
        .get<{ total: number }>();
      if (Number(existing?.total ?? 0) === 1) return true;
    }
    const clause = db.dialect === "postgres" ? "ADD COLUMN IF NOT EXISTS" : "ADD COLUMN";
    await db.prepare(`ALTER TABLE service_job_items ${clause} reference_volume_ml INTEGER`).run().catch(() => undefined);
    return false;
  };
  if (db.dialect === "postgres") {
    // «Готово» кэшируем только для подтверждённой таблицы. DDL мог пройти
    // внутри чужой транзакции, которая ещё откатится: таблицы в базе не
    // останется, а инстанс до перезапуска считает схему готовой — и каждый
    // следующий запрос падает на несуществующей таблице.
    const pending: Promise<void> = run().then((confirmed) => {
      if (confirmed) return;
      if (globalForReference.jobVolumeReferenceReady === pending) globalForReference.jobVolumeReferenceReady = undefined;
      console.warn("[schema] job-volume-reference: таблицы дополнялись на лету — DDL выполнен один раз на инстанс, схему на бою должны вести миграции");
    }).catch((error) => {
      if (globalForReference.jobVolumeReferenceReady === pending) globalForReference.jobVolumeReferenceReady = undefined;
      throw error;
    });
    globalForReference.jobVolumeReferenceReady = pending;
    return pending;
  }
  await run();
}
