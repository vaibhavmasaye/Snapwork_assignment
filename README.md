# Snapwork backend assignment

**Status: design review only.** This repository contains documentation, not an implementation. No services, migrations, tests, or deployment have been created here. Do not start implementation until Vaibhav reviews and explicitly approves the design and plan.

| Document | What to review |
| --- | --- |
| [PRD](docs/PRD.md) | Scope, assumptions, developer journey, and acceptance criteria |
| [HLD and service contracts](docs/superpowers/specs/2026-12-21-snapwork-webhooks-design.md) | Diagrams, REST/session contracts, database ownership, dispatch, and failure modes |
| [Security and operations](docs/SECURITY-AND-OPERATIONS.md) | Trust boundaries, controls, logging, retention, and release gates |
| [Implementation and TDD plan](docs/superpowers/plans/2026-12-21-snapwork-webhooks.md) | Ordered red–green–refactor tasks, test matrix, and demo checklist |

Working assumptions to confirm before coding: use `order.created` as the demonstration event, use two Node.js services and PostgreSQL, and implement HTTP webhooks rather than Kafka for v1. The interviewer’s exact meaning of **TTDD** is not confirmed. The HLD includes detailed contracts, and the plan includes TDD; neither is presented as the employer’s official template.
