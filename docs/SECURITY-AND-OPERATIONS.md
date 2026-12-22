# Security and operations design

**Implemented controls and remaining production gates, not a security certification.** Source, tests and deployment assumptions are in this repository; see [verification](VERIFICATION.md).

| Boundary or risk | Required control and evidence |
| --- | --- |
| Credential theft, enumeration, brute force | Use an established Argon2id implementation with reviewed costs and unique salts; no plaintext secrets or demo credentials in commits. Generic failures and comparable work for unknown users; distributed/shared rate limits for attempts per account and source, bounded request concurrency. Use trusted proxy configuration, not arbitrary forwarded headers. |
| Session fixation, theft, expiry | Generate a fresh opaque token using the platform CSPRNG; persist only its digest. HTTPS only, `__Host-session` cookie with Secure, HttpOnly, SameSite=Lax, Path=/, no Domain. Use approved loopback HTTPS for test/demo rather than weakening production settings. Idle 30 minutes, absolute 8 hours; expiry/revocation fail closed; no token in logs, error responses, URLs or browser storage. Revoke on logout and when credentials change. |
| CSRF, wrong origin, information disclosure | Same-origin by default, no wildcard CORS. Require exact configured Origin for login and state-changing browser requests, and a session-bound synchronizer CSRF token on protected writes, distinct from the session token. Never log the CSRF value. Explicitly reject requests missing required Origin. No-store on sensitive responses. No cross-user IDs accepted as authorization input. |
| SQL/input safety | Parameterized SQL, validated route IDs and body schema, bounded payload and header sizes, route/IP/user limits as applicable, server-side owner predicate and least-privilege schema grants. Separate migration identity. Assert results with non-owner sessions and both service DB roles. |
| Fake, replayed or misrouted webhooks | Use standard HMAC verification over exact raw received bytes and timestamp, compare in constant time after fixed-length validation; accept only current or explicitly overlapping previous key ID. Timestamp window ±5 minutes, stable dedupe key created only after authenticity, no duplicated auth headers, strict JSON/type/version. Fail closed for invalid configuration or keys. |
| Outbound destination and retries | No configurable per-user URL. Fixed deployment-owned HTTPS receiver allowlist; deny redirects, restrict egress to intended receiver, set connect/total timeouts and bounded concurrency. Protect DB and receiver from public access. Clear terminal categories and a queue-age alert; no unbounded retries or public replay. |
| Secret rotation and logs | Store keys, database credentials and demo user credentials in secret store or untracked demo env. Verify previous/current overlap for a controlled window while in-flight requests complete, then retire the previous key. Structured logs include request/event ID, service, outcome, duration, attempt and key ID only where useful; no bodies, passwords, cookies, auth headers or full URLs with secrets. |
| Dependency, CI and deployment trust | Lock dependencies, use reproducible installs, review dependency and secret scan output; least-privilege CI token, no secrets available to untrusted PRs. Review production TLS, network policies, DB backups, restore and forward-compatible migration steps. |

## Operational checks

- Metrics sources: JSON HTTP request logs include route, status, duration and receiver outcome; dispatcher logs include attempt, outcome and duration. Queue summaries report due work, oldest due age and terminal failures every minute. Aggregate in a log collector by service/route/status/result (never raw event IDs as metric labels). A queue_alert warning is emitted when due age exceeds 300 seconds or failures exist. A deployed collector, dashboard and paging integration are still operational prerequisites.
- Suggested initial alerts: oldest due event >5 minutes or terminal failures >0 over 10 minutes; tune from measured traffic. Queue recovery uses lease expiry, not manual DB editing. Investigate terminal failure by event ID, compare verified receiver receipt, and document any manual re-drive approval before designing re-drive tooling.
- Proposed retention: session cleanup after expiration/revocation; 30-day delivery/idempotency/inbox records and 14-day demo logs, reviewed before real data. Never purge pending/leased jobs or purge the dedupe record while the associated notification survives. This v1 cleans expired sessions and rate-limit counters only; an outbox/inbox purge and controlled re-drive require a separately reviewed retention policy. After retention, any replay procedure requires an explicit new design; do not treat an old event as safe to redrive.
- Before release: review all trust boundaries, run tests in a real disposable PostgreSQL DB, verify access controls/secrets/rotation and restore, confirm no unresolved high/critical security findings, and record accepted lower risks and owners. A docs review cannot guarantee zero security holes. A laptop demo is not a production deployment.

## References

- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- [GitHub webhook delivery verification guidance](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
- [PostgreSQL SELECT / SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html)

## Runtime and test isolation

- Runtime URLs must use the correct service role; no owner fallback. Remote PostgreSQL uses certificate verification, and explicitly disabled TLS is only accepted on numeric loopback in nonproduction with an opt-in.
- The test database must be local, dedicated, explicitly confirmed and marked disposable; the live identity is checked before migration and every fixture reset. The demo has a separate database and port.
- Readiness verifies all four required migration records. HTTP servers bind loopback by default, unless explicitly configured. Production ingress must enforce HTTPS and prevent public access to private receiver and health routes.
- Use a shared secrets manager and per-service environment in production. Local example credentials are synthetic and cannot be used for deployment.

Migration 005 adds database DTO and cross-record integrity constraints; readiness now checks all five migrations. Application authorization is still required.
