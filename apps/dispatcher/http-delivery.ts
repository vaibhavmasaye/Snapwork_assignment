/**
 * ====================================================================================================
 * DISPATCHER — sends one webhook attempt over HTTP and classifies the answer.
 * WHAT:   validateReceiverUrl -> https only (http allowed only for 127.0.0.1/localhost when explicitly enabled)
 *         deliver()           -> POST the stored payload bytes unchanged, with a fresh signature (webhook-auth.ts),
 *                                3 s timeout, redirects NOT followed; returns success / transient / permanent.
 * CALLED BY: worker.ts.   NEXT: the receiver (apps/receiver/webhook-route.ts) over the network.
 * ====================================================================================================
 */
import type { Clock } from "../../packages/clock.js";
import { signWebhook, type WebhookKey } from "../../packages/contracts/webhook-auth.js";
import { ATTEMPT_TIMEOUT_MS, parseRetryAfter } from "./retry.js";

export type DeliveryOutcome =
  | { kind: "success"; status: number }
  | { kind: "transient"; reason: string; status?: number; retryAfterMs?: number }
  | { kind: "permanent"; category: "permanent_rejection" | "redirect_rejected"; status: number };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Validates the deployment-owned receiver URL. HTTPS is required; plain HTTP is allowed only for a loopback
 * host when explicitly enabled for local tests and demos. URLs with credentials, query or fragment are refused.
 */
export function validateReceiverUrl(raw: string, allowInsecureLoopback: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid configuration: RECEIVER_URL is not a URL");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid configuration: RECEIVER_URL must not contain credentials, query or fragment");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && loopback && allowInsecureLoopback) return url;
  throw new Error("Invalid configuration: RECEIVER_URL must use https (http only for loopback in local mode)");
}

export function createHttpDelivery({
  receiverUrl,
  key,
  clock,
  fetchImpl = fetch,
  timeoutMs = ATTEMPT_TIMEOUT_MS,
}: {
  receiverUrl: URL;
  key: WebhookKey;
  clock: Clock;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}) {
  /** Sends the stored event bytes unchanged, with a fresh timestamp and signature for this attempt. */
  async function deliver(payload: string): Promise<DeliveryOutcome> {
    const body = Buffer.from(payload, "utf8");
    let res: Response;
    try {
      res = await fetchImpl(receiverUrl.toString(), {
        method: "POST",
        headers: { "content-type": "application/json", ...signWebhook(key, body, clock.now()) },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      return { kind: "transient", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error" };
    }
    // The response body is never needed; release the connection.
    await res.body?.cancel().catch(() => {});

    const status = res.status;
    if (status >= 200 && status < 300) return { kind: "success", status };
    if (status >= 300 && status < 400) return { kind: "permanent", category: "redirect_rejected", status };
    if (status === 408 || status === 429 || status >= 500) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), clock.now());
      return { kind: "transient", reason: "http_status", status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    }
    return { kind: "permanent", category: "permanent_rejection", status };
  }

  return { deliver };
}

export type HttpDelivery = ReturnType<typeof createHttpDelivery>;
