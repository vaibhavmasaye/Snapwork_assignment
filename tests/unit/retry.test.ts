import { describe, expect, it } from "vitest";
import { MAX_BACKOFF_MS, parseRetryAfter, retryDelayMs } from "../../apps/dispatcher/retry.js";

const NOW = new Date("2026-12-21T10:00:00.000Z");

describe("retryDelayMs", () => {
  it("doubles from 2 s and caps at 60 s, with jitter between half and full", () => {
    for (let attempt = 1; attempt <= 10; attempt++) {
      const base = Math.min(60_000, 2_000 * 2 ** (attempt - 1));
      expect(retryDelayMs(attempt, () => 0)).toBe(base / 2);
      expect(retryDelayMs(attempt, () => 1)).toBe(base);
      const mid = retryDelayMs(attempt, () => 0.5);
      expect(mid).toBeGreaterThanOrEqual(base / 2);
      expect(mid).toBeLessThanOrEqual(base);
    }
  });

  it("never exceeds the cap even with a huge Retry-After or a bad random source", () => {
    expect(retryDelayMs(1, () => 0, 10 ** 12)).toBe(MAX_BACKOFF_MS);
    expect(retryDelayMs(100, () => 5)).toBe(MAX_BACKOFF_MS);
    expect(retryDelayMs(1, () => -5)).toBe(0);
  });

  it("uses Retry-After only to lengthen the delay", () => {
    expect(retryDelayMs(3, () => 1, 1_000)).toBe(8_000);
    expect(retryDelayMs(1, () => 0, 30_000)).toBe(30_000);
  });
});

describe("parseRetryAfter", () => {
  it.each([
    [null, undefined],
    ["", undefined],
    ["0", 0],
    ["5", 5_000],
    [" 7 ", 7_000],
    ["1.5", undefined],
    ["-1", undefined],
    ["1e3", undefined],
    ["9999999", undefined],
    ["tomorrow", undefined],
    ["Mon, 21 Dec 2026 10:00:30 GMT", 30_000],
    ["Mon, 21 Dec 2026 09:00:00 GMT", 0],
    ["Mon, 99 Dec 2026 10:00:30 GMT", undefined],
    ["2026-12-21T10:00:30Z", undefined],
  ])("%j -> %j", (value, expected) => {
    expect(parseRetryAfter(value, NOW)).toBe(expected);
  });
});
