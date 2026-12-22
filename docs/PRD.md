# PRD: Session-based order API and reliable webhook delivery

| Field | Value |
| --- | --- |
| Review state | Implemented core scope; submission review 22 December 2026. Based on the assignment as relayed by Vaibhav, not a verbatim employer specification. |
| Owner | Vaibhav |
| Related documents | [HLD and service contracts](superpowers/specs/2026-12-21-snapwork-webhooks-design.md) · [Security and operations](SECURITY-AND-OPERATIONS.md) · [TTDD](TTDD.md) · [Implementation plan](superpowers/plans/2026-12-21-snapwork-webhooks.md) |
| Implementation status | Core implementation and automated test files exist. See [verification](VERIFICATION.md) for actual results and residual risks. |

This document states **what** the system must do and **how users and data move through it**. The HLD owns the exact HTTP contracts and table design. Where this PRD repeats a number from the HLD (timeouts, limits), the HLD is the source of truth.

---

## 1. Problem statement

A browser user must be able to sign in, create an order and see only their own orders. A separate internal service must learn about each new order, even when that service is briefly down, without delaying the user and without recording the same order twice.

The demo must let a reviewer follow **one order** end to end and tell two things apart:

- **Order accepted.** The order is stored and the user got a success response.
- **Notification delivered.** The receiving service has durably recorded the event.

These happen at different times. The second can be delayed by retries, and in rare cases it ends in a visible failed state.

The use case is a synthetic order demo: no payments, no real customer data, no external emails or SMS.

## 2. Goals and success measures

| Goal | How we know it is met |
| --- | --- |
| G1. Secure, server-owned sessions | Only valid credentials create a session. Expired, revoked or missing sessions are refused (A1). |
| G2. Correct, duplicate-safe order creation | A retried request with the same idempotency key never creates a second order (A2). |
| G3. Strict data ownership | A user can never read or infer another user's order (A3). |
| G4. Reliable asynchronous delivery | Order creation never waits for the receiver. A receiver outage delays delivery but does not lose the event (A4). |
| G5. Safe receiver | Forged, stale, malformed or replayed events never change receiver data (A4, A5). |
| G6. Reviewable | A reviewer can run the demo from a clean database and see test evidence for every criterion (A6). |

**Success for the assignment:** every acceptance criterion in section 10 has recorded passing evidence, and the reviewer can explain the main trade-offs in about five minutes.

## 3. Users and actors

| Actor | Type | What they need | What they must not be able to do |
| --- | --- | --- | --- |
| **Demo user (User A, User B)** | Person, via a browser or HTTP client | Log in, create orders, view their own orders and delivery status, log out | See or change another user's orders; reuse a stolen or expired session; create orders from another website (CSRF) |
| **Evaluator / reviewer** | Person | Run migrations and the demo, simulate a receiver outage, read logs and test results | Not applicable. Uses synthetic data only. |
| **Orders API** | System (sender) | Authenticate users, store orders and outbox events atomically | Read receiver tables; call the receiver while handling the user's request |
| **Dispatcher (worker)** | System (sender side) | Claim due events, send signed webhooks, record the outcome | Follow redirects; send to any URL except the configured receiver; overwrite another worker's lease |
| **Receiver service** | System (consumer) | Accept only authentic, fresh, supported events and record each once | Trust unsigned input; read sender tables; acknowledge before its data is committed |
| **Operator / on-call** | Person | See queue backlog, retries and terminal failures in metrics and logs | Edit queue rows by hand. Manual re-drive is out of scope for v1. |

There is no public sign-up. User A and User B are provisioned in advance with synthetic credentials kept out of the repository.

## 4. Assumptions and open questions

| # | Assumption (until corrected) | Impact if wrong |
| --- | --- | --- |
| AS1 | `order.created` (version 1) is the only demo event. | More event types need more contracts and tests. |
| AS2 | Two Node.js services (Orders API with dispatcher, and Receiver) on PostgreSQL. | Another required framework changes the implementation plan, not this PRD. |
| AS3 | HTTP webhooks, not Kafka, for v1. | If Kafka is required, the outbox remains and a publisher replaces the HTTP dispatcher. |
| AS4 | "TTDD" means a combined Technical Design and Test Design document. | The deliverable format may need to change. |
| AS5 | The client is an HTTP client or test harness. No UI is built. | A UI would add front-end flows but no new backend rules. |

**Open questions for the interviewer**

1. Is TTDD a specific template or deliverable?
2. Is a particular framework, database schema or Kafka required in addition to webhooks?
3. Is a delivery-status field on the order response expected, or is it only a debugging aid?

## 5. Scope

### In scope (v1)

- Browser-facing REST service: login, current session, logout, create order, get order.
- Private receiver endpoint for one versioned event, `order.created` v1.
- PostgreSQL storage for users, sessions, orders, idempotency receipts, outbox jobs, inbox receipts and notifications. Migrations, separate database roles per service and documented table ownership.
- Reliable asynchronous delivery: order and outbox commit together, bounded retries, crash recovery through lease expiry, receiver deduplication and a visible terminal state.
- Input validation at every boundary. Clean separation of transport, domain, storage and delivery code.
- Local setup, automated unit, integration and end-to-end tests, a diagram-led walkthrough and an operations note (implementation phase).

### Out of scope (v1)

No UI, public sign-up, password reset, payments, Kafka broker, user-configured webhook URLs, external notifications (email or SMS), multi-tenant admin console, managed cloud deployment, or automatic or manual replay of terminally failed events. No global ordering guarantee and no exactly-once delivery.

## 6. Functional requirements

Each requirement maps to an acceptance criterion in section 10.

### 6.1 Authentication and sessions (A1, A3)

| ID | Requirement |
| --- | --- |
| FR-1 | `POST /v1/sessions` accepts an email and password. On success it creates a **new** session (never reusing a session ID supplied by the client), sets a secure host-only cookie and returns the user ID and a CSRF token. |
| FR-2 | Invalid credentials and unknown emails return the same generic 401 with similar response time, so an attacker cannot tell whether an account exists. |
| FR-3 | Login attempts are rate-limited per account and per source. Over the limit returns 429. |
| FR-4 | Login and all state-changing requests require an exact allowed `Origin`. Otherwise 403. |
| FR-5 | A session expires after **30 minutes idle** or **8 hours absolute**, whichever comes first. Activity extends the idle timer but never the absolute limit. |
| FR-6 | `GET /v1/session` returns the current user ID and CSRF token, or 401. |
| FR-7 | `DELETE /v1/session` revokes the session, clears the cookie and returns 204. After revocation commits, the old cookie cannot authorize any request. |
| FR-8 | Only a digest of the session token is stored. The raw token never appears in the database, logs, URLs or response bodies. |

### 6.2 Orders (A2, A3)

| ID | Requirement |
| --- | --- |
| FR-9 | `POST /v1/orders` requires a valid session, allowed Origin, valid CSRF token and an `Idempotency-Key` header (1–128 URL-safe characters). |
| FR-10 | Body is exactly `{ "sku": string, "quantity": integer }`. SKU is 1–64 letters, digits, `_` or `-`. Quantity is 1–100. Extra fields are rejected with 400. |
| FR-11 | Order, idempotency receipt and outbox event are written in **one transaction**. Either all three exist or none do. |
| FR-12 | Same user + same key + same normalized body returns the **original** response without creating anything new. Same user + same key + different body returns 409. Different users have independent key spaces. |
| FR-13 | Success returns 201 with `id`, `sku`, `quantity`, `createdAt` and `deliveryStatus: "pending"`. The response never waits for the receiver. |
| FR-14 | `GET /v1/orders/:id` returns the order and its delivery status (`pending`, `delivered` or `failed`) to its owner only. A missing order and another user's order both return 404. |

### 6.3 Event delivery (A4, A5)

| ID | Requirement |
| --- | --- |
| FR-15 | The dispatcher runs separately from request handling. It claims due events in a short database transaction and sends the HTTP request **outside** that transaction. |
| FR-16 | Each claim gets a new 30-second lease token. Only the holder of the current lease token can mark an event delivered, rescheduled or failed. |
| FR-17 | Event bytes are serialized once at order creation and sent unchanged on every attempt. Each attempt carries a fresh timestamp and HMAC signature. |
| FR-18 | Attempt timeout is 3 seconds. Network errors, 408, 429 and 5xx are retried with exponential backoff (2 s initial, 60 s cap, jitter, bounded `Retry-After`). Redirects and other 4xx stop delivery. |
| FR-19 | After 5 claims without success the event becomes `failed`. Failed events are visible in metrics, logs and order status. |
| FR-20 | Delivery goes only to the fixed receiver URL configured at deployment. No user input can change the destination. |

### 6.4 Receiver (A4, A5)

| ID | Requirement |
| --- | --- |
| FR-21 | The receiver checks body size, media type, key ID, timestamp freshness (±5 minutes) and HMAC signature on the raw bytes **before** parsing JSON. |
| FR-22 | A valid, new event creates one inbox receipt and one notification in one transaction. 204 is returned only after commit. |
| FR-23 | An exact duplicate (same event ID, same bytes) returns 204 and creates nothing new. Same event ID with different bytes returns 409. |
| FR-24 | Rejections: 401 bad or missing authentication, 400 invalid envelope, 413 too large, 415 wrong media type, 422 unsupported type or version, 503 database unavailable. A rejected request writes no business data. |

### 6.5 Operability (A5, A6)

| ID | Requirement |
| --- | --- |
| FR-25 | Both services expose liveness (no DB call) and readiness (bounded DB check) endpoints, which are not public in production. |
| FR-26 | Structured logs include request ID, event ID, service, outcome, duration and attempt number. They never include passwords, cookies, CSRF tokens, signatures or request bodies. |
| FR-27 | Metrics cover per-route errors and latency, queue backlog and oldest due age, retries, terminal failures and duplicate acknowledgements. |
| FR-28 | Errors return only an application error code, a generic message and the request ID. |

---

## 7. User flows

### 7.1 End-to-end journey (happy path)

```mermaid
flowchart TD
    Start([User opens client]) --> HasSession{Valid session cookie?}
    HasSession -- No --> Login[POST /v1/sessions<br/>email + password]
    Login --> LoginOK{Credentials valid?}
    LoginOK -- No --> LoginFail[401 generic error<br/>no cookie set] --> Login
    LoginOK -- Yes --> Session[New session cookie<br/>+ CSRF token]
    HasSession -- Yes --> Session
    Session --> Create[POST /v1/orders<br/>Idempotency-Key + CSRF + body]
    Create --> Created[201 Created<br/>deliveryStatus = pending]
    Created --> View[GET /v1/orders/:id]
    View --> Status{deliveryStatus}
    Status -- pending --> Wait[Wait and check again] --> View
    Status -- delivered --> Done[Order accepted and delivered]
    Status -- failed --> Failed[Order accepted,<br/>delivery terminally failed]
    Done --> Logout[DELETE /v1/session]
    Failed --> Logout
    Logout --> End([Cookie cleared, session revoked])
```

### 7.2 UF-1: Log in

**Actor:** demo user. **Precondition:** the account is provisioned. **Trigger:** the user submits credentials.

1. The client sends `POST /v1/sessions` with email and password from an allowed Origin.
2. The API checks Origin, then rate limits, then the request schema.
3. The API looks up the normalized email and verifies the password hash. Unknown emails do equivalent work.
4. On success the API creates a new session (any existing cookie is ignored and replaced), stores only the token digest, and returns the user ID, a CSRF token and a `__Host-session` cookie.
5. The client keeps the CSRF token in memory for later writes.

| Alternate / error | Result |
| --- | --- |
| Wrong password or unknown email | 401 with a generic message. No cookie. |
| Origin missing or not allowed | 403. No credential check. |
| Too many attempts | 429. |
| Malformed body | 400. |
| Database unavailable | 503, no session created. |

### 7.3 UF-2: Create an order

**Actor:** logged-in user. **Precondition:** valid session and CSRF token. **Trigger:** the user submits an order.

```mermaid
flowchart TD
    A[POST /v1/orders] --> B{Origin allowed?}
    B -- No --> R403[403 Forbidden]
    B -- Yes --> C{Session valid<br/>and not expired?}
    C -- No --> R401[401 Unauthorized]
    C -- Yes --> D{CSRF token valid?}
    D -- No --> R403
    D -- Yes --> E{Idempotency-Key<br/>and body valid?}
    E -- No --> R400[400 Bad Request]
    E -- Yes --> F{Receipt exists for<br/>user + key?}
    F -- Yes, same body --> R201old[Return original 201<br/>no new rows]
    F -- Yes, different body --> R409[409 Conflict]
    F -- No --> G[Begin transaction:<br/>insert order, receipt, outbox event]
    G --> H{Commit succeeded?}
    H -- No --> R503[Sanitized 5xx<br/>nothing persisted]
    H -- Yes --> R201[201 Created<br/>deliveryStatus = pending]
```

Notes:

- The client should reuse the **same** `Idempotency-Key` when it retries after a timeout or network error. That is how the user avoids duplicate orders.
- Two concurrent requests with the same key produce one order. The second one receives the original result once the first commits.

### 7.4 UF-3: View an order and its delivery status

1. The client sends `GET /v1/orders/:id` with the session cookie.
2. The API validates the session and the ID format.
3. The API queries with **both** the order ID and the session's user ID, so ownership is enforced inside the query.
4. Found: 200 with order fields and `deliveryStatus`. Not found or not owned: 404 (identical response).

Delivery status shown to the user:

| Internal outbox state | `deliveryStatus` |
| --- | --- |
| waiting for first attempt, leased, or scheduled for retry | `pending` |
| receiver acknowledged with 2xx | `delivered` |
| retries exhausted or permanent rejection | `failed` |

No internal failure details (HTTP codes, error text) are shown to the user.

### 7.5 UF-4: Cross-user access attempt

User B logs in and requests User A's order ID. The API returns **404**, the same as for an ID that does not exist. User B learns nothing about whether the order exists.

### 7.6 UF-5: Log out and session expiry

```mermaid
stateDiagram-v2
    [*] --> Active: Login success (new token)
    Active --> Active: Authenticated request<br/>(extends idle timer only)
    Active --> Expired: 30 min idle<br/>or 8 h absolute
    Active --> Revoked: Logout or credential change
    Expired --> [*]: Cleanup after retention
    Revoked --> [*]: Cleanup after retention
    note right of Expired: Any request returns 401
    note right of Revoked: Any request returns 401
```

- Logout (`DELETE /v1/session`) requires an allowed Origin and CSRF token. It returns 204 and clears the cookie.
- If the session is already gone, logout still clears the cookie and returns 204 (for an allowed Origin).
- Once revocation commits, no new request using that cookie is authorized.

### 7.7 UF-6: Evaluator demo, receiver outage and recovery

This is the flow the evaluator runs to see reliability in action.

```mermaid
sequenceDiagram
    actor E as Evaluator
    participant A as Orders API
    participant W as Dispatcher
    participant R as Receiver
    E->>R: Stop receiver
    E->>A: Log in as User A, create order
    A-->>E: 201, deliveryStatus = pending
    W->>R: Attempt 1 (connection refused)
    W->>W: Schedule retry with backoff
    E->>A: GET order
    A-->>E: deliveryStatus = pending
    E->>R: Start receiver
    W->>R: Attempt 2 (signed, same event bytes)
    R-->>W: 204 after commit
    W->>W: Mark delivered
    E->>A: GET order
    A-->>E: deliveryStatus = delivered
    E->>R: Replay the same signed request
    R-->>E: 204, notification count still 1
    E->>A: Log in as User B, GET User A's order
    A-->>E: 404
    E->>A: Log out User A, then GET order
    A-->>E: 401
```

### 7.8 UF-7: Operator investigates a failed delivery

1. An alert fires: terminal failures above 0 in 10 minutes, or the oldest due event is older than 5 minutes.
2. The operator finds the event ID in dispatcher logs and reads the sanitized failure category.
3. The operator checks receiver logs and the inbox for that event ID. A `failed` status does **not** prove the receiver never processed it, because a response can be lost after the receiver commits.
4. Any re-drive needs a documented, approved manual decision. v1 provides no replay endpoint.

---

## 8. Data flows

### 8.1 Context (level 0)

```mermaid
flowchart LR
    U([Demo user / browser]) -- credentials, order input,<br/>session cookie, CSRF token --> S[Snapwork order system]
    S -- session cookie, CSRF token,<br/>order + delivery status --> U
    S -- signed order.created event --> RV[Receiver service]
    RV -- 2xx / 4xx / 5xx acknowledgement --> S
    S -- logs and metrics<br/>no secrets --> O([Operator])
    RV -- logs and metrics --> O
```

### 8.2 Detailed data flow (level 1)

```mermaid
flowchart TB
    subgraph Browser
        U([User])
    end

    subgraph Sender["Sender side (Orders API role)"]
        P1[P1 Authenticate<br/>and manage session]
        P2[P2 Validate and<br/>create order]
        P3[P3 Read order<br/>with owner check]
        P4[P4 Dispatcher:<br/>claim, sign, send, finalize]
        D1[(users)]
        D2[(sessions<br/>token digest only)]
        D3[(orders)]
        D4[(order_requests<br/>idempotency receipts)]
        D5[(outbox<br/>event bytes, status,<br/>attempts, lease)]
    end

    subgraph Receiver["Receiver side (Receiver role)"]
        P5[P5 Verify and<br/>accept event]
        D6[(inbox<br/>event ID + digest)]
        D7[(notifications)]
    end

    U -- email, password --> P1
    P1 -- read hash --> D1
    P1 -- write digest, expiry --> D2
    P1 -- cookie, CSRF token --> U

    U -- cookie, CSRF, key, sku, quantity --> P2
    P2 -- validate session --> D2
    P2 -- one transaction --> D3
    P2 -- one transaction --> D4
    P2 -- one transaction --> D5
    P2 -- 201 order, pending --> U

    U -- cookie, order ID --> P3
    P3 -- validate session --> D2
    P3 -- query by ID AND user --> D3
    P3 -- read status --> D5
    P3 -- order + deliveryStatus --> U

    P4 -- claim due / expired leases --> D5
    P4 -- HTTPS: raw bytes + key ID,<br/>timestamp, HMAC --> P5
    P5 -- one transaction --> D6
    P5 -- one transaction --> D7
    P5 -- 204 / error code --> P4
    P4 -- finalize if lease matches --> D5
```

**Ownership rule:** sender processes touch only sender tables and receiver processes touch only receiver tables. The services share data only through the signed webhook. Each side uses its own database role.

### 8.3 Data flow by stage

| Stage | Data in | Validation | Data stored | Data out | Never leaves the boundary |
| --- | --- | --- | --- | --- | --- |
| **Login** | email, password, Origin | Origin, rate limit, schema, password hash check | `sessions`: token digest, user ID, idle and absolute expiry, created time | `__Host-session` cookie, user ID, CSRF token | password, password hash, raw token in DB or logs |
| **Create order** | cookie, CSRF token, Idempotency-Key, `sku`, `quantity` | Origin, session, CSRF, key format, body schema | `orders` row, `order_requests` receipt (normalized body, original response), `outbox` event (immutable bytes, status `pending`, attempts 0, due now) | 201 response | session token, CSRF token, user email (not in event) |
| **Read order** | cookie, order ID | session, ID format, owner predicate | session last-activity update | order fields + mapped `deliveryStatus` | other users' data, failure internals |
| **Dispatch** | due outbox row | lease claim with `SKIP LOCKED`, attempt count < 5 | `outbox`: attempts +1, lease token, lease expiry; then delivered / retry time / failed + category | HTTPS POST: raw event bytes, key ID, timestamp, signature | signing secret, DB credentials |
| **Receive** | raw bytes, auth headers | size ≤ 16 KiB, media type, key ID, timestamp ±5 min, HMAC (constant time), then JSON schema, type and version | `inbox` (producer ID, event ID, content digest), `notifications` (one per inbox row) | 204 or error status | raw body in logs, signature |
| **Logout** | cookie, CSRF token, Origin | Origin, CSRF | `sessions.revoked_at` set | 204, cookie cleared | n/a |

### 8.4 Event payload (`order.created` v1)

Serialized once when the order is created. Every retry sends these exact bytes.

```json
{
  "eventId": "6f1c2a9e-3b7d-4c55-9a8e-2d4f1b7c9e01",
  "type": "order.created",
  "version": 1,
  "occurredAt": "2026-12-21T10:15:30.000Z",
  "data": {
    "orderId": "b3e0d6a4-1f2c-4e8b-9c7d-5a6b8e9f0a12",
    "sku": "DEMO-SKU-1",
    "quantity": 2
  }
}
```

The event contains **no** user email, user ID, session data or tokens. Authentication travels in headers (key ID, timestamp, signature). Exact header names are fixed in the HLD during implementation.

### 8.5 Outbox delivery state machine

```mermaid
stateDiagram-v2
    [*] --> Pending: Order transaction commits
    Pending --> Leased: Worker claims (attempts + 1,<br/>new 30 s lease token)
    Leased --> Delivered: 2xx and lease token matches
    Leased --> Pending: Transient error (network, 408, 429, 5xx)<br/>and attempts < 5 → retry after backoff
    Leased --> Pending: Lease expired (worker crashed)<br/>→ reclaimable
    Leased --> Failed: Permanent error (other 4xx, redirect)
    Leased --> Failed: Transient error or expiry<br/>on 5th attempt
    Delivered --> [*]
    Failed --> [*]
```

A worker whose lease has been taken over cannot change the row: every finalize checks the lease token.

### 8.6 Receiver decision flow

```mermaid
flowchart TD
    In[POST /internal/webhooks/orders] --> S1{Body ≤ 16 KiB?}
    S1 -- No --> E413[413]
    S1 -- Yes --> S2{Content-Type JSON?}
    S2 -- No --> E415[415]
    S2 -- Yes --> S3{Key ID known, timestamp<br/>within ±5 min, HMAC valid?}
    S3 -- No --> E401[401]
    S3 -- Yes --> S4{Envelope parses and<br/>matches schema?}
    S4 -- No --> E400[400]
    S4 -- Yes --> S5{type = order.created<br/>and version = 1?}
    S5 -- No --> E422[422]
    S5 -- Yes --> S6{Event ID already in inbox?}
    S6 -- Same bytes --> OK204a[204 duplicate, no new rows]
    S6 -- Different bytes --> E409[409]
    S6 -- No --> T[Transaction: insert inbox + notification]
    T --> S7{Commit OK?}
    S7 -- No --> E503[503, nothing written]
    S7 -- Yes --> OK204[204]
```

### 8.7 Data dictionary (summary)

Full column design belongs in the HLD and migrations. This table lists the fields the product depends on.

| Entity | Owner | Key fields | Uniqueness / rule |
| --- | --- | --- | --- |
| `users` | Orders API | id, normalized email, password hash | unique email |
| `sessions` | Orders API | id, user_id, token digest, CSRF secret, created_at, last_activity_at, idle_expires_at, absolute_expires_at, revoked_at | unique token digest |
| `orders` | Orders API | id, user_id, sku, quantity, created_at | quantity 1–100 |
| `order_requests` | Orders API | user_id, idempotency key, normalized request, original response, order_id | unique (user_id, key) |
| `outbox` | Orders API / dispatcher | event_id, order_id, event bytes, status, attempts, next_attempt_at, lease_token, lease_expires_at, failure_category | unique event_id; one creation event per order |
| `inbox` | Receiver | producer_id, event_id, content digest or raw bytes, received_at | unique (producer_id, event_id) |
| `notifications` | Receiver | id, inbox reference, order_id, sku, quantity, created_at | unique inbox reference |

### 8.8 Data classification and retention

| Data | Class | Where it may appear | Proposed retention |
| --- | --- | --- | --- |
| Password | Secret | Request body only, in memory | Never stored |
| Password hash (Argon2id) | Secret | `users` | Life of the account |
| Session token | Secret | Cookie only. DB keeps a digest. | Until expiry or revocation, then cleaned up |
| CSRF token | Secret | Response body and request header | Bound to the session |
| Webhook signing key | Secret | Secret store or untracked env | Rotated with a previous/current overlap |
| Order (sku, quantity) | Internal, synthetic | Sender DB, event, receiver DB | Demo lifetime |
| Event and idempotency records, inbox | Internal | Sender and receiver DBs | 30 days. Never purge pending or leased jobs, or an inbox row while its notification exists. |
| Logs | Internal, redacted | Log output | 14 days (demo) |

---

## 9. Non-functional requirements

| Area | Requirement |
| --- | --- |
| Security | All controls in [Security and operations](SECURITY-AND-OPERATIONS.md): Argon2id, `__Host-` cookie (Secure, HttpOnly, SameSite=Lax), exact Origin check, CSRF synchronizer token, parameterized SQL, HMAC with constant-time compare, no wildcard CORS, fixed receiver allowlist, no redirects. |
| Reliability | At-least-once delivery with bounded retries: 5 claims max, 3 s timeout, 30 s lease, 2 s → 60 s backoff with jitter. No exactly-once claim. Receiver deduplicates its own effects. |
| Availability decoupling | Order creation succeeds while the receiver is down. Receiver downtime only delays delivery. |
| Limits | JSON body ≤ 16 KiB on both services. Idempotency key ≤ 128 characters. Quantity 1–100. |
| Performance | No latency target is agreed for the assignment. Record per-route p50/p95 during the demo and set targets from measurements. |
| Observability | Request and event IDs in all logs. Metrics and alerts as listed in FR-27 and [Security and operations](SECURITY-AND-OPERATIONS.md). Raw IDs are not used as metric labels. |
| Testability | Injected clock and deterministic jitter. Integration tests run against real, disposable PostgreSQL. |
| Privacy | Synthetic data only. No email or tokens in events, logs or metrics. |

## 10. Acceptance criteria

IDs are referenced by the [TTDD](TTDD.md) test cases.

| ID | Observable outcome | Flows | Requirements | Tests |
| --- | --- | --- | --- | --- |
| A1 | Valid demo credentials establish a fresh expiring session. Invalid credentials do not reveal whether the account exists. Missing, expired or revoked sessions cannot access protected endpoints. | UF-1, UF-5 | FR-1–FR-8 | TT-01, TT-02 |
| A2 | An authenticated user creates a valid order. The order and its outbox job commit together or neither is visible. A repeated request with the same user, key and normalized payload returns the original result. A changed payload with the same key returns 409. | UF-2 | FR-9–FR-13 | TT-03, TT-04 |
| A3 | Users can read their own orders, not another user's. Browser writes and session creation reject unapproved origins or invalid CSRF context. | UF-3, UF-4 | FR-4, FR-9, FR-14 | TT-05 |
| A4 | A healthy receiver records one notification for one authentic event. If the receiver is briefly down, delivery retries without blocking order creation. A replay or concurrent identical delivery does not duplicate the effect. | UF-6, §8.5, §8.6 | FR-15–FR-18, FR-21–FR-23 | TT-06, TT-07, TT-11 |
| A5 | Invalid, stale or unsupported events never change receiver data. Exhausted attempts become terminal and observable. Restarted workers reclaim abandoned leases safely. | UF-7, §8.5, §8.6 | FR-16, FR-18–FR-20, FR-24 | TT-07–TT-11 |
| A6 | The reviewer can run migrations, replay the demo with synthetic data, see automated acceptance and security results, and explain the main trade-offs. The release gate requires verification evidence and no unresolved high or critical findings. It does not promise zero vulnerabilities. | UF-6 | FR-25–FR-28 | TT-12 |

## 11. Edge cases and expected behavior

| Scenario | Expected behavior |
| --- | --- |
| Client times out and retries create with the same key | Original order returned. No second order or event. |
| Two tabs submit the same key at the same moment | One order. Both receive the same result. |
| Same key reused for a different order body | 409. Nothing created. |
| Database fails while writing the outbox row | Whole transaction rolls back. No orphan order, no orphan event. |
| Dispatcher crashes after claiming, before sending | Lease expires after 30 s. Another worker reclaims. |
| Receiver commits but its 204 is lost | Dispatcher retries the same bytes. Receiver returns 204 as a duplicate. Notification count stays 1. |
| Old worker resumes after its lease was taken over | Its finalize is ignored because the lease token does not match. |
| Receiver returns a redirect | Not followed. Treated as a permanent failure. |
| Receiver sends `Retry-After: 99999` or garbage | Delay stays within the 60 s cap. Invalid values are ignored. |
| Attacker replays a captured webhook 10 minutes later | 401, outside the ±5 minute window. |
| Same event ID with altered bytes and a valid signature | 409. Existing notification unchanged. |
| Signing key rotation | Previous key accepted only during the overlap window, then rejected. |
| User logs out while a create request is in flight | Requests authorized before revocation committed may complete. Every request after it gets 401. |
| Session hits 8 h while the user is active | 401. User must log in again. |

## 12. Dependencies and risks

| Risk | Mitigation |
| --- | --- |
| Interviewer expects Kafka or a specific template | Open questions in section 4. Outbox design carries over to Kafka. |
| Clock skew between services breaks the ±5 minute window | Synchronized UTC clocks. Alert on 401 spikes. |
| Queue grows during a long receiver outage | Oldest-due-age alert. Bounded attempts. Terminal state after 5 claims. |
| `failed` misread as "never processed" | Documented in UF-7 and the operator runbook. |
| Demo shortcuts weaken security | Use approved loopback HTTPS. Never relax production cookie or Origin settings. |

## 13. Release and approval

- Each acceptance criterion needs recorded passing evidence (see [TTDD](TTDD.md) section 3).
- No unresolved high or critical security findings. Lower risks have a named owner and a decision.
- Implementation has been approved and completed for the assignment scope. Production deployment and submission remain separate decisions.

## Database defense in depth
Migration 005 validates DTO shape and cross-record order/event consistency below the HTTP validation boundary. No production migration was executed.
