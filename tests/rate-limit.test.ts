import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRateLimit, rateLimitResponse, resetRateLimits } from "../src/lib/rate-limit.ts";

test("лимит пропускает N запросов в окне и блокирует следующий", () => {
  resetRateLimits();
  for (let i = 0; i < 3; i += 1) assert.equal(checkRateLimit("k", 3, 60_000).allowed, true);
  const blocked = checkRateLimit("k", 3, 60_000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);
});

test("rateLimitResponse отдаёт 429 c Retry-After по IP из x-forwarded-for", () => {
  resetRateLimits();
  const request = new Request("https://example.test/api/x", { headers: { "x-forwarded-for": "10.0.0.7, 1.1.1.1" } });
  assert.equal(rateLimitResponse(request, "scope", 1, 60_000), null);
  const response = rateLimitResponse(request, "scope", 1, 60_000);
  assert.equal(response?.status, 429);
  assert.ok(response?.headers.get("Retry-After"));
  // другой IP — свой счётчик
  const other = new Request("https://example.test/api/x", { headers: { "x-forwarded-for": "10.0.0.8" } });
  assert.equal(rateLimitResponse(other, "scope", 1, 60_000), null);
});
