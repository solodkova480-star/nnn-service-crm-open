/**
 * Приём накладной порциями — сторона экрана (07.11.2026).
 *
 * Сервер (api/storage/invoice, PUT) принимает строки, сколько успевает, и
 * отвечает `next` — с какой строки продолжить. Здесь цикл: слать накладную
 * целиком с `from`, копить принятое и упавшее, пока `next` не кончится.
 * Связь оборвалась — вернуть, с какого места продолжить: повтор тех же строк
 * идёт с места обрыва, сервер узнаёт уже записанное по отпечатку накладной и
 * не задваивает.
 *
 * Без React и без fetch: отправку передаёт экран, тест подставляет сам
 * обработчик маршрута.
 */

export type AcceptedEntry = { index: number; productName: string; count: number; codes: string[]; newProduct: boolean; alreadyReceived?: boolean; part?: boolean; unpriced?: boolean };
export type AcceptResult = { accepted: AcceptedEntry[]; failed: Array<{ index: number; name: string; error: string }> };
export type AcceptPortion = Partial<AcceptResult> & { error?: string; duplicate?: boolean; next?: number | null };
export type AcceptResume = { key: string; from: number; collected: AcceptResult };
export type AcceptOutcome =
  | { kind: "done"; result: AcceptResult }
  | { kind: "duplicate"; message: string }
  | { kind: "interrupted"; resume: AcceptResume; partial: AcceptResult; error: unknown };

/** Сервер ответил отказом со своим объяснением — это не обрыв связи, его текст показываем как есть. */
class ServerRefusal extends Error {}

export async function acceptInPortions(
  send: (from: number) => Promise<{ ok: boolean; status: number; body: AcceptPortion }>,
  total: number,
  key: string,
  resumed: AcceptResume | null,
  onProgress: (done: number) => void = () => undefined,
): Promise<AcceptOutcome> {
  const fromResume = resumed?.key === key ? resumed : null;
  const collected: AcceptResult = { accepted: [...(fromResume?.collected.accepted ?? [])], failed: [...(fromResume?.collected.failed ?? [])] };
  let from = fromResume?.from ?? 0;
  try {
    for (;;) {
      onProgress(from);
      const { ok, status, body } = await send(from);
      if (status === 409 && body.duplicate) return { kind: "duplicate", message: body.error ?? "Такую накладную уже принимали" };
      if (!ok && !body.accepted) throw new ServerRefusal(body.error ?? "Приход не записан");
      collected.accepted.push(...(body.accepted ?? []));
      collected.failed.push(...(body.failed ?? []));
      const next = typeof body.next === "number" && body.next > from ? body.next : null;
      if (next === null) return { kind: "done", result: collected };
      from = next;
    }
  } catch (cause) {
    const error = cause instanceof ServerRefusal || from === 0
      ? cause
      : new Error(`Связь оборвалась на строке ${from + 1} из ${total}. Принятое до неё записано. Нажмите «Принять» ещё раз — приём продолжится с этого места, без задвоения.`);
    return { kind: "interrupted", resume: { key, from, collected }, partial: { accepted: [...collected.accepted], failed: [...collected.failed] }, error };
  }
}
