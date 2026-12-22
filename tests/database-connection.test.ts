import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ensureLiveConnection } from "../src/lib/database.ts";

/**
 * Мёртвое соединение к базе.
 *
 * Между запросами платформа замораживает процесс: наши таймеры стоят, а пулер
 * на той стороне продолжает считать время и закрывает простаивающий сокет.
 * Клиент об этом не узнаёт — он видит открытое соединение, отправляет запрос и
 * ждёт ответа, которого не будет.
 *
 * Так выглядела главная жалоба владельца: первое действие после паузы —
 * «База данных не ответила вовремя» через двадцать секунд, второе проходит за
 * полсекунды. Хуже всего это било по записи: повторить INSERT нельзя (он мог
 * дойти до базы), поэтому менеджер просто не мог завести механика или открыть
 * смену с первого раза.
 *
 * Лечится проверкой до отправки: живое соединение отвечает мгновенно, мёртвое
 * не отвечает и выбрасывается.
 */

type GlobalWithClient = typeof globalThis & {
  oilCrmPostgres?: unknown;
  oilCrmLastReply?: number;
};
const shared = globalThis as GlobalWithClient;

/** Соединение, которое отвечает на пробу. */
function liveClient(onQuery: () => void) {
  return () => { onQuery(); return Promise.resolve([{ "?column?": 1 }]); };
}

/** Соединение, которое молчит: сокет закрыт с той стороны, мы об этом не знаем. */
function deadClient(onQuery: () => void) {
  return () => { onQuery(); return new Promise(() => {}); };
}

test.beforeEach(() => {
  delete shared.oilCrmPostgres;
  delete shared.oilCrmLastReply;
});

test("простаивавшее соединение проверяется до отправки запроса", async () => {
  let probes = 0;
  shared.oilCrmPostgres = liveClient(() => { probes += 1; });
  // Последний ответ был давно — доверять соединению на слово нельзя.
  shared.oilCrmLastReply = Date.now() - 5 * 60_000;

  await ensureLiveConnection();

  assert.equal(probes, 1, "проба ушла");
  assert.ok(shared.oilCrmPostgres, "живое соединение осталось на месте");
  assert.ok((shared.oilCrmLastReply ?? 0) > Date.now() - 1_000, "отметка обновилась");
});

test("мёртвое соединение выбрасывается, а не ждёт таймаута запроса", async () => {
  let probes = 0;
  shared.oilCrmPostgres = deadClient(() => { probes += 1; });
  shared.oilCrmLastReply = Date.now() - 5 * 60_000;

  const startedAt = Date.now();
  await ensureLiveConnection();
  const elapsed = Date.now() - startedAt;

  assert.equal(probes, 1);
  assert.equal(shared.oilCrmPostgres, undefined, "соединение отброшено — следующий запрос откроет свежее");
  // Главное свойство: отказ занимает секунды пробы, а не двадцать секунд
  // бюджета запроса. Именно эта разница отделяла «не работает» от «работает».
  assert.ok(elapsed < 6_000, `проба уложилась в ${elapsed} мс`);
});

test("свежее соединение не трогаем: лишний запрос на каждую запись не нужен", async () => {
  let probes = 0;
  shared.oilCrmPostgres = liveClient(() => { probes += 1; });
  shared.oilCrmLastReply = Date.now() - 1_000;

  await ensureLiveConnection();

  assert.equal(probes, 0, "только что работавшее соединение проверять незачем");
});

test("когда соединения нет вовсе, проверять нечего", async () => {
  await ensureLiveConnection();
  assert.equal(shared.oilCrmPostgres, undefined);
});

test("соединение без единого ответа считается несвежим", async () => {
  // Инстанс подняли, клиента создали, но база ещё ни разу не отвечала:
  // отметки нет, и поверить такому соединению не на чем.
  let probes = 0;
  shared.oilCrmPostgres = liveClient(() => { probes += 1; });

  await ensureLiveConnection();
  await sleep(1);

  assert.equal(probes, 1);
});
