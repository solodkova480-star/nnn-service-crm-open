import assert from "node:assert/strict";
import test from "node:test";

import { resetOilProviderCircuits, runOilProviderChain, type OilProvider, type OilSpecification } from "../src/lib/oil-provider-chain.ts";

const specification: OilSpecification = {
  component: "Моторное масло",
  viscosity: "5W-30",
  approvals: ["VW 504 00"],
  capacity: "4.7 L",
  note: "С фильтром",
  source: "TecAlliance TecRMI",
};

function provider(id: OilProvider["id"], lookup: OilProvider["lookup"], configured = true): OilProvider {
  return { id, label: id, configured, lookup };
}

test.beforeEach(() => resetOilProviderCircuits());

test("uses Olyslager when primary provider succeeds", async () => {
  let backupCalls = 0;
  const result = await runOilProviderChain("VIN", [
    provider("olyslager", async () => [{ ...specification, source: "Olyslager" }]),
    provider("tecrmi", async () => { backupCalls += 1; return [specification]; }),
  ]);
  assert.equal(result.activeProvider, "olyslager");
  assert.equal(backupCalls, 0);
  assert.equal(result.attempts[0]?.status, "success");
});

test("falls back to TecRMI when Olyslager fails", async () => {
  const result = await runOilProviderChain("VIN", [
    provider("olyslager", async () => { throw new Error("down"); }),
    provider("tecrmi", async () => [specification]),
  ]);
  assert.equal(result.activeProvider, "tecrmi");
  assert.deepEqual(result.attempts.map((attempt) => attempt.status), ["failed", "success"]);
});

test("falls back when primary has no data for a vehicle", async () => {
  const result = await runOilProviderChain("VIN", [
    provider("olyslager", async () => []),
    provider("tecrmi", async () => [specification]),
  ]);
  assert.equal(result.activeProvider, "tecrmi");
  assert.deepEqual(result.attempts.map((attempt) => attempt.status), ["not_found", "success"]);
});

test("complements an exact local engine result with transmission data from a later provider", async () => {
  const engine = { ...specification, system: "engine" as const, source: "OEM manual" };
  const transmission: OilSpecification = {
    component: "Automatic transmission",
    system: "transmission",
    viscosity: "ATF",
    approvals: ["BMW 83 22 2 152 426"],
    capacity: "7 L",
    note: "Service fill",
    source: "Ravenol",
  };
  const result = await runOilProviderChain("VIN", [
    provider("local_oem", async () => [engine]),
    provider("ravenol", async () => [{ ...engine, source: "Ravenol" }, transmission]),
    provider("tecrmi", async () => { throw new Error("must not be called"); }),
  ], { complementMissingSystems: true });

  assert.deepEqual(result.specifications, [engine, transmission]);
  assert.deepEqual(result.providersUsed, ["local_oem", "ravenol"]);
  assert.deepEqual(result.attempts.map((attempt) => attempt.status), ["success", "success"]);
});
