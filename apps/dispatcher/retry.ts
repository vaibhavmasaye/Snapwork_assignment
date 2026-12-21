/**
 * ====================================================================================================
 * DISPATCHER — retry timing rules (pure functions, unit-tested).
 * WHAT:   retryDelayMs     -> exponential backoff 2 s, 4 s, 8 s ... capped at 60 s, with "equal jitter"
 *                             (half fixed, half random) so many failed events do not all retry at the same moment.
 *         parseRetryAfter -> reads the receiver's Retry-After header (seconds or HTTP date); it can only make
 *                             the wait longer, never past 60 s.
 * CALLED BY: worker.ts and http-delivery.ts.   NEXT: none (leaf module).
 * ====================================================================================================
 */
export const MAX_CLAIMS = 5;
export const LEASE_MS = 30_000;
export const ATTEMPT_TIMEOUT_MS = 3_000;
export const INITIAL_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 60_000;

/**
 * Exponential backoff (2 s, 4 s, 8 s ... capped at 60 s) with equal jitter: half fixed, half random.
 * A valid Retry-After can lengthen the delay but never past the cap.
 */
export function retryDelayMs(attempt: number, random: () => number, retryAfterMs?: number): number {
  const base = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
  const jittered = base / 2 + random() * (base / 2);
  const wanted = retryAfterMs !== undefined ? Math.max(jittered, retryAfterMs) : jittered;
  return Math.round(Math.min(MAX_BACKOFF_MS, Math.max(0, wanted)));
}

/** Parses Retry-After (delta seconds or HTTP date). Returns undefined for anything invalid or absurd. */
export function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (value === null) return undefined;
  const v = value.trim();
  if (/^[0-9]{1,6}$/.test(v)) return Number(v) * 1000;
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v)) return undefined;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now.getTime());
}
