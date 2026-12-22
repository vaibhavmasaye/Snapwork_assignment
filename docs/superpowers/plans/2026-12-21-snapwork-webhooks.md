# Snapwork Webhook Assignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking. **Do not execute before explicit design approval.**

**Goal:** Build a small session-based order API with reliable, authenticated HTTP delivery to a separate receiver.

**Architecture:** Orders service, dispatcher and independent receiver with PostgreSQL-owned sender and receiver schemas. Atomic outbox and authenticated, idempotent receiving. Detailed contracts in the [HLD](../specs/2026-12-21-snapwork-webhooks-design.md).

**Tech Stack:** Node.js LTS, strict TypeScript, Express, PostgreSQL and automated test runner; versions selected/pinned only during implementation.

**Spec:** [PRD](../../PRD.md), [HLD](../specs/2026-12-21-snapwork-webhooks-design.md), [security and operations](../../SECURITY-AND-OPERATIONS.md).

## Global constraints

No coding before approval. No Kafka, external notifications, or arbitrary destinations in v1. JSON limit 16 KiB. Sessions: 30-minute idle and 8-hour absolute lifetime. Webhook freshness: ±5 minutes. Dispatch: 3-second timeouts, 30-second lease, max 5 claims, 2-second initial backoff capped at 60 seconds. Do not weaken production security for demo. Use synthetic fixtures and disposable real PostgreSQL for integration checks.

## Review focus

- Simultaneous duplicate order requests and changed payload under a reused key (task 2).
- Lost receiver response after a committed notification and concurrent duplicate attempts (tasks 3–4).
- Stale lease owner writing after a takeover and final attempt expiring (task 4).
- Logout or expiry with concurrent validation, cross-user access and unjustified origin (tasks 1–2).
- Forged/replayed request, duplicate headers, key rotation and unapproved egress (tasks 3–4).

## Ordered red–green–refactor tasks

Each task: add the named failing tests; run and record expected failure; implement only the agreed contracts; rerun task and prior suites; refactor and commit only that task. Proposed file paths are a map for future work, not files to create during documentation.

### 1. Session boundary and database foundation (A1, A3)

**Files:** `db/migrations/`, `apps/orders/session.ts`, `apps/orders/session-routes.ts`, `tests/integration/session.test.ts`.

**Interface:** Session validation returns authenticated user ID and CSRF context, or unauthorized; never trusts incoming user IDs. Routes match HLD.
- [ ] Tests: missing, incorrect and valid credentials; wrong/missing Origin; rate limit; rotate a preexisting cookie; cookie flags/no-store; token not stored raw; absolute/idle expiry; failed DB; revoke and race with authenticated write. Assert revocation blocks decisions linearized after its commit; document requests already authorized before logout.
- [ ] Implement migrations, config validation, authentication and route boundaries. Establish isolated DB roles and fixture provisioning.
- [ ] Verify real-DB tests and check redacted logs; commit.

### 2. Orders and atomic outbox (A2, A3)

**Files:** `apps/orders/order-routes.ts`, `apps/orders/order-service.ts`, `packages/contracts/order-created.ts`, `tests/integration/orders.test.ts`.

**Interface:** Order creation consumes user ID, validated SKU/quantity and idempotency key; returns original or new result or conflict, never waits for the receiver.
- [ ] Tests: missing key; bounds and extra fields; CSRF rejection; different owner gets 404; concurrent same key yields one order/event; same key/different body gives 409; same key/different user is independent; forced write failure rolls back order, receipt and outbox.
- [ ] Implement contracts, parameterized transactions, unique keys and sanitized errors. Commit once verified.

### 3. Authenticated, idempotent receiver (A4, A5)

**Files:** `apps/receiver/webhook-route.ts`, `apps/receiver/inbox-store.ts`, `packages/contracts/webhook-auth.ts`, `tests/integration/receiver.test.ts`.

**Interface:** Receiver accepts authenticated raw bytes conforming to the HLD envelope; persists an inbox row plus one local notification transactionally.
- [ ] Tests: valid current and overlapping previous keys; reject unknown key, invalid signature, stale/future timestamp, duplicate headers, oversized body, wrong media/type/version; assert zero side effects for rejected requests; concurrent exact duplicate gives one effect, changed authenticated event with reused ID gives conflict; transaction failure never returns 204.
- [ ] Implement raw verification and bounded parsing, then receiver transaction. Verify and commit.

### 4. Durable dispatch (A4, A5)

**Files:** `apps/dispatcher/worker.ts`, `apps/dispatcher/outbox-store.ts`, `apps/dispatcher/http-delivery.ts`, `tests/integration/dispatcher.test.ts`.

**Interface:** Claim returns event bytes and lease token; worker finalization is conditional on that token. Delivery uses only the deployment-owned receiver endpoint.
- [ ] Tests: two workers don't simultaneously claim one live lease; recovery after crash; stale completion ignored; response lost after receiver commit; transient retries and bounded Retry-After; redirects denied; terminal auth/schema error and exhausted claims stop; no network on rejected config.
- [ ] Implement claim/lease, stable bytes with fresh authentication, timeout and retry classification, durable failed state and metrics. Verify and commit.

### 5. Review and reproducible demo (A6)

**Files:** `tests/e2e/workflow.test.ts`, `.github/workflows/ci.yml`, future runbook and setup files; update the README only once runnable.
- [ ] Tests/demo: login, create, read own order, deny second user, stop receiver, observe retry, start receiver, verify one notification even after duplicate, logout, verify access denied. Repeat migration on a fresh DB and verify rollback/restore procedure separately.
- [ ] Set up lint/typecheck, unit, integration and E2E checks, dependency and secret scans. Prepare synthetic demo and five-minute explanation. Document exact run commands only once tested.
- [ ] Check all PRD criteria and security controls against evidence. No unresolved high/critical findings; report residual risks. Do not deploy or submit to interviewer without separate authorization.

## Design review checkpoint

Confirm the event example, framework constraints and meaning of TTDD. Until approved, all boxes stay unchecked. This plan does not claim test cases have run or controls are implemented.

Historical plan: see README and VERIFICATION.md for current implementation status and actual execution results.
