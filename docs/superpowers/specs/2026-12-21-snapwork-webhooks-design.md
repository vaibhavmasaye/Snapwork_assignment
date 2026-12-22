# HLD: Snapwork session API and webhook workflow

**Implemented design for the assignment.** See [verification](../../VERIFICATION.md) for runtime evidence and production limits. The [PRD](../../PRD.md) defines required behavior.

## Architecture decision

1. **Call the receiver synchronously:** simple, but order latency/availability become coupled to the receiver. A failure between the database commit and the HTTP call can lose the event.
2. **Transactional outbox + HTTP webhook (recommended):** order and outbound intent commit together. Delivery is independently retried. Requires durable queue state, bounded leases and receiver idempotency.
3. **Kafka:** useful for high-volume fan-out and replay when there is a broker and operational need. It does not remove the need to coordinate DB writes with publication or deduplicate consumer effects. Not in v1 unless the assignment explicitly requires it.

Proposed stack: supported Node.js LTS, TypeScript in strict mode, Express, PostgreSQL, SQL migrations and automated unit/integration/E2E tests. Pin supported versions and the lockfile after approval; do not invent versions in the design. One PostgreSQL instance is acceptable for local demo, with separate schemas/roles. The worker shares the sender domain but runs separately from API request handling. No cross-service table reads.

```mermaid
flowchart LR
    C[Browser] -->|HTTPS REST and session cookie| A[Orders API]
    A -->|Sender transaction| S[(Sender schema)]
    W[Dispatcher] -->|Claim and finalize jobs| S
    W -->|Authenticated HTTPS webhook| R[Private receiver]
    R -->|Inbox and notification transaction| D[(Receiver schema)]
```

```mermaid
sequenceDiagram
    participant U as Browser
    participant A as Orders API
    participant P as Sender PostgreSQL
    participant W as Dispatcher
    participant B as Receiver
    participant Q as Receiver PostgreSQL
    U->>A: Login
    A->>P: Verify user and open fresh session
    A-->>U: Secure session cookie and CSRF token
    U->>A: Create order with session and idempotency key
    A->>P: Commit order + request receipt + outbox together
    A-->>U: 201 Created, delivery pending
    W->>P: Lease due event in short transaction
    W->>B: Signed order.created v1
    alt Receiver is temporarily unavailable
        W->>P: Schedule retry or mark failed at cutoff
    else Valid or already processed event
        B->>Q: Commit inbox + notification atomically
        B-->>W: 204 only after commit, including exact duplicates
        W->>P: Mark delivered if lease token still matches
    end
    U->>A: Logout
    A->>P: Revoke session
    A-->>U: 204 and clear cookie
```

## HTTP contracts

- `POST /v1/sessions`: exact JSON with email and password; returns 200 with user ID and CSRF token, with host-only cookie. Generic 401 for invalid credentials; 403 for disallowed origin, 429 for rate limit. Do not accept client-selected session IDs.
- `GET /v1/session`: authenticated, returns user ID and current CSRF token, `Cache-Control: no-store`; 401 if absent, expired or revoked.
- `DELETE /v1/session`: authenticated same-origin + CSRF; returns 204 and clears cookie after revocation commits. If already absent, clear cookie and return 204 only for an allowed origin.
- `POST /v1/orders`: authenticated same-origin + CSRF. Require `Idempotency-Key` of 1–128 URL-safe characters. Body: `sku` 1–64 letters/digits/underscore/hyphen and integer `quantity` 1–100; reject extra fields. 201 returns `id, sku, quantity, createdAt, deliveryStatus: pending`; exact repeat returns original persisted result. Same user/key with different validated values gives 409. To see fresh state use GET.
- `GET /v1/orders/:id`: returns order plus `pending|delivered|failed` delivery status only to its owner. Missing and non-owned IDs both return 404. No raw failure internals.
- `POST /internal/webhooks/orders`: private endpoint. Accept valid `order.created` version 1 and exact duplicates (204). Return 401 for missing/invalid authentication, 400 for invalid envelope, 413 for oversize, 415 for unsupported media type, 422 for unsupported event type/version, 409 for same authenticated ID with changed content, 503 for transient DB unavailability. Invalid attempts cause no business writes.
- Separate liveness/readiness endpoints for both services. Liveness does not query DB; readiness checks DB connectivity/schema compatibility using a bounded timeout. Not publicly exposed in production.
- Errors expose only an application code, generic message and request ID. JSON body limit 16 KiB, including the receiver's raw-body cap. Use bounded timeouts. Invalid input → 400, unavailable storage → 503 without internal details.

## Persistence and delivery guarantees

| Owner | Relations and invariants |
| --- | --- |
| Orders API | `users` unique normalized email and password hash; `sessions` unique token digest, user FK, idle/absolute expiration, revocation and last activity; `orders` user FK, SKU, bounded quantity and created time; `order_requests` unique (user ID, key), normalized request and original response; `outbox` unique event ID and one creation event per order, immutable event bytes, status, attempts, due time, lease token/expiry, sanitized failure category. |
| Receiver | `inbox` unique (producer ID, event ID) with validated canonical producer identity and original raw event bytes or content digest; `notifications` unique inbox FK. Insert both together, and return 204 only after commit. |

The event includes UUID `eventId`, `type`, integer `version`, UTC `occurredAt`, and `data` with `orderId, sku, quantity`; no user email or tokens. Serialize once per event and reuse exact bytes across attempts. Sender authentication signs the timestamp plus raw payload with a standard HMAC via Node's established library. Send key ID, timestamp and signature headers. Fresh timestamp/signature per attempt, stable event ID and bytes. Receiver verifies bounded raw body before parsing, applies freshness and key checks, and uses a timing-safe comparison. See [security](../../SECURITY-AND-OPERATIONS.md).

Worker claims due work or expired leases with row locks and `SKIP LOCKED` in a short transaction, increments attempts at claim, sets a new 30-second lease token, and performs network calls **outside** the transaction. Attempt timeout 3 seconds, maximum five claims. Network errors, 408/429 and 5xx are transient; use exponential backoff starting at 2 seconds, bounded by 60 seconds, with jitter; honor a valid bounded `Retry-After`. Other non-2xx, including redirects, are terminal. `2xx` is success; only the matching lease token may finalize or reschedule. An expired final attempt becomes failed; because a lost response can conceal a committed receiver effect, failure is not proof of non-processing. No operator retry endpoint. Sample test clock controls backoff; production uses UTC and synchronized clocks.

Examples: order transaction rolls back → no orphan webhook; dispatcher crashes before send → lease expiry recovers; receiver commits but response is lost → repeat same event without duplicate notification; old worker resumes → lease-token guard prevents stale updates; receiver can't persist → no success acknowledgement. The design uses **at-least-once delivery semantics with bounded retries**: the receiver may see duplicates, and all five attempts can fail before any delivery. It does not guarantee exactly-once or eventual delivery after terminal failure. Receiver deduplication is scoped to the local transactional effect, not external side effects.
