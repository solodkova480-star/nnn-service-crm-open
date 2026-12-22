import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  assertStaffAssignment,
  authenticateStaffPin,
  authorizeServiceVolume,
  configuredMechanicEmployeeIds,
  createStaffSession,
  readStaffSession,
  StaffAssignmentError,
  StaffVolumePolicyError,
  verifyStaffPin,
  verifyStaffSession,
} from "../src/lib/staff-auth.ts";
import { inferStaffRoleFromNext, safeStaffNextPath } from "../src/app/staff-login/navigation.ts";

const previousPin = process.env.MANAGER_ACCESS_PIN;
const previousSecret = process.env.STAFF_SESSION_SECRET;
const previousMechanicAccounts = process.env.MECHANIC_ACCOUNTS_JSON;
const previousMechanicPin = process.env.MECHANIC_ACCESS_PIN;
const previousMechanicEmployeeId = process.env.MECHANIC_EMPLOYEE_ID;

before(() => {
  process.env.MANAGER_ACCESS_PIN = "8472-test-pin";
  process.env.STAFF_SESSION_SECRET = "test-secret-that-is-longer-than-thirty-two-characters";
  process.env.MECHANIC_ACCOUNTS_JSON = JSON.stringify([
    { employeeId: 1, pin: "ruslan-test-pin" },
    { employeeId: 3, pin: "arman-test-pin" },
  ]);
  delete process.env.MECHANIC_ACCESS_PIN;
  delete process.env.MECHANIC_EMPLOYEE_ID;
});

after(() => {
  if (previousPin === undefined) delete process.env.MANAGER_ACCESS_PIN;
  else process.env.MANAGER_ACCESS_PIN = previousPin;
  if (previousSecret === undefined) delete process.env.STAFF_SESSION_SECRET;
  else process.env.STAFF_SESSION_SECRET = previousSecret;
  if (previousMechanicAccounts === undefined) delete process.env.MECHANIC_ACCOUNTS_JSON;
  else process.env.MECHANIC_ACCOUNTS_JSON = previousMechanicAccounts;
  if (previousMechanicPin === undefined) delete process.env.MECHANIC_ACCESS_PIN;
  else process.env.MECHANIC_ACCESS_PIN = previousMechanicPin;
  if (previousMechanicEmployeeId === undefined) delete process.env.MECHANIC_EMPLOYEE_ID;
  else process.env.MECHANIC_EMPLOYEE_ID = previousMechanicEmployeeId;
});

test("staff PIN is compared exactly", () => {
  assert.equal(verifyStaffPin("8472-test-pin", "manager"), true);
  assert.equal(verifyStaffPin("8472-test-pim", "manager"), false);
});

test("staff session validates and rejects tampering", () => {
  const session = createStaffSession("manager");
  assert.equal(verifyStaffSession(session, ["manager"]), true);
  assert.equal(verifyStaffSession(session, ["owner"]), false);
  assert.equal(verifyStaffSession(`${session.slice(0, -1)}x`), false);
  assert.equal(verifyStaffSession("not-a-session"), false);
});

test("each mechanic PIN resolves to its configured employee", () => {
  assert.deepEqual(configuredMechanicEmployeeIds(), [1, 3]);
  assert.deepEqual(authenticateStaffPin("ruslan-test-pin", "mechanic"), { role: "mechanic", employeeId: 1 });
  assert.deepEqual(authenticateStaffPin("arman-test-pin", "mechanic"), { role: "mechanic", employeeId: 3 });
  assert.equal(authenticateStaffPin("unknown-test-pin", "mechanic"), null);
});

test("старый общий код механика (MECHANIC_ACCESS_PIN) больше не открывает вход — аудит 30.09, SEC-07", () => {
  const accounts = process.env.MECHANIC_ACCOUNTS_JSON;
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    delete process.env.MECHANIC_ACCOUNTS_JSON;
    process.env.MECHANIC_ACCESS_PIN = "shared-mechanic-pin-0123";
    process.env.MECHANIC_EMPLOYEE_ID = "2";
    assert.equal(authenticateStaffPin("shared-mechanic-pin-0123", "mechanic"), null);
    assert.equal(verifyStaffPin("shared-mechanic-pin-0123", "mechanic"), false);
    assert.deepEqual(configuredMechanicEmployeeIds(), [], "механик по общему коду не числится доступным для назначения");
  } finally {
    console.warn = originalWarn;
    delete process.env.MECHANIC_ACCESS_PIN;
    delete process.env.MECHANIC_EMPLOYEE_ID;
    if (accounts === undefined) delete process.env.MECHANIC_ACCOUNTS_JSON;
    else process.env.MECHANIC_ACCOUNTS_JSON = accounts;
  }
});

test("mechanic session carries employee identity and enforces role", () => {
  const token = createStaffSession("mechanic", 3);
  assert.equal(readStaffSession(token, ["manager"]), null);
  assert.deepEqual(readStaffSession(token, ["mechanic"])?.employeeId, 3);
  assert.throws(() => createStaffSession("mechanic"), /Не указан механик/);
});

test("mechanic can only act on its assignment while manager can override", () => {
  const mechanic = readStaffSession(createStaffSession("mechanic", 1), ["mechanic"]);
  const manager = readStaffSession(createStaffSession("manager"), ["manager"]);
  assert.ok(mechanic);
  assert.ok(manager);
  assert.doesNotThrow(() => assertStaffAssignment(mechanic, 1));
  assert.throws(() => assertStaffAssignment(mechanic, 3), StaffAssignmentError);
  assert.doesNotThrow(() => assertStaffAssignment(manager, 3));
});

// Выход за коридор больше не отказ: литраж выбирает сервис, а отклонение
// уходит предупреждением в журнал — с тем, кто его указал, и причиной.
test("service volume outside the corridor is accepted with a warning for any staff role", () => {
  const mechanic = readStaffSession(createStaffSession("mechanic", 1), ["mechanic"]);
  const manager = readStaffSession(createStaffSession("manager"), ["manager"]);
  assert.ok(mechanic);
  assert.ok(manager);
  assert.deepEqual(authorizeServiceVolume({ session: mechanic, expectedVolumeMl: 2_000, actualVolumeMl: 2_300 }), {
    ok: true, override: false, referenceVolumeMl: 2_000, toleranceMl: 300, minimumMl: 1_700, maximumMl: 2_300, overrideReason: "",
  });
  // На миллилитр за коридором механику больше не отказывают — отметка и предупреждение.
  const justOutside = authorizeServiceVolume({ session: mechanic, expectedVolumeMl: 2_000, actualVolumeMl: 2_301 });
  assert.equal(justOutside.ok, true);
  assert.equal(justOutside.override, true);
  assert.match(String(justOutside.warning), /вне коридора 1700–2300 мл/);
  assert.match(String(justOutside.warning), /указал механик, причина не указана/);
  // Промах менеджера разрядом не должен становиться законом для механика:
  // коридор строится вокруг сверенной при приёмке ёмкости.
  assert.deepEqual(authorizeServiceVolume({
    session: mechanic, expectedVolumeMl: 20_000, referenceVolumeMl: 5_300, actualVolumeMl: 5_300,
  }), { ok: true, override: false, referenceVolumeMl: 5_300, toleranceMl: 530, minimumMl: 4_770, maximumMl: 5_830, overrideReason: "" });
  const farOff = authorizeServiceVolume({ session: mechanic, expectedVolumeMl: 20_000, referenceVolumeMl: 5_300, actualVolumeMl: 18_000 });
  assert.equal(farOff.ok, true);
  assert.match(String(farOff.warning), /Объём 18000 мл вне коридора 4770–5830 мл \(эталон 5300 мл\)/);
  // Менеджеру без причины тоже не отказ — причина просто не записана.
  const noReason = authorizeServiceVolume({ session: manager, expectedVolumeMl: 4_500, actualVolumeMl: 5_000 });
  assert.equal(noReason.override, true);
  assert.equal(noReason.overrideReason, "");
  assert.match(String(noReason.warning), /указал менеджер, причина не указана/);
  const withReason = authorizeServiceVolume({
    session: manager,
    expectedVolumeMl: 4_500,
    actualVolumeMl: 5_000,
    overrideReason: "Сухой агрегат после ремонта",
  });
  assert.equal(withReason.override, true);
  assert.equal(withReason.overrideReason, "Сухой агрегат после ремонта");
  assert.match(String(withReason.warning), /указал менеджер: Сухой агрегат после ремонта/);
  // Норматив не записан — сверять не с чем, факт принимается с отметкой.
  const noNorm = authorizeServiceVolume({ session: mechanic, expectedVolumeMl: 0, actualVolumeMl: 3_700 });
  assert.equal(noNorm.ok, true);
  assert.equal(noNorm.override, false);
  assert.match(String(noNorm.warning), /Норматив объёма у позиции не записан/);
  // Отказ остаётся только на мусор вместо объёма.
  assert.throws(
    () => authorizeServiceVolume({ session: mechanic, expectedVolumeMl: 4_000, actualVolumeMl: 0 }),
    StaffVolumePolicyError,
  );
});

test("staff navigation only accepts role-compatible internal paths", () => {
  assert.equal(safeStaffNextPath(null, "mechanic"), "/mechanic");
  assert.equal(safeStaffNextPath("/mechanic?token=abc", "mechanic"), "/mechanic?token=abc");
  assert.equal(safeStaffNextPath("/manager", "mechanic"), "/mechanic");
  assert.equal(safeStaffNextPath("/manager/orders", "owner"), "/manager/orders");
  assert.equal(inferStaffRoleFromNext("/owner"), "owner");
  assert.equal(inferStaffRoleFromNext("/mechanic?token=abc"), "mechanic");
});

test("staff navigation rejects slash, backslash, control and encoded bypasses", () => {
  const unsafe = [
    "//evil.example",
    "/\\evil.example",
    "/%2f%2fevil.example",
    "/%255cevil.example",
    "/mechanic\u0000/next",
    "/mechanic#//evil.example",
  ];
  for (const path of unsafe) assert.equal(safeStaffNextPath(path, "mechanic"), "/mechanic");
});
