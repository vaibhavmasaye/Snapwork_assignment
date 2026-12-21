# PRD: Session-based order API and reliable webhook delivery

**Review state:** Proposed on 21 December 2026. Based on the assignment as relayed by Vaibhav, not a verbatim employer specification.

## Problem and users

Show that a browser user can authenticate, create an order, and view only their own data, and that an independent service can consume the creation event even if it is briefly unavailable. The use case is a synthetic order demo: no payment, external notification or customer data. The evaluator should be able to trace a single order and distinguish an accepted order from a delivered notification.

## Scope

- Browser-facing REST service: login, current session, logout, order creation, order lookup.
- Private service-to-service receiver for one versioned event, `order.created`.
- PostgreSQL for users, sessions, orders, idempotency receipts, outbound jobs and inbound effects. Use migrations, separate database roles and documented ownership.
- Reliable asynchronous delivery: atomic order/outbox commit, bounded retries, crash recovery, receiver deduplication and an inspectable terminal state.
- Clean boundaries between transport, domain, storage and delivery. Validate inputs at boundaries. Provide local setup, automated tests, a diagram-led walkthrough and operational instructions in the implementation phase.

## Non-goals

No UI, public signup, password reset, payments, Kafka broker, user-configured targets, external emails, multi-tenant admin console, managed deployment or automatic replay of terminal failures. Demo uses pre-provisioned synthetic users. No guaranteed global ordering or exactly-once delivery.

## Acceptance criteria

| ID | Observable outcome |
| --- | --- |
| A1 | Valid demo credentials establish a fresh expiring session. Invalid credentials do not leak whether the account exists. Missing, expired or revoked sessions cannot access protected endpoints. |
| A2 | An authenticated user creates a valid order. The order and its outbox job commit together or neither is visible. A repeated request with the same user, key and normalized payload returns the original result; changed payload with the same key returns conflict. |
| A3 | Users can read their own orders, not another user's. Browser writes and session creation reject unapproved origins or invalid anti-CSRF context where applicable. |
| A4 | A healthy receiver records one notification record for one authentic event. If the receiver is briefly down, delivery retries without blocking order creation. A wire replay or concurrent identical delivery does not duplicate the effect. |
| A5 | Invalid, stale or unsupported events never change recipient data. Exhausted attempts become terminal and observable; restarted workers reclaim abandoned leases safely. |
| A6 | Reviewer can run migrations, replay the demo with synthetic data, see the automated acceptance/security outcomes, and explain the main trade-offs. The release gate requires verification evidence and no unresolved high/critical findings; it does not promise zero vulnerabilities. |

## Approval and open questions

Is the interviewer's **TTDD** a specific deliverable or template? Does the interviewer require a particular framework, schema, or Kafka as well as webhooks? Until corrected, recommend the scoped demo in the HLD. No coding, scaffolding, installation, CI or deployment until the design and implementation plan are reviewed and explicitly approved.
