# Code walkthrough

This guide maps the code: what each part does, where a request goes next, and why the code is built this way. Read it top to bottom once. Then open the linked files. Each source file starts with a header comment that names its callers and the module it hands off to (**NEXT**).

## 1. The big picture

There are three processes and one Postgres database with two schemas:

```
 Browser / client                                                          
      │  HTTPS + session cookie                                            
      ▼                                                                    
 ┌──────────────┐  one transaction   ┌─────────────────────────────┐       
 │  Orders API  │ ─────────────────▶ │ sender schema               │       
 │ apps/orders  │                    │ users, sessions, orders,    │       
 └──────────────┘                    │ order_requests, outbox      │       
                                     └──────────────┬──────────────┘       
                                                    │ polls "pending" rows 
                                     ┌──────────────▼──────────────┐       
                                     │  Dispatcher (worker)        │       
                                     │  apps/dispatcher            │       
                                     └──────────────┬──────────────┘       
                                                    │ signed HTTP POST     
                                     ┌──────────────▼──────────────┐       
                                     │  Receiver                   │──▶ receiver schema
                                     │  apps/receiver              │    inbox, notifications
                                     └─────────────────────────────┘       
```

The design rests on two ideas:

1. **The Orders API never calls the receiver.** It saves the order and an "event to send" row (the **outbox**) in the same database transaction. Then it answers the client right away. A slow or down receiver cannot slow down or break ordering.
2. **The dispatcher retries and the receiver de-duplicates.** The same event can arrive more than once (*at-least-once delivery*). The receiver's **inbox** table makes sure the effect happens only once.

## 2. Folder map

| Folder | What is in it |
| --- | --- |
| `apps/orders/` | Login/session API and order API (port 3000) |
| `apps/dispatcher/` | Background worker that sends outbox events as webhooks |
| `apps/receiver/` | Webhook endpoint that verifies, de-duplicates and stores events (port 3001) |
| `packages/contracts/` | Event format and the HMAC signing rules, shared by sender and receiver |
| `packages/http/` | Shared Express plumbing: logging, error handling, health checks |
| `packages/db/` | Connection pool and migration runner |
| `db/migrations/` | SQL schema files 001–004 |
| `scripts/` | migrate, seed demo users, enable database role logins |
| `tests/` | unit, integration (real Postgres) and end-to-end tests |

## 3. Request journeys, step by step

### 3.1 Login: `POST /v1/sessions`

| Step | Where | What happens |
| --- | --- | --- |
| 1 | [apps/orders/app.ts](../apps/orders/app.ts) | `requestContext` adds a request ID and the `no-store` and `nosniff` headers |
| 2 | [apps/orders/http.ts](../apps/orders/http.ts) `requireAllowedOrigin` | The Origin header must exactly match our site, which blocks cross-site form posts |
| 3 | [apps/orders/http.ts](../apps/orders/http.ts) `jsonBody` | Only JSON, max 16 KiB |
| 4 | [apps/orders/session-routes.ts](../apps/orders/session-routes.ts) | zod validates `{email, password}` |
| 5 | [apps/orders/rate-limit.ts](../apps/orders/rate-limit.ts) | Counts the attempt in Postgres (5 per account, 20 per IP, per 15 min). Over the limit, it returns **429** |
| 6 | [apps/orders/session.ts](../apps/orders/session.ts) `login()` | Checks the Argon2id password. An unknown email still checks a dummy hash, so its timing looks the same |
| 7 | same | Creates a random 32-byte token and stores **only its SHA-256 digest** |
| 8 | [apps/orders/http.ts](../apps/orders/http.ts) `setSessionCookie` | Cookie `__Host-session` with `Secure`, `HttpOnly` and `SameSite=Lax`, plus a `csrfToken` in the response body |

**NEXT:** the client sends the cookie automatically, and sends the CSRF token in the `X-CSRF-Token` header on writes.

### 3.2 Create an order: `POST /v1/orders`

| Step | Where | What happens |
| --- | --- | --- |
| 1 | [http.ts](../apps/orders/http.ts) | Origin check → session check (`session.ts validate()` also extends the 30-min idle timer) → CSRF check → JSON body |
| 2 | [order-routes.ts](../apps/orders/order-routes.ts) | The `Idempotency-Key` header is required. The body must be `{sku, quantity}` |
| 3 | [order-service.ts](../apps/orders/order-service.ts) `create()` | **One transaction:** lock the session row → insert the order → insert the idempotency receipt → insert the outbox event → COMMIT |
| 4 | same | If the same key was used before, roll back and return the **stored** answer (`Idempotent-Replayed: true`). If the key came with a different body, return **409** |
| 5 | [order-routes.ts](../apps/orders/order-routes.ts) | Returns **201** with `deliveryStatus: "pending"` |

**NEXT:** the outbox row now waits in the database for the dispatcher. The request does not wait for the webhook.

### 3.3 Deliver the event (dispatcher loop)

| Step | Where | What happens |
| --- | --- | --- |
| 1 | [apps/dispatcher/main.ts](../apps/dispatcher/main.ts) | Validates `RECEIVER_URL` (HTTPS only) and the signing key, then starts the loop |
| 2 | [worker.ts](../apps/dispatcher/worker.ts) `startLoop` | Every 1 s it calls `runOnce()`. When it found work, it loops again immediately |
| 3 | [outbox-store.ts](../apps/dispatcher/outbox-store.ts) `claim()` | Leases up to 4 due rows with `FOR UPDATE SKIP LOCKED` (safe with many workers), sets `attempts + 1` and gives each row a fresh lease token for 30 s |
| 4 | [http-delivery.ts](../apps/dispatcher/http-delivery.ts) `deliver()` | Signs the stored bytes ([webhook-auth.ts](../packages/contracts/webhook-auth.ts)) and POSTs them with a 3 s timeout. It does not follow redirects |
| 5 | [worker.ts](../apps/dispatcher/worker.ts) `process()` | **2xx** → delivered. **408/429/5xx/network/timeout** → retry later. **Other 4xx/3xx** → failed for good |
| 6 | [retry.ts](../apps/dispatcher/retry.ts) | The retry delay is 2 s, 4 s, 8 s, … capped at 60 s, with jitter. A `Retry-After` header can only make it longer. After 5 attempts the event is marked `failed` |

**NEXT:** the receiver handles the POST (3.4). Then `GET /v1/orders/:id` shows `deliveryStatus: "delivered"`.

### 3.4 Receive the webhook: `POST /internal/webhooks/orders`

[apps/receiver/webhook-route.ts](../apps/receiver/webhook-route.ts) runs the checks in this order:

1. Body size ≤ 16 KiB, else **413**
2. `Content-Type: application/json`, else **415**
3. Signature, key ID and a timestamp within ±5 minutes, else **401**. This runs before any parsing.
4. A valid JSON envelope, else **400**
5. Type `order.created` version 1, else **422**
6. Valid data `{orderId, sku, quantity}`, else **400**
7. [inbox-store.ts](../apps/receiver/inbox-store.ts) inserts the inbox row and the notification in one transaction:
   - a new event returns **204**
   - an exact duplicate returns **204** and writes nothing
   - the same event ID with different bytes returns **409**
   - a database error returns **503**, so the dispatcher retries

## 4. Database tables

| Table | Purpose |
| --- | --- |
| `sender.users` | Demo users (email, Argon2 hash) |
| `sender.sessions` | One row per login: token **digest**, idle and absolute expiry, `revoked_at` |
| `sender.login_attempts` | Rate-limit counters |
| `sender.orders` | The orders |
| `sender.order_requests` | Idempotency receipts: key, the request, and the exact response that was sent |
| `sender.outbox` | Events to deliver: `pending → leased → delivered/failed`, attempts, `next_attempt_at`, lease token |
| `receiver.inbox` | One row per unique event received (unique on producer and event ID), plus a SHA-256 of the bytes |
| `receiver.notifications` | The business effect of the event, one per inbox row |

There are two database roles, `orders_app` and `receiver_app`, created in [004_service_roles.sql](../db/migrations/004_service_roles.sql). Each service can reach only its own schema. The tests log in as these real roles and prove that a service cannot reach the other schema.

## 5. Questions an interviewer may ask

**Q: Why not call the webhook directly inside the order request?**
If the receiver is slow or down, the order request would be slow or fail. If the app crashed after the commit but before the call, the event would be lost. The outbox saves the order and the event in one transaction, so both exist or neither does.

**Q: What is at-least-once delivery, and why not exactly-once?**
Over a network you cannot know whether a request that timed out was processed. So the sender retries, and the receiver may get the same event twice. Exactly-once *effect* comes from de-duplication: the receiver's unique `(producer_id, event_id)` index in `receiver.inbox`.

**Q: How does idempotency work on `POST /v1/orders`?**
The client sends an `Idempotency-Key`. The first request stores a receipt with the response. A retry with the same key and body gets the same response back without creating a second order. The same key with a different body gets 409. Two requests racing on the same key are serialized by the unique index (`ON CONFLICT DO NOTHING` waits for the other transaction).

**Q: What if two dispatcher instances run at once?**
`FOR UPDATE SKIP LOCKED` makes each worker take different rows. Each claim gets a new lease token, and every finalize checks that token. So a slow worker whose lease expired cannot overwrite the result of a newer worker (the result is "stale").

**Q: What if the dispatcher crashes mid-delivery?**
The row stays `leased` until the 30 s lease expires. Then another worker can claim it again. If that was already the 5th attempt, it is marked `failed` with `lease_expired_final`.

**Q: Which failures are retried?**
Network errors, timeouts, 408, 429 and 5xx are retried. Redirects (3xx) and other 4xx are permanent: retrying would give the same answer.

**Q: Why exponential backoff with jitter?**
It avoids hammering a struggling receiver, and stops many events from retrying at the same instant (the "thundering herd" problem).

**Q: How is the webhook authenticated?**
With an HMAC-SHA256 over `timestamp + "." + raw body`, using a shared secret. The receiver checks the key ID, rejects timestamps more than 5 minutes old (replay protection), and compares in constant time (`timingSafeEqual`). Key rotation is supported by accepting the current and previous key.

**Q: Why verify the signature before parsing JSON?**
So the code never parses or stores bytes from an unknown sender. It also means the signature covers the exact bytes sent.

**Q: How are sessions protected?**
- The token is random, and only its hash is stored.
- The cookie is `HttpOnly` (JavaScript cannot read it), `Secure` and `SameSite=Lax`.
- Writes need both an exact Origin match and a CSRF token.
- Sessions expire after 30 min idle or 8 h total.
- Logout revokes the database row.
- Logging in again revokes the old session.

**Q: How are passwords stored?**
With Argon2id (memory-hard, OWASP parameters). Unknown emails also run a password check against a dummy hash, so response timing does not reveal which emails exist.

**Q: How did you test it?**
There are about 200 existing tests plus submission-hardening regression cases. The full suite uses a dedicated disposable local PostgreSQL container; cloud or production database URLs are refused. The suite covers:
- unit tests for retry math and signatures
- integration tests for sessions, orders, receiver, dispatcher and database roles
- an end-to-end test that drops the receiver's response, so the dispatcher has to retry, and proves no duplicate is created

A fake clock lets tests jump 30 minutes without waiting.

**Q: What would you add for production?**
- connect the structured metrics and queue-alert log events to a deployed dashboard and paging system
- a re-drive tool for `failed` events
- a retention job for old outbox and inbox rows
- HTTPS between the services
- a longer retry window, if receiver outages can last longer than about 30 seconds

## 6. Known limits (say these honestly if asked)

- **Short retry window:** 5 attempts with 2/4/8/16 s backoff (equal jitter plus request timeouts) cover a short outage of receiver downtime. A longer outage marks the event `failed`, and there is no re-drive command yet.
- **Retention:** the outbox and inbox are never purged. Sessions and rate-limit rows are cleaned up every 60 s.
- **Account lockout:** the login limit counts every attempt, so anyone can lock a user out for 15 minutes with 5 wrong passwords. This is a deliberate trade-off against password guessing.
- **Local demo uses plain HTTP** between the dispatcher and the receiver on 127.0.0.1. This needs an explicit `ALLOW_INSECURE_LOOPBACK_RECEIVER=true`. Production requires HTTPS.
- **Cold database connections:** on Neon a cold connection can take over a second, which uses part of the 3 s delivery timeout. It is safe, because the attempt is retried, but it adds latency.

Migration 005 validates DTO shape and owner/event linkage at the DB boundary, in addition to the Zod API boundary.
