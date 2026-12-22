# Snapwork backend assignment

A session-based Orders REST API, transactional PostgreSQL outbox, independent webhook dispatcher and idempotent receiver. This demonstrates service-to-service communication with HTTP webhooks; Kafka is discussed as an architecture alternative, not required for v1.

**Status:** core implementation is committed; the submission-hardening changes add safe local setup, negative tests and CI. Check the [verification record](docs/VERIFICATION.md) and the latest Actions run for actual execution results. Read [code walkthrough](docs/CODE-WALKTHROUGH.md) for the request flow.

## Run the local demo (no Neon account required)

Requirements: Node.js 24+, Docker with Compose v2. From a clean checkout:

```sh
npm ci
cp .env.example .env.app
cp .env.local.example .env.local
# Generate fresh secrets and replace the placeholders in the ignored .env.app.
node -e "const fs=require('node:fs'),c=require('node:crypto');let s=fs.readFileSync('.env.app','utf8');s=s.replace('REPLACE_WITH_RANDOM_SECRET',c.randomBytes(32).toString('hex')).replace('REPLACE_WITH_BASE64_SECRET',c.randomBytes(32).toString('base64'));fs.writeFileSync('.env.app',s,{mode:0o600})"
docker compose up -d --wait postgres-demo
npm run build
npm run db:migrate
npm run db:seed
```

Start each in its own terminal:

```sh
npm run start:orders
npm run start:receiver
npm run start:dispatcher
```

Then run `npm run demo` in a fourth terminal. It exercises login, create, idempotent replay, mismatched-key conflict, CSRF rejection, delivery and logout. The demo uses a manually forwarded secure cookie in a local HTTP client, not browser production security. End-to-end tests also cover receiver outage, lost response and cross-user access.

## Run checks

```sh
npm run build
npm run typecheck
npm run test:unit
cp .env.test.example .env.test
docker compose up -d --wait postgres-test
npm test
npm audit --omit=dev --audit-level=high
docker compose stop postgres-test
```

The full suite creates fixtures and truncates tables **only** in the isolated local test database, port 55432, with an explicit disposable marker verified before migration and reset. Never point it at a production database. The local demo uses port 55433 and a separate database. No real customer data or cloud credentials are required. GitHub Actions uses the same disposable setup, build, typecheck, unit/full tests and dependency audit.

## Optional Neon deployment configuration

The original Neon path remains supported for runtime: provision the database and roles using `neon init`, `npm run db:migrate` (owner in .env.local), and `npx tsx scripts/enable-role-login.ts <branch> .env.app --pooled`. Configure **each** runtime service separately with its role URL and necessary keys; no owner URL fallback. Keep migration credentials out of runtime environments. Use HTTPS behind a trusted ingress, `NODE_ENV=production`, no insecure loopback flags, and restrict ingress, receiver and health endpoints to their intended audience. HTTP services bind to loopback by default; use `HTTP_BIND_HOST` only behind an explicit network boundary. See [security and operations](docs/SECURITY-AND-OPERATIONS.md). Do not run the destructive tests against Neon.

## Documents

| Document | Purpose |
| --- | --- |
| [Code walkthrough](docs/CODE-WALKTHROUGH.md) | Architecture, request journeys, trade-offs and interview Q&A |
| [PRD](docs/PRD.md) | Requirements, flows and acceptance criteria |
| [HLD](docs/superpowers/specs/2026-12-21-snapwork-webhooks-design.md) | System diagrams, HTTP contracts and failure model |
| [TTDD](docs/TTDD.md) | Technical and test design, requirements traceability |
| [Security and operations](docs/SECURITY-AND-OPERATIONS.md) | Trust boundaries, safeguards and production gates |
| [Implementation plan](docs/superpowers/plans/2026-12-21-snapwork-webhooks.md) | Original TDD plan and review scope |
| [Verification record](docs/VERIFICATION.md) | Evidence, outstanding checks and known limitations |

Working assumptions: synthetic orders, two service domains plus sender dispatcher, PostgreSQL, and HTTP webhooks. The exact interviewer expansion/template of TTDD is unconfirmed; this repo uses Technical Design + Test Design. This is a production-oriented assignment, not a claim of an audited production deployment.
