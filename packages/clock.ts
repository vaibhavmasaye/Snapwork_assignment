/**
 * ====================================================================================================
 * SHARED — time source.
 * WHAT:   Code asks clock.now() instead of new Date(), so tests can use a fake clock and jump 30 minutes ahead
 *         (session expiry, retry delays) without waiting.
 * USED BY: every service.
 * ====================================================================================================
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export interface TestClock extends Clock {
  advance(ms: number): void;
  set(date: Date): void;
}

/** Deterministic clock for tests: time moves only when the test moves it. */
export function createTestClock(start: Date): TestClock {
  let current = start.getTime();
  return {
    now: () => new Date(current),
    advance: (ms) => {
      current += ms;
    },
    set: (date) => {
      current = date.getTime();
    },
  };
}
