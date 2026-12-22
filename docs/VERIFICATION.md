# Verification and release evidence

## Current evidence

The original implementation report (21 Dec 2026) records 204/204 passing tests, build and typecheck, and a synthetic order demo. That report is historical; it is not CI evidence for this hardening branch.

The hardening review reproduced three issues in the original commit: remote TLS could be disabled, missing sslmode was not forced to verify-full, and a test URL could target a remote database. The new regression suite covers those cases, service role URLs, disposable database identity, migration readiness, source rate-limit isolation and queue due-age reporting. See TTDD for traceability.

## Required release checks

- `npm ci`, build and typecheck.
- `npm run test:unit` and full `npm test` using the disposable Docker database.
- `npm run demo` against the separate local demo.
- Production dependency audit and secret/security review. Never publish live secrets.
- Record actual CI link/result, and resolve high/critical findings before declaring production readiness.

## Residual limits

This is a backend assignment: no UI, no Kafka, no guaranteed exactly-once delivery, no indefinite retries or operator replay endpoint. Bounded retry can end in failed even after a receiver committed but its acknowledgement was lost. Logs, queue warnings and health endpoints are implemented, but external alert routing, TLS ingress, backups/restore exercises, load testing and production retention/re-drive remain deployment work.

Three original checks failed before and passed after the change; 12 additional TLS/test-safety assertions and 3 service-role URL assertions passed. Full npm build, typecheck and Vitest were blocked by failed dependency downloads; the disposable database migration and TT-13 tests require CI. No production database was accessed.
