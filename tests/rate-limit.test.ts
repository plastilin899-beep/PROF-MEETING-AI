import { describe, expect, it } from "vitest";

import { checkRateLimit, resetRateLimitStore } from "@/lib/rate-limit";

describe("checkRateLimit", () => {
  it("пропускает запросы в пределах лимита и блокирует следующий", () => {
    resetRateLimitStore();
    const options = { limit: 2, windowMs: 1_000, now: 10_000 };

    expect(checkRateLimit("ip-1", options).allowed).toBe(true);
    expect(checkRateLimit("ip-1", options).allowed).toBe(true);

    const blocked = checkRateLimit("ip-1", options);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(1);
  });

  it("считает лимиты разных IP независимо", () => {
    resetRateLimitStore();
    const options = { limit: 1, windowMs: 1_000, now: 10_000 };

    expect(checkRateLimit("ip-1", options).allowed).toBe(true);
    expect(checkRateLimit("ip-1", options).allowed).toBe(false);
    expect(checkRateLimit("ip-2", options).allowed).toBe(true);
  });

  it("сбрасывает окно после истечения времени", () => {
    resetRateLimitStore();
    const options = { limit: 1, windowMs: 1_000, now: 10_000 };

    expect(checkRateLimit("ip-1", options).allowed).toBe(true);
    expect(checkRateLimit("ip-1", options).allowed).toBe(false);
    expect(checkRateLimit("ip-1", { ...options, now: 11_001 }).allowed).toBe(true);
  });
});
