# Snapwork backend assignment

**Status: implemented and tested.** All five tasks of the [implementation plan](docs/superpowers/plans/2026-12-21-snapwork-webhooks.md) are built:
- the session-based Orders API
- the transactional outbox
- the webhook dispatcher with retries
- the de-duplicating receiver
- least-privilege database roles

The database is PostgreSQL on Neon. **New to the code? Start with the [code walkthrough](docs/CODE-WALKTHROUGH.md).**

## Run locally

Requires Node.js 24+ and a linked Neon project (`neon init`, which writes `.neon` and `.env.local`).

1. `npm install`
2. Create `.env.app` (git-ignored) with:
   - `ALLOWED_ORIGIN`, `CSRF_SECRET` (32+ characters), `PORT`
   - `DEMO_USER_A_EMAIL` / `DEMO_USER_A_PASSWORD` / `DEMO_USER_B_EMAIL` / `DEMO_USER_B_PASSWORD`
   - `WEBHOOK_KEY_ID` and `WEBHOOK_KEY` (base64 of 32+ random bytes)
   - `RECEIVER_PORT`, `RECEIVER_URL`; for a local demo only, add `ALLOW_INSECURE_LOOPBACK_RECEIVER=true` to permit `http://127.0.0.1`
3. `npm run build`
4. `npm run db:migrate` applies the SQL migrations over the direct (unpooled) connection.
5. `npx tsx scripts/enable-role-login.ts <branch> .env.app --pooled` enables login for the `orders_app` and `receiver_app` roles. It writes `ORDERS_DATABASE_URL` and `RECEIVER_DATABASE_URL` and never prints passwords.
6. `npm run db:seed` creates the demo users.
7. Start the three processes, each in its own terminal:
   - `npm run start:orders` (port 3000)
   - `npm run start:receiver` (port 3001)
   - `npm run start:dispatcher`

### Tests

Tests run against a separate, disposable Neon branch, never production. Put these in `.env.test`:
- `TEST_DATABASE_URL` (owner)
- `TEST_ORDERS_DATABASE_URL` and `TEST_RECEIVER_DATABASE_URL` (use `enable-role-login.ts <test-branch> .env.test --prefix TEST_`)

Then run `npm test`. `npm run typecheck` checks app and test code.

## Documents

| Document | What to review |
| --- | --- |
| [Code walkthrough](docs/CODE-WALKTHROUGH.md) | Request journeys step by step, file map, interview Q&A, known limits |
| [PRD](docs/PRD.md) | Goals, actors, functional requirements, user flows, data flows, and acceptance criteria |
| [HLD and service contracts](docs/superpowers/specs/2026-12-21-snapwork-webhooks-design.md) | Diagrams, REST/session contracts, database ownership, dispatch, and failure modes |
| [Security and operations](docs/SECURITY-AND-OPERATIONS.md) | Trust boundaries, controls, logging, retention, and release gates |
| [TTDD: Technical Design and Test Design](docs/TTDD.md) | Design invariants, test cases mapped to requirements, and release evidence |
| [Implementation and TDD plan](docs/superpowers/plans/2026-12-21-snapwork-webhooks.md) | Ordered red–green–refactor tasks, test matrix, and demo checklist |

Working assumptions: use `order.created` as the demonstration event, use two Node.js services and PostgreSQL, and implement HTTP webhooks rather than Kafka for v1. The interviewer’s exact meaning of **TTDD** is not confirmed. The combined TTDD is our working format, not the employer’s confirmed template.
