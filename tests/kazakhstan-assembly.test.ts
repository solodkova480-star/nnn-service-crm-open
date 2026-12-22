import assert from "node:assert/strict";
import { test } from "node:test";
import { describeKazakhstanAssembly, kazakhstanAssembly } from "../src/lib/kazakhstan-assembly.ts";
import { decodeKoreanVin } from "../src/lib/korean-vin.ts";

test("VIN Kia Qazaqstan (MXR) — завод и марка по коду", () => {
  const assembly = kazakhstanAssembly("MXRRH81DDTY005742");
  assert.equal(assembly?.country, "Казахстан");
  assert.equal(assembly?.make, "Kia");
  assert.match(assembly?.plant ?? "", /Kia Qazaqstan/);
  assert.equal(assembly?.passenger, true);
});

test("MX1 — СарыаркаАвтоПром, марка только из техпаспорта", () => {
  const blank = kazakhstanAssembly("MX1PV81DDRK006227");
  assert.equal(blank?.make, undefined);
  assert.ok((blank?.makes ?? []).includes("Kia"));
  const hinted = kazakhstanAssembly("MX1PV81DDRK006227", { make: "KIA" });
  assert.equal(hinted?.make, "Kia");
  const skoda = kazakhstanAssembly("MX1AM8NZ2SD300004", { make: "SKODA" });
  assert.equal(skoda?.make, "Skoda");
});

test("неизвестный завод в диапазоне MX — всё равно Казахстан", () => {
  const assembly = kazakhstanAssembly("MXZ1234567AB12345");
  assert.equal(assembly?.country, "Казахстан");
  assert.equal(assembly?.plant, "");
  assert.match(describeKazakhstanAssembly(assembly!), /диапазон MX/);
});

test("Азия Авто XWW и коммерческие заводы", () => {
  assert.match(kazakhstanAssembly("XWWAB12345C123456")?.plant ?? "", /Азия Авто/);
  assert.equal(kazakhstanAssembly("MX2Y07VDLSA011485")?.passenger, false);
  assert.equal(kazakhstanAssembly("MX3T02MCLSA013856")?.make, "Golden Dragon");
});

test("чужие VIN и номера шасси не считаются казахстанскими", () => {
  assert.equal(kazakhstanAssembly("KMHJ3815DMU123456"), null);
  assert.equal(kazakhstanAssembly("LJD5AA1D3M0178598"), null);
  assert.equal(kazakhstanAssembly("H57A0029434"), null);
  assert.equal(kazakhstanAssembly("3MXAB12345C123456"), null);
});

test("описание называет завод и донора", () => {
  const text = describeKazakhstanAssembly(kazakhstanAssembly("MXMASE2EXSK008113")!);
  assert.match(text, /Astana Motors Manufacturing Kazakhstan, Алматы/);
  assert.match(text, /Changan/);
  assert.match(text, /техпаспорта/);
});

test("корейский декодер читает модельную линию и год у MXH/MXR", () => {
  // Hyundai Trans Kazakhstan: тот же VDS, что у корейского KMH…
  const hyundai = decodeKoreanVin("MXHJ3815DNU123456", { make: "Hyundai" });
  assert.equal(hyundai?.make, "Hyundai");
  assert.equal(hyundai?.modelYear, 2022);
  const kia = decodeKoreanVin("MXRRH81DDTY005742");
  assert.equal(kia?.make, "Kia");
  assert.equal(kia?.modelYear, 2026);
});
