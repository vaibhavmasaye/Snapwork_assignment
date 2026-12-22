# TTDD: Technical Design and Test Design

**Assignment:** Snapwork session-based order API + reliable HTTP webhook  
**Status:** Core implementation and regression tests exist; fresh full-suite CI evidence is required.  
**Terminology:** “TTDD” is used here as a working label for this combined document. It is not an assertion about the interviewer's expansion or template.

## 1. What this document proves

The [PRD](PRD.md) explains what to build. The [HLD](superpowers/specs/2026-12-21-snapwork-webhooks-design.md) defines components and contracts. This document translates the risky interactions into testable invariants, so a reviewer can trace each requirement to a specific setup, action and expected result. [Security and operations](SECURITY-AND-OPERATIONS.md) sets the deployment controls; the [implementation plan](superpowers/plans/2026-12-21-snapwork-webhooks.md) defines execution order.

## 2. Technical design decisions

| Decision | Boundary and invariant |
| --- | --- |
| Auth and authorization | Orders API checks a server-owned expiring/revocable session and applies authorization in its storage query. Browser writes require the correct Origin and, for authenticated actions, a valid CSRF token. Webhook authentication is separate from browser sessions. |
| Create order | One sender transaction commits or rolls back the order, request receipt and immutable outbox event together. The request receipt is scoped to user + idempotency key. Identical validated input returns the original result. Reusing the same key with different input yields 409. |
| Dispatch reliably | Lease in a short PostgreSQL transaction; send outside it. One valid lease owner may finalize. Retry transient failures only, with bounded backoff and five claims max. A terminal delivery status does not prove the receiver never processed the event. |
| Accept an event | Verify authenticity and freshness before parsing into a business action. Receiver writes an inbox receipt and one notification in the same transaction. Send 204 after durable commit, including exact duplicates. Same authenticated event ID with changed bytes is a conflict, not an update. |
| Keep delivery local to this scope | Fixed private HTTPS receiver, no redirect following, no arbitrary URL input, no Kafka, no external notification side effect. Return request and event IDs in logs, never credentials, cookies or raw bodies. |

**Lifecycle:** Browser logs in → order API commits order + outbox → worker claims and sends → receiver commits receipt + notification → worker records delivery. A sender timeout after receiver commit causes a retry, not another notification.

## 3. Test design and release traceability

| ID | PRD | Level | Setup and action | Pass condition |
| --- | --- | --- | --- | --- |
| TT-01 | A1 | Integration | Log in as synthetic user A, supplying an existing stale cookie. Repeat with incorrect credentials or unknown account. | Fresh token only on valid credentials; secure cookie attributes are present; DB holds no raw token; failures are generic 401 and set no session. |
| TT-02 | A1 | Integration | Using a controlled clock, reach exactly 30 minutes idle or 8 hours absolute. Repeat with a revoked token after logout commits. | All expired or revoked tokens return 401 and create no order. Activity can extend idle time but cannot extend the absolute deadline. |
| TT-03 | A2 | Integration | Force the sender transaction to fail when inserting the outbox job. | Transaction leaves zero new orders, receipts or jobs. Client receives a sanitized failure, not a success. |
| TT-04 | A2 | Integration | Make concurrent create requests with the same user/key and validated payload. Then change the payload; repeat with user B. | Exact repeats yield the original order and only one event. Changed payload gives 409. A different user has an independent key scope. |
| TT-05 | A3 | Integration | User B fetches user A's order. Attempt a write using a missing/unapproved origin or invalid CSRF token. | Non-owner receives 404. Unapproved writes receive 403, with no order or session-data mutation. |
| TT-06 | A4 | E2E | Create an order while the receiver is down; restore it before retry cutoff. Lose the first successful response once. | Create returns pending without awaiting receiver. Same event ID and bytes are retried. One inbox receipt and one notification exist, and the sender eventually records delivered. |
| TT-07 | A4/A5 | Integration | Send concurrent authenticated duplicate deliveries; then repeat the same event ID with changed bytes and valid authentication. | Duplicates acknowledge only after a committed receipt. Changed bytes return 409. The notification count remains one. |
| TT-08 | A5 | Integration | Exercise malformed headers, invalid/stale authentication, unsupported version, wrong media type and oversize. Rotate a key during a controlled overlap, then retire it. | Invalid/stale requests return 401; malformed envelope, unsupported version, wrong media and oversized body follow HLD status codes. No business writes for rejected inputs. Previous key works only during overlap. |
| TT-09 | A5 | Integration | Pause worker A after claim. Let the 30-second lease expire; worker B reclaims, then A attempts a late finalize. Also expire a job's fifth claim. | B's lease controls finalization. A cannot overwrite it. Expired final attempt becomes terminal, without sixth claim. |
| TT-10 | A5 | Unit + integration | Inject timeout, 408, 429, 503, redirect and permanent 4xx. Supply malformed or excessive Retry-After. | Transient cases retry within HLD limits. Redirects are never followed. Permanent failures stop. Bad retry values do not produce an unbounded delay. |
| TT-11 | A4/A5 | Integration | Force receiver transaction failure before commit. Repeat after DB recovery. | Failed attempt does not return 204 and leaves neither receipt nor notification; successful repeat creates exactly one of each. |
| TT-12 | A6 | E2E + review | Start from a disposable real PostgreSQL instance, apply migrations, run demo and test pipeline, inspect roles and logs. | Reproducible run, isolation verified, logs redacted, CI results recorded, and no unresolved high/critical findings. Not a guarantee of zero defects. |

### Fixtures and execution notes

- Two synthetic users, one valid SKU and one fixed event fixture. Run DB integration tests against real PostgreSQL with isolated schemas or databases per test worker; no production data or infrastructure.
- Use an injected clock and deterministic jitter source for expiry, scheduling and failure assertions. Avoid sleeps. Use a controlled receiver or transport double to simulate connection failure and a lost response after commit.
- Start each implementation task with the relevant failing TT case; confirm it fails for the intended reason. Implement the minimum behavior, rerun until green, refactor, rerun the related suite, and save the output with the commit.
- For each case capture **ID, commit, environment, input/setup, actual result, pass/fail, evidence link, and issue/residual risk if applicable**. Never include secrets or raw session state in evidence.

## 4. Review gate

The test files below implement the traceability matrix; actual pass/fail must come from the current commit's CI or local run. Before any release, each PRD criterion must have recorded passing evidence, and there must be no unresolved high/critical findings. Any lower risk needs a documented owner and decision. Do not claim production release or submit without Vaibhav's go-ahead.

## 5. Implemented evidence map

| Case | Test file |
| --- | --- |
| TT-01–02 | `tests/integration/session.test.ts` |
| TT-03–05 | `tests/integration/orders.test.ts` |
| TT-06 | `tests/e2e/workflow.test.ts` |
| TT-07–08, TT-11 | `tests/integration/receiver.test.ts` |
| TT-09–10 | `tests/integration/dispatcher.test.ts`, `tests/unit/retry.test.ts` |
| TT-12 | `tests/integration/roles.test.ts`, `tests/unit/database-safety.test.ts`, CI |
| Hardening | `tests/unit/config.test.ts`, readiness and source-limit integration cases |

See [verification record](VERIFICATION.md). Test presence does not imply execution or a passing current build.

## TT-13: Database DTO integrity
Direct service-role writes test wrong ownership, extra fields, mismatched order/event data and invalid notification SKU. See tests/integration/dto-integrity.test.ts and migration 005; CI execution pending.
