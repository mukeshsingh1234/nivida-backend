# Nivida - Backend Low Level Design

Mukesh Singh  |  21 December 2026  |  Version 1.3  |  Based on [architecture.md](architecture.md) (High Level Design)

## Scope

This document describes how the Nivida backend is built inside: architecture style, repository layout, modules, layers, main interfaces, API endpoints, error handling, testing strategy and the phase-wise development plan. The backend is a modular monolith: everything runs as a single Node.js process, but each module (collector, processor, matcher, notifier, accounts) is separated well enough that it can later be moved into its own service. Where the Architecture Document v2.3 describes separate services and Redis Streams, in this version they are modules in one process connected by an in-process queue. The high level design (events, data model, scaling) is in that document and is not repeated here. The frontend is a separate repository with its own LLD. Version 1.2 adds the tender state machine (Section 9), sequence diagrams (Section 10), and three appendices: API contracts (A), metrics and alerts (B) and the duplicate detection discovery (C).

| Item | Choice |
| :---- | :---- |
| Language | TypeScript 5 (strict) on Node.js 22 |
| Web API | Express 5 \+ zod, served by Node.js, with neverthrow, jsonwebtoken, bcryptjs, cookie-parser, cors, express-rate-limit, winston, nodemailer, dotenv, prom-client, cron-parser (source schedules), @aws-sdk/client-s3 (object storage), @anthropic-ai/sdk (Claude), pdfjs-dist and yauzl (reading PDF and ZIP files) |
| Database | PostgreSQL 16 \+ pgvector through node-postgres (pg); plain SQL in repositories; numbered SQL migration files. PostgreSQL is used instead of MySQL because vector search needs pgvector |
| Queue | In-process queue behind a Queue interface, persisted in a PostgreSQL table (queue\_jobs). Redis Streams (consumer groups) can replace it later without changing the modules |
| Documents | S3-compatible object storage (SeaweedFS in development) |
| Repository | nivida-backend: one codebase and one deployable process (modular monolith). Modules talk only through the queue or a module's public service, so any of them can later become a separate service |
| Quality | ESLint, tsc, Jest \+ ts-jest, Supertest, Testcontainers, GitHub Actions CI |

Module details are in [modules/](modules/); the API contract, metrics and duplicate detection have their own documents (see the document map at the end).

## Folder Structure

The code is organised by module (bounded context), not by technical type, so all code for one part of the business lives together. Inside each module the files follow the same four layers: router, middleware, service and repository. One entry file, src/server.ts, starts the Express server, the scheduler and the queue dispatcher in the same process; src/app.ts builds the Express apps (public API and internal /metrics) without listening, so tests can use them directly.

```
nivida-backend/
├── src/
│   ├── server.ts                     # entry point, one process: Express server + scheduler + queue dispatcher
│   ├── app.ts                        # builds the Express apps (API on PORT, /metrics on METRICS_PORT)
│   ├── config/env.ts                 # environment variables validated with zod (dotenv)
│   ├── database/
│   │   ├── db.ts                     # pg pool and transaction helper
│   │   ├── migrator.ts, migrate.ts   # migration runner (schema_migrations table) and npm run migrate
│   │   └── migrations/               # 001-extensions.sql, 002-<name>.sql, ...
│   ├── shared/
│   │   ├── queue/                    # queue.ts (interface), db-queue.ts (in-process + PostgreSQL)
│   │   ├── ai/                       # llm.client.ts (interface), claude.client.ts, ocr.client.ts, embedding.client.ts, rate-limiter.ts, cache.ts
│   │   ├── storage/                  # object-store.ts (upload, download, encryption)
│   │   ├── http/                     # site-limiter.ts (one request rate per portal), download.ts, retry-after.ts
│   │   ├── middleware/               # auth, admin, error, rate-limit, validate-request, request-id, http-metrics
│   │   ├── metrics/                  # metrics.ts: the generic metrics of metrics-and-alerts.md
│   │   └── utils/                    # logger.ts (winston), errors.ts, result.ts (neverthrow), openapi.ts
│   ├── modules/
│   │   ├── collector/             # Collector
│   │   │   ├── collector.router.ts      # admin source APIs
│   │   │   ├── collector.schemas.ts     # zod schemas, cron check
│   │   │   ├── collector.service.ts     # admin source logic, scheduler tick, run source, retry
│   │   │   ├── collector.repository.ts  # sources, collection_runs (SQL)
│   │   │   ├── collector.scheduler.ts   # ticks every minute, calls service.tick()
│   │   │   ├── collector.schedule.ts    # next_run_at from the cron schedule (cron-parser)
│   │   │   ├── collector.metrics.ts     # collector metrics of metrics-and-alerts.md
│   │   │   ├── change-detection.ts      # row hash for change detection
│   │   │   └── plugins/                 # plugin.ts, registry.ts, website.ts, classifier.ts, http.ts, site-request.ts, api-json.ts; browser later
│   │   ├── processor/             # Tender Processor
│   │   │   ├── processor.service.ts     # tender.collected handler, changeStatus; later pipeline runner, amendments
│   │   │   ├── processor.repository.ts  # tenders, sources, versions, documents, history; later tender_ai
│   │   │   ├── tender-view.ts           # what other modules and the tender page see of a tender
│   │   │   ├── processor.schemas.ts     # tender.collected payload (zod)
│   │   │   ├── processor.metrics.ts     # processor metrics of metrics-and-alerts.md
│   │   │   ├── tender-status.ts         # the allowed moves between tender states
│   │   │   └── stages/                  # normalize.ts, download-documents.ts, inspect-file.ts, extract-text.ts, pdf.ts, ai-prompt.ts, ai-schema.ts, ai-extract.ts; later identify, amendment, download,
│   │   │                                # extract-text, ai-extract, embed, save-publish
│   │   ├── matcher/                   # Matching, recommendation, feedback
│   │   │   ├── matcher.router.ts        # business profile, recommendations, tender page, save, feedback, /f/:token
│   │   │   ├── matcher.service.ts       # match jobs, feed, feedback; later Rocchio update
│   │   │   ├── scoring.ts               # filters, score, reasons, feedback statistics
│   │   │   ├── feedback-token.ts        # sign and verify /f/{token}
│   │   │   ├── matcher.schemas.ts       # zod schemas
│   │   │   ├── matcher.metrics.ts       # matcher metrics of metrics-and-alerts.md
│   │   │   └── matcher.repository.ts    # profiles, matches, feedback (SQL)
│   │   ├── notifier/                  # Notifier
│   │   │   ├── notifier.router.ts       # /u/:token; later provider webhooks
│   │   │   ├── notifier.service.ts      # send alert, unsubscribe; later fallback channel
│   │   │   ├── unsubscribe-token.ts     # sign and verify /u/{token}
│   │   │   ├── notifier.schemas.ts      # zod schemas
│   │   │   ├── notifier.metrics.ts      # notifier metrics of metrics-and-alerts.md
│   │   │   ├── notifier.repository.ts   # notifications (SQL)
│   │   │   └── channels/                # alert-channel.ts, email.ts; later whatsapp
│   │   ├── admin/                     # Admin pages that look across modules; no tables of its own
│   │   │   ├── admin.router.ts          # /admin/dlq, /admin/metrics
│   │   │   ├── admin.schemas.ts         # zod schemas
│   │   │   └── admin.service.ts         # asks the queue and the other modules' public services
│   │   └── accounts/                  # users, login, business profile text, channels
│   │       ├── accounts.router.ts       # /auth, /me
│   │       ├── accounts.service.ts      # OTP, JWT cookie, profile, channels
│   │       └── accounts.repository.ts   # users, otp_codes, alert_channels
│   └── types/                        # shared TypeScript types
├── tests/
│   ├── unit/                         # services, middleware, plugins, stages (repositories faked)
│   ├── integration/                  # Testcontainers PostgreSQL + Supertest
│   ├── e2e/                          # API-level flows on the full docker stack
│   └── fixtures/                     # saved portal pages, JSON responses, sample PDFs
├── ops/prometheus/                   # alert rules (rules/nivida.yml) and their promtool tests
├── ocr-service/                      # PaddleOCR over HTTP (Python): app.py, Dockerfile, tests
├── Dockerfile   docker-compose.yml   # app, ocr, postgres (pgvector), storage (SeaweedFS), mailpit
├── package.json   tsconfig.json   jest.config.mjs   eslint.config.mjs   .env.example
└── .github/workflows/ci.yml
```

## Layers and Rules

```mermaid
flowchart TB
    subgraph P["One Node.js process: src/server.ts"]
        HTTP["Express server /api/v1"]
        SCH["Scheduler"]
        DIS["Queue dispatcher (DbQueue)"]
        subgraph MODS["src/modules"]
            direction LR
            C["collector"]
            PR["processor"]
            M["matcher"]
            N["notifier"]
            A["accounts"]
        end
        SH["src/shared<br/>queue, ai, storage, middleware, utils"]
    end
    HTTP --> MODS
    SCH --> C
    DIS --> MODS
    MODS --> SH
    SH --> DB[("PostgreSQL + pgvector<br/>(incl. queue_jobs)")]
    SH --> OBJ["Object storage"]

    subgraph L["Inside every module"]
        direction LR
        R["router"] --> MW["middleware"] --> S["service"] --> RE["repository"]
    end
```

*Modular monolith: modules in one process, four layers inside each module*

| Layer | Responsibility | May import |
| :---- | :---- | :---- |
| router | Express routes of the module: path, HTTP method, which middleware runs, then the call to the service and the response. No business logic and no SQL. | middleware, service |
| middleware | Runs before the handler: JWT cookie authentication, admin role check, request validation with zod schemas, rate limiting, webhook and feedback-token signature checks. Shared middleware lives in shared/middleware; module-specific middleware in the module. | shared utils |
| service | All business logic of the module in one layer: use cases, queue job handlers and rules (fingerprint, diff of versions, scoring, Rocchio update, retry policy, bot-detection classifier). Returns neverthrow Result values instead of throwing, runs transactions and publishes events through the Queue interface. Unit tested with a fake repository. | repository, shared, other modules' public services |
| repository | Plain SQL with node-postgres, one repository per module. Only repositories talk to the database. External clients (HTTP, PDF, LLM, email, WhatsApp) are in shared/ and in the plugins and channels folders. | database, shared |

* **Module boundaries:** a module never imports another module's repository or tables. Modules talk through the queue, or by calling another module's service through its index.ts (for example matcherService.getRecommendations(userId)). Because of this rule, any module can later move into its own service.

* **Dependency injection:** each module exports a create function, for example createMatcherModule(db, queue), that builds its repository, service and router, so tests pass fakes for the repository, queue and clients.

* **Configuration:** all settings come from environment variables, validated at start-up with zod in config/env.ts (dotenv in development); no secrets in code. .env.example lists every variable.

* **Checked in CI:** ESLint import rules enforce the layer and module rules, so a wrong import fails the build.

## Queue Interface

```ts
interface Queue {
  publish(topic: Topic, payload: JobPayload, tx?: PoolClient): Promise<void>;  // same DB transaction
  subscribe(topic: Topic, group: string, handler: JobHandler): void;          // before start()
  start(): Promise<void>;                   // load pending jobs from the table, start dispatching
  stop(): Promise<void>;                    // take no new jobs, wait for running ones (shutdown)
}

type JobPayload = { correlation_id: string } & Record<string, unknown>;     // ids, not objects
type JobHandler = (job: Job) => Promise<Result<void, JobError>>;            // must be idempotent
// JobError.retryable(...) -> retry with back-off; JobError.permanent(...) -> dead at once.
// A handler that throws is treated as retryable.

// Now: DbQueue, in-process. publish() inserts one row per subscribed group in queue_jobs
// (id, topic, consumer_group, payload, status, attempts, next_run_at, locked_at, lock_token,
// last_error)
// and runs pg_notify in the same transaction, so the dispatcher wakes only when it commits;
// it also polls every QUEUE_POLL_INTERVAL_MS. Status is pending, running, done or dead
// ("failed" = pending with attempts > 0). The dispatcher takes due jobs with
// FOR UPDATE SKIP LOCKED, so two processes never run the same job. A handler that succeeds
// marks the job done; a failure sets next_run_at with back-off (30 s, 2 min, 10 min, 1 h);
// after 5 attempts the status is dead (DLQ, replayed from the admin page). On restart,
// pending jobs are loaded from the table, and a job left running longer than its lease
// (10 min) belongs to a process that died, so it goes back to pending. A job published
// while no group is subscribed is kept with consumer_group NULL and handed to the groups
// that exist at the next start(). Later: RedisQueue.
```

The other interfaces are in their module documents: [collector plugin](modules/collector.md#plugin-interface-code), [pipeline stage](modules/processor.md#pipeline-stage-interface-code), [alert channel](modules/notifier.md#channel-interface-code) and [scoring and feedback](modules/matcher.md#scoring-and-feedback-functions-code). How jobs are retried is in [Job Retry Handling](architecture.md#job-retry-handling).

## REST API

All routes are under /api/v1. Request bodies and queries are validated with zod in the validate-request middleware, and the OpenAPI document (GET /docs/openapi.json) is generated from the same zod schemas so the frontend can generate its TypeScript types. Each module lists its endpoints in `<module>.openapi.ts`; a unit test compares the list with the real routes, and the compiler checks the response bodies against the schemas. Authentication uses a JWT in an HttpOnly, Secure, SameSite=Lax cookie set after email OTP, as in our existing projects. Lists use cursor pagination (limit up to 50). The full request and response for every endpoint, with status codes and error messages, is in [api-contracts.md](api-contracts.md).

| Method and path | Who | Purpose |
| :---- | :---- | :---- |
| POST /auth/otp/request | Public | Send a 6-digit code to email (rate limited: 5 per hour) |
| POST /auth/otp/verify | Public | Check code, create session cookie |
| POST /auth/logout | User | End session |
| GET, PATCH /me | User | Name, phone, account settings |
| GET, PUT /me/business_profile | User | Business paragraph, states, value range, opportunity types |
| GET, POST, PATCH, DELETE /me/channels | User | Alert channels; POST sends a verification code; PATCH turns a channel on or off, or sets its timing |
| POST /me/channels/{id}/verify | User | Confirm channel with the code |
| GET /recommendations | User | Ranked matches with score, reasons and badges (amended, documents locked); saved=true lists saved tenders |
| GET /tenders/{id} | User | Tender detail, AI fields, documents, version history |
| PUT, DELETE /tenders/{id}/save | User | Save or unsave a tender |
| POST /feedback | User | {tender\_id, relevant, reason?} from the dashboard |
| GET, POST /f/{token} | Public (signed) | One-tap feedback from email; POST adds the reason |
| GET, POST /u/{token} | Public (signed) | Unsubscribe link and one-click List-Unsubscribe target |
| POST /me/feedback/reset | User | Reset learned preferences |
| POST /webhooks/whatsapp | Provider (signed) | Quick-reply feedback, STOP replies and delivery status |
| POST /webhooks/email | Provider (signed) | Delivery, bounce and complaint events |
| GET, POST, PATCH /admin/sources | Admin | Manage sources and schedules |
| GET /admin/sources/{id}/runs | Admin | Collection runs and bot-detection status |
| GET /admin/dlq, POST /admin/dlq/{id}/replay | Admin | Dead letter events and alerts; replay |
| GET /admin/metrics | Admin | Queue lag, failure rates, AI cost, feedback rates |
| GET /docs/openapi.json | Public | The OpenAPI 3.1 document of these endpoints |

**Error format.** Every error returns {"error": {"code": "TENDER\_NOT\_FOUND", "message": "...", "request\_id": "..."}}. Services return neverthrow Result values with typed errors from shared/utils/errors.ts; routers pass errors to the error middleware, which maps them to HTTP codes: validation 422, not found 404, not allowed 403, conflict 409, rate limit 429, everything unexpected 500 (logged with the request ID, details never sent to the client).

## Cross-Cutting Concerns

| Concern | Implementation |
| :---- | :---- |
| Logging | winston JSON logs with request\_id / correlation\_id carried through queue jobs; no personal data or secrets in logs |
| Metrics | Prometheus metrics (prom-client) per module: queue lag, handled jobs, errors, AI tokens, alerts sent and failed, feedback received. The full list and the alert rules are in [metrics and alerts](metrics-and-alerts.md) |
| Transactions | One pg transaction per request or job: data change and queue\_jobs row are committed together |
| Time | All times UTC in code and database; converted to IST only in responses for display fields |
| Security | OTP hashed with bcryptjs; JWT session cookie (jsonwebtoken); HMAC-signed feedback links and webhooks; express-rate-limit on auth routes; admin role checked on every admin route; CORS only for the frontend domain |
| Migrations | Numbered SQL files in database/migrations, run by a small script on start-up; one file per change, never edited after merge |

## Testing Strategy

Tests follow the testing pyramid: many fast unit tests, fewer integration tests, and a small number of end-to-end tests for the main user journeys. External services (LLM, embedding API, WhatsApp, email provider, government portals) are never called in automated tests; they are replaced by fakes or recorded responses.

| Level | What is tested | Tools | When it runs |
| :---- | :---- | :---- | :---- |
| Unit | Service and middleware logic alone: bot-detection classifier, each collector parser on saved pages, fingerprint and version diff, each pipeline stage, scoring, Rocchio update, feedback token signing, retry policy, idempotency keys, error mapping | Jest \+ ts-jest, fakes for repositories, queue and clients | Every push; under 1 minute |
| Integration | Parts working with real infrastructure: repositories and migrations on PostgreSQL \+ pgvector, vector search, queue retry / DLQ / restart recovery on queue\_jobs, document storage, routes with middleware and a real database, webhooks | Jest \+ Testcontainers (PostgreSQL with pgvector, SeaweedFS), Supertest, nock for HTTP mocks | Every pull request |
| End to end | Full stack on docker compose with a fake portal and fake AI: source collected \-\> tender processed \-\> match \-\> email in Mailpit \-\> click Relevant \-\> next ranking changes; amendment alert; failed channel goes to retry and DLQ | Jest e2e suite \+ Playwright suite in the frontend repo | Nightly and before every phase review |
| AI quality | Extraction accuracy on 30 hand-checked PDFs; top-10 relevance on a labelled set | Evaluation script, results stored per run | Weekly and when a prompt or model changes |
| Load | Burst of 1,000 tenders that the AI has read and 10,000 alerts on one instance, with 20 users opening pages. Fails when an alert is lost, sent twice or later than 30 minutes, or when the API is slower than 500 ms (p95) or has 1% errors. `npm run test:load`, about 3 minutes; `-- --tenders 100` takes one. Not in CI, because shared machines give no steady numbers | k6 in Docker, tests/load | Phase 6 |

* **Coverage target:** at least 85 percent line coverage for service and middleware code; overall at least 75 percent. Coverage cannot drop in a pull request.

* **Test data:** builder functions for entities; fixtures folder holds saved HTML of each portal and sample PDFs, including encrypted and scanned ones.

* **CI pipeline:** ESLint \-\> tsc \-\> unit \-\> integration. A pull request is merged only when all pass and one review is done.

## Phase-wise Development Plan

Development is done in phases. Each phase delivers working, tested features for the backend and frontend together. A phase is complete only when its exit criteria are met; then it is reviewed with Pranav Sir, review comments are fixed, and only then does the next phase start. Durations are estimates.

| Phase | Backend work | Exit criteria (test complete) |
| :---- | :---- | :---- |
| 0\. POC (2 weeks) | AI extraction, embedding matching, portal survey, protected-document share (High Level Design, Proof of Concept Plan) | POC results written into architecture.md |
| 1\. Foundation (1 week) | Repo, CI, docker compose, app.ts, config, migrations, shared middleware, Queue interface with DbQueue (retry, DLQ, restart recovery), accounts module (OTP login, /me) | Login flow unit \+ integration tests pass; queue retry, DLQ and restart integration tests pass; CI green |
| 2\. Collection (2 weeks) | collector module: website and api\_json plugins, classifier, scheduler, per-site rate limit, admin source APIs | Parser tests for 5 portals on saved pages; tender.collected published on the queue; bot-detection statuses recorded |
| 3\. Processing \+ AI (2 weeks) | processor module: pipeline stages, documents, protected-file handling, AI extraction, embeddings, amendment flow and versions | Stage unit tests; pipeline integration test with fake AI; amendment creates version 2 and tender.amended |
| 4\. Matching (2 weeks) | matcher module: profile embedding, filters, scoring, recommendations API, match explanation | Scoring unit tests; pgvector search integration test; top-10 relevance on labelled set recorded |
| 5\. Alerts \+ feedback (2 weeks) | notifier module: email and WhatsApp channels, retry, DLQ, signed feedback links, webhooks, feedback loop (stats, Rocchio, threshold) | Retry and idempotency tests; e2e: alert \-\> feedback \-\> ranking change passes |
| 6\. Hardening (2 weeks) | Admin metrics and DLQ replay, load test, security review, monitoring, production deploy; decide from real load whether any module should move to its own service with RedisQueue | Load test meets NFR-4 (alert within 30 minutes); all e2e suites green; go-live review |

**Every phase review covers:** a demo of the phase's features, the test report (passing tests and coverage), open issues, and any change to this design. Design changes are written back into these documents before coding continues.

## New Tender: Portal to Alert (between modules)

In this diagram an arrow to or from Queue is a row in queue\_jobs that the dispatcher hands to the subscriber, not a direct function call between modules.

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant C as collector
    participant Q as Queue
    participant P as processor
    participant AI as AI clients
    participant M as matcher
    participant N as notifier
    S->>C: runSource(sourceId) every 10-60 min
    C->>C: plugin.fetch(), classify response
    C->>Q: publish tender.collected (1 per tender)
    Q->>P: deliver job
    P->>P: normalize, identify, duplicate check
    P->>AI: extract fields from PDF text
    AI-->>P: fields JSON + summary
    P->>AI: embed(title + summary)
    AI-->>P: vector
    P->>Q: save tender (status open) + publish tender.created
    Q->>M: deliver job
    M->>M: pgvector search, filters, score
    M->>Q: publish match.found (per user above threshold)
    Q->>N: deliver job, send alert
```

*A new tender from collection to the alert*

No module waits for another one. If the AI calls are slow, processor jobs just wait in queue\_jobs and the collector keeps running on its own schedule. The matcher publishes one match.found job per user, so a failure for one user does not block the rest.

The amendment sequence is in the [processor](modules/processor.md#amendment-between-modules-sequence); the sequences inside one module are in the [matcher](modules/matcher.md#inside-the-module-post-feedback) and the [notifier](modules/notifier.md#inside-the-module-sending-one-alert).

## Document map

| Document | What it covers |
| :---- | :---- |
| [architecture.md](architecture.md) | Root document: the whole system at a high level |
| [backend-lld.md](backend-lld.md) | How the backend is built: folders, layers, queue, REST API summary, testing, phases |
| [modules/collector.md](modules/collector.md) | Collector module: sources, plugins, bot detection |
| [modules/processor.md](modules/processor.md) | Processor module: pipeline, AI reading, documents, amendments, tender states |
| [modules/matcher.md](modules/matcher.md) | Matcher module: onboarding, embedding matching, scoring, feedback loop |
| [modules/notifier.md](modules/notifier.md) | Notifier module: channels, alert retries, dead letters |
| [modules/accounts.md](modules/accounts.md) | Accounts module: login, profile, alert channels |
| [api-contracts.md](api-contracts.md) | Every endpoint: request, response, status codes, error messages |
| [metrics-and-alerts.md](metrics-and-alerts.md) | Every Prometheus metric and alert rule |
| [duplicate-detection.md](duplicate-detection.md) | Duplicate detection discovery |
