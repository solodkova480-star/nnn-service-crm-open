import { clearLoginFailuresByKey, loginThrottledByKey, noteLoginFailureByKey } from "@/lib/rate-limit";
import { normalizeLogin } from "@/lib/employees.server";

/**
 * Счётчик неудачных входов по учётной записи механика.
 *
 * Счёта по адресу мало: у мобильного оператора адрес меняется каждой попыткой,
 * а логин и пароль механика — нет, и шестизначный пароль так перебирается
 * словарём до победы. Ключ здесь один и тот же для сайта и приложения: будь их
 * два, бюджет попыток просто удвоился бы.
 *
 * Считаются только неудачи, удачный вход счётчик обнуляет — механик, который
 * дважды опечатался и вошёл с третьего раза, ничего не замечает.
 *
 * Ключ строится прямо из логина через счётчик по ключу в rate-limit. Сначала
 * логин подсовывали в заголовок поддельного Request, чтобы его подобрал
 * clientAddress, но тот читает адрес из заголовков нашего же входа: у
 * придуманного запроса их нет, и ключ у всех учётных записей выходил один и тот
 * же — десять ошибок с любым логином запирали вход всей смене на четверть часа,
 * а счёта по учётной записи не получалось вовсе.
 */
const ACCOUNT_SCOPE = "staff-login-acct";
const ACCOUNT_LIMIT = 10;
const ACCOUNT_WINDOW_MS = 15 * 60_000;

/** Пустой логин не считаем: ключ у всех таких попыток был бы общий. */
function accountKey(login: string | undefined): string | null {
  const normalized = normalizeLogin(login ?? "");
  return normalized ? `${ACCOUNT_SCOPE}:${normalized}` : null;
}

/** 429, если по этой учётной записи уже слишком много неудачных попыток. */
export function accountLoginThrottled(login: string | undefined): Response | null {
  const key = accountKey(login);
  return key ? loginThrottledByKey(key, ACCOUNT_LIMIT) : null;
}

export function noteAccountLoginFailure(login: string | undefined): void {
  const key = accountKey(login);
  if (key) noteLoginFailureByKey(key, ACCOUNT_WINDOW_MS);
}

export function clearAccountLoginFailures(login: string | undefined): void {
  const key = accountKey(login);
  if (key) clearLoginFailuresByKey(key);
}
