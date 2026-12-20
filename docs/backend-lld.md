# Nivida - Backend Low Level Design

Mukesh Singh  \|  18 December 2026  \|  Version 1.2  \|  Based on Architecture Document v2.3

## 1. Scope

This document describes how the Nivida backend is built inside: architecture style, repository layout, modules, layers, main interfaces, API endpoints, error handling, testing strategy and the phase-wise development plan. The backend is a modular monolith: everything runs as a single Node.js process, but each module (collector, processor, matcher, notifier, accounts) is separated well enough that it can later be moved into its own service. Where the Architecture Document v2.3 describes separate services and Redis Streams, in this version they are modules in one process connected by an in-process queue. The high level design (events, data model, scaling) is in that document and is not repeated here. The frontend is a separate repository with its own LLD. Version 1.2 adds the tender state machine (Section 9), sequence diagrams (Section 10), and three appendices: API contracts (A), metrics and alerts (B) and the duplicate detection discovery (C).

| Item | Choice |
| :---- | :---- |
| Language | TypeScript 5 (strict) on Node.js 22, as in Hills & Quills |
| Web API | Express 5 \+ zod, served by Node.js; same dependencies as Hills & Quills wherever they fit: neverthrow, jsonwebtoken, bcryptjs, cookie-parser, cors, express-rate-limit, winston, nodemailer, dotenv |
| Database | PostgreSQL 16 \+ pgvector through node-postgres (pg); plain SQL in repositories like Hills & Quills; numbered SQL migration files. PostgreSQL is used instead of MySQL because vector search needs pgvector |
| Queue | In-process queue behind a Queue interface, persisted in a PostgreSQL table (queue\_jobs). Redis Streams (consumer groups) can replace it later without changing the modules |
| Documents | S3-compatible object storage (MinIO in development) |
| Repository | nivida-backend: one codebase and one deployable process (modular monolith). Modules talk only through the queue or a module's public service, so any of them can later become a separate service |
| Quality | ESLint, tsc, Jest \+ ts-jest, Supertest, Testcontainers, GitHub Actions CI |

## 2. Folder Structure

The code is organised by module (bounded context), not by technical type, so all code for one part of the business lives together. Inside each module the files follow the Hills & Quills layers: router, middleware, service and repository. One entry file, src/server.ts, starts the Express server, the scheduler and the queue dispatcher in the same process; src/app.ts builds the Express apps (public API and internal /metrics) without listening, so tests can use them directly.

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
│   │   ├── ai/                       # llm.client.ts, embedding.client.ts, rate-limiter.ts, cache.ts
│   │   ├── storage/                  # object-store.ts (upload, download, encryption)
│   │   ├── middleware/               # auth, admin, error, rate-limit, validate-request, request-id, http-metrics
│   │   ├── metrics/                  # metrics.ts: the generic metrics of Appendix B.4
│   │   └── utils/                    # logger.ts (winston), errors.ts, result.ts (neverthrow)
│   ├── modules/
│   │   ├── collector/             # Collector
│   │   │   ├── collector.router.ts      # admin source APIs
│   │   │   ├── collector.middleware.ts  # validate source config
│   │   │   ├── collector.service.ts     # run source, scheduler, bot-detection classifier
│   │   │   ├── collector.repository.ts  # sources, collection_runs (SQL)
│   │   │   └── plugins/                 # collector-plugin.ts, website, api-json, browser, registry
│   │   ├── processor/             # Tender Processor
│   │   │   ├── processor.router.ts      # tender detail and save APIs
│   │   │   ├── processor.service.ts     # pipeline runner, amendment check, versions
│   │   │   ├── processor.repository.ts  # tenders, versions, documents, tender_ai
│   │   │   └── stages/                  # normalize, identify, amendment, download,
│   │   │                                # extract-text, ai-extract, embed, save-publish
│   │   ├── matcher/                   # Matching, recommendation, feedback
│   │   │   ├── matcher.router.ts        # recommendations, feedback, /f/:token
│   │   │   ├── matcher.middleware.ts    # verify signed feedback token
│   │   │   ├── matcher.service.ts       # match, score, Rocchio update, explanation
│   │   │   └── matcher.repository.ts    # profiles, matches, feedback (pgvector SQL)
│   │   ├── notifier/                  # Notifier
│   │   │   ├── notifier.router.ts       # provider webhooks
│   │   │   ├── notifier.middleware.ts   # verify webhook signatures
│   │   │   ├── notifier.service.ts      # send alert, retry policy, fallback channel, DLQ
│   │   │   ├── notifier.repository.ts   # notifications, alert channels
│   │   │   └── channels/                # alert-channel.ts, email (nodemailer), whatsapp, registry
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
├── Dockerfile   docker-compose.yml   # app, postgres (pgvector), minio, mailpit
├── package.json   tsconfig.json   jest.config.mjs   eslint.config.mjs   .env.example
└── .github/workflows/ci.yml
```

## 3. Layers and Rules

![Figure 1](images/backend-lld-image1.png)

*Figure 1: Modular monolith: modules in one process, four layers inside each module*

| Layer | Responsibility | May import |
| :---- | :---- | :---- |
| router | Express routes of the module: path, HTTP method, which middleware runs, then the call to the service and the response. No business logic and no SQL. | middleware, service |
| middleware | Runs before the handler: JWT cookie authentication, admin role check, request validation with zod schemas, rate limiting, webhook and feedback-token signature checks. Shared middleware lives in shared/middleware; module-specific middleware in the module. | shared utils |
| service | All business logic of the module in one layer: use cases, queue job handlers and rules (fingerprint, diff of versions, scoring, Rocchio update, retry policy, bot-detection classifier). Returns neverthrow Result values instead of throwing, runs transactions and publishes events through the Queue interface. Unit tested with a fake repository. | repository, shared, other modules' public services |
| repository | Plain SQL with node-postgres, one repository per module, as in Hills & Quills. Only repositories talk to the database. External clients (HTTP, PDF, LLM, email, WhatsApp) are in shared/ and in the plugins and channels folders. | database, shared |

* **Module boundaries:** a module never imports another module's repository or tables. Modules talk through the queue, or by calling another module's service through its index.ts (for example matcherService.getRecommendations(userId)). Because of this rule, any module can later move into its own service.

* **Dependency injection:** each module exports a create function, for example createMatcherModule(db, queue), that builds its repository, service and router, so tests pass fakes for the repository, queue and clients.

* **Configuration:** all settings come from environment variables, validated at start-up with zod in config/env.ts (dotenv in development); no secrets in code. .env.example lists every variable.

* **Checked in CI:** ESLint import rules enforce the layer and module rules, so a wrong import fails the build.

## 4. Main Interfaces

### 4.1 Collector Plugin

```ts
interface CollectorPlugin {
  type: SourceType;                         // "website" | "api_json" | "browser" | "rss"
  fetch(source: Source, since: Date): Promise<FetchResult>;
  health(source: Source): Promise<HealthStatus>;
}

interface FetchResult {
  status: RunStatus;                        // ok, rate_limited, js_required, blocked, captcha, ...
  tenders: RawTender[];
  retryAfterMs?: number;
}

// plugins/registry.ts
export const plugins = new Map<SourceType, CollectorPlugin>([["website", websiteCollector], ["api_json", apiJsonCollector]]);
```

websiteCollector reads CSS selectors (cheerio) from source.config\_json; apiJsonCollector reads JSON paths. A new portal of a known type needs only a new row in sources; a new type needs one new plugin registered in registry.ts.

### 4.2 Processor Pipeline Stage

```ts
interface Stage {
  name: string;
  run(ctx: TenderContext): Promise<Result<TenderContext | "stop", StageError>>;
}

const pipeline: Stage[] = [normalize, identify, amendmentCheck, downloadDocuments,
                           extractText, aiExtract, embed, saveAndPublish];
```

TenderContext carries the raw tender, the existing tender (if any), documents, extracted text, AI fields and vector. A stage returns "stop" when the tender needs no more work (for example, an unchanged tender already seen). Each stage is unit tested alone. PDF text is read with pdfjs-dist and scanned pages with tesseract.js.

### 4.3 Alert Channel Plugin

```ts
interface AlertChannel {
  type: ChannelType;                        // "email" | "whatsapp"
  supports(channel: AlertChannelPref): boolean;
  send(message: AlertMessage): Promise<SendResult>;
}

interface SendResult {
  outcome: "sent" | "temporary_error" | "permanent_error";
  providerMessageId?: string;
  error?: string;
}
```

AlertMessage holds the tender summary, the match reason and two signed feedback URLs (relevant, not relevant). The notifier service uses retryPolicy.nextAttempt(attempts, now, closingAt), which returns the next time or null. Email is sent with nodemailer, as in Hills & Quills.

### 4.4 Queue Interface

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

### 4.5 Recommendation and Feedback

```ts
function score(profile: Profile, tender: TenderView, stats: FeedbackStats): Score {
  // 0.55 similarity + 0.20 rule fit + 0.15 feedback affinity + 0.10 freshness - penalty
}

function updatedProfileVector(base: number[], liked: number[][], disliked: number[][]): number[] {
  // Rocchio: normalize(base + 0.3 * mean(liked) - 0.15 * mean(disliked)); needs >= 5 feedbacks
}

function signFeedbackToken(claim: FeedbackClaim): string               // HMAC-SHA256, 30 days
function verifyFeedbackToken(token: string, now: Date): Result<FeedbackClaim, InvalidToken>
```

## 5. REST API

All routes are under /api/v1. Request bodies and queries are validated with zod in the validate-request middleware, and the OpenAPI schema is generated from the same zod schemas so the frontend can generate its TypeScript types. Authentication uses a JWT in an HttpOnly, Secure, SameSite=Lax cookie set after email OTP, as in Hills & Quills. Lists use cursor pagination (limit up to 50). The full request and response for every endpoint, with status codes and error messages, is in Appendix A.

| Method and path | Who | Purpose |
| :---- | :---- | :---- |
| POST /auth/otp/request | Public | Send a 6-digit code to email (rate limited: 5 per hour) |
| POST /auth/otp/verify | Public | Check code, create session cookie |
| POST /auth/logout | User | End session |
| GET, PATCH /me | User | Name, phone, account settings |
| GET, PUT /me/profile | User | Business paragraph, states, value range, opportunity types |
| GET, POST, DELETE /me/channels | User | Alert channels; POST sends a verification code |
| POST /me/channels/{id}/verify | User | Confirm channel with the code |
| GET /recommendations | User | Ranked matches with score, reason and badges (amended, documents locked) |
| GET /tenders/{id} | User | Tender detail, AI fields, documents, version history |
| PUT, DELETE /tenders/{id}/save | User | Save or unsave a tender |
| POST /feedback | User | {tender\_id, signal, reason?} from the dashboard |
| GET, POST /f/{token} | Public (signed) | One-tap feedback from email; POST adds the reason |
| POST /me/feedback/reset | User | Reset learned preferences |
| POST /webhooks/whatsapp | Provider (signed) | Quick-reply feedback and delivery status |
| POST /webhooks/email | Provider (signed) | Delivery, bounce and complaint events |
| GET, POST, PATCH /admin/sources | Admin | Manage sources and schedules |
| GET /admin/sources/{id}/runs | Admin | Collection runs and bot-detection status |
| GET /admin/dlq, POST /admin/dlq/{id}/replay | Admin | Dead letter events and alerts; replay |
| GET /admin/metrics | Admin | Queue lag, failure rates, AI cost, feedback rates |

**Error format.** Every error returns {"error": {"code": "TENDER\_NOT\_FOUND", "message": "...", "request\_id": "..."}}. Services return neverthrow Result values with typed errors from shared/utils/errors.ts; routers pass errors to the error middleware, which maps them to HTTP codes: validation 422, not found 404, not allowed 403, conflict 409, rate limit 429, everything unexpected 500 (logged with the request ID, details never sent to the client).

## 6. Cross-Cutting Concerns

| Concern | Implementation |
| :---- | :---- |
| Logging | winston JSON logs with request\_id / correlation\_id carried through queue jobs; no personal data or secrets in logs |
| Metrics | Prometheus metrics (prom-client) per module: queue lag, handled jobs, errors, AI tokens, alerts sent and failed, feedback received. The full list and the alert rules are in Appendix B |
| Transactions | One pg transaction per request or job: data change and queue\_jobs row are committed together |
| Time | All times UTC in code and database; converted to IST only in responses for display fields |
| Security | OTP hashed with bcryptjs; JWT session cookie (jsonwebtoken); HMAC-signed feedback links and webhooks; express-rate-limit on auth routes; admin role checked on every admin route; CORS only for the frontend domain |
| Migrations | Numbered SQL files in database/migrations, run by a small script on start-up; one file per change, never edited after merge |

## 7. Testing Strategy

Tests follow the testing pyramid: many fast unit tests, fewer integration tests, and a small number of end-to-end tests for the main user journeys. External services (LLM, embedding API, WhatsApp, email provider, government portals) are never called in automated tests; they are replaced by fakes or recorded responses.

| Level | What is tested | Tools | When it runs |
| :---- | :---- | :---- | :---- |
| Unit | Service and middleware logic alone: bot-detection classifier, each collector parser on saved pages, fingerprint and version diff, each pipeline stage, scoring, Rocchio update, feedback token signing, retry policy, idempotency keys, error mapping | Jest \+ ts-jest, fakes for repositories, queue and clients | Every push; under 1 minute |
| Integration | Parts working with real infrastructure: repositories and migrations on PostgreSQL \+ pgvector, vector search, queue retry / DLQ / restart recovery on queue\_jobs, document storage, routes with middleware and a real database, webhooks | Jest \+ Testcontainers (PostgreSQL with pgvector, MinIO), Supertest, nock for HTTP mocks | Every pull request |
| End to end | Full stack on docker compose with a fake portal and fake AI: source collected \-\> tender processed \-\> match \-\> email in Mailpit \-\> click Relevant \-\> next ranking changes; amendment alert; failed channel goes to retry and DLQ | Jest e2e suite \+ Playwright suite in the frontend repo | Nightly and before every phase review |
| AI quality | Extraction accuracy on 30 hand-checked PDFs; top-10 relevance on a labelled set | Evaluation script, results stored per run | Weekly and when a prompt or model changes |
| Load | Burst of 1,000 tenders and 10,000 alerts on one instance; queue lag and response times | k6 | Phase 6 |

* **Coverage target:** at least 85 percent line coverage for service and middleware code; overall at least 75 percent. Coverage cannot drop in a pull request.

* **Test data:** builder functions for entities; fixtures folder holds saved HTML of each portal and sample PDFs, including encrypted and scanned ones.

* **CI pipeline:** ESLint \-\> tsc \-\> unit \-\> integration. A pull request is merged only when all pass and one review is done.

## 8. Phase-wise Development Plan

Development is done in phases. Each phase delivers working, tested features for the backend and frontend together. A phase is complete only when its exit criteria are met; then it is reviewed with Pranav Sir, review comments are fixed, and only then does the next phase start. Durations are estimates.

| Phase | Backend work | Exit criteria (test complete) |
| :---- | :---- | :---- |
| 0\. POC (2 weeks) | AI extraction, embedding matching, portal survey, protected-document share (Architecture Document, Section 17\) | POC results written into the architecture document |
| 1\. Foundation (1 week) | Repo, CI, docker compose, app.ts, config, migrations, shared middleware, Queue interface with DbQueue (retry, DLQ, restart recovery), accounts module (OTP login, /me) | Login flow unit \+ integration tests pass; queue retry, DLQ and restart integration tests pass; CI green |
| 2\. Collection (2 weeks) | collector module: website and api\_json plugins, classifier, scheduler, per-site rate limit, admin source APIs | Parser tests for 5 portals on saved pages; tender.collected published on the queue; bot-detection statuses recorded |
| 3\. Processing \+ AI (2 weeks) | processor module: pipeline stages, documents, protected-file handling, AI extraction, embeddings, amendment flow and versions | Stage unit tests; pipeline integration test with fake AI; amendment creates version 2 and tender.amended |
| 4\. Matching (2 weeks) | matcher module: profile embedding, filters, scoring, recommendations API, match explanation | Scoring unit tests; pgvector search integration test; top-10 relevance on labelled set recorded |
| 5\. Alerts \+ feedback (2 weeks) | notifier module: email and WhatsApp channels, retry, DLQ, signed feedback links, webhooks, feedback loop (stats, Rocchio, threshold) | Retry and idempotency tests; e2e: alert \-\> feedback \-\> ranking change passes |
| 6\. Hardening (2 weeks) | Admin metrics and DLQ replay, load test, security review, monitoring, production deploy; decide from real load whether any module should move to its own service with RedisQueue | Load test meets NFR-4 (alert within 30 minutes); all e2e suites green; go-live review |

**Every phase review covers:** a demo of the phase's features, the test report (passing tests and coverage), open issues, and any change to this design. Design changes are written back into this document and the architecture document before coding continues.

## 9. Tender State Machine

Every tender has a status column. Only processor.service is allowed to change it, and it does that through one function, changeStatus(tender, event). The allowed moves are kept in a single map in processor/tender-status.ts. If a move is not in the map, the function returns an InvalidTransition error and nothing is saved. Every change is also written to tender\_status\_history (tender\_id, from\_status, to\_status, event, at), so when someone asks why a tender went missing from the dashboard we can look it up instead of guessing.

![Figure 2](images/backend-lld-image2.png)

*Figure 2: Tender states and the events that move a tender between them*

### 9.1 States

| State | Meaning | Shown to users |
| :---- | :---- | :---- |
| received | Raw tender saved from tender.collected; the pipeline is still running on it | No |
| open | Processed and matched; bids are still being accepted | Yes |
| amended | A corrigendum was found and is being applied (new version, change note, alerts). Goes back to open once done | Yes, with the Amended badge |
| closed | Closing date has passed | Only in Saved and in search |
| cancelled | The department cancelled the tender (final) | Yes, with the Cancelled badge |
| awarded | Award of contract published (final) | Only in Saved and in search |
| failed | The pipeline failed 5 times on this tender | No, admin only |

### 9.2 Transitions

| From | Event | Condition | To | What happens |
| :---- | :---- | :---- | :---- | :---- |
| (none) | tender.collected job | Not seen before and not a duplicate (Appendix C) | received | Raw row saved, pipeline starts |
| received | Pipeline finished | AI fields valid, or notice-only data for locked documents | open | tender.created published for matching |
| received | 5th failure of a stage |  | failed | Job marked dead, admin alerted |
| failed | Admin replays the job |  | received | Pipeline runs again from the start |
| open | Same tender collected again | A tracked field or a document hash changed | amended | New row in tender\_versions |
| amended | Another change arrives | Earlier change still being applied | amended | Both changes go into the same version |
| amended | Change applied | Change note saved, tender.amended published | open | current\_version \+ 1 |
| open | Hourly closing job | closing\_at is in the past | closed | No more matching or alerts |
| closed | Corrigendum extends the date | New closing\_at is in the future | amended | Users who saved it are told the date moved |
| open | Cancellation notice found |  | cancelled | Users who were alerted or saved it are told |
| closed | Award notice found |  | awarded | Winner and contract value stored |

Anything not in this table is rejected, for example awarded to open or cancelled to amended. A cancel notice for a tender that is already closed is saved as a version, but the status stays closed. The unit tests go through every row of the table plus a few moves that must fail.

## 10. Sequence Diagrams

The first two diagrams show how modules talk to each other. The last two show what happens inside one module. In all of them, an arrow to or from Queue is a row in queue\_jobs that the dispatcher hands to the subscriber, not a direct function call between modules.

### 10.1 New tender: portal to alert (between modules)

![Figure 3](images/backend-lld-image3.png)

*Figure 3: A new tender from collection to the alert*

No module waits for another one. If the AI calls are slow, processor jobs just wait in queue\_jobs and the collector keeps running on its own schedule. The matcher publishes one match.found job per user, so a failure for one user does not block the rest.

### 10.2 Amendment (between modules)

![Figure 4](images/backend-lld-image4.png)

*Figure 4: A corrigendum for a tender we already have*

The amendment alert only goes to users who were sent the tender, saved it, or matched it. Others never saw the tender, so a change note would not mean anything to them.

### 10.3 Inside the matcher module: POST /feedback

![Figure 5](images/backend-lld-image5.png)

*Figure 5: Router, middleware, service and repository for one feedback request*

The middleware stops bad requests before they reach the service: no cookie gives 401, a wrong body gives 422\. The feedback row and the feedback.received job are written in the same transaction, so we never count feedback that was not saved. Updating the user's stats and profile vector happens later in a job, which keeps the API response fast.

### 10.4 Inside the notifier module: sending one alert

![Figure 6](images/backend-lld-image6.png)

*Figure 6: Sending one alert, with the three possible outcomes*

The idempotency key (user \+ tender \+ channel \+ event) is inserted before anything is sent. If the same job runs twice after a restart, the insert fails on the unique key and the second run stops there, so the user never gets the same alert twice.

## Appendix A. API Contracts

This appendix lists every endpoint with its request, response, status codes and error messages, in the same order as Section 5\. The same contract is generated as an OpenAPI 3.1 file from the zod schemas and served with Swagger UI at /api/v1/docs, so the frontend and the tests use exactly what is written here.

### A.1 Common rules

```
* **Base path:** /api/v1. Locally the API runs on http\://localhost:4000/api/v1.
* **Auth:** a JWT in the nv_session cookie (HttpOnly, Secure, SameSite=Lax, 7 days), set by POST /auth/otp/verify. Admin routes also need role = admin.
* **Format:** JSON in UTF-8. Dates are ISO 8601 in UTC, for example 2026-12-20T09:30:00Z. Money is in rupees as a number, for example 2400000.
* **Request ID:** every response has an X-Request-Id header. The same ID is in the logs and in error bodies.
* **Lists:** ?limit=20\&cursor=<next_cursor>. The response is { "items": [...], "next_cursor": "..." }, and next_cursor is null on the last page. limit is 1 to 50.
* **Errors:** always the same body, shown below. message is safe to show to the user as it is; details is only filled for validation errors.

{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Some fields are not valid.",
    "details": [ { "field": "email", "message": "Enter a valid email address." } ],
    "request_id": "req_8f2c1a7d"
  }
}
```

### A.2 Error codes

| Code | HTTP | Message shown to the user | When |
| :---- | :---- | :---- | :---- |
| VALIDATION\_ERROR | 422 | Some fields are not valid. (plus one message per field) | Body, query or path fails the zod schema |
| UNAUTHENTICATED | 401 | Please sign in to continue. | No cookie, or the session expired |
| FORBIDDEN | 403 | You don't have access to this page. | A normal user calls an admin route |
| NOT\_FOUND | 404 | We couldn't find what you were looking for. | Unknown route or record |
| TENDER\_NOT\_FOUND | 404 | This tender doesn't exist or was removed. | Wrong tender id |
| OTP\_INVALID | 400 | The code is wrong or has expired. Request a new one. | Wrong code, or older than 10 minutes |
| OTP\_LOCKED | 429 | Too many wrong codes. Try again in 15 minutes. | 5 wrong codes in a row |
| RATE\_LIMITED | 429 | Too many requests. Please wait a minute and try again. | express-rate-limit; Retry-After header is set |
| CHANNEL\_EXISTS | 409 | This channel is already added. | Same type added twice |
| CHANNEL\_CODE\_INVALID | 400 | That code didn't match. Check the latest message we sent. | Wrong channel verification code |
| FEEDBACK\_LINK\_INVALID | 410 | This link has expired. Open the tender in Nivida to give feedback. | Feedback token expired or changed |
| SIGNATURE\_INVALID | 401 | Invalid signature. | Webhook without a valid provider signature |
| SOURCE\_NAME\_TAKEN | 409 | A source with this name already exists. | Admin adds a duplicate source |
| JOB\_NOT\_DEAD | 409 | Only failed jobs can be replayed. | Replay on a job that is not dead |
| PHONE\_TAKEN | 409 | This mobile number is already used by another account. | PATCH /me with a phone another user has (users.phone is unique) |
| INTERNAL\_ERROR | 500 | Something went wrong on our side. Please try again in a few minutes. | Anything unexpected (details only in logs) |

A.3 to A.6 list the endpoints. Each block shows the request, the success response and the errors that endpoint can return besides 500\.

### A.3 Accounts

#### POST /auth/otp/request

Sends a 6-digit code to the email. Public. Rate limit 5 per email per hour and 20 per IP per hour. The response is the same whether the email exists or not, so nobody can find out who uses Nivida.

```
Request
{ "email": "owner@sharmabuilders.in" }       email: string, required, valid email, max 254

202 Accepted
{ "message": "If this email can sign in, we have sent a 6-digit code.", "expires_in": 600 }

Errors
422 VALIDATION_ERROR   "Enter a valid email address."
429 RATE_LIMITED       "Too many codes requested. Try again after an hour."
```

#### POST /auth/otp/verify

Checks the code and starts a session. A new user is created on the first successful login, with is\_new \= true so the app opens onboarding.

```
Request
{ "email": "owner@sharmabuilders.in", "code": "482913" }     code: string, 6 digits

200 OK   (Set-Cookie: nv_session=...; HttpOnly; Secure; SameSite=Lax; Max-Age=604800)
{ "user": { "id": 812, "email": "owner@sharmabuilders.in", "name": null, "role": "user" },
  "is_new": true }

Errors
400 OTP_INVALID        "The code is wrong or has expired. Request a new one."
422 VALIDATION_ERROR   "The code must be 6 digits."
429 OTP_LOCKED         "Too many wrong codes. Try again in 15 minutes."
```

#### POST /auth/logout

204 No Content   (cookie cleared)

```
Errors
401 UNAUTHENTICATED    "Please sign in to continue."
```

#### GET /me and PATCH /me

```
GET 200 OK
{ "id": 812, "email": "owner@sharmabuilders.in", "name": "Rakesh Sharma",
  "phone": "+919876543210", "role": "user", "created_at": "2026-12-18T06:10:00Z" }

PATCH request (all fields optional; null clears a field)
{ "name": "Rakesh Sharma", "phone": "+919876543210" }    name: 1 to 100 chars, trimmed
                                                          phone: Indian mobile; 9876543210,
                                                          919876543210 or +919876543210 are
                                                          accepted and stored as +919876543210
```

PATCH 200 OK  \-\> same shape as GET

```
Errors
401 UNAUTHENTICATED    "Please sign in to continue."
409 PHONE_TAKEN        "This mobile number is already used by another account."
422 VALIDATION_ERROR   "Enter a 10-digit mobile number."
422 VALIDATION_ERROR   "Enter your name." / "Name can be at most 100 characters."
```

#### GET /me/profile and PUT /me/profile

The business paragraph and filters used for matching. Saving the profile re-computes the profile vector in a queue job, so new matches start within a minute.

```
PUT request
{ "description": "We are a Class A civil contractor in Dehradun doing road and building
                  work up to 5 crore.",                  string, 50 to 1000 chars, required
  "states": ["UK", "UP"],                                at least 1, state codes
  "min_value": 1000000, "max_value": 50000000,           optional, min <= max
  "types": ["tender"] }                                  tender | grant | auction | rfp

200 OK
{ "description": "...", "states": ["UK","UP"], "min_value": 1000000, "max_value": 50000000,
  "types": ["tender"], "updated_at": "2026-12-18T06:15:00Z" }

Errors
401 UNAUTHENTICATED
422 VALIDATION_ERROR   "Write at least 50 characters about your business."
422 VALIDATION_ERROR   "Minimum value can't be more than maximum value."
```

#### Alert channels

```
GET /me/channels  200
{ "items": [ { "id": 31, "type": "email", "address": "owner@sharmabuilders.in",
               "verified": true, "enabled": true } ] }

POST /me/channels
{ "type": "whatsapp", "address": "+919876543210" }      type: email | whatsapp
201 Created -> { "id": 32, "type": "whatsapp", "verified": false, "enabled": false }
(a 6-digit code is sent on that channel)

POST /me/channels/32/verify   { "code": "551023" }
200 OK -> { "id": 32, "verified": true, "enabled": true }
```

DELETE /me/channels/32   204 No Content

```
Errors
404 NOT_FOUND              "We couldn't find what you were looking for."
409 CHANNEL_EXISTS         "This channel is already added."
400 CHANNEL_CODE_INVALID   "That code didn't match. Check the latest message we sent."
422 VALIDATION_ERROR       "Enter a valid WhatsApp number."
```

### A.4 Tenders and recommendations

#### GET /recommendations

The user's feed, best match first. Only open and amended tenders are returned, and tenders the user marked not relevant are left out.

```
Query
?limit=20\&cursor=...\&state=UK\&min_value=1000000\&max_value=50000000\&closing_within_days=14

200 OK
{ "items": [
    { "tender_id": 90412, "title": "Construction of RCC road, km 12 to 18, Vikasnagar",
      "department": "PWD Uttarakhand", "state": "UK", "value": 2450000,
      "closing_at": "2027-01-06T11:00:00Z", "status": "open", "score": 0.87,
      "reasons": ["road work", "Dehradun district", "value in your range"], "saved": false } ],
  "next_cursor": "eyJzIjowLjg3LCJpZCI6OTA0MTJ9" }

Errors
401 UNAUTHENTICATED
422 VALIDATION_ERROR   "limit must be between 1 and 50."
```

#### GET /tenders/{id}

```
200 OK
{ "id": 90412, "title": "...", "nit_number": "PWD/VKN/2026-27/114", "department": "PWD Uttarakhand",
  "state": "UK", "value": 2450000, "emd": 49000, "published_at": "2026-12-17T05:00:00Z",
  "closing_at": "2027-01-06T11:00:00Z", "status": "open",
  "summary": "RCC road with side drains on the Vikasnagar to Kalsi stretch.",
  "eligibility": ["Class C or above", "3 similar works in 5 years"],
  "documents": [ { "name": "NIT.pdf", "url": "https\://...", "protection": "none" } ],
  "sources": [ { "portal": "uktenders.gov.in", "url": "https\://..." } ],
  "amendments": [ { "at": "2026-12-28T09:00:00Z", "change": "closing date moved to 6 Jan" } ] }

Errors
401 UNAUTHENTICATED
404 TENDER_NOT_FOUND   "This tender doesn't exist or was removed."
```

#### PUT /tenders/{id}/save and DELETE /tenders/{id}/save

```
PUT     204 No Content   (saving twice is fine, it stays saved)
DELETE  204 No Content

Errors
401 UNAUTHENTICATED
404 TENDER_NOT_FOUND
```

#### POST /feedback

Relevant or not relevant on a tender. The latest answer wins, so a user can change their mind. It is stored in tender\_feedback and used by the matcher the next time it scores.

```
Request
{ "tender_id": 90412, "relevant": false, "reason": "wrong_area" }
   reason: optional, one of wrong_area | wrong_work | too_big | too_small | other

201 Created
{ "tender_id": 90412, "relevant": false, "recorded_at": "2026-12-18T07:02:11Z" }

Errors
401 UNAUTHENTICATED
404 TENDER_NOT_FOUND   "This tender doesn't exist or was removed."
422 VALIDATION_ERROR   "relevant must be true or false."
429 RATE_LIMITED       "Too many requests. Please wait a minute and try again."
```

#### GET /f/{token} and POST /f/{token}

The one-tap feedback link inside a WhatsApp or email alert. No login is needed; the signed token carries user, tender and answer and is valid for 14 days. GET shows a small confirm page, POST records the answer.

```
POST /f/eyJ1Ijo4MTIsInQiOjkwNDEyLCJyIjoxfQ.x9Fk...
200 OK
{ "message": "Thanks, we will show you more tenders like this.", "tender_id": 90412 }

Errors
410 FEEDBACK_LINK_INVALID   "This link has expired. Open the tender in Nivida to give feedback."
```

#### POST /me/feedback/reset

204 No Content   (all of the user's feedback is cleared; matching goes back to profile only)

```
Errors
401 UNAUTHENTICATED
```

### A.5 Webhooks

Called by the providers, not by our frontend. Both check the provider signature before doing anything and always answer fast; the real work goes into the queue.

```
POST /webhooks/whatsapp     header X-Hub-Signature-256: sha256=...
POST /webhooks/email        header X-Provider-Signature: ...

Body: provider format, kept as-is in webhook_events for 30 days.
We read delivery status (sent, delivered, read, failed) and button replies.
```

200 OK   { "received": true }      (also for events we ignore, so the provider does not retry)

```
Errors
401 SIGNATURE_INVALID   "Invalid signature."
```

### A.6 Admin

All admin routes need role \= admin. A normal user gets 403 FORBIDDEN on every one of them.

#### Sources

```
GET /admin/sources   200
{ "items": [ { "id": 3, "name": "uktenders", "base_url": "https\://uktenders.gov.in",
               "schedule": "0 */2 * * *", "status": "active", "last_success_at": "2026-12-18T06:00:04Z",
               "last_run": { "status": "ok", "found": 41, "new": 6 } } ] }

POST /admin/sources
{ "name": "cppp", "base_url": "https\://eprocure.gov.in", "adapter": "cppp", "schedule": "30 */3 * * *" }
201 Created -> same shape as one item above, status "active"

PATCH /admin/sources/3   { "status": "paused" }       status: active | paused
200 OK -> updated source

Errors
403 FORBIDDEN
404 NOT_FOUND
409 SOURCE_NAME_TAKEN   "A source with this name already exists."
422 VALIDATION_ERROR    "schedule must be a valid cron expression."
```

#### GET /admin/sources/{id}/runs

```
200 OK
{ "items": [ { "id": 7781, "started_at": "2026-12-18T06:00:00Z", "finished_at": "2026-12-18T06:00:04Z",
               "status": "ok", "found": 41, "new": 6, "error": null } ],
  "next_cursor": "..." }
status: ok | failed | blocked | layout_changed
```

#### Dead jobs

```
GET /admin/dlq?topic=match.found   200
{ "items": [ { "id": 55120, "topic": "match.found", "attempts": 5,
               "last_error": "WhatsApp 131026: message undeliverable", "failed_at": "2026-12-18T05:41:00Z" } ] }

POST /admin/dlq/55120/replay
202 Accepted -> { "id": 55120, "status": "pending" }

Errors
403 FORBIDDEN
404 NOT_FOUND
409 JOB_NOT_DEAD   "Only failed jobs can be replayed."
```

#### GET /admin/metrics

A small JSON summary for the admin screen. The full numbers live in Prometheus (Appendix B); this endpoint is only so the admin page does not need Grafana.

```
200 OK
{ "users": 214, "alerts_sent_24h": 1830, "alert_failure_rate_24h": 0.012,
  "queue_pending": 37, "dead_jobs": 2, "sources_failing": ["gem"], "ai_cost_today_rupees": 118.4 }
```

#### Health and metrics

```
GET /health    public    200 { "status": "ok", "db": "ok", "version": "1.4.0" }
                          503 { "status": "down", "db": "error" }  when the DB check fails
GET /metrics   internal  Prometheus text format, only reachable from the monitoring network
```

## Appendix B. Metrics and Alerts

Section 6 says we watch the system with Prometheus. This appendix is the full list: what each process exposes, what every metric means, and which alerts fire on it. If a metric is not in this list, it should not be added in code without updating this page first.

### B.1 How monitoring works

The API and the worker both use prom-client and expose GET /metrics on an internal port (9100), not on the public API port. Prometheus scrapes both every 15 seconds and keeps 15 days of data. Grafana reads from Prometheus for the dashboards, and Alertmanager sends the alerts. Each rule below has a for duration, so a short spike does not wake anyone up; the condition has to stay true for that long.

```
Express API  :9100/metrics  ┐
                             ├──>  Prometheus (scrape 15s)  ──>  Grafana dashboards
Worker       :9100/metrics  ┘                │
                                             └──>  Alertmanager  ──>  WhatsApp / email
```

### B.2 Metric types we use

| Type | What it is | Example in Nivida |
| :---- | :---- | :---- |
| Counter | A number that only goes up and resets on restart. We always read it with rate() or increase(), never the raw value. | nivida\_alerts\_sent\_total |
| Gauge | A value that goes up and down, read as it is. | nivida\_queue\_jobs\_pending |
| Histogram | Counts values into buckets, so we can get p50, p95 and p99 with histogram\_quantile() and add them up across processes. | nivida\_http\_request\_duration\_seconds |
| Summary | Not used. Its quantiles are worked out inside one process and cannot be combined across the API and worker. | \- |

### B.3 Naming and label rules

```
* Every metric we write starts with nivida_ so it does not mix with the default ones.
* Names are snake_case and end with the base unit: _seconds, _bytes, _rupees. Counters end with _total.
* Labels only take values from a small fixed set: route, method, status_class, topic, source, channel, outcome. Never user_id, tender_id, email or a raw URL, because each new value creates a new time series and Prometheus slows down.
* route is the Express route pattern (/tenders/:id), not the real path.
* HTTP histograms use buckets 0.05, 0.1, 0.25, 0.5, 1, 2.5 and 5 seconds. Job histograms use 0.5, 1, 5, 15, 30, 60 and 120 seconds.
```

### B.4 Generic metrics

These are the same for any Node service. The first group comes free from collectDefaultMetrics(); the rest we add once in a shared metrics.ts and every module uses them.

| Metric | Type | Labels | What it tells us |
| :---- | :---- | :---- | :---- |
| process\_cpu\_seconds\_total | counter | \- | CPU used by the process (default) |
| process\_resident\_memory\_bytes | gauge | \- | Memory in RAM (default) |
| nodejs\_heap\_size\_used\_bytes | gauge | \- | JS heap in use; a steady climb means a leak (default) |
| nodejs\_eventloop\_lag\_seconds | gauge | \- | How late the event loop is; high means something is blocking it (default) |
| nodejs\_gc\_duration\_seconds | histogram | kind | Time spent in garbage collection (default) |
| nivida\_build\_info | gauge | version, commit | Always 1; tells us which build is running |
| nivida\_http\_requests\_total | counter | route, method, status\_class | Requests per route; status\_class is 2xx, 4xx or 5xx |
| nivida\_http\_request\_duration\_seconds | histogram | route, method | How long requests take |
| nivida\_http\_requests\_in\_flight | gauge | \- | Requests being handled right now |
| nivida\_queue\_jobs\_processed\_total | counter | topic, outcome | Jobs done; outcome is success, retry or dead |
| nivida\_queue\_job\_duration\_seconds | histogram | topic | How long one job takes |
| nivida\_queue\_jobs\_pending | gauge | topic | Jobs waiting in the DbQueue |
| nivida\_queue\_oldest\_pending\_age\_seconds | gauge | topic | Age of the oldest waiting job |
| nivida\_db\_pool\_connections | gauge | state | Postgres pool: idle, used, waiting |
| nivida\_db\_query\_duration\_seconds | histogram | operation | Query time; operation is the repository method name |
| nivida\_external\_requests\_total | counter | target, outcome | Calls to portals, AI API, WhatsApp, email |
| nivida\_external\_request\_duration\_seconds | histogram | target | How long those calls take |

### B.5 Module metrics

Each module adds a few metrics that only make sense for it. They are created in the module's own metrics.ts so the owner of the module owns them too.

| Module | Metric | Type and labels | What it tells us |
| :---- | :---- | :---- | :---- |
| collector | nivida\_collector\_runs\_total | counter; source, status | Scrape runs; status is ok, failed, blocked or layout\_changed |
| collector | nivida\_collector\_run\_duration\_seconds | histogram; source | How long a full run of one portal takes |
| collector | nivida\_collector\_tenders\_found\_total | counter; source | Tender rows seen on the portal |
| collector | nivida\_collector\_last\_success\_timestamp\_seconds | gauge; source | Unix time of the last good run |
| collector | nivida\_collector\_source\_paused | gauge; source | 1 if an admin paused the source |
| processor | nivida\_processor\_tenders\_total | counter; result | Result is new, amended, duplicate or rejected |
| processor | nivida\_processor\_stage\_duration\_seconds | histogram; stage | Time per stage: download, extract, ai, embed, save |
| processor | nivida\_documents\_total | counter; protection | Documents read; protection is none, password or captcha |
| processor | nivida\_duplicates\_total | counter; method | Duplicates found; method is exact\_key, score or doc\_hash |
| processor | nivida\_ai\_tokens\_total | counter; kind | AI tokens used; kind is input or output |
| processor | nivida\_ai\_cost\_rupees\_total | counter | Money spent on the AI API |
| processor | nivida\_ai\_extraction\_failures\_total | counter; reason | Bad JSON, timeout or refused |
| matcher | nivida\_matches\_total | counter | Tender and user pairs above the match threshold |
| matcher | nivida\_match\_candidates | histogram | Users checked per tender before scoring |
| matcher | nivida\_feedback\_total | counter; relevant, via | Feedback answers; via is app or link |
| matcher | nivida\_feedback\_relevant\_ratio | gauge | Share of feedback marked relevant over the last 7 days |
| notifier | nivida\_alerts\_sent\_total | counter; channel, outcome | Alerts handed to WhatsApp or email; outcome is sent or failed |
| notifier | nivida\_alerts\_delivered\_total | counter; channel | Delivery confirmed by the provider webhook |
| notifier | nivida\_alerts\_dead\_total | counter; channel | Alerts that gave up after all retries |
| notifier | nivida\_alert\_delay\_seconds | histogram; channel | Tender published to alert sent. NFR-4 target is 30 minutes |
| notifier | nivida\_alert\_retries\_total | counter; channel | Retry attempts |
| accounts | nivida\_otp\_requests\_total | counter; outcome | OTP requests; outcome is sent or rate\_limited |
| accounts | nivida\_logins\_total | counter; outcome | Logins; outcome is success, invalid or locked |

### B.6 Alert rules

We alert on what the user would feel (errors, slow pages, late alerts, missing tenders), not on every internal number. All rules live in ops/prometheus/rules/nivida.yml. The numbers below are where we start; after the first month we will tune them from real data.

| Alert | Expression | For | Severity | What to check first |
| :---- | :---- | :---- | :---- | :---- |
| AppDown | up{job=\~"nivida-.\*"} \== 0 | 2m | critical | Is the process running? pm2 logs, last deploy |
| HighErrorRate | sum(rate(nivida\_http\_requests\_total{status\_class="5xx"}\[5m\])) / sum(rate(nivida\_http\_requests\_total\[5m\])) \> 0.02 | 5m | critical | Error logs by request\_id, DB health |
| SlowAPI | histogram\_quantile(0.95, sum by (le) (rate(nivida\_http\_request\_duration\_seconds\_bucket\[5m\]))) \> 1 | 10m | warning | Slow queries, DB pool waiting |
| QueueBacklog | sum(nivida\_queue\_jobs\_pending) \> 2000 | 15m | critical | Is the worker alive? Which topic is growing |
| OldJobWaiting | max(nivida\_queue\_oldest\_pending\_age\_seconds) \> 900 | 5m | warning | A stuck job or a dead worker |
| DeadJobs | increase(nivida\_queue\_jobs\_processed\_total{outcome="dead"}\[1h\]) \> 10 | 0m | warning | Admin DLQ page, last\_error |
| SourceBlocked | increase(nivida\_collector\_runs\_total{status="blocked"}\[1h\]) \>= 3 | 0m | warning | Portal blocked our IP or added a captcha |
| SourceStale | time() \- nivida\_collector\_last\_success\_timestamp\_seconds \> 21600 and nivida\_collector\_source\_paused \== 0 | 10m | critical | No new tenders from this portal for 6 hours |
| LayoutChanged | increase(nivida\_collector\_runs\_total{status="layout\_changed"}\[30m\]) \> 0 | 0m | warning | Portal HTML changed; fix the adapter selectors |
| AlertFailureRate | sum(rate(nivida\_alerts\_sent\_total{outcome="failed"}\[1h\])) / sum(rate(nivida\_alerts\_sent\_total\[1h\])) \> 0.10 | 15m | critical | WhatsApp or email provider status, template approval |
| AlertTooLate | histogram\_quantile(0.95, sum by (le) (rate(nivida\_alert\_delay\_seconds\_bucket\[1h\]))) \> 1800 | 30m | warning | NFR-4 at risk; queue backlog or slow AI |
| AIErrors | sum(rate(nivida\_ai\_extraction\_failures\_total\[15m\])) / sum(rate(nivida\_processor\_tenders\_total\[15m\])) \> 0.20 | 15m | warning | AI API status, prompt or schema change |
| AIBudget | increase(nivida\_ai\_cost\_rupees\_total\[24h\]) \> 0.8 \* 500 | 0m | warning | Daily budget (500 is a placeholder) almost used |
| DBPoolExhausted | nivida\_db\_pool\_connections{state="waiting"} \> 0 | 5m | warning | Long transactions, pool size |
| EventLoopLag | max(nodejs\_eventloop\_lag\_seconds) \> 0.5 | 5m | warning | Sync work in a handler, a big JSON parse |
| HighMemory | process\_resident\_memory\_bytes \> 1.5e9 | 15m | warning | Heap trend for a leak |
| RelevantRateDrop | nivida\_feedback\_relevant\_ratio \< 0.4 | 1d | info | Matching quality fell; check recent changes |
| LoginFailures | sum(rate(nivida\_logins\_total{outcome=\~"invalid\|locked"}\[10m\])) \> 1 | 10m | warning | Someone guessing OTPs; check IPs in logs |

Rates are always a ratio of two rates over the same window, so a quiet night with very little traffic does not look like a failure.

### B.7 Who gets told

| Severity | Where it goes | Expected response |
| :---- | :---- | :---- |
| critical | WhatsApp to the on-call number and email | Look within 15 minutes, any time |
| warning | Email and the Grafana alerts panel | Look the same working day |
| info | Weekly report only | Review in the weekly meeting |

Alertmanager groups alerts by alertname and source, waits 30 seconds before the first message and repeats an unresolved alert every 4 hours, so one bad portal does not send 50 messages.

```
* Every alert has a runbook_url label pointing to docs/runbooks/<AlertName>.md with the first three things to check.
* Rules are checked in CI with promtool check rules and promtool test rules, using small test series for each alert.
```

## Appendix C. Duplicate Detection: Tech Discovery

This is a discovery, not a final design. The processor already marks duplicates (Section 4), but we have not yet measured how well any method works on real Uttarakhand tenders. This appendix sets out the problem, the options we looked at, how we will test them, and the approach we will start with.

### C.1 The problem

The same work is often published on more than one portal, and the copies never match exactly. A real looking pair:

```
uktenders.gov.in   NIT PWD/VKN/2026-27/114
                   "Constrn. of RCC road km 12-18, Vikasnagar-Kalsi motor marg"
                   Est. cost: 24.5 Lakh      Closing: 06-01-2027 11:00

eprocure.gov.in    Tender ID 2026_PWD_812733_1
                   "Construction of R.C.C. Road from km 12 to 18 on Vikasnagar Kalsi Marg"
                   Value: 2450000            Closing: 06/01/2027 11:00 AM
```

If we miss this, the user gets two alerts for one job, which is annoying. The opposite mistake is worse: if we merge km 12 to 18 with km 18 to 24 on the same road, the user never hears about the second job at all. So when the system is unsure, it should keep the tenders separate, and our target puts precision above recall.

### C.2 Cases we have to handle

| Case | Example | Should we merge? |
| :---- | :---- | :---- |
| Same portal, seen again | Next scrape of uktenders returns the same NIT | Yes, by the portal's own ID |
| Cross-portal copy | uktenders and CPPP publish the same work | Yes, link both sources to one tender |
| Re-tender | Same work published again after no bids, new NIT and new dates | No, it is a new tender, but we link it to the old one |
| Similar but different | Same template, department and dates, but a different piece of work: km 12-18 vs km 18-24, Kalsi vs Sahiya, Lot 1 vs Lot 2 | No. Each one is its own tender; see C.2.1 |
| Corrigendum | Closing date or value changed on the same NIT | Not a duplicate; handled as an amendment (Section 9\) |

#### C.2.1 Similar but different tenders

This is the hardest case, and the one where a wrong answer costs the user a job. Departments often publish one template for many villages or road stretches on the same day: same department, same value, same closing date, same EMD, and a title that changes by one or two words. Trigram and embedding similarity will score such a pair at 0.9 or more, so similarity alone can never be the reason two tenders are merged. What tells them apart is a small set of fields that say which piece of work it is. We call these the identity of the tender.

The identity fields, in the order we trust them:

| Identity field | Example | How we compare it |
| :---- | :---- | :---- |
| Work code or NIT number | PWD/VKN/2026-27/114 | Exact match after removing spaces, slashes and case |
| Location | Village Kalsi, Ward 12, Chakrata block, km 12-18 | Extracted into separate fields. Village and block names are matched to the LGD (Local Government Directory) code for that district, so Kalasi, Kalsi and the Hindi spelling are one place. A km range is kept as two numbers. |
| Lot or package | Lot 2, Package B, Group-3 | Number only |
| Scope and quantity | 1.2 km road, 40 handpumps, 2 classrooms | Number and unit; within 5% counts as the same |
| Scheme and year | PMGSY Phase III, 2026-27 | Cleaned scheme name and financial year |

Each identity field gives one of four answers when we compare a pair, and the answer decides what happens next:

```
* **Conflict:** both tenders have the field and the cleaned values are different. They are two tenders and are never merged, whatever the similarity score. km 12-18 against km 18-24, Kalsi against Sahiya, Lot 1 against Lot 2.
* **Match:** both have it and it is the same. This supports a merge but does not decide it alone; two different works can share a village.
* **Missing:** one side does not state it, which is common because CPPP cuts long titles. This is neither proof nor conflict, so the pair goes on to scoring, and a score between 0.75 and 0.90 goes to admin review.
* **Overlap:** one tender lists Kalsi, Sahiya and Lakhwar and the other lists only Kalsi. It can be a part copy or a separate lot of the same scheme, so it is never merged automatically and always goes to admin review.
```

This is why a different village name on its own is not enough. Two spellings of the same village are not a conflict once both map to the same LGD code, and a tender for a group of villages is not a different work from a copy that lists only one of them. A real conflict needs both sides to name a place, and the places must be different after cleaning. The same reasoning applies to km ranges: km 12-18 and km 12 to 18 are equal, km 12-18 and km 15-18 overlap, and km 12-18 and km 18-24 conflict.

Some pairs we will see, and what the rules do with them:

| Pair | Identity fields | Result |
| :---- | :---- | :---- |
| RCC road km 12-18, Vikasnagar-Kalsi (uktenders) and R.C.C. Road from km 12 to 18, Kalsi Marg (CPPP) | Same road, same km range | Same tender, merged if the score is 0.90 or more |
| Handpump repair, Kalsi and Handpump repair, Sahiya, same department, value and closing date | Village conflicts | Two tenders |
| Road repair at Kalasi and road repair at Kalsi | Same LGD village code | Same place; the rest of the fields decide |
| Lot 1 and Lot 2 of the same school building scheme in Chakrata block | Lot conflicts | Two tenders |
| Road repair Kalsi, Sahiya, Lakhwar and road repair Kalsi | Village overlaps | Admin review |
| Same work, one title has no village at all | Village missing on one side | Scored; 0.75 to 0.90 goes to admin review |

Every pair the admin decides is saved as a labelled pair, so this list of cases will grow from real data during the discovery in C.4 and the rules will be adjusted to match.

### C.3 Options we looked at

| Method | How it works | Good at | Weak at |
| :---- | :---- | :---- | :---- |
| Exact key | Match on (portal, tender ID) or a cleaned NIT number | Same-portal repeats; zero false merges | Misses every cross-portal copy |
| Fingerprint hash | Normalise title, department, value and date, then SHA-256 | Fast; one index lookup | One changed word breaks it |
| Trigram similarity | pg\_trgm similarity() on normalised titles, with a GIN index | Spelling and short forms (Constrn., R.C.C.); already in Postgres | Cannot tell km 12-18 from km 18-24 |
| MinHash / LSH | Shingles plus locality sensitive hashing | Very large volumes | Too much setup for about 1,000 tenders a day |
| Embedding cosine | pgvector distance between title and summary embeddings | Same meaning, different words, Hindi and English | Costs an API call; can over-merge similar works |
| Document hash | SHA-256 of the attached NIT PDF | Exact proof when both portals host the same file | Portals often re-export or stamp the PDF |
| Field rules | Value within 1%, closing time within 1 hour, same district | Cheap filters that cut false merges | Needs clean extracted fields |

No single method is good enough on its own. Trigram and embeddings find the copies, the field rules stop the wrong merges, and the exact key handles the easy majority before anything else runs.

### C.4 How we will test it

```
* **Data:** collect about 10,000 tenders over two weeks from uktenders, CPPP and GeM without merging anything.
* **Blocking:** only compare tenders in the same state, with closing dates within 2 days and values within 10% of each other. This brings millions of pairs down to a few thousand.
* **Labels:** we label 500 of those pairs by hand as duplicate or not, making sure the hard cases from C.2 are in the set.
* **Sweep:** run each method and the combined score over the labelled pairs at thresholds from 0.5 to 0.95 and plot precision and recall.
* **Target:** precision at least 0.98 and recall at least 0.90. If no threshold reaches both, precision wins.
```

### C.5 Proposed approach

We will start with a layered check inside the processor's dedupe stage. Each step is cheap and only the hard pairs reach the expensive ones.

```
1. Exact key       (portal, portal_tender_id) or cleaned NIT already seen  -> same tender, stop
2. Blocking        candidates = same state, closing +/- 2 days, value +/- 10%
3. Identity check  compare identity fields (C.2.1): a conflict -> not a duplicate, stop
                   an overlap -> keep separate, add to duplicate_candidates
4. Score           0.35 * trigram(title)
                 + 0.25 * cosine(embedding)
                 + 0.20 * key fields match (department, value, closing time)
                 + 0.20 * document hash match
5. Decide          score >= 0.90         -> merge, add as a new source of the same tender
                   0.75 <= score < 0.90  -> keep separate, add to duplicate_candidates for admin
                   score < 0.75          -> new tender
```

The weights and thresholds above are a starting guess and will be replaced by whatever the sweep in C.4 shows. Two small tables support this:

```
* **tender_sources:** (tender_id, portal, portal_tender_id, url, first_seen_at). One tender can have many sources, so alerts and the tender page can show every portal it is on.
* **duplicate_candidates:** (tender_a, tender_b, score, reasons, status) where status is pending, merged or rejected. The admin decides these, and their answers become more labelled pairs for the next tuning round.
```

An alert is only sent once per tender, not per source, so a late cross-portal copy that gets merged does not send a second message.

### C.6 Results

| Method | Precision | Recall | Notes |
| :---- | :---- | :---- | :---- |
| Exact key only | to be measured | to be measured | Baseline |
| Trigram only | to be measured | to be measured |  |
| Embedding only | to be measured | to be measured |  |
| Layered (C.5) | to be measured | to be measured | Chosen if it meets the C.4 target |
