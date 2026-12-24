# CLAUDE.md — nivida-backend

Read this first in every session. It tells you what this repo is, where the design lives and the rules the code must follow. If something here and the docs disagree, the docs in `docs/` win; tell the developer and update this file.

## ⚠️ ALWAYS UPDATE THE DOCS WITH EVERY CHANGE

**THIS IS THE MOST IMPORTANT RULE IN THIS REPO.**

**WHENEVER YOU CHANGE ANYTHING — CODE, AN ENDPOINT, A FIELD, A TABLE, AN ERROR CODE, A METRIC, A DEPENDENCY, A FLOW OR A FOLDER — UPDATE THE MATCHING FILE IN `docs/` IN THE SAME PULL REQUEST.**

- **The docs must always describe the code as it is now.** A PR that changes behaviour without changing the docs is not finished.
- **If you are not sure which doc to change, search `docs/` for the name you changed and fix every place.**
- **Mermaid diagrams are docs too: update them when the flow changes.**
- **Say in the PR description which docs you updated.**

## What Nivida is

Nivida collects government tenders from portals (uktenders, CPPP, GeM and others), reads the tender and its documents with AI, matches each tender to the businesses it fits, and alerts those users on WhatsApp and email. Users give feedback (Relevant / Not relevant) and the ranking learns from it.

This repo is the **backend only**. The web app is a separate repo, `nivida-frontend`, and talks to this backend only through the REST API under `/api/v1`.

## Read before you write code

| Doc | Read it for |
| --- | --- |
| `docs/architecture.md` | Root document: the whole system at a high level (modules, events, data model, scaling, NFRs) |
| `docs/backend-lld.md` | How this repo is built: folder structure, layers, queue interface, REST API summary, testing, phases |
| `docs/modules/collector.md` | Collector: sources, plugins, bot detection and bypass, change detection |
| `docs/modules/processor.md` | Processor: pipeline, AI reading, protected documents, amendments, tender state machine |
| `docs/modules/matcher.md` | Matcher: onboarding, embedding matching, scoring, feedback loop |
| `docs/modules/notifier.md` | Notifier: channel plugins, alert retries, dead letters |
| `docs/modules/accounts.md` | Accounts: OTP login, session, profile, alert channels |
| `docs/api-contracts.md` | Exact request, response, status codes and error messages of every endpoint |
| `docs/metrics-and-alerts.md` | Every Prometheus metric and alert rule |
| `docs/duplicate-detection.md` | Duplicate detection (discovery, not final) |
| `docs/coding-guidelines.md` | How to write code in this repo |

Diagrams in the docs are Mermaid blocks inside the Markdown, so read them as text.

Before starting a task, read `backend-lld.md` and the module document of the module the task touches. Do not invent endpoints, fields, tables or error codes that are not in the docs; if one is needed, say so and propose the doc change first.

## Stack

- TypeScript 5 (strict) on Node.js 22
- Express 5, zod for validation, neverthrow for `Result` values
- PostgreSQL 16 + pgvector via node-postgres (`pg`); plain SQL, numbered migration files
- In-process queue behind a `Queue` interface, persisted in the `queue_jobs` table (`DbQueue`); Redis can replace it later
- S3-compatible object storage (SeaweedFS locally) through @aws-sdk/client-s3
- Claude (default claude-haiku-5-5) through @anthropic-ai/sdk, behind `LlmClient` in `src/shared/ai`
- jsonwebtoken, bcryptjs, cookie-parser, cors, express-rate-limit, winston, nodemailer, dotenv, prom-client, cron-parser (source schedules)
- Collection: cheerio, Playwright; PDFs: pdfjs-dist; ZIPs: yauzl; OCR: PaddleOCR as a small Python service in `ocr-service/`, behind `OcrClient` in `src/shared/ai`
- Jest + ts-jest, Supertest, Testcontainers, nock; ESLint; GitHub Actions

Use only the dependencies listed above. Ask before adding a new one.

## Architecture in one paragraph

A **modular monolith**: one Node.js process (`src/server.ts`, which uses the apps built in `src/app.ts`) runs the Express server, the scheduler and the queue dispatcher. Business code is split into five modules under `src/modules/`: `collector`, `processor`, `matcher`, `notifier`, `accounts`. A small sixth one, `admin`, has no tables: it serves the admin pages that look across modules. Each module has the same four layers: **router → middleware → service → repository**. Modules are separated well enough that any of them can later become its own service.

## Rules that must not be broken

1. **Layers.** Router: routes only, no logic, no SQL. Middleware: auth, admin check, zod validation, rate limit, signatures. Service: all business logic, returns `Result`, never throws for expected errors. Repository: the only place with SQL.
2. **Module boundaries.** A module never imports another module's repository or touches its tables. Modules talk through the queue, or through another module's public service exported from its `index.ts`.
3. **Queue.** Always use the `Queue` interface from `src/shared/queue/queue.ts`, never `DbQueue` directly. A data change and its queue job are written in the same transaction. Every job handler must be idempotent.
4. **Errors.** Use the error codes and messages from `docs/api-contracts.md`. Error body is always `{ "error": { "code", "message", "details?", "request_id" } }`. Unexpected errors return 500 with no internal details.
5. **Config.** All settings come from env vars validated in `src/config/env.ts`. No secrets in code. Add every new variable to `.env.example`.
6. **Time.** UTC everywhere in code and DB. Convert to IST only for display fields in responses.
7. **Migrations.** New change = new numbered SQL file. Never edit a migration that is merged.
8. **External services** (LLM, embeddings, WhatsApp, email, portals) are never called in tests. Use fakes, nock or recorded responses.
9. **Metrics.** Only the metrics in `docs/metrics-and-alerts.md`, with their exact names and labels. Never use user_id, tender_id or email as a label.
10. **Tender status** changes only through `changeStatus(tender, event)` in the processor (`docs/modules/processor.md`, Tender State Machine).

## Folder map

```
src/server.ts              entry point, one process: server + scheduler + queue dispatcher
src/app.ts                 builds the Express apps (API, internal /metrics); does not listen
src/config/env.ts          env vars (zod)
src/database/              db.ts (pool, transaction helper), migrator.ts, migrate.ts, migrations/
src/shared/                queue/, ai/, storage/, middleware/, metrics/, utils/ (logger, errors, result)
src/modules/<module>/      <module>.router.ts, .middleware.ts, .service.ts, .repository.ts, index.ts
tests/                     unit/, integration/, e2e/, fixtures/
```

## Commands

These are the planned scripts. If one does not exist yet, create it in `package.json` when setting up the project.

```
npm install
docker compose up -d          # postgres (pgvector), storage (SeaweedFS), mailpit
npm run migrate               # run SQL migrations
npm run dev                   # start app with reload
npm run lint                  # eslint
npm run typecheck             # tsc --noEmit
npm test                      # unit tests
npm run test:integration      # Testcontainers + Supertest
npm run test:e2e              # full stack
npm run test:load             # 1,000 tenders and 10,000 alerts, about 3 minutes
```

Before saying a task is done: `npm run lint`, `npm run typecheck` and the relevant tests must pass.

## How to work in this repo

- Work phase by phase as in the Phase-wise Development Plan of `backend-lld.md`. **Status on 23 December 2026:** Phase 1 was reviewed and approved on 22 December 2026. The main parts of Phases 2 to 5 are built (collector, processor with OCR and AI, matcher with word matching, email alerts) and some of Phase 6 (admin pages); they wait for the developer's and Pranav Sir's review. What is built and what is left is in `docs/project-status.md`. Most important open work: one portal that is collected reliably, the AI checked on real tenders, embeddings, WhatsApp, deployment. Update this line when the status changes.
- One task = one branch = one pull request. Keep PRs small enough to review in one sitting.
- Write or update tests in the same PR as the code.
- **Update the docs in the same PR as the code (see the rule at the top).**
- If the design needs to change, stop and say so. The change goes into `docs/` first, then the code.
- Commit messages follow `docs/coding-guidelines.md`.
