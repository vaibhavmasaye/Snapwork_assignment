# Security and operations design

**Design controls, not audit results.** No software has been implemented or security-tested in this repository.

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

- Metrics: response errors and latency per route, queue backlog and age, retries, terminal failures and duplicate acknowledgements; do not use raw order or event IDs as metric labels.
- Suggested initial alerts: oldest due event >5 minutes or terminal failures >0 over 10 minutes; tune from measured traffic. Queue recovery uses lease expiry, not manual DB editing. Investigate terminal failure by event ID, compare verified receiver receipt, and document any manual re-drive approval before designing re-drive tooling.
- Proposed retention: session cleanup after expiration/revocation; 30-day delivery/idempotency/inbox records and 14-day demo logs, reviewed before real data. Never purge pending/leased jobs or purge the dedupe record while the associated notification survives. After retention, any replay procedure requires an explicit new design; do not treat an old event as safe to redrive.
- Before release: review all trust boundaries, run tests in a real disposable PostgreSQL DB, verify access controls/secrets/rotation and restore, confirm no unresolved high/critical security findings, and record accepted lower risks and owners. A docs review cannot guarantee zero security holes. A laptop demo is not a production deployment.

## References

- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- [GitHub webhook delivery verification guidance](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
- [PostgreSQL SELECT / SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html)
