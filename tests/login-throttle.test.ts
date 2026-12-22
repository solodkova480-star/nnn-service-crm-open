import assert from "node:assert/strict";
import test from "node:test";
import {
  clearLoginFailures,
  loginThrottled,
  noteLoginFailure,
  resetLoginFailures,
} from "../src/lib/rate-limit.ts";

const WINDOW = 15 * 60_000;
const LIMIT = 8;

function fromIp(ip: string) {
  return new Request("https://nnn.local/api/staff/login", { headers: { "x-real-ip": ip } });
}

test("удачные входы не приближают блокировку", () => {
  resetLoginFailures();
  const request = fromIp("203.0.113.10");
  // Точка сидит за одним внешним адресом: менеджер, два механика и владелец
  // заходят подряд. Раньше такой поток выбирал лимит и оставлял смену без CRM.
  for (let i = 0; i < 20; i += 1) {
    assert.equal(loginThrottled(request, "staff-login", LIMIT), null);
    clearLoginFailures(request, "staff-login");
  }
});

test("подбор кода упирается в лимит", () => {
  resetLoginFailures();
  const request = fromIp("203.0.113.11");
  for (let i = 0; i < LIMIT; i += 1) {
    assert.equal(loginThrottled(request, "staff-login", LIMIT), null, `попытка ${i + 1} должна проходить`);
    noteLoginFailure(request, "staff-login", WINDOW);
  }
  const blocked = loginThrottled(request, "staff-login", LIMIT);
  assert.ok(blocked, "после восьми неудач вход блокируется");
  assert.equal(blocked?.status, 429);
  assert.ok(blocked?.headers.get("Retry-After"));
});

test("верный код после нескольких промахов снимает счётчик", () => {
  resetLoginFailures();
  const request = fromIp("203.0.113.12");
  for (let i = 0; i < LIMIT - 1; i += 1) noteLoginFailure(request, "staff-login", WINDOW);
  assert.equal(loginThrottled(request, "staff-login", LIMIT), null);
  clearLoginFailures(request, "staff-login");
  // Опечатался, потом вошёл — и снова полный запас попыток.
  for (let i = 0; i < LIMIT; i += 1) {
    assert.equal(loginThrottled(request, "staff-login", LIMIT), null);
    noteLoginFailure(request, "staff-login", WINDOW);
  }
  assert.ok(loginThrottled(request, "staff-login", LIMIT));
});

test("блокировка не переносится на другой адрес и другой вход", () => {
  resetLoginFailures();
  const attacker = fromIp("198.51.100.7");
  for (let i = 0; i < LIMIT; i += 1) noteLoginFailure(attacker, "staff-login", WINDOW);
  assert.ok(loginThrottled(attacker, "staff-login", LIMIT), "подбирающий заблокирован");
  // Настоящий сотрудник с другого адреса заходит спокойно.
  assert.equal(loginThrottled(fromIp("203.0.113.20"), "staff-login", LIMIT), null);
  // И вход в приложении считается отдельно от сайта.
  assert.equal(loginThrottled(attacker, "mobile-staff-login", LIMIT), null);
});

test("адрес берётся из x-real-ip, а не из подставляемого x-forwarded-for", () => {
  resetLoginFailures();
  const real = "203.0.113.30";
  for (let i = 0; i < LIMIT; i += 1) {
    const spoofed = new Request("https://nnn.local/api/staff/login", {
      headers: { "x-real-ip": real, "x-forwarded-for": `10.0.${i}.${i}` },
    });
    noteLoginFailure(spoofed, "staff-login", WINDOW);
  }
  // Ротация x-forwarded-for не даёт свежий счётчик: ключ берётся из x-real-ip.
  const next = new Request("https://nnn.local/api/staff/login", {
    headers: { "x-real-ip": real, "x-forwarded-for": "10.9.9.9" },
  });
  assert.ok(loginThrottled(next, "staff-login", LIMIT));
});
