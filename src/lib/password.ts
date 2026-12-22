import "server-only";

import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * Хранение паролей: scrypt со случайной солью.
 *
 * Один модуль на всех — клиентов приложения и сотрудников сервиса, — чтобы
 * пароли везде хранились одинаково и не появилось второй, более слабой схемы.
 *
 * Считать хэш нужно асинхронными вариантами. scryptSync занимает единственный
 * поток Node на несколько десятков миллисекунд, и пока он считается, сервис не
 * отвечает вообще никому: ни приёмке, ни QR механика, ни проверке живости.
 * Десяток одновременных попыток входа складывался в секунду тишины. Асинхронный
 * scrypt уходит в пул потоков libuv и цикл событий не держит.
 *
 * Синхронные hashPassword/verifyPassword оставлены только ради вызовов, которые
 * ещё не переведены; формат строки у обеих пар один и тот же, перехэшировать
 * ничего не нужно. Имена намеренно разные: если бы синхронная verifyPassword
 * просто стала возвращать промис, забытый await превратился бы в «подходит
 * любой пароль» — молча и без единой ошибки.
 */

/**
 * Обёртка написана руками, а не через promisify: у crypto.scrypt две
 * перегрузки, и promisify пришлось бы приводить типами — приведение здесь
 * скрыло бы настоящую ошибку в вызове.
 */
function scryptAsync(password: string, salt: string, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

const SALT_BYTES = 16;
const KEY_LENGTH = 64;

/**
 * Хэш, к которому не подходит ни один пароль.
 *
 * Нужен там, где проверять нечего: логина нет, человек отключён, пароль ему не
 * задан. Раньше такие случаи отвечали мгновенно, а существующий логин — только
 * после scrypt, и по времени ответа можно было перебрать, какие логины в
 * сервисе заведены, не зная ни одного пароля. Теперь считается столько же.
 *
 * Строка вшита готовой, а не считается при запуске: scrypt на верхнем уровне
 * модуля оплачивался бы каждым холодным стартом функции. Формат настоящий —
 * иначе verifyPassword вышла бы до scrypt и выравнивание не сработало.
 */
export const UNMATCHABLE_PASSWORD_HASH =
  "scrypt$tE2qqS-mOs0l8bqpEpEHoA$726rduSHgXSQ4Nu4IRTpzxdbIwO5XoxOntDxLdAVzp3bA-5pwDxAdhZpNNy89fwhoSkyeS4qrz9UTJ-8WrU-PQ";

function encode(salt: string, key: Buffer): string {
  return `scrypt$${salt}$${key.toString("base64url")}`;
}

function split(stored: string): { salt: string; hash: string } | null {
  const [scheme, salt, hash] = String(stored ?? "").split("$");
  if (scheme !== "scrypt" || !salt || !hash) return null;
  return { salt, hash };
}

function matches(candidate: Buffer, hash: string): boolean {
  const expected = Buffer.from(hash, "base64url");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES).toString("base64url");
  return encode(salt, await scryptAsync(password, salt, KEY_LENGTH));
}

export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const parts = split(stored);
  if (!parts) return false;
  return matches(await scryptAsync(password, parts.salt, KEY_LENGTH), parts.hash);
}

export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES).toString("base64url");
  return encode(salt, scryptSync(password, salt, KEY_LENGTH));
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = split(stored);
  if (!parts) return false;
  return matches(scryptSync(password, parts.salt, KEY_LENGTH), parts.hash);
}
