/**
 * ====================================================================================================
 * DISPATCHER — the main loop.
 * FLOW of one cycle (runOnce):
 *   1. outbox-store.ts claim()   -> lease up to 4 due events (SKIP LOCKED, so many workers can run safely)
 *   2. http-delivery.ts deliver() -> signed POST to the receiver (3 s timeout)
 *   3. based on the answer:
 *        2xx                          -> markDelivered()
 *        408/429/5xx/network/timeout  -> scheduleRetry() with backoff from retry.ts (max 5 attempts, then failed)
 *        other 4xx / 3xx              -> markFailed() (permanent, no retry)
 *   Every finalize checks the lease token, so a slow "stale" worker cannot overwrite a newer result.
 * startLoop: repeats runOnce every 1 s (immediately again if work was found); every 60 s logs queue backlog and
 *            deletes old sessions / rate-limit rows.
 * CALLED BY: main.ts.   NEXT: outbox-store.ts, http-delivery.ts, retry.ts.
 * ====================================================================================================
 */
import type { Clock } from "../../packages/clock.js";
import type { Logger } from "../../packages/http/common.js";
import type { HttpDelivery } from "./http-delivery.js";
import type { ClaimedEvent, OutboxStore } from "./outbox-store.js";
import { retryDelayMs } from "./retry.js";

export interface WorkerOptions {
  store: OutboxStore;
  delivery: HttpDelivery;
  clock: Clock;
  logger: Logger;
  random?: () => number;
  batchSize?: number;
}

export type AttemptResult = "delivered" | "retry" | "failed" | "stale";

export function createDispatcher({ store, delivery, clock, logger, random = Math.random, batchSize = 4 }: WorkerOptions) {
  async function process(event: ClaimedEvent): Promise<AttemptResult> {
    const started = Date.now();
    // 1. Network call, outside any DB transaction.
    const outcome = await delivery.deliver(event.payload);
    const now = clock.now();
    // 2. Record the outcome. Each store call only succeeds if we still hold the lease (otherwise "stale").
    let result: AttemptResult;
    if (outcome.kind === "success") {
      result = (await store.markDelivered(event.eventId, event.leaseToken, now)) ? "delivered" : "stale";
    } else if (outcome.kind === "transient") {
      result = await store.scheduleRetry(event.eventId, event.leaseToken, now, retryDelayMs(event.attempts, random, outcome.retryAfterMs));
    } else {
      result = (await store.markFailed(event.eventId, event.leaseToken, now, outcome.category)) ? "failed" : "stale";
    }
    // 3. One structured log line per attempt (no payload, no secrets).
    logger({
      level: result === "failed" || result === "stale" ? "warn" : "info",
      service: "dispatcher",
      eventId: event.eventId,
      attempt: event.attempts,
      outcome: outcome.kind,
      ...("status" in outcome && outcome.status !== undefined ? { httpStatus: outcome.status } : {}),
      ...(outcome.kind === "transient" ? { reason: outcome.reason } : {}),
      result,
      durationMs: Date.now() - started,
    });
    return result;
  }

  /** Claims one batch and delivers it with bounded concurrency. Returns what happened to each event. */
  async function runOnce(): Promise<AttemptResult[]> {
    const claimed = await store.claim(clock.now(), batchSize);
    // Wait for the whole batch, even if one finalize fails. This prevents overlapping
    // batches exceeding the intended concurrency during a database outage.
    const settled = await Promise.allSettled(claimed.map(process));
    const rejected = settled.find((result) => result.status === "rejected");
    if (rejected?.status === "rejected") throw rejected.reason;
    return settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  }

  return { runOnce, process };
}

/** Polls until stopped. A failing cycle (for example the database is down) is logged and retried. */
export function startLoop(
  dispatcher: ReturnType<typeof createDispatcher>,
  { store, clock, logger, pollMs = 1_000, maintenanceMs = 60_000 }: { store: OutboxStore; clock: Clock; logger: Logger; pollMs?: number; maintenanceMs?: number },
) {
  let stopped = false;
  let lastMaintenance = 0;
  const done = (async () => {
    while (!stopped) {
      try {
        const results = await dispatcher.runOnce();
        if (Date.now() - lastMaintenance >= maintenanceMs) {
          lastMaintenance = Date.now();
          const now = clock.now();
          const backlog = await store.backlog(now);
          const cleaned = await store.cleanup(now);
          logger({ level: backlog.failed > 0 || backlog.oldestDueAgeSeconds > 300 ? "warn" : "info", service: "dispatcher", msg: "queue", ...backlog, cleaned });
          if (backlog.failed > 0 || backlog.oldestDueAgeSeconds > 300) {
            logger({ level: "warn", service: "dispatcher", msg: "queue_alert", failed: backlog.failed, oldestDueAgeSeconds: backlog.oldestDueAgeSeconds });
          }
        }
        // A full batch probably means more work is waiting: go again without sleeping.
        if (results.length > 0) continue;
      } catch (err) {
        logger({ level: "error", service: "dispatcher", msg: "cycle failed", error: err instanceof Error ? err.name : "unknown" });
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  })();
  return {
    async stop() {
      stopped = true;
      await done;
    },
  };
}
