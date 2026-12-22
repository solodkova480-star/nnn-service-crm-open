import assert from "node:assert/strict";
import test from "node:test";
import { normalizePhone, phoneSearchSuffix } from "../src/lib/phone.ts";

test("normalizes common Kazakhstan phone formats", () => {
  assert.equal(normalizePhone("8 (777) 123-45-67"), "+77771234567");
  assert.equal(normalizePhone("777 123 45 67"), "+77771234567");
  assert.equal(normalizePhone("+7 777 123 45 67"), "+77771234567");
});

test("rejects text and incomplete phone numbers", () => {
  assert.equal(normalizePhone("abcdefghij"), null);
  assert.equal(normalizePhone("----------"), null);
  assert.equal(normalizePhone("+7 777 12"), null);
});

test("keeps valid international E.164-length phone numbers", () => {
  assert.equal(normalizePhone("+44 7700 900123"), "+447700900123");
  assert.equal(phoneSearchSuffix("+44 7700 900123"), "7700900123");
});
